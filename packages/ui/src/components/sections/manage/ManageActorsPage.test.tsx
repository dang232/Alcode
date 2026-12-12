import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

let browser: Window;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const assignBrowserGlobals = (next: Window) => {
  Object.assign(globalThis, {
    window: next, document: next.document, navigator: next.navigator, localStorage: next.localStorage,
    Node: next.Node, Element: next.Element, HTMLElement: next.HTMLElement,
    HTMLInputElement: next.HTMLInputElement, HTMLTextAreaElement: next.HTMLTextAreaElement,
    Event: next.Event, FocusEvent: next.FocusEvent, CustomEvent: next.CustomEvent,
    MouseEvent: next.MouseEvent, KeyboardEvent: next.KeyboardEvent,
    MutationObserver: next.MutationObserver, ResizeObserver: next.ResizeObserver,
    getComputedStyle: next.getComputedStyle.bind(next),
    requestAnimationFrame: next.requestAnimationFrame.bind(next),
    cancelAnimationFrame: next.cancelAnimationFrame.bind(next), IS_REACT_ACT_ENVIRONMENT: true,
  });
};

assignBrowserGlobals(new Window({ url: 'http://localhost/' }));

beforeEach(() => {
  browser = new Window({ url: 'http://localhost/' });
  assignBrowserGlobals(browser);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('@/lib/i18n');
const { ManageActorsPage } = await import('./ManageActorsPage');
const { AgentWorkspaceUsageError } = await import('@/lib/agent-workspace/agentWorkspaceUsage');
type WorkspaceUsageList = import('@/lib/agent-workspace/agentWorkspaceUsage').WorkspaceUsageList;
type WorkspaceRunViewDoc = import('@/lib/workspace/workspaceRunView').WorkspaceRunViewDoc;

afterEach(async () => {
  await act(async () => root.unmount());
  browser.close();
  container.remove();
});

const usage = (): WorkspaceUsageList => ({
  runs: [{
    version: 1,
    teamRunId: 'run_1',
    teamName: 'Alpha team',
    runtimeStatus: 'active',
    generatedAt: 1_800_000_000_000,
    anchorSessionId: null,
    caps: { run: {}, perAgent: {} },
    totals: {
      sessions: 2, agents: 2, missingSessions: 0,
      tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 3 },
      costUsd: 0.01, costStatus: 'reported', costIsLowerBound: false,
      unpricedSessions: 0, unpricedTokens: 0, turns: 2, failedTurns: 0, toolCalls: 1,
      retries: 0, taskRetries: 0, elapsedMs: 1_000, worktrees: 0,
    },
    status: 'ok',
    reason: null,
    violations: [],
    warnings: [],
    agents: [],
    sessions: [],
  }],
  errors: [],
});

const view = (): WorkspaceRunViewDoc => ({
  version: 1,
  teamRunId: 'run_1',
  anchorSessionId: null,
  generatedAt: 1_800_000_000_000,
  run: {
    teamRunId: 'run_1',
    teamName: 'Alpha team',
    goal: { objective: 'Ship it' },
    status: 'running',
    runtimeStatus: 'active',
    createdAt: 1,
    updatedAt: 2,
    selection: null,
    caps: {},
    baselineId: null,
    integrationCandidateId: null,
    artifactRefCount: 0,
    evidenceRefCount: 0,
    approvalCount: 0,
    aiHrSelection: false,
  },
  tasks: [],
  agents: [],
  actors: [
    { actorId: 'run:team-lead', kind: 'team-lead', name: 'atlas', status: 'running', updatedAt: 2 },
    { actorId: 'run:ai-hr', kind: 'ai-hr', name: 'ai-hr', status: 'idle', updatedAt: 2 },
    { actorId: 'run:watcher', kind: 'watcher', name: 'watcher', status: 'running', updatedAt: 2 },
  ],
  watcher: {
    paused: true,
    cancel: null,
    runtimeStatus: 'active',
    stuckTaskIds: ['3'],
    failedTaskIds: ['4'],
    retriedTaskIds: ['5'],
  },
  baseline: null,
  integration: null,
  artifacts: [],
  checks: [],
  approvals: [],
  unavailable: { artifacts: null, checks: null, watcher: null },
  snapshot: { written: false },
});

const render = async (props: Parameters<typeof ManageActorsPage>[0]) => {
  await act(async () => {
    root.render(
      <I18nProvider>
        <ManageActorsPage {...props} />
      </I18nProvider>,
    );
  });
  await act(async () => {
    for (let step = 0; step < 60; step += 1) await Promise.resolve();
  });
};

test('renders actor and Watcher status from the real usage and run-view contracts', async () => {
  await render({
    directory: '/repo',
    loadUsage: async () => usage(),
    loadView: async () => view(),
  });

  const text = container.textContent ?? '';
  expect(text).toContain('Alpha team');
  expect(text).toContain('atlas');
  expect(text).toContain('Team Lead');
  expect(text).toContain('AI HR');
  expect(text).toContain('Watcher');
  expect(text).toContain('Paused');
  expect(text).toContain('Stuck tasks');
  expect(container.querySelector('[data-manage-actors]') !== null).toBe(true);
  expect(container.querySelector('[data-manage-actor="run:watcher"]') !== null).toBe(true);
  expect(container.querySelector('[data-manage-watcher="present"]') !== null).toBe(true);
});

test('a read failure is a named error, never an empty report', async () => {
  await render({
    directory: '/repo',
    loadUsage: async () => { throw new AgentWorkspaceUsageError('missing', 404, 'not_mounted'); },
    loadView: async () => view(),
  });

  expect(container.querySelector('[data-manage-actors]')).toBeNull();
  expect(container.textContent ?? '').toContain('Workspace status is not available');
});

test('refresh re-reads the accounting route', async () => {
  let calls = 0;
  await render({
    directory: '/repo',
    loadUsage: async () => { calls += 1; return usage(); },
    loadView: async () => view(),
  });
  expect(calls).toBe(1);

  const refresh = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('Refresh'));
  if (!refresh) throw new Error('missing refresh');
  await act(async () => {
    refresh.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await act(async () => {
    for (let step = 0; step < 40; step += 1) await Promise.resolve();
  });
  expect(calls).toBe(2);
});
