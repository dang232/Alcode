/**
 * Native team member operations: run-scoped member messaging.
 *
 * The transport and the durable store stay team-core's mailbox: a send writes
 * one unread JSON file per recipient and returns, so delivery never depends on
 * a live turn. This adapter adds the Workspace rules on top:
 *
 * - sender and recipient are checked against this run's member roster;
 * - an explicit source/target run id that is not this run is refused;
 * - the 32 KiB body cap is enforced before any write;
 * - a repeated logical `messageId` is idempotent, never a second delivery;
 * - isolated members (a judge/reviewer when isolation is on) receive no traffic;
 * - a host that cannot apply the member extension delivers through the SDK
 *   prompt queue (`delivery: steer|queue`) and reports the missing extension
 *   as a named gap instead of going silent.
 *
 * There is no second mailbox, transport, message store or event hub here.
 */
import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"

import type { TeamModeConfig } from "../../../team-core/src/config.ts"
import { log } from "../../../team-core/src/logger.ts"
import { getInboxDir, resolveBaseDir } from "../../../team-core/src/team-registry/paths.ts"
import { loadRuntimeState, transitionRuntimeState } from "../../../team-core/src/team-state-store/store.ts"
import { ackMessages } from "../../../team-core/src/team-mailbox/ack.ts"
import { isMessageConsumed } from "../../../team-core/src/team-mailbox/consumed-ledger.ts"
import { listUnreadMessages, readUnreadMessageById } from "../../../team-core/src/team-mailbox/inbox.ts"
import {
  buildEnvelope as buildPeerMessageEnvelope,
  pollAndBuildInjection,
  type InjectionResult,
} from "../../../team-core/src/team-mailbox/poll.ts"
import {
  buildDeliveryReservation,
  reclaimStaleReservations,
} from "../../../team-core/src/team-mailbox/reservation.ts"
import { DuplicateMessageIdError, PayloadTooLargeError, sendMessage } from "../../../team-core/src/team-mailbox/send.ts"
import { MessageSchema, type Message } from "../../../team-core/src/types.ts"

import { TEAM_LEAD_SENTINEL } from "./runtime-config.ts"

export { buildPeerMessageEnvelope }

export class InvalidSenderError extends Error {
  readonly sender: string

  constructor(sender: string, members: readonly string[]) {
    const known = [...members].sort().join(", ")
    super(`sender '${sender}' is not a member of this team run. Members: ${known || "<none>"}.`)
    this.name = "InvalidSenderError"
    this.sender = sender
  }
}

export class CrossRunMessageError extends Error {
  constructor(field: "sourceTeamRunId" | "targetTeamRunId", expected: string, actual: string) {
    super(`${field} '${actual}' does not match this team run '${expected}'`)
    this.name = "CrossRunMessageError"
  }
}

export class IsolatedRecipientError extends Error {
  readonly recipient: string

  constructor(recipient: string) {
    super(`recipient '${recipient}' is isolated and receives no member inbox traffic`)
    this.name = "IsolatedRecipientError"
    this.recipient = recipient
  }
}

export class MessageIdConflictError extends Error {
  readonly messageId: string

  constructor(messageId: string) {
    super(`messageId '${messageId}' already exists with different content`)
    this.name = "MessageIdConflictError"
    this.messageId = messageId
  }
}

class MemberInjectionDeliveryError extends Error {
  readonly memberName: string
  readonly messageIds: readonly string[]

  constructor(memberName: string, messageIds: readonly string[], options?: { cause?: unknown }) {
    super(`member '${memberName}' follow-up delivery failed`, options)
    this.name = "MemberInjectionDeliveryError"
    this.memberName = memberName
    this.messageIds = messageIds
  }
}

export type BuildTeamMessageOptions = {
  readonly now?: () => number
  readonly newMessageId?: () => string
}

type MutableBuildTeamMessageOptions = {
  now?: () => number
  newMessageId?: () => string
}

type SendContext = {
  isLead: boolean
  activeMembers: string[]
  leadRecipient?: string
}

export type SendTeamMessageInput = {
  readonly from: string
  /** A member name, the reserved lead sentinel "lead", or "*" for a lead broadcast. */
  readonly to: string
  readonly body: string
  readonly summary?: string
  /** Caller-supplied logical id; supplying the same id twice is idempotent. */
  readonly messageId?: string
  /** The run the sender believes it is in; a mismatch is a cross-run refusal. */
  readonly sourceTeamRunId?: string
  /** The run the recipient id was resolved against; a mismatch is a cross-run refusal. */
  readonly targetTeamRunId?: string
}

export type MessagingEngineDeps = {
  readonly teamRunId: string
  readonly config: TeamModeConfig
  readonly activeMembers: readonly string[]
  /** Members excluded from member inbox traffic when isolation is enabled. */
  readonly isolatedMembers?: readonly string[]
  readonly now?: () => number
  readonly newMessageId?: () => string
}

type SendDedupe = {
  readonly deduplicated: true
}

/**
 * Binds a send/poll call to the run's authoritative roster instead of a
 * caller-supplied member list. A missing state file is a real error, not an
 * empty team.
 */
export async function resolveRunMessagingDeps(
  teamRunId: string,
  config: TeamModeConfig,
  options: Pick<MessagingEngineDeps, "isolatedMembers"> = {},
): Promise<MessagingEngineDeps> {
  const state = await loadRuntimeState(teamRunId, config)
  return {
    teamRunId,
    config,
    activeMembers: state.members.map((member) => member.name),
    ...options,
  }
}

export type SendTeamMessageResult =
  | ({ readonly kind: "to_lead"; readonly messageId: string } & Partial<SendDedupe>)
  | ({
    readonly kind: "to_members"
    readonly messageId: string
    readonly recipients: readonly string[]
  } & Partial<SendDedupe>)

/**
 * Builds a `kind: "message"` team-core `Message` for a team send.
 * `messageId`/`timestamp` are injected (defaulting to
 * `randomUUID`/`Date.now`) so tests stay deterministic. `to` passes through
 * verbatim: a member name, the lead sentinel, or "*".
 */
export function buildTeamMessage(
  input: Pick<SendTeamMessageInput, "from" | "to" | "body" | "summary">,
  options: BuildTeamMessageOptions = {},
): Message {
  const timestamp = (options.now ?? Date.now)()
  const messageId = (options.newMessageId ?? randomUUID)()
  const base: Message = {
    version: 1,
    messageId,
    from: input.from,
    to: input.to,
    kind: "message",
    body: input.body,
    timestamp,
  }
  return input.summary === undefined ? base : { ...base, summary: input.summary }
}

function effectiveRecipients(deps: MessagingEngineDeps): readonly string[] {
  const isolated = new Set(deps.isolatedMembers ?? [])
  return deps.activeMembers.filter((member) => !isolated.has(member))
}

function assertRunIds(input: SendTeamMessageInput, teamRunId: string): void {
  if (input.sourceTeamRunId !== undefined && input.sourceTeamRunId !== teamRunId) {
    throw new CrossRunMessageError("sourceTeamRunId", teamRunId, input.sourceTeamRunId)
  }
  if (input.targetTeamRunId !== undefined && input.targetTeamRunId !== teamRunId) {
    throw new CrossRunMessageError("targetTeamRunId", teamRunId, input.targetTeamRunId)
  }
}

function assertMembership(input: SendTeamMessageInput, deps: MessagingEngineDeps): void {
  const members = new Set(deps.activeMembers)
  const isLead = input.from === TEAM_LEAD_SENTINEL
  if (!isLead && !members.has(input.from)) {
    throw new InvalidSenderError(input.from, deps.activeMembers)
  }
  if (input.to === "*" || input.to === TEAM_LEAD_SENTINEL) return
  if (!members.has(input.to)) {
    const known = [...members].sort().join(", ")
    throw Object.assign(
      new Error(`unknown or inactive team recipient: ${input.to}. Members: ${known}.`),
      { name: "InvalidRecipientError" },
    )
  }
  if ((deps.isolatedMembers ?? []).includes(input.to)) {
    throw new IsolatedRecipientError(input.to)
  }
}

function isSameLogicalMessage(left: Message, right: Message): boolean {
  return left.from === right.from
    && left.to === right.to
    && left.kind === right.kind
    && left.body === right.body
    && left.summary === right.summary
}

async function readMessageFile(filePath: string): Promise<Message | undefined> {
  try {
    const parsed = MessageSchema.safeParse(JSON.parse(await readFile(filePath, "utf8")))
    if (parsed.success) return parsed.data
    log("team messaging skipped a malformed mailbox file", {
      event: "team-messaging-malformed-mailbox-file",
      file: path.basename(filePath),
      issues: parsed.error.issues,
    })
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    log("team messaging skipped an unreadable mailbox file", {
      event: "team-messaging-unreadable-mailbox-file",
      file: path.basename(filePath),
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return undefined
}

async function findMessage(
  teamRunId: string,
  recipient: string,
  messageId: string,
  config: TeamModeConfig,
): Promise<Message | undefined> {
  const direct = await readUnreadMessageById(teamRunId, recipient, messageId, config)
  if (direct !== undefined) return direct

  const inboxDir = getInboxDir(resolveBaseDir(config), teamRunId, recipient)
  const reservation = buildDeliveryReservation(inboxDir, messageId)
  return readMessageFile(reservation.processedPath)
}

async function findExistingMessage(
  input: SendTeamMessageInput,
  deps: MessagingEngineDeps,
  message: Message,
): Promise<Message | undefined> {
  const recipients = message.to === "*"
    ? effectiveRecipients(deps)
    : [message.to]
  const found: Message[] = []
  for (const recipient of recipients) {
    const existing = await findMessage(deps.teamRunId, recipient, message.messageId, deps.config)
    if (existing !== undefined) found.push(existing)
  }
  if (found.length === 0) return undefined
  if (found.length !== recipients.length) {
    // A partially delivered broadcast cannot be called idempotent without
    // silently dropping the remaining recipients.
    throw new MessageIdConflictError(message.messageId)
  }
  return found[0]
}

function deduplicatedResult(existing: Message, deps: MessagingEngineDeps): SendTeamMessageResult {
  if (existing.to === TEAM_LEAD_SENTINEL) {
    return { kind: "to_lead", messageId: existing.messageId, deduplicated: true }
  }
  return {
    kind: "to_members",
    messageId: existing.messageId,
    recipients: existing.to === "*" ? effectiveRecipients(deps) : [existing.to],
    deduplicated: true,
  }
}

function resultFor(sent: { messageId: string; deliveredTo: string[] }, to: string): SendTeamMessageResult {
  return to === TEAM_LEAD_SENTINEL
    ? { kind: "to_lead", messageId: sent.messageId }
    : { kind: "to_members", messageId: sent.messageId, recipients: sent.deliveredTo }
}

export async function sendTeamMessage(
  input: SendTeamMessageInput,
  deps: MessagingEngineDeps,
): Promise<SendTeamMessageResult> {
  assertRunIds(input, deps.teamRunId)
  assertMembership(input, deps)

  if (Buffer.byteLength(input.body, "utf8") > deps.config.message_payload_max_bytes) {
    throw new PayloadTooLargeError()
  }

  const messageId = input.messageId
    ?? (deps.newMessageId ?? randomUUID)()
  const buildOptions: MutableBuildTeamMessageOptions = {
    newMessageId: () => messageId,
  }
  if (deps.now !== undefined) buildOptions.now = deps.now
  const message = buildTeamMessage(input, buildOptions)
  const isLead = input.from === TEAM_LEAD_SENTINEL

  const existing = await findExistingMessage(input, deps, message)
  if (existing !== undefined) {
    if (!isSameLogicalMessage(existing, message)) throw new MessageIdConflictError(message.messageId)
    return deduplicatedResult(existing, deps)
  }

  let sent: { messageId: string; deliveredTo: string[] }
  const sendContext: SendContext = {
    isLead,
    activeMembers: [...effectiveRecipients(deps)],
  }
  if (input.to === TEAM_LEAD_SENTINEL) sendContext.leadRecipient = TEAM_LEAD_SENTINEL
  try {
    sent = await sendMessage(message, deps.teamRunId, deps.config, sendContext)
  } catch (error) {
    if (error instanceof DuplicateMessageIdError) {
      const raced = await findExistingMessage(input, deps, message)
      if (raced !== undefined && isSameLogicalMessage(raced, message)) return deduplicatedResult(raced, deps)
      throw new MessageIdConflictError(message.messageId)
    }
    // team-core does not re-export InvalidRecipientError; key on its stable name instead.
    if (error instanceof Error && error.name === "InvalidRecipientError") {
      const members = [...deps.activeMembers].sort().join(", ")
      throw Object.assign(
        new Error(
          `unknown or inactive team recipient: ${input.to}. Members: ${members}. Use a member name, '${TEAM_LEAD_SENTINEL}', or '*' (lead-only broadcast).`,
          { cause: error },
        ),
        { name: "InvalidRecipientError" },
      )
    }
    throw error
  }

  return resultFor(sent, input.to)
}

export type MemberMessagingOptions = {
  readonly isolatedMembers?: readonly string[]
}

export function listUnreadMemberMessages(
  teamRunId: string,
  memberName: string,
  config: TeamModeConfig,
  options: MemberMessagingOptions = {},
): Promise<Message[]> {
  if ((options.isolatedMembers ?? []).includes(memberName)) return Promise.resolve([])
  return listUnreadMessages(teamRunId, memberName, config)
}

export function ackMemberMessages(
  teamRunId: string,
  memberName: string,
  messageIds: string[],
  config: TeamModeConfig,
): Promise<void> {
  return ackMessages(teamRunId, memberName, messageIds, config)
}

export function pollMemberInbox(
  sessionId: string,
  memberName: string,
  teamRunId: string,
  config: TeamModeConfig,
  turnMarker: string,
  options: MemberMessagingOptions = {},
): Promise<InjectionResult> {
  if ((options.isolatedMembers ?? []).includes(memberName)) {
    return Promise.resolve({ injected: false, messageIds: [], reason: "member isolated" })
  }
  return pollAndBuildInjection(sessionId, memberName, teamRunId, config, turnMarker)
}

export type MemberInjectionPromptResult = { readonly error?: string }

export type MemberInjectionPromptClient = {
  readonly session: {
    readonly prompt: (input: {
      readonly sessionID: string
      readonly text: string
      readonly delivery?: "steer" | "queue"
    }) => Promise<MemberInjectionPromptResult | undefined>
  }
}

export type DeliverMemberFollowUpInput = {
  readonly sessionId: string
  readonly memberName: string
  readonly teamRunId: string
  readonly config: TeamModeConfig
  readonly turnMarker: string
  readonly client?: MemberInjectionPromptClient
  readonly delivery?: "steer" | "queue"
  readonly isolatedMembers?: readonly string[]
}

type MemberExtensionGap = {
  readonly code: "member_extension_missing"
  readonly message: string
}

export type DeliverMemberFollowUpResult = InjectionResult & {
  readonly delivered: boolean
  readonly gap?: MemberExtensionGap
}

const memberExtensionGap = (memberName: string): MemberExtensionGap => ({
  code: "member_extension_missing",
  message: `member '${memberName}' has no OMO_TEAM_* extension and this host supplied no SDK prompt client for injection`,
})

export async function deliverMemberFollowUp(
  input: DeliverMemberFollowUpInput,
): Promise<DeliverMemberFollowUpResult> {
  if ((input.isolatedMembers ?? []).includes(input.memberName)) {
    return { injected: false, messageIds: [], reason: "member isolated", delivered: false }
  }

  // Fail before claiming: a host with no prompt surface must not consume the
  // claim or hide the missing extension behind an empty injection.
  const prompt = input.client?.session?.prompt
  if (prompt === undefined) {
    return {
      injected: false,
      messageIds: [],
      reason: "member extension missing",
      delivered: false,
      gap: memberExtensionGap(input.memberName),
    }
  }

  const injected = await pollMemberInbox(
    input.sessionId,
    input.memberName,
    input.teamRunId,
    input.config,
    input.turnMarker,
  )
  if (!injected.injected || injected.content === undefined) {
    return { ...injected, delivered: false }
  }

  try {
    const outcome = await prompt({
      sessionID: input.sessionId,
      text: injected.content,
      delivery: input.delivery ?? "steer",
    })
    if (outcome?.error !== undefined) {
      throw new Error(outcome.error)
    }
  } catch (error) {
    await releaseMemberInjectionClaim(input.teamRunId, input.memberName, injected.messageIds, input.config)
    throw new MemberInjectionDeliveryError(input.memberName, injected.messageIds, { cause: error })
  }

  await ackMemberMessages(input.teamRunId, input.memberName, injected.messageIds, input.config)
  return { ...injected, delivered: true }
}

async function releaseMemberInjectionClaim(
  teamRunId: string,
  memberName: string,
  messageIds: readonly string[],
  config: TeamModeConfig,
): Promise<void> {
  const released = new Set(messageIds)
  try {
    await transitionRuntimeState(
      teamRunId,
      (state) => ({
        ...state,
        members: state.members.map((member) => {
          if (member.name !== memberName) return member
          const nextMember = {
            ...member,
            pendingInjectedMessageIds: member.pendingInjectedMessageIds.filter((id) => !released.has(id)),
          }
          if (member.lastInjectedTurnMarker !== undefined) nextMember.lastInjectedTurnMarker = ""
          return nextMember
        }),
      }),
      config,
    )
  } catch (error) {
    // The claim is best-effort; the unread mailbox file remains the source of truth.
    log("team messaging could not release an injection claim", {
      event: "team-messaging-release-claim-failed",
      teamRunId,
      memberName,
      messageIds,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export type RecoverPendingDeliveryInput = {
  readonly teamRunId: string
  readonly memberName: string
  readonly config: TeamModeConfig
  /** Optional recipient-owned evidence that a pending id reached the session context. */
  readonly isDelivered?: (messageId: string) => Promise<boolean>
}

export type RecoverPendingDeliveryResult = {
  readonly acked: readonly string[]
  readonly requeued: readonly string[]
  readonly reinjectable: readonly string[]
}

/**
 * Restart recovery for one recipient inbox. Reserved files return to unread;
 * a pending claim whose message is already consumed/observed is acknowledged,
 * while a claim that never reached context is released so the next poll can
 * inject it. The mailbox files remain the only store.
 */
export async function recoverMemberPendingDelivery(
  input: RecoverPendingDeliveryInput,
): Promise<RecoverPendingDeliveryResult> {
  const requeued = await reclaimStaleReservations(input.teamRunId, input.memberName, input.config, 0)

  let state
  try {
    state = await loadRuntimeState(input.teamRunId, input.config)
  } catch {
    return { acked: [], requeued, reinjectable: [] }
  }
  const member = state.members.find((candidate) => candidate.name === input.memberName)
  if (member === undefined) return { acked: [], requeued, reinjectable: [] }

  const acked: string[] = []
  const reinjectable: string[] = []
  for (const messageId of member.pendingInjectedMessageIds) {
    const consumed = await isMessageConsumed(input.teamRunId, input.memberName, messageId, input.config)
    const delivered = consumed || (input.isDelivered !== undefined && await input.isDelivered(messageId))
    if (delivered) {
      await ackMemberMessages(input.teamRunId, input.memberName, [messageId], input.config)
      acked.push(messageId)
    } else {
      reinjectable.push(messageId)
    }
  }

  try {
    await transitionRuntimeState(
      input.teamRunId,
      (current) => ({
        ...current,
        members: current.members.map((entry) => {
          if (entry.name !== input.memberName) return entry
          const nextEntry = { ...entry, pendingInjectedMessageIds: [] }
          if (entry.lastInjectedTurnMarker !== undefined) nextEntry.lastInjectedTurnMarker = ""
          return nextEntry
        }),
      }),
      input.config,
    )
  } catch (error) {
    // A concurrent state transition wins; the unread files still drive delivery.
    log("team messaging could not clear recovered pending claims", {
      event: "team-messaging-recovery-state-failed",
      teamRunId: input.teamRunId,
      memberName: input.memberName,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  return { acked, requeued, reinjectable }
}

async function listProcessedMessages(
  teamRunId: string,
  memberName: string,
  config: TeamModeConfig,
): Promise<Message[]> {
  const processedDir = path.join(getInboxDir(resolveBaseDir(config), teamRunId, memberName), "processed")
  let names: string[]
  try {
    names = (await readdir(processedDir)).filter((name) => name.endsWith(".json")).sort()
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
  const messages = await Promise.all(names.map((name) => readMessageFile(path.join(processedDir, name))))
  return messages.filter((message): message is Message => message !== undefined)
}

/** Unread plus acknowledged history, deduplicated by `messageId`, oldest first. */
export async function listMemberMessageHistory(
  teamRunId: string,
  memberName: string,
  config: TeamModeConfig,
): Promise<Message[]> {
  const [unread, processed] = await Promise.all([
    listUnreadMessages(teamRunId, memberName, config),
    listProcessedMessages(teamRunId, memberName, config),
  ])
  const byId = new Map<string, Message>()
  for (const message of [...processed, ...unread]) byId.set(message.messageId, message)
  return [...byId.values()].sort((left, right) => left.timestamp - right.timestamp)
}
