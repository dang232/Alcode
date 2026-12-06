import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import type { AgentWorkspaceComposer } from './useAgentWorkspaceComposer';

const workspaceState = (overrides: Partial<AgentWorkspaceComposer>): AgentWorkspaceComposer => ({
  isActive: true,
  isLaunching: false,
  canStart: true,
  advancedOpen: false,
  teamId: null,
  teams: [],
  teamsStatus: 'idle',
  setTeamId: () => undefined,
  model: '',
  setModel: () => undefined,
  exit: () => undefined,
  toggleAdvanced: () => undefined,
  launch: async () => null,
  ...overrides,
});

describe('AgentWorkspaceComposerStrip', () => {
  let dom: Window;

  beforeEach(() => {
    dom = new Window({ url: 'http://localhost/' });
    Object.assign(globalThis, {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      localStorage: dom.localStorage,
      Element: dom.Element,
      HTMLElement: dom.HTMLElement,
      Event: dom.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
  });

  afterEach(async () => {
    await dom.happyDOM.close();
  });

  test('advanced options stay hidden until opened and Auto is selected', async () => {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('@/lib/i18n');
    const { AgentWorkspaceComposerStrip } = await import('./AgentWorkspaceComposerStrip');
    const Wrapper = () => {
      const [advancedOpen, setAdvancedOpen] = React.useState(false);
      return (
        <AgentWorkspaceComposerStrip
          workspace={workspaceState({
            advancedOpen,
            toggleAdvanced: () => setAdvancedOpen((current) => !current),
          })}
        />
      );
    };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<I18nProvider><Wrapper /></I18nProvider>);
    });

    expect(container.querySelector('[data-agent-workspace-advanced]')).toBeNull();
    expect(container.textContent).not.toContain('Each agent\'s own model');
    expect(container.textContent).toContain('Auto team · one-shot goal');

    const openButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Advanced options'));
    await act(async () => { openButton?.click(); });

    expect(container.querySelector('[data-agent-workspace-advanced]')).not.toBeNull();
    expect(container.textContent).toContain('Each agent\'s own model');
    expect(container.textContent).toContain('resolves a model for every team member');
    const autoRadio = container.querySelector<HTMLInputElement>('input[type="radio"]');
    expect(autoRadio?.checked).toBe(true);

    const closeButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Hide advanced options'));
    await act(async () => { closeButton?.click(); });
    expect(container.querySelector('[data-agent-workspace-advanced]')).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });

  test('Start calls the workspace launch once', async () => {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('@/lib/i18n');
    const { AgentWorkspaceComposerStrip } = await import('./AgentWorkspaceComposerStrip');
    let launches = 0;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider>
          <AgentWorkspaceComposerStrip
            workspace={workspaceState({ launch: async () => { launches += 1; return null; } })}
          />
        </I18nProvider>,
      );
    });

    const startButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Start workspace'));
    await act(async () => { startButton?.click(); });
    expect(launches).toBe(1);

    await act(async () => root.unmount());
    container.remove();
  });
});
