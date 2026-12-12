import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

const { registerAgentLifecycleRoutes } = await import('./lifecycle-routes.js');
const { registerAuthAndAccessRoutes } = await import('../opencode/core-routes.js');
const { AgentLifecycleError, AGENT_LIFECYCLE_ERROR_CODES } = await import('./lifecycle.js');

function lifecycleStub(overrides = {}) {
  const calls = [];
  const stub = {
    caps: { maxCreationsPerRun: 5, maxCreationsPerWindow: 20, windowMs: 86_400_000 },
    async listAudit(query) {
      calls.push({ method: 'listAudit', query });
      return { audits: [], total: 0 };
    },
    async create(body) {
      calls.push({ method: 'create', body });
      return { outcome: 'saved', saved: true, definition: { id: 'def_route' } };
    },
    async instantiate(idOrName, body) {
      calls.push({ method: 'instantiate', idOrName, body });
      return { session: { sessionID: 'ses_route' }, binding: { definitionId: idOrName } };
    },
    async observe(idOrName) {
      calls.push({ method: 'observe', idOrName });
      return { definition: { id: idOrName } };
    },
    async improve(idOrName, body) {
      calls.push({ method: 'improve', idOrName, body });
      return { definition: { id: idOrName, definitionVersion: 2 } };
    },
    async rollback(idOrName, body) {
      calls.push({ method: 'rollback', idOrName, body });
      return { definition: { id: idOrName, definitionVersion: 3 } };
    },
    async retire(idOrName, body) {
      calls.push({ method: 'retire', idOrName, body });
      return { definition: { id: idOrName, lifecycle: 'archived' } };
    },
    async recordUsage(idOrName, body) {
      calls.push({ method: 'recordUsage', idOrName, body });
      return { definition: { id: idOrName } };
    },
    ...overrides,
  };
  return { stub, calls };
}

function makeApp(overrides, { authorize = () => true } = {}) {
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
  const { stub, calls } = lifecycleStub(overrides);
  registerAgentLifecycleRoutes(app, {
    resolveOptionalProjectDirectory: async () => ({ directory: '/tmp/project', error: null }),
    getLifecycle: () => stub,
  });
  return { app, calls };
}

const expectNoStack = (response) => {
  expect(response.body.stack).toBeUndefined();
  expect(response.text).not.toMatch(/\n\s+at .+:\d+:\d+/);
};

describe('agent lifecycle routes', () => {
  it('serves caps, audit and a saved creation on the /api surface', async () => {
    const { app, calls } = makeApp();

    const caps = await request(app).get('/api/agent-hr/lifecycle/caps');
    expect(caps.status).toBe(200);
    expect(caps.body.caps).toMatchObject({ maxCreationsPerRun: 5 });

    const created = await request(app)
      .post('/api/agent-hr/lifecycle/creations')
      .send({ parentSessionID: 'ses_parent', proposal: { agentName: 'route-agent' }, fixtures: [{}] });
    expect(created.status).toBe(201);
    expect(created.body.outcome).toBe('saved');

    const audit = await request(app)
      .get('/api/agent-hr/lifecycle/audit?event=creation_saved&limit=25');
    expect(audit.status).toBe(200);
    expect(calls.find((call) => call.method === 'listAudit').query).toEqual({
      event: 'creation_saved',
      limit: 25,
    });
  });

  it('returns 200 for a draft creation and 201 for an instantiated session', async () => {
    const { app } = makeApp({
      async create() {
        return { outcome: 'draft', saved: false, evaluation: { result: 'fail' } };
      },
    });

    const draft = await request(app)
      .post('/api/agent-hr/lifecycle/creations')
      .send({ parentSessionID: 'ses_parent', proposal: { agentName: 'route-agent' }, fixtures: [{}] });
    expect(draft.status).toBe(200);
    expect(draft.body.outcome).toBe('draft');

    const instance = await request(app)
      .post('/api/agent-hr/lifecycle/definitions/def_route/instances')
      .send({ parentSessionID: 'ses_parent' });
    expect(instance.status).toBe(201);
    expect(instance.body.session.sessionID).toBe('ses_route');
  });

  it('serves observation, improvement, rollback, retirement and usage', async () => {
    const { app, calls } = makeApp();

    expect((await request(app).get('/api/agent-hr/lifecycle/definitions/def_route/observation')).status).toBe(200);
    expect((await request(app)
      .post('/api/agent-hr/lifecycle/definitions/def_route/improvements')
      .send({ parentSessionID: 'ses_parent', updates: { displayName: 'Improved' } })).status).toBe(201);
    expect((await request(app)
      .post('/api/agent-hr/lifecycle/definitions/def_route/rollback')
      .send({ parentSessionID: 'ses_parent', snapshotId: 'snap_old' })).status).toBe(200);
    expect((await request(app)
      .post('/api/agent-hr/lifecycle/definitions/def_route/retire')
      .send({ parentSessionID: 'ses_parent', mode: 'disable' })).status).toBe(200);
    expect((await request(app)
      .post('/api/agent-hr/lifecycle/definitions/def_route/usage')
      .send({ runId: 'goal-1', outcome: 'success' })).status).toBe(200);

    expect(calls.map((call) => call.method)).toEqual(expect.arrayContaining([
      'observe',
      'improve',
      'rollback',
      'retire',
      'recordUsage',
    ]));
  });

  it('maps lifecycle errors to statuses without a stack', async () => {
    const capError = new AgentLifecycleError(
      AGENT_LIFECYCLE_ERROR_CODES.creationCapReached,
      'the agent creation cap was reached before evaluation',
      { counts: { run: 1, window: 1 } },
    );
    const { app } = makeApp({
      async create() {
        throw capError;
      },
    });
    const capped = await request(app)
      .post('/api/agent-hr/lifecycle/creations')
      .send({ parentSessionID: 'ses_parent', proposal: { agentName: 'route-agent' }, fixtures: [{}] });
    expect(capped.status).toBe(429);
    expect(capped.body.code).toBe('agent_creation_cap_reached');
    expectNoStack(capped);

    const organization = makeApp({
      async create() {
        throw new AgentLifecycleError(
          AGENT_LIFECYCLE_ERROR_CODES.organizationPublishRequiresAdmin,
          'organization publishing requires an administrator-controlled publishing path',
        );
      },
    });
    const forbidden = await request(organization.app)
      .post('/api/agent-hr/lifecycle/creations')
      .send({ parentSessionID: 'ses_parent', proposal: { agentName: 'route-agent' }, fixtures: [{}] });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('organization_publish_requires_admin');
    expectNoStack(forbidden);

    const missing = makeApp({
      async observe() {
        throw new AgentLifecycleError('definition_not_found', 'agent definition not found');
      },
    });
    const notFound = await request(missing.app).get('/api/agent-hr/lifecycle/definitions/missing/observation');
    expect(notFound.status).toBe(404);
    expect(notFound.body.code).toBe('definition_not_found');
    expectNoStack(notFound);

    const failing = makeApp({
      async observe() {
        throw new Error('internal path C:/secret');
      },
    });
    const internal = await request(failing.app).get('/api/agent-hr/lifecycle/definitions/def_route/observation');
    expect(internal.status).toBe(500);
    expect(internal.body).toEqual({ error: 'Agent lifecycle request failed' });
    expect(internal.text).not.toContain('secret');
    expectNoStack(internal);
  });

  it('uses the existing /api auth gate, not a route-local check', async () => {
    let authorized = false;
    const { app } = makeApp({}, { authorize: () => authorized });

    const refused = await request(app).get('/api/agent-hr/lifecycle/caps');
    expect(refused.status).toBe(401);
    expect(refused.body).toEqual({ error: 'Unauthorized' });

    authorized = true;
    const allowed = await request(app).get('/api/agent-hr/lifecycle/caps');
    expect(allowed.status).toBe(200);
  });
});
