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
const { ManageToolsPage } = await import('./ManageToolsPage');
const { useUIStore } = await import('@/stores/useUIStore');
const { useMcpConfigStore } = await import('@/stores/useMcpConfigStore');

afterEach(async () => {
  await act(async () => root.unmount());
  browser.close();
  container.remove();
});

const render = async (props: Parameters<typeof ManageToolsPage>[0]) => {
  await act(async () => {
    root.render(
      <I18nProvider>
        <ManageToolsPage {...props} />
      </I18nProvider>,
    );
  });
  await act(async () => {
    for (let step = 0; step < 30; step += 1) await Promise.resolve();
  });
};

test('lists the configured MCP servers and opens the one MCP page', async () => {
  useUIStore.getState().setSettingsPage('home');
  useMcpConfigStore.getState().setSelectedMcp(null);
  await render({
    directory: '/repo',
    servers: [
      { name: 'github', type: 'remote', url: 'https://mcp.example/github', disabled: false },
      { name: 'local-tools', type: 'local', command: ['bun', 'run', 'mcp'], disabled: true },
    ],
  });

  const text = container.textContent ?? '';
  expect(text).toContain('github');
  expect(text).toContain('https://mcp.example/github');
  expect(text).toContain('local-tools');
  expect(text).toContain('bun run mcp');
  expect(text).toContain('MCP is the single integration surface');

  const open = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Open');
  if (!open) throw new Error('missing open');
  await act(async () => {
    open.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

  expect(useUIStore.getState().settingsPage).toBe('mcp');
  expect(useMcpConfigStore.getState().selectedMcpName).toBe('github');
});

test('the empty state and the MCP settings link are real', async () => {
  useUIStore.getState().setSettingsPage('home');
  await render({ directory: '/repo', servers: [] });
  expect(container.textContent ?? '').toContain('No MCP servers configured.');

  const openSettings = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('Open MCP settings'));
  if (!openSettings) throw new Error('missing settings link');
  await act(async () => {
    openSettings.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(useUIStore.getState().settingsPage).toBe('mcp');
});
