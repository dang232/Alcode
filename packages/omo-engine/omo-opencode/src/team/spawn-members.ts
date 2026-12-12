import type { PluginInput } from "@opencode-ai/plugin"

import type { TeamModeConfig } from "../../../team-core/src/config.ts"
import type { RuntimeStateMember, TeamSpec } from "../../../team-core/src/types.ts"

import { evaluatePlanGate, invocationGateDenial, type PlanGateInput } from "../guards/plan-gate.ts"
import { resolveGateRoleName } from "../guards/spawn-role-guard.ts"
import { buildMemberExtensionEnv } from "./member-extension.ts"
import { TeamRuntimeError } from "./runtime-errors.ts"

export type TeamHostClient = PluginInput["client"]

export type TeamMemberModel = {
  readonly providerID: string
  readonly modelID: string
}

/**
 * One member's full start request. The workspace path must supply a starter
 * backed by `agent-workspace/sessions.js`; the adapter itself never creates a
 * session. `prompt` is the opening message the factory dispatches after its
 * create read-back succeeds.
 */
export type TeamMemberStartRequest = {
  readonly teamRunId: string
  readonly memberName: string
  readonly title: string
  readonly parentSessionId: string
  readonly directory: string
  /** Anchor directory when the member runs in a worktree; `directory` is then the anchor. */
  readonly worktreeDirectory?: string
  readonly prompt: string
  readonly agent?: string
  readonly model?: TeamMemberModel
  /**
   * The member-side extension environment (`OMO_TEAM_MEMBER`, `OMO_TEAM_MEMBER_TASK_ID`,
   * `OMO_TEAM_CONFIG`). A starter that cannot apply per-session environment must
   * leave it unacknowledged so the spawn reports a named gap.
   */
  readonly memberEnv?: Readonly<Record<string, string>>
}

type TeamMemberStarterOutcome = {
  readonly sessionId: string
  /** True only when the member session actually booted with `memberEnv`. */
  readonly memberExtensionApplied?: boolean
  /** Starter-owned detail for the named gap; defaults are used when omitted. */
  readonly messagingGap?: string
}

export type TeamMemberStarter = (request: TeamMemberStartRequest) => Promise<TeamMemberStarterOutcome>

export type TeamMemberMessagingGap = {
  readonly memberName: string
  readonly code: "member_extension_not_applied"
  readonly message: string
}

export type SpawnedMemberMessaging = {
  readonly mode: "member-extension" | "host-injection"
  readonly gap?: Omit<TeamMemberMessagingGap, "memberName">
}

/** Mutable builder shape for one start request; optional fields are set only when present. */
interface TeamMemberStartDraft {
  teamRunId: string
  memberName: string
  title: string
  parentSessionId: string
  directory: string
  worktreeDirectory?: string
  prompt: string
  agent?: string
  model?: TeamMemberModel
  memberEnv?: Readonly<Record<string, string>>
}

export type SpawnedMember = {
  readonly name: string
  readonly sessionId: string
  readonly status: RuntimeStateMember["status"]
  readonly agentType: RuntimeStateMember["agentType"]
  readonly subagent_type?: string
  readonly category?: string
  readonly model?: TeamMemberModel
  readonly messaging: SpawnedMemberMessaging
}

export type SpawnMembersInput = {
  readonly spec: TeamSpec
  readonly teamRunId: string
  /** Lead session that owns the spawned children (recorded as parent). */
  readonly parentSessionId: string
  /** Working directory every session call is stamped with. */
  readonly directory: string
  /** The only seam that may create a workspace child; backed by the canonical factory. */
  readonly createAndStartMember: TeamMemberStarter
  readonly maxParallel: number
  readonly deadlineAt: number
  readonly now?: () => number
  readonly models?: Readonly<Record<string, TeamMemberModel>>
  /** Session facts unlocking plan-gated members; absent means no evidence. */
  readonly planGate?: PlanGateInput
  /**
   * Resolved team-core config. When present, every start request carries the
   * member extension environment; absent means the run has no config to hand
   * to a member and the gap is reported instead.
   */
  readonly teamConfig?: TeamModeConfig
}

export type SpawnMembersResult = {
  readonly spawned: ReadonlyMap<string, SpawnedMember>
  readonly failure?: TeamRuntimeError
  /** Every member that started without the member extension, named explicitly. */
  readonly messagingGaps: readonly TeamMemberMessagingGap[]
}

type TeamSpecMember = TeamSpec["members"][number]

function nowMs(input: SpawnMembersInput): number {
  return (input.now ?? Date.now)()
}

/**
 * Spawns every spec member as a real OpenCode child session of the lead
 * session, capped at `maxParallel` cooperating workers sharing one index
 * and checked against the create deadline before each pull. The injected
 * `createAndStartMember` seam creates through the canonical workspace
 * factory, proves the applied agent/model and dispatches the opening prompt.
 * The first failure flips a shared flag so the remaining workers drain and
 * the caller rolls back the members already started.
 */
export async function spawnTeamMembers(input: SpawnMembersInput): Promise<SpawnMembersResult> {
  if (!Number.isInteger(input.maxParallel) || input.maxParallel < 1) {
    throw new TeamRuntimeError(
      `team '${input.spec.name}' has invalid maxParallel ${input.maxParallel}; the parallel cap must be at least 1`,
      "invalid_bounds",
      input.teamRunId,
    )
  }

  const spawned = new Map<string, SpawnedMember>()
  let failure: TeamRuntimeError | undefined
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(input.maxParallel, input.spec.members.length))

  const runWorker = async (): Promise<void> => {
    while (failure === undefined) {
      if (nowMs(input) > input.deadlineAt) {
        failure = new TeamRuntimeError(
          `team '${input.spec.name}' creation exceeded its wall-clock deadline`,
          "create_deadline_exceeded",
          input.teamRunId,
        )
        return
      }
      const member = input.spec.members[nextIndex++]
      if (member === undefined) return
      try {
        spawned.set(member.name, await spawnOneMember(input, member))
      } catch (error) {
        failure = toSpawnFailure(input.teamRunId, member.name, error instanceof Error ? error : new Error(String(error)))
        return
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, runWorker))
  const messagingGaps = [...spawned.values()].flatMap((member) => (
    member.messaging.gap === undefined
      ? []
      : [{ memberName: member.name, ...member.messaging.gap }]
  ))
  return failure !== undefined ? { spawned, failure, messagingGaps } : { spawned, messagingGaps }
}

function toSpawnFailure(teamRunId: string, memberName: string, error: Error): TeamRuntimeError {
  if (error instanceof TeamRuntimeError) return error
  const detail = error.message
  const failure = new TeamRuntimeError(
    `member '${memberName}' failed to start: ${detail}`,
    "member_start_rejected",
    teamRunId,
  )
  failure.cause = error
  return failure
}

/**
 * Dispatch decisions for one member. Gate-only reviewer roles never run as
 * team members, and plan-gated specialists need proven session facts; both
 * rejections happen before any session is created.
 */
function enforceDispatchGuards(input: SpawnMembersInput, member: TeamSpecMember): void {
  if (member.kind !== "subagent_type") return

  let gateRole = false
  try {
    resolveGateRoleName(member.subagent_type)
    gateRole = true
  } catch {
    gateRole = false
  }
  if (gateRole) {
    throw new TeamRuntimeError(
      `member '${member.name}' uses gate-only role '${member.subagent_type}', which cannot run as a team member; dispatch it through the final gate instead`,
      "member_start_rejected",
      input.teamRunId,
    )
  }

  const denial = invocationGateDenial(member.subagent_type)
  if (denial === undefined) return
  const verdict = input.planGate !== undefined ? evaluatePlanGate(input.planGate) : undefined
  if (verdict?.allowed !== true) {
    throw new TeamRuntimeError(
      `member '${member.name}' is plan-gated and cannot start: ${verdict?.reason ?? denial}`,
      "member_start_rejected",
      input.teamRunId,
    )
  }
}

async function spawnOneMember(input: SpawnMembersInput, member: TeamSpecMember): Promise<SpawnedMember> {
  enforceDispatchGuards(input, member)

  const model = input.models?.[member.name]
  const request: TeamMemberStartDraft = {
    teamRunId: input.teamRunId,
    memberName: member.name,
    title: `team ${input.teamRunId}: ${member.name}`,
    parentSessionId: input.parentSessionId,
    directory: input.directory,
    prompt: buildMemberPrompt(input.spec, member),
  }
  if (member.kind === "subagent_type") request.agent = member.subagent_type
  if (member.worktreePath !== undefined) request.worktreeDirectory = member.worktreePath
  if (model !== undefined) request.model = model
  if (input.teamConfig !== undefined) {
    request.memberEnv = buildMemberExtensionEnv({
      teamRunId: input.teamRunId,
      memberName: member.name,
      taskId: member.name,
      teamConfig: JSON.stringify({
        ...input.teamConfig,
        members: input.spec.members.map((candidate) => candidate.name),
      }),
    })
  }
  const started = await input.createAndStartMember(request)
  const childSessionId = started.sessionId
  if (!childSessionId) {
    throw new TeamRuntimeError(
      `member '${member.name}' session creation returned no session id`,
      "member_start_rejected",
      input.teamRunId,
    )
  }

  const extensionApplied = started.memberExtensionApplied === true
  const messaging = extensionApplied
    ? { mode: "member-extension" as const }
    : {
      mode: "host-injection" as const,
      gap: {
        code: "member_extension_not_applied" as const,
        message: started.messagingGap
          ?? `member '${member.name}' started without the OMO_TEAM_* extension; the host must deliver its inbox through the SDK prompt queue`,
      },
    }

  const spawned: SpawnedMember = {
    name: member.name,
    sessionId: childSessionId,
    status: "running",
    agentType: input.spec.leadAgentId === member.name ? "leader" : "general-purpose",
    messaging,
  }
  const withRole = member.kind === "subagent_type"
    ? { ...spawned, subagent_type: member.subagent_type }
    : { ...spawned, category: member.category }
  return model === undefined ? withRole : { ...withRole, model }
}

// Every member bootstrap frames the coordination protocol first so members
// end their opening turn while staying resident for injected follow-ups.
function buildMemberPrompt(spec: TeamSpec, member: TeamSpecMember): string {
  const role = member.prompt
    ?? `You are team member '${member.name}' in team '${spec.name}'.`
  return [
    `You are '${member.name}', a member of team '${spec.name}' running under the native OpenCode team runtime.`,
    "Work arrives as injected follow-up messages from the lead and other members.",
    "After completing any immediate instructions below, report back to the lead, then end your turn and wait for the next injected message.",
    role,
  ].join("\n\n")
}
