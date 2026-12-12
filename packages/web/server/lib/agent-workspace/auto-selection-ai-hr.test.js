import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, describe, expect, it } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-auto-ai-hr-'));
process.env.OPENCODE_CONFIG_DIR = path.join(root, 'opencode');
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
delete process.env.OPENCODE_CONFIG;

const { createAgentLibrary } = await import('./library.js');
const { createAgentFactory } = await import('./factory.js');
const { AI_HR_AGENT_NAME, createAiHrService } = await import('./ai-hr.js');
const { createAgentLifecycle } = await import('./lifecycle.js');
const {
  AgentDefinitionSchema,
  createAgentDefinitionSnapshot,
} = await import('./contracts.js');
const {
  createWorkspaceController,
  selectWorkspaceTeam,
} = await import('./controller.js');

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
});

afterEach(() => {
  fs.rmSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'agents', 'hydroponics-agronomist.md'), { force: true });
});

const NOW = 1_800_000_000_000;
const HASH = 'a'.repeat(64);
const OUTPUT_CONTRACT = {
  format: 'markdown',
  requiredSections: ['Schedule'],
  requiredArtifacts: [],
  acceptanceCriteria: ['name the nutrient ratios'],
};
const PRECEDENCE = {
  order: ['run', 'project', 'team', 'agent', 'workspace', 'builtin'],
  effectiveLayer: 'builtin',
};

function atlasFixture() {
  const model = { providerID: 'test', modelID: 'atlas-model' };
  const snapshot = createAgentDefinitionSnapshot({
    version: 1,
    snapshotId: 'snap_atlas_v1',
    definitionId: 'def_atlas',
    definitionVersion: 1,
    agentName: 'atlas',
    immutable: true,
    capturedAt: NOW,
    instructions: 'Coordinate the selected specialists.',
    model,
    parameters: {},
    resolution: { model: 'test/atlas-model', provenance: 'override' },
    fallback: { policy: 'none', entries: [] },
    skills: [],
    knowledge: [],
    outputContract: { format: 'markdown', requiredSections: [], requiredArtifacts: [], acceptanceCriteria: [] },
    tags: ['builtin'],
    domains: ['general'],
    precedence: PRECEDENCE,
    sourceConfigHash: HASH,
  });
  const definition = AgentDefinitionSchema.parse({
    version: 1,
    id: 'def_atlas',
    agentName: 'atlas',
    displayName: 'Atlas',
    scope: 'builtin',
    lifecycle: 'active',
    definitionVersion: 1,
    currentSnapshotId: snapshot.snapshotId,
    currentSnapshotHash: snapshot.contentHash,
    tags: ['builtin'],
    domains: ['general'],
    outputContract: { format: 'markdown', requiredSections: [], requiredArtifacts: [], acceptanceCriteria: [] },
    evaluationStatus: 'unrated',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return { definition, snapshot };
}

function fakeEngine() {
  const records = new Map();
  const creates = [];
  let counter = 0;

  const openCodeSessionClient = async ({ directory }) => ({
    session: {
      create: async (input) => {
        counter += 1;
        const id = `ses_${counter}`;
        creates.push({ id, input, directory });
        records.set(id, {
          id,
          parentID: input.parentID,
          agent: input.agent,
          model: input.model,
          metadata: {},
          history: [],
        });
        return { id };
      },
      get: async ({ sessionID }) => {
        const record = records.get(sessionID);
        if (record === undefined) throw new Error(`session ${sessionID} not found`);
        return record;
      },
      prompt: async ({ sessionID, text }) => {
        const record = records.get(sessionID);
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
        const record = records.get(sessionID);
        record.metadata = metadata;
        return record;
      },
      interrupt: async () => ({ interrupted: true }),
    },
    message: {
      list: async ({ sessionID }) => ({ data: records.get(sessionID)?.history ?? [] }),
    },
  });

  return {
    openCodeSessionClient,
    hostClient: {},
    creates,
    records,
  };
}

function proposal() {
  return {
    agentName: 'hydroponics-agronomist',
    displayName: 'Hydroponics Agronomist',
    description: 'Designs hydroponic nutrient schedules for vertical farming and controlled environments.',
    role: 'hydroponics agronomist',
    instructions: 'Design a hydroponic nutrient schedule for vertical farming, including nutrient ratios and reservoir changes.',
    model: 'fixture/deterministic',
    tags: ['hydroponics', 'agriculture', 'vertical farming'],
    domains: ['agriculture'],
    outputContract: OUTPUT_CONTRACT,
    mode: 'subagent',
  };
}

function passingFixture() {
  return {
    id: 'hydroponics-baseline',
    prompt: 'Design the nutrient schedule.',
    output: {
      text: '## Schedule\n\n- nutrient ratios: N 200 ppm, P 50 ppm, K 250 ppm; name the nutrient ratios\n',
      tokens: 12,
    },
    checks: [{
      id: 'ratios',
      type: 'contains',
      value: 'nutrient ratios',
      criterion: 'name the nutrient ratios',
    }],
  };
}

async function createSpecialistThroughAiHr() {
  const directory = fs.mkdtempSync(path.join(root, 'case-'));
  const dataDir = path.join(directory, 'data');
  const projectDirectory = path.join(directory, 'project');
  const sandboxRoot = path.join(directory, 'sandboxes');
  fs.mkdirSync(projectDirectory, { recursive: true });
  fs.mkdirSync(sandboxRoot, { recursive: true });

  const library = createAgentLibrary({
    dataDir,
    projectDirectory,
    builtinAgentNames: [AI_HR_AGENT_NAME],
  });
  const engine = fakeEngine();
  let evaluationCounter = 0;
  let snapshotCounter = 0;
  const factory = createAgentFactory({
    dataDir,
    sandboxRoot,
    library,
    openCodeSessionClient: engine.openCodeSessionClient,
    now: () => NOW,
    createEvaluationId: () => `eval_${++evaluationCounter}`,
    createSnapshotId: () => `snap_${++snapshotCounter}`,
  });
  const aiHr = createAiHrService({
    library,
    openCodeSessionClient: engine.openCodeSessionClient,
    workspaceDirectory: projectDirectory,
  });
  let auditCounter = 0;
  const lifecycle = createAgentLifecycle({
    dataDir,
    library,
    factory,
    aiHr,
    openCodeSessionClient: engine.openCodeSessionClient,
    workspaceDirectory: projectDirectory,
    now: () => NOW,
    createAuditId: () => `aud_${++auditCounter}`,
  });
  const created = await lifecycle.create({
    parentSessionID: 'ses_parent',
    runId: 'r2-13',
    proposal: proposal(),
    fixtures: [passingFixture()],
  });
  return { created, library, engine, projectDirectory };
}

describe('Auto selection through AI HR', () => {
  it('serves a new domain with the AI-HR-created specialist and assembles it automatically', async () => {
    const { created, library, engine, projectDirectory } = await createSpecialistThroughAiHr();
    expect(created.outcome).toBe('saved');
    expect(created.saved).toBe(true);
    expect(created.hrSession).toMatchObject({ selectionAgent: AI_HR_AGENT_NAME, visible: true });

    const atlas = atlasFixture();
    const facade = {
      getDefinition(idOrName) {
        if (idOrName === 'atlas') return atlas.definition;
        return library.getDefinition(idOrName);
      },
      getSnapshot(definitionId, snapshotId) {
        if (definitionId === atlas.definition.id) return atlas.snapshot;
        return library.getSnapshot(definitionId, snapshotId);
      },
      listDefinitionsReadOnly() {
        return library.listDefinitionsReadOnly();
      },
      getSnapshotReadOnly(definitionId, snapshotId) {
        return this.getSnapshot(definitionId, snapshotId);
      },
    };
    const aiHr = createAiHrService({
      library: facade,
      openCodeSessionClient: engine.openCodeSessionClient,
      workspaceDirectory: projectDirectory,
    });
    const teamRegistry = {
      resolveRunTeam: async () => {
        throw new Error('no built-in pack should be resolved for a new domain');
      },
    };
    const domainGoal = {
      objective: 'Design a hydroponic nutrient schedule for a vertical farm',
    };

    const selected = await selectWorkspaceTeam({
      goal: domainGoal,
      teamRegistry,
      agentLibrary: facade,
      aiHr,
      now: () => NOW,
    });

    expect(selected.selection.mode).toBe('auto');
    expect(selected.selection.source).toBe('ai-hr');
    expect(selected.selection.packs).toEqual([]);
    expect(selected.selection.reason).toMatch(/AI HR reused 'hydroponics-agronomist'/);
    expect(selected.selection.leader.agentName).toBe('atlas');
    expect(selected.selection.members.map((member) => member.agentName)).toEqual(['hydroponics-agronomist']);
    expect(selected.teamRun.team.name).toBe('auto-ai-hr');

    const fake = fakeEngine();
    fake.records.set('ses_anchor', {
      id: 'ses_anchor',
      agent: 'anchor',
      model: { providerID: 'test', id: 'anchor-model' },
      metadata: {},
      history: [],
    });
    const planner = async (input) => ({
      team: {
        name: input.team.name,
        members: input.team.members.map((member) => ({
          name: member.key,
          agentName: member.agentName,
          model: { providerID: 'fixture', modelID: 'deterministic' },
          definition: { snapshotId: 'snap_planner', contentHash: 'b'.repeat(64) },
          role: 'specialist',
        })),
      },
      tasks: input.team.members.map((member, index) => ({
        key: `domain-task-${index}`,
        subject: 'Deliver the domain schedule',
        description: 'Produce the specialist deliverable for the goal.',
        owner: member.key,
        acceptanceCriteria: ['schedule is produced'],
        writeScope: [],
        blocks: [],
        blockedBy: [],
      })),
    });
    const controller = createWorkspaceController({
      stateDir: path.join(root, 'controller-state'),
      workspaceDirectory: projectDirectory,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner,
      agentLibrary: facade,
      aiHr,
      teamRegistry,
      ports: { isKnownAgent: () => false, isCategoryResolvable: () => false },
      isolation: false,
      now: () => NOW,
      bounds: { maxMembers: 8, maxParallelMembers: 4, maxWallClockMinutes: 60 },
    });

    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'new-domain-goal',
      goal: domainGoal,
    });

    expect(result.selection.source).toBe('ai-hr');
    expect(result.selection.reason).toMatch(/AI HR reused/);
    expect(result.members.map((member) => member.name))
      .toEqual(['specialist-hydroponics-agronomist']);
    const createdAgents = fake.creates.map((entry) => entry.input.agent);
    expect(createdAgents).toContain('hydroponics-agronomist');
    expect(createdAgents).not.toContain('prometheus');
    expect(createdAgents).not.toContain('momus');
    expect(result.taskIds).toHaveLength(1);
  });

  it('creates no session when the new domain still reports an AI HR gap', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'gap-'));
    const dataDir = path.join(directory, 'data');
    const projectDirectory = path.join(directory, 'project');
    fs.mkdirSync(projectDirectory, { recursive: true });
    const library = createAgentLibrary({ dataDir, projectDirectory, builtinAgentNames: [AI_HR_AGENT_NAME] });
    const atlas = atlasFixture();
    const facade = {
      getDefinition(idOrName) {
        if (idOrName === 'atlas') return atlas.definition;
        return library.getDefinition(idOrName);
      },
      getSnapshot(definitionId, snapshotId) {
        if (definitionId === atlas.definition.id) return atlas.snapshot;
        return library.getSnapshot(definitionId, snapshotId);
      },
      listDefinitionsReadOnly() {
        return library.listDefinitionsReadOnly();
      },
      getSnapshotReadOnly(definitionId, snapshotId) {
        return this.getSnapshot(definitionId, snapshotId);
      },
    };
    const aiHr = createAiHrService({ library: facade });
    const fake = fakeEngine();
    fake.records.set('ses_anchor', {
      id: 'ses_anchor',
      agent: 'anchor',
      model: { providerID: 'test', id: 'anchor-model' },
      metadata: {},
      history: [],
    });
    const controller = createWorkspaceController({
      stateDir: path.join(root, 'gap-state'),
      workspaceDirectory: projectDirectory,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner: async () => {
        throw new Error('the planner must not run after an AI HR gap');
      },
      agentLibrary: facade,
      aiHr,
      teamRegistry: {
        resolveRunTeam: async () => {
          throw new Error('no pack');
        },
      },
      ports: { isKnownAgent: () => false, isCategoryResolvable: () => false },
      isolation: false,
      now: () => NOW,
    });

    await expect(controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'gap-domain-goal',
      goal: { objective: 'Design a hydroponic nutrient schedule for a vertical farm' },
    })).rejects.toMatchObject({
      code: 'workspace_auto_selection_failed',
      details: { selectionCode: 'auto_selection_gap' },
    });
    expect(fake.creates).toHaveLength(0);
  });
});
