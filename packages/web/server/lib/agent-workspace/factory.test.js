import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// The agent-config path constants freeze when the library loads. Point them
// at a scratch directory before importing the factory, which imports the
// library for the shared definition-id helper.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-agent-factory-'));
process.env.OPENCODE_CONFIG_DIR = path.join(root, 'opencode');
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
delete process.env.OPENCODE_CONFIG;

const {
  AGENT_FACTORY_ERROR_CODES,
  AgentFactoryError,
  createAgentFactory,
  createEvaluationRecordStore,
} = await import('./factory.js');
const { createAgentDefinitionSnapshot, snapshotContentHash } = await import('./contracts.js');
const { definitionIdForAgentName, createAgentLibrary } = await import('./library.js');

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
});

const NOW = 1_800_000_000_000;
const MODEL = 'fixture/deterministic';
const PRECEDENCE_ORDER = ['run', 'project', 'team', 'agent', 'workspace', 'builtin'];
const OUTPUT_CONTRACT = {
  format: 'markdown',
  requiredSections: ['Summary', 'Evidence'],
  requiredArtifacts: [],
  acceptanceCriteria: ['every claim cites its evidence'],
};

let caseNumber = 0;

function makeCase(name) {
  caseNumber += 1;
  const directory = fs.mkdtempSync(path.join(root, `${name}-${caseNumber}-`));
  const dataDir = path.join(directory, 'data');
  const sandboxRoot = path.join(directory, 'sandboxes');
  fs.mkdirSync(sandboxRoot, { recursive: true });
  return { directory, dataDir, sandboxRoot };
}

function candidate(overrides = {}) {
  return {
    agentName: 'release-notes-writer',
    displayName: 'Release Notes Writer',
    description: 'Writes release notes with a summary and evidence.',
    role: 'writer',
    instructions: 'Write release notes and cite the evidence for every claim.',
    model: MODEL,
    tags: ['release-notes', 'docs'],
    domains: ['engineering'],
    outputContract: OUTPUT_CONTRACT,
    ...overrides,
  };
}

function fixture(overrides = {}) {
  return {
    id: 'happy-path',
    prompt: 'Write release notes for 1.2.0.',
    output: {
      text: '## Summary\n\n1.2.0 ships the new workspace.\n\n## Evidence\n\n- commit abc\n',
      tokens: 10,
    },
    checks: [
      { id: 'version', type: 'contains', value: '1.2.0' },
      {
        id: 'evidence',
        type: 'contains',
        value: 'commit abc',
        criterion: 'every claim cites its evidence',
      },
    ],
    ...overrides,
  };
}

function failingFixture(overrides = {}) {
  return fixture({
    id: 'missing-evidence',
    output: { text: '## Summary\n\n1.2.0 ships the new workspace.\n', tokens: 4 },
    checks: [{ id: 'version', type: 'contains', value: '1.2.0' }],
    ...overrides,
  });
}

function definition(agentName, overrides = {}) {
  return {
    version: 1,
    id: `def_${agentName}`,
    agentName,
    displayName: agentName,
    description: '',
    scope: 'personal',
    lifecycle: 'active',
    definitionVersion: 1,
    currentSnapshotId: `snap_${agentName}`,
    currentSnapshotHash: 'a'.repeat(64),
    tags: [],
    domains: [],
    outputContract: OUTPUT_CONTRACT,
    evaluationStatus: 'unrated',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    instructions: '',
    skills: [],
    knowledge: [],
    tags: [],
    domains: [],
    outputContract: OUTPUT_CONTRACT,
    ...overrides,
  };
}

function fakeLibrary(definitions, snapshots = new Map()) {
  return {
    listDefinitionsReadOnly: async () => definitions,
    getSnapshotReadOnly: async (definitionId) => {
      const found = snapshots.get(definitionId);
      if (found === undefined) throw new Error(`snapshot ${definitionId} not found`);
      return found;
    },
  };
}

function fakeEngine(options = {}) {
  const records = new Map();
  const calls = [];
  let counter = 0;

  const openCodeSessionClient = async ({ directory, profile }) => ({
    session: {
      create: async (input) => {
        counter += 1;
        const id = `ses_eval_${counter}`;
        calls.push({ op: 'create', input, directory, profile });
        records.set(id, {
          id,
          parentID: input.parentID,
          agent: options.forceAgent ?? input.agent,
          model: options.forceModel ?? input.model,
        });
        return { id };
      },
      get: async ({ sessionID }) => {
        calls.push({ op: 'get', sessionID, directory });
        const record = records.get(sessionID);
        if (record === undefined) throw new Error(`session ${sessionID} not found`);
        return record;
      },
      prompt: async () => {
        calls.push({ op: 'prompt' });
        throw new Error('the evaluator must not prompt a provider');
      },
    },
    message: {
      list: async () => ({ data: [] }),
    },
  });

  return { openCodeSessionClient, calls, records };
}

function makeFactory({
  dataDir,
  sandboxRoot,
  library,
  engine = fakeEngine(),
  evaluationId = 'eval_test_1',
  snapshotId = 'snap_test_1',
  now = () => NOW,
  ...overrides
}) {
  return {
    engine,
    factory: createAgentFactory({
      dataDir,
      sandboxRoot,
      library,
      openCodeSessionClient: engine.openCodeSessionClient,
      now,
      createEvaluationId: () => evaluationId,
      createSnapshotId: () => snapshotId,
      ...overrides,
    }),
  };
}

function listFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  const out = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const child of listFiles(full)) out.push(path.join(entry.name, child));
    } else {
      out.push(entry.name);
    }
  }
  return out.sort();
}

function snapshotBody({ instructions = 'Write release notes.', definitionVersion = 1 } = {}) {
  const name = 'release-notes-writer';
  return {
    version: 1,
    snapshotId: 'snap_provided_1',
    definitionId: definitionIdForAgentName(name),
    definitionVersion,
    agentName: name,
    immutable: true,
    capturedAt: NOW,
    instructions,
    model: { providerID: 'fixture', modelID: 'deterministic' },
    parameters: {},
    resolution: { model: MODEL, provenance: 'override' },
    fallback: { policy: 'none', entries: [] },
    skills: [],
    knowledge: [],
    outputContract: OUTPUT_CONTRACT,
    tags: ['release-notes', 'docs'],
    domains: ['engineering'],
    precedence: { order: PRECEDENCE_ORDER, effectiveLayer: 'agent' },
    sourceConfigHash: 'b'.repeat(64),
  };
}

describe('agent factory evaluation', () => {
  it('passes a candidate with deterministic fixture evidence and stores its scorecard', async () => {
    const { dataDir, sandboxRoot } = makeCase('pass');
    const { factory, engine } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
    });

    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    });

    expect(record.result).toBe('pass');
    expect(record.status).toBe('eligible');
    expect(record.saved).toBe(false);
    expect(record.evaluated).toBe(true);
    expect(record.stage).toBe('complete');
    expect(record.evidence.deterministic).toBe(true);
    expect(record.evidence.providerCalls).toBe(0);
    expect(record.evidence.session).toMatchObject({
      selectionAgent: 'release-notes-writer',
      selectionModel: { providerID: 'fixture', modelID: 'deterministic' },
      promptedByEvaluator: false,
    });
    expect(record.evidence.cases).toHaveLength(1);
    expect(record.evidence.cases[0].status).toBe('pass');
    expect(record.evidence.cases[0].checks.every((check) => check.status === 'pass')).toBe(true);
    expect(record.evidence.acceptanceCriteria).toEqual([
      {
        criterion: 'every claim cites its evidence',
        status: 'pass',
        coveredBy: ['fixture:happy-path:evidence'],
      },
    ]);
    expect(record.scorecard.checks).toEqual({ total: 6, passed: 6, failed: 0 });
    expect(record.scorecard.score).toBe(1);
    expect(record.scorecard.key).toMatchObject({
      agentId: definitionIdForAgentName('release-notes-writer'),
      version: 1,
      model: MODEL,
      sourceRevision: record.candidate.snapshot.contentHash,
    });
    expect(record.candidate.snapshot.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(record.evidence.sandbox.cleaned).toBe(true);
    expect(fs.existsSync(record.evidence.sandbox.root)).toBe(false);

    const creates = engine.calls.filter((call) => call.op === 'create');
    expect(creates).toHaveLength(1);
    expect(creates[0].input.agent).toBe('release-notes-writer');
    expect(creates[0].input.model).toEqual({ providerID: 'fixture', id: 'deterministic' });
    expect(creates[0].input.parentID).toBe('ses_parent');
    expect(creates[0].profile.OPENCODE_CONFIG_DIR).toContain(record.evidence.sandbox.profile);
    expect(engine.calls.some((call) => call.op === 'prompt')).toBe(false);

    const stored = await factory.recordStore.read(record.evaluationId);
    expect(stored).toEqual(record);
    expect(stored.persistence.status).toBe('stored');
    expect(await factory.recordStore.latestForKey(record.scorecard.key)).toEqual(record);
  });

  it('fails an unmet output contract as a draft and never saves the candidate', async () => {
    const { dataDir, sandboxRoot } = makeCase('contract-fail');
    const { factory } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
    });

    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [failingFixture()],
      parentSessionID: 'ses_parent',
    });

    expect(record.result).toBe('fail');
    expect(record.status).toBe('draft');
    expect(record.saved).toBe(false);
    expect(record.evaluated).toBe(true);
    expect(record.findings.some((finding) => finding.code === 'output_contract_failed')).toBe(true);
    expect(record.findings.some((finding) => finding.code === 'acceptance_criterion_unverified')).toBe(true);
    expect(record.evidence.cases[0].status).toBe('fail');
    expect(record.evidence.cases[0].checks.some((check) => (
      check.checkId === 'contract:missing-evidence:section:Evidence' && check.status === 'fail'
    ))).toBe(true);
    expect(record.scorecard.checks.failed).toBeGreaterThan(0);
    expect(fs.existsSync(record.evidence.sandbox.root)).toBe(false);
  });

  it('rejects a duplicate name before creating a sandbox or session', async () => {
    const { dataDir, sandboxRoot } = makeCase('duplicate');
    const existing = definition('qa-reviewer', {
      displayName: 'QA Reviewer',
      description: 'Reviews changes against acceptance criteria and cites test evidence.',
      tags: ['qa', 'review'],
      domains: ['testing'],
    });
    const library = fakeLibrary(
      [existing],
      new Map([[existing.id, snapshot({
        instructions: 'Review changes against acceptance criteria and cite test evidence.',
        tags: ['qa', 'review'],
        domains: ['testing'],
      })]]),
    );
    const { factory, engine } = makeFactory({ dataDir, sandboxRoot, library });

    const record = await factory.evaluate({
      definition: candidate({
        agentName: 'qa-reviewer',
        displayName: 'QA Reviewer',
        description: 'Reviews changes against acceptance criteria and cites test evidence.',
        role: 'reviewer',
        instructions: 'Review changes against acceptance criteria and cite test evidence.',
        tags: ['qa', 'review'],
        domains: ['testing'],
      }),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    });

    expect(record.result).toBe('fail');
    expect(record.stage).toBe('duplicate');
    expect(record.evaluated).toBe(false);
    expect(record.evidence.duplicateCheck).toMatchObject({
      rejected: true,
      reason: 'agent_name_exists',
      matchedAgentName: 'qa-reviewer',
    });
    expect(record.evidence.session).toBeNull();
    expect(record.evidence.sandbox).toBeNull();
    expect(engine.calls).toHaveLength(0);
  });

  it('rejects an unpinned snapshot before creating a sandbox or session', async () => {
    const { dataDir, sandboxRoot } = makeCase('unpinned');
    const { factory, engine } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
    });

    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
      snapshot: snapshotBody(),
    });

    expect(record.result).toBe('fail');
    expect(record.stage).toBe('validation');
    expect(record.evaluated).toBe(false);
    expect(record.findings.some((finding) => finding.code === 'invalid_candidate_snapshot')).toBe(true);
    expect(record.evidence.session).toBeNull();
    expect(record.evidence.sandbox).toBeNull();
    expect(engine.calls).toHaveLength(0);
  });

  it('accepts a matching pinned snapshot and keeps its identity', async () => {
    const { dataDir, sandboxRoot } = makeCase('pinned-snapshot');
    const { factory } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
    });
    const definition = candidate();
    const snapshot = createAgentDefinitionSnapshot({
      version: 1,
      snapshotId: 'snap_pinned_1',
      definitionId: definitionIdForAgentName(definition.agentName),
      definitionVersion: 1,
      agentName: definition.agentName,
      immutable: true,
      capturedAt: NOW,
      instructions: definition.instructions,
      model: { providerID: 'fixture', modelID: 'deterministic' },
      parameters: {},
      resolution: { model: MODEL, provenance: 'override' },
      fallback: { policy: 'none', entries: [] },
      skills: [],
      knowledge: [],
      outputContract: OUTPUT_CONTRACT,
      tags: ['docs', 'release-notes'],
      domains: ['engineering'],
      precedence: { order: PRECEDENCE_ORDER, effectiveLayer: 'agent' },
      sourceConfigHash: snapshotContentHash({
        instructions: definition.instructions,
        model: MODEL,
        parameters: {},
        outputContract: OUTPUT_CONTRACT,
        tags: ['docs', 'release-notes'],
        domains: ['engineering'],
        skills: [],
        knowledge: [],
      }),
    });

    const record = await factory.evaluate({
      definition,
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
      snapshot,
    });

    expect(record.result).toBe('pass');
    expect(record.candidate.snapshot.snapshotId).toBe('snap_pinned_1');
    expect(record.candidate.snapshotHash).toBe(snapshot.contentHash);
    expect(record.scorecard.key.sourceRevision).toBe(snapshot.contentHash);
  });

  it('rejects a snapshot that does not match the proposed definition', async () => {
    const { dataDir, sandboxRoot } = makeCase('snapshot-mismatch');
    const { factory, engine } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
    });
    const snapshot = createAgentDefinitionSnapshot(snapshotBody({ instructions: 'A different prompt.' }));

    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
      snapshot,
    });

    expect(record.result).toBe('fail');
    expect(record.stage).toBe('validation');
    expect(record.findings.some((finding) => finding.code === 'candidate_snapshot_mismatch')).toBe(true);
    expect(record.evidence.session).toBeNull();
    expect(engine.calls).toHaveLength(0);
  });

  it('records the explicit fallback policy and passes the first fallback to the factory', async () => {
    const { dataDir, sandboxRoot } = makeCase('fallback');
    const { factory } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
      engine: fakeEngine({ forceModel: { providerID: 'fixture', id: 'backup', variant: 'v2' } }),
    });

    const record = await factory.evaluate({
      definition: candidate({ fallbackModels: ['fixture/backup#v2'] }),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    });

    expect(record.result).toBe('pass');
    expect(record.candidate.fallback).toEqual({
      policy: 'explicit',
      entries: [{ model: 'fixture/backup#v2', provenance: 'provider-fallback', variant: 'v2' }],
    });
    expect(record.candidate.snapshot.fallback).toEqual(record.candidate.fallback);
    expect(record.evidence.session.fallbackUsed).toBe(true);
    expect(record.evidence.session.selectionModel).toEqual({
      providerID: 'fixture',
      modelID: 'backup',
      variant: 'v2',
    });
  });

  it('rejects an unresolved model with a clear reason before creating a sandbox', async () => {
    const { dataDir, sandboxRoot } = makeCase('no-model');
    const { factory, engine } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
    });
    const definition = candidate();
    delete definition.model;

    const record = await factory.evaluate({
      definition,
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    });

    expect(record.result).toBe('fail');
    expect(record.stage).toBe('model');
    expect(record.evaluated).toBe(false);
    expect(record.findings).toEqual([
      expect.objectContaining({ code: 'agent_model_unresolved', severity: 'error' }),
    ]);
    expect(record.evidence.session).toBeNull();
    expect(record.evidence.sandbox).toBeNull();
    expect(engine.calls).toHaveLength(0);
  });

  it('records an unavailable probed model as a draft before creating a sandbox', async () => {
    const { dataDir, sandboxRoot } = makeCase('model-unavailable');
    const { factory, engine } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
      probeModel: async () => ({ available: false, reason: 'provider is not connected' }),
    });

    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    });

    expect(record.result).toBe('fail');
    expect(record.stage).toBe('model');
    expect(record.findings.some((finding) => finding.code === 'agent_model_unavailable')).toBe(true);
    expect(record.evidence.availability).toMatchObject({ checked: true, available: false });
    expect(record.evidence.sandbox).toBeNull();
    expect(engine.calls).toHaveLength(0);
  });

  it('rejects a fixture corpus over the turn cap before creating a session', async () => {
    const { dataDir, sandboxRoot } = makeCase('turn-cap');
    const { factory, engine } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
    });

    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [fixture(), fixture({ id: 'second' })],
      parentSessionID: 'ses_parent',
      caps: { maxTurns: 1 },
    });

    expect(record.result).toBe('fail');
    expect(record.stage).toBe('budget');
    expect(record.budget.exceeded).toBe(false);
    expect(record.findings.some((finding) => finding.code === 'evaluation_turn_budget_exceeded')).toBe(true);
    expect(record.evidence.session).toBeNull();
    expect(engine.calls).toHaveLength(0);
  });

  it('stops on the token cap and keeps the skipped case as evidence', async () => {
    const { dataDir, sandboxRoot } = makeCase('token-cap');
    const { factory, engine } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
    });

    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [fixture({ output: { text: '## Summary\n\n1.2.0\n\n## Evidence\n\n- commit abc\n', tokens: 10 } })],
      parentSessionID: 'ses_parent',
      caps: { maxTokens: 5 },
    });

    expect(record.result).toBe('fail');
    expect(record.stage).toBe('budget');
    expect(record.budget.exceeded).toBe(true);
    expect(record.budget.tokensUsed).toBe(10);
    expect(record.evidence.cases).toHaveLength(1);
    expect(record.evidence.cases[0]).toMatchObject({ caseId: 'happy-path', status: 'skipped', tokens: 10 });
    expect(record.findings.some((finding) => finding.code === 'evaluation_token_budget_exceeded')).toBe(true);
    expect(engine.calls.filter((call) => call.op === 'create')).toHaveLength(1);
    expect(engine.calls.some((call) => call.op === 'prompt')).toBe(false);
  });

  it('exits on the deadline between bounded steps', async () => {
    const { dataDir, sandboxRoot } = makeCase('deadline');
    let tick = 0;
    const now = () => {
      tick += 1;
      return NOW + (tick * 1_000);
    };
    const { factory, engine } = makeFactory({
      dataDir,
      sandboxRoot,
      library: fakeLibrary([]),
      now,
    });

    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
      caps: { deadlineMs: 1 },
    });

    expect(record.result).toBe('fail');
    expect(record.stage).toBe('budget');
    expect(record.budget.exceeded).toBe(true);
    expect(record.findings.some((finding) => finding.code === 'evaluation_deadline_exceeded')).toBe(true);
    expect(record.evidence.session).toBeNull();
    expect(engine.calls).toHaveLength(0);
  });

  it('keeps evaluations in separate profiles and removes only the sandbox it owns', async () => {
    const { dataDir, sandboxRoot } = makeCase('isolation');
    const unrelated = path.join(sandboxRoot, 'unrelated');
    fs.mkdirSync(unrelated, { recursive: true });
    fs.writeFileSync(path.join(unrelated, 'keep.txt'), 'keep');

    const roots = [];
    const runner = async ({ sandbox, fixture: current }) => {
      roots.push(sandbox.root);
      if (roots.length > 1) {
        const foreignMarker = path.join(sandbox.root, 'first.txt');
        expect(fs.existsSync(foreignMarker)).toBe(false);
      }
      fs.writeFileSync(path.join(sandbox.root, roots.length === 1 ? 'first.txt' : 'second.txt'), 'owned');
      return current.output;
    };

    const first = makeFactory({
      dataDir: path.join(dataDir, 'first'),
      sandboxRoot,
      library: fakeLibrary([]),
      evaluationId: 'eval_iso_1',
      snapshotId: 'snap_iso_1',
      runFixture: runner,
    }).factory;
    const second = makeFactory({
      dataDir: path.join(dataDir, 'second'),
      sandboxRoot,
      library: fakeLibrary([]),
      evaluationId: 'eval_iso_2',
      snapshotId: 'snap_iso_2',
      runFixture: runner,
    }).factory;

    const firstRecord = await first.evaluate({
      definition: candidate(),
      fixtures: [fixture({ id: 'one' })],
      parentSessionID: 'ses_parent',
    });
    expect(roots).toHaveLength(1);
    const firstRoot = roots[0];
    expect(firstRoot).not.toBe(unrelated);
    expect(fs.existsSync(firstRoot)).toBe(false);
    expect(fs.existsSync(path.join(unrelated, 'keep.txt'))).toBe(true);

    const secondRecord = await second.evaluate({
      definition: candidate(),
      fixtures: [fixture({ id: 'two' })],
      parentSessionID: 'ses_parent',
    });
    expect(roots).toHaveLength(2);
    const secondRoot = roots[1];
    expect(secondRoot).not.toBe(firstRoot);
    expect(fs.existsSync(secondRoot)).toBe(false);
    expect(fs.existsSync(unrelated)).toBe(true);
    expect(firstRecord.evidence.sandbox.cleaned).toBe(true);
    expect(secondRecord.evidence.sandbox.cleaned).toBe(true);
  });

  it('does not mutate the real library index or snapshot store', async () => {
    const { dataDir, sandboxRoot } = makeCase('real-library');
    const projectDirectory = path.join(path.dirname(dataDir), 'project');
    fs.mkdirSync(projectDirectory, { recursive: true });
    const library = createAgentLibrary({
      dataDir,
      projectDirectory,
      builtinAgentNames: [],
      resolveDefaultModel: () => MODEL,
    });
    await library.createDefinition({
      agentName: 'qa-reviewer',
      displayName: 'QA Reviewer',
      description: 'Reviews changes against acceptance criteria and cites test evidence.',
      config: {
        description: 'Reviews changes against acceptance criteria and cites test evidence.',
        system: 'Review changes against acceptance criteria and cite test evidence.',
        model: MODEL,
        request: { body: { temperature: 0.1 } },
      },
      tags: ['qa', 'review'],
      domains: ['testing'],
      outputContract: OUTPUT_CONTRACT,
      lifecycle: 'active',
    });

    const indexBefore = fs.readFileSync(library.indexPath, 'utf8');
    const snapshotRoot = path.join(dataDir, 'agent-library', 'snapshots');
    const snapshotsBefore = listFiles(snapshotRoot);
    const definitionsBefore = (await library.listDefinitionsReadOnly()).map((entry) => entry.agentName);

    const { factory } = makeFactory({ dataDir, sandboxRoot, library });
    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    });

    const failingFactory = makeFactory({
      dataDir,
      sandboxRoot,
      library,
      evaluationId: 'eval_real_fail',
      snapshotId: 'snap_real_fail',
    }).factory;
    const failedRecord = await failingFactory.evaluate({
      definition: candidate(),
      fixtures: [failingFixture()],
      parentSessionID: 'ses_parent',
    });

    const indexAfter = fs.readFileSync(library.indexPath, 'utf8');
    expect(indexAfter).toBe(indexBefore);
    expect(listFiles(snapshotRoot)).toEqual(snapshotsBefore);
    expect((await library.listDefinitionsReadOnly()).map((entry) => entry.agentName)).toEqual(definitionsBefore);
    expect(definitionsBefore).toEqual(['qa-reviewer']);
    expect(record.result).toBe('pass');
    expect(record.saved).toBe(false);
    expect(failedRecord.result).toBe('fail');
    expect(failedRecord.status).toBe('draft');
    expect(failedRecord.saved).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'agent-factory', 'evaluations', `${record.evaluationId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'agent-factory', 'evaluations', `${failedRecord.evaluationId}.json`))).toBe(true);
  });

  it('records a canonical-factory rejection as a draft and cleans the sandbox', async () => {
    const { dataDir, sandboxRoot } = makeCase('session-reject');
    const engine = fakeEngine({ forceAgent: 'explore' });
    const { factory } = makeFactory({ dataDir, sandboxRoot, library: fakeLibrary([]), engine });

    const record = await factory.evaluate({
      definition: candidate(),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    });

    expect(record.result).toBe('fail');
    expect(record.status).toBe('draft');
    expect(record.stage).toBe('session');
    expect(record.evaluated).toBe(false);
    expect(record.findings.some((finding) => finding.code === 'agent_not_applied')).toBe(true);
    expect(record.evidence.session).toBeNull();
    expect(record.evidence.sandbox.cleaned).toBe(true);
    expect(fs.existsSync(record.evidence.sandbox.root)).toBe(false);
    expect(engine.calls.filter((call) => call.op === 'create')).toHaveLength(1);
  });

  it('is deterministic for the same candidate and fixtures', async () => {
    const firstCase = makeCase('deterministic-a');
    const secondCase = makeCase('deterministic-b');
    const first = makeFactory({
      dataDir: firstCase.dataDir,
      sandboxRoot: firstCase.sandboxRoot,
      library: fakeLibrary([]),
    }).factory;
    const second = makeFactory({
      dataDir: secondCase.dataDir,
      sandboxRoot: secondCase.sandboxRoot,
      library: fakeLibrary([]),
    }).factory;

    const firstRecord = await first.evaluate({
      definition: candidate(),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    });
    const secondRecord = await second.evaluate({
      definition: candidate(),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    });

    expect(firstRecord.scorecard).toEqual(secondRecord.scorecard);
    expect(firstRecord.evidence.cases).toEqual(secondRecord.evidence.cases);
    expect(firstRecord.findings).toEqual(secondRecord.findings);
    expect(firstRecord.evidence.acceptanceCriteria).toEqual(secondRecord.evidence.acceptanceCriteria);
    expect(firstRecord.candidate.snapshot.contentHash).toBe(secondRecord.candidate.snapshot.contentHash);
    expect(firstRecord.candidate.snapshot.snapshotId).toBe(secondRecord.candidate.snapshot.snapshotId);
  });

  it('rejects an unsafe candidate name as an invalid request', async () => {
    const { dataDir, sandboxRoot } = makeCase('unsafe-name');
    const { factory } = makeFactory({ dataDir, sandboxRoot, library: fakeLibrary([]) });

    await expect(factory.evaluate({
      definition: candidate({ agentName: '../escape' }),
      fixtures: [fixture()],
      parentSessionID: 'ses_parent',
    })).rejects.toBeInstanceOf(AgentFactoryError);
  });

  it('keeps the record store separate from the library store', async () => {
    const { dataDir } = makeCase('record-store');
    const store = createEvaluationRecordStore({ dataDir });
    expect(store.rootDir).toBe(path.join(dataDir, 'agent-factory', 'evaluations'));
    expect(AGENT_FACTORY_ERROR_CODES.recordNotFound).toBe('evaluation_record_not_found');
    await expect(store.read('eval_missing')).rejects.toMatchObject({
      code: AGENT_FACTORY_ERROR_CODES.recordNotFound,
    });
  });
});
