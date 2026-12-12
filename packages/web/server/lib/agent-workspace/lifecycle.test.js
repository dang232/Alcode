import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

// The agent-config path constants freeze when the library loads, so point the
// user layer at a scratch directory before importing the production modules.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-agent-lifecycle-'));
process.env.OPENCODE_CONFIG_DIR = path.join(root, 'opencode');
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
delete process.env.OPENCODE_CONFIG;

const { createAgentLibrary } = await import('./library.js');
const { createAgentFactory } = await import('./factory.js');
const { AI_HR_AGENT_NAME, createAiHrService } = await import('./ai-hr.js');
const { AGENT_LIFECYCLE_ERROR_CODES, createAgentLifecycle } = await import('./lifecycle.js');

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
});

// The agent-config user layer is process-global and frozen at import time, so
// crafted agent files are shared across cases. Remove only this suite's names.
afterEach(() => {
  for (const name of [
    'data-reliability-engineer',
    'failing-data-engineer',
    'data-reliability-engineer-cap',
    'campaign-strategist-cap',
    'data-reliability-engineer-window',
    'campaign-strategist-window',
    'data-reliability-engineer-version',
    'data-reliability-engineer-org',
  ]) {
    fs.rmSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'agents', `${name}.md`), { force: true });
  }
});

const NOW = 1_800_000_000_000;
const OUTPUT_CONTRACT = {
  format: 'markdown',
  requiredSections: ['Findings'],
  requiredArtifacts: [],
  acceptanceCriteria: ['cite pipeline evidence'],
};

function makeCase(name) {
  const directory = fs.mkdtempSync(path.join(root, `${name}-`));
  const dataDir = path.join(directory, 'data');
  const projectDirectory = path.join(directory, 'project');
  const sandboxRoot = path.join(directory, 'sandboxes');
  fs.mkdirSync(projectDirectory, { recursive: true });
  fs.mkdirSync(sandboxRoot, { recursive: true });
  return { directory, dataDir, projectDirectory, sandboxRoot };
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
        });
        return { id };
      },
      get: async ({ sessionID }) => {
        const record = records.get(sessionID);
        if (record === undefined) throw new Error(`session ${sessionID} not found`);
        return record;
      },
      prompt: async () => {
        throw new Error('the lifecycle must not prompt a session by default');
      },
    },
    message: {
      list: async () => ({ data: [] }),
    },
  });

  return { openCodeSessionClient, creates, records };
}

function candidate(overrides = {}) {
  return {
    agentName: 'data-reliability-engineer',
    displayName: 'Data Reliability Engineer',
    description: 'Designs and verifies reliable ingestion pipelines with evidence.',
    role: 'data reliability engineer',
    instructions: 'Assess data pipelines, cite the evidence, and report reliability findings.',
    model: 'fixture/deterministic',
    tags: ['data', 'reliability'],
    domains: ['data-platform'],
    outputContract: OUTPUT_CONTRACT,
    mode: 'subagent',
    ...overrides,
  };
}

function passingFixture(overrides = {}) {
  return {
    id: 'baseline',
    prompt: 'Assess the ingestion pipeline.',
    output: {
      text: '## Findings\n\n- pipeline evidence: lag p95 is 4m\n',
      tokens: 10,
    },
    checks: [
      {
        id: 'evidence',
        type: 'contains',
        value: 'pipeline evidence',
        criterion: 'cite pipeline evidence',
      },
    ],
    ...overrides,
  };
}

function failingFixture() {
  return passingFixture({
    id: 'missing-evidence',
    output: { text: '## Findings\n\n- no source cited\n', tokens: 4 },
  });
}

function marketingCandidate(overrides = {}) {
  return {
    agentName: 'campaign-strategist',
    displayName: 'Campaign Strategist',
    description: 'Plans marketing campaigns with sourced audience and channel choices.',
    role: 'marketing strategist',
    instructions: 'Write a campaign plan and cite the market sources used.',
    model: 'fixture/deterministic',
    tags: ['marketing', 'campaigns'],
    domains: ['marketing'],
    outputContract: {
      format: 'markdown',
      requiredSections: ['Plan'],
      requiredArtifacts: [],
      acceptanceCriteria: ['cite market sources'],
    },
    mode: 'subagent',
    ...overrides,
  };
}

function marketingFixture() {
  return {
    id: 'market',
    prompt: 'Draft the launch campaign.',
    output: { text: '## Plan\n\n- market source: launch brief\n', tokens: 8 },
    checks: [
      {
        id: 'source',
        type: 'contains',
        value: 'market source',
        criterion: 'cite market sources',
      },
    ],
  };
}

function makeHarness({ caps, factoryWrap } = {}) {
  const directories = makeCase('case');
  const library = createAgentLibrary({
    dataDir: directories.dataDir,
    projectDirectory: directories.projectDirectory,
    builtinAgentNames: [AI_HR_AGENT_NAME],
  });
  const engine = fakeEngine();
  let evaluationCounter = 0;
  let snapshotCounter = 0;
  const baseFactory = createAgentFactory({
    dataDir: directories.dataDir,
    sandboxRoot: directories.sandboxRoot,
    library,
    openCodeSessionClient: engine.openCodeSessionClient,
    now: () => NOW,
    createEvaluationId: () => `eval_${++evaluationCounter}`,
    createSnapshotId: () => `snap_${++snapshotCounter}`,
  });
  const factory = factoryWrap === undefined ? baseFactory : factoryWrap(baseFactory);
  const aiHr = createAiHrService({
    library,
    openCodeSessionClient: engine.openCodeSessionClient,
    workspaceDirectory: directories.projectDirectory,
  });
  let auditCounter = 0;
  const lifecycle = createAgentLifecycle({
    dataDir: directories.dataDir,
    library,
    factory,
    aiHr,
    openCodeSessionClient: engine.openCodeSessionClient,
    workspaceDirectory: directories.projectDirectory,
    caps,
    now: () => NOW,
    createAuditId: () => `aud_${++auditCounter}`,
  });
  return {
    ...directories,
    library,
    factory,
    aiHr,
    engine,
    lifecycle,
  };
}

function auditText(dataDir) {
  const auditDir = path.join(dataDir, 'agent-workspace', 'lifecycle', 'audit');
  return fs.readdirSync(auditDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => fs.readFileSync(path.join(auditDir, name), 'utf8'))
    .join('\n');
}

describe('AI HR agent lifecycle', () => {
  it('creates, evaluates, saves, instantiates and reuses a missing specialist without duplication', async () => {
    const harness = makeHarness();
    const proposal = candidate();

    const created = await harness.lifecycle.create({
      parentSessionID: 'ses_parent',
      runId: 'goal-1',
      proposal,
      fixtures: [passingFixture()],
    });

    expect(created.outcome).toBe('saved');
    expect(created.saved).toBe(true);
    expect(created.decision).toBe('gap');
    expect(created.hrSession).toMatchObject({
      selectionAgent: AI_HR_AGENT_NAME,
      parentID: 'ses_parent',
      visible: true,
    });
    const hrCreateIndex = harness.engine.creates.findIndex(
      (create) => create.input.agent === AI_HR_AGENT_NAME,
    );
    const evaluationCreateIndex = harness.engine.creates.findIndex(
      (create) => create.input.agent === proposal.agentName,
    );
    expect(hrCreateIndex).toBeGreaterThan(-1);
    expect(evaluationCreateIndex).toBeGreaterThan(hrCreateIndex);
    expect(created.definition).toMatchObject({
      agentName: proposal.agentName,
      scope: 'personal',
      lifecycle: 'active',
      evaluationStatus: 'passed',
      definitionVersion: 1,
      isBuiltIn: false,
      readOnly: false,
    });
    expect(created.snapshot.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(created.evaluation).toMatchObject({
      result: 'pass',
      status: 'eligible',
      saved: false,
    });

    const saved = await harness.library.getDefinition(proposal.agentName);
    expect(saved.currentSnapshotId).toBe(created.definition.currentSnapshotId);
    expect(saved.currentSnapshotHash).toBe(created.definition.currentSnapshotHash);

    const instance = await harness.lifecycle.instantiate(saved.id, {
      parentSessionID: 'ses_parent',
      runId: 'goal-1',
    });
    expect(instance.binding).toMatchObject({
      definitionId: saved.id,
      definitionVersion: 1,
      snapshotId: saved.currentSnapshotId,
      snapshotHash: saved.currentSnapshotHash,
      model: { providerID: 'fixture', modelID: 'deterministic' },
    });
    expect(instance.session).toMatchObject({
      parentID: 'ses_parent',
      selectionAgent: proposal.agentName,
      selectionModel: { providerID: 'fixture', id: 'deterministic' },
      visible: true,
    });
    const instanceCreate = harness.engine.creates.find(
      (create) => create.input.agent === proposal.agentName,
    );
    expect(instanceCreate.input.model).toEqual({ providerID: 'fixture', id: 'deterministic' });
    expect(instanceCreate.input.parentID).toBe('ses_parent');

    const reused = await harness.lifecycle.create({
      parentSessionID: 'ses_parent',
      runId: 'goal-2',
      proposal: candidate({
        agentName: 'ingestion-reliability-lead',
        displayName: 'Ingestion Reliability Lead',
      }),
      fixtures: [passingFixture()],
    });
    expect(reused.outcome).toBe('reused');
    expect(reused.reused).toBe(true);
    expect(reused.definition.id).toBe(saved.id);
    expect(reused.reason).toBe('near_duplicate');
    expect(reused.hrSession.visible).toBe(true);

    const definitions = await harness.library.listDefinitionsReadOnly();
    expect(definitions.filter((entry) => entry.agentName === proposal.agentName)).toHaveLength(1);
    expect(definitions.some((entry) => entry.agentName === 'ingestion-reliability-lead')).toBe(false);

    const audits = await harness.lifecycle.listAudit({ definitionId: saved.id });
    expect(audits.audits.map((record) => record.event)).toEqual(expect.arrayContaining([
      'creation_started',
      'creation_saved',
      'instantiated',
      'creation_reused',
    ]));
    expect(audits.audits.every((record) => record.auditId.startsWith('aud_'))).toBe(true);

    const ledger = auditText(harness.dataDir);
    expect(ledger).not.toContain('Assess data pipelines');
    expect(ledger).not.toContain('"definitions"');

    await harness.lifecycle.recordUsage(saved.id, {
      runId: 'goal-1',
      sessionID: instance.session.sessionID,
      outcome: 'success',
      tokensUsed: 12,
    });
    const observation = await harness.lifecycle.observe(saved.id);
    expect(observation.usage).toMatchObject({
      creationsStarted: 1,
      creationsSaved: 1,
      reused: 1,
      instantiations: 1,
      successes: 1,
      failures: 0,
      tokensUsed: 12,
    });
    expect(observation.versions).toHaveLength(1);
    expect(observation.latestAuditAt).toBe(NOW);
  });

  it('keeps a failed evaluation as a draft and never saves it', async () => {
    const harness = makeHarness();

    const created = await harness.lifecycle.create({
      parentSessionID: 'ses_parent',
      runId: 'goal-fail',
      proposal: candidate({ agentName: 'failing-data-engineer' }),
      fixtures: [failingFixture()],
    });

    expect(created.outcome).toBe('draft');
    expect(created.saved).toBe(false);
    expect(created.definition).toBeNull();
    expect(created.evaluation).toMatchObject({ result: 'fail', status: 'draft', saved: false });
    await expect(harness.library.getDefinition('failing-data-engineer')).rejects.toMatchObject({
      code: 'definition_not_found',
    });

    const audits = await harness.lifecycle.listAudit({ agentName: 'failing-data-engineer' });
    expect(audits.audits.map((record) => record.event)).toEqual([
      'creation_started',
      'creation_draft',
    ]);
    expect(audits.audits[1].status).toBe('draft');
    expect(audits.audits[1].evaluationStatus).toBe('failed');
  });

  it('enforces the per-run creation cap before evaluation', async () => {
    let evaluations = 0;
    const harness = makeHarness({
      caps: { maxCreationsPerRun: 1, maxCreationsPerWindow: 10, windowMs: 86_400_000 },
      factoryWrap: (factory) => ({
        ...factory,
        evaluate: async (input) => {
          evaluations += 1;
          return factory.evaluate(input);
        },
      }),
    });

    const first = await harness.lifecycle.create({
      parentSessionID: 'ses_parent',
      runId: 'goal-cap',
      proposal: candidate({ agentName: 'data-reliability-engineer-cap' }),
      fixtures: [passingFixture()],
    });
    expect(first.outcome).toBe('saved');
    expect(evaluations).toBe(1);

    await expect(harness.lifecycle.create({
      parentSessionID: 'ses_parent',
      runId: 'goal-cap',
      proposal: marketingCandidate({ agentName: 'campaign-strategist-cap' }),
      fixtures: [marketingFixture()],
    })).rejects.toMatchObject({
      code: AGENT_LIFECYCLE_ERROR_CODES.creationCapReached,
      details: {
        runId: 'goal-cap',
        counts: { run: 1, window: 1 },
        caps: { maxCreationsPerRun: 1, maxCreationsPerWindow: 10 },
      },
    });
    expect(evaluations).toBe(1);
    await expect(harness.library.getDefinition('campaign-strategist-cap')).rejects.toMatchObject({
      code: 'definition_not_found',
    });

    const audit = await harness.lifecycle.listAudit({ event: 'creation_denied' });
    expect(audit.audits).toHaveLength(1);
    expect(audit.audits[0]).toMatchObject({ reason: 'run_creation_cap', status: 'denied' });
  });

  it('enforces the window creation cap across runs before evaluation', async () => {
    let evaluations = 0;
    const harness = makeHarness({
      caps: { maxCreationsPerRun: 10, maxCreationsPerWindow: 1, windowMs: 86_400_000 },
      factoryWrap: (factory) => ({
        ...factory,
        evaluate: async (input) => {
          evaluations += 1;
          return factory.evaluate(input);
        },
      }),
    });

    await harness.lifecycle.create({
      parentSessionID: 'ses_parent',
      runId: 'goal-window-1',
      proposal: candidate({ agentName: 'data-reliability-engineer-window' }),
      fixtures: [passingFixture()],
    });
    expect(evaluations).toBe(1);

    await expect(harness.lifecycle.create({
      parentSessionID: 'ses_parent',
      runId: 'goal-window-2',
      proposal: marketingCandidate({ agentName: 'campaign-strategist-window' }),
      fixtures: [marketingFixture()],
    })).rejects.toMatchObject({
      code: AGENT_LIFECYCLE_ERROR_CODES.creationCapReached,
      details: { counts: { run: 0, window: 1 } },
    });
    expect(evaluations).toBe(1);

    const audit = await harness.lifecycle.listAudit({ event: 'creation_denied' });
    expect(audit.audits[0].reason).toBe('window_creation_cap');
  });

  it('keeps an old run snapshot after an improvement and supports rollback', async () => {
    const harness = makeHarness();
    const created = await harness.lifecycle.create({
      parentSessionID: 'ses_parent',
      runId: 'goal-version',
      proposal: candidate({ agentName: 'data-reliability-engineer-version' }),
      fixtures: [passingFixture()],
    });
    const first = created.definition;
    const firstInstance = await harness.lifecycle.instantiate(first.id, {
      parentSessionID: 'ses_parent',
      runId: 'run-old',
    });

    const improved = await harness.lifecycle.improve(first.id, {
      parentSessionID: 'ses_parent',
      runId: 'goal-version',
      updates: { config: { system: 'Updated instructions with stricter evidence checks.' } },
    });
    expect(improved.definition.definitionVersion).toBe(2);
    expect(improved.definition.currentSnapshotHash).not.toBe(first.currentSnapshotHash);
    expect(improved.previous).toMatchObject({
      definitionVersion: 1,
      snapshotId: first.currentSnapshotId,
      snapshotHash: first.currentSnapshotHash,
    });

    const oldSnapshot = await harness.library.getSnapshot(first.id, first.currentSnapshotId);
    expect(oldSnapshot.contentHash).toBe(first.currentSnapshotHash);
    expect(oldSnapshot.instructions).toBe(candidate().instructions);

    const newInstance = await harness.lifecycle.instantiate(first.id, {
      parentSessionID: 'ses_parent',
      runId: 'run-new',
    });
    expect(newInstance.binding.snapshotId).toBe(improved.definition.currentSnapshotId);
    expect(newInstance.binding.snapshotHash).toBe(improved.definition.currentSnapshotHash);
    expect(firstInstance.binding.snapshotHash).toBe(first.currentSnapshotHash);
    expect(firstInstance.binding.snapshotHash).not.toBe(newInstance.binding.snapshotHash);

    const oldAudit = await harness.lifecycle.listAudit({ runId: 'run-old', event: 'instantiated' });
    expect(oldAudit.audits[0].snapshotHash).toBe(first.currentSnapshotHash);

    const rolledBack = await harness.lifecycle.rollback(first.id, {
      parentSessionID: 'ses_parent',
      runId: 'goal-version',
      snapshotId: first.currentSnapshotId,
    });
    expect(rolledBack.definition.definitionVersion).toBe(3);
    expect(rolledBack.restoredFrom).toEqual({
      snapshotId: first.currentSnapshotId,
      contentHash: first.currentSnapshotHash,
    });
    const rolledBackSnapshot = await harness.library.getSnapshot(
      first.id,
      rolledBack.definition.currentSnapshotId,
    );
    expect(rolledBackSnapshot.instructions).toBe(candidate().instructions);

    const retired = await harness.lifecycle.retire(first.id, {
      parentSessionID: 'ses_parent',
      runId: 'goal-version',
      mode: 'archive',
    });
    expect(retired.definition.lifecycle).toBe('archived');

    const events = await harness.lifecycle.listAudit({ definitionId: first.id });
    expect(events.audits.map((record) => record.event)).toEqual(expect.arrayContaining([
      'version_improved',
      'version_rolled_back',
      'retired',
    ]));
  });

  it('rejects organization publishing without an administrator path', async () => {
    const harness = makeHarness();

    const proposal = candidate({ agentName: 'data-reliability-engineer-org' });
    await expect(harness.lifecycle.create({
      parentSessionID: 'ses_parent',
      runId: 'goal-org',
      proposal,
      fixtures: [passingFixture()],
      organizationPublish: true,
    })).rejects.toMatchObject({
      code: AGENT_LIFECYCLE_ERROR_CODES.organizationPublishRequiresAdmin,
    });
    await expect(harness.library.getDefinition(proposal.agentName)).rejects.toMatchObject({
      code: 'definition_not_found',
    });
  });
});
