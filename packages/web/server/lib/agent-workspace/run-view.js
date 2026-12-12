// Read model for the Agent Workspace run surface, and the one publisher of its
// run-graph snapshot.
//
// The run view is a projection, never a second store: runtime state, the
// workspace sidecar, the team-core tasklist, baseline/integration records and
// the artifact store stay authoritative. The snapshot it publishes is the same
// `.omo/dag-runs/<anchorSessionId>.snapshot.json` document the Activity/DAG
// pane already reads through `/api/run-graph/snapshot`; writing it here keeps
// both surfaces on one document instead of deriving controller-spawned children
// from chat transcript tool parts (which mislabels a child with an agent but no
// task tool part as completed).
//
// A failed read is named, never rendered as an empty run: a missing sidecar or
// runtime state is `run_not_found`, corrupt state is `run_corrupt`, and a
// missing artifact/check reader marks that slice unavailable instead of
// returning an empty success.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { resolveBaseDir } from '../../../../omo-engine/team-core/src/team-registry/paths.ts';
import { loadRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { readTaskWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-tasklist/index.ts';
import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { loadWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import {
  DAG_SNAPSHOT_SCHEMA_VERSION,
  mutateRunSnapshot,
  snapshotPathFor,
} from '../../../../omo-engine/omo-opencode/src/cli/run/run-snapshot-store.ts';
import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import {
  mapTeamMemberStatusToWorkspaceActorStatus,
  mapTeamRuntimeStatusToWorkspaceStatus,
} from './controller.js';

const WORKSPACE_RUN_VIEW_VERSION = 1;

const WORKSPACE_RUN_VIEW_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_run_view_request',
  directoryRequired: 'run_view_directory_required',
  runNotFound: 'run_not_found',
  runCorrupt: 'run_corrupt',
});

class WorkspaceRunViewError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.name = 'WorkspaceRunViewError';
    this.code = code;
  }
}

const TeamRunIdSchema = z.string().trim().uuid();

const asTimestamp = (value) => (Number.isFinite(value) ? value : null);

const messageText = (error) => (error instanceof Error ? error.message : String(error));

const isEnoent = (error) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

const isCorruptState = (error) => error instanceof Error
  && (error.name === 'RuntimeStateError' || error.name === 'WorkspaceMetadataError')
  && !isEnoent(error);

const requireTeamRunId = (value) => {
  const parsed = TeamRunIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new WorkspaceRunViewError(
      'teamRunId must be a UUID',
      WORKSPACE_RUN_VIEW_ERROR_CODES.invalidRequest,
    );
  }
  return parsed.data;
};

const modelOf = (value) => {
  if (!isPlainObject(value)) return null;
  const providerID = asNonEmptyString(value.providerID);
  const modelID = asNonEmptyString(value.modelID);
  if (providerID === null || modelID === null) return null;
  const model = { providerID, modelID };
  const variant = asNonEmptyString(value.variant);
  if (variant !== null) model.variant = variant;
  return model;
};

const isReviewRole = (role) => role !== null && /review|qa/i.test(role);

const taskMetadataOf = (task) => {
  try {
    return { metadata: readTaskWorkspaceMetadata(task.metadata), error: null };
  } catch (error) {
    return { metadata: null, error: messageText(error) };
  }
};

const watcherStatusOf = ({ paused, runtimeStatus }) => {
  if (paused) return 'waiting';
  if (runtimeStatus === 'completed' || runtimeStatus === 'failed' || runtimeStatus === 'cancelled') return 'completed';
  if (runtimeStatus === 'deleted') return 'completed';
  return 'running';
};

const dagRunStatusOf = (workspaceStatus) => {
  if (workspaceStatus === 'completed') return 'completed';
  if (workspaceStatus === 'failed') return 'failed';
  if (workspaceStatus === 'cancelled') return 'cancelled';
  return 'running';
};

const dagNodeStateOf = (taskStatus) => {
  if (taskStatus === 'completed') return 'completed';
  if (taskStatus === 'in_progress' || taskStatus === 'running' || taskStatus === 'claimed') return 'running';
  if (taskStatus === 'deleted') return 'cancelled';
  return 'pending';
};

const agentNodeStateOf = (status) => {
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'running') return 'running';
  return 'pending';
};

const taskLabel = (task) => {
  const subject = asNonEmptyString(task.subject);
  const description = asNonEmptyString(task.description);
  if (subject !== null) return subject;
  if (description !== null) return description.slice(0, 120);
  return `task ${String(task.id)}`;
};

const buildRunView = ({ teamRunId, runtimeState, sidecar, tasks, baseline, integration, artifacts, artifactError, watcher, watcherError, checks, checksUnavailable, approvals, now }) => {
  const workspaceStatus = mapTeamRuntimeStatusToWorkspaceStatus(runtimeState.status);
  const selection = sidecar.selection ?? null;
  const selectionByKey = new Map((selection?.members ?? []).map((member) => [member.key, member]));
  const members = Array.isArray(runtimeState.members) ? runtimeState.members : [];
  const leadSessionId = asNonEmptyString(runtimeState.leadSessionId);

  const taskRows = [];
  for (const task of tasks) {
    const { metadata, error } = taskMetadataOf(task);
    const row = {
      id: String(task.id),
      subject: task.subject,
      description: task.description,
      status: task.status,
      owner: task.owner ?? null,
      blocks: Array.isArray(task.blocks) ? [...task.blocks] : [],
      blockedBy: Array.isArray(task.blockedBy) ? [...task.blockedBy] : [],
      activeForm: task.activeForm ?? null,
      createdAt: asTimestamp(task.createdAt),
      updatedAt: asTimestamp(task.updatedAt),
      metadata: {
        taskKey: metadata?.taskKey ?? null,
        instanceKey: metadata?.instanceKey ?? null,
        childSessionId: metadata?.childSessionId ?? null,
        attempt: metadata?.attempt ?? null,
        acceptanceCriteria: metadata?.acceptanceCriteria ?? [],
        writeScope: metadata?.writeScope ?? [],
        baselineId: metadata?.baselineId ?? null,
        integrationCandidateId: metadata?.integrationCandidateId ?? null,
        supervision: metadata?.supervision ?? null,
        assignmentHistory: metadata?.assignmentHistory ?? [],
      },
    };
    if (error !== null) row.metadataError = error;
    taskRows.push(row);
  }
  const taskBySession = new Map();
  const taskByInstance = new Map();
  for (const task of taskRows) {
    if (task.metadata.childSessionId) taskBySession.set(task.metadata.childSessionId, task);
    if (task.metadata.instanceKey) taskByInstance.set(task.metadata.instanceKey, task);
  }

  const agents = [];
  const seenAgentKeys = new Set();
  const pushAgent = (agent) => {
    const key = agent.sessionId ?? agent.instanceKey;
    if (seenAgentKeys.has(key)) return;
    seenAgentKeys.add(key);
    agents.push(agent);
  };

  for (const member of members) {
    const sessionId = asNonEmptyString(member.sessionId) ?? null;
    const selected = selectionByKey.get(member.name) ?? null;
    const role = member.agentType === 'leader'
      ? 'lead'
      : (asNonEmptyString(selected?.role) ?? member.subagent_type ?? member.category ?? null);
    const kind = member.agentType === 'leader'
      ? 'team-lead'
      : isReviewRole(role) ? 'qa-review' : 'specialist';
    const task = (sessionId === null ? null : taskBySession.get(sessionId))
      ?? taskByInstance.get(member.name)
      ?? null;
    const agent = {
      instanceKey: member.agentType === 'leader' ? 'lead' : member.name,
      name: member.name,
      kind,
      role,
      status: mapTeamMemberStatusToWorkspaceActorStatus(member.status),
      model: modelOf(member.model),
      sessionId,
      taskId: task?.id ?? null,
      definitionSnapshotId: selected?.snapshotId ?? null,
      definitionSnapshotHash: selected?.contentHash ?? null,
      worktreePath: member.worktreePath ?? null,
    };
    pushAgent(agent);
  }
  // A lead session the runtime reports but does not list as a member still
  // belongs to the run: it is the visible Team Lead, never an anonymous child.
  if (leadSessionId !== null && !agents.some((agent) => agent.sessionId === leadSessionId)) {
    pushAgent({
      instanceKey: 'lead',
      name: selection?.leader?.agentName ?? 'team-lead',
      kind: 'team-lead',
      role: 'lead',
      status: workspaceStatus === 'completed' ? 'completed' : 'running',
      model: null,
      sessionId: leadSessionId,
      taskId: null,
      definitionSnapshotId: selection?.leader?.snapshotId ?? null,
      definitionSnapshotHash: selection?.leader?.contentHash ?? null,
      worktreePath: null,
    });
  }

  const actors = agents.map((agent) => ({
    actorId: `${teamRunId}:${agent.sessionId ?? agent.instanceKey}`,
    kind: agent.kind,
    name: agent.name,
    status: agent.kind === 'team-lead' && workspaceStatus === 'running' && agent.status === 'idle'
      ? 'running'
      : agent.status,
    sessionId: agent.sessionId ?? undefined,
    instanceId: agent.instanceKey,
    updatedAt: now,
  }));
  if (watcher !== null) {
    actors.push({
      actorId: `${teamRunId}:watcher`,
      kind: 'watcher',
      name: 'watcher',
      status: watcherStatusOf({ paused: watcher.paused, runtimeStatus: runtimeState.status }),
      updatedAt: now,
    });
  }
  if (selection?.source === 'ai-hr') {
    actors.push({
      actorId: `${teamRunId}:ai-hr`,
      kind: 'ai-hr',
      name: 'ai-hr',
      status: 'idle',
      updatedAt: now,
    });
  }

  const run = {
    teamRunId,
    teamName: runtimeState.teamName,
    goal: sidecar.goal,
    status: workspaceStatus,
    runtimeStatus: runtimeState.status,
    createdAt: asTimestamp(runtimeState.createdAt),
    updatedAt: sidecar.updatedAt,
    selection,
    caps: sidecar.caps,
    definitions: sidecar.definitions,
    baselineId: sidecar.baselineId ?? null,
    integrationCandidateId: sidecar.integrationCandidateId ?? null,
    artifactRefCount: sidecar.artifacts.length,
    evidenceRefCount: sidecar.evidence.length,
    approvalCount: sidecar.approvals.length,
    aiHrSelection: selection?.source === 'ai-hr',
  };

  const baselineView = baseline === null ? null : {
    baselineId: baseline.baselineId,
    mode: baseline.mode,
    baseCommit: baseline.baseCommit,
    contentRevision: baseline.contentRevision,
    trackedContentHash: baseline.trackedContentHash,
    untrackedContentHash: baseline.untrackedContentHash,
    untrackedFiles: baseline.untrackedFiles,
    nested: baseline.nested,
    createdAt: baseline.createdAt,
    contentHash: null,
    status: 'ready',
  };
  const baselineContentHash = baseline === null ? null : baseline.contentHash;
  if (baselineView !== null && String(baselineContentHash) === baselineContentHash && baselineContentHash.length > 0) {
    baselineView.contentHash = baselineContentHash;
  }

  const integrationView = integration === null ? null : {
    candidateId: integration.candidateId,
    status: integration.status,
    baselineId: integration.baselineId,
    baseCommit: integration.baseCommit,
    branch: integration.branch,
    worktreePath: integration.worktreePath,
    revision: integration.revision,
    contentHash: integration.contentHash,
    patches: integration.patches,
    conflicts: integration.conflicts,
    followUpTaskIds: integration.followUpTaskIds,
    createdAt: integration.createdAt,
    updatedAt: integration.updatedAt,
  };

  const view = {
    version: WORKSPACE_RUN_VIEW_VERSION,
    teamRunId,
    generatedAt: now,
    run,
    tasks: taskRows,
    agents,
    actors,
    watcher: watcher === null ? null : {
      paused: watcher.paused === true,
      cancel: watcher.cancel ?? null,
      source: 'supervision-record',
    },
    baseline: baselineView,
    integration: integrationView,
    artifacts: Array.isArray(artifacts) ? artifacts : [],
    checks: Array.isArray(checks) ? checks : [],
    // The sidecar row is a projection; the run binding is added here so the approval event and the
    // run view agree on one row shape (the UI schema names the run).
    approvals: Array.isArray(approvals) ? approvals.map((row) => ({ teamRunId, ...row })) : [],
    unavailable: {
      artifacts: artifactError,
      checks: checksUnavailable,
      watcher: watcherError,
    },
  };
  return view;
};

/**
 * The run-graph document the Activity/DAG pane reads. `workspace` is the
 * additive slice this surface renders; `dag.runs` and `tasks.tasks` carry the
 * same task rows in the shape the existing pane and attribution contract use.
 * Agent-only nodes exist so a controller child that has a session but no task
 * tool part is visible with its team-core status, never inferred as completed.
 */
const buildWorkspaceRunSnapshotDocument = ({ view, anchorSessionId, directory, updatedAt }) => {
  const nodes = [];
  const edges = [];
  const nodeIdByTaskId = new Map();
  const nodeById = new Map();
  for (const task of view.tasks) {
    const nodeId = task.metadata.childSessionId ?? `task:${task.id}`;
    nodeIdByTaskId.set(task.id, nodeId);
    const node = {
      id: nodeId,
      label: taskLabel(task),
      state: dagNodeStateOf(task.status),
      prompt: task.description.slice(0, 400),
      depends_on: [],
      started_at: task.createdAt === null ? null : new Date(task.createdAt).toISOString(),
      completed_at: task.status === 'completed' && task.updatedAt !== null
        ? new Date(task.updatedAt).toISOString()
        : null,
      task_id: task.id,
      workspace_status: task.status,
      owner: task.owner,
      acceptance_criteria: task.metadata.acceptanceCriteria,
    };
    nodes.push(node);
    nodeById.set(nodeId, node);
  }
  for (const task of view.tasks) {
    const nodeId = nodeIdByTaskId.get(task.id);
    const node = nodeId === undefined ? undefined : nodeById.get(nodeId);
    for (const dependency of task.blockedBy) {
      const dependencyNode = nodeIdByTaskId.get(dependency);
      if (dependencyNode === undefined || nodeId === undefined || node === undefined) continue;
      node.depends_on.push(dependencyNode);
      edges.push({ from: dependencyNode, to: nodeId });
    }
  }
  for (const agent of view.agents) {
    if (agent.sessionId === null || agent.taskId !== null) continue;
    nodes.push({
      id: agent.sessionId,
      label: `${agent.name} (${agent.kind})`,
      state: agentNodeStateOf(agent.status),
      prompt: '',
      depends_on: [],
      started_at: null,
      completed_at: null,
      agent_kind: agent.kind,
      workspace_status: agent.status,
    });
  }

  const dagStatus = dagRunStatusOf(view.run.status);
  const counts = { pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0 };
  for (const node of nodes) {
    if (node.state === 'completed') counts.completed += 1;
    else if (node.state === 'failed') counts.failed += 1;
    else if (node.state === 'cancelled') counts.cancelled += 1;
    else if (node.state === 'running') counts.running += 1;
    else counts.pending += 1;
  }

  return {
    schemaVersion: DAG_SNAPSHOT_SCHEMA_VERSION,
    sessionId: anchorSessionId,
    updatedAt,
    directory,
    dag: {
      runs: [
        {
          run_id: view.teamRunId,
          run_key: `workspace:${view.teamRunId}`,
          name: view.run.goal.objective,
          status: dagStatus,
          source: 'workspace',
          counts,
          nodes,
          edges,
          waves: [{ index: 0, node_ids: nodes.map((node) => node.id) }],
        },
      ],
    },
    tasks: {
      tasks: view.tasks.map((task) => ({
        task_id: task.id,
        status: task.status,
        name: task.subject,
        task_summary: task.description.slice(0, 400),
        node_id: nodeIdByTaskId.get(task.id),
        owner: task.owner,
        blocked_by: task.blockedBy,
        blocks: task.blocks,
        acceptance_criteria: task.metadata.acceptanceCriteria,
        workspace_status: task.status,
      })),
    },
    workspace: view,
  };
};

const mergeRun = (existing, incoming) => {
  const runs = Array.isArray(existing?.dag?.runs) ? existing.dag.runs : [];
  const kept = runs.filter((run) => !isPlainObject(run) || run.run_key !== incoming.run_key);
  return [...kept, incoming];
};

const mergeTasks = (existing, incomingTasks) => {
  const current = Array.isArray(existing?.tasks?.tasks) ? existing.tasks.tasks : [];
  const incomingIds = new Set(incomingTasks.map((task) => task.task_id));
  const kept = current.filter((task) => !isPlainObject(task) || !incomingIds.has(task.task_id));
  return [...kept, ...incomingTasks];
};

/**
 * Publish one run view as the conversation's snapshot through the single
 * mutation protocol. Returns a write receipt; a refusal is returned, never
 * thrown into the caller's read path.
 */
const publishWorkspaceRunSnapshot = ({ view, anchorSessionId, directory, updatedAt }) => {
  if (anchorSessionId === null || anchorSessionId === undefined || String(anchorSessionId).trim().length === 0) {
    return { written: false, reason: 'no_anchor_session' };
  }
  const sessionId = String(anchorSessionId).trim();
  if (sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..')) {
    return { written: false, reason: 'unsafe_anchor_session' };
  }
  const document = buildWorkspaceRunSnapshotDocument({ view, anchorSessionId: sessionId, directory, updatedAt });
  const result = mutateRunSnapshot({
    path: snapshotPathFor(directory, sessionId),
    replaceMalformed: true,
    updatedAt,
    mutate: ({ doc }) => {
      const base = doc ?? {
        schemaVersion: DAG_SNAPSHOT_SCHEMA_VERSION,
        sessionId,
        updatedAt,
        dag: { runs: [] },
      };
      const baseTasks = isPlainObject(base.tasks) ? base.tasks : {};
      return {
        doc: {
          ...base,
          schemaVersion: DAG_SNAPSHOT_SCHEMA_VERSION,
          sessionId,
          updatedAt,
          directory,
          dag: { ...base.dag, runs: mergeRun(base, document.dag.runs[0]) },
          tasks: { ...baseTasks, tasks: mergeTasks(base, document.tasks.tasks) },
          workspace: document.workspace,
        },
        value: document,
      };
    },
  });
  return result.written
    ? { written: true, path: result.path }
    : { written: false, reason: result.reason };
};

const readSupervision = async (baseDir, teamRunId) => {
  const filePath = path.join(baseDir, 'supervision', `${teamRunId}.json`);
  let content;
  try {
    content = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) return { watcher: null, error: null };
    return { watcher: null, error: `supervision state is unreadable: ${messageText(error)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    return { watcher: null, error: `supervision state is not valid JSON: ${messageText(error)}` };
  }
  if (!isPlainObject(parsed) || parsed.teamRunId !== teamRunId) {
    return { watcher: null, error: 'supervision state identity does not match the run' };
  }
  return {
    watcher: {
      paused: parsed.paused === true,
      cancel: parsed.cancel ?? null,
    },
    error: null,
  };
};

const readOptionalRecord = async (teamRunId, kind, recordId, config) => {
  const id = asNonEmptyString(recordId);
  if (id === null) return { record: null, error: null };
  try {
    const record = await loadWorkspaceRecord(teamRunId, kind, id, config);
    return { record: record.content, error: null };
  } catch (error) {
    if (isEnoent(error) || (error instanceof Error && error.code === 'workspace_record_not_found')) {
      return { record: null, error: `${kind} record ${id} is missing` };
    }
    return { record: null, error: `${kind} record ${id} is unreadable: ${messageText(error)}` };
  }
};

/**
 * @param {object} deps
 * @param {string} deps.stateDir team-core state root; runs live under its team base dir.
 * @param {object} [deps.bounds] team bounds override.
 * @param {Function} [deps.listArtifacts] `teamRunId -> Artifact[]` from the task-16 store.
 * @param {Function} [deps.listChecks] `teamRunId -> Check[]` from the owning gate/evidence module.
 * @param {Function} [deps.now] clock injection.
 */
export const createWorkspaceRunViewService = (deps = {}) => {
  const stateDir = asNonEmptyString(deps.stateDir);
  if (stateDir === null) {
    throw new WorkspaceRunViewError('stateDir is required', WORKSPACE_RUN_VIEW_ERROR_CODES.invalidRequest);
  }
  const configBundle = resolveTeamRuntimeConfig(stateDir, deps.bounds);
  const baseDir = resolveBaseDir(configBundle.config);
  const now = deps.now instanceof Function ? deps.now : Date.now;

  const read = async (rawTeamRunId, options = {}) => {
    const teamRunId = requireTeamRunId(rawTeamRunId);
    const directory = asNonEmptyString(options.directory);
    if (directory === null) {
      throw new WorkspaceRunViewError(
        'directory is required to publish the run snapshot',
        WORKSPACE_RUN_VIEW_ERROR_CODES.directoryRequired,
      );
    }
    const anchorSessionId = asNonEmptyString(options.anchorSessionId) ?? null;

    let runtimeState;
    let sidecar;
    try {
      runtimeState = await loadRuntimeState(teamRunId, configBundle.config);
    } catch (error) {
      throw new WorkspaceRunViewError(
        isEnoent(error) ? `workspace run ${teamRunId} was not found` : `workspace run ${teamRunId} has no readable runtime state: ${messageText(error)}`,
        isEnoent(error) ? WORKSPACE_RUN_VIEW_ERROR_CODES.runNotFound : WORKSPACE_RUN_VIEW_ERROR_CODES.runCorrupt,
      );
    }
    try {
      sidecar = await loadWorkspaceMetadata(teamRunId, configBundle.config);
    } catch (error) {
      throw new WorkspaceRunViewError(
        isCorruptState(error) ? `workspace run ${teamRunId} has a corrupt sidecar: ${messageText(error)}` : `workspace run ${teamRunId} has no sidecar: ${messageText(error)}`,
        isCorruptState(error) ? WORKSPACE_RUN_VIEW_ERROR_CODES.runCorrupt : WORKSPACE_RUN_VIEW_ERROR_CODES.runNotFound,
      );
    }

    const tasks = await listTeamTasks({ teamRunId, config: configBundle.config });
    const baselineRead = await readOptionalRecord(teamRunId, 'baseline', sidecar.baselineId, configBundle.config);
    const integrationRead = await readOptionalRecord(
      teamRunId,
      'integration_candidate',
      sidecar.integrationCandidateId,
      configBundle.config,
    );
    const supervision = await readSupervision(baseDir, teamRunId);

    let artifacts = [];
    let artifactError = null;
    const readArtifacts = deps.listArtifacts instanceof Function
      ? deps.listArtifacts
      : (deps.artifactStore?.list instanceof Function
        ? () => deps.artifactStore.list({ teamRunId })
        : null);
    if (readArtifacts !== null) {
      try {
        artifacts = await readArtifacts(teamRunId);
      } catch {
        artifactError = 'artifact_store_unreadable';
      }
    } else {
      artifactError = 'no_artifact_store';
    }

    let checks = [];
    let checksUnavailable = null;
    if (deps.listChecks instanceof Function) {
      try {
        checks = await deps.listChecks(teamRunId);
      } catch {
        checksUnavailable = 'evidence_store_unreadable';
      }
    } else {
      checksUnavailable = 'no_evidence_store';
    }

    const generatedAt = now();
    const view = buildRunView({
      teamRunId,
      runtimeState,
      sidecar,
      tasks,
      baseline: baselineRead.record,
      integration: integrationRead.record,
      artifacts,
      artifactError,
      watcher: supervision.watcher,
      watcherError: supervision.error,
      checks,
      checksUnavailable,
      approvals: sidecar.approvals,
      now: generatedAt,
    });
    const unavailable = [];
    if (baselineRead.error !== null) unavailable.push({ slice: 'baseline', message: baselineRead.error });
    if (integrationRead.error !== null) unavailable.push({ slice: 'integration', message: integrationRead.error });
    if (supervision.error !== null) unavailable.push({ slice: 'watcher', message: supervision.error });
    view.unavailable.records = unavailable;

    const published = publishWorkspaceRunSnapshot({
      view,
      anchorSessionId,
      directory,
      updatedAt: new Date(generatedAt).toISOString(),
    });
    return {
      ...view,
      anchorSessionId,
      snapshot: published,
    };
  };

  return Object.freeze({ read });
};

const statusForError = (error) => {
  switch (error instanceof Error ? error.code : null) {
    case WORKSPACE_RUN_VIEW_ERROR_CODES.invalidRequest:
    case WORKSPACE_RUN_VIEW_ERROR_CODES.directoryRequired:
      return 422;
    case WORKSPACE_RUN_VIEW_ERROR_CODES.runNotFound:
      return 404;
    case WORKSPACE_RUN_VIEW_ERROR_CODES.runCorrupt:
      return 500;
    default:
      return 500;
  }
};

/**
 * `GET /api/agent-workspace/runs/:teamRunId/view?directory=...&anchorSessionId=...`
 *
 * The route is registered after the same `/api` auth boundary as the other
 * workspace routes. `directory` names the project whose `.omo/dag-runs` file is
 * published; without it the route refuses instead of writing under a guessed
 * root.
 */
export const registerWorkspaceRunViewRoutes = (app, deps) => {
  const getService = deps.getViewService;
  if (!(getService instanceof Function)) return;
  app.get('/api/agent-workspace/runs/:teamRunId/view', async (req, res) => {
    let directory = null;
    let directoryError = null;
    try {
      const resolved = await deps.resolveOptionalProjectDirectory?.(req);
      directory = asNonEmptyString(resolved?.directory);
      directoryError = asNonEmptyString(resolved?.error);
    } catch {
      directory = null;
    }
    if (directory === null) {
      res.status(422).json({
        error: directoryError ?? 'directory is required',
        code: WORKSPACE_RUN_VIEW_ERROR_CODES.directoryRequired,
      });
      return undefined;
    }
    try {
      const service = await getService(directory);
      const view = await service.read(req.params.teamRunId, {
        directory,
        anchorSessionId: req.query.anchorSessionId,
      });
      res.json(view);
      return undefined;
    } catch (error) {
      const code = error instanceof Error ? error.code : null;
      const status = statusForError(error);
      const payload = { error: status >= 500 ? 'Workspace run view could not be read' : messageText(error) };
      if (code) payload.code = code;
      res.status(status).json(payload);
      return undefined;
    }
  });
};
