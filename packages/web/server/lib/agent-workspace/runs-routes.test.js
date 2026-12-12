import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { registerAuthAndAccessRoutes } from '../opencode/core-routes.js';
import { WORKSPACE_CONTROLLER_ERROR_CODES, WorkspaceControllerError } from './controller.js';
import { registerWorkspaceStartRoutes } from './runs-routes.js';

const SETTINGS = () => ({
  projects: [{ id: 'proj-1', path: '/projects/one' }],
  workspaceSettings: {
    defaultProjectId: 'proj-1',
    defaultTeam: 'team-workspace',
    defaultModel: 'anthropic/claude',
    defaultVariant: 'high',
    defaultWorkflow: 'software-delivery',
    maxTokens: 5000,
    maxCostUsd: 12.5,
    maxParallelMembers: 2,
    outputDirectory: '/tmp/out',
    outputFormat: 'json',
    notifications: false,
    mcpServerNames: ['docs', 'files'],
  },
});

const makeController = () => {
  const starts = [];
  const persisted = new Map();
  return {
    starts,
    persisted,
    async start(body) {
      starts.push(JSON.parse(JSON.stringify(body)));
      const key = body.key ?? 'no-key';
      if (persisted.has(key)) {
        return { ...persisted.get(key).result, existing: true };
      }
      const result = {
        teamRunId: `run-${persisted.size + 1}`,
        anchorSessionId: body.anchorSessionId,
        status: 'running',
        existing: false,
        caps: body.caps ?? {},
      };
      persisted.set(key, { result, start: body.start, caps: body.caps ?? {} });
      return result;
    },
  };
};

const makeApp = ({ settings = SETTINGS(), controller = makeController(), authorize = true } = {}) => {
  const app = express();
  const readSettings = vi.fn(async () => settings);
  const createAnchorSession = vi.fn(async ({ directory, title }) => ({
    sessionID: `ses_anchor_${createAnchorSession.mock.calls.length}`,
    directory,
    title,
  }));
  const resolveWorkspaceDirectory = vi.fn(async ({ directory, projectId }) => {
    if (projectId) return { directory: '/projects/one', projectId };
    if (directory) return { directory };
    return { error: 'a directory or project is required' };
  });

  registerAuthAndAccessRoutes(app, {
    express,
    tunnelAuthController: {
      classifyRequestScope: () => 'local',
      requireTunnelSession: (_req, res) => res.status(401).json({ error: 'Unauthorized' }),
    },
    uiAuthController: {
      requireAuth: (_req, res, next) => (authorize ? next() : res.status(401).json({ error: 'Unauthorized' })),
    },
    readSettingsFromDiskMigrated: async () => ({}),
    normalizeTunnelSessionTtlMs: (value) => value,
  });

  registerWorkspaceStartRoutes(app, {
    readSettings,
    resolveWorkspaceDirectory,
    getController: async () => controller,
    createAnchorSession,
  });

  return { app, controller, readSettings, createAnchorSession, resolveWorkspaceDirectory };
};

describe('POST /api/agent-workspace/runs', () => {
  it('reports the real failure message, code and details instead of a generic sentence', async () => {
    const failing = {
      async start() {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.startFailed,
          'the engine refused the start: agent workspace-software-architect is not active',
          { agentName: 'workspace-software-architect' },
        );
      },
    };
    const { app } = makeApp({ controller: failing });

    const response = await request(app)
      .post('/api/agent-workspace/runs')
      .send({ goal: { objective: 'Ship the seam' } });

    expect(response.status).toBe(502);
    expect(response.body.code).toBe(WORKSPACE_CONTROLLER_ERROR_CODES.startFailed);
    expect(response.body.error).toBe('the engine refused the start: agent workspace-software-architect is not active');
    expect(response.body.details).toEqual({ agentName: 'workspace-software-architect' });
  });

  it('applies workspace project, team and caps, then starts with a canonical anchor', async () => {
    const { app, controller, createAnchorSession, resolveWorkspaceDirectory } = makeApp();

    const response = await request(app)
      .post('/api/agent-workspace/runs')
      .send({ goal: { objective: 'Ship the seam' }, auto: true });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      teamRunId: 'run-1',
      anchorSessionId: 'ses_anchor_1',
      status: 'running',
    });
    expect(resolveWorkspaceDirectory).toHaveBeenCalledWith({
      projectId: 'proj-1',
      settings: expect.any(Object),
    });
    expect(createAnchorSession).toHaveBeenCalledTimes(1);
    expect(createAnchorSession).toHaveBeenCalledWith({
      directory: '/projects/one',
      title: 'workspace: Ship the seam',
    });
    expect(controller.starts).toHaveLength(1);
    expect(controller.starts[0]).toMatchObject({
      anchorSessionId: 'ses_anchor_1',
      team: { teamId: 'team-workspace' },
      caps: { maxTokens: 5000, maxCostUsd: 12.5, maxParallelMembers: 2 },
      workspace: {
        defaultModel: 'anthropic/claude',
        defaultVariant: 'high',
        defaultWorkflow: 'software-delivery',
        outputDirectory: '/tmp/out',
        outputFormat: 'json',
        notifications: false,
        mcpServerNames: ['docs', 'files'],
      },
    });
    expect(controller.starts[0].start).toMatchObject({
      directory: '/projects/one',
      projectId: 'proj-1',
      defaultsApplied: [
        'defaultTeam',
        'maxTokens',
        'maxCostUsd',
        'maxParallelMembers',
        'defaultModel',
        'defaultVariant',
        'defaultWorkflow',
        'outputDirectory',
        'outputFormat',
        'notifications',
        'mcpServerNames',
      ],
      request: {
        workspace: {
          defaultModel: 'anthropic/claude',
          defaultVariant: 'high',
          defaultWorkflow: 'software-delivery',
          outputDirectory: '/tmp/out',
          outputFormat: 'json',
          notifications: false,
          mcpServerNames: ['docs', 'files'],
        },
      },
    });
  });

  it('forwards a request model override to the controller', async () => {
    const { app, controller } = makeApp();

    const response = await request(app)
      .post('/api/agent-workspace/runs')
      .send({ goal: { objective: 'Ship the seam' }, auto: true, model: 'test/request-model' });

    expect(response.status).toBe(201);
    expect(controller.starts[0]).toMatchObject({ model: 'test/request-model' });
  });

  it('keeps an explicit request team and caps over workspace defaults', async () => {
    const { app, controller } = makeApp();

    const response = await request(app)
      .post('/api/agent-workspace/runs')
      .send({
        directory: '/work/request',
        goal: { objective: 'Use my choices' },
        team: { teamId: 'team-request', snapshotId: 'snap-request' },
        caps: { maxTokens: 100, maxParallelMembers: 3 },
      });

    expect(response.status).toBe(201);
    expect(controller.starts[0].team).toEqual({ teamId: 'team-request', snapshotId: 'snap-request' });
    expect(controller.starts[0].caps).toMatchObject({
      maxTokens: 100,
      maxCostUsd: 12.5,
      maxParallelMembers: 3,
    });
    expect(controller.starts[0].start.defaultsApplied).toEqual([
      'maxCostUsd',
      'defaultModel',
      'defaultVariant',
      'defaultWorkflow',
      'outputDirectory',
      'outputFormat',
      'notifications',
      'mcpServerNames',
    ]);
  });

  it('leaves an existing run snapshot and caps unchanged after a later settings save', async () => {
    const controller = makeController();
    const fixture = makeApp({ controller });

    const first = await request(fixture.app)
      .post('/api/agent-workspace/runs')
      .send({ key: 'same-goal', goal: { objective: 'First settings' } });
    expect(first.status).toBe(201);
    const persistedStart = controller.persisted.get('same-goal').start;
    const persistedCaps = controller.persisted.get('same-goal').caps;

    fixture.readSettings.mockResolvedValue({
      projects: [{ id: 'proj-1', path: '/projects/one' }],
      workspaceSettings: {
        defaultProjectId: 'proj-1',
        defaultTeam: 'team-changed',
        maxTokens: 900,
        maxCostUsd: 99,
        maxParallelMembers: 8,
      },
    });

    const second = await request(fixture.app)
      .post('/api/agent-workspace/runs')
      .send({ key: 'same-goal', goal: { objective: 'Later settings' } });

    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(controller.persisted.get('same-goal').start).toEqual(persistedStart);
    expect(controller.persisted.get('same-goal').caps).toEqual(persistedCaps);
    expect(controller.starts[1].start.request.team).toEqual({ teamId: 'team-changed' });
  });

  it('maps an unsupported no-workflow planner case to a named error', async () => {
    const controller = {
      async start() {
        const error = new Error('no workspace planner is configured');
        error.code = WORKSPACE_CONTROLLER_ERROR_CODES.plannerUnavailable;
        throw error;
      },
    };
    const { app } = makeApp({ controller });

    const response = await request(app)
      .post('/api/agent-workspace/runs')
      .send({ goal: { objective: 'Plan without a planner' } });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      code: WORKSPACE_CONTROLLER_ERROR_CODES.plannerUnavailable,
      error: 'no workspace planner is configured',
    });
  });

  it('rejects an invalid body before creating an anchor', async () => {
    const { app, createAnchorSession, controller } = makeApp();

    const response = await request(app)
      .post('/api/agent-workspace/runs')
      .send({ goal: { objective: '' }, surprise: true });

    expect(response.status).toBe(422);
    expect(response.body.code).toBe(WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest);
    expect(createAnchorSession).not.toHaveBeenCalled();
    expect(controller.starts).toHaveLength(0);
  });

  it('requires a directory when no project is supplied anywhere', async () => {
    const { app, createAnchorSession } = makeApp({
      settings: { projects: [], workspaceSettings: {} },
    });

    const response = await request(app)
      .post('/api/agent-workspace/runs')
      .send({ goal: { objective: 'No place to run' } });

    expect(response.status).toBe(422);
    expect(response.body.code).toBe(WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest);
    expect(createAnchorSession).not.toHaveBeenCalled();
  });

  it('maps conversational input to 422 with a named code, not a 502 gap', async () => {
    const controller = {
      async start() {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.conversationalInput,
          'This looks like a greeting or a smoke test, not a workspace task. Describe the goal to work on, or select a team explicitly.',
          { selectionCode: 'auto_selection_conversational' },
        );
      },
    };
    const { app } = makeApp({ controller });

    const response = await request(app)
      .post('/api/agent-workspace/runs')
      .send({ goal: { objective: 'hi' } });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      code: WORKSPACE_CONTROLLER_ERROR_CODES.conversationalInput,
    });
    expect(response.body.error).toContain('greeting');
  });

  it('is mounted behind the existing /api auth guard', async () => {
    const { app, createAnchorSession, controller } = makeApp({ authorize: false });

    const response = await request(app)
      .post('/api/agent-workspace/runs')
      .send({ goal: { objective: 'Blocked' } });

    expect(response.status).toBe(401);
    expect(createAnchorSession).not.toHaveBeenCalled();
    expect(controller.starts).toHaveLength(0);
  });
});
