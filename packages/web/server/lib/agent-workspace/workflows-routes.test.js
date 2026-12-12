import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

import { createWorkspaceWorkflowRegistry } from './workflows.js';
import { registerWorkspaceWorkflowRoutes } from './workflows-routes.js';
import { registerAuthAndAccessRoutes } from '../opencode/core-routes.js';

const NOW = 1_800_000_000_000;
const IMPLEMENTER = { id: 'def_impl', agentName: 'coder', lifecycle: 'active' };
const REVIEWER = { id: 'def_review', agentName: 'reviewer', lifecycle: 'active' };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-workspace-workflow-routes-'));
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function fakeAgentLibrary(fixtures) {
  const byId = new Map();
  const byName = new Map();
  for (const fixture of fixtures) {
    byId.set(fixture.id, fixture);
    byName.set(fixture.agentName, fixture);
  }
  return {
    getDefinition(idOrName) {
      const definition = byId.get(idOrName) ?? byName.get(idOrName);
      if (definition === undefined) {
        const error = new Error(`definition not found: ${idOrName}`);
        error.code = 'definition_not_found';
        throw error;
      }
      return definition;
    },
  };
}

const stage = (id, overrides = {}) => ({
  id,
  name: id,
  dependsOn: [],
  agentDefinitionId: IMPLEMENTER.id,
  inputs: [],
  outputs: [],
  acceptance: [],
  ...overrides,
});

function workflowBody(overrides = {}) {
  return {
    name: 'delivery',
    displayName: 'Delivery',
    stages: [
      stage('plan', { name: 'Plan', outputs: ['plan'], acceptance: ['plan accepted'] }),
      stage('review', {
        name: 'Review',
        dependsOn: ['plan'],
        agentDefinitionId: REVIEWER.id,
        approvalRequired: true,
        qualityGate: { requiredEvidence: ['review'], requireIndependentReview: true },
      }),
    ],
    maxFanOut: 4,
    ...overrides,
  };
}

let caseNumber = 0;

function makeCase({ authorize = () => true } = {}) {
  caseNumber += 1;
  const dataDir = path.join(root, `case-${caseNumber}`, 'data');
  const projectDirectory = path.join(root, `case-${caseNumber}`, 'project');
  fs.mkdirSync(projectDirectory, { recursive: true });
  const registry = createWorkspaceWorkflowRegistry({
    dataDir,
    agentLibrary: fakeAgentLibrary([IMPLEMENTER, REVIEWER]),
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
  registerWorkspaceWorkflowRoutes(app, {
    resolveOptionalProjectDirectory: async () => ({ directory: projectDirectory, error: null }),
    getWorkflowRegistry: () => registry,
  });

  return { app, registry };
}

const expectNoStack = (response) => {
  expect(response.body.stack).toBeUndefined();
  expect(response.text).not.toMatch(/\n\s+at .+:\d+:\d+/);
};

describe('workspace workflow routes', () => {
  it('requires the existing auth boundary before touching the registry', async () => {
    const { app } = makeCase({ authorize: () => false });
    const response = await request(app).get('/api/agent-workspace/workflows');
    expect(response.status).toBe(401);
    expectNoStack(response);
  });

  it('creates, edits, clones, archives, materializes and reads workflow snapshots', async () => {
    const { app } = makeCase();

    const created = await request(app).post('/api/agent-workspace/workflows').send(workflowBody());
    expect(created.status).toBe(201);
    expect(created.body.workflow).toMatchObject({ name: 'delivery', definitionVersion: 1, lifecycle: 'active' });
    const workflowId = created.body.workflow.id;

    const listed = await request(app).get('/api/agent-workspace/workflows');
    expect(listed.status).toBe(200);
    expect(listed.body.workflows.map((entry) => entry.name)).toEqual(['delivery']);

    const edited = await request(app)
      .patch(`/api/agent-workspace/workflows/${workflowId}`)
      .send({ displayName: 'Delivery v2' });
    expect(edited.status).toBe(200);
    expect(edited.body.workflow).toMatchObject({ displayName: 'Delivery v2', definitionVersion: 2 });

    const materialized = await request(app)
      .post(`/api/agent-workspace/workflows/${workflowId}/materialize`)
      .send({});
    expect(materialized.status).toBe(200);
    expect(materialized.body.order).toEqual(['plan', 'review']);
    expect(materialized.body.tasks[0]).toMatchObject({ id: 'plan', blocks: ['review'] });
    expect(materialized.body.tasks[1].blockedBy).toEqual(['plan']);
    expect(materialized.body.tasks[1].metadata).toMatchObject({
      workflowId,
      workflowVersion: 2,
      stageId: 'review',
      approvalRequired: true,
    });

    const oldPlan = await request(app)
      .post(`/api/agent-workspace/workflows/${workflowId}/run-plan`)
      .send({ definitionVersion: 1 });
    expect(oldPlan.status).toBe(200);
    expect(oldPlan.body.workflow.definitionVersion).toBe(1);
    expect(oldPlan.body.snapshot.snapshotId).toBe(created.body.workflow.currentSnapshotId);

    const snapshots = await request(app).get(`/api/agent-workspace/workflows/${workflowId}/snapshots`);
    expect(snapshots.status).toBe(200);
    expect(snapshots.body.snapshots.map((entry) => entry.definitionVersion)).toEqual([1, 2]);

    const first = snapshots.body.snapshots[0];
    const snapshot = await request(app).get(
      `/api/agent-workspace/workflows/${workflowId}/snapshots/${first.snapshotId}`,
    );
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.snapshot.content.displayName).toBe('Delivery');

    const savedTemplate = await request(app)
      .post(`/api/agent-workspace/workflows/${workflowId}/snapshots/${first.snapshotId}/save-as-template`)
      .send({ name: 'delivery-from-run', displayName: 'Delivery from run' });
    expect(savedTemplate.status).toBe(201);
    expect(savedTemplate.body.workflow).toMatchObject({
      name: 'delivery-from-run',
      definitionVersion: 1,
      lifecycle: 'active',
    });
    expect(savedTemplate.body.workflow.stages.map((entry) => entry.name)).toEqual(['Plan', 'Review']);

    const editedTemplate = await request(app)
      .patch(`/api/agent-workspace/workflows/${savedTemplate.body.workflow.id}`)
      .send({ displayName: 'Delivery from run v2' });
    expect(editedTemplate.status).toBe(200);
    expect(editedTemplate.body.workflow.definitionVersion).toBe(2);

    const cloned = await request(app)
      .post(`/api/agent-workspace/workflows/${workflowId}/clone`)
      .send({ name: 'delivery-copy', displayName: 'Delivery Copy' });
    expect(cloned.status).toBe(201);
    expect(cloned.body.workflow).toMatchObject({ name: 'delivery-copy', definitionVersion: 1 });

    const archived = await request(app).post(`/api/agent-workspace/workflows/${workflowId}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.body.workflow.lifecycle).toBe('archived');

    const refused = await request(app)
      .patch(`/api/agent-workspace/workflows/${workflowId}`)
      .send({ displayName: 'Nope' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('workflow_archived');
    expectNoStack(refused);
  });

  it('rejects cycles, unknown dependencies, duplicate stage ids and over-cap fan-out with named 422s', async () => {
    const { app } = makeCase();

    const cycle = await request(app).post('/api/agent-workspace/workflows').send(workflowBody({
      stages: [stage('a', { dependsOn: ['b'] }), stage('b', { dependsOn: ['a'] })],
    }));
    expect(cycle.status).toBe(422);
    expect(cycle.body.code).toBe('invalid_workflow_definition');
    expectNoStack(cycle);

    const unknown = await request(app).post('/api/agent-workspace/workflows').send(workflowBody({
      stages: [stage('a', { dependsOn: ['missing'] })],
    }));
    expect(unknown.status).toBe(422);
    expect(unknown.body.code).toBe('invalid_workflow_definition');

    const duplicate = await request(app).post('/api/agent-workspace/workflows').send(workflowBody({
      stages: [stage('a'), stage('a')],
    }));
    expect(duplicate.status).toBe(422);
    expect(duplicate.body.code).toBe('invalid_workflow_definition');

    const overCap = await request(app).post('/api/agent-workspace/workflows').send(workflowBody({
      stages: [stage('a'), stage('b', { dependsOn: ['a'] }), stage('c', { dependsOn: ['b'] })],
      maxFanOut: 2,
    }));
    expect(overCap.status).toBe(422);
    expect(overCap.body.code).toBe('workflow_fanout_exceeded');
    expectNoStack(overCap);

    const listed = await request(app).get('/api/agent-workspace/workflows');
    expect(listed.body.workflows).toEqual([]);
  });

  it('maps missing records to 404 without leaking a stack', async () => {
    const { app } = makeCase();
    const response = await request(app).get('/api/agent-workspace/workflows/missing');
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('workflow_not_found');
    expectNoStack(response);
  });
});
