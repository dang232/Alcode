import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { TeamModeConfig } from "../../../team-core/src/config.ts"
import { buildEnvelope } from "../../../team-core/src/team-mailbox/poll.ts"
import {
  createRuntimeState,
  transitionRuntimeState,
} from "../../../team-core/src/team-state-store/index.ts"

import {
  CrossRunMessageError,
  InvalidSenderError,
  IsolatedRecipientError,
  MessageIdConflictError,
  ackMemberMessages,
  buildPeerMessageEnvelope,
  buildTeamMessage,
  deliverMemberFollowUp,
  listMemberMessageHistory,
  listUnreadMemberMessages,
  pollMemberInbox,
  recoverMemberPendingDelivery,
  resolveRunMessagingDeps,
  sendTeamMessage,
} from "./messaging"
import type { MemberInjectionPromptClient, MessagingEngineDeps } from "./messaging"
import { normalizeNativeTeamSpec, toTeamCoreConfig } from "./runtime-config"

const TEAM_RUN_ID = "44444444-4444-4444-4444-444444444444"

let baseDir: string
let config: TeamModeConfig

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), "omo-messaging-"))
  config = toTeamCoreConfig({ max_members: 8, max_parallel_members: 4, max_wall_clock_minutes: 120 }, baseDir)
})

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true })
})

function depsFor(
  activeMembers: readonly string[],
  teamRunId = TEAM_RUN_ID,
  options: Pick<MessagingEngineDeps, "isolatedMembers"> = {},
): MessagingEngineDeps {
  return {
    teamRunId,
    config,
    activeMembers,
    ...options,
    now: () => 1700000000000,
    newMessageId: () => "55555555-5555-5555-9555-555555555555",
  }
}

async function createLiveRun(memberNames: readonly string[]) {
  const created = await createRuntimeState(
    normalizeNativeTeamSpec(
      {
        members: memberNames.map((name) => ({ name, kind: "category", category: "quick", prompt: "do work" })),
      },
      "squad",
    ),
    "lead-session",
    "user",
    config,
  )
  await transitionRuntimeState(created.teamRunId, (state) => ({ ...state, status: "active" as const }), config)
  return created
}

type PromptCall = { readonly sessionID: string; readonly text: string; readonly delivery?: "steer" | "queue" }

function fakePromptClient() {
  const calls: PromptCall[] = []
  return {
    calls,
    client: {
      session: {
        prompt: async (input: PromptCall) => {
          calls.push(input)
          return undefined
        },
      },
    } satisfies MemberInjectionPromptClient,
  }
}

describe("team messaging", () => {
  test("#given fixed clocks #when built #then the message is deterministic", () => {
    // when
    const message = buildTeamMessage(
      { from: "lead", to: "alpha", body: "hello" },
      { now: () => 42, newMessageId: () => "55555555-5555-5555-9555-555555555555" },
    )

    // then
    expect(message).toEqual({
      version: 1,
      messageId: "55555555-5555-5555-9555-555555555555",
      from: "lead",
      to: "alpha",
      kind: "message",
      body: "hello",
      timestamp: 42,
    })
  })

  test("#given a member message #when enveloped #then it matches the team-core envelope", () => {
    // given
    const message = buildTeamMessage(
      { from: "lead", to: "alpha", body: "hi <there>", summary: "greet" },
      { now: () => 7, newMessageId: () => "55555555-5555-5555-9555-555555555555" },
    )

    // when / then
    expect(buildPeerMessageEnvelope(message)).toBe(buildEnvelope(message))
  })

  test("#given a lead message #when sent to a member #then it lands in the member inbox", async () => {
    // when
    const sent = await sendTeamMessage({ from: "lead", to: "alpha", body: "work now" }, depsFor(["alpha"]))

    // then
    expect(sent.kind).toBe("to_members")
    if (sent.kind !== "to_members") throw new Error("expected to_members")
    expect(sent.recipients).toEqual(["alpha"])
    const unread = await listUnreadMemberMessages(TEAM_RUN_ID, "alpha", config)
    expect(unread.map((message) => message.body)).toEqual(["work now"])

    // when acknowledged
    await ackMemberMessages(TEAM_RUN_ID, "alpha", [sent.messageId], config)

    // then
    expect(await listUnreadMemberMessages(TEAM_RUN_ID, "alpha", config)).toEqual([])
  })

  test("#given a member message #when sent to the lead #then it lands in the lead inbox", async () => {
    // when
    const sent = await sendTeamMessage({ from: "alpha", to: "lead", body: "done" }, depsFor(["alpha"]))

    // then
    expect(sent).toEqual({ kind: "to_lead", messageId: sent.messageId })
    const unread = await listUnreadMemberMessages(TEAM_RUN_ID, "lead", config)
    expect(unread.map((message) => message.body)).toEqual(["done"])
  })

  test("#given a non-lead broadcast #when sent #then it is rejected", async () => {
    // when / then
    await expect(
      sendTeamMessage({ from: "alpha", to: "*", body: "all" }, depsFor(["alpha", "beta"])),
    ).rejects.toThrow(expect.objectContaining({ name: "BroadcastNotPermittedError" }))
  })

  test("#given an unknown recipient #when sent #then the stable invalid-recipient name is kept", async () => {
    // when / then
    await expect(
      sendTeamMessage({ from: "lead", to: "ghost", body: "hi" }, depsFor(["alpha"])),
    ).rejects.toThrow(expect.objectContaining({ name: "InvalidRecipientError" }))
  })

  test("#given a lead message #when the member poller delivers it #then the follow-up is injected once", async () => {
    // given a live run and a member with an SDK prompt client
    const created = await createLiveRun(["alpha", "beta"])
    const deps = depsFor(["alpha", "beta"], created.teamRunId)
    const prompt = fakePromptClient()
    const sent = await sendTeamMessage({ from: "lead", to: "beta", body: "start the review" }, deps)

    // when
    const delivered = await deliverMemberFollowUp({
      sessionId: "beta-session",
      memberName: "beta",
      teamRunId: created.teamRunId,
      config,
      turnMarker: "turn-1",
      client: prompt.client,
    })

    // then
    expect(delivered.delivered).toBe(true)
    expect(delivered.messageIds).toEqual([sent.messageId])
    expect(prompt.calls).toHaveLength(1)
    expect(prompt.calls[0]).toMatchObject({ sessionID: "beta-session", delivery: "steer" })
    expect(String(prompt.calls[0]?.text)).toContain(`messageId="${sent.messageId}"`)
    expect(await listUnreadMemberMessages(created.teamRunId, "beta", config)).toEqual([])
    expect((await listMemberMessageHistory(created.teamRunId, "beta", config)).map((message) => message.body))
      .toEqual(["start the review"])
  })

  test("#given a live run #when deps resolve #then the state roster is authoritative", async () => {
    // given
    const created = await createLiveRun(["alpha"])
    const deps = await resolveRunMessagingDeps(created.teamRunId, config)

    // when / then
    await expect(sendTeamMessage({ from: "ghost", to: "alpha", body: "hi" }, deps))
      .rejects.toBeInstanceOf(InvalidSenderError)
    const sent = await sendTeamMessage({ from: "alpha", to: "lead", body: "done" }, deps)
    expect(sent.kind).toBe("to_lead")
    expect((await listUnreadMemberMessages(created.teamRunId, "lead", config)).map((message) => message.body))
      .toEqual(["done"])
  })

  test("#given a duplicated messageId #when sent twice #then only one delivery exists", async () => {
    // given
    const runId = "44444444-4444-4444-4444-444444444444"
    const messageId = "55555555-5555-5555-9555-555555555555"
    const deps = depsFor(["alpha"], runId)

    // when
    const first = await sendTeamMessage({ from: "lead", to: "alpha", body: "same work", messageId }, deps)
    const second = await sendTeamMessage({ from: "lead", to: "alpha", body: "same work", messageId }, deps)

    // then
    expect(first).toEqual({ kind: "to_members", messageId, recipients: ["alpha"] })
    expect(second).toEqual({ kind: "to_members", messageId, recipients: ["alpha"], deduplicated: true })
    expect(await listUnreadMemberMessages(runId, "alpha", config)).toHaveLength(1)
    await expect(
      sendTeamMessage({ from: "lead", to: "alpha", body: "different work", messageId }, deps),
    ).rejects.toBeInstanceOf(MessageIdConflictError)
  })

  test("#given non-members or a cross-run id #when sent #then the message is refused", async () => {
    // given
    const deps = depsFor(["alpha"], TEAM_RUN_ID)

    // when / then
    await expect(sendTeamMessage({ from: "ghost", to: "alpha", body: "hi" }, deps))
      .rejects.toBeInstanceOf(InvalidSenderError)
    await expect(sendTeamMessage({ from: "lead", to: "ghost", body: "hi" }, deps))
      .rejects.toMatchObject({ name: "InvalidRecipientError" })
    await expect(sendTeamMessage({
      from: "alpha",
      to: "lead",
      body: "hi",
      sourceTeamRunId: "99999999-9999-4999-8999-999999999999",
    }, deps)).rejects.toBeInstanceOf(CrossRunMessageError)
    await expect(sendTeamMessage({
      from: "lead",
      to: "alpha",
      body: "hi",
      targetTeamRunId: "99999999-9999-4999-8999-999999999999",
    }, deps)).rejects.toBeInstanceOf(CrossRunMessageError)
  })

  test("#given isolation enabled #when addressing the judge #then no member inbox traffic is created", async () => {
    // given
    const deps = depsFor(["alpha", "judge"], TEAM_RUN_ID, { isolatedMembers: ["judge"] })

    // when / then
    await expect(sendTeamMessage({ from: "lead", to: "judge", body: "review this" }, deps))
      .rejects.toBeInstanceOf(IsolatedRecipientError)
    const broadcast = await sendTeamMessage({ from: "lead", to: "*", body: "all hands" }, deps)
    expect(broadcast.kind).toBe("to_members")
    if (broadcast.kind !== "to_members") throw new Error("expected to_members")
    expect(broadcast.recipients).toEqual(["alpha"])
    expect(await listUnreadMemberMessages(TEAM_RUN_ID, "judge", config, { isolatedMembers: ["judge"] }))
      .toEqual([])
    const polled = await pollMemberInbox("judge-session", "judge", TEAM_RUN_ID, config, "turn-1", {
      isolatedMembers: ["judge"],
    })
    expect(polled).toMatchObject({ injected: false, reason: "member isolated" })
  })

  test("#given a pending claim from a lost process #when recovery runs #then it can be injected again", async () => {
    // given a live run, a queued message and a claim marked before a crash
    const created = await createLiveRun(["alpha"])
    const deps = depsFor(["alpha"], created.teamRunId)
    const prompt = fakePromptClient()
    const sent = await sendTeamMessage({ from: "lead", to: "alpha", body: "resume work" }, deps)
    const claimed = await pollMemberInbox("alpha-session", "alpha", created.teamRunId, config, "turn-1")
    expect(claimed.injected).toBe(true)

    // when
    const recovered = await recoverMemberPendingDelivery({
      teamRunId: created.teamRunId,
      memberName: "alpha",
      config,
    })
    const delivered = await deliverMemberFollowUp({
      sessionId: "alpha-session",
      memberName: "alpha",
      teamRunId: created.teamRunId,
      config,
      turnMarker: "turn-2",
      client: prompt.client,
    })

    // then
    expect(recovered.reinjectable).toEqual([sent.messageId])
    expect(delivered).toMatchObject({ injected: true, delivered: true, messageIds: [sent.messageId] })
    expect(prompt.calls).toHaveLength(1)
  })

  test("#given the 32 KiB cap #when the body is over it #then the send is refused", async () => {
    // given
    const deps = depsFor(["alpha"])
    const exactly = "a".repeat(32 * 1024)
    const tooLarge = "a".repeat(32 * 1024 + 1)

    // when / then
    await expect(sendTeamMessage({ from: "lead", to: "alpha", body: tooLarge }, deps))
      .rejects.toMatchObject({ name: "PayloadTooLargeError" })
    const accepted = await sendTeamMessage({ from: "lead", to: "alpha", body: exactly }, deps)
    expect(accepted.kind).toBe("to_members")
  })

  test("#given no member extension #when a follow-up is delivered #then the gap is named", async () => {
    // given
    const created = await createLiveRun(["alpha"])
    const deps = depsFor(["alpha"], created.teamRunId)
    await sendTeamMessage({ from: "lead", to: "alpha", body: "follow up" }, deps)

    // when
    const delivered = await deliverMemberFollowUp({
      sessionId: "alpha-session",
      memberName: "alpha",
      teamRunId: created.teamRunId,
      config,
      turnMarker: "turn-1",
    })

    // then
    expect(delivered).toMatchObject({
      injected: false,
      delivered: false,
      reason: "member extension missing",
      gap: { code: "member_extension_missing" },
    })
    expect(await listUnreadMemberMessages(created.teamRunId, "alpha", config)).toHaveLength(1)
  })

  test("#given an empty inbox #when polled #then no injection is claimed", async () => {
    // given a live runtime with no messages
    const created = await createRuntimeState(
      normalizeNativeTeamSpec(
        { members: [{ name: "alpha", kind: "category", category: "quick", prompt: "do work" }] },
        "squad",
      ),
      "lead-session",
      "user",
      config,
    )
    await transitionRuntimeState(created.teamRunId, (state) => ({ ...state, status: "active" as const }), config)

    // when
    const result = await pollMemberInbox("session-1", "alpha", created.teamRunId, config, "turn-1")

    // then
    expect(result.injected).toBe(false)
    expect(result.messageIds).toEqual([])
  })
})
