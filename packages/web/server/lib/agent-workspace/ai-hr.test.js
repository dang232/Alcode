import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

// The agent-config path constants freeze when that module loads, so point the
// user layer at a scratch directory before importing the real library and
// routes. Discovery itself must not write; the library is initialized once as
// an explicit setup step, exactly like normal application use.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-agent-hr-'));
process.env.OPENCODE_CONFIG_DIR = path.join(root, 'opencode');
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
delete process.env.OPENCODE_CONFIG;

const { createAgentLibrary } = await import('./library.js');
const {
  AI_HR_AGENT_NAME,
  AI_HR_ERROR_CODES,
  AgentHrError,
  createAiHrService,
  discoverAgentCapability,
} = await import('./ai-hr.js');
const { registerAgentLibraryRoutes } = await import('./routes.js');
const {
  NATIVE_STATIC_AGENT_KEYS,
  OMO_NATIVE_AGENT_CONFIG,
  OMO_NATIVE_CATALOG_ITEMS,
  OMO_NATIVE_CATALOG_VERSION,
} = await import('../agents/omo-native-catalog.bundle.js');

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
});

const SONNET = { providerID: 'anthropic', id: 'claude-sonnet-4-5' };

let caseNumber = 0;

function makeCase() {
  caseNumber += 1;
  const directory = path.join(root, `case-${caseNumber}`);
  const dataDir = path.join(directory, 'data');
  const projectDirectory = path.join(directory, 'project');
  fs.mkdirSync(projectDirectory, { recursive: true });
  return { dataDir, projectDirectory };
}

const outputContract = {
  format: 'markdown',
  requiredSections: ['findings'],
  requiredArtifacts: [],
  acceptanceCriteria: ['every finding cites evidence'],
};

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
    outputContract,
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
    outputContract,
    ...overrides,
  };
}

function fakeLibrary(definitions, snapshots) {
  return {
    listDefinitionsReadOnly: async () => definitions,
    getDefinition: async (idOrName) => {
      const found = definitions.find((entry) => entry.id === idOrName || entry.agentName === idOrName);
      if (found === undefined) throw new Error('definition not found');
      return found;
    },
    getSnapshot: async (definitionId) => {
      const found = snapshots.get(definitionId);
      if (found === undefined) throw new Error('snapshot not found');
      return found;
    },
  };
}

function qaPool() {
  const qaReviewer = definition('qa-reviewer', {
    displayName: 'QA Reviewer',
    description: 'Reviews a change against acceptance criteria and cites evidence.',
    tags: ['qa', 'review'],
    domains: ['testing'],
    evaluationStatus: 'passed',
  });
  const marketingWriter = definition('marketing-writer', {
    displayName: 'Marketing Writer',
    description: 'Writes launch copy and campaign content.',
    tags: ['marketing', 'copywriting'],
    domains: ['marketing'],
  });
  const snapshots = new Map([
    [qaReviewer.id, snapshot({
      instructions: 'You are a QA reviewer. Check every acceptance criterion and cite test evidence.',
      skills: [{ id: 'code-review', version: '1' }],
      tags: ['qa', 'review'],
      domains: ['testing'],
    })],
    [marketingWriter.id, snapshot({
      instructions: 'You are a marketing writer focused on launch campaigns.',
      skills: [{ id: 'copywriting', version: '1' }],
      tags: ['marketing'],
      domains: ['marketing'],
    })],
  ]);
  return fakeLibrary([qaReviewer, marketingWriter], snapshots);
}

function realLibrary() {
  const { dataDir, projectDirectory } = makeCase();
  const library = createAgentLibrary({
    dataDir,
    projectDirectory,
    builtinAgentNames: [AI_HR_AGENT_NAME],
  });
  return { library, projectDirectory };
}

function fakeSessionClient() {
  const childRecords = new Map();
  const calls = [];
  const openCodeSessionClient = async ({ directory }) => ({
    session: {
      get: async ({ sessionID }) => {
        calls.push({ op: 'get', sessionID, directory });
        if (sessionID === 'ses_parent_1') {
          return { id: 'ses_parent_1', agent: 'parent-agent', model: SONNET };
        }
        const record = childRecords.get(sessionID);
        if (record === undefined) throw new Error('session not found');
        return record;
      },
      create: async (input) => {
        calls.push({ op: 'create', input, directory });
        const id = 'ses_ai_hr_1';
        childRecords.set(id, {
          id,
          parentID: input.parentID,
          agent: input.agent,
          model: input.model,
        });
        return { id };
      },
    },
    message: {
      list: async () => ({ data: [] }),
    },
  });
  return { openCodeSessionClient, calls };
}

describe('AI HR capability discovery', () => {
  it('reuses an existing suitable agent and is deterministic for the same library', async () => {
    const service = createAiHrService({ library: qaPool() });
    const requestBody = {
      role: 'QA reviewer',
      tags: ['qa'],
      domains: ['testing'],
      outputContract: { format: 'markdown', requiredSections: ['findings'] },
    };

    const first = await service.search(requestBody);
    const second = await service.search(requestBody);

    expect(second).toEqual(first);
    expect(first.decision).toBe('reuse');
    expect(first.reason).toBe('capable_agent_exists');
    expect(first.candidate).toMatchObject({
      agentName: 'qa-reviewer',
      scope: 'personal',
      lifecycle: 'active',
      evaluationStatus: 'passed',
      snapshotAvailable: true,
    });
    expect(first.gap).toBeNull();
    expect(first.duplicateCheck).toBeNull();
  });

  it('returns add-instance for a capable but overloaded agent', async () => {
    const service = createAiHrService({ library: qaPool() });

    const result = await service.search({
      role: 'QA reviewer',
      tags: ['qa'],
      overloaded: true,
    });

    expect(result.decision).toBe('add-instance');
    expect(result.reason).toBe('capable_agent_overloaded');
    expect(result.candidate.agentName).toBe('qa-reviewer');
  });

  it('rejects a near-duplicate proposal with a reason instead of proposing a gap', async () => {
    const service = createAiHrService({ library: qaPool() });

    const result = await service.search({
      role: 'QA reviewer',
      proposal: {
        agentName: 'qa-reviewer-copy',
        role: 'QA reviewer',
        tags: ['qa'],
        domains: ['testing'],
        outputContract,
      },
    });

    expect(result.decision).toBe('reuse');
    expect(result.reason).toBe('near_duplicate');
    expect(result.duplicateCheck).toMatchObject({
      rejected: true,
      reason: 'near_duplicate',
      matchedAgentName: 'qa-reviewer',
    });
    expect(result.gap).toBeNull();
  });

  it('rejects a proposal that reuses an existing agent name', async () => {
    const service = createAiHrService({ library: qaPool() });

    const result = await service.search({
      role: 'QA reviewer',
      proposal: { agentName: 'qa-reviewer', role: 'QA reviewer' },
    });

    expect(result.decision).toBe('reuse');
    expect(result.reason).toBe('agent_name_exists');
    expect(result.duplicateCheck).toMatchObject({
      rejected: true,
      reason: 'agent_name_exists',
      matchedAgentName: 'qa-reviewer',
    });
  });

  it('produces one gap record for a genuinely missing capability', async () => {
    const service = createAiHrService({ library: qaPool() });

    const result = await service.search({
      role: 'Kubernetes reliability engineer',
      tags: ['kubernetes'],
      domains: ['infrastructure'],
    });

    expect(result.decision).toBe('gap');
    expect(result.reason).toBe('missing_coverage');
    expect(result.candidate).toBeNull();
    expect(result.gap).toMatchObject({
      reason: 'missing_coverage',
      required: {
        tags: ['kubernetes'],
        domains: ['infrastructure'],
      },
    });
    expect(result.gap.missing).toEqual(expect.arrayContaining([
      'tag:kubernetes',
      'domain:infrastructure',
    ]));
    expect(Array.isArray(result.gap)).toBe(false);
  });

  it('handles an empty library without inventing a candidate', async () => {
    const service = createAiHrService({ library: fakeLibrary([], new Map()) });

    const result = await service.search({ role: 'market researcher' });

    expect(result.decision).toBe('gap');
    expect(result.reason).toBe('empty_library');
    expect(result.candidates).toEqual([]);
    expect(result.gap).toMatchObject({ reason: 'empty_library', candidateCount: 0 });
  });

  it('requires at least one capability facet', async () => {
    const service = createAiHrService({ library: qaPool() });

    await expect(service.search({})).rejects.toMatchObject({
      code: AI_HR_ERROR_CODES.emptyCapabilityRequest,
    });
    await expect(service.search({})).rejects.toBeInstanceOf(AgentHrError);
  });

  it('never writes the registry index during discovery', async () => {
    const { library } = realLibrary();
    await library.initialize();
    const before = fs.readFileSync(library.indexPath, 'utf8');
    const service = createAiHrService({ library });

    const result = await service.search({
      role: 'agent talent manager',
      tags: ['builtin'],
      includeSelf: true,
    });

    expect(result.decision).toBe('reuse');
    expect(result.candidate.agentName).toBe(AI_HR_AGENT_NAME);
    expect(fs.readFileSync(library.indexPath, 'utf8')).toBe(before);
  });

  it('ships AI HR as a first-class built-in native catalog identity', () => {
    expect(OMO_NATIVE_CATALOG_VERSION).toBe(5);
    expect(NATIVE_STATIC_AGENT_KEYS).toContain(AI_HR_AGENT_NAME);
    expect(OMO_NATIVE_CATALOG_ITEMS.find((item) => item.id === AI_HR_AGENT_NAME)).toMatchObject({
      kind: 'agent',
      edition: 'opencode',
      mode: 'subagent',
    });
    expect(OMO_NATIVE_AGENT_CONFIG[AI_HR_AGENT_NAME]).toMatchObject({ mode: 'subagent' });
    expect(OMO_NATIVE_AGENT_CONFIG[AI_HR_AGENT_NAME].prompt).toContain('AI HR');
  });
});

describe('AI HR native session', () => {
  it('creates a visible AI HR session through the canonical factory', async () => {
    const { library, projectDirectory } = realLibrary();
    const fake = fakeSessionClient();
    const service = createAiHrService({
      library,
      openCodeSessionClient: fake.openCodeSessionClient,
      workspaceDirectory: projectDirectory,
    });

    const created = await service.openSession({ parentSessionID: 'ses_parent_1' });
    const definition = await library.getDefinition(AI_HR_AGENT_NAME);
    const createCall = fake.calls.find((call) => call.op === 'create');

    expect(created).toMatchObject({
      sessionID: 'ses_ai_hr_1',
      parentID: 'ses_parent_1',
      selectionAgent: AI_HR_AGENT_NAME,
      visible: true,
      definition: {
        definitionId: definition.id,
        snapshotId: definition.currentSnapshotId,
        snapshotHash: definition.currentSnapshotHash,
      },
    });
    expect(createCall.input).toMatchObject({
      agent: AI_HR_AGENT_NAME,
      parentID: 'ses_parent_1',
    });
    expect(createCall.input.location).toEqual({ directory: projectDirectory });
    expect(fake.calls.some((call) => call.op === 'prompt')).toBe(false);
  });

  it('keeps discovery read-only while the session path can initialize the built-in', async () => {
    const { library } = realLibrary();
    const service = createAiHrService({ library });
    const beforeIndex = fs.existsSync(library.indexPath);

    await service.search({ role: 'agent talent manager', includeSelf: true });
    expect(fs.existsSync(library.indexPath)).toBe(beforeIndex);

    await library.getDefinition(AI_HR_AGENT_NAME);
    expect(fs.existsSync(library.indexPath)).toBe(true);
  });
});

describe('AI HR routes', () => {
  it('serves discovery and the visible session behind the library mount point', async () => {
    const { library, projectDirectory } = realLibrary();
    const fake = fakeSessionClient();
    const service = createAiHrService({
      library,
      openCodeSessionClient: fake.openCodeSessionClient,
      workspaceDirectory: projectDirectory,
    });
    const app = express();
    registerAgentLibraryRoutes(app, {
      resolveOptionalProjectDirectory: async () => ({ directory: projectDirectory, error: null }),
      getLibrary: () => library,
      getAiHr: () => service,
    });

    await library.initialize();
    const discovery = await request(app)
      .post('/api/agent-hr/discovery')
      .send({ request: { role: 'agent talent manager', includeSelf: true } });

    expect(discovery.status).toBe(200);
    expect(discovery.body).toMatchObject({
      decision: 'reuse',
      candidate: { agentName: AI_HR_AGENT_NAME },
    });

    const session = await request(app)
      .post('/api/agent-hr/sessions')
      .send({ parentSessionID: 'ses_parent_1' });

    expect(session.status).toBe(201);
    expect(session.body).toMatchObject({
      sessionID: 'ses_ai_hr_1',
      selectionAgent: AI_HR_AGENT_NAME,
      visible: true,
    });
  });
});
