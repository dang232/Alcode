import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import {
  WORKSPACE_CONTROLLER_ERROR_CODES,
  WorkspaceControllerError,
  createWorkspaceController,
} from './controller.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);

function fakeOpenCode() {
  const sessions = new Map();
  const calls = [];
  let counter = 0;

  const seed = (record) => {
    sessions.set(record.id, {
      id: record.id,
      agent: record.agent,
      model: record.model,
      metadata: record.metadata ?? {},
      history: [],
    });
  };

  const openCodeSessionClient = async ({ directory }) => ({
    session: {
      get: async ({ sessionID }) => {
        const record = sessions.get(sessionID);
        if (record === undefined) throw new Error(`session ${sessionID} not found`);
        return record;
      },
      create: async (input) => {
        counter += 1;
        const id = `ses_child_${counter}`;
        const record = {
          id,
          parentID: input.parentID,
          agent: input.agent,
          model: input.model,
          directory,
          metadata: {},
          history: [],
        };
        sessions.set(id, record);
        calls.push({ op: 'create', id, input, directory });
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
        calls.push({ op: 'prompt', sessionID, text, directory });
        return { data: {} };
      },
      update: async ({ sessionID, metadata }) => {
        const record = sessions.get(sessionID);
        record.metadata = metadata;
        return record;
      },
      interrupt: async () => ({ interrupted: true }),
    },
    message: {
      list: async ({ sessionID }) => ({ data: sessions.get(sessionID)?.history ?? [] }),
    },
  });

  return {
    openCodeSessionClient,
    hostClient: {},
    seed,
    sessions,
    creates: () => calls.filter((call) => call.op === 'create'),
  };
}

function teamRun(overrides = {}) {
  return {
    team: {
      id: 'team_delivery',
      name: 'delivery',
      displayName: 'Delivery',
      definitionVersion: 1,
      lifecycle: 'active',
    },
    spec: {},
    lead: {
      key: 'lead',
      agentName: 'director',
      model: { providerID: 'test', modelID: 'lead-model' },
      definition: { snapshotId: 'snap_lead', contentHash: HASH_A },
    },
    members: [
      {
        key: 'implementer',
        agentName: 'coder',
        model: { providerID: 'test', modelID: 'coder-model' },
        definition: { snapshotId: 'snap_coder', contentHash: HASH_B },
        parameters: { temperature: 0.2 },
        role: 'specialist',
      },
      {
        key: 'researcher',
        agentName: 'oracle',
        model: { providerID: 'test', modelID: 'oracle-model' },
        definition: { snapshotId: 'snap_oracle', contentHash: HASH_C },
        role: 'qa-review',
      },
    ],
    models: {
      implementer: { providerID: 'test', modelID: 'coder-model' },
      researcher: { providerID: 'test', modelID: 'oracle-model' },
    },
    bounds: { maxMembers: 2, maxParallelMembers: 2, maxWallClockMinutes: 10 },
    agentNames: ['director', 'coder', 'oracle'],
    sidecarDefinitions: {
      teamId: 'team_delivery',
      teamSnapshotId: 'snap_team_v1',
      workflowId: 'workflow-delivery',
      agentSnapshotIds: ['snap_lead', 'snap_coder', 'snap_oracle'],
    },
    ...overrides,
  };
}

let root;
let workspace;
let fake;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-team-run-'));
  workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  fake = fakeOpenCode();
  fake.seed({ id: 'ses_anchor', agent: 'anchor', model: { providerID: 'test', id: 'anchor-model' } });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const controllerFor = ({ materialization = teamRun(), bounds, planner = async () => { throw new Error('planner must not run'); }, workflowRegistry } = {}) => {
  const selections = [];
  const controller = createWorkspaceController({
    stateDir: root,
    workspaceDirectory: workspace,
    openCodeSessionClient: fake.openCodeSessionClient,
    teamHostClient: fake.hostClient,
    planner,
    ports: {
      // Deliberately reject every agent: a team run must use the workspace
      // registry policy, not the legacy harness vocabulary.
      isKnownAgent: () => false,
      isCategoryResolvable: () => false,
    },
    teamRegistry: {
      resolveRunTeam: async (selection) => {
        selections.push(selection);
        if (materialization instanceof Error) throw materialization;
        return materialization;
      },
    },
    workflowRegistry,
    isolation: false,
    now: () => 1_800_000_000_000,
    bounds: bounds ?? { maxMembers: 4, maxParallelMembers: 2, maxWallClockMinutes: 10 },
  });
  return { controller, selections };
};

const startRequest = (overrides = {}) => ({
  anchorSessionId: 'ses_anchor',
  key: 'goal-team',
  goal: { id: 'goal-team', objective: 'Ship the team feature' },
  team: { teamId: 'team_delivery' },
  ...overrides,
});

const workflowRun = (overrides = {}) => ({
  workflow: {
    id: 'workflow-delivery',
    name: 'delivery',
    displayName: 'Delivery',
    definitionVersion: 1,
    lifecycle: 'active',
    maxFanOut: 8,
  },
  snapshot: { snapshotId: 'snap_workflow_v1', snapshotHash: HASH_D },
  maxFanOut: 8,
  stages: [
    {
      id: 'implement',
      name: 'Implement',
      index: 0,
      dependsOn: [],
      blocks: ['review'],
      agentRole: 'implementer',
      approvalRequired: false,
      inputs: [],
      outputs: ['patch'],
      acceptance: ['patch is implemented'],
    },
    {
      id: 'review',
      name: 'Review',
      index: 1,
      dependsOn: ['implement'],
      blocks: [],
      agentRole: 'researcher',
      approvalRequired: true,
      qualityGate: { requiredEvidence: ['review'], requireIndependentReview: true },
      inputs: ['patch'],
      outputs: ['review'],
      acceptance: ['review is independent'],
    },
  ],
  tasks: [],
  order: ['implement', 'review'],
  ...overrides,
});

const teamRunWithWorkflow = () => teamRun({
  workflow: { definitionId: 'workflow-delivery', definitionVersion: 1 },
});

describe('workspace controller team runs', () => {
  it('creates the lead and every ordered member through the factory with requested agents and models', async () => {
    const { controller, selections } = controllerFor();
    const result = await controller.start(startRequest());

    expect(selections).toEqual([{ teamId: 'team_delivery' }]);
    expect(result.status).toBe('running');
    expect(result.existing).toBe(false);

    const creates = fake.creates();
    expect(creates).toHaveLength(3);
    const [leadCreate, implementerCreate, researcherCreate] = creates;
    expect(leadCreate.input).toMatchObject({
      agent: 'director',
      model: { providerID: 'test', id: 'lead-model' },
      parentID: 'ses_anchor',
    });
    expect(leadCreate.input.location.directory).toBe(workspace);

    const leadSessionId = result.leadSessionId;
    expect(implementerCreate.input).toMatchObject({
      agent: 'coder',
      model: { providerID: 'test', id: 'coder-model' },
      parentID: leadSessionId,
    });
    expect(researcherCreate.input).toMatchObject({
      agent: 'oracle',
      model: { providerID: 'test', id: 'oracle-model' },
      parentID: leadSessionId,
    });

    // The legacy ports reject every name; the factory still received and
    // applied the workspace definitions.
    expect(implementerCreate.input.agent).toBe('coder');
    expect(researcherCreate.input.agent).toBe('oracle');

    const config = resolveTeamRuntimeConfig(root, { maxMembers: 4, maxParallelMembers: 2 }).config;
    const state = await loadRuntimeState(result.teamRunId, config);
    expect(state.leadSessionId).toBe(leadSessionId);
    expect(state.members.map((member) => member.name)).toEqual(['implementer', 'researcher']);
    expect(state.members.map((member) => member.model)).toEqual([
      { providerID: 'test', modelID: 'coder-model' },
      { providerID: 'test', modelID: 'oracle-model' },
    ]);
  });

  it('snapshots the exact team version and its agent snapshots into the run', async () => {
    const { controller } = controllerFor();
    const result = await controller.start(startRequest());

    const config = resolveTeamRuntimeConfig(root, { maxMembers: 4, maxParallelMembers: 2 }).config;
    const sidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(sidecar.definitions).toEqual(teamRun().sidecarDefinitions);
    expect(sidecar.caps.maxMembers).toBe(2);
    expect(sidecar.caps.maxParallelMembers).toBe(2);
    expect(sidecar.caps.maxWallClockMinutes).toBe(10);
  });

  it('returns the existing run instead of creating another team', async () => {
    const { controller, selections } = controllerFor();
    const first = await controller.start(startRequest());
    const second = await controller.start(startRequest());

    expect(second.existing).toBe(true);
    expect(second.teamRunId).toBe(first.teamRunId);
    expect(selections).toHaveLength(1);
    expect(fake.creates()).toHaveLength(3);
  });

  it('refuses a team over the configured cap before creating any session', async () => {
    const { controller } = controllerFor({
      materialization: teamRun({ bounds: { maxMembers: 3, maxParallelMembers: 2, maxWallClockMinutes: 10 } }),
      bounds: { maxMembers: 1, maxParallelMembers: 2, maxWallClockMinutes: 10 },
    });

    await expect(controller.start(startRequest())).rejects.toMatchObject({
      code: WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest,
    });
    expect(fake.creates()).toHaveLength(0);
  });

  it('surfaces a team-registry refusal before creating the lead', async () => {
    const { controller } = controllerFor({
      materialization: new WorkspaceControllerError(
        WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest,
        'team is archived',
      ),
    });

    await expect(controller.start(startRequest())).rejects.toBeInstanceOf(WorkspaceControllerError);
    expect(fake.creates()).toHaveLength(0);
  });

  it('materializes the selected workflow snapshot before spawn and records its exact version', async () => {
    const selections = [];
    const { controller } = controllerFor({
      materialization: teamRunWithWorkflow(),
      workflowRegistry: {
        resolveRunWorkflow: async (selection) => {
          selections.push(selection);
          return workflowRun();
        },
      },
    });

    const result = await controller.start(startRequest());
    expect(selections).toEqual([{ workflowId: 'workflow-delivery', definitionVersion: 1 }]);

    const config = resolveTeamRuntimeConfig(root, { maxMembers: 4, maxParallelMembers: 2 }).config;
    const tasks = await listTeamTasks({ teamRunId: result.teamRunId, config });
    expect(tasks.map((task) => task.metadata.taskKey)).toEqual(['implement', 'review']);
    expect(tasks[1].blockedBy).toEqual([tasks[0].id]);
    expect(tasks[0].blocks).toEqual([tasks[1].id]);
    expect(tasks[0].status).toBe('claimed');
    expect(tasks[1].status).toBe('pending');
    expect(tasks[0].metadata.workflow).toMatchObject({
      definitionId: 'workflow-delivery',
      definitionVersion: 1,
      snapshotId: 'snap_workflow_v1',
      snapshotHash: HASH_D,
      stageId: 'implement',
      stageName: 'Implement',
      stageIndex: 0,
      agentRole: 'implementer',
      approvalRequired: false,
    });
    expect(tasks[1].metadata.workflow).toMatchObject({
      stageId: 'review',
      approvalRequired: true,
      qualityGate: { requiredEvidence: ['review'], requireIndependentReview: true },
    });

    const sidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(sidecar.definitions).toMatchObject({
      workflowId: 'workflow-delivery',
      workflowVersion: 1,
      workflowSnapshotId: 'snap_workflow_v1',
      workflowSnapshotHash: HASH_D,
    });
    expect(sidecar.caps.maxTasks).toBe(8);
  });

  it('refuses an invalid workflow before creating any session or task', async () => {
    const failure = new Error('workflow dependency cycle');
    failure.code = 'invalid_workflow_definition';
    const { controller } = controllerFor({
      materialization: teamRunWithWorkflow(),
      workflowRegistry: {
        resolveRunWorkflow: async () => { throw failure; },
      },
    });

    await expect(controller.start(startRequest())).rejects.toMatchObject({
      code: WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest,
    });
    expect(fake.creates()).toHaveLength(0);
    const config = resolveTeamRuntimeConfig(root, { maxMembers: 4, maxParallelMembers: 2 }).config;
    expect(await listTeamTasks({ teamRunId: controller.runId(controller.runKey(startRequest())), config })).toEqual([]);
  });
});
