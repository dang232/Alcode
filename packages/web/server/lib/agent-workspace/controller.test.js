import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { RUNTIME_STATUSES } from '../../../../omo-engine/team-core/src/types.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { listTeamTasks, reassignTeamTask, updateTeamTaskStatus } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import {
  WORKSPACE_ACTOR_STATUS_BY_MEMBER_STATUS,
  WORKSPACE_CONTROLLER_ERROR_CODES,
  WORKSPACE_STATUS_BY_RUNTIME_STATUS,
  WorkspaceControllerError,
  createWorkspaceController,
  deriveWorkspaceRunId,
  deriveWorkspaceRunKey,
  mapTeamMemberStatusToWorkspaceActorStatus,
  mapTeamRuntimeStatusToWorkspaceStatus,
} from './controller.js';
import { WorkspaceActorSchema } from './contracts.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const NOW = 1_800_000_000_000;

const LEAD = {
  agentName: 'team-lead',
  model: { providerID: 'test', modelID: 'lead-model' },
  definition: { snapshotId: 'snap_lead', contentHash: HASH_A },
};

function fakeOpenCode(options = {}) {
  const sessions = new Map();
  const calls = [];
  const mcpByDirectory = new Map();
  const mcpAdds = [];
  let counter = 0;
  let createCount = 0;

  const seed = (record) => {
    sessions.set(record.id, {
      id: record.id,
      agent: record.agent,
      model: record.model,
      metadata: record.metadata ?? {},
      history: [],
    });
  };

  const openCodeSessionClient = async ({ directory }) => {
    calls.push({ op: 'client', directory });
    const names = mcpByDirectory.get(directory) ?? [];
    if (!mcpByDirectory.has(directory)) mcpByDirectory.set(directory, names);

    return {
      session: {
        get: async ({ sessionID }) => {
          calls.push({ op: 'get', sessionID, directory });
          const record = sessions.get(sessionID);
          if (record === undefined) throw new Error(`session ${sessionID} not found`);
          return record;
        },
        create: async (input) => {
          calls.push({ op: 'create', input, directory });
          createCount += 1;
          if (options.failCreateAt === createCount) throw new Error('engine refused the child');
          counter += 1;
          const id = `ses_child_${counter}`;
          sessions.set(id, {
            id,
            parentID: input.parentID,
            agent: input.agent,
            model: input.model,
            directory,
            metadata: {},
            history: [],
          });
          return { id };
        },
        prompt: async ({ sessionID, text }) => {
          calls.push({ op: 'prompt', sessionID, text, directory });
          const record = sessions.get(sessionID);
          record.history.push(
            { id: `msg_user_${sessionID}`, type: 'user', text },
            {
              id: `msg_assistant_${sessionID}`,
              type: 'assistant',
              agent: record.agent,
              model: record.model,
              text: `answer:${text}`,
              finish: 'stop',
              time: { created: 1 },
            },
          );
          return { data: {} };
        },
        update: async ({ sessionID, metadata }) => {
          calls.push({ op: 'update', sessionID, metadata, directory });
          const record = sessions.get(sessionID);
          record.metadata = metadata;
          return record;
        },
        synthetic: async (args) => {
          calls.push({ op: 'synthetic', args });
          return {};
        },
        interrupt: async (args) => {
          calls.push({ op: 'interrupt', args });
          return { interrupted: true };
        },
      },
      message: {
        list: async ({ sessionID }) => {
          calls.push({ op: 'messages', sessionID, directory });
          return { data: sessions.get(sessionID)?.history ?? [] };
        },
      },
      mcp: {
        list: async () => {
          calls.push({ op: 'mcp-list', directory });
          return { data: names.map((name) => ({ name })) };
        },
        add: async ({ server }) => {
          calls.push({ op: 'mcp-add', directory, server });
          names.push(server);
          mcpAdds.push({ directory, server });
        },
      },
    };
  };

  const hostClient = {
    session: {
      synthetic: async (args) => {
        calls.push({ op: 'host-synthetic', args });
        return {};
      },
      interrupt: async (args) => {
        calls.push({ op: 'host-interrupt', args });
        return { interrupted: true };
      },
    },
  };

  return {
    openCodeSessionClient,
    hostClient,
    seed,
    calls,
    mcpAdds,
    sessions,
    creates: () => calls.filter((call) => call.op === 'create'),
    histories: () => new Map([...sessions].map(([id, record]) => [id, record.history])),
  };
}

function plan(overrides = {}) {
  return {
    classification: { strategy: 'workspace', summary: 'one coder and one reviewer' },
    team: {
      name: 'goal-team',
      members: [
        {
          name: 'coder',
          agentName: 'coder',
          model: { providerID: 'test', modelID: 'coder-model' },
          definition: { snapshotId: 'snap_coder', contentHash: HASH_B },
          prompt: 'implement the task',
          role: 'specialist',
        },
        {
          name: 'reviewer',
          agentName: 'reviewer',
          model: { providerID: 'test', modelID: 'reviewer-model' },
          definition: { snapshotId: 'snap_reviewer', contentHash: HASH_C },
          prompt: 'review the task',
          role: 'qa-review',
        },
      ],
    },
    tasks: [
      {
        key: 'implement',
        subject: 'Implement the goal',
        description: 'Write the code.',
        owner: 'coder',
        acceptanceCriteria: ['tests pass'],
        writeScope: ['src/feature'],
        artifactNamespace: 'artifacts/implement',
        baselineId: 'baseline_1',
        integrationCandidateId: 'candidate_1',
        blocks: ['review'],
        blockedBy: [],
      },
      {
        key: 'review',
        subject: 'Review the result',
        description: 'Review the change.',
        owner: 'reviewer',
        blockedBy: ['implement'],
      },
    ],
    ...overrides,
  };
}

function request(overrides = {}) {
  return {
    anchorSessionId: 'ses_anchor',
    key: 'goal-1',
    goal: { id: 'goal-1', objective: 'Ship the feature' },
    lead: LEAD,
    caps: { maxTasks: 10 },
    ...overrides,
  };
}

let root;
let workspace;
let fake;
let events;
let controller;

const knownAgents = new Set(['team-lead', 'coder', 'reviewer']);

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-controller-'));
  workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  fake = fakeOpenCode();
  fake.seed({ id: 'ses_anchor', agent: 'anchor', model: { providerID: 'test', id: 'anchor-model' } });
  events = [];
  controller = createWorkspaceController({
    stateDir: root,
    workspaceDirectory: workspace,
    openCodeSessionClient: fake.openCodeSessionClient,
    teamHostClient: fake.hostClient,
    planner: async () => plan(),
    ports: {
      isKnownAgent: (agent) => knownAgents.has(agent),
      isCategoryResolvable: () => false,
    },
    emitEvent: (payload, options) => events.push({ payload, options }),
    now: () => NOW,
    readWorkspaceMcpConfigs: () => [
      { name: 'docs', type: 'remote', url: 'https://docs.example.com/mcp' },
    ],
    bounds: { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 },
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspace controller', () => {
  it('turns one goal into one team run, one sidecar and a real Lead session', async () => {
    const result = await controller.start(request());

    expect(result.existing).toBe(false);
    expect(result.status).toBe('running');
    expect(result.runtimeStatus).toBe('active');
    expect(result.teamRunId).toBe(deriveWorkspaceRunId(deriveWorkspaceRunKey(request())));

    const creates = fake.creates();
    expect(creates).toHaveLength(3);
    const [leadCreate, coderCreate, reviewerCreate] = creates;
    expect(leadCreate.input.agent).toBe('team-lead');
    expect(leadCreate.input.parentID).toBe('ses_anchor');
    expect(leadCreate.input.location.directory).toBe(workspace);

    const leadSessionId = result.leadSessionId;
    expect(coderCreate.input.parentID).toBe(leadSessionId);
    expect(reviewerCreate.input.parentID).toBe(leadSessionId);
    expect(coderCreate.input.agent).toBe('coder');
    expect(coderCreate.input.model).toEqual({ providerID: 'test', id: 'coder-model' });
    expect(reviewerCreate.input.agent).toBe('reviewer');
    expect(reviewerCreate.input.model).toEqual({ providerID: 'test', id: 'reviewer-model' });

    // The Lead and every specialist own a native history.
    for (const agentName of ['team-lead', 'coder', 'reviewer']) {
      const record = [...fake.sessions.values()].find((candidate) => candidate.agent === agentName);
      expect(record).toBeDefined();
      expect(record.history).toHaveLength(2);
    }
    expect(fake.sessions.get(leadSessionId).history).toHaveLength(2);
    expect(result.members.every((member) => member.sessionId !== undefined)).toBe(true);

    const config = resolveTeamRuntimeConfig(root, { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 }).config;
    const state = await loadRuntimeState(result.teamRunId, config);
    expect(state.status).toBe('active');
    expect(state.leadSessionId).toBe(leadSessionId);
    expect(state.members.map((member) => member.sessionId).sort()).toEqual(
      result.members.map((member) => member.sessionId).sort(),
    );

    const sidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(sidecar.revision).toBe(1);
    expect(sidecar.goal).toEqual({ objective: 'Ship the feature', strategy: 'workspace' });
    expect(result.sidecar).toEqual({ revision: 1, createdAt: sidecar.createdAt });

    const tasks = await listTeamTasks({ teamRunId: result.teamRunId, config });
    expect(tasks).toHaveLength(2);
    expect(tasks[0].owner).toBe('coder');
    expect(tasks[1].owner).toBe('reviewer');
    expect(tasks[1].blockedBy).toEqual([tasks[0].id]);
    expect(tasks[0].blocks).toEqual([tasks[1].id]);
    expect(tasks[0].id).toMatch(/^\d+$/);
    expect(tasks[0].status).toBe('claimed');
    expect(tasks[1].status).toBe('pending');
    expect(tasks[0].metadata).toMatchObject({
      taskKey: 'implement',
      instanceKey: 'coder',
      definitionId: 'coder',
      definitionSnapshotId: 'snap_coder',
      definitionSnapshotHash: HASH_B,
      acceptanceCriteria: ['tests pass'],
      artifactNamespace: 'artifacts/implement',
      writeScope: ['src/feature'],
      baselineId: 'baseline_1',
      integrationCandidateId: 'candidate_1',
      attempt: 1,
    });
    const coderSessionId = result.members.find((member) => member.name === 'coder').sessionId;
    expect(tasks[0].metadata.childSessionId).toBe(coderSessionId);

    const anchor = fake.sessions.get('ses_anchor');
    expect(anchor.metadata.alcode.workspaceRun).toMatchObject({
      teamRunId: result.teamRunId,
      status: 'active',
    });

    const runEvents = events.filter((event) => event.payload.type === 'alcode:workspace.run.updated');
    expect(runEvents.map((event) => event.payload.properties.status)).toEqual(['planning', 'running']);
    expect(runEvents.every((event) => event.options.directory === workspace)).toBe(true);

    const actorEvents = events.filter((event) => event.payload.type === 'alcode:workspace.actor.updated');
    const actorKinds = new Set(actorEvents.map((event) => event.payload.properties.actor.kind));
    expect(actorKinds).toEqual(new Set(['team-lead', 'ai-hr', 'specialist', 'qa-review', 'watcher']));
    for (const event of actorEvents) {
      expect(WorkspaceActorSchema.safeParse(event.payload.properties.actor).success).toBe(true);
    }
    const coderActor = actorEvents
      .map((event) => event.payload.properties.actor)
      .filter((entry) => entry.name === 'coder')
      .at(-1);
    const coderMember = result.members.find((member) => member.name === 'coder');
    expect(coderActor).toMatchObject({ kind: 'specialist', status: 'running' });
    expect(coderActor.sessionId).toBe(coderMember.sessionId);

    const agentEvents = events.filter((event) => event.payload.type === 'alcode:workspace.agent.updated');
    expect([...new Set(agentEvents.map((event) => event.payload.properties.agent.instanceKey))].sort()).toEqual(['coder', 'lead', 'reviewer']);
    expect(agentEvents.every((event) => event.options.directory === workspace)).toBe(true);
    const leadAgent = agentEvents.find((event) => event.payload.properties.agent.instanceKey === 'lead');
    expect(leadAgent.payload.properties.agent).toMatchObject({
      kind: 'team-lead',
      sessionId: result.leadSessionId,
      model: { providerID: 'test', modelID: 'lead-model' },
    });

    const taskEvents = events.filter((event) => event.payload.type === 'alcode:workspace.task.updated');
    expect(taskEvents.length).toBeGreaterThan(0);
    expect(taskEvents.at(-1).payload.properties.taskStates.running).toHaveLength(1);
    expect(taskEvents.at(-1).payload.properties.taskStates.queued).toEqual([]);
    expect(result.warnings).toEqual([]);
    // Native sessions share one process env, so the member extension is named
    // rather than silently assumed; delivery falls back to SDK prompt injection.
    expect(result.messagingGaps.map((gap) => gap.memberName).sort()).toEqual(['coder', 'reviewer']);
    expect(result.messagingGaps.every((gap) => gap.code === 'member_extension_not_applied')).toBe(true);
  });

  it('returns the existing run for a duplicate start instead of creating a second run or sidecar', async () => {
    const first = await controller.start(request());
    const createsAfterFirst = fake.creates().length;

    const second = await controller.start(request());

    expect(second.existing).toBe(true);
    expect(second.teamRunId).toBe(first.teamRunId);
    expect(second.leadSessionId).toBe(first.leadSessionId);
    expect(fake.creates()).toHaveLength(createsAfterFirst);

    const runtimeRoot = path.join(root, 'teams', 'runtime');
    const runDirectories = (await readdir(runtimeRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(runDirectories).toEqual([first.teamRunId]);
    const sidecars = (await readdir(path.join(runtimeRoot, first.teamRunId)))
      .filter((name) => name === 'workspace.json');
    expect(sidecars).toHaveLength(1);
    expect(second.taskIds).toEqual(first.taskIds);
  });

  it('admits a dependent task only after its blocker completes and claims it once under concurrency', async () => {
    const result = await controller.start(request());
    const config = resolveTeamRuntimeConfig(root, { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 }).config;
    const context = { teamRunId: result.teamRunId, config };
    const initialTasks = await listTeamTasks(context);
    const implement = initialTasks.find((task) => task.metadata.taskKey === 'implement');
    const review = initialTasks.find((task) => task.metadata.taskKey === 'review');
    expect(implement.status).toBe('claimed');
    expect(review.status).toBe('pending');

    await updateTeamTaskStatus(context, implement.id, 'in_progress', 'coder');
    await updateTeamTaskStatus(context, implement.id, 'completed', 'coder');

    const admissions = await Promise.all([
      controller.admit(result.teamRunId),
      controller.admit(result.teamRunId),
    ]);
    const claimedIds = admissions.flatMap((admission) => admission.claimed.map((task) => task.id));
    expect(claimedIds).toEqual([review.id]);

    const tasks = await listTeamTasks(context);
    const claimedReview = tasks.find((task) => task.id === review.id);
    const reviewerSessionId = result.members.find((member) => member.name === 'reviewer').sessionId;
    expect(claimedReview.status).toBe('claimed');
    expect(claimedReview.owner).toBe('reviewer');
    expect(claimedReview.metadata.attempt).toBe(1);
    expect(claimedReview.metadata.childSessionId).toBe(reviewerSessionId);
  });

  it('reassigns a task after an error with an audit trail and admits the new owner', async () => {
    const result = await controller.start(request());
    const config = resolveTeamRuntimeConfig(root, { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 }).config;
    const context = { teamRunId: result.teamRunId, config };
    const initialTasks = await listTeamTasks(context);
    const implement = initialTasks.find((task) => task.metadata.taskKey === 'implement');

    const reassigned = await reassignTeamTask(context, implement.id, {
      toOwner: 'reviewer',
      reason: 'coder child crashed',
    });
    expect(reassigned.status).toBe('pending');
    expect(reassigned.owner).toBe('reviewer');
    expect(reassigned.metadata.attempt).toBe(2);
    expect(reassigned.metadata.assignmentHistory).toHaveLength(2);
    expect(reassigned.metadata.assignmentHistory[1]).toMatchObject({
      event: 'reassigned',
      owner: 'coder',
      childSessionId: implement.metadata.childSessionId,
      reason: 'coder child crashed',
    });

    const admitted = await controller.admit(result.teamRunId);
    expect(admitted.claimed.map((task) => task.id)).toEqual([implement.id]);
    const claimed = admitted.claimed[0];
    expect(claimed.owner).toBe('reviewer');
    expect(claimed.metadata.attempt).toBe(3);
    expect(claimed.metadata.childSessionId).toBe(
      result.members.find((member) => member.name === 'reviewer').sessionId,
    );
    expect(claimed.metadata.assignmentHistory).toHaveLength(3);
  });

  it('rejects an invalid plan before creating a run, a sidecar or any specialist', async () => {
    const cyc = plan();
    cyc.tasks[0].blockedBy = ['review'];
    controller = createWorkspaceController({
      stateDir: root,
      workspaceDirectory: workspace,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner: async () => cyc,
      ports: {
        isKnownAgent: (agent) => knownAgents.has(agent),
        isCategoryResolvable: () => false,
      },
      emitEvent: (payload) => events.push({ payload }),
      now: () => NOW,
      bounds: { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 },
    });

    const attempt = controller.start(request());
    await expect(attempt).rejects.toMatchObject({ code: WORKSPACE_CONTROLLER_ERROR_CODES.invalidPlan });

    // The Lead is the planner and necessarily exists; no specialist was spawned.
    expect(fake.creates()).toHaveLength(1);
    expect(fake.creates()[0].input.agent).toBe('team-lead');

    const teamRunId = deriveWorkspaceRunId(deriveWorkspaceRunKey(request()));
    expect(existsSync(path.join(root, 'teams', 'runtime', teamRunId, 'state.json'))).toBe(false);
    expect(existsSync(path.join(root, 'teams', 'runtime', teamRunId, 'workspace.json'))).toBe(false);
    expect(events.filter((event) => event.payload.type === 'alcode:workspace.run.updated')).toHaveLength(0);
  });

  it('maps every team-core runtime and member status without inventing one', () => {
    const mappedRunStatuses = RUNTIME_STATUSES.map((status) => mapTeamRuntimeStatusToWorkspaceStatus(status));
    expect(Object.keys(WORKSPACE_STATUS_BY_RUNTIME_STATUS).sort()).toEqual([...RUNTIME_STATUSES].sort());
    expect(new Set(mappedRunStatuses)).toEqual(new Set(['planning', 'running', 'paused', 'cancelled', 'failed', 'blocked']));
    expect(() => mapTeamRuntimeStatusToWorkspaceStatus('invented')).toThrow(WorkspaceControllerError);
    expect(() => mapTeamRuntimeStatusToWorkspaceStatus('invented')).toThrow(/does not know/);

    const memberStatuses = ['pending', 'running', 'idle', 'errored', 'completed', 'shutdown_approved'];
    expect(Object.keys(WORKSPACE_ACTOR_STATUS_BY_MEMBER_STATUS).sort()).toEqual([...memberStatuses].sort());
    expect(memberStatuses.map((status) => mapTeamMemberStatusToWorkspaceActorStatus(status)))
      .toEqual(['waiting', 'running', 'idle', 'failed', 'completed', 'cancelled']);
    expect(() => mapTeamMemberStatusToWorkspaceActorStatus('invented')).toThrow(WorkspaceControllerError);
  });

  it('gives a worktree specialist the shared Workspace MCP set before creation', async () => {
    const worktree = path.join(root, 'worktrees', 'coder');
    await mkdir(worktree, { recursive: true });
    const worktreePlan = plan();
    worktreePlan.team.members = [{
      name: 'coder',
      agentName: 'coder',
      model: { providerID: 'test', modelID: 'coder-model' },
      definition: { snapshotId: 'snap_coder', contentHash: HASH_B },
      worktreePath: worktree,
      prompt: 'implement in the worktree',
      role: 'specialist',
    }];
    worktreePlan.tasks = [{
      key: 'implement',
      subject: 'Implement the goal',
      description: 'Write the code in the worktree.',
      owner: 'coder',
      acceptanceCriteria: ['tests pass'],
      writeScope: ['src/feature'],
      blockedBy: [],
    }];
    controller = createWorkspaceController({
      stateDir: root,
      workspaceDirectory: workspace,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner: async () => worktreePlan,
      ports: {
        isKnownAgent: (agent) => knownAgents.has(agent),
        isCategoryResolvable: () => false,
      },
      emitEvent: (payload) => events.push({ payload }),
      now: () => NOW,
      readWorkspaceMcpConfigs: () => [
        { name: 'docs', type: 'remote', url: 'https://docs.example.com/mcp' },
      ],
      bounds: { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 },
    });

    const result = await controller.start(request());

    expect(fake.mcpAdds).toContainEqual({ directory: worktree, server: 'docs' });
    expect(fake.mcpAdds.some((entry) => entry.directory === workspace)).toBe(false);
    const coderCreate = fake.creates().find((call) => call.input.agent === 'coder');
    expect(coderCreate.input.location.directory).toBe(worktree);
    expect(coderCreate.input.parentID).toBe(result.leadSessionId);
    const addIndex = fake.calls.findIndex((call) => call.op === 'mcp-add' && call.directory === worktree);
    const createIndex = fake.calls.findIndex((call) => call.op === 'create' && call.input.agent === 'coder');
    expect(addIndex).toBeGreaterThanOrEqual(0);
    expect(addIndex).toBeLessThan(createIndex);
  });

  it('marks a run failed through transitionRuntimeState when task materialization fails, then returns it', async () => {
    const teamRunId = deriveWorkspaceRunId(deriveWorkspaceRunKey(request()));
    const runtimeDir = path.join(root, 'teams', 'runtime', teamRunId);
    await mkdir(runtimeDir, { recursive: true });
    // A file where the tasklist directory belongs makes materialization fail.
    await writeFile(path.join(runtimeDir, 'tasks'), 'not a directory');

    const attempt = controller.start(request());
    await expect(attempt).rejects.toMatchObject({
      code: WORKSPACE_CONTROLLER_ERROR_CODES.startFailed,
      details: { phase: 'tasks' },
    });

    expect(fake.creates()).toHaveLength(1);
    const config = resolveTeamRuntimeConfig(root, { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 }).config;
    const state = await loadRuntimeState(teamRunId, config);
    expect(state.status).toBe('failed');
    const anchor = fake.sessions.get('ses_anchor');
    expect(anchor.metadata.alcode.workspaceRun).toMatchObject({ teamRunId, status: 'failed' });

    const duplicate = await controller.start(request());
    expect(duplicate.existing).toBe(true);
    expect(duplicate.teamRunId).toBe(teamRunId);
    expect(duplicate.status).toBe('failed');
    expect(fake.creates()).toHaveLength(1);
  });

  it('keeps the only direct create in sessions.js', async () => {
    const source = await readFile(new URL('./controller.js', import.meta.url), 'utf8');
    expect(source.match(/\.session\s*\.\s*create\s*\(/g) ?? []).toHaveLength(0);
  });
});
