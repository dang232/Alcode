import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

// The agent-config path constants freeze when that module loads, so point the
// user layer at a scratch directory before importing the real library and
// routes. The tests then exercise the production modules, not a fake store.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-agent-library-routes-'));
process.env.OPENCODE_CONFIG_DIR = path.join(root, 'opencode');
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
delete process.env.OPENCODE_CONFIG;

const { createAgentLibrary } = await import('./library.js');
const { registerAgentLibraryRoutes } = await import('./routes.js');
const { registerAuthAndAccessRoutes } = await import('../opencode/core-routes.js');
const { createAgent, getAgentConfig } = await import('../opencode/agents.js');

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
});

// A built-in override is a user-level `sisyphus.md`; remove it so one test's
// customization does not become the next test's catalog answer.
afterEach(() => {
  fs.rmSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'agents', 'sisyphus.md'), { force: true });
  fs.rmSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'opencode.json'), { force: true });
  fs.rmSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'prompts'), { recursive: true, force: true });
});

let caseNumber = 0;

function makeCase({ authorize = () => true } = {}) {
  caseNumber += 1;
  const directory = path.join(root, `case-${caseNumber}`);
  const dataDir = path.join(directory, 'data');
  const projectDirectory = path.join(directory, 'project');
  fs.mkdirSync(projectDirectory, { recursive: true });

  const library = createAgentLibrary({
    dataDir,
    projectDirectory,
    builtinAgentNames: ['sisyphus'],
    resolveDefaultModel: () => 'anthropic/default-model',
  });

  const app = express();
  registerAuthAndAccessRoutes(app, {
    express,
    tunnelAuthController: {
      classifyRequestScope: () => 'local',
      requireTunnelSession: (_req, res) => res.status(401).json({ error: 'Unauthorized' }),
    },
    uiAuthController: {
      requireAuth: (_req, res, next) => (authorize() ? next() : res.status(401).json({ error: 'Unauthorized' })),
    },
    readSettingsFromDiskMigrated: async () => ({}),
    normalizeTunnelSessionTtlMs: (value) => value,
  });
  // Registered after the guard, exactly as production does in
  // feature-routes-runtime. The route module adds no auth check.
  registerAgentLibraryRoutes(app, {
    resolveOptionalProjectDirectory: async () => ({ directory: projectDirectory, error: null }),
    getLibrary: () => library,
  });

  return { app, library, projectDirectory, dataDir };
}

const agentConfig = (system, overrides = {}) => ({
  system,
  model: 'anthropic/claude-test',
  request: { body: { temperature: 0.2 } },
  ...overrides,
});

const expectNoStack = (response) => {
  expect(response.body.stack).toBeUndefined();
  expect(response.text).not.toMatch(/\n\s+at .+:\d+:\d+/);
};

const snapshotPath = (definition) => (
  `/api/agent-library/definitions/${definition.id}/snapshots`
);

describe('agent library routes', () => {
  it('lists built-ins read-only with their current snapshot id and hash', async () => {
    const { app } = makeCase();

    const response = await request(app).get('/api/agent-library/definitions');

    expect(response.status).toBe(200);
    const builtin = response.body.definitions.find((entry) => entry.agentName === 'sisyphus');
    expect(builtin).toMatchObject({
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      isBuiltIn: true,
      readOnly: true,
    });
    expect(builtin.id).toMatch(/^def_[a-f0-9]{24}$/);
    expect(builtin.currentSnapshotId).toMatch(/^snap_/);
    expect(builtin.currentSnapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(Number.isInteger(builtin.createdAt)).toBe(true);
    expect(Number.isInteger(builtin.updatedAt)).toBe(true);
  });

  it('creates a definition, returns its snapshot, and reads that snapshot back exactly', async () => {
    const { app } = makeCase();

    const created = await request(app)
      .post('/api/agent-library/definitions')
      .send({
        agentName: 'route-reviewer',
        displayName: 'Route Reviewer',
        description: 'Checks route behavior.',
        config: agentConfig('review the route contract'),
        tags: ['review', 'qa'],
        domains: ['testing'],
        outputContract: {
          format: 'markdown',
          requiredSections: ['findings'],
          acceptanceCriteria: ['cite evidence'],
        },
      });

    expect(created.status).toBe(201);
    const definition = created.body.definition;
    expect(definition).toMatchObject({
      agentName: 'route-reviewer',
      displayName: 'Route Reviewer',
      scope: 'personal',
      lifecycle: 'active',
      definitionVersion: 1,
      isBuiltIn: false,
      readOnly: false,
      tags: ['review', 'qa'],
      domains: ['testing'],
    });
    expect(definition.currentSnapshotHash).toMatch(/^[a-f0-9]{64}$/);

    const snapshot = await request(app)
      .get(`${snapshotPath(definition)}/${definition.currentSnapshotId}`);

    expect(snapshot.status).toBe(200);
    expect(snapshot.body.snapshot).toMatchObject({
      snapshotId: definition.currentSnapshotId,
      definitionId: definition.id,
      definitionVersion: 1,
      contentHash: definition.currentSnapshotHash,
      instructions: 'review the route contract',
      model: { providerID: 'anthropic', modelID: 'claude-test' },
    });
  });

  it('rejects a built-in direct edit with 409 read-only and writes nothing', async () => {
    const { app, projectDirectory } = makeCase();

    const before = await request(app).get('/api/agent-library/definitions/sisyphus');
    const historyBefore = await request(app).get(snapshotPath(before.body.definition));

    const edited = await request(app)
      .patch('/api/agent-library/definitions/sisyphus')
      .send({ config: { system: 'hacked built-in' } });

    expect(edited.status).toBe(409);
    expect(edited.body.code).toBe('builtin_read_only');
    expect(edited.body.error).toMatch(/read-only/);
    expectNoStack(edited);

    const after = await request(app).get('/api/agent-library/definitions/sisyphus');
    const historyAfter = await request(app).get(snapshotPath(before.body.definition));
    expect(after.body.definition.currentSnapshotHash).toBe(before.body.definition.currentSnapshotHash);
    expect(historyAfter.body.snapshots).toHaveLength(historyBefore.body.snapshots.length);
    expect(getAgentConfig('sisyphus', projectDirectory).source).toBe('catalog');
  });

  it('creates an explicit user override for a built-in', async () => {
    const { app, projectDirectory } = makeCase();

    const overridden = await request(app)
      .post('/api/agent-library/definitions/sisyphus/override')
      .send({ config: agentConfig('personal sisyphus instructions') });

    expect(overridden.status).toBe(201);
    expect(overridden.body.definition).toMatchObject({
      agentName: 'sisyphus',
      scope: 'personal',
      lifecycle: 'active',
      definitionVersion: 2,
      isBuiltIn: false,
      readOnly: false,
    });
    expect(getAgentConfig('sisyphus', projectDirectory).source).toBe('md');

    const snapshot = await request(app)
      .get(`${snapshotPath(overridden.body.definition)}/${overridden.body.definition.currentSnapshotId}`);
    expect(snapshot.body.snapshot.instructions).toBe('personal sisyphus instructions');
  });

  it('duplicates a built-in into a personal user definition', async () => {
    const { app, projectDirectory } = makeCase();

    const duplicated = await request(app)
      .post('/api/agent-library/definitions/sisyphus/duplicate')
      .send({ agentName: 'sisyphus-copy', displayName: 'Sisyphus Copy' });

    expect(duplicated.status).toBe(201);
    expect(duplicated.body.definition).toMatchObject({
      agentName: 'sisyphus-copy',
      displayName: 'Sisyphus Copy',
      scope: 'personal',
      lifecycle: 'active',
      definitionVersion: 1,
      isBuiltIn: false,
      readOnly: false,
    });
    expect(getAgentConfig('sisyphus-copy', projectDirectory).source).toBe('md');
  });

  it('searches by tag, domain and output contract', async () => {
    const { app } = makeCase();

    await request(app)
      .post('/api/agent-library/definitions')
      .send({
        agentName: 'route-search',
        config: agentConfig('search target'),
        tags: ['searchable'],
        domains: ['finance'],
        outputContract: {
          format: 'markdown',
          requiredSections: ['calculation'],
          acceptanceCriteria: ['show inputs'],
        },
      });

    const byTag = await request(app).get('/api/agent-library/definitions?tag=searchable');
    const byDomain = await request(app).get('/api/agent-library/definitions?domain=finance');
    const byOutput = await request(app).get('/api/agent-library/definitions?output=calculation');
    const byText = await request(app).get('/api/agent-library/definitions?q=route-search');

    expect(byTag.body.definitions.map((entry) => entry.agentName)).toEqual(['route-search']);
    expect(byDomain.body.definitions.map((entry) => entry.agentName)).toEqual(['route-search']);
    expect(byOutput.body.definitions.map((entry) => entry.agentName)).toEqual(['route-search']);
    expect(byText.body.definitions.map((entry) => entry.agentName)).toEqual(['route-search']);
  });

  it('updates a definition and duplicates it under a new name', async () => {
    const { app } = makeCase();
    const created = await request(app)
      .post('/api/agent-library/definitions')
      .send({ agentName: 'route-duplicate', config: agentConfig('duplicate me') });

    const updated = await request(app)
      .patch(`/api/agent-library/definitions/${created.body.definition.id}`)
      .send({ displayName: 'Renamed', config: { system: 'duplicate me, edited' } });

    expect(updated.status).toBe(200);
    expect(updated.body.definition).toMatchObject({
      displayName: 'Renamed',
      definitionVersion: 2,
    });
    expect(updated.body.definition.currentSnapshotHash).not.toBe(created.body.definition.currentSnapshotHash);

    const duplicate = await request(app)
      .post(`/api/agent-library/definitions/${created.body.definition.id}/duplicate`)
      .send({ agentName: 'route-duplicate-copy', displayName: 'Copy' });

    expect(duplicate.status).toBe(201);
    expect(duplicate.body.definition).toMatchObject({
      agentName: 'route-duplicate-copy',
      displayName: 'Copy',
      scope: 'personal',
      lifecycle: 'active',
      definitionVersion: 1,
    });
    expect(duplicate.body.definition.id).not.toBe(created.body.definition.id);
  });

  it('disables, enables and archives, then refuses an archived transition', async () => {
    const { app } = makeCase();
    const created = await request(app)
      .post('/api/agent-library/definitions')
      .send({ agentName: 'route-lifecycle', config: agentConfig('lifecycle') });
    const base = `/api/agent-library/definitions/${created.body.definition.id}`;

    const disabled = await request(app).post(`${base}/disable`);
    expect(disabled.status).toBe(200);
    expect(disabled.body.definition.lifecycle).toBe('disabled');

    const enabled = await request(app).post(`${base}/enable`);
    expect(enabled.status).toBe(200);
    expect(enabled.body.definition.lifecycle).toBe('active');

    const archived = await request(app).post(`${base}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.body.definition.lifecycle).toBe('archived');

    const refused = await request(app).post(`${base}/enable`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('invalid_lifecycle_transition');
    expectNoStack(refused);
  });

  it('returns exact history and rolls back to an old snapshot without changing it', async () => {
    const { app } = makeCase();
    const created = await request(app)
      .post('/api/agent-library/definitions')
      .send({ agentName: 'route-rollback', config: agentConfig('version one') });
    const first = created.body.definition;

    const second = await request(app)
      .patch(`/api/agent-library/definitions/${first.id}`)
      .send({ config: { system: 'version two' } });
    expect(second.body.definition.definitionVersion).toBe(2);

    const history = await request(app).get(snapshotPath(first));
    expect(history.status).toBe(200);
    expect(history.body.snapshots).toHaveLength(2);
    expect(history.body.snapshots[0]).toMatchObject({
      snapshotId: first.currentSnapshotId,
      contentHash: first.currentSnapshotHash,
      definitionVersion: 1,
    });
    expect(history.body.snapshots[1]).toMatchObject({
      snapshotId: second.body.definition.currentSnapshotId,
      contentHash: second.body.definition.currentSnapshotHash,
      definitionVersion: 2,
    });

    const currentConflict = await request(app)
      .post(`/api/agent-library/definitions/${first.id}/rollback`)
      .send({ snapshotId: second.body.definition.currentSnapshotId });
    expect(currentConflict.status).toBe(409);
    expect(currentConflict.body.code).toBe('rollback_to_current');
    expectNoStack(currentConflict);

    const oldSnapshot = await request(app)
      .get(`${snapshotPath(first)}/${first.currentSnapshotId}`);
    const oldSnapshotBefore = oldSnapshot.body.snapshot;

    const rolledBack = await request(app)
      .post(`/api/agent-library/definitions/${first.id}/rollback`)
      .send({ snapshotId: first.currentSnapshotId });

    expect(rolledBack.status).toBe(200);
    expect(rolledBack.body.restoredFrom).toEqual({
      snapshotId: first.currentSnapshotId,
      contentHash: first.currentSnapshotHash,
    });
    expect(rolledBack.body.definition.definitionVersion).toBe(3);
    expect(rolledBack.body.definition.currentSnapshotId).not.toBe(first.currentSnapshotId);

    const rolledBackSnapshot = await request(app)
      .get(`${snapshotPath(first)}/${rolledBack.body.definition.currentSnapshotId}`);
    expect(rolledBackSnapshot.body.snapshot.instructions).toBe('version one');
    expect(rolledBackSnapshot.body.snapshot.snapshotId).toBe(rolledBack.body.definition.currentSnapshotId);

    // The old snapshot an earlier run recorded is byte-for-byte unchanged.
    const oldSnapshotAfter = await request(app)
      .get(`${snapshotPath(first)}/${first.currentSnapshotId}`);
    expect(oldSnapshotAfter.body.snapshot).toEqual(oldSnapshotBefore);

    const selected = await request(app)
      .post(`/api/agent-library/definitions/${first.id}/snapshots/${second.body.definition.currentSnapshotId}/select`);

    expect(selected.status).toBe(200);
    expect(selected.body.restoredFrom).toEqual({
      snapshotId: second.body.definition.currentSnapshotId,
      contentHash: second.body.definition.currentSnapshotHash,
    });
    expect(selected.body.definition.definitionVersion).toBe(4);
  });

  it('returns 409 for a name conflict and 422 for invalid definitions without a stack', async () => {
    const { app } = makeCase();
    const body = { agentName: 'route-conflict', config: agentConfig('first') };

    await request(app).post('/api/agent-library/definitions').send(body).expect(201);
    const conflict = await request(app).post('/api/agent-library/definitions').send(body);

    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('definition_exists');
    expectNoStack(conflict);

    const invalidField = await request(app)
      .post('/api/agent-library/definitions')
      .send({
        agentName: 'route-invalid',
        config: agentConfig('invalid'),
        permissions: [{ action: 'read', resource: '*', effect: 'allow' }],
      });
    expect(invalidField.status).toBe(422);
    expect(invalidField.body.code).toBe('invalid_agent_library_input');
    expectNoStack(invalidField);

    const missingConfig = await request(app)
      .post('/api/agent-library/definitions')
      .send({ agentName: 'route-invalid-missing-config' });
    expect(missingConfig.status).toBe(422);
    expectNoStack(missingConfig);

    const listing = await request(app).get('/api/agent-library/definitions?q=route-invalid');
    expect(listing.body.definitions).toEqual([]);
  });

  it('uses the existing /api auth gate, not a route-local check', async () => {
    let authorized = false;
    const { app } = makeCase({ authorize: () => authorized });

    const refused = await request(app).get('/api/agent-library/definitions');
    expect(refused.status).toBe(401);
    expect(refused.body).toEqual({ error: 'Unauthorized' });

    authorized = true;
    const allowed = await request(app).get('/api/agent-library/definitions');
    expect(allowed.status).toBe(200);
  });
});

describe('agent library route adoption', () => {
  it('adopts an existing config layer without materializing a new prompt', async () => {
    const { app, projectDirectory } = makeCase();
    createAgent('route-adopted', agentConfig('adopt me'), projectDirectory, 'user');

    const adopted = await request(app)
      .post('/api/agent-library/definitions/adopt')
      .send({ agentName: 'route-adopted' });

    expect(adopted.status).toBe(200);
    expect(adopted.body.definition).toMatchObject({
      agentName: 'route-adopted',
      scope: 'personal',
      lifecycle: 'active',
      isBuiltIn: false,
      readOnly: false,
    });
    expect(getAgentConfig('route-adopted', projectDirectory).source).toBe('md');
  });
});
