import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createRuntimeState, loadRuntimeState, transitionRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { writeWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import {
  createWorkspaceMetadata,
  updateWorkspaceMetadata,
} from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { createTeamTaskGraph, claimTeamTask, listTeamTasks, updateTeamTaskStatus } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { createWorkspaceController } from './controller.js';
import { createWorkspaceSupervisor, WORKSPACE_SUPERVISOR_ERROR_CODES } from './supervisor.js';

const NOW = 1_800_000_000_000;
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333';
const RUN_ONE = '11111111-1111-4111-8111-111111111111';
const RUN_TWO = '22222222-2222-4222-8222-222222222222';
const SESSIONS = Object.freeze({
  lead: 'ses_lead',
  alpha: 'ses_alpha',
  beta: 'ses_beta',
  anchor: 'ses_anchor',
});
const BOUNDS = Object.freeze({ maxMembers: 4, maxParallelMembers: 4, maxWallClockMinutes: 10 });

const temporaryRoots = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function createSpec(name, worktreePaths = {}) {
  return {
    version: 1,
    name,
    leadAgentId: 'lead',
    members: ['alpha', 'beta'].map((memberName) => {
      const member = {
        kind: 'subagent_type',
        name: memberName,
        subagent_type: 'sisyphus',
        backendType: 'in-process',
        isActive: true,
      };
      if (worktreePaths[memberName] !== undefined) member.worktreePath = worktreePaths[memberName];
      return member;
    }),
  };
}

function supervisionFile(root, teamRunId) {
  return path.join(root, 'teams', 'supervision', `${teamRunId}.json`);
}

function runtimeStateFile(root, teamRunId) {
  return path.join(root, 'teams', 'runtime', teamRunId, 'state.json');
}

function workspaceFile(root, teamRunId) {
  return path.join(root, 'teams', 'runtime', teamRunId, 'workspace.json');
}

function taskFile(root, teamRunId, taskId) {
  return path.join(root, 'teams', 'runtime', teamRunId, 'tasks', `${taskId}.json`);
}

async function createHarness() {
  const root = await mkdtemp(path.join(tmpdir(), 'workspace-supervisor-'));
  temporaryRoots.push(root);
  const config = resolveTeamRuntimeConfig(root, BOUNDS).config;
  const sessionAlive = new Map();
  const sessionHistory = new Map();
  const sessionCalls = [];

  const sessionContext = {
    client: {
      session: {
        get: async ({ path: { id } }) => {
          sessionCalls.push({ op: 'get', id });
          if (sessionAlive.get(id) === false) {
            return { error: { status: 404, message: `${id} not found` } };
          }
          return { data: { id } };
        },
        messages: async ({ path: { id } }) => {
          sessionCalls.push({ op: 'messages', id });
          return { data: sessionHistory.get(id) ?? [] };
        },
      },
    },
  };

  const hostCalls = [];
  let onHostCall = null;
  const teamHostClient = {
    session: {
      synthetic: async (args) => {
        hostCalls.push({ op: 'synthetic', sessionID: args.sessionID });
        if (onHostCall !== null) await onHostCall();
        return {};
      },
      interrupt: async (args) => {
        hostCalls.push({ op: 'interrupt', sessionID: args.sessionID });
        if (onHostCall !== null) await onHostCall();
        return { interrupted: true };
      },
    },
  };

  const events = [];
  const emitEvent = (payload, options) => {
    events.push({ payload, options });
  };

  const controller = createWorkspaceController({
    stateDir: root,
    workspaceDirectory: root,
    openCodeSessionClient: async () => ({ session: {} }),
    teamHostClient,
    planner: async () => {
      throw new Error('the supervisor never calls the planner');
    },
    ports: {
      isKnownAgent: () => true,
      isCategoryResolvable: () => true,
    },
    bounds: BOUNDS,
    emitEvent,
  });

  const supervisor = (overrides = {}) => createWorkspaceSupervisor({
    stateDir: root,
    workspaceDirectory: root,
    sessionContext,
    teamHostClient,
    controller,
    emitEvent,
    bounds: BOUNDS,
    ...overrides,
  });

  return {
    root,
    config,
    sessionAlive,
    sessionHistory,
    sessionCalls,
    hostCalls,
    setHostCall: (handler) => {
      onHostCall = handler;
    },
    events,
    supervisor,
  };
}

async function seedRun(harness, options = {}) {
  const teamRunId = options.teamRunId ?? RUN_ONE;
  const sessions = options.sessions ?? { alpha: SESSIONS.alpha, beta: SESSIONS.beta };
  const spec = createSpec(options.name ?? `team-${teamRunId.slice(0, 8)}`, options.worktreePaths ?? {});
  await createRuntimeState(spec, SESSIONS.lead, 'user', harness.config, teamRunId);
  await createWorkspaceMetadata(teamRunId, {
    goal: { objective: 'verify the supervisor' },
    definitions: { teamId: spec.name },
    caps: { maxRetries: options.maxRetries ?? 2 },
  }, harness.config);

  await transitionRuntimeState(teamRunId, (state) => ({
    ...state,
    status: options.status ?? 'active',
    members: state.members.map((member) => {
      const sessionId = sessions[member.name];
      const next = { ...member, status: sessionId === undefined ? 'pending' : 'running' };
      if (sessionId !== undefined) next.sessionId = sessionId;
      return next;
    }),
  }), harness.config);

  harness.sessionAlive.set(SESSIONS.lead, true);
  for (const sessionId of Object.values(sessions)) {
    if (sessionId !== undefined) harness.sessionAlive.set(sessionId, true);
  }
  return teamRunId;
}

async function seedTask(harness, teamRunId, input) {
  const context = { teamRunId, config: harness.config };
  const graph = await createTeamTaskGraph(context, [{
    id: input.key,
    subject: input.key,
    description: `${input.key} for ${input.owner}`,
    owner: input.owner,
    metadata: { taskKey: input.key, writeScope: [`src/${input.key}`] },
  }]);
  const task = graph.tasks[0];

  if (input.status === 'claimed' || input.status === 'in_progress') {
    if (input.attempt === undefined) {
      await claimTeamTask(context, task.id, input.owner);
    } else {
      await claimTeamTask(context, task.id, input.owner, { metadata: { attempt: input.attempt } });
    }
    if (input.status === 'in_progress') {
      await updateTeamTaskStatus(context, task.id, 'in_progress', input.owner);
    }
  }
  return task;
}

async function readTask(harness, teamRunId, taskId) {
  const tasks = await listTeamTasks({ teamRunId, config: harness.config });
  return tasks.find((task) => task.id === taskId);
}

function watcherActors(events) {
  return events
    .map((event) => event.payload)
    .filter((payload) => payload.type === 'alcode:workspace.actor.updated')
    .map((payload) => payload.properties.actor)
    .filter((actor) => actor.kind === 'watcher');
}

function runReport(report, teamRunId) {
  return report.runs.find((run) => run.teamRunId === teamRunId);
}

async function rewriteTask(harness, teamRunId, taskId, update) {
  const filePath = taskFile(harness.root, teamRunId, taskId);
  const task = JSON.parse(await readFile(filePath, 'utf8'));
  await writeFile(filePath, `${JSON.stringify(update(task), null, 2)}\n`);
}

describe('workspace supervisor', () => {
  it('resumes an active run after restart without creating duplicate members or sessions', async () => {
    const harness = await createHarness();
    await seedRun(harness);
    const running = await seedTask(harness, RUN_ONE, {
      owner: 'alpha',
      key: 't1',
      status: 'in_progress',
      attempt: 1,
    });
    const queued = await seedTask(harness, RUN_ONE, { owner: 'beta', key: 't2' });
    const before = await loadRuntimeState(RUN_ONE, harness.config);

    const first = harness.supervisor();
    const firstSweep = await first.sweep();
    const afterFirst = await loadRuntimeState(RUN_ONE, harness.config);

    expect(firstSweep.status).toBe('idle');
    expect(firstSweep.engine.resumed).toBe(1);
    expect(afterFirst.members.map((member) => member.name)).toEqual(['alpha', 'beta']);
    expect(afterFirst.members.map((member) => member.sessionId)).toEqual(before.members.map((member) => member.sessionId));
    expect((await readTask(harness, RUN_ONE, queued.id)).status).toBe('claimed');

    const restarted = harness.supervisor();
    const secondSweep = await restarted.sweep();
    const afterSecond = await loadRuntimeState(RUN_ONE, harness.config);

    expect(secondSweep.engine.resumed).toBe(1);
    expect(afterSecond.members).toHaveLength(2);
    expect(afterSecond.members.map((member) => member.sessionId)).toEqual(before.members.map((member) => member.sessionId));
    expect((await readTask(harness, RUN_ONE, running.id)).status).toBe('in_progress');
    expect((await readTask(harness, RUN_ONE, queued.id)).status).toBe('claimed');
    expect(harness.sessionCalls.some((call) => call.op === 'create')).toBe(false);

    const status = restarted.status();
    expect(status.status).toBe('idle');
    expect(status.watching).toBe(false);
    expect(status.runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ teamRunId: RUN_ONE, outcome: 'recovered', paused: false }),
    ]));
    const actors = watcherActors(harness.events);
    expect(actors.some((actor) => actor.status === 'running')).toBe(true);
    expect(actors.some((actor) => actor.status === 'idle')).toBe(true);
    expect(harness.events.some((event) => event.payload.type === 'alcode:workspace.watcher.updated')).toBe(true);
    expect(runReport(firstSweep, RUN_ONE).outcome).toBe('recovered');
  });

  it('marks a dead child and retries its task with the attempt audit', async () => {
    const harness = await createHarness();
    await seedRun(harness);
    const task = await seedTask(harness, RUN_ONE, {
      owner: 'alpha',
      key: 't1',
      status: 'in_progress',
      attempt: 1,
    });
    harness.sessionAlive.set(SESSIONS.alpha, false);

    const report = await harness.supervisor().sweep();
    const state = await loadRuntimeState(RUN_ONE, harness.config);
    const updated = await readTask(harness, RUN_ONE, task.id);

    expect(state.members.find((member) => member.name === 'alpha').status).toBe('errored');
    expect(updated.status).toBe('pending');
    expect(updated.metadata.attempt).toBe(2);
    expect(updated.metadata.assignmentHistory.at(-1)).toMatchObject({
      event: 'reassigned',
      owner: 'alpha',
      reason: 'owner_session_lost_retry',
      attempt: 1,
    });

    const run = runReport(report, RUN_ONE);
    expect(run.retriedTaskIds).toContain(task.id);
    expect(run.failedTaskIds).not.toContain(task.id);
    expect(run.retried).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, owner: 'alpha', previousAttempt: 1, attempt: 2 }),
    ]));
    const taskEvents = harness.events
      .filter((event) => event.payload.type === 'alcode:workspace.task.updated')
      .map((event) => event.payload.properties.task);
    expect(taskEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, status: 'pending', owner: 'alpha' }),
    ]));
  });

  it('fails a dead child task after the retry policy is exhausted', async () => {
    const harness = await createHarness();
    await seedRun(harness, { maxRetries: 2 });
    const task = await seedTask(harness, RUN_ONE, {
      owner: 'alpha',
      key: 't1',
      status: 'in_progress',
      attempt: 3,
    });
    harness.sessionAlive.set(SESSIONS.alpha, false);

    const report = await harness.supervisor().sweep();
    const updated = await readTask(harness, RUN_ONE, task.id);
    const run = runReport(report, RUN_ONE);

    expect(updated.status).toBe('in_progress');
    expect(updated.metadata.supervision).toMatchObject({
      outcome: 'failed',
      reason: 'owner_session_lost_retry_exhausted',
    });
    expect(run.failedTaskIds).toContain(task.id);
    expect(run.failed).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, owner: 'alpha', attempt: 3 }),
    ]));
  });

  it('persists pause across restart, stops new claims, and resumes them once', async () => {
    const harness = await createHarness();
    await seedRun(harness);
    const alphaTask = await seedTask(harness, RUN_ONE, { owner: 'alpha', key: 't1' });
    const betaTask = await seedTask(harness, RUN_ONE, { owner: 'beta', key: 't2' });

    const first = harness.supervisor();
    await first.pause(RUN_ONE);
    const record = JSON.parse(await readFile(supervisionFile(harness.root, RUN_ONE), 'utf8'));
    expect(record.paused).toBe(true);

    const blocked = await first.admit(RUN_ONE);
    expect(blocked.reason).toBe('paused');
    expect(blocked.claimed).toEqual([]);

    const restarted = harness.supervisor();
    const stillBlocked = await restarted.admit(RUN_ONE);
    expect(stillBlocked.paused).toBe(true);
    expect(stillBlocked.claimed).toEqual([]);
    expect((await listTeamTasks({ teamRunId: RUN_ONE, config: harness.config })).every((task) => task.status === 'pending')).toBe(true);

    const resumed = await restarted.resume(RUN_ONE);
    expect([...resumed.admission.claimedTaskIds].sort()).toEqual([alphaTask.id, betaTask.id].sort());
    expect((await listTeamTasks({ teamRunId: RUN_ONE, config: harness.config })).every((task) => task.status === 'claimed')).toBe(true);

    const afterResume = await restarted.admit(RUN_ONE);
    expect(afterResume.claimed).toEqual([]);
  });

  it('cancels every owned child, retains the unmerged worktree, and settles exactly once', async () => {
    const harness = await createHarness();
    const worktreePath = path.join(harness.root, 'worktrees', RUN_ONE, 'alpha');
    await mkdir(worktreePath, { recursive: true });
    await writeFile(path.join(worktreePath, 'unmerged.txt'), 'work in progress');
    await seedRun(harness, { worktreePaths: { alpha: worktreePath } });

    let intentSeen = false;
    harness.setHostCall(async () => {
      const record = JSON.parse(await readFile(supervisionFile(harness.root, RUN_ONE), 'utf8'));
      if (record.cancel?.state === 'cancelling' && record.cancel?.settled === false) intentSeen = true;
    });

    const first = harness.supervisor();
    const result = await first.cancel(RUN_ONE, { parentSessionId: SESSIONS.anchor });
    const cancelledState = await loadRuntimeState(RUN_ONE, harness.config);
    const record = JSON.parse(await readFile(supervisionFile(harness.root, RUN_ONE), 'utf8'));

    expect(intentSeen).toBe(true);
    expect(result.runtimeStatus).toBe('deleted');
    expect(result.retainedWorktrees).toEqual([worktreePath]);
    expect(existsSync(path.join(worktreePath, 'unmerged.txt'))).toBe(true);
    expect(cancelledState.status).toBe('deleted');
    expect(record.cancel.settled).toBe(true);
    expect(record.cancel.state).toBe('cancelled');
    expect([...result.cancelledSessionIds].sort()).toEqual([SESSIONS.alpha, SESSIONS.beta, SESSIONS.lead].sort());
    expect(harness.hostCalls.filter((call) => call.op === 'interrupt').map((call) => call.sessionID).sort())
      .toEqual([SESSIONS.alpha, SESSIONS.beta, SESSIONS.lead].sort());

    const callsAfterFirstCancel = harness.hostCalls.length;
    const second = await first.cancel(RUN_ONE, { parentSessionId: SESSIONS.anchor });
    expect(second.alreadySettled).toBe(true);
    expect(harness.hostCalls).toHaveLength(callsAfterFirstCancel);
  });

  it('finishes a persisted cancellation intent after a crash', async () => {
    const harness = await createHarness();
    const worktreePath = path.join(harness.root, 'worktrees', RUN_ONE, 'alpha');
    await mkdir(worktreePath, { recursive: true });
    await writeFile(path.join(worktreePath, 'unmerged.txt'), 'kept');
    await seedRun(harness, { worktreePaths: { alpha: worktreePath } });

    await mkdir(path.dirname(supervisionFile(harness.root, RUN_ONE)), { recursive: true });
    await writeFile(supervisionFile(harness.root, RUN_ONE), `${JSON.stringify({
      version: 1,
      teamRunId: RUN_ONE,
      paused: false,
      cancel: {
        state: 'cancelling',
        requestedAt: NOW,
        settled: false,
        cancelledSessionIds: [],
        retainedWorktrees: [worktreePath],
        failures: [],
      },
      updatedAt: NOW,
    }, null, 2)}\n`);

    const report = await harness.supervisor().sweep();
    const record = JSON.parse(await readFile(supervisionFile(harness.root, RUN_ONE), 'utf8'));

    expect(record.cancel.settled).toBe(true);
    expect(record.cancel.retainedWorktrees).toEqual([worktreePath]);
    expect(existsSync(path.join(worktreePath, 'unmerged.txt'))).toBe(true);
    expect(runReport(report, RUN_ONE).outcome).toBe('cancelled');
    expect(harness.hostCalls.filter((call) => call.op === 'interrupt')).toHaveLength(3);
    await expect(loadRuntimeState(RUN_ONE, harness.config)).rejects.toBeTruthy();
  });

  it('adopts a workspace run left in deleting instead of letting resume delete its worktree', async () => {
    const harness = await createHarness();
    const worktreePath = path.join(harness.root, 'worktrees', RUN_ONE, 'alpha');
    await mkdir(worktreePath, { recursive: true });
    await writeFile(path.join(worktreePath, 'unmerged.txt'), 'kept');
    await seedRun(harness, { worktreePaths: { alpha: worktreePath } });
    await transitionRuntimeState(RUN_ONE, (current) => ({ ...current, status: 'deleting' }), harness.config);

    const report = await harness.supervisor().sweep();
    const record = JSON.parse(await readFile(supervisionFile(harness.root, RUN_ONE), 'utf8'));

    expect(record.cancel.settled).toBe(true);
    expect(record.cancel.retainedWorktrees).toEqual([worktreePath]);
    expect(existsSync(path.join(worktreePath, 'unmerged.txt'))).toBe(true);
    expect(runReport(report, RUN_ONE).outcome).toBe('cancelled');
  });

  it('keeps an unsettled cancellation blocking admission when a child stop fails', async () => {
    const harness = await createHarness();
    await seedRun(harness, { teamRunId: RUN_ONE });
    const task = await seedTask(harness, RUN_ONE, { owner: 'alpha', key: 't1' });

    await mkdir(path.dirname(supervisionFile(harness.root, RUN_ONE)), { recursive: true });
    await writeFile(supervisionFile(harness.root, RUN_ONE), `${JSON.stringify({
      version: 1,
      teamRunId: RUN_ONE,
      paused: false,
      cancel: {
        state: 'cancelling',
        requestedAt: NOW,
        settled: false,
        cancelledSessionIds: [],
        retainedWorktrees: [],
        failures: [],
      },
      updatedAt: NOW,
    }, null, 2)}\n`);
    harness.setHostCall(() => {
      throw new Error('host refused the cancellation');
    });

    const report = await harness.supervisor().sweep();
    const record = JSON.parse(await readFile(supervisionFile(harness.root, RUN_ONE), 'utf8'));
    const run = runReport(report, RUN_ONE);

    expect(report.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ teamRunId: RUN_ONE, code: WORKSPACE_SUPERVISOR_ERROR_CODES.cancelFailed }),
    ]));
    expect(record.cancel.settled).toBe(false);
    expect(record.cancel.state).toBe('cancelling');
    expect(run.outcome).toBe('cancelling');
    expect(run.admission.blocked).toBe(true);
    expect((await readTask(harness, RUN_ONE, task.id)).status).toBe('pending');
  });

  it('fails visibly on corrupt runtime state without blocking a healthy run', async () => {
    const harness = await createHarness();
    await seedRun(harness, { teamRunId: RUN_ONE });
    await seedRun(harness, { teamRunId: RUN_TWO, name: 'team-two' });
    await writeFile(runtimeStateFile(harness.root, RUN_TWO), '{ this is not json');

    const report = await harness.supervisor().sweep();

    expect(report.status).toBe('failed');
    expect(report.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ teamRunId: RUN_TWO, code: WORKSPACE_SUPERVISOR_ERROR_CODES.runCorrupt }),
    ]));
    expect(runReport(report, RUN_ONE).outcome).toBe('recovered');
    expect(watcherActors(harness.events).some((actor) => actor.teamRunId === RUN_TWO && actor.status === 'failed')).toBe(true);
    const errorEvent = harness.events.find((event) => event.payload.type === 'alcode:workspace.watcher.updated'
      && event.payload.properties.teamRunId === RUN_TWO
      && event.payload.properties.error !== undefined);
    expect(errorEvent).toBeDefined();
    await expect(harness.supervisor().pause(RUN_TWO)).rejects.toMatchObject({
      code: WORKSPACE_SUPERVISOR_ERROR_CODES.runCorrupt,
    });
  });

  it('fails visibly on a corrupt supervision record and a corrupt sidecar', async () => {
    const harness = await createHarness();
    await seedRun(harness, { teamRunId: RUN_ONE });
    await seedRun(harness, { teamRunId: RUN_TWO, name: 'team-two' });

    await mkdir(path.dirname(supervisionFile(harness.root, RUN_ONE)), { recursive: true });
    await writeFile(supervisionFile(harness.root, RUN_ONE), '{ not supervision }');
    await writeFile(workspaceFile(harness.root, RUN_TWO), '{ not a sidecar }');

    await expect(harness.supervisor().pause(RUN_ONE)).rejects.toMatchObject({
      code: WORKSPACE_SUPERVISOR_ERROR_CODES.supervisorStateCorrupt,
    });

    const report = await harness.supervisor().sweep();
    expect(report.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ teamRunId: RUN_ONE, code: WORKSPACE_SUPERVISOR_ERROR_CODES.supervisorStateCorrupt }),
      expect.objectContaining({ teamRunId: RUN_TWO, code: WORKSPACE_SUPERVISOR_ERROR_CODES.runCorrupt }),
    ]));
  });

  it('refuses to resume a run whose duplicate session could spawn duplicate work', async () => {
    const harness = await createHarness();
    await seedRun(harness, { sessions: { alpha: 'ses_shared', beta: 'ses_shared' } });
    const task = await seedTask(harness, RUN_ONE, { owner: 'alpha', key: 't1' });

    const report = await harness.supervisor().sweep();
    const after = await readTask(harness, RUN_ONE, task.id);

    expect(report.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ teamRunId: RUN_ONE, code: WORKSPACE_SUPERVISOR_ERROR_CODES.duplicateSession }),
    ]));
    expect(after.status).toBe('pending');
    expect(harness.sessionCalls.some((call) => call.op === 'create')).toBe(false);
  });

  it('restores immutable records and recovers a pending delivery on resume', async () => {
    const harness = await createHarness();
    await seedRun(harness, { teamRunId: RUN_ONE });
    await writeWorkspaceRecord(RUN_ONE, 'agent_snapshot', { id: 'snap_1', content: { name: 'alpha' } }, harness.config);
    await writeWorkspaceRecord(RUN_ONE, 'baseline', { id: 'base_1', content: { mode: 'snapshot-current-work' } }, harness.config);
    await writeWorkspaceRecord(RUN_ONE, 'integration_candidate', { id: 'int_1', content: { branch: 'integration' } }, harness.config);
    await updateWorkspaceMetadata(RUN_ONE, (current) => ({
      ...current,
      revision: current.revision + 1,
      definitions: { ...current.definitions, agentSnapshotIds: ['snap_1'] },
      baselineId: 'base_1',
      integrationCandidateId: 'int_1',
    }), harness.config);
    await transitionRuntimeState(RUN_ONE, (current) => ({
      ...current,
      members: current.members.map((member) => (
        member.name === 'alpha'
          ? { ...member, pendingInjectedMessageIds: [MESSAGE_ID] }
          : member
      )),
    }), harness.config);
    harness.sessionHistory.set(SESSIONS.alpha, [{
      role: 'assistant',
      text: `<peer_message messageId="${MESSAGE_ID}">work</peer_message>`,
    }]);

    const resumed = await harness.supervisor().resume(RUN_ONE);
    const state = await loadRuntimeState(RUN_ONE, harness.config);
    const delivery = resumed.pendingDelivery.results.find((entry) => entry.member === 'alpha');

    expect(resumed.restored.agentSnapshots).toEqual([expect.objectContaining({ id: 'snap_1', kind: 'agent_snapshot' })]);
    expect(resumed.restored.baseline).toMatchObject({ id: 'base_1', kind: 'baseline' });
    expect(resumed.restored.integrationCandidate).toMatchObject({ id: 'int_1', kind: 'integration_candidate' });
    expect(delivery.acked).toContain(MESSAGE_ID);
    expect(state.members.find((member) => member.name === 'alpha').pendingInjectedMessageIds).toEqual([]);
  });

  it('fails visibly when a declared immutable record cannot be restored', async () => {
    const harness = await createHarness();
    await seedRun(harness, { teamRunId: RUN_ONE });
    const task = await seedTask(harness, RUN_ONE, { owner: 'alpha', key: 't1' });
    await updateWorkspaceMetadata(RUN_ONE, (current) => ({
      ...current,
      revision: current.revision + 1,
      baselineId: 'missing_baseline',
    }), harness.config);

    const report = await harness.supervisor().sweep();

    expect(report.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ teamRunId: RUN_ONE, code: WORKSPACE_SUPERVISOR_ERROR_CODES.restoreFailed }),
    ]));
    expect((await readTask(harness, RUN_ONE, task.id)).status).toBe('pending');
    await expect(harness.supervisor().resume(RUN_ONE)).rejects.toMatchObject({
      code: WORKSPACE_SUPERVISOR_ERROR_CODES.restoreFailed,
    });
  });

  it('marks a stale running task as stuck without stopping its live owner', async () => {
    const harness = await createHarness();
    await seedRun(harness, { teamRunId: RUN_ONE });
    const task = await seedTask(harness, RUN_ONE, {
      owner: 'alpha',
      key: 't1',
      status: 'in_progress',
      attempt: 1,
    });
    await rewriteTask(harness, RUN_ONE, task.id, (current) => ({ ...current, updatedAt: NOW - 120_000 }));

    const report = await harness.supervisor({ now: () => NOW, stuckAfterMs: 60_000 }).sweep();
    const run = runReport(report, RUN_ONE);
    const record = JSON.parse(await readFile(supervisionFile(harness.root, RUN_ONE), 'utf8'));
    const state = await loadRuntimeState(RUN_ONE, harness.config);

    expect(run.stuckTaskIds).toContain(task.id);
    expect(record.lastSweep.stuckTaskIds).toContain(task.id);
    expect(state.members.find((member) => member.name === 'alpha').status).toBe('running');
    expect((await readTask(harness, RUN_ONE, task.id)).status).toBe('in_progress');
    const stuckEvent = harness.events.find((event) => event.payload.type === 'alcode:workspace.watcher.updated'
      && event.payload.properties.stuckTaskIds.includes(task.id));
    expect(stuckEvent).toBeDefined();
  });
});
