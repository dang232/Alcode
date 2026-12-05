import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';

let browser: Window;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let fetchSpy: ReturnType<typeof spyOn>;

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
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    runs: [{
      version: 1,
      teamRunId: 'run_usage_1',
      teamName: 'Accounting team',
      runtimeStatus: 'active',
      generatedAt: 1_800_000_000_000,
      anchorSessionId: null,
      caps: { run: {}, perAgent: {} },
      totals: {
        sessions: 2, agents: 2, missingSessions: 0,
        tokens: { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1500 },
        costUsd: 0.0123, costStatus: 'reported', costIsLowerBound: false,
        unpricedSessions: 0, unpricedTokens: 0, turns: 3, failedTurns: 0, toolCalls: 4,
        retries: 1, taskRetries: 0, elapsedMs: 12_000, worktrees: 0,
      },
      status: 'ok',
      reason: null,
      violations: [],
      warnings: [],
      agents: [{
        key: 'atlas', name: 'Atlas', role: 'lead', kind: 'team-lead', sessionIds: ['ses_1'], sessions: 1,
        tokens: { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1500 },
        costUsd: 0.0123, costStatus: 'reported', unpriced: false, unpricedSessions: 0, unpricedTokens: 0,
        turns: 3, failedTurns: 0, toolCalls: 4, retries: 1, elapsedMs: 12_000, worktrees: 0,
        models: [{ providerID: 'anthropic', modelID: 'claude' }],
      }],
      sessions: [],
    }],
    errors: [],
  }));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('@/lib/i18n');
const { ManageUsagePage } = await import('./ManageUsagePage');
const { useUIStore } = await import('@/stores/useUIStore');

afterEach(async () => {
  await act(async () => root.unmount());
  fetchSpy.mockRestore();
  browser.close();
  container.remove();
});

test('shows the real workspace accounting values and links to provider usage', async () => {
  useUIStore.getState().setSettingsPage('home');
  await act(async () => {
    root.render(
      <I18nProvider>
        <ManageUsagePage />
      </I18nProvider>,
    );
  });
  await act(async () => {
    for (let step = 0; step < 80; step += 1) await Promise.resolve();
  });

  const usedUrl = fetchSpy.mock.calls.map((call) => String(call[0])).find((url) => url.includes('/api/agent-workspace/usage'));
  expect(usedUrl).toBeDefined();
  const card = container.querySelector('[data-team-run-id="run_usage_1"]');
  expect(card).not.toBeNull();
  expect(card?.getAttribute('data-total-tokens')).toBe('1500');
  expect(card?.getAttribute('data-total-cost')).toBe('0.0123');
  expect(card?.getAttribute('data-sessions')).toBe('2');
  expect(card?.getAttribute('data-retries')).toBe('1');
  expect(container.textContent ?? '').toContain('Accounting team');
  expect(container.textContent ?? '').toContain('Atlas');

  const open = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('Open provider usage'));
  if (!open) throw new Error('missing provider link');
  await act(async () => {
    open.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(useUIStore.getState().settingsPage).toBe('usage');
});
