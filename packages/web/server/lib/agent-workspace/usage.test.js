import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntimeState, transitionRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { createTask } from '../../../../omo-engine/team-core/src/team-tasklist/index.ts';
import { createWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { createWorkspaceUsageService } from './usage.js';

const NOW = 1_800_000_000_000;
const BASE_BOUNDS = { maxMembers: 6, maxParallelMembers: 3, maxWallClockMinutes: 120 };

const tokens = (input, output, cacheRead = 0) => ({
  input,
  output,
  reasoning: 0,
  cache: { read: cacheRead, write: 0 },
});

function session(id, { model = { providerID: 'test', id: 'priced' }, cost = 0.01, input = 10, output = 5 } = {}) {
  return {
    id,
    parentID: 'ses_anchor',
    model,
    cost,
    tokens: tokens(input, output),
    time: { created: NOW - 60_000, updated: NOW - 10_000 },
  };
}

function assistant(id, { model = { providerID: 'test', id: 'priced' }, cost = 0.01, tool = false } = {}) {
  return {
    info: {
      id,
      role: 'assistant',
      model,
      providerID: model.providerID,
      modelID: model.id,
      cost,
      time: { created: NOW - 50_000, completed: NOW - 40_000 },
      tokens: tokens(8, 4),
    },
    parts: tool ? [{ type: 'tool', tool: 'read' }] : [],
  };
}

function fakeSessions(overrides = {}) {
  return {
    ses_anchor: session('ses_anchor', { cost: 99, input: 9_999, output: 9_999 }),
    ses_lead: session('ses_lead', { cost: 0.03, input: 20, output: 10 }),
    ses_coder_1: session('ses_coder_1', { cost: 0.02, input: 14, output: 6 }),
    ses_coder_2: session('ses_coder_2', { cost: 0.05, input: 30, output: 20 }),
    ses_reviewer: session('ses_reviewer', { model: { providerID: 'test', id: 'unpriced-model' }, cost: 0, input: 15, output: 10 }),
    ses_hr: session('ses_hr', { cost: 0.01, input: 6, output: 4 }),
    ses_eval: session('ses_eval', { cost: 0.015, input: 9, output: 6 }),
    ...overrides,
  };
}

function fakeMessages() {
  return {
    ses_lead: [assistant('m_lead', { tool: true })],
    ses_coder_1: [assistant('m_coder_1')],
    ses_coder_2: [assistant('m_coder_2', { tool: true })],
    ses_reviewer: [assistant('m_reviewer', { model: { providerID: 'test', id: 'unpriced-model' }, cost: 0 })],
    ses_hr: [assistant('m_hr')],
    ses_eval: [assistant('m_eval')],
  };
}

describe('workspace usage accounting and caps', () => {
  let root;
  let configBundle;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-usage-'));
    configBundle = resolveTeamRuntimeConfig(root, BASE_BOUNDS);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function createRun({ teamName = 'usage-team', caps = {}, bounds = BASE_BOUNDS, tasks = true } = {}) {
    const config = resolveTeamRuntimeConfig(root, bounds).config;
    const runtime = await createRuntimeState(
      { name: teamName, leadAgentId: 'team-lead', members: [{ name: 'coder' }, { name: 'reviewer' }] },
      'ses_lead',
      'user',
      config,
    );
    await transitionRuntimeState(runtime.teamRunId, (state) => ({
      ...state,
      createdAt: NOW,
      leadSessionId: 'ses_lead',
      members: state.members.map((member) => {
        if (member.name === 'coder') return { ...member, sessionId: 'ses_coder_2', worktreePath: 'C:/work/coder' };
        if (member.name === 'reviewer') return { ...member, sessionId: 'ses_reviewer' };
        return member;
      }),
    }), config);
    await createWorkspaceMetadata(runtime.teamRunId, {
      goal: { objective: 'account every agent', strategy: 'workspace' },
      caps: caps === null ? {} : { maxTokens: 1_000, ...caps },
    }, config);
    if (tasks) {
      await createTask(runtime.teamRunId, {
        subject: 'Implement',
        description: 'Implement the change',
        status: 'completed',
        owner: 'coder',
        metadata: {
          taskKey: 'implement',
          attempt: 2,
          childSessionId: 'ses_coder_2',
          assignmentHistory: [
            { event: 'claimed', attempt: 1, owner: 'coder', childSessionId: 'ses_coder_1', at: NOW - 30_000 },
            { event: 'reassigned', attempt: 2, owner: 'coder', childSessionId: 'ses_coder_1', at: NOW - 20_000 },
            { event: 'claimed', attempt: 2, owner: 'coder', childSessionId: 'ses_coder_2', at: NOW - 10_000 },
          ],
        },
      }, config);
    }
    return runtime.teamRunId;
  }

  function service({ sessions = fakeSessions(), messages = fakeMessages(), now = () => NOW, ...overrides } = {}) {
    return createWorkspaceUsageService({
      stateDir: root,
      bounds: BASE_BOUNDS,
      now,
      readSession: async (sessionID) => {
        const record = sessions[sessionID];
        if (record === undefined) throw new Error(`session ${sessionID} not found`);
        return record;
      },
      readMessages: async (sessionID) => messages[sessionID] ?? [],
      lifecycle: {
        listAudit: async ({ runId }) => ({
          audits: [
            { runId, hrSessionID: 'ses_hr', evaluationId: 'eval_1', agentName: 'writer' },
            { runId, sessionID: 'ses_hr', evaluationId: 'eval_1', agentName: 'writer' },
          ],
        }),
      },
      listEvaluations: () => [{
        evaluationId: 'eval_1',
        candidate: { agentName: 'writer' },
        evidence: { session: { sessionID: 'ses_eval' } },
      }],
      isPricedModel: (model) => model.modelID !== 'unpriced-model',
      ...overrides,
    });
  }

  it('sums every child, evaluator and retry but never the anchor session', async () => {
    // given
    const teamRunId = await createRun();
    const usage = service();

    // when
    const snapshot = await usage.snapshot(teamRunId, { anchorSessionId: 'ses_anchor' });

    // then
    expect(snapshot.anchorSessionId).toBe('ses_anchor');
    expect(snapshot.sessions.map((entry) => entry.sessionID).sort()).toEqual([
      'ses_coder_1',
      'ses_coder_2',
      'ses_eval',
      'ses_hr',
      'ses_lead',
      'ses_reviewer',
    ]);
    // 30 + 20 + 50 + 25 + 10 + 15 = 150; the anchor's 19,998 never enters the sum.
    expect(snapshot.totals.tokens.total).toBe(150);
    expect(snapshot.totals.sessions).toBe(6);
    expect(snapshot.totals.agents).toBe(5);
    expect(snapshot.totals.retries).toBe(1);
    expect(snapshot.agents.find((agent) => agent.name === 'coder').sessionIds).toEqual([
      'ses_coder_1',
      'ses_coder_2',
    ]);
    expect(snapshot.agents.some((agent) => agent.kind === 'ai-hr')).toBe(true);
    expect(snapshot.agents.some((agent) => agent.kind === 'ai-hr-evaluator')).toBe(true);
  });

  it('stops at the run token cap and reports one visible reason', async () => {
    // given
    const teamRunId = await createRun({ caps: { maxTokens: 100 } });
    const usage = service();
    const stops = [];

    // when
    const first = await usage.enforce(teamRunId, { onCapExceeded: (stop) => stops.push(stop) });
    const second = await usage.enforce(teamRunId, { onCapExceeded: (stop) => stops.push(stop) });

    // then
    expect(first.stopped).toBe(true);
    expect(first.snapshot.status).toBe('exceeded');
    expect(first.snapshot.reason).toContain('token cap reached: 150/100');
    expect(first.snapshot.violations[0]).toMatchObject({ scope: 'run', cap: 'tokens', limit: 100, used: 150 });
    expect(stops).toHaveLength(1);
    expect(stops[0].reason).toBe(first.snapshot.reason);
    expect(second.alreadyStopped).toBe(true);
    expect(stops).toHaveLength(1);
  });

  it('stops at the cost cap using reported costs only', async () => {
    // given
    const teamRunId = await createRun({ caps: { maxCostUsd: 0.1 } });

    // when
    const snapshot = await service().snapshot(teamRunId);

    // then
    expect(snapshot.totals.costUsd).toBeCloseTo(0.125, 6);
    expect(snapshot.status).toBe('exceeded');
    expect(snapshot.reason).toContain('cost cap reached');
    expect(snapshot.violations.some((entry) => entry.cap === 'cost')).toBe(true);
  });

  it('stops at the wall-clock cap', async () => {
    // given
    const teamRunId = await createRun({ caps: { maxWallClockMinutes: 1 } });
    const usage = service({ now: () => NOW + 2 * 60_000 });

    // when
    const snapshot = await usage.snapshot(teamRunId);

    // then
    expect(snapshot.totals.elapsedMs).toBe(2 * 60_000);
    expect(snapshot.status).toBe('exceeded');
    expect(snapshot.reason).toContain('time cap reached: 2/1 minutes');
  });

  it('marks unpriced usage instead of billing it as zero', async () => {
    // given
    const teamRunId = await createRun({ caps: { maxCostUsd: 1 } });
    const usage = service();

    // when
    const snapshot = await usage.snapshot(teamRunId);

    // then
    const reviewer = snapshot.sessions.find((entry) => entry.sessionID === 'ses_reviewer');
    expect(reviewer.tokens.total).toBe(25);
    expect(reviewer.costUsd).toBe(0);
    expect(reviewer.pricing).toBe('unpriced');
    expect(snapshot.totals.unpricedSessions).toBe(1);
    expect(snapshot.totals.unpricedTokens).toBe(25);
    expect(snapshot.totals.costStatus).toBe('partial');
    expect(snapshot.totals.costIsLowerBound).toBe(true);
    expect(snapshot.warnings).toContain('cost cap is a lower bound: unpriced usage is marked, not billed as zero');
  });

  it('enforces a per-agent token cap without dropping uncounted usage', async () => {
    // given
    const teamRunId = await createRun({ bounds: { ...BASE_BOUNDS, maxTokensPerAgent: 40 } });

    // when
    const snapshot = await service().snapshot(teamRunId);

    // then
    expect(snapshot.status).toBe('exceeded');
    expect(snapshot.reason).toContain("agent 'coder' token cap reached: 70/40");
    expect(snapshot.violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ scope: 'agent', cap: 'tokens', agent: 'coder', limit: 40, used: 70 }),
    ]));
  });

  it('refuses a retry past the retry cap instead of retrying silently', async () => {
    // given
    const teamRunId = await createRun({ caps: { maxRetries: 2 } });

    // when
    const verdict = await service().canContinue(teamRunId, { attempt: 3 });

    // then
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toContain('retry cap reached: attempt 3/2');
  });

  it('lowering a default cap affects the next run, not a running one', async () => {
    // given: the running run persisted a 1,000 token cap in its sidecar.
    const runningRun = await createRun({ teamName: 'running-team', caps: { maxTokens: 1_000 } });
    // The next run starts after the default is lowered to 10 tokens.
    const lowered = { ...BASE_BOUNDS, maxTokensPerRun: 10 };
    const nextRun = await createRun({ teamName: 'next-team', caps: null, bounds: lowered });
    const usage = service({ bounds: lowered });

    // when
    const runningSnapshot = await usage.snapshot(runningRun);
    const nextSnapshot = await usage.snapshot(nextRun);

    // then
    expect(runningSnapshot.caps.run.maxTokens).toBe(1_000);
    expect(runningSnapshot.status).toBe('ok');
    expect(nextSnapshot.caps.run.maxTokens).toBe(10);
    expect(nextSnapshot.status).toBe('exceeded');
  });

  it('reports missing sessions as partial instead of zero', async () => {
    // given
    const teamRunId = await createRun();
    const usage = service({
      sessions: fakeSessions({ ses_reviewer: undefined }),
    });

    // when
    const snapshot = await usage.snapshot(teamRunId);

    // then
    const missing = snapshot.sessions.find((entry) => entry.sessionID === 'ses_reviewer');
    expect(missing.status).toBe('missing');
    expect(snapshot.totals.missingSessions).toBe(1);
    expect(snapshot.warnings.some((warning) => warning.includes('ses_reviewer'))).toBe(true);
  });

  it('persists start-time caps into the same runtime state for a team run', async () => {
    // given: a team run whose controller did not carry the new bounds.
    const teamRunId = await createRun({ caps: null });
    const usage = service();

    // when
    await usage.persistRunCaps(teamRunId, {
      maxTokensPerRun: 10,
      maxTokensPerAgent: 5,
    });
    const snapshot = await usage.snapshot(teamRunId);

    // then
    expect(snapshot.caps.run.maxTokens).toBe(10);
    expect(snapshot.caps.perAgent.maxTokens).toBe(5);
    expect(snapshot.status).toBe('exceeded');
    expect(snapshot.reason).toContain('token cap reached: 150/10');
  });

  it('lists runs for the Usage page with the same record shape', async () => {
    // given
    const teamRunId = await createRun();
    const usage = service();

    // when
    const listed = await usage.listRuns();
    const direct = await usage.snapshot(teamRunId);

    // then
    expect(listed.runs).toHaveLength(1);
    expect(listed.errors).toEqual([]);
    expect(listed.runs[0].teamRunId).toBe(teamRunId);
    expect(listed.runs[0].totals).toEqual(direct.totals);
    expect(listed.runs[0].status).toBe(direct.status);
  });
});
