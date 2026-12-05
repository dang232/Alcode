import type { I18nKey } from "@/lib/i18n"
import type {
  WorkspaceActorKind,
  WorkspaceActorStatus,
  WorkspaceApprovalRow,
  WorkspaceBaselineMode,
  WorkspaceCheckRow,
  WorkspaceIntegrationRow,
  WorkspaceRunStatus,
  WorkspaceTaskRowStatus,
} from "@/lib/opencode/events"

/**
 * Typed labels for Agent Workspace status rows.
 *
 * The workspace view renders enums, never prose. Keeping the enum-to-key map
 * here means every surface names the same state with the same translated
 * text, and `tsc` fails when a new status reaches the view without a key.
 */

export type WorkspaceEventKind =
  | "run"
  | "task"
  | "agent"
  | "actor"
  | "watcher"
  | "baseline"
  | "integration"
  | "artifact"
  | "check"
  | "approval"

const RUN_STATUS_KEYS = {
  planning: "workspace.status.run.planning",
  running: "workspace.status.run.running",
  paused: "workspace.status.run.paused",
  blocked: "workspace.status.run.blocked",
  completed: "workspace.status.run.completed",
  failed: "workspace.status.run.failed",
  cancelled: "workspace.status.run.cancelled",
} satisfies Record<WorkspaceRunStatus, I18nKey>

const TASK_STATUS_KEYS = {
  pending: "workspace.status.task.pending",
  claimed: "workspace.status.task.claimed",
  in_progress: "workspace.status.task.inProgress",
  running: "workspace.status.task.running",
  queued: "workspace.status.task.queued",
  blocked: "workspace.status.task.blocked",
  completed: "workspace.status.task.completed",
  deleted: "workspace.status.task.deleted",
} satisfies Record<WorkspaceTaskRowStatus, I18nKey>

const ACTOR_KIND_KEYS = {
  "team-lead": "workspace.actor.kind.teamLead",
  "ai-hr": "workspace.actor.kind.aiHr",
  specialist: "workspace.actor.kind.specialist",
  "qa-review": "workspace.actor.kind.qaReview",
  controller: "workspace.actor.kind.controller",
  factory: "workspace.actor.kind.factory",
  watcher: "workspace.actor.kind.watcher",
} satisfies Record<WorkspaceActorKind, I18nKey>

const ACTOR_STATUS_KEYS = {
  idle: "workspace.actor.status.idle",
  running: "workspace.actor.status.running",
  waiting: "workspace.actor.status.waiting",
  completed: "workspace.actor.status.completed",
  failed: "workspace.actor.status.failed",
  cancelled: "workspace.actor.status.cancelled",
} satisfies Record<WorkspaceActorStatus, I18nKey>

const BASELINE_MODE_KEYS = {
  "snapshot-current-work": "workspace.baseline.mode.snapshotCurrentWork",
  "clean-repository": "workspace.baseline.mode.cleanRepository",
} satisfies Record<WorkspaceBaselineMode, I18nKey>

const INTEGRATION_STATUS_KEYS = {
  pending: "workspace.integration.status.pending",
  integrating: "workspace.integration.status.integrating",
  ready: "workspace.integration.status.ready",
  blocked: "workspace.integration.status.blocked",
  failed: "workspace.integration.status.failed",
} satisfies Record<WorkspaceIntegrationRow["status"], I18nKey>

const CHECK_STATUS_KEYS = {
  pending: "workspace.check.status.pending",
  pass: "workspace.check.status.passed",
  fail: "workspace.check.status.failed",
  blocked: "workspace.check.status.blocked",
} satisfies Record<WorkspaceCheckRow["status"], I18nKey>

const APPROVAL_STATUS_KEYS = {
  pending: "workspace.approval.status.pending",
  approved: "workspace.approval.status.approved",
  rejected: "workspace.approval.status.rejected",
} satisfies Record<WorkspaceApprovalRow["status"], I18nKey>

const ARTIFACT_STATUS_KEYS = {
  available: "workspace.artifact.status.available",
  restored: "workspace.artifact.status.restored",
} satisfies Record<"available" | "restored", I18nKey>

const EVENT_KEYS = {
  run: "workspace.event.run",
  task: "workspace.event.task",
  agent: "workspace.event.agent",
  actor: "workspace.event.actor",
  watcher: "workspace.event.watcher",
  baseline: "workspace.event.baseline",
  integration: "workspace.event.integration",
  artifact: "workspace.event.artifact",
  check: "workspace.event.check",
  approval: "workspace.event.approval",
} satisfies Record<WorkspaceEventKind, I18nKey>

export type WorkspaceStatusItem =
  | { kind: "run"; status: WorkspaceRunStatus }
  | { kind: "task"; status: WorkspaceTaskRowStatus }
  | { kind: "actor"; actorKind: WorkspaceActorKind; status: WorkspaceActorStatus }
  | { kind: "baseline"; mode: WorkspaceBaselineMode; status: "ready" | "failed" }
  | { kind: "integration"; status: WorkspaceIntegrationRow["status"] }
  | { kind: "check"; status: WorkspaceCheckRow["status"] }
  | { kind: "approval"; status: WorkspaceApprovalRow["status"] }
  | { kind: "artifact"; status: "available" | "restored" }

/** Every translated label one status item shows, in reading order. */
export function workspaceStatusItemKeys(item: WorkspaceStatusItem): I18nKey[] {
  switch (item.kind) {
    case "run":
      return [RUN_STATUS_KEYS[item.status]]
    case "task":
      return [TASK_STATUS_KEYS[item.status]]
    case "actor":
      return [ACTOR_KIND_KEYS[item.actorKind], ACTOR_STATUS_KEYS[item.status]]
    case "baseline":
      return [BASELINE_MODE_KEYS[item.mode], item.status === "ready" ? "workspace.baseline.status.ready" : "workspace.baseline.status.failed"]
    case "integration":
      return [INTEGRATION_STATUS_KEYS[item.status]]
    case "check":
      return [CHECK_STATUS_KEYS[item.status]]
    case "approval":
      return [APPROVAL_STATUS_KEYS[item.status]]
    case "artifact":
      return [ARTIFACT_STATUS_KEYS[item.status]]
  }
}

export const workspaceEventLabelKey = (kind: WorkspaceEventKind): I18nKey => EVENT_KEYS[kind]

/** A team-core task status, including the queue words the event row adds. */
export const workspaceTaskStatusKey = (status: string): I18nKey => {
  switch (status) {
    case "pending":
      return TASK_STATUS_KEYS.pending
    case "claimed":
      return TASK_STATUS_KEYS.claimed
    case "in_progress":
      return TASK_STATUS_KEYS.in_progress
    case "running":
      return TASK_STATUS_KEYS.running
    case "queued":
      return TASK_STATUS_KEYS.queued
    case "blocked":
      return TASK_STATUS_KEYS.blocked
    case "completed":
      return TASK_STATUS_KEYS.completed
    case "deleted":
      return TASK_STATUS_KEYS.deleted
    default:
      return TASK_STATUS_KEYS.pending
  }
}

export const workspaceBaselineModeKey = (mode: WorkspaceBaselineMode): I18nKey => BASELINE_MODE_KEYS[mode]

export const workspaceIntegrationStatusKey = (status: WorkspaceIntegrationRow["status"]): I18nKey =>
  INTEGRATION_STATUS_KEYS[status]

export const workspaceCheckStatusKey = (status: WorkspaceCheckRow["status"]): I18nKey => CHECK_STATUS_KEYS[status]

export const workspaceApprovalStatusKey = (status: WorkspaceApprovalRow["status"]): I18nKey =>
  APPROVAL_STATUS_KEYS[status]

export const workspaceActorKindKey = (kind: WorkspaceActorKind): I18nKey => ACTOR_KIND_KEYS[kind]

export const workspaceActorStatusKey = (status: WorkspaceActorStatus): I18nKey => ACTOR_STATUS_KEYS[status]

/** Kept exported so a caller can reject a kind at the boundary it owns. */
export const isWorkspaceEventKind = (value: string): value is WorkspaceEventKind =>
  Object.prototype.hasOwnProperty.call(EVENT_KEYS, value)
