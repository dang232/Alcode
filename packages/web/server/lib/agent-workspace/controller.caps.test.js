import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { listTeamTasks, updateTeamTaskStatus } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { createWorkspaceController } from './controller.js';

const HASH = 'd'.repeat(64);
const NOW = 1_800_000_000_000;

const LEAD = {
  agentName: 'team-lead',
  model: { providerID: 'test', modelID: 'lead-model' },
  definition: { snapshotId: 'snap_lead', contentHash: HASH },
};

function fakeOpenCode() {
  const sessions = new Map();
  const calls = [];
  const mcpByDirectory = new Map();
  let counter = 0;

  const openCodeSessionClient = async ({ directory }) => {
    calls.push({ op: 'client', directory });
    const names = mcpByDirectory.get(directory) ?? [];
    if (!mcpByDirectory.has(directory)) mcpByDirectory.set(directory, names);

    return {
      session: {
        get: async ({ sessionID }) => {
          const record = sessions.get(sessionID);
          if (record === undefined) throw new Error(`session ${sessionID} not found`);
          return record;
        },
        create: async (input) => {
          calls.push({ op: 'create', input, directory });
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
          const record = sessions.get(sessionID);
          record.metadata = metadata;
          return record;
        },
        synthetic: async () => ({}),
        interrupt: async () => ({ interrupted: true }),
      },
      message: {
        list: async ({ sessionID }) => ({ data: sessions.get(sessionID)?.history ?? [] }),
      },
      mcp: {
        list: async () => ({ data: names.map((name) => ({ name })) }),
        add: async ({ server }) => {
          names.push(server);
        },
      },
    };
  };

  const hostClient = {
    session: {
      synthetic: async () => ({}),
      interrupt: async () => ({ interrupted: true }),
    },
  };

  return { openCodeSessionClient, hostClient, calls, sessions };
}

function member(name) {
  return {
    name,
    agentName: 'coder',
    model: { providerID: 'test', modelID: `${name}-model` },
    definition: { snapshotId: `snap_${name}`, contentHash: HASH },
    prompt: `work on ${name}`,
    role: 'specialist',
  };
}

function independentPlan(names) {
  return {
    team: {
      name: 'parallel-team',
      members: names.map(member),
    },
    tasks: names.map((name) => ({
      key: `task-${name}`,
      subject: `Task ${name}`,
      description: `Do ${name} work.`,
      owner: name,
      acceptanceCriteria: [`${name} done`],
      writeScope: [`src/${name}`],
      blockedBy: [],
      blocks: [],
    })),
  };
}

function dependentPlan() {
  return {
    team: {
      name: 'dependent-team',
      members: [
        { ...member('coder'), prompt: 'implement the task' },
        {
          name: 'reviewer',
          agentName: 'coder',
          model: { providerID: 'test', modelID: 'reviewer-model' },
          definition: { snapshotId: 'snap_reviewer', contentHash: HASH },
          prompt: 'review the task',
          role: 'qa-review',
        },
      ],
    },
    tasks: [
      {
        key: 'implement',
        subject: 'Implement',
        description: 'Write the feature.',
        owner: 'coder',
        writeScope: ['src/feature'],
        blockedBy: [],
        blocks: ['review'],
      },
      {
        key: 'review',
        subject: 'Review',
        description: 'Review the feature.',
        owner: 'reviewer',
        writeScope: ['docs/review'],
        blockedBy: ['implement'],
        blocks: [],
      },
    ],
  };
}

function request() {
  return {
    anchorSessionId: 'ses_anchor',
    key: 'task-14-goal',
    goal: { id: 'task-14-goal', objective: 'Run independent tasks safely' },
    lead: LEAD,
    caps: { maxTasks: 20 },
  };
}

const knownAgents = new Set(['team-lead', 'coder', 'reviewer']);

let root;
let workspace;
let fake;
let events;

function createController({ planner, bounds }) {
  return createWorkspaceController({
    stateDir: root,
    workspaceDirectory: workspace,
    openCodeSessionClient: fake.openCodeSessionClient,
    teamHostClient: fake.hostClient,
    planner,
    ports: {
      isKnownAgent: (agent) => knownAgents.has(agent),
      isCategoryResolvable: () => false,
    },
    emitEvent: (payload, options) => events.push({ payload, options }),
    now: () => NOW,
    readWorkspaceMcpConfigs: () => [],
    bounds,
  });
}

function keys(entries) {
  return entries.map((entry) => entry.taskKey).sort();
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-caps-'));
  workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  fake = fakeOpenCode();
  fake.sessions.set('ses_anchor', {
    id: 'ses_anchor',
    agent: 'anchor',
    model: { providerID: 'test', id: 'anchor-model' },
    metadata: {},
    history: [],
  });
  events = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspace task caps', () => {
  it('runs two independent tasks at once inside the cap and queues the rest', async () => {
    const controller = createController({
      planner: async () => independentPlan(['alpha', 'beta', 'gamma', 'delta']),
      bounds: { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 },
    });

    const result = await controller.start(request());
    const config = resolveTeamRuntimeConfig(root, {
      maxMembers: 4,
      maxParallelMembers: 2,
      maxWallClockMinutes: 10,
    }).config;
    const context = { teamRunId: result.teamRunId, config };
    const tasks = await listTeamTasks(context);
    const byKey = new Map(tasks.map((task) => [task.metadata.taskKey, task]));

    expect(result.cap).toMatchObject({
      maxMembers: 4,
      maxParallelMembers: 2,
      active: 2,
      availableSlots: 0,
      capReached: true,
    });
    expect(result.taskStates.running).toHaveLength(2);
    expect(result.taskStates.queued).toHaveLength(2);
    expect(result.taskStates.blocked).toEqual([]);
    expect(keys(result.taskStates.running)).toEqual(['task-alpha', 'task-beta']);
    expect(keys(result.taskStates.queued)).toEqual(['task-delta', 'task-gamma']);

    // Both tasks are in flight before either completes: real overlap, not a
    // sequential claim that finished one first.
    for (const key of ['task-alpha', 'task-beta']) {
      expect(byKey.get(key).status).toBe('claimed');
      expect(byKey.get(key).claimedAt).toBeGreaterThan(0);
    }
    for (const key of ['task-gamma', 'task-delta']) {
      expect(byKey.get(key).status).toBe('pending');
    }
    expect(tasks.some((task) => task.status === 'deleted')).toBe(false);
    expect(result.warnings).toEqual([]);

    // A second admission at the cap leaves the rest queued and claims nothing.
    const blockedByCap = await controller.admit(result.teamRunId);
    expect(blockedByCap.claimed).toEqual([]);
    expect(blockedByCap.taskStates.running).toHaveLength(2);
    expect(keys(blockedByCap.taskStates.queued)).toEqual(['task-delta', 'task-gamma']);
    expect(blockedByCap.warnings).toEqual([]);

    const taskEvents = events.filter((event) => event.payload.type === 'alcode:workspace.task.updated');
    expect(taskEvents).not.toHaveLength(0);
    expect(taskEvents.at(-1).payload.properties.cap).toMatchObject({ maxParallelMembers: 2, active: 2 });
    expect(keys(taskEvents.at(-1).payload.properties.taskStates.running)).toEqual(['task-alpha', 'task-beta']);

    const sidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(sidecar.caps).toMatchObject({ maxMembers: 4, maxParallelMembers: 2 });
    expect(result.caps).toMatchObject({ maxMembers: 4, maxParallelMembers: 2 });
  });

  it('applies request caps.maxParallelMembers as a start-time admission cap', async () => {
    const controller = createController({
      planner: async () => independentPlan(['alpha', 'beta', 'gamma']),
      bounds: { maxMembers: 4, maxParallelMembers: 4, maxWallClockMinutes: 10 },
    });

    const result = await controller.start({
      ...request(),
      caps: { maxTasks: 20, maxParallelMembers: 1 },
    });
    const config = resolveTeamRuntimeConfig(root, {
      maxMembers: 4,
      maxParallelMembers: 1,
      maxWallClockMinutes: 10,
    }).config;

    expect(result.cap).toMatchObject({ maxParallelMembers: 1, active: 1, availableSlots: 0 });
    expect(result.taskStates.running).toHaveLength(1);
    expect(result.taskStates.queued).toHaveLength(2);

    const sidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(sidecar.caps).toMatchObject({ maxMembers: 4, maxParallelMembers: 1 });
    expect(result.caps).toMatchObject({ maxMembers: 4, maxParallelMembers: 1 });

    // A duplicate start with different request caps returns the persisted
    // start-time caps, not the new request.
    const duplicate = await controller.start({
      ...request(),
      caps: { maxTasks: 20, maxParallelMembers: 3 },
    });
    expect(duplicate.existing).toBe(true);
    expect(duplicate.caps).toMatchObject({ maxParallelMembers: 1 });
  });

  it('starts a dependent task only after its blocker completes', async () => {
    const controller = createController({
      planner: async () => dependentPlan(),
      bounds: { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 },
    });

    const result = await controller.start(request());
    const config = resolveTeamRuntimeConfig(root, {
      maxMembers: 4,
      maxParallelMembers: 2,
      maxWallClockMinutes: 10,
    }).config;
    const context = { teamRunId: result.teamRunId, config };
    const initialTasks = await listTeamTasks(context);
    const implement = initialTasks.find((task) => task.metadata.taskKey === 'implement');
    const review = initialTasks.find((task) => task.metadata.taskKey === 'review');

    expect(keys(result.taskStates.running)).toEqual(['implement']);
    expect(keys(result.taskStates.blocked)).toEqual(['review']);
    expect(review.status).toBe('pending');

    const early = await controller.admit(result.teamRunId);
    expect(early.claimed).toEqual([]);
    expect(keys(early.taskStates.blocked)).toEqual(['review']);

    await updateTeamTaskStatus(context, implement.id, 'in_progress', 'coder');
    await updateTeamTaskStatus(context, implement.id, 'completed', 'coder');

    const afterBlocker = await controller.admit(result.teamRunId);
    expect(afterBlocker.claimed.map((task) => task.metadata.taskKey)).toEqual(['review']);
    expect(keys(afterBlocker.taskStates.running)).toEqual(['review']);
    expect(afterBlocker.taskStates.blocked).toEqual([]);
  });

  it('cap 1 runs strictly one task at a time', async () => {
    const controller = createController({
      planner: async () => independentPlan(['alpha', 'beta', 'gamma']),
      bounds: { maxMembers: 3, maxParallelMembers: 1, maxWallClockMinutes: 10 },
    });

    const started = await controller.start(request());
    const config = resolveTeamRuntimeConfig(root, {
      maxMembers: 3,
      maxParallelMembers: 1,
      maxWallClockMinutes: 10,
    }).config;
    const context = { teamRunId: started.teamRunId, config };

    expect(started.cap).toMatchObject({ maxParallelMembers: 1, active: 1, availableSlots: 0 });
    expect(started.taskStates.running).toHaveLength(1);
    expect(started.taskStates.queued).toHaveLength(2);

    const first = started.taskStates.running[0];
    const firstTask = (await listTeamTasks(context)).find((task) => task.id === first.taskId);
    expect(firstTask).toBeDefined();
    await updateTeamTaskStatus(context, firstTask.id, 'in_progress', firstTask.owner);
    await updateTeamTaskStatus(context, firstTask.id, 'completed', firstTask.owner);

    const secondAdmission = await controller.admit(started.teamRunId);
    expect(secondAdmission.claimed).toHaveLength(1);
    expect(secondAdmission.cap.active).toBe(1);
    expect(secondAdmission.taskStates.running).toHaveLength(1);
    expect(secondAdmission.taskStates.queued).toHaveLength(1);

    const second = secondAdmission.taskStates.running[0];
    const secondTask = (await listTeamTasks(context)).find((task) => task.id === second.taskId);
    await updateTeamTaskStatus(context, secondTask.id, 'in_progress', secondTask.owner);
    await updateTeamTaskStatus(context, secondTask.id, 'completed', secondTask.owner);

    const thirdAdmission = await controller.admit(started.teamRunId);
    expect(thirdAdmission.claimed).toHaveLength(1);
    expect(thirdAdmission.cap.active).toBe(1);
    expect(thirdAdmission.taskStates.queued).toEqual([]);
    expect(thirdAdmission.taskStates.completed).toHaveLength(2);
  });

  it('a burst of five tasks never exceeds cap 3', async () => {
    const controller = createController({
      planner: async () => independentPlan(['alpha', 'beta', 'gamma', 'delta', 'epsilon']),
      bounds: { maxMembers: 5, maxParallelMembers: 3, maxWallClockMinutes: 10 },
    });

    const started = await controller.start(request());
    const config = resolveTeamRuntimeConfig(root, {
      maxMembers: 5,
      maxParallelMembers: 3,
      maxWallClockMinutes: 10,
    }).config;
    const context = { teamRunId: started.teamRunId, config };

    expect(started.taskStates.running.length).toBeLessThanOrEqual(started.cap.maxParallelMembers);
    expect(started.taskStates.running).toHaveLength(3);
    expect(started.taskStates.queued).toHaveLength(2);

    let admission = started;
    for (let index = 0; index < 5; index += 1) {
      expect(admission.taskStates.running.length).toBeLessThanOrEqual(started.cap.maxParallelMembers);
      const running = admission.taskStates.running[0];
      const task = (await listTeamTasks(context)).find((candidate) => candidate.id === running.taskId);
      await updateTeamTaskStatus(context, task.id, 'in_progress', task.owner);
      await updateTeamTaskStatus(context, task.id, 'completed', task.owner);
      admission = await controller.admit(started.teamRunId);
    }

    expect(admission.taskStates.running).toEqual([]);
    expect(admission.taskStates.queued).toEqual([]);
    expect(admission.taskStates.completed).toHaveLength(5);
  });

  it('reloads the persisted cap decision and task frontier for a duplicate start', async () => {
    const planner = async () => independentPlan(['alpha', 'beta', 'gamma']);
    const bounds = { maxMembers: 3, maxParallelMembers: 2, maxWallClockMinutes: 10 };
    const firstController = createController({ planner, bounds });
    const first = await firstController.start(request());

    const reloadedController = createController({ planner, bounds });
    const second = await reloadedController.start(request());

    expect(second.existing).toBe(true);
    expect(second.teamRunId).toBe(first.teamRunId);
    expect(second.caps).toMatchObject({ maxMembers: 3, maxParallelMembers: 2 });
    expect(second.cap).toMatchObject({ maxParallelMembers: 2, active: 2, availableSlots: 0 });
    expect(keys(second.taskStates.running)).toEqual(keys(first.taskStates.running));
    expect(keys(second.taskStates.queued)).toEqual(keys(first.taskStates.queued));
  });
});
