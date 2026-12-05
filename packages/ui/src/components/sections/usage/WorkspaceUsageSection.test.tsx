import { afterEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React from 'react';

const dom = new Window();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
});
const { createRoot } = await import('react-dom/client');
const { flushSync } = await import('react-dom');
const { I18nProvider } = await import('@/lib/i18n');
const { WorkspaceUsageSectionView } = await import('./WorkspaceUsageSection');
type WorkspaceUsageSnapshot = import('@/lib/agent-workspace/agentWorkspaceUsage').WorkspaceUsageSnapshot;

const tokens = { input: 100, output: 40, reasoning: 5, cacheRead: 20, cacheWrite: 0, total: 165 };

const snapshot: WorkspaceUsageSnapshot = {
  version: 1,
  teamRunId: '11111111-1111-4111-8111-111111111111',
  teamName: 'usage-team',
  runtimeStatus: 'active',
  generatedAt: 10,
  anchorSessionId: 'ses_anchor',
  caps: { run: { maxTokens: 100 }, perAgent: {} },
  totals: {
    sessions: 2,
    agents: 2,
    missingSessions: 0,
    tokens,
    costUsd: 0.125,
    costStatus: 'partial',
    costIsLowerBound: true,
    unpricedSessions: 1,
    unpricedTokens: 25,
    turns: 3,
    failedTurns: 0,
    toolCalls: 2,
    retries: 1,
    taskRetries: 1,
    elapsedMs: 120_000,
    worktrees: 1,
  },
  status: 'exceeded',
  reason: 'token cap reached: 165/100 across every agent',
  violations: [{
    scope: 'run',
    cap: 'tokens',
    limit: 100,
    used: 165,
    message: 'token cap reached: 165/100 across every agent',
  }],
  warnings: [],
  agents: [
    {
      key: 'coder',
      name: 'coder',
      role: 'specialist',
      kind: 'specialist',
      sessionIds: ['ses_coder'],
      sessions: 1,
      tokens: { ...tokens, total: 140 },
      costUsd: 0.125,
      costStatus: 'reported',
      unpriced: false,
      unpricedSessions: 0,
      unpricedTokens: 0,
      turns: 2,
      failedTurns: 0,
      toolCalls: 2,
      retries: 1,
      elapsedMs: 60_000,
      worktrees: 1,
      models: [{ providerID: 'test', modelID: 'priced' }],
    },
    {
      key: 'reviewer',
      name: 'reviewer',
      role: 'qa-review',
      kind: 'reviewer',
      sessionIds: ['ses_reviewer'],
      sessions: 1,
      tokens: { ...tokens, input: 20, output: 5, reasoning: 0, cacheRead: 0, total: 25 },
      costUsd: 0,
      costStatus: 'unavailable',
      unpriced: true,
      unpricedSessions: 1,
      unpricedTokens: 25,
      turns: 1,
      failedTurns: 0,
      toolCalls: 0,
      retries: 0,
      elapsedMs: 60_000,
      worktrees: 0,
      models: [{ providerID: 'test', modelID: 'unpriced-model' }],
    },
  ],
  sessions: [],
};

const containers: HTMLElement[] = [];

function render(): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  flushSync(() => createRoot(container).render(
    <I18nProvider>
      <WorkspaceUsageSectionView load={{ state: 'loaded', payload: { runs: [snapshot], errors: [] } }} onRetry={() => undefined} />
    </I18nProvider>,
  ));
  return container;
}

afterEach(() => {
  for (const container of containers.splice(0)) container.remove();
});

test('the Usage page renders the run record values and its visible cap reason', () => {
  const container = render();
  const card = container.querySelector('[data-testid="workspace-run-11111111-1111-4111-8111-111111111111"]');

  expect(card?.getAttribute('data-status')).toBe('exceeded');
  expect(card?.getAttribute('data-total-tokens')).toBe(String(snapshot.totals.tokens.total));
  expect(card?.getAttribute('data-total-cost')).toBe(String(snapshot.totals.costUsd));
  expect(card?.getAttribute('data-cap-reason')).toBe(snapshot.reason);
  expect(card?.getAttribute('data-unpriced-tokens')).toBe('25');
  expect(card?.querySelector('[data-visible-reason="true"]')?.textContent).toContain('token cap reached: 165/100');
  expect(card?.querySelector('[data-totals-pricing="unpriced"]')).not.toBeNull();
  expect(card?.querySelector('[data-agent="reviewer"] [data-agent-pricing="unpriced"]')).not.toBeNull();
  expect(card?.querySelector('[data-agent="reviewer"] [data-agent-unpriced-tokens]')?.getAttribute('data-agent-unpriced-tokens')).toBe('25');
});

test('an unmounted usage route is unavailable, not a zeroed report', () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  flushSync(() => createRoot(container).render(
    <I18nProvider>
      <WorkspaceUsageSectionView load={{ state: 'unavailable' }} onRetry={() => undefined} />
    </I18nProvider>,
  ));

  expect(container.querySelector('[data-testid="workspace-usage"]')?.getAttribute('data-state')).toBe('unavailable');
  expect(container.textContent).not.toContain('0');
});
