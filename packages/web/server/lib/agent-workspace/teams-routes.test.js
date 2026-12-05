import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

import {
  AgentDefinitionSchema,
  createAgentDefinitionSnapshot,
} from './contracts.js';
import { createWorkspaceTeamRegistry } from './teams.js';
import { registerWorkspaceTeamRoutes } from './teams-routes.js';
import { registerAuthAndAccessRoutes } from '../opencode/core-routes.js';

const NOW = 1_800_000_000_000;
const HASH_A = 'a'.repeat(64);
const OUTPUT_CONTRACT = {
  format: 'markdown',
  requiredSections: [],
  requiredArtifacts: [],
  acceptanceCriteria: [],
};
const PRECEDENCE = {
  order: ['run', 'project', 'team', 'agent', 'workspace', 'builtin'],
  effectiveLayer: 'agent',
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-workspace-team-routes-'));
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function agentFixture({ id, agentName, model, snapshotId }) {
  const snapshot = createAgentDefinitionSnapshot({
    version: 1,
    snapshotId,
    definitionId: id,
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
    tags: [],
    domains: [],
    precedence: PRECEDENCE,
    sourceConfigHash: HASH_A,
  });
  const definition = AgentDefinitionSchema.parse({
    version: 1,
    id,
    agentName,
    displayName: agentName,
    scope: 'personal',
    lifecycle: 'active',
    definitionVersion: 1,
    currentSnapshotId: snapshot.snapshotId,
    currentSnapshotHash: snapshot.contentHash,
    tags: [],
    domains: [],
    outputContract: OUTPUT_CONTRACT,
    evaluationStatus: 'unrated',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return { definition, snapshot };
}

const LEAD = agentFixture({
  id: 'def_lead',
  agentName: 'director',
  model: { providerID: 'test', modelID: 'lead-model' },
  snapshotId: 'snap_lead_v1',
});
const CODER = agentFixture({
  id: 'def_coder',
  agentName: 'coder',
  model: { providerID: 'test', modelID: 'coder-model' },
  snapshotId: 'snap_coder_v1',
});
const ORACLE = agentFixture({
  id: 'def_oracle',
  agentName: 'oracle',
  model: { providerID: 'test', modelID: 'oracle-model' },
  snapshotId: 'snap_oracle_v1',
});

function fakeAgentLibrary(fixtures) {
  const byId = new Map();
  const snapshots = new Map();
  for (const fixture of fixtures) {
    byId.set(fixture.definition.id, fixture.definition);
    snapshots.set(`${fixture.definition.id}/${fixture.snapshot.snapshotId}`, fixture.snapshot);
  }
  const notFound = (code, message) => {
    const error = new Error(message);
    error.code = code;
    throw error;
  };
  return {
    getDefinition(idOrName) {
      const definition = byId.get(idOrName);
      if (definition === undefined) notFound('definition_not_found', `definition not found: ${idOrName}`);
      return definition;
    },
    getSnapshot(definitionId, snapshotId) {
      const snapshot = snapshots.get(`${definitionId}/${snapshotId}`);
      if (snapshot === undefined) notFound('snapshot_not_found', `snapshot not found: ${definitionId}/${snapshotId}`);
      return snapshot;
    },
  };
}

const member = (key, agentDefinitionId, extra = {}) => ({ key, agentDefinitionId, ...extra });

function teamBody(overrides = {}) {
  return {
    name: 'delivery',
    displayName: 'Delivery',
    leadMemberKey: 'lead',
    members: [
      member('lead', LEAD.definition.id),
      member('coder-1', CODER.definition.id),
      member('oracle', ORACLE.definition.id),
    ],
    workflow: { definitionId: 'workflow-delivery', definitionVersion: 1 },
    caps: { maxMembers: 3, maxParallelMembers: 2 },
    qualityPolicy: { requireIndependentReview: true, requiredEvidence: ['test'] },
    ...overrides,
  };
}

let caseNumber = 0;

function makeCase({ authorize = () => true } = {}) {
  caseNumber += 1;
  const dataDir = path.join(root, `case-${caseNumber}`, 'data');
  const projectDirectory = path.join(root, `case-${caseNumber}`, 'project');
  fs.mkdirSync(projectDirectory, { recursive: true });
  const registry = createWorkspaceTeamRegistry({
    dataDir,
    agentLibrary: fakeAgentLibrary([LEAD, CODER, ORACLE]),
    now: () => NOW,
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
  registerWorkspaceTeamRoutes(app, {
    resolveOptionalProjectDirectory: async () => ({ directory: projectDirectory, error: null }),
    getTeamRegistry: () => registry,
  });

  return { app, registry };
}

const expectNoStack = (response) => {
  expect(response.body.stack).toBeUndefined();
  expect(response.text).not.toMatch(/\n\s+at .+:\d+:\d+/);
};

describe('workspace team routes', () => {
  it('requires the existing auth boundary before touching the registry', async () => {
    const { app } = makeCase({ authorize: () => false });
    const response = await request(app).get('/api/agent-workspace/teams');
    expect(response.status).toBe(401);
    expectNoStack(response);
  });

  it('creates, edits, clones, archives and materializes a team through HTTP', async () => {
    const { app } = makeCase();

    const created = await request(app).post('/api/agent-workspace/teams').send(teamBody());
    expect(created.status).toBe(201);
    expect(created.body.team).toMatchObject({ name: 'delivery', definitionVersion: 1, lifecycle: 'active' });
    const teamId = created.body.team.id;

    const listed = await request(app).get('/api/agent-workspace/teams');
    expect(listed.status).toBe(200);
    expect(listed.body.teams.map((team) => team.name)).toEqual(['delivery']);

    const edited = await request(app)
      .patch(`/api/agent-workspace/teams/${teamId}`)
      .send({ displayName: 'Delivery v2', executionMode: 'serial' });
    expect(edited.status).toBe(200);
    expect(edited.body.team).toMatchObject({ displayName: 'Delivery v2', definitionVersion: 2, executionMode: 'serial' });

    const cloned = await request(app)
      .post(`/api/agent-workspace/teams/${teamId}/clone`)
      .send({ name: 'delivery-copy', displayName: 'Delivery Copy' });
    expect(cloned.status).toBe(201);
    expect(cloned.body.team).toMatchObject({ name: 'delivery-copy', definitionVersion: 1 });

    const materialized = await request(app).post(`/api/agent-workspace/teams/${teamId}/materialize`);
    expect(materialized.status).toBe(200);
    expect(materialized.body.spec.members.map((entry) => entry.name)).toEqual(['lead', 'coder-1', 'oracle']);
    expect(materialized.body.bounds).toMatchObject({ maxMembers: 2, maxParallelMembers: 1 });

    const runPlan = await request(app)
      .post(`/api/agent-workspace/teams/${teamId}/run-plan`)
      .send({});
    expect(runPlan.status).toBe(200);
    expect(runPlan.body.lead.agentName).toBe('director');
    expect(runPlan.body.members.map((entry) => entry.key)).toEqual(['coder-1', 'oracle']);
    expect(runPlan.body.sidecarDefinitions.teamSnapshotId).toBe(edited.body.team.currentSnapshotId);

    const archived = await request(app).post(`/api/agent-workspace/teams/${teamId}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.body.team.lifecycle).toBe('archived');

    const refused = await request(app)
      .patch(`/api/agent-workspace/teams/${teamId}`)
      .send({ displayName: 'Nope' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('team_archived');
    expectNoStack(refused);
  });

  it('refuses an over-cap team before a run with a named 422', async () => {
    const { app } = makeCase();
    const created = await request(app)
      .post('/api/agent-workspace/teams')
      .send(teamBody({ caps: { maxMembers: 2, maxParallelMembers: 2 } }));
    expect(created.status).toBe(201);

    const runPlan = await request(app)
      .post(`/api/agent-workspace/teams/${created.body.team.id}/run-plan`)
      .send({});
    expect(runPlan.status).toBe(422);
    expect(runPlan.body.code).toBe('team_member_cap_exceeded');
    expectNoStack(runPlan);
  });

  it('lists and reads immutable snapshots', async () => {
    const { app } = makeCase();
    const created = await request(app).post('/api/agent-workspace/teams').send(teamBody());
    await request(app)
      .patch(`/api/agent-workspace/teams/${created.body.team.id}`)
      .send({ displayName: 'Delivery v2' });

    const list = await request(app).get(`/api/agent-workspace/teams/${created.body.team.id}/snapshots`);
    expect(list.status).toBe(200);
    expect(list.body.snapshots).toHaveLength(2);
    expect(list.body.snapshots.map((snapshot) => snapshot.definitionVersion)).toEqual([1, 2]);

    const first = list.body.snapshots[0];
    const read = await request(app).get(
      `/api/agent-workspace/teams/${created.body.team.id}/snapshots/${first.snapshotId}`,
    );
    expect(read.status).toBe(200);
    expect(read.body.snapshot.content.displayName).toBe('Delivery');
    expect(read.body.snapshot.content.definitionVersion).toBe(1);
  });
});
