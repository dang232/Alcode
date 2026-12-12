/**
 * events.js — the one wire builder for Agent Workspace updates.
 *
 * Every workspace transition rides the existing Alcode UI broadcaster as an
 * `alcode:workspace.<kind>.updated` payload. The controller, the Watcher and
 * the integration/baseline seams all build those payloads here so a consumer
 * never sees two shapes for one transition, and the UI sync vocabulary
 * (`packages/ui/src/lib/opencode/events.ts`) can parse one family.
 *
 * The builder is transport-agnostic. The WebSocket frame already carries a
 * directory, but the SSE bridge writes the payload alone, so the workspace
 * directory is also copied into `properties.directory`; the browser pipeline
 * routes the event from either transport into that directory store.
 */

import { WORKSPACE_EVENT_TYPE_PREFIX } from '../event-stream/protocol.js';

export const WORKSPACE_EVENT_KINDS = Object.freeze([
  'run',
  'task',
  'agent',
  'actor',
  'watcher',
  'baseline',
  'integration',
  'artifact',
  'check',
  'approval',
]);

const KIND_SET = new Set(WORKSPACE_EVENT_KINDS);

/** Wire type for one workspace event kind. */
export function workspaceEventType(kind) {
  if (!KIND_SET.has(kind)) {
    throw new TypeError(`unknown workspace event kind: ${String(kind)}`);
  }
  return `${WORKSPACE_EVENT_TYPE_PREFIX}${kind}.updated`;
}

const compact = (value) => {
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) result[key] = entry;
  }
  return result;
};

/**
 * Builds one workspace event. `properties` is the payload the UI reducer
 * upserts; `directory` is optional and only required when the event is
 * broadcast on a transport that does not carry a frame directory (SSE).
 */
export function buildWorkspaceEvent(kind, properties, directory) {
  const payload = compact(properties);
  if (typeof directory === 'string' && directory.length > 0) payload.directory = directory;
  return { type: workspaceEventType(kind), properties: payload };
}

/** The run's overall status moved; status is the team-core projection. */
export const buildWorkspaceRunEvent = (input, directory) => buildWorkspaceEvent('run', {
  teamRunId: input.teamRunId,
  status: input.status,
  runtimeStatus: input.runtimeStatus,
  goalId: input.goalId,
  updatedAt: input.updatedAt,
}, directory);

/** One visible actor's status moved. The actor row is complete, not a patch. */
export const buildWorkspaceActorEvent = (actor, directory) => buildWorkspaceEvent('actor', {
  teamRunId: actor.teamRunId,
  actor,
}, directory);

/**
 * One task row moved. `task` carries a complete row; the state projection
 * event replaces the run's authoritative queues instead.
 */
export const buildWorkspaceTaskEvent = (task, directory) => buildWorkspaceEvent('task', {
  teamRunId: task.teamRunId,
  task: {
    taskId: String(task.id),
    subject: task.subject,
    status: task.status,
    owner: task.owner,
    updatedAt: task.updatedAt,
  },
  updatedAt: task.updatedAt,
}, directory);

/** The controller's authoritative task-state projection for one run. */
export const buildWorkspaceTaskSnapshotEvent = (input, directory) => buildWorkspaceEvent('task', {
  teamRunId: input.teamRunId,
  cap: input.cap,
  taskStates: input.taskStates,
  updatedAt: input.updatedAt,
}, directory);

/** One agent instance and the model it actually runs. */
export const buildWorkspaceAgentEvent = (input, directory) => buildWorkspaceEvent('agent', {
  teamRunId: input.teamRunId,
  agent: input.agent,
}, directory);

/** The Watcher's observation of one run. */
export const buildWorkspaceWatcherEvent = (input, directory) => buildWorkspaceEvent('watcher', {
  teamRunId: input.teamRunId,
  paused: input.paused,
  runtimeStatus: input.runtimeStatus,
  cancel: input.cancel ?? null,
  stuckTaskIds: input.stuckTaskIds ?? [],
  failedTaskIds: input.failedTaskIds ?? [],
  retriedTaskIds: input.retriedTaskIds ?? [],
  admission: input.admission,
  restored: input.restored,
  error: input.error,
  at: input.at,
}, directory);

/** The declared dirty/clean baseline for a run. */
export const buildWorkspaceBaselineEvent = (input, directory) => buildWorkspaceEvent('baseline', {
  teamRunId: input.teamRunId,
  baselineId: input.baselineId,
  mode: input.mode,
  contentRevision: input.contentRevision,
  baseCommit: input.baseCommit,
  dirty: input.dirty,
  status: input.status,
  workerCount: input.workerCount,
  updatedAt: input.updatedAt,
}, directory);

/** The canonical integration candidate changed state. */
export const buildWorkspaceIntegrationEvent = (input, directory) => buildWorkspaceEvent('integration', {
  teamRunId: input.teamRunId,
  candidateId: input.candidateId,
  contentHash: input.contentHash,
  status: input.status,
  revision: input.revision,
  baselineId: input.baselineId,
  branch: input.branch,
  patches: input.patches ?? [],
  conflicts: input.conflicts ?? [],
  followUpTaskIds: input.followUpTaskIds ?? [],
  updatedAt: input.updatedAt,
}, directory);

/** An immutable artifact version appeared. */
const buildWorkspaceArtifactEvent = (artifact, directory) => buildWorkspaceEvent('artifact', {
  teamRunId: artifact.teamRunId,
  artifact,
}, directory);

/** One verification check/evidence row changed. */
const buildWorkspaceCheckEvent = (check, directory) => buildWorkspaceEvent('check', {
  teamRunId: check.teamRunId,
  check,
}, directory);

/** One approval request or decision changed. */
export const buildWorkspaceApprovalEvent = (approval, directory) => buildWorkspaceEvent('approval', {
  teamRunId: approval.teamRunId,
  approval,
}, directory);
