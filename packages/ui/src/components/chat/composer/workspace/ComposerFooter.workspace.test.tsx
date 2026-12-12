import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

describe('ComposerFooter Agent Workspace entry', () => {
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

  test('shows the launcher beside the composer controls and starts the workspace', async () => {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('@/lib/i18n');
    const { ComposerFooter } = await import('@/components/chat/composer/ui/ComposerFooter');
    const { SyncProvider } = await import('@/sync/sync-context');
    const { OpenCode } = await import('@opencode/client');
    const sdk = OpenCode.make({
      baseUrl: 'http://opencode.test',
      fetch: async () => new Response('[]', { headers: { 'content-type': 'application/json' } }),
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let toggles = 0;
    let starts = 0;
    const props = {
      isMobile: true,
      isVSCode: false,
      sessionId: null,
      directory: '/repo',
      newSessionDraftOpen: true,
      messageLength: 0,
      radius: '12px',
      footerPaddingClass: 'p-1',
      footerGapClass: 'gap-1',
      footerIconButtonClass: 'icon-button',
      iconSizeClass: 'size-4',
      sendIconSizeClass: 'size-4',
      stopIconSizeClass: 'size-4',
      canSend: false,
      canAbort: false,
      hasContent: true,
      isExpandedInput: false,
      permissionMode: 'ask' as const,
      isPermissionAutoAcceptInteractive: false,
      dictationActive: false,
      onPickLocalFiles: () => undefined,
      onOpenGitHubPicker: () => undefined,
      onOpenAttachSheet: () => undefined,
      onToggleExpandedInput: () => undefined,
      onCyclePermissionMode: () => undefined,
      onPrimaryAction: () => undefined,
      onAbort: () => undefined,
      onStartDictation: () => undefined,
      onDictationInsert: () => undefined,
      onDictationInsertAndSend: () => undefined,
      onDictationSendStart: () => undefined,
      onDictationStart: () => undefined,
      onDictationContentHeightChange: () => undefined,
      btwSelection: { agent: undefined, model: null, variant: null },
      waitingForOpenCode: false,
      workspaceRun: { launching: false, canStart: true, onStart: () => { starts += 1; } },
      agentWorkspaceActive: false,
      onToggleAgentWorkspace: () => { toggles += 1; },
    };
    await act(async () => {
      root.render(
        <I18nProvider>
          <SyncProvider sdk={sdk} directory="/repo">
            <ComposerFooter {...props} />
          </SyncProvider>
        </I18nProvider>,
      );
    });

    const launcher = container.querySelector<HTMLButtonElement>('button[aria-label="Open Agent Workspace"]');
    expect(launcher).not.toBeNull();
    await act(async () => { launcher?.click(); });
    expect(toggles).toBe(1);

    const start = container.querySelector<HTMLButtonElement>('button[aria-label="Start workspace"]');
    expect(start).not.toBeNull();
    await act(async () => { start?.click(); });
    expect(starts).toBe(1);

    await act(async () => {
      root.render(
        <I18nProvider>
          <SyncProvider sdk={sdk} directory="/repo">
            <ComposerFooter {...props} agentWorkspaceActive />
          </SyncProvider>
        </I18nProvider>,
      );
    });
    expect(container.querySelector('button[aria-label="Close Agent Workspace"]')).not.toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });
});
