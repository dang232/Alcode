import { describe, expect, test } from 'bun:test';

import { AgentWorkspaceHttpError } from './agentWorkspaceHttp';
import { createWorkspaceTeamClient } from './agentWorkspaceTeams';
import { createWorkspaceWorkflowClient } from './agentWorkspaceWorkflows';
import { createAgentLifecycleClient } from './agentHrLifecycle';

const HASH = 'a'.repeat(64);

type JsonFixture = string | number | boolean | null | JsonFixture[] | { [key: string]: JsonFixture };

const json = (body: JsonFixture, status = 200): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

const team = {
  version: 1,
  id: 'team_alpha',
  name: 'alpha',
  displayName: 'Alpha',
  definitionVersion: 2,
  scope: 'personal',
  lifecycle: 'active',
  lead: { memberKey: 'atlas', agentDefinitionId: 'def_atlas' },
  members: [{
    key: 'atlas',
    agentDefinitionId: 'def_atlas',
    agentName: 'atlas',
    definitionSnapshotId: 'snap_atlas',
    definitionSnapshotHash: HASH,
  }],
  executionMode: 'parallel',
  workflow: { definitionId: 'workflow_plan', definitionVersion: 1 },
  caps: { maxMembers: 4 },
  createdAt: 1,
  updatedAt: 2,
  currentSnapshotId: 'snap_team',
  currentSnapshotHash: HASH,
};

const workflow = {
  version: 1,
  id: 'workflow_plan',
  name: 'plan',
  displayName: 'Plan',
  definitionVersion: 1,
  scope: 'personal',
  lifecycle: 'active',
  stages: [{
    id: 'plan',
    name: 'Plan',
    dependsOn: [],
    agentDefinitionId: 'def_atlas',
    approvalRequired: false,
    inputs: [],
    outputs: [],
    acceptance: ['A clear plan'],
  }],
  maxFanOut: 16,
  createdAt: 1,
  updatedAt: 2,
  currentSnapshotId: 'snap_workflow',
  currentSnapshotHash: HASH,
};

const definition = {
  id: 'def_atlas',
  agentName: 'atlas',
  displayName: 'Atlas',
  scope: 'personal',
  lifecycle: 'active',
  definitionVersion: 3,
  currentSnapshotId: 'snap_atlas',
  currentSnapshotHash: HASH,
  tags: [],
  domains: [],
  evaluationStatus: 'passed',
  updatedAt: 2,
};

describe('workspace management clients', () => {
  test('team create sends the real route contract and reads the record back', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createWorkspaceTeamClient({
      request: async (url, init) => {
        calls.push({ url, init });
        if (init?.method === 'GET') return json({ teams: [team] });
        return json({ team }, 201);
      },
    });

    const list = await client.list({ directory: '/repo' });
    expect(list[0]?.id).toBe('team_alpha');
    expect(calls[0]?.url).toBe('/api/agent-workspace/teams?directory=%2Frepo');
    expect(new Headers(calls[0]?.init?.headers).get('x-opencode-directory')).toBe('/repo');

    const created = await client.create({
      name: 'alpha',
      displayName: 'Alpha',
      scope: 'personal',
      leadMemberKey: 'atlas',
      members: [{ key: 'atlas', agentDefinitionId: 'def_atlas' }],
      workflow: { definitionId: 'workflow_plan', definitionVersion: 1 },
      executionMode: 'parallel',
      caps: { maxMembers: 4 },
    }, { directory: '/repo' });

    expect(created.currentSnapshotId).toBe('snap_team');
    expect(calls[1]?.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      name: 'alpha',
      displayName: 'Alpha',
      scope: 'personal',
      leadMemberKey: 'atlas',
      members: [{ key: 'atlas', agentDefinitionId: 'def_atlas' }],
      workflow: { definitionId: 'workflow_plan', definitionVersion: 1 },
      executionMode: 'parallel',
      caps: { maxMembers: 4 },
    });
  });

  test('workflow update and archive hit the versioned route', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createWorkspaceWorkflowClient({
      request: async (url, init) => {
        calls.push({ url, init });
        return json({ workflow: { ...workflow, definitionVersion: 3 } });
      },
    });

    await client.update('workflow_plan', {
      displayName: 'Plan v2',
      stages: workflow.stages,
    }, { directory: '/repo' });
    await client.archive('workflow_plan', { directory: '/repo' });

    expect(calls[0]?.url).toBe('/api/agent-workspace/workflows/workflow_plan?directory=%2Frepo');
    expect(calls[0]?.init?.method).toBe('PATCH');
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({});
    expect(calls[1]?.url).toContain('/workflows/workflow_plan/archive');
  });

  test('AI HR improve, rollback and retire carry the parent session', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = createAgentLifecycleClient({
      request: async (url, init) => {
        calls.push({ url, init });
        return json({
          runId: 'run_1',
          parentSessionID: 'ses_parent',
          hrSession: { sessionID: 'ses_hr' },
          definition: { ...definition, definitionVersion: 4 },
          audit: {
            version: 1,
            auditId: 'aud_1',
            at: 1,
            event: 'version_improved',
            status: 'improved',
          },
        });
      },
    });

    await client.improve('def_atlas', {
      parentSessionID: 'ses_parent',
      updates: { displayName: 'Atlas v2' },
    }, { directory: '/repo' });
    await client.rollback('def_atlas', {
      parentSessionID: 'ses_parent',
      snapshotId: 'snap_v1',
    }, { directory: '/repo' });
    await client.retire('def_atlas', { parentSessionID: 'ses_parent', mode: 'archive' }, { directory: '/repo' });

    expect(calls.map((call) => call.url)).toEqual([
      '/api/agent-hr/lifecycle/definitions/def_atlas/improvements?directory=%2Frepo',
      '/api/agent-hr/lifecycle/definitions/def_atlas/rollback?directory=%2Frepo',
      '/api/agent-hr/lifecycle/definitions/def_atlas/retire?directory=%2Frepo',
    ]);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      parentSessionID: 'ses_parent',
      snapshotId: 'snap_v1',
    });
  });

  test('AI HR creation sends a proposal and exactly one fixture', async () => {
    let body: string | null = null;
    const client = createAgentLifecycleClient({
      request: async (_url, init) => {
        body = String(init?.body);
        return json({
          outcome: 'saved',
          reused: false,
          saved: true,
          runId: 'run_1',
          parentSessionID: 'ses_parent',
          decision: 'gap',
          reason: 'evaluation_passed',
          hrSession: { sessionID: 'ses_hr' },
          definition,
          snapshot: null,
          warnings: [],
        }, 201);
      },
    });

    const result = await client.create({
      parentSessionID: 'ses_parent',
      proposal: {
        agentName: 'writer',
        displayName: 'Writer',
        instructions: 'Write clearly.',
        model: 'anthropic/claude',
        tags: ['writing'],
        domains: ['content'],
      },
    }, { directory: '/repo' });

    expect(result.outcome).toBe('saved');
    const parsed = JSON.parse(body ?? '{}');
    expect(parsed.parentSessionID).toBe('ses_parent');
    expect(parsed.proposal).toEqual({
      agentName: 'writer',
      displayName: 'Writer',
      instructions: 'Write clearly.',
      model: 'anthropic/claude',
      tags: ['writing'],
      domains: ['content'],
      scope: 'personal',
    });
    expect(parsed.fixtures).toHaveLength(1);
    expect(parsed.fixtures[0].id).toBe('fixture-1');
  });

  test('a failed request keeps the server status and code', async () => {
    const client = createWorkspaceTeamClient({
      request: async () => json({ error: 'team is built-in', code: 'team_builtin_read_only' }, 409),
    });

    try {
      await client.update('team_alpha', { displayName: 'x' });
      throw new Error('expected a failure');
    } catch (error) {
      if (!(error instanceof AgentWorkspaceHttpError)) throw error;
      expect(error.status).toBe(409);
      expect(error.code).toBe('team_builtin_read_only');
    }
  });

  test('a malformed success is not a half-read record', async () => {
    const client = createWorkspaceWorkflowClient({
      request: async () => json({ workflow: { id: 'only' } }),
    });

    try {
      await client.get('workflow_plan');
      throw new Error('expected a failure');
    } catch (error) {
      if (!(error instanceof AgentWorkspaceHttpError)) throw error;
      expect(error.code).toBe('invalid_response');
    }
  });
});
