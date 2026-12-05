/**
 * supervisor.js — the deterministic Watcher for Agent Workspace runs.
 *
 * The Watcher is a server service, not a model: it observes the live session
 * channel and the authoritative task files, then drives the recovery
 * primitives the runtime already owns (`resumeAllTeams`, `session-liveness`,
 * `runtime-cleanup` through those paths, and the member pending-delivery
 * recovery). It never creates a session, never polls an LLM and never keeps a
 * second run store.
 *
 * Control state (pause and cancellation intent/settlement) lives in one small
 * journal per run under `<team base dir>/supervision/<teamRunId>.json`. It is
 * not a run record: members, sessions, tasks and status stay authoritative in
 * `state.json`, the tasklist and the sidecar. The journal exists because pause
 * and cancellation must survive a restart and because cancellation intent must
 * be durable *before* any child is stopped.
 *
 * Cancellation stops owned child sessions but deliberately does not remove
 * member worktrees: unmerged work is retained for the user/retention policy.
 * The runtime reaches `deleted` through the existing transition table and its
 * directory is removed by the existing `listActiveTeams` terminal cleanup, not
 * by this module.
 */

import { mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import { resolveBaseDir } from '../../../../omo-engine/team-core/src/team-registry/paths.ts';
import { atomicWrite, withLock } from '../../../../omo-engine/team-core/src/team-state-store/locks.ts';
import { isSessionNotFoundError } from '../../../../omo-engine/team-core/src/team-state-store/error-normalization.ts';
import { resumeAllTeams } from '../../../../omo-engine/team-core/src/team-state-store/resume.ts';
import { inspectWorkerMembers, sessionExists } from '../../../../omo-engine/team-core/src/team-state-store/session-liveness.ts';
import {
  listActiveTeams,
  loadRuntimeState,
  transitionRuntimeState,
} from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { annotateTask, listTasks } from '../../../../omo-engine/team-core/src/team-tasklist/index.ts';
import { findDeliveredMessageIds } from '../../../../omo-engine/team-core/src/team-mailbox/pending-delivery-recovery.ts';
import { loadWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { cancelChildSession } from '../../../../omo-engine/omo-opencode/src/shared/session-lifecycle.ts';
import { recoverMemberPendingDelivery } from '../../../../omo-engine/omo-opencode/src/team/messaging.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { listTeamTasks, reassignTeamTask } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import {
  buildWorkspaceActor,
  mapTeamRuntimeStatusToWorkspaceStatus,
} from './controller.js';
import {
  buildWorkspaceActorEvent,
  buildWorkspaceRunEvent,
  buildWorkspaceTaskEvent,
  buildWorkspaceWatcherEvent,
} from './events.js';

export const WORKSPACE_SUPERVISOR_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_supervisor_request',
  runNotFound: 'workspace_run_not_found',
  notAWorkspaceRun: 'not_a_workspace_run',
  runCorrupt: 'workspace_run_corrupt',
  supervisorStateCorrupt: 'corrupt_supervision_state',
  duplicateMember: 'duplicate_workspace_member',
  duplicateSession: 'duplicate_workspace_session',
  restoreFailed: 'workspace_restore_failed',
  cancelFailed: 'workspace_cancel_failed',
  runCancelled: 'workspace_run_cancelled',
});

class WorkspaceSupervisorError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'WorkspaceSupervisorError';
    this.code = code;
    if (isPlainObject(details)) this.details = Object.freeze({ ...details });
  }
}

const fail = (code, message, details) => {
  throw new WorkspaceSupervisorError(code, message, details);
};

const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

const isFunctionValue = (value) => Object.prototype.toString.call(value).endsWith('Function]');

const isEnoent = (error) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

const isRuntimeStateError = (error) =>
  error instanceof Error && error.name === 'RuntimeStateError';

const isWorkspaceMetadataNotFound = (error) =>
  error instanceof Error && 'code' in error && error.code === 'workspace_metadata_not_found';

const isWorkspaceMetadataError = (error) =>
  error instanceof Error && error.name === 'WorkspaceMetadataError';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DEFAULT_MAX_TASK_RETRIES = 2;
const DEFAULT_STUCK_AFTER_MS = 30 * 60 * 1000;
const DEFAULT_WATCH_INTERVAL_MS = 15_000;
const SUPERVISION_DIR = 'supervision';

const TimestampSchema = z.number().int().positive();

const CancelFailureSchema = z.object({
  name: z.string(),
  sessionId: z.string().optional(),
  message: z.string(),
}).strict();

const CancelRecordSchema = z.object({
  state: z.enum(['cancelling', 'cancelled']),
  requestedAt: TimestampSchema,
  settled: z.boolean(),
  settledAt: TimestampSchema.optional(),
  cancelledSessionIds: z.array(z.string()).default([]),
  retainedWorktrees: z.array(z.string()).default([]),
  failures: z.array(CancelFailureSchema).default([]),
}).strict();

const LastSweepSchema = z.object({
  at: TimestampSchema,
  paused: z.boolean(),
  runtimeStatus: z.string(),
  stuckTaskIds: z.array(z.string()),
  failedTaskIds: z.array(z.string()),
  retriedTaskIds: z.array(z.string()),
}).strict();

const SupervisionRecordSchema = z.object({
  version: z.literal(1),
  teamRunId: z.string().uuid(),
  paused: z.boolean().default(false),
  pauseRequestedAt: TimestampSchema.optional(),
  resumedAt: TimestampSchema.optional(),
  cancel: CancelRecordSchema.nullable().default(null),
  lastSweep: LastSweepSchema.optional(),
  updatedAt: TimestampSchema,
}).strict();

function requireTeamRunId(value) {
  const teamRunId = asNonEmptyString(value);
  if (teamRunId === null || !UUID_PATTERN.test(teamRunId)) {
    fail(WORKSPACE_SUPERVISOR_ERROR_CODES.invalidRequest, 'a UUID teamRunId is required');
  }
  return teamRunId;
}

function requireWorkspaceRun(teamRunId, state) {
  if (state === null) {
    fail(WORKSPACE_SUPERVISOR_ERROR_CODES.notAWorkspaceRun, `run ${teamRunId} has no workspace sidecar`);
  }
}

function positiveIntegerOption(value, fallback, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    fail(WORKSPACE_SUPERVISOR_ERROR_CODES.invalidRequest, `${label} must be a non-negative integer`);
  }
  return value;
}

function guardDuplicateMembers(state) {
  const names = new Set();
  const sessions = new Set();
  if (state.leadSessionId !== undefined) sessions.add(state.leadSessionId);

  for (const member of state.members) {
    if (names.has(member.name)) {
      fail(
        WORKSPACE_SUPERVISOR_ERROR_CODES.duplicateMember,
        `run ${state.teamRunId} declares duplicate member '${member.name}'`,
        { teamRunId: state.teamRunId, memberName: member.name },
      );
    }
    names.add(member.name);

    if (member.sessionId === undefined) continue;
    if (sessions.has(member.sessionId)) {
      fail(
        WORKSPACE_SUPERVISOR_ERROR_CODES.duplicateSession,
        `run ${state.teamRunId} reuses session ${member.sessionId}; refusing to resume duplicate work`,
        { teamRunId: state.teamRunId, sessionId: member.sessionId },
      );
    }
    sessions.add(member.sessionId);
  }
}

function toRef(record) {
  return Object.freeze({ id: record.id, kind: record.kind, contentHash: record.contentHash });
}

function taskAttempt(task) {
  if (!isPlainObject(task.metadata)) return 1;
  const attempt = task.metadata.attempt;
  return Number.isInteger(attempt) && attempt > 0 ? attempt : 1;
}

function taskAlreadyFailed(task) {
  if (!isPlainObject(task.metadata)) return false;
  const supervision = task.metadata.supervision;
  return isPlainObject(supervision) && supervision.outcome === 'failed';
}

/**
 * @param {object} deps
 * @param {string} deps.stateDir team-core state root; runs live under `<stateDir>/teams`.
 * @param {string} deps.workspaceDirectory directory stamped on every emitted event.
 * @param {object} deps.sessionContext team-core `TeamSessionContext` (`client.session.get/messages`).
 * @param {object} deps.teamHostClient native team adapter host client (`session.synthetic/interrupt`).
 * @param {object} deps.controller workspace controller with `admit(teamRunId, options)`.
 * @param {Function} [deps.emitEvent] existing global UI event broadcaster.
 * @param {object} [deps.bounds] team bounds override; must match the controller's.
 * @param {number} [deps.maxTaskRetries] retries after the first attempt (default 2).
 * @param {number} [deps.stuckAfterMs] task heartbeat age that marks it stuck (default 30m).
 * @param {Function} [deps.now] clock injection.
 */
export function createWorkspaceSupervisor(deps = {}) {
  const stateDir = asNonEmptyString(deps.stateDir);
  const workspaceDirectory = asNonEmptyString(deps.workspaceDirectory);
  if (stateDir === null) fail(WORKSPACE_SUPERVISOR_ERROR_CODES.invalidRequest, 'stateDir is required');
  if (workspaceDirectory === null) {
    fail(WORKSPACE_SUPERVISOR_ERROR_CODES.invalidRequest, 'workspaceDirectory is required');
  }
  if (!isPlainObject(deps.sessionContext) || !isFunctionValue(deps.sessionContext.client?.session?.get)) {
    fail(WORKSPACE_SUPERVISOR_ERROR_CODES.invalidRequest, 'sessionContext.client.session.get is required');
  }
  if (!isPlainObject(deps.teamHostClient) || !isFunctionValue(deps.teamHostClient.session?.interrupt)) {
    fail(WORKSPACE_SUPERVISOR_ERROR_CODES.invalidRequest, 'teamHostClient.session.interrupt is required');
  }
  if (!isPlainObject(deps.controller) || !isFunctionValue(deps.controller.admit)) {
    fail(WORKSPACE_SUPERVISOR_ERROR_CODES.invalidRequest, 'controller.admit is required');
  }

  const sessionContext = deps.sessionContext;
  const teamHostClient = deps.teamHostClient;
  const controller = deps.controller;
  const emitEvent = isFunctionValue(deps.emitEvent) ? deps.emitEvent : () => undefined;
  const now = isFunctionValue(deps.now) ? deps.now : Date.now;
  const maxTaskRetries = positiveIntegerOption(
    deps.maxTaskRetries,
    DEFAULT_MAX_TASK_RETRIES,
    'maxTaskRetries',
  );
  const stuckAfterMs = positiveIntegerOption(deps.stuckAfterMs, DEFAULT_STUCK_AFTER_MS, 'stuckAfterMs');
  const configBundle = resolveTeamRuntimeConfig(stateDir, deps.bounds);
  const baseDir = resolveBaseDir(configBundle.config);

  const runQueues = new Map();
  let sweepInFlight = null;
  const watcher = {
    watching: false,
    intervalMs: null,
    status: 'idle',
    lastSweepAt: null,
    lastError: null,
    timer: null,
    runs: [],
  };

  const supervisionDirectory = () => path.join(baseDir, SUPERVISION_DIR);
  const supervisionPath = (teamRunId) => path.join(supervisionDirectory(), `${teamRunId}.json`);
  const supervisionLockPath = (teamRunId) => `${supervisionPath(teamRunId)}.lock`;

  function serialize(teamRunId, operation) {
    const previous = runQueues.get(teamRunId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    const tracked = next.finally(() => {
      if (runQueues.get(teamRunId) === tracked) runQueues.delete(teamRunId);
    });
    runQueues.set(teamRunId, tracked);
    return tracked;
  }

  function defaultRecord(teamRunId) {
    return {
      version: 1,
      teamRunId,
      paused: false,
      cancel: null,
      updatedAt: now(),
    };
  }

  async function readRecord(teamRunId) {
    const parsedTeamRunId = requireTeamRunId(teamRunId);
    let content;
    try {
      content = await readFile(supervisionPath(parsedTeamRunId), 'utf8');
    } catch (error) {
      if (isEnoent(error)) return defaultRecord(parsedTeamRunId);
      throw error;
    }

    let raw;
    try {
      raw = JSON.parse(content);
    } catch (error) {
      fail(
        WORKSPACE_SUPERVISOR_ERROR_CODES.supervisorStateCorrupt,
        `supervision state for ${parsedTeamRunId} is not valid JSON`,
        { teamRunId: parsedTeamRunId, cause: errorMessage(error) },
      );
    }

    const parsed = SupervisionRecordSchema.safeParse(raw);
    if (!parsed.success) {
      fail(
        WORKSPACE_SUPERVISOR_ERROR_CODES.supervisorStateCorrupt,
        `supervision state for ${parsedTeamRunId} is invalid: ${parsed.error.message}`,
        { teamRunId: parsedTeamRunId },
      );
    }
    if (parsed.data.teamRunId !== parsedTeamRunId) {
      fail(
        WORKSPACE_SUPERVISOR_ERROR_CODES.supervisorStateCorrupt,
        `supervision state identity mismatch for ${parsedTeamRunId}`,
        { teamRunId: parsedTeamRunId },
      );
    }
    return parsed.data;
  }

  async function updateRecord(teamRunId, update) {
    const parsedTeamRunId = requireTeamRunId(teamRunId);
    await mkdir(supervisionDirectory(), { recursive: true, mode: 0o700 });
    return withLock(supervisionLockPath(parsedTeamRunId), async () => {
      const current = await readRecord(parsedTeamRunId);
      const nextInput = update(current);
      const next = SupervisionRecordSchema.parse({
        ...nextInput,
        version: 1,
        teamRunId: parsedTeamRunId,
        updatedAt: now(),
      });
      await atomicWrite(supervisionPath(parsedTeamRunId), `${JSON.stringify(next, null, 2)}\n`);
      return next;
    }, { ownerTag: `workspace-supervision:${parsedTeamRunId}` });
  }

  async function listSupervisionRunIds() {
    let entries;
    try {
      entries = await readdir(supervisionDirectory(), { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -'.json'.length))
      .filter((teamRunId) => UUID_PATTERN.test(teamRunId))
      .sort();
  }

  async function listRuntimeRunIds() {
    let entries;
    try {
      entries = await readdir(path.join(baseDir, 'runtime'), { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isDirectory() && UUID_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  }

  /**
   * `listActiveTeams` deliberately swallows one corrupt run so a bad file
   * cannot block the rest. The Watcher must still surface it, so it probes
   * every runtime directory and reports the corrupt ones explicitly.
   */
  async function probeRuntimeStates(errors) {
    const corrupt = new Set();
    let teamRunIds = [];
    try {
      teamRunIds = await listRuntimeRunIds();
    } catch (error) {
      errors.push({ scope: 'runtime', code: 'runtime_scan_failed', message: errorMessage(error) });
      return corrupt;
    }

    for (const teamRunId of teamRunIds) {
      try {
        await loadRuntimeState(teamRunId, configBundle.config);
      } catch (error) {
        if (isEnoent(error)) continue;
        const code = isRuntimeStateError(error)
          ? WORKSPACE_SUPERVISOR_ERROR_CODES.runCorrupt
          : 'runtime_scan_failed';
        corrupt.add(teamRunId);
        errors.push({ teamRunId, code, message: errorMessage(error) });
        emitWatcherActor(teamRunId, 'failed');
        emitSupervision({
          teamRunId,
          paused: false,
          runtimeStatus: 'unknown',
          cancel: null,
          error: { code, message: errorMessage(error) },
          at: now(),
        });
      }
    }
    return corrupt;
  }

  /**
   * A workspace run can be left in `deleting` by an external terminal path.
   * The team-core resume would finish it with `cleanupMemberWorktrees`, which
   * deletes unmerged work. Adopt it into the same intent-first cancellation so
   * the workspace retention contract holds. Legacy runs (no sidecar) keep the
   * existing engine cleanup.
   */
  async function adoptInterruptedWorkspaceDeletes(errors, runs) {
    let teams = [];
    try {
      teams = await listActiveTeams(configBundle.config);
    } catch (error) {
      errors.push({ scope: 'deleting-runs', code: 'run_scan_failed', message: errorMessage(error) });
      return;
    }

    for (const team of teams) {
      if (team.status !== 'deleting') continue;
      try {
        const record = await readRecord(team.teamRunId);
        if (record.cancel !== null) continue;

        let sidecar;
        try {
          sidecar = await loadSidecar(team.teamRunId);
        } catch (error) {
          if (error instanceof WorkspaceSupervisorError
            && error.code === WORKSPACE_SUPERVISOR_ERROR_CODES.runCorrupt) {
            sidecar = { corrupt: true };
          } else {
            throw error;
          }
        }
        if (sidecar === null) continue;
        const cancelled = await serialize(team.teamRunId, () => completeCancellation(team.teamRunId));
        runs.push({
          teamRunId: team.teamRunId,
          outcome: 'cancelled',
          runtimeStatus: cancelled.runtimeStatus ?? 'deleted',
          paused: record.paused,
          cancel: cancelled.cancel,
        });
      } catch (error) {
        const entry = {
          teamRunId: team.teamRunId,
          code: error instanceof WorkspaceSupervisorError ? error.code : 'cancel_recovery_failed',
          message: errorMessage(error),
        };
        errors.push(entry);
        emitWatcherActor(team.teamRunId, 'failed');
        emitSupervision({
          teamRunId: team.teamRunId,
          paused: false,
          runtimeStatus: 'deleting',
          cancel: null,
          error: { code: entry.code, message: entry.message },
          at: now(),
        });
      }
    }
  }

  function emit(payload, sink) {
    try {
      emitEvent(payload, { directory: workspaceDirectory });
    } catch (error) {
      sink.push(`event emission failed: ${errorMessage(error)}`);
    }
  }

  function emitWatcherActor(teamRunId, status) {
    const actor = buildWorkspaceActor({
      kind: 'watcher',
      name: 'watcher',
      status,
      teamRunId,
      updatedAt: now(),
    });
    const sink = [];
    emit(buildWorkspaceActorEvent(actor, workspaceDirectory), sink);
    return sink;
  }

  function emitSupervision(input) {
    const sink = [];
    emit(buildWorkspaceWatcherEvent({
      teamRunId: input.teamRunId,
      paused: input.paused,
      runtimeStatus: input.runtimeStatus,
      cancel: input.cancel,
      stuckTaskIds: input.stuckTaskIds,
      failedTaskIds: input.failedTaskIds,
      retriedTaskIds: input.retriedTaskIds,
      admission: input.admission,
      restored: input.restored,
      error: input.error,
      at: input.at,
    }, workspaceDirectory), sink);
    return sink;
  }

  async function loadRunState(teamRunId) {
    try {
      return await loadRuntimeState(teamRunId, configBundle.config);
    } catch (error) {
      if (isEnoent(error)) {
        fail(
          WORKSPACE_SUPERVISOR_ERROR_CODES.runNotFound,
          `workspace run ${teamRunId} was not found`,
          { teamRunId },
        );
      }
      if (isRuntimeStateError(error)) {
        fail(
          WORKSPACE_SUPERVISOR_ERROR_CODES.runCorrupt,
          `workspace run ${teamRunId} has invalid runtime state: ${errorMessage(error)}`,
          { teamRunId },
        );
      }
      throw error;
    }
  }

  async function loadSidecar(teamRunId) {
    try {
      return await loadWorkspaceMetadata(teamRunId, configBundle.config);
    } catch (error) {
      if (isWorkspaceMetadataNotFound(error)) return null;
      if (isWorkspaceMetadataError(error)) {
        fail(
          WORKSPACE_SUPERVISOR_ERROR_CODES.runCorrupt,
          `workspace run ${teamRunId} has an invalid workspace sidecar: ${errorMessage(error)}`,
          { teamRunId },
        );
      }
      throw error;
    }
  }

  async function requireWorkspaceSidecar(teamRunId) {
    const sidecar = await loadSidecar(teamRunId);
    requireWorkspaceRun(teamRunId, sidecar);
    return sidecar;
  }

  async function restoreRecords(teamRunId, sidecar) {
    const agentSnapshots = [];
    for (const snapshotId of sidecar.definitions.agentSnapshotIds) {
      agentSnapshots.push(await restoreOne(teamRunId, 'agent_snapshot', snapshotId));
    }

    const baseline = sidecar.baselineId === undefined
      ? null
      : await restoreOne(teamRunId, 'baseline', sidecar.baselineId);
    const integrationCandidate = sidecar.integrationCandidateId === undefined
      ? null
      : await restoreOne(teamRunId, 'integration_candidate', sidecar.integrationCandidateId);

    return { agentSnapshots, baseline, integrationCandidate };
  }

  async function restoreOne(teamRunId, kind, recordId) {
    try {
      return toRef(await loadWorkspaceRecord(teamRunId, kind, recordId, configBundle.config));
    } catch (error) {
      fail(
        WORKSPACE_SUPERVISOR_ERROR_CODES.restoreFailed,
        `workspace run ${teamRunId} cannot restore ${kind}/${recordId}: ${errorMessage(error)}`,
        { teamRunId, kind, recordId },
      );
    }
  }

  async function inspectRunState(state) {
    guardDuplicateMembers(state);
    const workers = await inspectWorkerMembers(sessionContext, state);

    let leadAlive = false;
    if (state.leadSessionId !== undefined) {
      leadAlive = await sessionExists(sessionContext, state.leadSessionId);
    }

    const deadMembers = workers
      .filter((worker) => worker.wasSpawned && !worker.stillAlive)
      .map((worker) => worker.name);
    const aliveMembers = workers
      .filter((worker) => worker.stillAlive)
      .map((worker) => worker.name);
    const unspawnedMembers = workers
      .filter((worker) => !worker.wasSpawned)
      .map((worker) => worker.name);

    return { workers, leadAlive, deadMembers, aliveMembers, unspawnedMembers };
  }

  async function classifyTasks(state, inspection, tasks) {
    const aliveByName = new Map(inspection.workers.map((worker) => [worker.name, worker.stillAlive]));
    const stuck = [];
    const failed = [];
    const at = now();

    for (const task of tasks) {
      if (task.status !== 'claimed' && task.status !== 'in_progress') continue;
      const owner = asNonEmptyString(task.owner);
      if (owner === null) {
        failed.push({ taskId: task.id, owner: null, reason: 'unowned' });
        continue;
      }
      const ownerAlive = aliveByName.get(owner);
      if (ownerAlive === false || !aliveByName.has(owner)) {
        failed.push({ taskId: task.id, owner, reason: 'owner_session_lost' });
        continue;
      }
      if (at - task.updatedAt > stuckAfterMs) {
        stuck.push({ taskId: task.id, owner, ageMs: at - task.updatedAt });
      }
    }

    return { stuck, failed };
  }

  async function recoverPendingDeliveries(state) {
    const results = [];
    const errors = [];
    for (const member of state.members) {
      if (member.sessionId === undefined || member.pendingInjectedMessageIds.length === 0) continue;
      try {
        const delivered = await findDeliveredMessageIds(
          sessionContext.client,
          member.sessionId,
          member.pendingInjectedMessageIds,
        );
        const outcome = await recoverMemberPendingDelivery({
          teamRunId: state.teamRunId,
          memberName: member.name,
          config: configBundle.config,
          isDelivered: async (messageId) => delivered.has(messageId),
        });
        results.push({ member: member.name, ...outcome });
      } catch (error) {
        errors.push({ member: member.name, message: errorMessage(error) });
      }
    }
    return { results, errors };
  }

  async function reconcileDeadTasks(state, inspection, sidecar) {
    const dead = new Set(inspection.deadMembers);
    if (dead.size === 0) return { retried: [], failed: [], warnings: [] };

    const tasks = await listTasks(state.teamRunId, configBundle.config);
    const configuredRetries = sidecar.caps.maxRetries;
    const retries = Number.isInteger(configuredRetries) ? configuredRetries : maxTaskRetries;
    const context = { teamRunId: state.teamRunId, config: configBundle.config };
    const retried = [];
    const failed = [];
    const warnings = [];

    for (const task of tasks) {
      if (task.status !== 'claimed' && task.status !== 'in_progress') continue;
      const owner = asNonEmptyString(task.owner);
      if (owner === null || !dead.has(owner) || taskAlreadyFailed(task)) continue;

      const attempt = taskAttempt(task);
      if (attempt - 1 < retries) {
        const reassigned = await reassignTeamTask(context, task.id, {
          toOwner: owner,
          reason: 'owner_session_lost_retry',
        });
        emit(buildWorkspaceTaskEvent(reassigned, workspaceDirectory), warnings);
        retried.push({
          taskId: task.id,
          owner,
          previousAttempt: attempt,
          attempt: taskAttempt(reassigned),
        });
        continue;
      }

      const failedTask = await annotateTask(
        state.teamRunId,
        task.id,
        {
          supervision: {
            outcome: 'failed',
            reason: 'owner_session_lost_retry_exhausted',
            at: now(),
          },
        },
        configBundle.config,
      );
      emit(buildWorkspaceTaskEvent(failedTask, workspaceDirectory), warnings);
      failed.push({ taskId: task.id, owner, attempt, reason: 'owner_session_lost_retry_exhausted' });
    }

    return { retried, failed, warnings };
  }

  function eligibleOwners(state) {
    const owners = new Set();
    for (const member of state.members) {
      if (member.sessionId === undefined) continue;
      if (member.status === 'errored' || member.status === 'shutdown_approved' || member.status === 'completed') {
        continue;
      }
      owners.add(member.name);
    }
    return owners;
  }

  async function admitUnlocked(teamRunId, record, state, maxSlots) {
    const owners = eligibleOwners(state);
    const childSessionIdByOwner = new Map();
    for (const member of state.members) {
      if (member.sessionId !== undefined) childSessionIdByOwner.set(member.name, member.sessionId);
    }

    const options = {
      eligibleOwners: owners,
      childSessionIdByOwner,
    };
    if (maxSlots !== undefined) options.maxSlots = maxSlots;
    const admission = await controller.admit(teamRunId, options);
    return {
      admission,
      claimedTaskIds: admission.claimed.map((task) => task.id),
      skipped: admission.skipped,
      paused: record.paused,
    };
  }

  function blockedAdmission(reason, runtimeStatus) {
    return {
      claimed: [],
      skipped: [],
      paused: false,
      blocked: true,
      reason,
      runtimeStatus,
    };
  }

  async function admitRun(teamRunId, record, options = {}) {
    if (record.cancel !== null && !record.cancel.settled) {
      return { ...blockedAdmission('cancelling', 'deleting'), claimedTaskIds: [] };
    }
    if (record.cancel !== null && record.cancel.settled) {
      return { ...blockedAdmission('cancelled', 'deleted'), claimedTaskIds: [] };
    }

    const state = await loadRunState(teamRunId);
    guardDuplicateMembers(state);
    if (record.paused) {
      return { ...blockedAdmission('paused', state.status), paused: true, claimedTaskIds: [] };
    }
    if (state.status !== 'active') {
      return { ...blockedAdmission(`runtime_${state.status}`, state.status), claimedTaskIds: [] };
    }

    await requireWorkspaceSidecar(teamRunId);
    const result = await admitUnlocked(teamRunId, record, state, options.maxSlots);
    return {
      ...result.admission,
      paused: false,
      runtimeStatus: state.status,
      claimedTaskIds: result.claimedTaskIds,
    };
  }

  function cancelledOutcome(teamRunId, cancel, extra = {}) {
    const outcome = {
      teamRunId,
      settled: true,
      cancelled: true,
      alreadySettled: extra.alreadySettled === true,
      cancel,
    };
    if (extra.runtimeMissing === true) outcome.runtimeMissing = true;
    if (extra.warnings !== undefined) outcome.warnings = extra.warnings;
    return outcome;
  }

  function settleCancelRecord(record, input) {
    const cancel = record.cancel === null
      ? { state: 'cancelling', requestedAt: now(), settled: false, cancelledSessionIds: [], retainedWorktrees: [], failures: [] }
      : record.cancel;
    return {
      ...cancel,
      state: 'cancelled',
      settled: true,
      settledAt: now(),
      cancelledSessionIds: input.cancelledSessionIds,
      retainedWorktrees: input.retainedWorktrees,
      failures: input.failures,
    };
  }

  async function stopSession(input) {
    const noteParent = input.parentSessionId;
    if (noteParent !== undefined && isFunctionValue(teamHostClient.session.synthetic)) {
      try {
        await cancelChildSession(teamHostClient, {
          parentSessionID: noteParent,
          childSessionID: input.sessionId,
          directory: workspaceDirectory,
          reason: input.reason,
        });
        return { stopped: true, warned: false };
      } catch (error) {
        if (!isSessionNotFoundError(error)) throw error;
        return stopByInterrupt(input, errorMessage(error));
      }
    }
    return stopByInterrupt(input, 'no cancellable parent note was available');
  }

  async function stopByInterrupt(input, warning) {
    try {
      const result = await teamHostClient.session.interrupt({
        sessionID: input.sessionId,
        query: { directory: workspaceDirectory },
      });
      return { stopped: true, warned: true, warning, interrupted: result?.interrupted === true };
    } catch (error) {
      if (isSessionNotFoundError(error)) return { stopped: true, warned: true, warning, interrupted: false };
      throw error;
    }
  }

  async function completeCancellation(teamRunId, options = {}) {
    let record = await readRecord(teamRunId);
    if (record.cancel !== null && record.cancel.settled) {
      return cancelledOutcome(teamRunId, record.cancel, { alreadySettled: true });
    }

    let state;
    try {
      state = await loadRunState(teamRunId);
    } catch (error) {
      if (error instanceof WorkspaceSupervisorError && error.code === WORKSPACE_SUPERVISOR_ERROR_CODES.runNotFound) {
        if (record.cancel === null) throw error;
        const settled = await updateRecord(teamRunId, (current) => ({
          ...current,
          cancel: settleCancelRecord(current, {
            cancelledSessionIds: current.cancel?.cancelledSessionIds ?? [],
            retainedWorktrees: current.cancel?.retainedWorktrees ?? [],
            failures: current.cancel?.failures ?? [],
          }),
        }));
        emitWatcherActor(teamRunId, 'idle');
        emitSupervision({
          teamRunId,
          paused: settled.paused,
          runtimeStatus: 'missing',
          cancel: settled.cancel,
          at: now(),
        });
        return cancelledOutcome(teamRunId, settled.cancel, { runtimeMissing: true });
      }
      throw error;
    }

    const retainedWorktrees = state.members
      .map((member) => member.worktreePath)
      .filter((worktreePath) => worktreePath !== undefined);

    record = await updateRecord(teamRunId, (current) => {
      if (current.cancel !== null && !current.cancel.settled) return current;
      return {
        ...current,
        cancel: {
          state: 'cancelling',
          requestedAt: now(),
          settled: false,
          cancelledSessionIds: [],
          retainedWorktrees,
          failures: [],
        },
      };
    });

    emitWatcherActor(teamRunId, 'running');

    const cancelledSessionIds = new Set();
    const failures = [];
    const warnings = [];

    for (const member of state.members) {
      if (member.sessionId === undefined || cancelledSessionIds.has(member.sessionId)) continue;
      try {
        const stop = await stopSession({
          sessionId: member.sessionId,
          parentSessionId: state.leadSessionId,
          reason: `workspace cancel ${teamRunId}`,
        });
        cancelledSessionIds.add(member.sessionId);
        if (stop.warned) warnings.push(`${member.name}: ${stop.warning}`);
      } catch (error) {
        failures.push({ name: member.name, sessionId: member.sessionId, message: errorMessage(error) });
      }
    }

    if (state.leadSessionId !== undefined && !cancelledSessionIds.has(state.leadSessionId)) {
      try {
        const stop = await stopSession({
          sessionId: state.leadSessionId,
          parentSessionId: options.parentSessionId,
          reason: `workspace cancel ${teamRunId}`,
        });
        cancelledSessionIds.add(state.leadSessionId);
        if (stop.warned) warnings.push(`team-lead: ${stop.warning}`);
      } catch (error) {
        failures.push({ name: 'team-lead', sessionId: state.leadSessionId, message: errorMessage(error) });
      }
    }

    if (failures.length > 0) {
      await updateRecord(teamRunId, (current) => ({
        ...current,
        cancel: {
          ...(current.cancel ?? {
            state: 'cancelling',
            requestedAt: now(),
            settled: false,
            cancelledSessionIds: [],
            retainedWorktrees,
            failures: [],
          }),
          cancelledSessionIds: [...cancelledSessionIds],
          failures,
        },
      }));
      emitWatcherActor(teamRunId, 'failed');
      throw new WorkspaceSupervisorError(
        WORKSPACE_SUPERVISOR_ERROR_CODES.cancelFailed,
        `workspace run ${teamRunId} could not stop every owned session`,
        { teamRunId, failures, warnings },
      );
    }

    let runtimeStatus = state.status;
    if (runtimeStatus === 'active' || runtimeStatus === 'shutdown_requested') {
      const transitioned = await transitionRuntimeState(
        teamRunId,
        (current) => (current.status === 'deleting' ? current : { ...current, status: 'deleting' }),
        configBundle.config,
      );
      runtimeStatus = transitioned.status;
    }
    if (runtimeStatus === 'creating') {
      const transitioned = await transitionRuntimeState(
        teamRunId,
        (current) => ({ ...current, status: 'failed' }),
        configBundle.config,
      );
      runtimeStatus = transitioned.status;
    }
    if (runtimeStatus === 'deleting') {
      const transitioned = await transitionRuntimeState(
        teamRunId,
        (current) => ({ ...current, status: 'deleted' }),
        configBundle.config,
      );
      runtimeStatus = transitioned.status;
    }

    const settled = await updateRecord(teamRunId, (current) => ({
      ...current,
      cancel: settleCancelRecord(current, {
        cancelledSessionIds: [...cancelledSessionIds],
        retainedWorktrees,
        failures: [],
      }),
    }));

    emitWatcherActor(teamRunId, 'idle');
    emitSupervision({
      teamRunId,
      paused: settled.paused,
      runtimeStatus,
      cancel: settled.cancel,
      at: now(),
    });
    const sink = [];
    emit(buildWorkspaceRunEvent({
      teamRunId,
      status: 'cancelled',
      runtimeStatus,
      updatedAt: now(),
    }, workspaceDirectory), sink);

    return {
      ...cancelledOutcome(teamRunId, settled.cancel),
      runtimeStatus,
      cancelledSessionIds: [...cancelledSessionIds],
      retainedWorktrees,
      warnings: [...warnings, ...sink],
    };
  }

  async function inspect(teamRunId) {
    const parsedTeamRunId = requireTeamRunId(teamRunId);
    const record = await readRecord(parsedTeamRunId);
    const state = await loadRunState(parsedTeamRunId);
    guardDuplicateMembers(state);
    const sidecar = await loadSidecar(parsedTeamRunId);
    const tasks = await listTeamTasks({ teamRunId: parsedTeamRunId, config: configBundle.config });
    const inspection = await inspectRunState(state);
    const classified = await classifyTasks(state, inspection, tasks);

    return {
      teamRunId: parsedTeamRunId,
      workspace: sidecar !== null,
      runtimeStatus: state.status,
      workspaceStatus: mapTeamRuntimeStatusToWorkspaceStatus(state.status),
      paused: record.paused,
      cancel: record.cancel,
      leadAlive: inspection.leadAlive,
      deadMembers: inspection.deadMembers,
      aliveMembers: inspection.aliveMembers,
      unspawnedMembers: inspection.unspawnedMembers,
      stuckTasks: classified.stuck,
      failedTasks: classified.failed,
      records: sidecar === null
        ? null
        : {
          agentSnapshotIds: sidecar.definitions.agentSnapshotIds,
          baselineId: sidecar.baselineId ?? null,
          integrationCandidateId: sidecar.integrationCandidateId ?? null,
        },
    };
  }

  async function reconcileRun(teamRunId) {
    const record = await readRecord(teamRunId);
    if (record.cancel !== null && !record.cancel.settled) {
      return {
        teamRunId,
        outcome: 'cancelling',
        runtimeStatus: 'unknown',
        paused: record.paused,
        cancel: record.cancel,
        stuckTaskIds: [],
        failedTaskIds: [],
        retriedTaskIds: [],
        admission: blockedAdmission('cancelling', 'unknown'),
      };
    }
    if (record.cancel !== null && record.cancel.settled) {
      return {
        teamRunId,
        outcome: 'cancelled',
        runtimeStatus: 'deleted',
        paused: record.paused,
        cancel: record.cancel,
        stuckTaskIds: [],
        failedTaskIds: [],
        retriedTaskIds: [],
        admission: null,
      };
    }

    const state = await loadRunState(teamRunId);
    guardDuplicateMembers(state);
    const sidecar = await loadSidecar(teamRunId);
    if (sidecar === null) {
      const sink = emitWatcherActor(teamRunId, 'idle');
      return {
        teamRunId,
        outcome: 'legacy-team-run',
        runtimeStatus: state.status,
        paused: record.paused,
        cancel: record.cancel,
        stuckTaskIds: [],
        failedTaskIds: [],
        retriedTaskIds: [],
        admission: null,
        warnings: sink,
      };
    }

    const restored = await restoreRecords(teamRunId, sidecar);
    const inspection = await inspectRunState(state);
    const tasks = await listTeamTasks({ teamRunId, config: configBundle.config });
    const classified = await classifyTasks(state, inspection, tasks);
    const pendingDelivery = await recoverPendingDeliveries(state);
    const disposition = await reconcileDeadTasks(state, inspection, sidecar);
    const stuckTaskIds = classified.stuck.map((task) => task.taskId);
    const retriedTaskIds = disposition.retried.map((task) => task.taskId);
    const retriedTaskIdSet = new Set(retriedTaskIds);
    const failedTaskIds = [...new Set([
      ...classified.failed.map((task) => task.taskId),
      ...disposition.failed.map((task) => task.taskId),
    ])].filter((taskId) => !retriedTaskIdSet.has(taskId));

    let admission = null;
    if (record.paused) {
      admission = { ...blockedAdmission('paused', state.status), paused: true };
    } else if (state.status === 'active') {
      const admitted = await admitUnlocked(teamRunId, record, state);
      admission = {
        ...admitted.admission,
        paused: false,
        runtimeStatus: state.status,
        claimedTaskIds: admitted.claimedTaskIds,
      };
    } else {
      admission = blockedAdmission(`runtime_${state.status}`, state.status);
    }

    const updated = await updateRecord(teamRunId, (current) => ({
      ...current,
      lastSweep: {
        at: now(),
        paused: current.paused,
        runtimeStatus: state.status,
        stuckTaskIds,
        failedTaskIds,
        retriedTaskIds,
      },
    }));

    const sink = [
      ...disposition.warnings,
      ...emitWatcherActor(teamRunId, 'idle'),
      ...emitSupervision({
        teamRunId,
        paused: updated.paused,
        runtimeStatus: state.status,
        cancel: updated.cancel,
        stuckTaskIds,
        failedTaskIds,
        retriedTaskIds,
        restored: {
          agentSnapshotIds: restored.agentSnapshots.map((ref) => ref.id),
          baselineId: restored.baseline === null ? null : restored.baseline.id,
          integrationCandidateId: restored.integrationCandidate === null
            ? null
            : restored.integrationCandidate.id,
        },
        admission: admission === null
          ? null
          : {
            paused: admission.paused === true,
            blocked: admission.blocked === true,
            reason: admission.reason ?? null,
            claimedTaskIds: admission.claimedTaskIds ?? [],
          },
        at: now(),
      }),
    ];

    return {
      teamRunId,
      outcome: record.paused ? 'paused' : 'recovered',
      runtimeStatus: state.status,
      paused: updated.paused,
      cancel: updated.cancel,
      restored,
      pendingDelivery,
      retried: disposition.retried,
      failed: disposition.failed,
      stuckTaskIds,
      failedTaskIds,
      retriedTaskIds,
      admission,
      warnings: sink,
    };
  }

  async function sweep() {
    if (sweepInFlight !== null) return sweepInFlight;
    const operation = performSweep()
      .catch((error) => {
        recordSweepFailure(error);
        throw error;
      })
      .finally(() => {
        sweepInFlight = null;
      });
    sweepInFlight = operation;
    return operation;
  }

  async function performSweep() {
    const at = now();
    watcher.status = 'running';
    const errors = [];
    const runs = [];

    const corruptRuntimeIds = await probeRuntimeStates(errors);

    let runIds = [];
    try {
      runIds = await listSupervisionRunIds();
    } catch (error) {
      errors.push({ scope: 'supervision', code: 'supervision_scan_failed', message: errorMessage(error) });
    }

    for (const teamRunId of runIds) {
      if (corruptRuntimeIds.has(teamRunId)) continue;
      try {
        const record = await readRecord(teamRunId);
        if (record.cancel === null || record.cancel.settled) continue;
        const cancelled = await serialize(teamRunId, () => completeCancellation(teamRunId));
        runs.push({
          teamRunId,
          outcome: 'cancelled',
          runtimeStatus: cancelled.runtimeStatus ?? 'deleted',
          paused: record.paused,
          cancel: cancelled.cancel,
        });
      } catch (error) {
        const entry = {
          teamRunId,
          code: error instanceof WorkspaceSupervisorError ? error.code : 'cancel_recovery_failed',
          message: errorMessage(error),
        };
        errors.push(entry);
        emitWatcherActor(teamRunId, 'failed');
        emitSupervision({
          teamRunId,
          paused: false,
          runtimeStatus: 'unknown',
          cancel: null,
          error: { code: entry.code, message: entry.message },
          at: now(),
        });
      }
    }

    let engine = null;
    await adoptInterruptedWorkspaceDeletes(errors, runs);
    try {
      const report = await resumeAllTeams(sessionContext, configBundle.config);
      engine = {
        resumed: report.resumed,
        marked_failed: report.marked_failed,
        marked_orphaned: report.marked_orphaned,
        cleaned: report.cleaned,
        errors: report.errors.map((error) => errorMessage(error)),
      };
      for (const message of engine.errors) {
        errors.push({ scope: 'team-core-resume', code: 'team_core_resume_failed', message });
      }
    } catch (error) {
      errors.push({ scope: 'team-core-resume', code: 'team_core_resume_failed', message: errorMessage(error) });
    }

    let teams = [];
    try {
      teams = await listActiveTeamsForSweep();
    } catch (error) {
      errors.push({ scope: 'runs', code: 'run_scan_failed', message: errorMessage(error) });
    }

    for (const team of teams) {
      emitWatcherActor(team.teamRunId, 'running');
      try {
        const result = await serialize(team.teamRunId, () => reconcileRun(team.teamRunId));
        runs.push(result);
      } catch (error) {
        const entry = {
          teamRunId: team.teamRunId,
          code: error instanceof WorkspaceSupervisorError ? error.code : 'run_recovery_failed',
          message: errorMessage(error),
        };
        errors.push(entry);
        emitWatcherActor(team.teamRunId, 'failed');
        emitSupervision({
          teamRunId: team.teamRunId,
          paused: false,
          runtimeStatus: team.status,
          cancel: null,
          error: { code: entry.code, message: entry.message },
          at: now(),
        });
        runs.push({ teamRunId: team.teamRunId, outcome: 'error', ...entry });
      }
    }

    watcher.status = errors.length > 0 ? 'failed' : 'idle';
    watcher.lastSweepAt = now();
    watcher.lastError = errors.length === 0 ? null : errors[0];
    watcher.runs = runs.map((run) => ({
      teamRunId: run.teamRunId,
      outcome: run.outcome,
      runtimeStatus: run.runtimeStatus,
      paused: run.paused === true,
      cancelSettled: run.cancel !== null && run.cancel !== undefined && run.cancel.settled === true,
      stuckTaskIds: run.stuckTaskIds ?? [],
      failedTaskIds: run.failedTaskIds ?? [],
      retriedTaskIds: run.retriedTaskIds ?? [],
    }));

    const result = { at, status: watcher.status, runs, errors, engine };
    return result;
  }

  async function listActiveTeamsForSweep() {
    return listActiveTeams(configBundle.config);
  }

  async function pause(teamRunId) {
    const parsedTeamRunId = requireTeamRunId(teamRunId);
    return serialize(parsedTeamRunId, async () => {
      const record = await readRecord(parsedTeamRunId);
      if (record.cancel !== null && record.cancel.settled) {
        fail(
          WORKSPACE_SUPERVISOR_ERROR_CODES.runCancelled,
          `workspace run ${parsedTeamRunId} is already cancelled`,
          { teamRunId: parsedTeamRunId },
        );
      }
      if (record.cancel !== null && !record.cancel.settled) {
        fail(
          WORKSPACE_SUPERVISOR_ERROR_CODES.cancelFailed,
          `workspace run ${parsedTeamRunId} is still being cancelled`,
          { teamRunId: parsedTeamRunId },
        );
      }
      const state = await loadRunState(parsedTeamRunId);
      await requireWorkspaceSidecar(parsedTeamRunId);

      const updated = await updateRecord(parsedTeamRunId, (current) => {
        if (current.paused) return current;
        return {
          ...current,
          paused: true,
          pauseRequestedAt: current.pauseRequestedAt ?? now(),
        };
      });
      emitWatcherActor(parsedTeamRunId, 'idle');
      emitSupervision({
        teamRunId: parsedTeamRunId,
        paused: updated.paused,
        runtimeStatus: state.status,
        cancel: updated.cancel,
        at: now(),
      });
      return {
        teamRunId: parsedTeamRunId,
        paused: true,
        alreadyPaused: record.paused,
        runtimeStatus: state.status,
        pauseRequestedAt: updated.pauseRequestedAt,
      };
    });
  }

  async function resume(teamRunId) {
    const parsedTeamRunId = requireTeamRunId(teamRunId);
    return serialize(parsedTeamRunId, async () => {
      const record = await readRecord(parsedTeamRunId);
      if (record.cancel !== null && record.cancel.settled) {
        fail(
          WORKSPACE_SUPERVISOR_ERROR_CODES.runCancelled,
          `workspace run ${parsedTeamRunId} is cancelled and cannot resume`,
          { teamRunId: parsedTeamRunId },
        );
      }
      if (record.cancel !== null && !record.cancel.settled) {
        fail(
          WORKSPACE_SUPERVISOR_ERROR_CODES.cancelFailed,
          `workspace run ${parsedTeamRunId} is still being cancelled`,
          { teamRunId: parsedTeamRunId },
        );
      }

      const engine = await resumeAllTeams(sessionContext, configBundle.config);
      const state = await loadRunState(parsedTeamRunId);
      guardDuplicateMembers(state);
      const sidecar = await requireWorkspaceSidecar(parsedTeamRunId);
      const restored = await restoreRecords(parsedTeamRunId, sidecar);
      const inspection = await inspectRunState(state);
      const tasks = await listTeamTasks({ teamRunId: parsedTeamRunId, config: configBundle.config });
      const classified = await classifyTasks(state, inspection, tasks);
      const pendingDelivery = await recoverPendingDeliveries(state);
      const disposition = await reconcileDeadTasks(state, inspection, sidecar);
      const stuckTaskIds = classified.stuck.map((task) => task.taskId);
      const retriedTaskIds = disposition.retried.map((task) => task.taskId);
      const retriedTaskIdSet = new Set(retriedTaskIds);
      const failedTaskIds = [...new Set([
        ...classified.failed.map((task) => task.taskId),
        ...disposition.failed.map((task) => task.taskId),
      ])].filter((taskId) => !retriedTaskIdSet.has(taskId));

      const updated = await updateRecord(parsedTeamRunId, (current) => ({
        ...current,
        paused: false,
        resumedAt: now(),
        lastSweep: {
          at: now(),
          paused: false,
          runtimeStatus: state.status,
          stuckTaskIds,
          failedTaskIds,
          retriedTaskIds,
        },
      }));

      let admission;
      if (state.status === 'active') {
        const admitted = await admitUnlocked(parsedTeamRunId, updated, state);
        admission = {
          ...admitted.admission,
          paused: false,
          runtimeStatus: state.status,
          claimedTaskIds: admitted.claimedTaskIds,
        };
      } else {
        admission = blockedAdmission(`runtime_${state.status}`, state.status);
      }

      emitWatcherActor(parsedTeamRunId, 'idle');
      emitSupervision({
        teamRunId: parsedTeamRunId,
        paused: false,
        runtimeStatus: state.status,
        cancel: updated.cancel,
        stuckTaskIds,
        failedTaskIds,
        retriedTaskIds,
        restored: {
          agentSnapshotIds: restored.agentSnapshots.map((ref) => ref.id),
          baselineId: restored.baseline === null ? null : restored.baseline.id,
          integrationCandidateId: restored.integrationCandidate === null
            ? null
            : restored.integrationCandidate.id,
        },
        admission: {
          paused: false,
          blocked: admission.blocked === true,
          reason: admission.reason ?? null,
          claimedTaskIds: admission.claimedTaskIds ?? [],
        },
        at: now(),
      });

      return {
        teamRunId: parsedTeamRunId,
        resumed: true,
        runtimeStatus: state.status,
        engine: {
          resumed: engine.resumed,
          marked_failed: engine.marked_failed,
          marked_orphaned: engine.marked_orphaned,
          cleaned: engine.cleaned,
          errors: engine.errors.map((error) => errorMessage(error)),
        },
        restored,
        pendingDelivery,
        stuckTaskIds,
        failedTaskIds,
        retried: disposition.retried,
        failed: disposition.failed,
        admission,
        warnings: disposition.warnings,
      };
    });
  }

  async function cancel(teamRunId, options = {}) {
    const parsedTeamRunId = requireTeamRunId(teamRunId);
    const parentSessionId = asNonEmptyString(options.parentSessionId) ?? undefined;
    return serialize(parsedTeamRunId, () => completeCancellation(parsedTeamRunId, { parentSessionId }));
  }

  async function admit(teamRunId, options = {}) {
    const parsedTeamRunId = requireTeamRunId(teamRunId);
    return serialize(parsedTeamRunId, async () => {
      const record = await readRecord(parsedTeamRunId);
      const result = await admitRun(parsedTeamRunId, record, options);
      emitWatcherActor(parsedTeamRunId, 'idle');
      emitSupervision({
        teamRunId: parsedTeamRunId,
        paused: record.paused,
        runtimeStatus: result.runtimeStatus ?? 'unknown',
        cancel: record.cancel,
        admission: {
          paused: result.paused === true,
          blocked: result.blocked === true,
          reason: result.reason ?? null,
          claimedTaskIds: result.claimedTaskIds ?? [],
        },
        at: now(),
      });
      if (options.maxSlots !== undefined) {
        return { ...result, maxSlots: options.maxSlots };
      }
      return result;
    });
  }

  function status() {
    return {
      kind: 'watcher',
      status: watcher.status,
      watching: watcher.watching,
      intervalMs: watcher.intervalMs,
      lastSweepAt: watcher.lastSweepAt,
      lastError: watcher.lastError,
      runs: watcher.runs.map((run) => ({ ...run })),
    };
  }

  function recordSweepFailure(error) {
    watcher.status = 'failed';
    watcher.lastError = { code: 'supervisor_sweep_failed', message: errorMessage(error) };
  }

  function start(options = {}) {
    if (watcher.watching) return status();
    const intervalMs = positiveIntegerOption(options.intervalMs, DEFAULT_WATCH_INTERVAL_MS, 'intervalMs');
    if (intervalMs <= 0) {
      fail(WORKSPACE_SUPERVISOR_ERROR_CODES.invalidRequest, 'intervalMs must be positive');
    }
    watcher.watching = true;
    watcher.intervalMs = intervalMs;
    watcher.timer = setInterval(() => {
      void sweep().catch(recordSweepFailure);
    }, intervalMs);
    if (isFunctionValue(watcher.timer.unref)) watcher.timer.unref();
    void sweep().catch(recordSweepFailure);
    return status();
  }

  function stop() {
    if (watcher.timer !== null) {
      clearInterval(watcher.timer);
      watcher.timer = null;
    }
    watcher.watching = false;
    watcher.intervalMs = null;
    return status();
  }

  return Object.freeze({
    sweep,
    inspect,
    pause,
    resume,
    cancel,
    admit,
    status,
    start,
    stop,
  });
}
