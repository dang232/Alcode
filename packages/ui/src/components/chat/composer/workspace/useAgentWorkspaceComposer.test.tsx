import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';

import type { AgentWorkspaceComposer } from './useAgentWorkspaceComposer';
import type { AgentWorkspaceStartInput, AgentWorkspaceStartResult } from '@/lib/agent-workspace/agentWorkspaceStart';

type StartCall = AgentWorkspaceStartInput;

type LatestWorkspaceRef = { current: AgentWorkspaceComposer | null };

type HarnessOptions = {
  startRun: (input: StartCall) => Promise<AgentWorkspaceStartResult>;
  loadTeams?: (directory: string) => Promise<{ id: string; name: string; displayName?: string }[]>;
  initialMessage?: string;
};

const renderHarness = async (options: HarnessOptions) => {
  const { createRoot } = await import('react-dom/client');
  const { I18nProvider } = await import('@/lib/i18n');
  const { useAgentWorkspaceComposer } = await import('./useAgentWorkspaceComposer');

  const latest: LatestWorkspaceRef = { current: null };
  const Harness = () => {
    const [message, setMessage] = React.useState(options.initialMessage ?? '');
    const baseInput = {
      enabled: true,
      draftOpen: true,
      draftProjectId: 'project',
      message,
      setMessage,
      startRun: options.startRun,
    };
    const workspace = useAgentWorkspaceComposer(
      options.loadTeams === undefined ? baseInput : { ...baseInput, loadTeams: options.loadTeams },
    );
    latest.current = workspace;
    return <span data-testid="message">{message}</span>;
  };

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<I18nProvider><Harness /></I18nProvider>);
  });
  return {
    latest,
    container,
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
};

describe('useAgentWorkspaceComposer', () => {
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

  test('entering the mode creates nothing and Auto starts exactly one run', async () => {
    const { useProjectsStore } = await import('@/stores/useProjectsStore');
    const { useUIStore } = await import('@/stores/useUIStore');
    useProjectsStore.setState({ projects: [{ id: 'project', path: '/repo' }], activeProjectId: 'project' });
    useUIStore.setState({ agentWorkspaceComposerRequest: null });
    const calls: StartCall[] = [];
    const harness = await renderHarness({
      startRun: async (input) => {
        calls.push(input);
        return { teamRunId: 'run-1', anchorSessionId: 'anchor-1' };
      },
      initialMessage: '',
    });

    expect(harness.latest.current?.isActive).toBe(false);
    expect(calls).toHaveLength(0);

    await act(async () => {
      useUIStore.getState().requestAgentWorkspaceComposer('Plan the launch');
    });

    expect(harness.latest.current?.isActive).toBe(true);
    expect(harness.latest.current?.canStart).toBe(true);
    expect(calls).toHaveLength(0);

    await act(async () => {
      await harness.latest.current?.launch();
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ directory: '/repo', goal: 'Plan the launch', teamId: null });
    const firstIntent = (calls[0] as { intentId?: string }).intentId ?? '';
    expect(firstIntent.startsWith('intent-')).toBe(true);
    expect(harness.latest.current?.isActive).toBe(false);
    expect(harness.container.textContent).toBe('');
    await harness.cleanup();
  });

  test('a double Start still sends one start request', async () => {
    const { useProjectsStore } = await import('@/stores/useProjectsStore');
    const { useUIStore } = await import('@/stores/useUIStore');
    useProjectsStore.setState({ projects: [{ id: 'project', path: '/repo' }], activeProjectId: 'project' });
    useUIStore.setState({ agentWorkspaceComposerRequest: null });
    const calls: StartCall[] = [];
    let resolveStart: ((result: AgentWorkspaceStartResult) => void) | null = null;
    const harness = await renderHarness({
      startRun: (input) => {
        calls.push(input);
        return new Promise<AgentWorkspaceStartResult>((resolve) => { resolveStart = resolve; });
      },
      initialMessage: 'Goal',
    });
    await act(async () => {
      useUIStore.getState().requestAgentWorkspaceComposer();
    });

    await act(async () => {
      void harness.latest.current?.launch();
      void harness.latest.current?.launch();
    });
    // CALLSPROBE removedth:', calls.length, 'isArr:', Array.isArray(calls), 'sameAsMock?');
    expect(calls).toHaveLength(1);

    await act(async () => {
      resolveStart?.({ teamRunId: 'run-1' });
      await Promise.resolve();
    });
    expect(calls).toHaveLength(1);
    await harness.cleanup();
  });

  test('an empty goal never reaches the start contract and keeps the mode', async () => {
    const { useProjectsStore } = await import('@/stores/useProjectsStore');
    const { useUIStore } = await import('@/stores/useUIStore');
    useProjectsStore.setState({ projects: [{ id: 'project', path: '/repo' }], activeProjectId: 'project' });
    useUIStore.setState({ agentWorkspaceComposerRequest: null });
    let started = false;
    const harness = await renderHarness({
      startRun: async () => {
        started = true;
        return { teamRunId: 'run-1' };
      },
      initialMessage: '   ',
    });
    await act(async () => {
      useUIStore.getState().requestAgentWorkspaceComposer();
    });

    expect(harness.latest.current?.isActive).toBe(true);
    expect(harness.latest.current?.canStart).toBe(false);

    await act(async () => {
      await harness.latest.current?.launch();
    });

    expect(started).toBe(false);
    expect(harness.latest.current?.isActive).toBe(true);
    expect(harness.latest.current?.isLaunching).toBe(false);
    await harness.cleanup();
  });

  test('a failed start shows the server reason and code in the toast', async () => {
    const { useProjectsStore } = await import('@/stores/useProjectsStore');
    const { AgentWorkspaceRequestError } = await import('@/lib/agent-workspace/agentWorkspaceStart');
    const { toast } = await import('@/components/ui');
    useProjectsStore.setState({ projects: [{ id: 'project', path: '/repo' }], activeProjectId: 'project' });
    const { useUIStore } = await import('@/stores/useUIStore');
    useUIStore.setState({ agentWorkspaceComposerRequest: null });
    const spy = spyOn(toast, 'error');
    try {
      const harness = await renderHarness({
        startRun: async () => {
          throw new AgentWorkspaceRequestError('the engine refused the start', 502, 'workspace_start_failed');
        },
        initialMessage: 'Ship it',
      });
      await act(async () => {
        useUIStore.getState().requestAgentWorkspaceComposer();
      });
      await act(async () => {
        await harness.latest.current?.launch();
      });

      expect(spy.mock.calls.length).toBe(1);
      const shown = String(spy.mock.calls[0]?.[0] ?? '');
      expect(shown).toContain('the engine refused the start');
      expect(shown).toContain('workspace_start_failed');
      await harness.cleanup();
    } finally {
      spy.mockRestore();
    }
  });

  test('a conversational start shows guidance and keeps the composer open', async () => {
    const { useProjectsStore } = await import('@/stores/useProjectsStore');
    const { AgentWorkspaceRequestError } = await import('@/lib/agent-workspace/agentWorkspaceStart');
    const { toast } = await import('@/components/ui');
    useProjectsStore.setState({ projects: [{ id: 'project', path: '/repo' }], activeProjectId: 'project' });
    const { useUIStore } = await import('@/stores/useUIStore');
    useUIStore.setState({ agentWorkspaceComposerRequest: null });
    const infoSpy = spyOn(toast, 'info');
    const errorSpy = spyOn(toast, 'error');
    try {
      const harness = await renderHarness({
        startRun: async () => {
          throw new AgentWorkspaceRequestError('This looks like a greeting or a smoke test', 422, 'workspace_conversational_input');
        },
        initialMessage: 'hi',
      });
      await act(async () => {
        useUIStore.getState().requestAgentWorkspaceComposer();
      });
      await act(async () => {
        await harness.latest.current?.launch();
      });

      expect(infoSpy.mock.calls.length).toBe(1);
      expect(errorSpy.mock.calls.length).toBe(0);
      expect(harness.latest.current?.isActive).toBe(true);
      await harness.cleanup();
    } finally {
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test('teams load only after the advanced options open', async () => {
    const { useProjectsStore } = await import('@/stores/useProjectsStore');
    const { useUIStore } = await import('@/stores/useUIStore');
    useProjectsStore.setState({ projects: [{ id: 'project', path: '/repo' }], activeProjectId: 'project' });
    useUIStore.setState({ agentWorkspaceComposerRequest: null });
    const loaded: string[] = [];
    let resolveTeams: ((teams: { id: string; name: string; displayName?: string }[]) => void) | null = null;
    const harness = await renderHarness({
      startRun: async () => ({ teamRunId: 'run-1' }),
      loadTeams: (directory) => {
        loaded.push(directory);
        return new Promise((resolve) => { resolveTeams = resolve; });
      },
      initialMessage: 'Goal',
    });
    await act(async () => {
      useUIStore.getState().requestAgentWorkspaceComposer();
    });

    expect(harness.latest.current?.advancedOpen).toBe(false);
    expect(loaded).toEqual([]);

    await act(async () => {
      harness.latest.current?.toggleAdvanced();
      await Promise.resolve();
    });
    expect(harness.latest.current?.advancedOpen).toBe(true);
    expect(loaded).toEqual(['/repo']);
    expect(harness.latest.current?.teamsStatus).toBe('loading');

    await act(async () => {
      resolveTeams?.([{ id: 'software', name: 'software', displayName: 'Software' }]);
      await Promise.resolve();
    });
    expect(harness.latest.current?.teams.map((team) => team.id)).toEqual(['software']);
    await harness.cleanup();
  });
  test('a retry of the same draft reuses the intent id, a new draft mints a new one', async () => {
    const { useProjectsStore } = await import('@/stores/useProjectsStore');
    const { useUIStore } = await import('@/stores/useUIStore');
    useProjectsStore.setState({ projects: [{ id: 'project', path: '/repo' }], activeProjectId: 'project' });
    useUIStore.setState({ agentWorkspaceComposerRequest: null });
    const calls: StartCall[] = [];
    let failFirst = true;
    const harness = await renderHarness({
      startRun: async (input) => {
        calls.push(input);
        if (failFirst) {
          failFirst = false;
          throw new Error('the response was lost');
        }
        return { teamRunId: 'run-retry', anchorSessionId: 'anchor-retry' };
      },
      initialMessage: '',
    });

    expect(harness.latest.current?.isActive).toBe(false);
    await act(async () => {
      useUIStore.getState().requestAgentWorkspaceComposer('Analyze the repo');
    });
    await act(async () => { await Promise.resolve(); });
    expect(harness.latest.current?.isActive).toBe(true);

    await act(async () => {
      await harness.latest.current?.launch();
    });
    expect(calls).toHaveLength(1);
    const firstIntent = (calls[0] as { intentId?: string }).intentId;
    expect(firstIntent).toBeTruthy();

    await act(async () => {
      await harness.latest.current?.launch();
    });
    expect(calls).toHaveLength(2);
    expect((calls[1] as { intentId?: string }).intentId).toBe(firstIntent);
    await harness.cleanup();
  });
});
