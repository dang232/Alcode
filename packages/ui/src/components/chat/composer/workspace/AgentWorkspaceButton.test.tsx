import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

describe('AgentWorkspaceButton', () => {
  let dom: Window;

  beforeEach(() => {
    dom = new Window({ url: 'http://localhost/' });
    Object.assign(globalThis, {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      localStorage: dom.localStorage,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
  });

  afterEach(async () => {
    await dom.happyDOM.close();
  });

  test('renders a pressed toggle and reports clicks', async () => {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('@/lib/i18n');
    const { AgentWorkspaceButton } = await import('./AgentWorkspaceButton');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let clicks = 0;
    const render = (active: boolean) => {
      root.render(
        <I18nProvider>
          <AgentWorkspaceButton
            footerIconButtonClass="icon-button"
            iconSizeClass="size-4"
            active={active}
            onClick={() => { clicks += 1; }}
          />
        </I18nProvider>,
      );
    };
    await act(async () => render(false));

    const button = container.querySelector<HTMLButtonElement>('button');
    expect(button?.getAttribute('aria-label')).toBe('Open Agent Workspace');
    expect(button?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => { button?.click(); });
    expect(clicks).toBe(1);

    await act(async () => render(true));
    expect(button?.getAttribute('aria-label')).toBe('Close Agent Workspace');
    expect(button?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => root.unmount());
    container.remove();
  });
});
