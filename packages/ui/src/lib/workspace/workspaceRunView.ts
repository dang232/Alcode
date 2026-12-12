/**
 * Typed projection for the Agent Workspace run surface.
 *
 * The server read model (`packages/web/server/lib/agent-workspace/run-view.js`)
 * is authoritative: it projects team-core runtime state, the sidecar, the
 * tasklist, baseline/integration records, the artifact store and the evidence
 * rows, then publishes the same document the Activity/DAG pane reads. This
 * module parses that payload, merges live `workspace.*` events over it, and
 * bounds every list so a run with thousands of tasks never builds thousands of
 * DOM rows at once.
 *
 * Nothing here calls `buildDagRunModel`: a controller-spawned child has no task
 * tool part, and the chat-derived graph would label it completed. Agent status
 * comes from the runtime/event row only.
 */

import { z } from 'zod';

import type { JsonValue } from '@alcode/sdk';

import type {
  WorkspaceActorKind,
  WorkspaceAgentRow,
  WorkspaceApprovalRow,
  WorkspaceArtifactRow,
  WorkspaceBaselineMode,
  WorkspaceCheckRow,
  WorkspaceIntegrationRow,
  WorkspaceRunRow,
  WorkspaceTaskRow,
  WorkspaceWatcherRow,
} from '@/lib/opencode/events';
import type { WorkspaceActor } from '@/lib/agentWorkspaceContracts';

export const WORKSPACE_RUN_ROW_LIMIT = 120;
export const WORKSPACE_TIMELINE_LIMIT = 200;

const idSchema = z.string().min(1);
const hashSchema = z.string();
const timestampSchema = z.number().finite().nullable();

const modelSchema = z.object({
  providerID: z.string(),
  modelID: z.string(),
  variant: z.string().optional(),
});

const selectionMemberSchema = z.object({
  key: z.string(),
  agentName: z.string(),
  role: z.string().optional(),
  definitionId: z.string().optional(),
  snapshotId: z.string().optional(),
  contentHash: z.string().optional(),
}).passthrough();

const selectionSchema = z.object({
  mode: z.enum(['auto', 'explicit']),
  source: z.enum(['packs', 'ai-hr', 'planner', 'user-team']).optional(),
  reason: z.string(),
  teamId: z.string(),
  packs: z.array(z.string()).optional(),
  matchedSignals: z.array(z.string()).optional(),
  leader: selectionMemberSchema,
  members: z.array(selectionMemberSchema),
  selectedAt: z.number().optional(),
}).passthrough();

const capsSchema = z.object({
  maxMembers: z.number().optional(),
  maxParallelMembers: z.number().optional(),
  maxMessagesPerRun: z.number().optional(),
  maxWallClockMinutes: z.number().optional(),
  maxMemberTurns: z.number().optional(),
  maxTokens: z.number().optional(),
  maxCostUsd: z.number().optional(),
  maxTasks: z.number().optional(),
  maxRetries: z.number().optional(),
}).passthrough();

const runSchema = z.object({
  teamRunId: idSchema,
  teamName: z.string(),
  goal: z.object({ objective: z.string(), strategy: z.string().optional() }).passthrough(),
  status: z.enum(['planning', 'running', 'paused', 'blocked', 'completed', 'failed', 'cancelled']),
  runtimeStatus: z.string(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  selection: selectionSchema.nullable(),
  caps: capsSchema,
  baselineId: z.string().nullable(),
  integrationCandidateId: z.string().nullable(),
  artifactRefCount: z.number(),
  evidenceRefCount: z.number(),
  approvalCount: z.number(),
  aiHrSelection: z.boolean(),
}).passthrough();

const supervisionSchema = z.object({
  outcome: z.literal('failed'),
  reason: z.string(),
  at: z.number(),
}).passthrough();

const assignmentSchema = z.object({
  event: z.string(),
  attempt: z.number(),
  owner: z.string().optional(),
  childSessionId: z.string().optional(),
  status: z.string().optional(),
  reason: z.string().optional(),
  at: z.number(),
}).passthrough();

const taskSchema = z.object({
  id: idSchema,
  subject: z.string(),
  description: z.string(),
  status: z.string(),
  owner: z.string().nullable(),
  blocks: z.array(z.string()),
  blockedBy: z.array(z.string()),
  activeForm: z.string().nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  metadata: z.object({
    taskKey: z.string().nullable(),
    instanceKey: z.string().nullable(),
    childSessionId: z.string().nullable(),
    attempt: z.number().nullable(),
    acceptanceCriteria: z.array(z.string()),
    writeScope: z.array(z.string()),
    baselineId: z.string().nullable(),
    integrationCandidateId: z.string().nullable(),
    supervision: supervisionSchema.nullable(),
    assignmentHistory: z.array(assignmentSchema),
  }).passthrough(),
  metadataError: z.string().optional(),
}).passthrough();

const agentSchema = z.object({
  instanceKey: idSchema,
  name: z.string(),
  kind: z.enum(['team-lead', 'ai-hr', 'specialist', 'qa-review', 'controller', 'factory', 'watcher']),
  role: z.string().nullable(),
  status: z.enum(['idle', 'running', 'waiting', 'completed', 'failed', 'cancelled']),
  model: modelSchema.nullable(),
  sessionId: z.string().nullable(),
  taskId: z.string().nullable(),
  definitionSnapshotId: z.string().nullable(),
  definitionSnapshotHash: z.string().nullable(),
  worktreePath: z.string().nullable(),
});

const actorSchema = z.object({
  actorId: idSchema,
  kind: z.enum(['team-lead', 'ai-hr', 'specialist', 'qa-review', 'controller', 'factory', 'watcher']),
  name: z.string(),
  status: z.enum(['idle', 'running', 'waiting', 'completed', 'failed', 'cancelled']),
  sessionId: z.string().optional(),
  instanceId: z.string().optional(),
  updatedAt: z.number(),
});

const cancelSchema = z.object({
  state: z.enum(['cancelling', 'cancelled']),
  requestedAt: z.number(),
  settled: z.boolean(),
  settledAt: z.number().optional(),
  cancelledSessionIds: z.array(z.string()),
  retainedWorktrees: z.array(z.string()),
  failures: z.array(z.object({ name: z.string(), sessionId: z.string().optional(), message: z.string() }).passthrough()),
}).passthrough();

const watcherSchema = z.object({
  paused: z.boolean(),
  cancel: cancelSchema.nullable(),
  source: z.string().optional(),
  runtimeStatus: z.string().optional(),
  stuckTaskIds: z.array(z.string()).optional(),
  failedTaskIds: z.array(z.string()).optional(),
  retriedTaskIds: z.array(z.string()).optional(),
  error: z.object({ code: z.string(), message: z.string() }).passthrough().optional(),
  at: z.number().optional(),
}).passthrough();

const nestedBaselineSchema = z.object({
  relativePath: z.string(),
  baseCommit: z.string(),
  contentRevision: z.string(),
  trackedContentHash: z.string(),
  untrackedContentHash: z.string(),
}).passthrough();

const baselineSchema = z.object({
  baselineId: idSchema,
  mode: z.enum(['snapshot-current-work', 'clean-repository']),
  baseCommit: z.string(),
  contentRevision: z.string(),
  trackedContentHash: hashSchema,
  untrackedContentHash: hashSchema,
  untrackedFiles: z.array(z.string()),
  nested: z.array(nestedBaselineSchema),
  createdAt: z.number(),
  contentHash: z.string().nullable(),
  status: z.enum(['ready', 'failed']).optional(),
}).passthrough();

const patchSchema = z.object({
  taskId: z.string(),
  instanceId: z.string(),
  order: z.number(),
  status: z.enum(['pending', 'applied', 'conflict', 'skipped']),
  contentHash: z.string().optional(),
}).passthrough();

const conflictSchema = z.object({
  taskId: z.string(),
  paths: z.array(z.string()),
  followUpTaskId: z.string().optional(),
}).passthrough();

const integrationSchema = z.object({
  candidateId: idSchema,
  status: z.enum(['pending', 'integrating', 'ready', 'blocked', 'failed']),
  baselineId: z.string(),
  baseCommit: z.string(),
  branch: z.string(),
  worktreePath: z.string(),
  revision: z.string(),
  contentHash: hashSchema,
  patches: z.array(patchSchema),
  conflicts: z.array(conflictSchema),
  followUpTaskIds: z.array(z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
}).passthrough();

const calculationSchema = z.object({
  inputsHash: z.string(),
  formula: z.string(),
  label: z.enum(['actual', 'estimate', 'forecast']),
  validated: z.boolean(),
}).passthrough();

const provenanceSchema = z.object({
  createdBy: z.enum(['agent', 'user', 'system']),
  instanceId: z.string().optional(),
  definitionSnapshotId: z.string().optional(),
  sourceRefs: z.array(z.string()),
  calculation: calculationSchema.optional(),
}).passthrough();

const artifactSchema = z.object({
  artifactId: idSchema,
  teamRunId: z.string(),
  taskId: z.string(),
  versionNumber: z.number(),
  contentHash: hashSchema,
  mediaType: z.string(),
  byteSize: z.number(),
  filename: z.string(),
  provenance: provenanceSchema,
  createdAt: z.number(),
}).passthrough();

const checkSchema = z.object({
  evidenceId: idSchema,
  teamRunId: z.string(),
  taskId: z.string().optional(),
  instanceId: z.string().optional(),
  kind: z.enum(['test', 'build', 'typecheck', 'lint', 'review', 'finance', 'artifact', 'gate', 'manual']),
  status: z.enum(['pending', 'pass', 'fail', 'blocked']),
  summary: z.string(),
  command: z.string().optional(),
  exitCode: z.number().optional(),
  revision: z.string().optional(),
  createdAt: z.number(),
}).passthrough();

export const approvalSchema = z.object({
  id: idSchema,
  teamRunId: z.string(),
  action: z.string(),
  status: z.enum(['pending', 'approved', 'rejected']),
  requestedAt: z.number(),
  decidedAt: z.number().optional(),
  decidedBy: z.string().optional(),
  reason: z.string().optional(),
  target: z.string().optional(),
  candidateId: z.string().optional(),
  revision: z.string().optional(),
  fingerprint: z.string().optional(),
  requestedBy: z.string().optional(),
  expiresAt: z.number().optional(),
}).passthrough();

const unavailableSchema = z.object({
  artifacts: z.string().nullable(),
  checks: z.string().nullable(),
  watcher: z.string().nullable(),
  records: z.array(z.object({ slice: z.string(), message: z.string() }).passthrough()).optional(),
}).passthrough();

const snapshotSchema = z.object({
  written: z.boolean(),
  reason: z.string().optional(),
  path: z.string().optional(),
}).passthrough();

const viewSchema = z.object({
  version: z.literal(1),
  teamRunId: z.string(),
  anchorSessionId: z.string().nullable().optional(),
  generatedAt: z.number(),
  run: runSchema,
  tasks: z.array(taskSchema),
  agents: z.array(agentSchema),
  actors: z.array(actorSchema),
  watcher: watcherSchema.nullable(),
  baseline: baselineSchema.nullable(),
  integration: integrationSchema.nullable(),
  artifacts: z.array(artifactSchema),
  checks: z.array(checkSchema),
  approvals: z.array(approvalSchema),
  unavailable: unavailableSchema,
  snapshot: snapshotSchema,
}).passthrough();

export type WorkspaceRunViewRun = z.infer<typeof runSchema>;
export type WorkspaceRunViewSelection = z.infer<typeof selectionSchema>;
export type WorkspaceRunViewTask = z.infer<typeof taskSchema>;
export type WorkspaceRunViewAgent = z.infer<typeof agentSchema>;
export type WorkspaceRunViewActor = z.infer<typeof actorSchema>;
export type WorkspaceRunViewWatcher = z.infer<typeof watcherSchema>;
export type WorkspaceRunViewBaseline = z.infer<typeof baselineSchema>;
export type WorkspaceRunViewIntegration = z.infer<typeof integrationSchema>;
export type WorkspaceRunViewArtifact = z.infer<typeof artifactSchema>;
export type WorkspaceRunViewCheck = z.infer<typeof checkSchema>;
export type WorkspaceRunViewApproval = z.infer<typeof approvalSchema>;
export type WorkspaceRunViewDoc = z.infer<typeof viewSchema>;

/** Malformed is unknown, never a partial run. */
export const parseWorkspaceRunView = (raw: JsonValue): WorkspaceRunViewDoc | null => {
  const parsed = viewSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

export type WorkspaceLiveRows = {
  run: WorkspaceRunRow | undefined;
  tasks: WorkspaceTaskRow[];
  agents: Array<WorkspaceAgentRow & { teamRunId: string }>;
  actors: WorkspaceActor[];
  watcher: WorkspaceWatcherRow | undefined;
  baseline: {
    teamRunId: string;
    baselineId: string;
    mode?: WorkspaceBaselineMode;
    contentRevision?: string;
    baseCommit?: string;
    dirty?: boolean;
    status: 'ready' | 'failed';
    workerCount: number;
    updatedAt: number;
  } | undefined;
  integrations: WorkspaceIntegrationRow[];
  artifacts: WorkspaceArtifactRow[];
  checks: WorkspaceCheckRow[];
  approvals: WorkspaceApprovalRow[];
};

const newerOrEqual = (live: number, doc: number | null | undefined): boolean =>
  doc === null || doc === undefined || live >= doc;

/**
 * Merge the live event rows over the authoritative document. A row older than
 * the document is ignored, and a missing live slice never erases the document.
 */
export const mergeWorkspaceRunView = (
  doc: WorkspaceRunViewDoc,
  live: WorkspaceLiveRows,
): WorkspaceRunViewDoc => {
  const tasks = doc.tasks.map((task) => {
    const row = live.tasks.find((candidate) => candidate.taskId === task.id);
    if (row === undefined || !newerOrEqual(row.updatedAt, task.updatedAt)) return task;
    return {
      ...task,
      subject: row.subject,
      status: row.status,
      owner: row.owner ?? null,
      updatedAt: row.updatedAt,
    };
  });

  const agentsByInstance = new Map(doc.agents.map((agent) => [agent.instanceKey, agent]));
  for (const row of live.agents) {
    if (row.teamRunId !== doc.teamRunId) continue;
    const existing = agentsByInstance.get(row.instanceKey);
    agentsByInstance.set(row.instanceKey, {
      instanceKey: row.instanceKey,
      name: row.name,
      kind: row.kind,
      role: existing?.role ?? null,
      status: row.status,
      model: row.model,
      sessionId: row.sessionId ?? existing?.sessionId ?? null,
      taskId: existing?.taskId ?? null,
      definitionSnapshotId: row.definitionSnapshotId ?? existing?.definitionSnapshotId ?? null,
      definitionSnapshotHash: row.definitionSnapshotHash ?? existing?.definitionSnapshotHash ?? null,
      worktreePath: existing?.worktreePath ?? null,
    });
  }
  const agents = [...agentsByInstance.values()].sort((left, right) => {
    const rank = (kind: WorkspaceActorKind): number =>
      kind === 'team-lead' ? 0 : kind === 'ai-hr' ? 1 : kind === 'qa-review' ? 3 : 2;
    return rank(left.kind) - rank(right.kind) || left.name.localeCompare(right.name);
  });

  const actorsById = new Map(doc.actors.map((actor) => [actor.actorId, actor]));
  for (const row of live.actors) {
    if (row.teamRunId !== doc.teamRunId) continue;
    actorsById.set(row.actorId, row);
  }

  const watcher = live.watcher === undefined || live.watcher.teamRunId !== doc.teamRunId
    ? doc.watcher
    : {
      ...(doc.watcher ?? { paused: live.watcher.paused, cancel: live.watcher.cancel, source: 'event-stream' }),
      paused: live.watcher.paused,
      cancel: live.watcher.cancel,
      runtimeStatus: live.watcher.runtimeStatus,
      stuckTaskIds: live.watcher.stuckTaskIds,
      failedTaskIds: live.watcher.failedTaskIds,
      retriedTaskIds: live.watcher.retriedTaskIds,
      error: live.watcher.error,
      at: live.watcher.at,
      source: 'event-stream',
    };

  const baseline = live.baseline === undefined || live.baseline.teamRunId !== doc.teamRunId
    ? doc.baseline
    : {
      baselineId: live.baseline.baselineId,
      mode: live.baseline.mode ?? doc.baseline?.mode ?? 'snapshot-current-work',
      baseCommit: live.baseline.baseCommit ?? doc.baseline?.baseCommit ?? '',
      contentRevision: live.baseline.contentRevision ?? doc.baseline?.contentRevision ?? '',
      trackedContentHash: doc.baseline?.trackedContentHash ?? '',
      untrackedContentHash: doc.baseline?.untrackedContentHash ?? '',
      untrackedFiles: doc.baseline?.untrackedFiles ?? [],
      nested: doc.baseline?.nested ?? [],
      createdAt: doc.baseline?.createdAt ?? live.baseline.updatedAt,
      contentHash: doc.baseline?.contentHash ?? null,
      status: live.baseline.status,
      dirty: live.baseline.dirty,
      workerCount: live.baseline.workerCount,
    };

  const integrationRow = [...live.integrations]
    .filter((row) => row.teamRunId === doc.teamRunId)
    .sort((left, right) => right.updatedAt - left.updatedAt)[0];
  const integration = integrationRow === undefined || doc.integration === null
    ? doc.integration
    : {
      ...doc.integration,
      status: integrationRow.status,
      revision: integrationRow.revision,
      contentHash: integrationRow.contentHash,
      baselineId: integrationRow.baselineId,
      branch: integrationRow.branch ?? doc.integration.branch,
      patches: integrationRow.patches,
      conflicts: integrationRow.conflicts,
      followUpTaskIds: integrationRow.followUpTaskIds,
      updatedAt: integrationRow.updatedAt,
    };

  const artifactsById = new Map(doc.artifacts.map((artifact) => [artifact.artifactId, artifact]));
  for (const row of live.artifacts) {
    if (row.teamRunId !== doc.teamRunId) continue;
    const existing = artifactsById.get(row.artifactId);
    artifactsById.set(row.artifactId, {
      artifactId: row.artifactId,
      teamRunId: row.teamRunId,
      taskId: row.taskId,
      versionNumber: row.versionNumber,
      contentHash: row.contentHash,
      mediaType: row.mediaType,
      byteSize: row.byteSize,
      filename: row.filename,
      provenance: existing?.provenance ?? { createdBy: 'agent', sourceRefs: [] },
      createdAt: row.createdAt,
    });
  }
  const artifacts = [...artifactsById.values()].sort((left, right) =>
    left.filename.localeCompare(right.filename) || right.versionNumber - left.versionNumber);

  const checksById = new Map(doc.checks.map((check) => [check.evidenceId, check]));
  for (const row of live.checks) {
    if (row.teamRunId !== doc.teamRunId || checksById.has(row.evidenceId)) continue;
    const check: WorkspaceRunViewCheck = {
      evidenceId: row.evidenceId,
      teamRunId: row.teamRunId,
      kind: row.kind,
      status: row.status,
      summary: row.summary,
      createdAt: row.createdAt,
    };
    if (row.taskId !== undefined) check.taskId = row.taskId;
    if (row.instanceId !== undefined) check.instanceId = row.instanceId;
    checksById.set(row.evidenceId, check);
  }
  const checks = [...checksById.values()].sort((left, right) => right.createdAt - left.createdAt);

  const approvalsById = new Map(doc.approvals.map((approval) => [approval.id, approval]));
  for (const row of live.approvals) {
    if (row.teamRunId !== doc.teamRunId) continue;
    const existing = approvalsById.get(row.id);
    const approval: WorkspaceRunViewApproval = {
      id: row.id,
      teamRunId: row.teamRunId,
      action: row.action,
      status: row.status,
      requestedAt: row.requestedAt,
    };
    const decidedAt = row.decidedAt ?? existing?.decidedAt;
    if (decidedAt !== undefined) approval.decidedAt = decidedAt;
    const reason = row.reason ?? existing?.reason;
    if (reason !== undefined) approval.reason = reason;
    // The event row may carry the full binding. Keep it when present and fall back to the sidecar
    // row, so a live update cannot strip the fields the decision control needs.
    const target = row.target ?? existing?.target;
    if (target !== undefined) approval.target = target;
    const candidateId = row.candidateId ?? existing?.candidateId;
    if (candidateId !== undefined) approval.candidateId = candidateId;
    const revision = row.revision ?? existing?.revision;
    if (revision !== undefined) approval.revision = revision;
    const fingerprint = row.fingerprint ?? existing?.fingerprint;
    if (fingerprint !== undefined) approval.fingerprint = fingerprint;
    const requestedBy = row.requestedBy ?? existing?.requestedBy;
    if (requestedBy !== undefined) approval.requestedBy = requestedBy;
    const expiresAt = row.expiresAt ?? existing?.expiresAt;
    if (expiresAt !== undefined) approval.expiresAt = expiresAt;
    approvalsById.set(row.id, approval);
  }
  const approvals = [...approvalsById.values()].sort((left, right) => right.requestedAt - left.requestedAt);

  return {
    ...doc,
    tasks,
    agents,
    actors: [...actorsById.values()],
    watcher,
    baseline,
    integration,
    artifacts,
    checks,
    approvals,
  };
};

export const boundRows = <T>(rows: readonly T[], limit = WORKSPACE_RUN_ROW_LIMIT) => ({
  rows: rows.length > limit ? rows.slice(0, limit) : [...rows],
  hidden: Math.max(0, rows.length - limit),
});

export type WorkspaceTimelineEntry = {
  id: string;
  kind: 'run' | 'task' | 'agent' | 'actor' | 'watcher' | 'baseline' | 'integration' | 'artifact' | 'check' | 'approval';
  at: number;
  title: string;
  detail: string | null;
};

/** The latest transition of every run entity, newest first, bounded. */
export const buildWorkspaceTimeline = (doc: WorkspaceRunViewDoc): WorkspaceTimelineEntry[] => {
  const entries: WorkspaceTimelineEntry[] = [];
  const at = (value: number | null | undefined): number =>
    (value === null || value === undefined || !Number.isFinite(value) ? 0 : value);
  entries.push({
    id: `run:${doc.teamRunId}`,
    kind: 'run',
    at: at(doc.run.updatedAt ?? doc.run.createdAt ?? doc.generatedAt),
    title: doc.run.goal.objective,
    detail: doc.run.status,
  });
  for (const task of doc.tasks) {
    entries.push({
      id: `task:${task.id}`,
      kind: 'task',
      at: at(task.updatedAt ?? task.createdAt),
      title: task.subject,
      detail: task.status,
    });
  }
  for (const agent of doc.agents) {
    entries.push({
      id: `agent:${agent.instanceKey}`,
      kind: 'agent',
      at: at(doc.generatedAt),
      title: agent.name,
      detail: agent.status,
    });
  }
  for (const actor of doc.actors) {
    entries.push({
      id: `actor:${actor.actorId}`,
      kind: 'actor',
      at: at(actor.updatedAt),
      title: actor.name,
      detail: `${actor.kind} · ${actor.status}`,
    });
  }
  if (doc.watcher !== null) {
    entries.push({
      id: `watcher:${doc.teamRunId}`,
      kind: 'watcher',
      at: at(doc.watcher.at ?? doc.generatedAt),
      title: 'watcher',
      detail: doc.watcher.paused ? 'paused' : doc.watcher.runtimeStatus ?? null,
    });
  }
  if (doc.baseline !== null) {
    entries.push({
      id: `baseline:${doc.baseline.baselineId}`,
      kind: 'baseline',
      at: at(doc.baseline.createdAt),
      title: doc.baseline.mode,
      detail: doc.baseline.baseCommit || null,
    });
  }
  if (doc.integration !== null) {
    entries.push({
      id: `integration:${doc.integration.candidateId}`,
      kind: 'integration',
      at: at(doc.integration.updatedAt),
      title: doc.integration.candidateId,
      detail: doc.integration.status,
    });
  }
  for (const artifact of doc.artifacts) {
    entries.push({
      id: `artifact:${artifact.artifactId}`,
      kind: 'artifact',
      at: at(artifact.createdAt),
      title: artifact.filename,
      detail: `v${artifact.versionNumber}`,
    });
  }
  for (const check of doc.checks) {
    entries.push({
      id: `check:${check.evidenceId}`,
      kind: 'check',
      at: at(check.createdAt),
      title: check.summary,
      detail: `${check.kind} · ${check.status}`,
    });
  }
  for (const approval of doc.approvals) {
    entries.push({
      id: `approval:${approval.id}`,
      kind: 'approval',
      at: at(approval.decidedAt ?? approval.requestedAt),
      title: approval.action,
      detail: approval.status,
    });
  }
  return entries.sort((left, right) => right.at - left.at).slice(0, WORKSPACE_TIMELINE_LIMIT);
};

/** The gate verdict the Checks tab headlines, or null when no gate row exists. */
export const workspaceGateCheck = (doc: WorkspaceRunViewDoc): WorkspaceRunViewCheck | null =>
  doc.checks.find((check) => check.kind === 'gate') ?? null;

/** Finance evidence rows plus calculation-bearing artifacts, for the Checks tab. */
export const workspaceFinanceChecks = (doc: WorkspaceRunViewDoc): WorkspaceRunViewCheck[] =>
  doc.checks.filter((check) => check.kind === 'finance');

export const workspaceCalculations = (doc: WorkspaceRunViewDoc): Array<{
  artifactId: string;
  filename: string;
  versionNumber: number;
  label: 'actual' | 'estimate' | 'forecast';
  formula: string;
  validated: boolean;
}> => doc.artifacts.flatMap((artifact) => {
  const calculation = artifact.provenance.calculation;
  if (calculation === undefined) return [];
  return [{
    artifactId: artifact.artifactId,
    filename: artifact.filename,
    versionNumber: artifact.versionNumber,
    label: calculation.label,
    formula: calculation.formula,
    validated: calculation.validated,
  }];
});

/** Artifact versions grouped by filename, newest version first in each group. */
export const groupArtifactVersions = (artifacts: readonly WorkspaceRunViewArtifact[]): Array<{
  filename: string;
  versions: WorkspaceRunViewArtifact[];
}> => {
  const groups = new Map<string, WorkspaceRunViewArtifact[]>();
  for (const artifact of artifacts) {
    const group = groups.get(artifact.filename) ?? [];
    group.push(artifact);
    groups.set(artifact.filename, group);
  }
  return [...groups.entries()]
    .map(([filename, versions]) => ({
      filename,
      versions: [...versions].sort((left, right) => right.versionNumber - left.versionNumber),
    }))
    .sort((left, right) => left.filename.localeCompare(right.filename));
};

/** Dependency names for a task, resolved to readable labels. */
export const taskDependencyLabels = (tasks: readonly WorkspaceRunViewTask[], ids: readonly string[]): string[] => {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return ids.map((id) => byId.get(id)?.subject ?? `#${id}`);
};

/**
 * A degraded view built only from the live event rows when the read route is
 * not mounted. It is explicitly marked as partial so the surface can say which
 * slices (dependencies, provenance, checks) are missing instead of presenting
 * an event-only projection as the authoritative run.
 */
export const createLiveOnlyView = (
  teamRunId: string,
  live: WorkspaceLiveRows,
  anchorSessionId: string | null,
  now: number,
): WorkspaceRunViewDoc => {
  const integration = [...live.integrations]
    .filter((row) => row.teamRunId === teamRunId)
    .sort((left, right) => right.updatedAt - left.updatedAt)[0];
  return {
    version: 1,
    teamRunId,
    anchorSessionId,
    generatedAt: now,
    run: {
      teamRunId,
      teamName: teamRunId,
      goal: { objective: '', strategy: 'workspace' },
      status: live.run?.status ?? 'running',
      runtimeStatus: live.run?.runtimeStatus ?? 'unknown',
      createdAt: null,
      updatedAt: live.run?.updatedAt ?? null,
      selection: null,
      caps: {},
      baselineId: live.baseline?.baselineId ?? null,
      integrationCandidateId: integration?.candidateId ?? null,
      artifactRefCount: live.artifacts.length,
      evidenceRefCount: live.checks.length,
      approvalCount: live.approvals.length,
      aiHrSelection: live.actors.some((actor) => actor.kind === 'ai-hr'),
    },
    tasks: live.tasks.map((task) => ({
      id: task.taskId,
      subject: task.subject,
      description: '',
      status: task.status,
      owner: task.owner ?? null,
      blocks: [],
      blockedBy: [],
      activeForm: null,
      createdAt: null,
      updatedAt: task.updatedAt,
      metadata: {
        taskKey: null,
        instanceKey: null,
        childSessionId: null,
        attempt: null,
        acceptanceCriteria: [],
        writeScope: [],
        baselineId: null,
        integrationCandidateId: null,
        supervision: null,
        assignmentHistory: [],
      },
    })),
    agents: live.agents.map((agent) => ({
      instanceKey: agent.instanceKey,
      name: agent.name,
      kind: agent.kind,
      role: null,
      status: agent.status,
      model: agent.model,
      sessionId: agent.sessionId ?? null,
      taskId: null,
      definitionSnapshotId: agent.definitionSnapshotId ?? null,
      definitionSnapshotHash: agent.definitionSnapshotHash ?? null,
      worktreePath: null,
    })),
    actors: live.actors,
    watcher: live.watcher === undefined ? null : {
      paused: live.watcher.paused,
      cancel: live.watcher.cancel,
      runtimeStatus: live.watcher.runtimeStatus,
      stuckTaskIds: live.watcher.stuckTaskIds,
      failedTaskIds: live.watcher.failedTaskIds,
      retriedTaskIds: live.watcher.retriedTaskIds,
      error: live.watcher.error,
      at: live.watcher.at,
      source: 'event-stream',
    },
    baseline: live.baseline === undefined ? null : {
      baselineId: live.baseline.baselineId,
      mode: live.baseline.mode ?? 'snapshot-current-work',
      baseCommit: live.baseline.baseCommit ?? '',
      contentRevision: live.baseline.contentRevision ?? '',
      trackedContentHash: '',
      untrackedContentHash: '',
      untrackedFiles: [],
      nested: [],
      createdAt: live.baseline.updatedAt,
      contentHash: null,
      status: live.baseline.status,
    },
    integration: integration === undefined ? null : {
      candidateId: integration.candidateId,
      status: integration.status,
      baselineId: integration.baselineId,
      baseCommit: '',
      branch: integration.branch ?? '',
      worktreePath: '',
      revision: integration.revision,
      contentHash: integration.contentHash,
      patches: integration.patches,
      conflicts: integration.conflicts,
      followUpTaskIds: integration.followUpTaskIds,
      createdAt: integration.updatedAt,
      updatedAt: integration.updatedAt,
    },
    artifacts: live.artifacts.map((artifact) => ({
      artifactId: artifact.artifactId,
      teamRunId: artifact.teamRunId,
      taskId: artifact.taskId,
      versionNumber: artifact.versionNumber,
      contentHash: artifact.contentHash,
      mediaType: artifact.mediaType,
      byteSize: artifact.byteSize,
      filename: artifact.filename,
      provenance: { createdBy: 'agent', sourceRefs: [] },
      createdAt: artifact.createdAt,
    })),
    checks: live.checks,
    approvals: live.approvals,
    unavailable: {
      artifacts: 'no_run_view_route',
      checks: 'no_run_view_route',
      watcher: null,
      records: [{ slice: 'tasks', message: 'no_run_view_route' }],
    },
    snapshot: { written: false, reason: 'view_route_unavailable' },
  };
};

export type WorkspaceTaskBlocker =
  | { kind: 'blocked-by'; taskId: string; label: string }
  | { kind: 'watcher-stuck' }
  | { kind: 'watcher-failed' }
  | { kind: 'supervision'; reason: string };

export const taskBlockerReasons = (
  task: WorkspaceRunViewTask,
  doc: WorkspaceRunViewDoc,
): WorkspaceTaskBlocker[] => {
  const reasons: WorkspaceTaskBlocker[] = [];
  const tasksById = new Map(doc.tasks.map((candidate) => [candidate.id, candidate]));
  for (const dependency of task.blockedBy) {
    const blocker = tasksById.get(dependency);
    if (blocker !== undefined && blocker.status !== 'completed') {
      reasons.push({ kind: 'blocked-by', taskId: blocker.id, label: blocker.subject });
    }
  }
  if (doc.watcher?.stuckTaskIds?.includes(task.id)) reasons.push({ kind: 'watcher-stuck' });
  if (doc.watcher?.failedTaskIds?.includes(task.id)) reasons.push({ kind: 'watcher-failed' });
  if (task.metadata.supervision !== null) reasons.push({ kind: 'supervision', reason: task.metadata.supervision.reason });
  return reasons;
};
