import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { registerWorkspaceUsageRoutes } from './usage-routes.js';
import { WorkspaceUsageError } from './usage.js';

const RUN_ID = '11111111-1111-4111-8111-111111111111';

const tokens = { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 0, total: 6 };

const snapshot = {
  version: 1,
  teamRunId: RUN_ID,
  teamName: 'usage-team',
  runtimeStatus: 'active',
  generatedAt: 10,
  anchorSessionId: 'ses_anchor',
  caps: { run: { maxTokens: 10 }, perAgent: {} },
  totals: {
    sessions: 1,
    agents: 1,
    missingSessions: 0,
    tokens,
    costUsd: 0.01,
    costStatus: 'reported',
    costIsLowerBound: false,
    unpricedSessions: 0,
    unpricedTokens: 0,
    turns: 1,
    failedTurns: 0,
    toolCalls: 1,
    retries: 0,
    taskRetries: 0,
    elapsedMs: 1_000,
    worktrees: 1,
  },
  status: 'ok',
  reason: null,
  violations: [],
  warnings: [],
  agents: [{
    key: 'coder',
    name: 'coder',
    role: 'specialist',
    kind: 'specialist',
    sessionIds: ['ses_coder'],
    sessions: 1,
    tokens,
    costUsd: 0.01,
    costStatus: 'reported',
    unpriced: false,
    unpricedTokens: 0,
    turns: 1,
    failedTurns: 0,
    toolCalls: 1,
    retries: 0,
    elapsedMs: 1_000,
    worktrees: 1,
    models: [{ providerID: 'test', modelID: 'coder-model' }],
  }],
  sessions: [{
    sessionID: 'ses_coder',
    agentKey: 'coder',
    agent: 'coder',
    role: 'specialist',
    kind: 'specialist',
    status: 'read',
    model: { providerID: 'test', modelID: 'coder-model' },
    tokens,
    costUsd: 0.01,
    pricing: 'reported',
    turns: 1,
    failedTurns: 0,
    toolCalls: 1,
    retries: 0,
    startedAt: 1,
    updatedAt: 2_001,
    elapsedMs: 1_000,
    worktreePath: 'C:/work/coder',
  }],
};

function appWith(service) {
  const app = express();
  registerWorkspaceUsageRoutes(app, { getUsageService: () => service });
  return app;
}

describe('workspace usage routes', () => {
  it('returns the same snapshot the run record exposes', async () => {
    // given
    const service = {
      listRuns: async () => ({ runs: [snapshot], errors: [] }),
      snapshot: async () => snapshot,
    };

    // when
    const listed = await request(appWith(service)).get('/api/agent-workspace/usage');
    const direct = await request(appWith(service)).get(`/api/agent-workspace/usage/${RUN_ID}`);

    // then
    expect(listed.status).toBe(200);
    expect(direct.status).toBe(200);
    expect(direct.body).toEqual(snapshot);
    expect(listed.body.runs[0].totals).toEqual(direct.body.totals);
    expect(listed.body.runs[0].reason).toBe(direct.body.reason);
  });

  it('maps a missing run to 404 and an invalid request to 422', async () => {
    // given
    const service = {
      listRuns: async ({ limit }) => {
        if (limit === 2) throw new WorkspaceUsageError('invalid_workspace_usage_request', 'bad limit');
        return { runs: [], errors: [] };
      },
      snapshot: async () => {
        throw new WorkspaceUsageError('workspace_usage_run_not_found', 'run was not found');
      },
    };

    // when
    const missing = await request(appWith(service)).get(`/api/agent-workspace/usage/${RUN_ID}`);
    const invalid = await request(appWith(service)).get('/api/agent-workspace/usage?limit=2');

    // then
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('workspace_usage_run_not_found');
    expect(invalid.status).toBe(422);
    expect(invalid.body.code).toBe('invalid_workspace_usage_request');
  });
});
