import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { createAiHrService } from './ai-hr.js';
import {
  AgentDefinitionSchema,
  createAgentDefinitionSnapshot,
} from './contracts.js';
import {
  AUTO_SELECTION_ERROR_CODES,
  WORKSPACE_CONTROLLER_ERROR_CODES,
  createWorkspaceController,
  deriveWorkspaceRunId,
  deriveWorkspaceRunKey,
  selectWorkspaceTeam,
} from './controller.js';
import { installBusinessOpsPack } from './business-ops-pack.js';
import { installFinancePack } from './finance-pack.js';
import { installMarketingPack , MARKETING_ROLE_DEFINITIONS } from './marketing-pack.js';
import { installResearchPack } from './research-pack.js';
import { installSoftwarePack , SOFTWARE_ROLE_DEFINITIONS } from './software-pack.js';
import { createWorkspaceTeamRegistry } from './teams.js';
import { createWorkspaceWorkflowRegistry } from './workflows.js';
import { createWorkspaceRunViewService } from './run-view.js';

const NOW = 1_800_000_000_000;
const HASH = 'a'.repeat(64);
const OUTPUT_CONTRACT = {
  format: 'markdown',
  requiredSections: [],
  requiredArtifacts: [],
  acceptanceCriteria: [],
};
const PRECEDENCE = {
  order: ['run', 'project', 'team', 'agent', 'workspace', 'builtin'],
  effectiveLayer: 'builtin',
};
const AGENT_NAMES = [
  'atlas',
  'sisyphus',
  'sisyphus-junior',
  'hephaestus',
  'prometheus',
  'multimodal-looker',
  'momus',
  'metis',
  'oracle',
];

function agentFixture(agentName) {
  const model = { providerID: 'test', modelID: `${agentName}-model` };
  const snapshot = createAgentDefinitionSnapshot({
    version: 1,
    snapshotId: `snap_${agentName}_v1`,
    definitionId: `def_${agentName}`,
    definitionVersion: 1,
    agentName,
    immutable: true,
    capturedAt: NOW,
    instructions: `${agentName} instructions`,
    model,
    parameters: {},
    resolution: { model: `${model.providerID}/${model.modelID}`, provenance: 'override' },
    fallback: { policy: 'none', entries: [] },
    skills: [],
    knowledge: [],
    outputContract: OUTPUT_CONTRACT,
    tags: ['builtin'],
    domains: ['general'],
    precedence: PRECEDENCE,
    sourceConfigHash: HASH,
  });
  const definition = AgentDefinitionSchema.parse({
    version: 1,
    id: `def_${agentName}`,
    agentName,
    displayName: agentName,
    scope: 'builtin',
    lifecycle: 'active',
    definitionVersion: 1,
    currentSnapshotId: snapshot.snapshotId,
    currentSnapshotHash: snapshot.contentHash,
    tags: ['builtin'],
    domains: ['general'],
    outputContract: OUTPUT_CONTRACT,
    evaluationStatus: 'unrated',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return { definition, snapshot };
}

function fakeAgentLibrary(fixtures) {
  const byId = new Map();
  const byName = new Map();
  const snapshots = new Map();
  for (const fixture of fixtures) {
    byId.set(fixture.definition.id, fixture.definition);
    byName.set(fixture.definition.agentName, fixture.definition);
    snapshots.set(`${fixture.definition.id}/${fixture.snapshot.snapshotId}`, fixture.snapshot);
  }
  const notFound = (code, message) => {
    const error = new Error(message);
    error.code = code;
    throw error;
  };
  return {
    listDefinitions() {
      return [...byName.values()];
    },
    createDefinition(input) {
      const fixture = agentFixture(input.agentName);
      byId.set(fixture.definition.id, fixture.definition);
      byName.set(fixture.definition.agentName, fixture.definition);
      snapshots.set(fixture.definition.id + '/' + fixture.snapshot.snapshotId, fixture.snapshot);
      return fixture.definition;
    },
    getDefinition(idOrName) {
      const definition = byId.get(idOrName) ?? byName.get(idOrName);
      if (definition === undefined) notFound('definition_not_found', `definition not found: ${idOrName}`);
      return definition;
    },
    getSnapshot(definitionId, snapshotId) {
      const snapshot = snapshots.get(`${definitionId}/${snapshotId}`);
      if (snapshot === undefined) notFound('snapshot_not_found', `snapshot not found: ${definitionId}/${snapshotId}`);
      return snapshot;
    },
    getSnapshotReadOnly(definitionId, snapshotId) {
      return this.getSnapshot(definitionId, snapshotId);
    },
    listDefinitionsReadOnly() {
      return [...byId.values()];
    },
  };
}

function fakeOpenCode(options = {}) {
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
        if (options.onCreate instanceof Function) await options.onCreate({ id, input, directory });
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

const plannerThatMustNotRun = async () => {
  throw new Error('the planner must not run for an Auto pack selection');
};

function controllerFor({ library, teamRegistry, workflowRegistry, planner = plannerThatMustNotRun, fake, usageService }) {
  return createWorkspaceController({
    stateDir: root,
    workspaceDirectory: workspace,
    openCodeSessionClient: fake.openCodeSessionClient,
    teamHostClient: fake.hostClient,
    planner,
    agentLibrary: library,
    teamRegistry,
    workflowRegistry,
    ports: {
      isKnownAgent: () => false,
      isCategoryResolvable: () => false,
    },
    isolation: false,
    now: () => NOW,
    bounds: { maxMembers: 8, maxParallelMembers: 4, maxWallClockMinutes: 60 },
    usageService,
  });
}

let root;
let workspace;
let library;
let teamRegistry;
let workflowRegistry;
let fake;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-auto-selection-'));
  workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  library = fakeAgentLibrary(AGENT_NAMES.map((name) => agentFixture(name)));
  teamRegistry = createWorkspaceTeamRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
  workflowRegistry = createWorkspaceWorkflowRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
  for (const install of [
    installSoftwarePack,
    installMarketingPack,
    installFinancePack,
    installResearchPack,
    installBusinessOpsPack,
  ]) {
    await install({ agentLibrary: library, teamRegistry, workflowRegistry });
  }
  fake = fakeOpenCode();
  fake.seed({ id: 'ses_anchor', agent: 'anchor', model: { providerID: 'test', id: 'anchor-model' } });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const goal = (objective) => ({ objective });

describe('Auto team selection', () => {
  it('selects the Software pack for a software goal', async () => {
    const selected = await selectWorkspaceTeam({
      goal: goal('Build a REST API with integration tests and a database migration'),
      teamRegistry,
      now: () => NOW,
    });

    expect(selected.selection.mode).toBe('auto');
    expect(selected.selection.source).toBe('packs');
    expect(selected.selection.packs).toEqual(['software']);
    expect(selected.teamRun.team.name).toBe('software');
    expect(selected.selection.reason).toMatch(/Software/);
    expect(selected.selection.leader.agentName).toBe(SOFTWARE_ROLE_DEFINITIONS[0].agentName);
    expect(selected.teamRun.members.map((member) => member.role)).toEqual([
      'architect',
      'implementer-api',
      'implementer-ui',
      'tester',
      'reviewer',
    ]);
  });

  it('selects three different built-in teams for three different goals', async () => {
    const software = await selectWorkspaceTeam({
      goal: goal('Fix the frontend bug and deploy the web app'),
      teamRegistry,
      now: () => NOW,
    });
    const marketing = await selectWorkspaceTeam({
      goal: goal('Plan a product launch campaign with SEO content and audience positioning'),
      teamRegistry,
      now: () => NOW,
    });
    const finance = await selectWorkspaceTeam({
      goal: goal('Analyze Q3 budget variance and build a cashflow forecast'),
      teamRegistry,
      now: () => NOW,
    });

    expect([software, marketing, finance].map((entry) => entry.teamRun.team.name))
      .toEqual(['software', 'marketing', 'finance']);
    expect(new Set([software, marketing, finance].map((entry) => entry.selection.teamId)).size).toBe(3);
    expect([software, marketing, finance].every((entry) => entry.selection.reason.length > 0)).toBe(true);
  });

  it('assembles a mixed software + marketing + finance team from only relevant agents', async () => {
    const selected = await selectWorkspaceTeam({
      goal: goal(
        'Build a REST API with tests, plan a marketing launch campaign, and forecast the budget cashflow',
      ),
      teamRegistry,
      now: () => NOW,
    });

    const selectedPacks = selected.selection.packs;
    expect([...selectedPacks].sort()).toEqual(['finance', 'marketing', 'software']);
    expect(selected.teamRun.team.name).toBe(`auto-${selectedPacks.join('-')}`);
    expect(selected.selection.reason).toMatch(/assembled/);

    const roles = selected.selection.members.map((member) => member.role);
    expect(roles).toContain('implementer-api');
    expect(roles).toContain('copywriter');
    expect(roles.some((role) => role === 'modeler' || role === 'fpa-cashflow')).toBe(true);
    expect(roles.filter((role) => role === 'reviewer')).toHaveLength(1);
    expect(roles).not.toContain('researcher');
    expect(roles).not.toContain('source-auditor');
    expect(roles).not.toContain('process-mapper');
    expect(roles).not.toContain('implementation-planner');

    const agentNames = selected.selection.members.map((member) => member.agentName);
    expect(agentNames).not.toContain('multimodal-looker');
    expect(agentNames).not.toContain('metis');
  });

  it('starts a Software-pack run for a software goal without spawning another pack agent', async () => {
    const teamRunId = deriveWorkspaceRunId(deriveWorkspaceRunKey({
      anchorSessionId: 'ses_anchor',
      key: 'auto-software-goal',
    }));
    const selectionSightings = [];
    fake = fakeOpenCode({
      onCreate: async ({ input }) => {
        if (input.parentID === 'ses_anchor') return;
        const sidecarPath = path.join(root, 'teams', 'runtime', teamRunId, 'workspace.json');
        const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8'));
        selectionSightings.push(sidecar.selection ?? null);
      },
    });
    fake.seed({ id: 'ses_anchor', agent: 'anchor', model: { providerID: 'test', id: 'anchor-model' } });
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });

    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-software-goal',
      goal: goal('Build a REST API with integration tests'),
    });

    expect(result.selection.mode).toBe('auto');
    expect(result.selection.packs).toEqual(['software']);
    expect(result.selection.reason.length).toBeGreaterThan(0);
    expect(result.members.every((member) => member.sessionId !== undefined)).toBe(true);

    const createdAgents = new Set(fake.creates().map((call) => call.input.agent));
    expect(createdAgents.has('prometheus')).toBe(false);
    expect(createdAgents.has('momus')).toBe(false);
    expect(createdAgents.has('multimodal-looker')).toBe(false);
    expect(createdAgents.has('metis')).toBe(false);
    expect(createdAgents.has('oracle')).toBe(false);

    expect(selectionSightings.length).toBeGreaterThan(0);
    for (const selection of selectionSightings) {
      expect(selection).toMatchObject({ mode: 'auto', packs: ['software'] });
      expect(selection.reason.length).toBeGreaterThan(0);
    }

    const config = resolveTeamRuntimeConfig(root, {
      maxMembers: 8,
      maxParallelMembers: 4,
      maxWallClockMinutes: 60,
    }).config;
    const sidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(sidecar.selection).toEqual(result.selection);

    const duplicate = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-software-goal',
      goal: goal('Build a REST API with integration tests'),
    });
    expect(duplicate.existing).toBe(true);
    expect(duplicate.selection).toEqual(result.selection);
    expect(fake.creates()).toHaveLength(6);
  });

  it('lets an explicit user team override Auto for the same goal shape', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'explicit-override',
      goal: goal('Build a REST API with integration tests'),
      auto: true,
      team: { teamId: 'marketing' },
    });

    expect(result.selection.mode).toBe('explicit');
    expect(result.selection.source).toBe('user-team');
    expect(result.selection.packs).toEqual(['marketing']);
    expect(result.selection.reason).toMatch(/User selected/);
    expect(result.selection.teamId).toBe(teamRegistry.teamIdForName('marketing'));
    expect(fake.creates().some((call) => call.input.agent === MARKETING_ROLE_DEFINITIONS[0].agentName)).toBe(true);
  });

  it('refuses Auto without a registry instead of falling back to a solo run', async () => {
    const controller = createWorkspaceController({
      stateDir: root,
      workspaceDirectory: workspace,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner: plannerThatMustNotRun,
      ports: { isKnownAgent: () => false, isCategoryResolvable: () => false },
      isolation: false,
      now: () => NOW,
    });

    await expect(controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-unavailable',
      goal: goal('Build a REST API with tests'),
    })).rejects.toMatchObject({
      code: WORKSPACE_CONTROLLER_ERROR_CODES.autoSelectionFailed,
      details: { selectionCode: AUTO_SELECTION_ERROR_CODES.unavailable },
    });
    expect(fake.creates()).toHaveLength(0);
  });

  it('names an ambiguous goal and creates no session', async () => {
    const ambiguousGoal = goal('Review the plan and report on the policy procedure');

    await expect(selectWorkspaceTeam({
      goal: ambiguousGoal,
      teamRegistry,
      now: () => NOW,
    })).rejects.toMatchObject({ code: AUTO_SELECTION_ERROR_CODES.ambiguous });

    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    await expect(controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-ambiguous',
      goal: ambiguousGoal,
    })).rejects.toMatchObject({
      code: WORKSPACE_CONTROLLER_ERROR_CODES.autoSelectionFailed,
      details: { selectionCode: AUTO_SELECTION_ERROR_CODES.ambiguous },
    });
    expect(fake.creates()).toHaveLength(0);
    expect(existsSync(path.join(root, 'teams', 'runtime', deriveWorkspaceRunId(
      deriveWorkspaceRunKey({ anchorSessionId: 'ses_anchor', key: 'auto-ambiguous' }),
    ), 'workspace.json'))).toBe(false);
  });

  it('names an AI HR gap for an uncovered domain and creates no session', async () => {
    const atlasOnly = fakeAgentLibrary([agentFixture('atlas')]);
    const aiHr = createAiHrService({ library: atlasOnly });
    const gapController = createWorkspaceController({
      stateDir: root,
      workspaceDirectory: workspace,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner: plannerThatMustNotRun,
      agentLibrary: atlasOnly,
      aiHr,
      teamRegistry: {
        resolveRunTeam: async () => {
          throw new Error('no built-in pack should be resolved for an uncovered domain');
        },
      },
      ports: { isKnownAgent: () => false, isCategoryResolvable: () => false },
      isolation: false,
      now: () => NOW,
    });

    await expect(selectWorkspaceTeam({
      goal: goal('Design a hydroponic nutrient schedule for a vertical farm'),
      teamRegistry: {
        resolveRunTeam: async () => {
          throw new Error('no pack');
        },
      },
      agentLibrary: atlasOnly,
      aiHr,
      now: () => NOW,
    })).rejects.toMatchObject({ code: AUTO_SELECTION_ERROR_CODES.gap });

    await expect(gapController.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-gap',
      goal: goal('Design a hydroponic nutrient schedule for a vertical farm'),
    })).rejects.toMatchObject({
      code: WORKSPACE_CONTROLLER_ERROR_CODES.autoSelectionFailed,
      details: { selectionCode: AUTO_SELECTION_ERROR_CODES.gap },
    });
    expect(fake.creates()).toHaveLength(0);
  });
});

describe('run model override', () => {
  const softwareGoal = () => goal('Build a REST API with integration tests');

  const createdModels = () => fake.creates().map((call) => call.input.model);

  it('binds the workspace default model to an auto-selected pack run', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });

    await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-model-default',
      goal: softwareGoal(),
      workspace: { defaultModel: 'test/override-model' },
    });

    const models = createdModels();
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      expect(model).toMatchObject({ providerID: 'test', id: 'override-model' });
    }
  });

  it('prefers the request model over the workspace default model', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });

    await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-model-request',
      goal: softwareGoal(),
      model: 'test/request-model',
      workspace: { defaultModel: 'test/workspace-model' },
    });

    const models = createdModels();
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      expect(model).toMatchObject({ providerID: 'test', id: 'request-model' });
    }
  });

  it('rejects a malformed model without creating a session', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });

    await expect(controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-model-malformed',
      goal: softwareGoal(),
      model: 'no-slash-here',
    })).rejects.toMatchObject({ code: WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest });
    expect(fake.creates()).toHaveLength(0);
  });
});

describe('run view readability', () => {
  it('reads a started auto run through the view service on the same state root', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-view-readable',
      goal: goal('Build a REST API with integration tests'),
    });

    const view = await createWorkspaceRunViewService({ stateDir: root }).read(result.teamRunId, {
      directory: workspace,
      anchorSessionId: 'ses_anchor',
    });

    expect(view.run.status).toBeDefined();
    expect(view.run.goal.objective).toContain('Build a REST API');
    expect(view.tasks.length).toBeGreaterThan(0);
  });
});

describe('shape-adaptive runs', () => {
  const agentFor = (role) => SOFTWARE_ROLE_DEFINITIONS.find((entry) => entry.key === role).agentName;
  const createdAgents = () => new Set(fake.creates().map((call) => call.input.agent));

  it('runs analysis goals with recon, totalize and review only', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-shape-analyze',
      goal: goal('Analyze the repository structure and report the modules'),
    });

    expect(result.selection.packs).toEqual(['software']);
    expect(result.selection.reason).toContain("Shaped 'analyze'");
    expect(result.members.map((member) => member.name).sort()).toEqual(['architect', 'reviewer']);
    expect(result.taskIds).toHaveLength(3);
    const agents = createdAgents();
    expect(agents.has(agentFor('architect'))).toBe(true);
    expect(agents.has(agentFor('reviewer'))).toBe(true);
    expect(agents.has(agentFor('implementer-api'))).toBe(false);
    expect(agents.has(agentFor('implementer-ui'))).toBe(false);
    expect(agents.has(agentFor('tester'))).toBe(false);
  });

  it('runs a UI-bound small goal with one implementer and no integrate stage', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-shape-small-ui',
      goal: goal('Fix the typo in the login screen component of the frontend'),
    });

    expect(result.members.map((member) => member.name).sort())
      .toEqual(['architect', 'implementer-ui', 'reviewer', 'tester']);
    expect(result.taskIds).toHaveLength(5);
    const agents = createdAgents();
    expect(agents.has(agentFor('implementer-ui'))).toBe(true);
    expect(agents.has(agentFor('implementer-api'))).toBe(false);
  });

  it('runs an API-bound small goal with the backend implementer', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-shape-small-api',
      goal: goal('Fix the null check in the database migration endpoint in one function of the backend API'),
    });

    expect(result.members.map((member) => member.name).sort())
      .toEqual(['architect', 'implementer-api', 'reviewer', 'tester']);
    expect(result.taskIds).toHaveLength(5);
  });

  it('keeps the full workflow when no implementer wins the small goal', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-shape-tie',
      goal: goal('Fix the typo in the frontend service'),
    });

    expect(result.selection.reason).not.toContain('Shaped');
    expect(result.members).toHaveLength(5);
    expect(result.taskIds).toHaveLength(7);
  });

  it('binds tier models per member from the workspace model tiers', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-shape-tiers',
      goal: goal('Fix the typo in the frontend component'),
      workspace: { modelTiers: { simple: 'test/simple-model', mid: 'test/mid-model', extreme: 'test/extreme-model' } },
    });

    const modelByAgent = new Map();
    for (const call of fake.creates()) {
      modelByAgent.set(call.input.agent, call.input.model);
    }
    expect(modelByAgent.get(agentFor('implementer-ui'))).toMatchObject({ providerID: 'test', id: 'mid-model' });
    expect(modelByAgent.get(agentFor('architect'))).toMatchObject({ providerID: 'test', id: 'mid-model' });
    expect(modelByAgent.get(agentFor('tester'))).toMatchObject({ providerID: 'test', id: 'simple-model' });
    expect(modelByAgent.get(agentFor('reviewer'))).toMatchObject({ providerID: 'test', id: 'mid-model' });
  });

  it('hands the next run a brief of the prior runs in the same project', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-prior-first',
      goal: goal('Analyze the repository structure and report the modules'),
      start: { directory: workspace },
    });
    fake.seed({ id: 'ses_anchor2', agent: 'anchor', model: { providerID: 'test', id: 'anchor-model' } });

    await controller.start({
      anchorSessionId: 'ses_anchor2',
      key: 'auto-prior-second',
      goal: goal('Analyze the repository structure and report the modules'),
      start: { directory: workspace },
    });

    const leadCreates = fake.creates().filter((call) => call.input.agent === 'workspace-software-team-lead');
    const secondLeadId = leadCreates[leadCreates.length - 1].id;
    const secondLeadHistory = fake.sessions.get(secondLeadId).history;
    const briefMessage = secondLeadHistory.find(
      (message) => message.type === 'user' && String(message.text).includes('Prior workspace runs in this project'),
    );
    expect(briefMessage).toBeDefined();
    expect(String(briefMessage.text)).toContain('Analyze the repository structure');
  });

  it('stops the run at the next admission when the usage cap is exceeded', async () => {
    let admissions = 0;
    const usageService = {
      canContinue: async () => {
        admissions += 1;
        return admissions === 1
          ? { allowed: true }
          : { allowed: false, reason: 'token cap reached: 1000/1000 tokens' };
      },
    };
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake, usageService });

    const outcome = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-cap-exceeded',
      goal: goal('Analyze the repository structure and report the modules'),
    }).then(
      (result) => ({ started: true, result }),
      (error) => ({ started: false, error }),
    );

    const agents = createdAgents();
    expect(agents.has(agentFor('architect'))).toBe(true);
    expect(agents.has(agentFor('reviewer'))).toBe(false);
    if (!outcome.started) {
      expect(outcome.error.code).toBe(WORKSPACE_CONTROLLER_ERROR_CODES.capExceeded);
      expect(outcome.error.message).toContain('token cap reached');
    }

    const { loadRuntimeState } = await import('../../../../omo-engine/team-core/src/team-state-store/store.ts');
    const config = resolveTeamRuntimeConfig(root, {
      maxMembers: 8,
      maxParallelMembers: 4,
      maxWallClockMinutes: 60,
    }).config;
    const state = await loadRuntimeState(outcome.result?.teamRunId ?? deriveWorkspaceRunId(deriveWorkspaceRunKey({ anchorSessionId: 'ses_anchor', key: 'auto-cap-exceeded' })), config);
    expect(state.status).toBe('failed');
  });

  it('leaves an explicit team whole even for an analysis goal', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'explicit-shape-analyze',
      goal: goal('Analyze the repository structure and report the modules'),
      auto: true,
      team: { teamId: teamRegistry.teamIdForName('software') },
    });

    expect(result.selection.mode).toBe('explicit');
    expect(result.members).toHaveLength(5);
    expect(result.taskIds).toHaveLength(7);
  });

  it('carries gate evidence duties on shaped tasks instead of trusting self-reports', async () => {
    const controller = controllerFor({ library, teamRegistry, workflowRegistry, fake });
    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'auto-shape-small-verify',
      goal: goal('Fix the typo in the frontend component'),
    });

    const { listTeamTasks } = await import('../../../../omo-engine/omo-opencode/src/team/tasks.ts');
    const { resolveTeamRuntimeConfig } = await import('../../../../omo-engine/omo-opencode/src/team/runtime.ts');
    const config = resolveTeamRuntimeConfig(root, {
      maxMembers: 8,
      maxParallelMembers: 4,
      maxWallClockMinutes: 60,
    }).config;
    const tasks = await listTeamTasks({ teamRunId: result.teamRunId, config });
    const criteriaOf = (key) => {
      const task = tasks.find((entry) => taskKeys(entry) === key);
      return task === undefined ? null : task.metadata?.acceptanceCriteria ?? [];
    };
    function taskKeys(entry) {
      return entry.metadata?.taskKey ?? String(entry.id);
    }

    expect(criteriaOf('verify')).toContain('a failed or missing check blocks review and delivery');
    expect(criteriaOf('review')).toContain('REQUEST_CHANGES blocks delivery');
    expect(criteriaOf('deliver')).toContain('push or merge happens only after explicit user approval');
  });
});
