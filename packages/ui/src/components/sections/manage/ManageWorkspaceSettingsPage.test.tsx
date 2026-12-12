import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { WorkspacePreferences } from '@/lib/workspace/workspacePreferences';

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
const { ManageWorkspaceSettingsPage } = await import('./ManageWorkspaceSettingsPage');

afterEach(async () => {
  await act(async () => root.unmount());
  browser.close();
  container.remove();
});

const changeValue = async (element: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

test('saves workspace defaults through the settings owner and reloads them without touching a run sidecar', async () => {
  let saved: WorkspacePreferences | null = null;
  let loads = 0;
  const base: {
    projects: Array<{ id: string; label: string; path: string }>;
    workspaceSettings: WorkspacePreferences;
  } = {
    projects: [{ id: 'proj_demo', label: 'Demo', path: '/demo' }],
    workspaceSettings: {
      name: 'Old workspace', description: '', icon: 'sparkles', defaultProjectId: '', defaultModel: '',
      defaultVariant: '', defaultTeam: '', defaultWorkflow: '', maxParallelMembers: 4, maxTokens: 0,
      maxCostUsd: 0, outputDirectory: '', outputFormat: 'markdown', notifications: true, mcpServerNames: [],
      modelTiers: { simple: '', mid: '', extreme: '' },
      teamVoicePreset: 'default', teamVoice: '',
    },
  };
  await act(async () => {
    root.render(
      <I18nProvider>
        <ManageWorkspaceSettingsPage
          directory="/demo"
          loadSettings={async () => {
            loads += 1;
            const loaded = { ...base };
            if (saved) loaded.workspaceSettings = saved;
            return loaded as never;
          }}
          saveSettings={async (changes) => {
            saved = changes.workspaceSettings ?? null;
          }}
          teams={{ list: async () => [] }}
          workflows={{ list: async () => [] }}
        />
      </I18nProvider>,
    );
  });
  await act(async () => {
    for (let step = 0; step < 40; step += 1) await Promise.resolve();
  });

  const name = container.querySelector<HTMLInputElement>('[data-workspace-field="name"]');
  const tokens = container.querySelector<HTMLInputElement>('[data-workspace-field="maxTokens"]');
  if (!name || !tokens) throw new Error('missing workspace fields');
  await changeValue(name, 'Revenue workspace');
  await changeValue(tokens, '5000');

  const save = container.querySelector<HTMLButtonElement>('[data-workspace-save="true"]');
  if (!save) throw new Error('missing save button');
  await act(async () => {
    save.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await act(async () => {
    for (let step = 0; step < 80; step += 1) await Promise.resolve();
  });

  const readSaved = (): WorkspacePreferences | null => saved;
  const persisted = readSaved();
  if (!persisted) throw new Error('workspace settings were not saved');
  expect(persisted.name).toBe('Revenue workspace');
  expect(persisted.maxTokens).toBe(5000);
  expect(persisted.defaultTeam).toBe('');
  expect(loads).toBeGreaterThanOrEqual(2);
  expect(container.querySelector('[data-workspace-settings-form="true"]')).not.toBeNull();
  expect(container.textContent ?? '').toContain('Workspace settings saved');
});

test('shows a failure status when the settings owner rejects the save', async () => {
  await act(async () => {
    root.render(
      <I18nProvider>
        <ManageWorkspaceSettingsPage
          directory={null}
          loadSettings={async () => ({
            projects: [{ id: 'proj_demo', label: 'Demo', path: '/demo' }],
            workspaceSettings: {
              name: 'Old workspace', description: '', icon: 'sparkles', defaultProjectId: '', defaultModel: '',
              defaultVariant: '', defaultTeam: '', defaultWorkflow: '', maxParallelMembers: 4, maxTokens: 0,
              maxCostUsd: 0, outputDirectory: '', outputFormat: 'markdown', notifications: true, mcpServerNames: [],
              modelTiers: { simple: '', mid: '', extreme: '' },
      teamVoicePreset: 'default', teamVoice: '',
            },
          })}
          saveSettings={async () => { throw new Error('settings owner refused'); }}
          teams={{ list: async () => [] }}
          workflows={{ list: async () => [] }}
        />
      </I18nProvider>,
    );
  });
  await act(async () => {
    for (let step = 0; step < 40; step += 1) await Promise.resolve();
  });

  const save = container.querySelector<HTMLButtonElement>('[data-workspace-save="true"]');
  if (!save) throw new Error('missing save button');
  await act(async () => {
    save.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await act(async () => {
    for (let step = 0; step < 80; step += 1) await Promise.resolve();
  });

  expect(container.textContent ?? '').toContain('Workspace settings could not be saved');
  expect(save.disabled).toBe(false);
});
