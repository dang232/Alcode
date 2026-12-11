import { describe, expect, test } from 'bun:test';

import {
  AgentWorkspaceRequestError,
  listAgentWorkspaceTeams,
  startAgentWorkspaceRun,
  type AgentWorkspaceRequest,
} from './agentWorkspaceStart';

const jsonResponse = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

describe('agent workspace start client', () => {
  test('sends one Auto start request and trims the goal', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const request: AgentWorkspaceRequest = async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ teamRunId: 'run-1', anchorSessionId: 'anchor-1', status: 'running' });
    };

    await startAgentWorkspaceRun(
      { directory: '/repo', goal: '  Build the launch plan  ', teamId: null },
      { request },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('/api/agent-workspace/runs?directory=%2Frepo');
    expect(calls[0]?.init?.method).toBe('POST');
    const body = JSON.parse(String(calls[0]?.init?.body));
    expect(body).toEqual({
      directory: '/repo',
      goal: { objective: 'Build the launch plan' },
      auto: true,
    });
    expect(body.team).toBeUndefined();
  });

  test('an explicit team overrides Auto', async () => {
    let body: unknown;
    const request: AgentWorkspaceRequest = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return jsonResponse({ teamRunId: 'run-2' });
    };

    await startAgentWorkspaceRun({ directory: '/repo', goal: 'Ship it', teamId: 'team-1' }, { request });

    expect(body).toEqual({
      directory: '/repo',
      goal: { objective: 'Ship it' },
      auto: false,
      team: { teamId: 'team-1' },
    });
  });

  test('an intent id is forwarded for retry idempotency, and omitted when absent', async () => {
    const bodies: unknown[] = [];
    const request: AgentWorkspaceRequest = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse({ teamRunId: 'run-4' });
    };

    await startAgentWorkspaceRun(
      { directory: '/repo', goal: 'Ship it', teamId: null, intentId: 'intent-abc-123456' },
      { request },
    );
    await startAgentWorkspaceRun(
      { directory: '/repo', goal: 'Ship it', teamId: null },
      { request },
    );

    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ intentId: 'intent-abc-123456' });
    expect(bodies[1]).not.toHaveProperty('intentId');
  });

  test('a model override is forwarded trimmed, and omitted when blank', async () => {
    const bodies: unknown[] = [];
    const request: AgentWorkspaceRequest = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse({ teamRunId: 'run-3' });
    };

    await startAgentWorkspaceRun(
      { directory: '/repo', goal: 'Ship it', teamId: null, model: '  test/override-model  ' },
      { request },
    );
    await startAgentWorkspaceRun(
      { directory: '/repo', goal: 'Ship it', teamId: null, model: '   ' },
      { request },
    );

    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ model: 'test/override-model' });
    expect(bodies[1]).not.toHaveProperty('model');
  });

  test('a missing route is a named 404 error', async () => {
    const request: AgentWorkspaceRequest = async () => jsonResponse({ error: 'Not found' }, 404);

    const attempt = startAgentWorkspaceRun({ directory: '/repo', goal: 'Goal', teamId: null }, { request });

    await expect(attempt).rejects.toBeInstanceOf(AgentWorkspaceRequestError);
    await attempt.catch((error: AgentWorkspaceRequestError) => {
      expect(error.status).toBe(404);
    });
  });

  test('a failed start carries the server reason, code, details and field issues', async () => {
    const request: AgentWorkspaceRequest = async () => jsonResponse({
      error: 'the engine refused the start',
      code: 'workspace_start_failed',
      details: { agentName: 'workspace-software-architect' },
      issues: [{ path: ['goal', 'objective'], message: 'is required' }],
    }, 502);

    const attempt = startAgentWorkspaceRun({ directory: '/repo', goal: 'Goal', teamId: null }, { request });

    await expect(attempt).rejects.toBeInstanceOf(AgentWorkspaceRequestError);
    await attempt.catch((error: AgentWorkspaceRequestError) => {
      expect(error.code).toBe('workspace_start_failed');
      expect(error.message).toContain('the engine refused the start');
      expect(error.message).toContain('goal.objective: is required');
      expect(error.details).toEqual({ agentName: 'workspace-software-architect' });
      expect(error.issues).toEqual([{ path: ['goal', 'objective'], message: 'is required' }]);
    });
  });

  test('lists team options with stable ids', async () => {
    const request: AgentWorkspaceRequest = async () => jsonResponse({
      teams: [
        { id: 'software', name: 'software', displayName: 'Software' },
        { id: 'marketing', name: 'marketing' },
      ],
    });

    const teams = await listAgentWorkspaceTeams('/repo', { request });

    expect(teams).toEqual([
      { id: 'software', name: 'software', displayName: 'Software' },
      { id: 'marketing', name: 'marketing' },
    ]);
  });
});
