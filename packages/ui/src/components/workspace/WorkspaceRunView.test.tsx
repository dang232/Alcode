import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { Root } from 'react-dom/client';

import type { WorkspaceLiveRows, WorkspaceRunViewDoc } from '@/lib/workspace/workspaceRunView';
import type { WorkspaceApprovalDecider } from './WorkspaceRunView';

const HASH = (character: string) => character.repeat(64);

const doc = (): WorkspaceRunViewDoc => ({
  version: 1,
  teamRunId: '11111111-1111-4111-8111-111111111111',
  anchorSessionId: null,
  generatedAt: 1_800_000_000_000,
  run: {
    teamRunId: '11111111-1111-4111-8111-111111111111',
    teamName: 'finance-review',
    goal: { objective: 'Reconcile the quarter', strategy: 'workspace' },
    status: 'running',
    runtimeStatus: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_800_000_000_000,
    selection: {
      mode: 'auto',
      source: 'ai-hr',
      reason: 'Needs an independent reviewer',
      teamId: 'finance-review',
      leader: { key: 'lead', agentName: 'team-lead' },
      members: [{ key: 'reviewer', agentName: 'reviewer', role: 'qa-review' }],
      selectedAt: 1_700_000_000_000,
    },
    caps: { maxMembers: 4, maxParallelMembers: 2 },
    baselineId: 'baseline-1',
    integrationCandidateId: 'candidate-1',
    artifactRefCount: 1,
    evidenceRefCount: 2,
    approvalCount: 1,
    aiHrSelection: true,
  },
  tasks: [
    {
      id: '1', subject: 'Reconcile revenue', description: 'Reconcile revenue against the ledger.', status: 'completed',
      owner: 'reviewer', blocks: ['2'], blockedBy: [], activeForm: null, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_010_000,
      metadata: {
        taskKey: 'reconcile', instanceKey: 'reviewer', childSessionId: 'ses_reviewer', attempt: 1,
        acceptanceCriteria: ['Totals match the ledger'], writeScope: [], baselineId: 'baseline-1', integrationCandidateId: null,
        supervision: null, assignmentHistory: [],
      },
    },
    {
      id: '2', subject: 'Explain variance', description: 'Explain every variance above the threshold.', status: 'in_progress',
      owner: 'reviewer', blocks: [], blockedBy: ['1'], activeForm: null, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_020_000,
      metadata: {
        taskKey: 'variance', instanceKey: null, childSessionId: null, attempt: 1,
        acceptanceCriteria: ['Every variance names its driver'], writeScope: [], baselineId: null, integrationCandidateId: null,
        supervision: null, assignmentHistory: [],
      },
    },
  ],
  agents: [
    {
      instanceKey: 'lead', name: 'team-lead', kind: 'team-lead', role: 'lead', status: 'running',
      model: { providerID: 'test', modelID: 'lead-model' }, sessionId: 'ses_lead', taskId: null,
      definitionSnapshotId: 'snap-lead', definitionSnapshotHash: HASH('a'), worktreePath: null,
    },
    {
      instanceKey: 'reviewer', name: 'reviewer', kind: 'qa-review', role: 'qa-review', status: 'running',
      model: { providerID: 'test', modelID: 'review-model', variant: 'high' }, sessionId: 'ses_reviewer', taskId: '1',
      definitionSnapshotId: 'snap-reviewer', definitionSnapshotHash: HASH('b'), worktreePath: '/work/reviewer',
    },
  ],
  actors: [
    { actorId: 'run:team-lead', kind: 'team-lead', name: 'team-lead', status: 'running', sessionId: 'ses_lead', updatedAt: 1_800_000_000_000 },
    { actorId: 'run:ai-hr', kind: 'ai-hr', name: 'ai-hr', status: 'idle', updatedAt: 1_800_000_000_000 },
    { actorId: 'run:watcher', kind: 'watcher', name: 'watcher', status: 'running', updatedAt: 1_800_000_000_000 },
  ],
  watcher: {
    paused: false, cancel: null, runtimeStatus: 'active', stuckTaskIds: ['2'], failedTaskIds: [], retriedTaskIds: [],
    source: 'supervision-record',
  },
  baseline: {
    baselineId: 'baseline-1', mode: 'snapshot-current-work', baseCommit: 'abc123', contentRevision: HASH('c'),
    trackedContentHash: HASH('d'), untrackedContentHash: HASH('e'), untrackedFiles: ['notes.md'], nested: [],
    createdAt: 1_700_000_000_000, contentHash: HASH('f'),
  },
  integration: {
    candidateId: 'candidate-1', status: 'ready', baselineId: 'baseline-1', baseCommit: 'abc123',
    branch: 'alcode/workspace/integration', worktreePath: '/work/integration', revision: HASH('1'), contentHash: HASH('2'),
    patches: [{ taskId: '1', instanceId: 'reviewer', order: 0, status: 'applied', contentHash: HASH('3') }],
    conflicts: [], followUpTaskIds: [], createdAt: 1_700_000_000_000, updatedAt: 1_700_000_040_000,
  },
  artifacts: [
    {
      artifactId: 'artifact-1', teamRunId: '11111111-1111-4111-8111-111111111111', taskId: '1', versionNumber: 2,
      contentHash: HASH('4'), mediaType: 'text/markdown', byteSize: 420, filename: 'reconciliation.md',
      provenance: {
        createdBy: 'agent', instanceId: 'reviewer', sourceRefs: ['ledger'],
        calculation: { inputsHash: HASH('5'), formula: 'sum(revenue)-sum(cost)', label: 'actual', validated: true },
      },
      createdAt: 1_700_000_050_000,
    },
  ],
  checks: [
    { evidenceId: 'gate-1', teamRunId: '11111111-1111-4111-8111-111111111111', kind: 'gate', status: 'pass', summary: 'Gate passed', createdAt: 1_700_000_060_000 },
    { evidenceId: 'finance-1', teamRunId: '11111111-1111-4111-8111-111111111111', kind: 'finance', status: 'pass', summary: 'Ledger matches', createdAt: 1_700_000_060_000 },
  ],
  approvals: [
    {
      id: 'approval-1',
      teamRunId: '11111111-1111-4111-8111-111111111111',
      action: 'push',
      status: 'pending',
      requestedAt: 1_700_000_070_000,
      target: 'origin/main',
      candidateId: 'candidate-1',
      revision: HASH('1'),
      fingerprint: HASH('9'),
      requestedBy: 'agent instance coder',
      expiresAt: 1_700_000_250_000,
      reason: 'Target origin/main at integrated candidate candidate-1',
    },
  ],
  unavailable: { artifacts: null, checks: null, watcher: null, records: [] },
  snapshot: { written: true },
});

const emptyLive = (): WorkspaceLiveRows => ({
  run: undefined, tasks: [], agents: [], actors: [], watcher: undefined, baseline: undefined,
  integrations: [], artifacts: [], checks: [], approvals: [],
});

describe('WorkspaceRunView', () => {
  let dom: Window;
  let roots: Root[] = [];

  beforeEach(() => {
    dom = new Window({ url: 'http://localhost/' });
    Object.assign(globalThis, {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      localStorage: dom.localStorage,
      HTMLElement: dom.HTMLElement,
      Event: dom.Event,
      MouseEvent: dom.MouseEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
  });

  afterEach(async () => {
    await act(async () => {
      for (const root of roots) root.unmount();
    });
    roots = [];
    await dom.happyDOM.close();
  });

  const render = async (
    view: WorkspaceRunViewDoc,
    live: WorkspaceLiveRows = emptyLive(),
    opened: string[] = [],
    decideApproval: WorkspaceApprovalDecider = async () => ({ ok: false, code: 'not_configured', error: 'not configured' }),
  ): Promise<HTMLElement> => {
    const { I18nProvider } = await import('@/lib/i18n');
    const { WorkspaceRunViewBody } = await import('./WorkspaceRunView');
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceRunViewBody
            teamRunId={view.teamRunId}
            directory="/repo"
            anchorSessionId={null}
            live={live}
            load={async () => view}
            decideApproval={decideApproval}
            onOpenSession={(sessionId) => opened.push(sessionId)}
          />
        </I18nProvider>,
      );
    });
    return container;
  };

  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const tab = (container: HTMLElement, label: string): HTMLElement => {
    const found = Array.from(container.querySelectorAll('[role="tab"]'))
      .find((element) => element.textContent?.startsWith(label));
    if (!found) throw new Error(`tab ${label} not found`);
    // SAFETY: the run surface renders every role="tab" element as a <button>,
    // so it is an HTMLElement with the click() the helper calls.
    return found as HTMLElement;
  };

  const click = async (element: HTMLElement): Promise<void> => {
    await act(async () => {
      element.click();
    });
  };

  test('renders the seven run tabs and the Team Lead, AI HR and Watcher status', async () => {
    const container = await render(doc());
    for (const label of ['Chat', 'Tasks', 'Agents', 'Artifacts', 'Changes', 'Checks', 'Activity']) {
      expect(tab(container, label)).toBeDefined();
    }
    const summary = container.querySelector('[data-workspace-actors-summary]');
    expect(summary?.textContent).toContain('Team Lead');
    expect(summary?.textContent).toContain('AI HR');
    expect(summary?.textContent).toContain('Watcher');
  }, 60_000);

  test('shows task dependencies, owner and blockers', async () => {
    const container = await render(doc());
    await click(tab(container, 'Tasks'));
    const task = container.querySelector('[data-workspace-task-id="2"]');
    expect(task?.textContent).toContain('Owner');
    expect(task?.textContent).toContain('reviewer');
    expect(task?.textContent).toContain('Depends on');
    expect(task?.textContent).toContain('Reconcile revenue');
    expect(task?.textContent).toContain('Watcher: stuck');
  });

  test('opens a child session from an agent card and never shows the task-less lead as completed', async () => {
    const opened: string[] = [];
    const container = await render(doc(), emptyLive(), opened);
    await click(tab(container, 'Agents'));
    const lead = container.querySelector('[data-workspace-agent-kind="team-lead"]');
    expect(lead?.textContent).toContain('Running');
    expect(lead?.textContent).not.toContain('Completed');
    const openButtons = Array.from(container.querySelectorAll('button')).filter((button) => button.textContent === 'Open session');
    expect(openButtons.length).toBe(2);
    // SAFETY: the list is built from querySelectorAll('button'), so each entry
    // is an HTMLButtonElement.
    await click(openButtons[0] as HTMLElement);
    expect(opened).toEqual(['ses_lead']);
  });

  test('shows artifact versions and finance calculation provenance', async () => {
    const container = await render(doc());
    await click(tab(container, 'Artifacts'));
    expect(container.textContent).toContain('Version 2');
    expect(container.textContent).toContain('sum(revenue)-sum(cost)');
    expect(container.textContent).toContain('Actual');
    expect(container.textContent).toContain('Validated');
  });

  test('shows the declared baseline, integration candidate and differences', async () => {
    const container = await render(doc());
    await click(tab(container, 'Changes'));
    expect(container.textContent).toContain('Snapshot current work');
    expect(container.textContent).toContain('alcode/workspace/integration');
    expect(container.textContent).toContain('Applied');
    expect(container.textContent).toContain('Differences');
  });

  test('shows the gate result, finance checks and calculations', async () => {
    const container = await render(doc());
    await click(tab(container, 'Checks'));
    expect(container.textContent).toContain('Gate passed');
    expect(container.textContent).toContain('Ledger matches');
    expect(container.textContent).toContain('sum(revenue)-sum(cost)');
  });

  test('shows the event timeline, approvals and Watcher events', async () => {
    const container = await render(doc());
    await click(tab(container, 'Activity'));
    expect(container.textContent).toContain('Event timeline');
    expect(container.textContent).toContain('push');
    expect(container.textContent).toContain('Watcher');
    expect(container.textContent).toContain('1 stuck');
  });

  test('a live event updates the visible row without a timer or a refetch', async () => {
    const container = await render(doc());
    await click(tab(container, 'Tasks'));
    expect(container.querySelector('[data-workspace-task-id="2"]')?.textContent).toContain('In progress');

    const live = emptyLive();
    live.tasks = [{
      teamRunId: doc().teamRunId,
      taskId: '2',
      subject: 'Explain variance',
      status: 'completed',
      owner: 'reviewer',
      updatedAt: 1_800_000_000_000,
    }];
    const { I18nProvider } = await import('@/lib/i18n');
    const { WorkspaceRunViewBody } = await import('./WorkspaceRunView');
    await act(async () => {
      // The parent re-renders from the store; no timer or new fetch is involved.
      const root = roots[0];
      root.render(
        <I18nProvider>
          <WorkspaceRunViewBody
            teamRunId={doc().teamRunId}
            directory="/repo"
            anchorSessionId={null}
            live={live}
            load={async () => doc()}
            onOpenSession={() => undefined}
          />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[data-workspace-task-id="2"]')?.textContent).toContain('Completed');
  });

  test('shows the approval binding and approves a pending row from the Activity tab', async () => {
    const calls: Array<{ decision: 'approve' | 'reject'; target: string | undefined; candidateId: string | undefined }> = [];
    const decide: WorkspaceApprovalDecider = async ({ approval, decision }) => {
      calls.push({ decision, target: approval.target, candidateId: approval.candidateId });
      return {
        ok: true,
        row: { ...approval, status: 'approved', decidedAt: 1_800_000_010_000, decidedBy: 'alcode:user-1' },
      };
    };
    const container = await render(doc(), emptyLive(), [], decide);
    await click(tab(container, 'Activity'));

    const card = container.querySelector('[data-workspace-approval-id="approval-1"]');
    expect(card?.textContent).toContain('origin/main');
    expect(card?.textContent).toContain('candidate-1');
    expect(card?.textContent).toContain('Requested by');
    expect(card?.textContent).toContain('Expires');
    expect(card?.getAttribute('data-workspace-approval-status')).toBe('pending');

    const approve = Array.from(card?.querySelectorAll('button') ?? [])
      .find((button) => button.textContent?.includes('Approve'));
    expect(approve).toBeDefined();
    // SAFETY: the button was found in this card's querySelectorAll('button') list.
    await click(approve as HTMLElement);
    await flush();

    expect(calls).toEqual([{ decision: 'approve', target: 'origin/main', candidateId: 'candidate-1' }]);
    const approved = container.querySelector('[data-workspace-approval-id="approval-1"]');
    expect(approved?.getAttribute('data-workspace-approval-status')).toBe('approved');
    expect(approved?.textContent).toContain('Approved');
    expect(Array.from(approved?.querySelectorAll('button') ?? []).some((button) => button.textContent?.includes('Approve'))).toBe(false);
  });

  test('rejects a pending row and then offers no decision control, so it cannot be re-run from the view', async () => {
    let calls = 0;
    const decide: WorkspaceApprovalDecider = async ({ approval }) => {
      calls += 1;
      return {
        ok: true,
        row: { ...approval, status: 'rejected', decidedAt: 1_800_000_010_000, decidedBy: 'alcode:user-1' },
      };
    };
    const container = await render(doc(), emptyLive(), [], decide);
    await click(tab(container, 'Activity'));

    const card = container.querySelector('[data-workspace-approval-id="approval-1"]');
    const reject = Array.from(card?.querySelectorAll('button') ?? [])
      .find((button) => button.textContent?.includes('Reject'));
    expect(reject).toBeDefined();
    // SAFETY: the button was found in this card's querySelectorAll('button') list.
    await click(reject as HTMLElement);
    await flush();

    expect(calls).toBe(1);
    const rejected = container.querySelector('[data-workspace-approval-id="approval-1"]');
    expect(rejected?.getAttribute('data-workspace-approval-status')).toBe('rejected');
    expect(rejected?.textContent).toContain('Rejected');
    expect(Array.from(rejected?.querySelectorAll('button') ?? [])).toEqual([]);
  });

  test('a live approval update keeps its binding and removes the decision control', async () => {
    const live = emptyLive();
    const base = doc().approvals[0]!;
    live.approvals = [{
      ...base,
      status: 'approved',
      decidedAt: 1_800_000_010_000,
      reason: 'approved by alcode:user-1',
    }];
    const container = await render(doc(), live);
    await click(tab(container, 'Activity'));

    const card = container.querySelector('[data-workspace-approval-id="approval-1"]');
    expect(card?.getAttribute('data-workspace-approval-status')).toBe('approved');
    expect(card?.textContent).toContain('origin/main');
    expect(card?.textContent).toContain('candidate-1');
    expect(Array.from(card?.querySelectorAll('button') ?? [])).toEqual([]);
  });

  test('renders a bounded number of rows for a large run', async () => {
    const view = doc();
    view.tasks = Array.from({ length: 2000 }, (_, index) => ({
      ...view.tasks[0],
      id: String(index + 1),
      subject: `Task ${index + 1}`,
    }));
    const started = Date.now();
    const container = await render(view);
    await click(tab(container, 'Tasks'));
    expect(container.querySelectorAll('[data-workspace-task-id]').length).toBeLessThanOrEqual(120);
    expect(container.textContent).toContain('Show 1880 more');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test('the chat tab steers the lead with a typed message and renders its thread', async () => {
    const view = doc();
    const leadView: WorkspaceRunViewDoc = {
      ...view,
      actors: [
        ...view.actors,
        { actorId: 'member-11111111-1111-4111-8111-111111111111', kind: 'specialist', name: 'architect', status: 'running', updatedAt: 1_800_000_000_001, sessionId: 'ses_arch' },
      ],
    };
    const live: WorkspaceLiveRows = {
      ...emptyLive(),
      actors: [
        { version: 1, teamRunId: '11111111-1111-4111-8111-111111111111', actorId: 'run:team-lead', kind: 'team-lead', name: 'team-lead', status: 'running', sessionId: 'ses_lead', updatedAt: 1_800_000_000_000 },
        { version: 1, teamRunId: '11111111-1111-4111-8111-111111111111', actorId: 'member-11111111-1111-4111-8111-111111111111', kind: 'specialist', name: 'architect', status: 'running', sessionId: 'ses_arch', updatedAt: 1_800_000_000_001 },
      ],
    };
    const posted: Array<{ text: string; targetName?: string }> = [];
    const { I18nProvider } = await import('@/lib/i18n');
    const { WorkspaceRunViewBody } = await import('./WorkspaceRunView');
    const { createRoot } = await import('react-dom/client');
    const { opencodeClient } = await import('@/lib/opencode/client');
    let transcriptCalls = 0;
    const messagesSpy = spyOn(opencodeClient, 'getSessionMessages').mockImplementation(
      (async (id: string) => ({
        ...(transcriptCalls += 1, {}),
        items: [
          { info: { id: `msg_${id}`, sessionID: id, role: 'assistant', time: { created: 1_700_000_000_000 } }, parts: [{ id: 'p1', sessionID: id, messageID: `msg_${id}`, type: 'text', text: id === 'ses_lead' ? 'The team reviewed the note and asks for the baseline' : 'Architect here — the note is outdated' }] },
        ],
        cursor: null,
      })) as never,
    );
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceRunViewBody
            teamRunId={leadView.teamRunId}
            directory="/repo"
            anchorSessionId={null}
            live={live}
            load={async () => leadView}
            onPostRoom={async ({ entry }: { entry: { text: string; targetName?: string } }) => { posted.push({ text: entry.text, ...(entry.targetName ? { targetName: entry.targetName } : {}) }); }}
          />
        </I18nProvider>,
      );
    });
    await flush();
    // The room is its own log: session transcripts (spawn briefs, per-session
    // copies of the owner's line) must never render as room rows.
    expect(container.textContent).not.toContain('The team reviewed the note and asks for the baseline');
    expect(transcriptCalls).toBe(0);
    const input = container.querySelector<HTMLTextAreaElement>('[data-workspace-team-chat-input]');
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, 'Also analyze the GSpots folder');
      input!.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event);
    });
    await act(async () => {
      input!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as KeyboardEvent);
    });
    await flush();
    // One send is one stored line; the server fans it out, so the UI must not
    // steer anyone itself - doing both woke every participant twice.
    expect(posted).toEqual([{ text: 'Also analyze the GSpots folder' }]);
    // An @mention routes to that member's session instead of the lead.
    await act(async () => {
      const setter2 = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!;
      setter2.call(input, '@architect what did you find in the note');
      input!.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event);
    });
    await act(async () => {
      input!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as KeyboardEvent);
    });
    await flush();
    // An @mention is carried as targetName so the server wakes that one member.
    expect(posted[1]).toEqual({ text: '@architect what did you find in the note', targetName: 'architect' });
    expect(container.textContent).not.toContain('Architect here — the note is outdated');
    messagesSpy.mockRestore();
  });

  test('the room is a full panel: no drag chrome, a scrolling log and a reserved error line', async () => {
    const view = doc();
    const leadView: WorkspaceRunViewDoc = {
      ...view,
      actors: [
        ...view.actors,
        { actorId: 'member-11111111-1111-4111-8111-111111111111', kind: 'specialist', name: 'architect', status: 'running', updatedAt: 1_800_000_000_001, sessionId: 'ses_arch' },
      ],
    };
    const { I18nProvider } = await import('@/lib/i18n');
    const { WorkspaceRunViewBody } = await import('./WorkspaceRunView');
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceRunViewBody
            teamRunId={leadView.teamRunId}
            directory="/repo"
            anchorSessionId={null}
            live={emptyLive()}
            load={async () => leadView}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const panel = container.querySelector<HTMLElement>('[data-workspace-team-chat]')!;
    expect(panel).not.toBeNull();
    // The ad-hoc drag/resize card is gone; the panel fills its surface.
    expect(panel.className).toContain('h-[clamp(420px,62vh,760px)]');
    expect(panel.querySelector('[role="separator"]')).toBeNull();
    expect(panel.querySelector('[data-room-frame]')).toBeNull();
    // The log owns its own scroll region.
    const log = panel.querySelector<HTMLElement>('[data-room-log]')!;
    expect(log.className).toContain('overflow-y-auto');
    // A reserved status line carries a failed send instead of swallowing it.
    const errorLine = panel.querySelector<HTMLElement>('[data-workspace-room-error]')!;
    expect(errorLine).not.toBeNull();
    expect(errorLine.textContent).toBe('');
    expect(panel.querySelector('[data-workspace-team-chat-input]')).not.toBeNull();
  });

  test('a failed send is shown, the fake row is gone and the text comes back', async () => {
    const view = doc();
    const leadView: WorkspaceRunViewDoc = {
      ...view,
      actors: [
        ...view.actors,
        { actorId: 'member-11111111-1111-4111-8111-111111111111', kind: 'specialist', name: 'architect', status: 'running', updatedAt: 1_800_000_000_001, sessionId: 'ses_arch' },
      ],
    };
    const { I18nProvider } = await import('@/lib/i18n');
    const { WorkspaceRunViewBody } = await import('./WorkspaceRunView');
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceRunViewBody
            teamRunId={leadView.teamRunId}
            directory="/repo"
            anchorSessionId={null}
            live={emptyLive()}
            load={async () => leadView}
            onPostRoom={async () => { throw new Error('Covered by the run policy (HTTP 403)'); }}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const input = container.querySelector<HTMLTextAreaElement>('[data-workspace-team-chat-input]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, 'this line must not look sent');
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event);
    });
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as KeyboardEvent);
    });
    await flush();
    expect(container.querySelector('[data-workspace-room-error]')!.textContent).toContain('HTTP 403');
    expect(input.value).toBe('this line must not look sent');
    expect(container.querySelector('[data-room-log]')!.textContent).not.toContain('this line must not look sent');
  });

  test('a stored line says which participants could not be woken', async () => {
    const view = doc();
    const leadView: WorkspaceRunViewDoc = {
      ...view,
      actors: [
        ...view.actors,
        { actorId: 'member-11111111-1111-4111-8111-111111111111', kind: 'specialist', name: 'architect', status: 'running', updatedAt: 1_800_000_000_001, sessionId: 'ses_arch' },
      ],
    };
    const { I18nProvider } = await import('@/lib/i18n');
    const { WorkspaceRunViewBody } = await import('./WorkspaceRunView');
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceRunViewBody
            teamRunId={leadView.teamRunId}
            directory="/repo"
            anchorSessionId={null}
            live={emptyLive()}
            load={async () => leadView}
            onPostRoom={async () => ({
              delivery: [
                { name: 'team-lead', sessionId: 'ses_lead', delivered: false, error: 'host refused' },
                { name: 'architect', sessionId: 'ses_arch', delivered: true },
              ],
            })}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const input = container.querySelector<HTMLTextAreaElement>('[data-workspace-team-chat-input]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, 'anyone there?');
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event);
    });
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as KeyboardEvent);
    });
    await flush();
    const line = container.querySelector('[data-workspace-room-error]')!.textContent ?? '';
    expect(line).toContain('could not be woken');
    expect(line).toContain('team-lead');
    expect(input.value).toBe('');
  });

  test('typing @ suggests the room and Enter inserts the name', async () => {
    const view = doc();
    const leadView: WorkspaceRunViewDoc = {
      ...view,
      actors: [
        ...view.actors,
        { actorId: 'member-11111111-1111-4111-8111-111111111111', kind: 'specialist', name: 'architect', status: 'running', updatedAt: 1_800_000_000_001, sessionId: 'ses_arch' },
      ],
    };
    const { I18nProvider } = await import('@/lib/i18n');
    const { WorkspaceRunViewBody } = await import('./WorkspaceRunView');
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceRunViewBody teamRunId={leadView.teamRunId} directory="/repo" anchorSessionId={null} live={emptyLive()} load={async () => leadView} />
        </I18nProvider>,
      );
    });
    await flush();
    const input = container.querySelector<HTMLTextAreaElement>('[data-workspace-team-chat-input]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, 'hello @arc');
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event);
    });
    await flush();
    const menu = container.querySelector('[data-workspace-room-mention]');
    expect(menu).not.toBeNull();
    expect(menu!.textContent).toContain('@architect');
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as KeyboardEvent);
    });
    await flush();
    expect(input.value).toBe('hello @architect ');
  });

  test('the room collapses the same line written once per participant', async () => {
    const { collapseRoomRows } = await import('@/lib/workspace/roomRows');
    const at = 1_800_000_000_000;
    const rows = [
      { participant: 'You', isUser: true, text: 'hi team', at },
      { participant: 'You', isUser: true, text: 'hi team', at: at + 300 },
      { participant: 'You', isUser: true, text: 'hi team', at: at + 900 },
      { participant: 'architect', isUser: false, text: 'hi team', at: at + 1200 },
      { participant: 'You', isUser: true, text: 'later', at: at + 9000 },
    ];
    expect(collapseRoomRows(rows).map((row) => row.participant + ':' + row.text)).toEqual([
      'You:hi team',
      'architect:hi team',
      'You:later',
    ]);
  });

  test('the room renders with no roster, so it can be opened on any run', async () => {
    const view = doc();
    const bare: WorkspaceRunViewDoc = { ...view, actors: view.actors.filter((actor) => actor.sessionId === undefined) };
    const { I18nProvider } = await import('@/lib/i18n');
    const { WorkspaceRunViewBody } = await import('./WorkspaceRunView');
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceRunViewBody teamRunId={bare.teamRunId} directory="/repo" anchorSessionId={null} live={emptyLive()} load={async () => bare} />
        </I18nProvider>,
      );
    });
    await flush();
    const panel = container.querySelector<HTMLElement>('[data-workspace-team-chat]');
    expect(panel).not.toBeNull();
    expect(panel!.querySelector<HTMLTextAreaElement>('[data-workspace-team-chat-input]')!.disabled).toBe(true);
  });

  test('a re-planned tasklist replaces the pending steps without a reload', async () => {
    const before = doc();
    before.tasks = [
      ...before.tasks,
      {
        id: '3',
        subject: 'Draft the memo on the ledger vendor',
        description: 'Draft it before the deadline.',
        status: 'pending',
        owner: 'reviewer',
        blocks: [],
        blockedBy: [],
        activeForm: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_030_000,
        metadata: { ...before.tasks[1].metadata },
      },
    ];
    const container = await render(before);
    await click(tab(container, 'Tasks'));
    expect(container.textContent).toContain('Draft the memo on the ledger vendor');

    const after = doc();
    after.tasks = [
      after.tasks[0],
      {
        ...after.tasks[1],
        id: '3',
        subject: 'Switch the ledger feed to the backup vendor',
        status: 'pending',
        updatedAt: 1_800_000_100_000,
      },
    ];
    const { I18nProvider } = await import('@/lib/i18n');
    const { WorkspaceRunViewBody } = await import('./WorkspaceRunView');
    await act(async () => {
      roots[0].render(
        <I18nProvider>
          <WorkspaceRunViewBody
            teamRunId={after.teamRunId}
            directory="/repo"
            anchorSessionId={null}
            live={emptyLive()}
            load={async () => after}
            onOpenSession={() => undefined}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(container.textContent).not.toContain('Draft the memo on the ledger vendor');
    expect(container.textContent).toContain('Switch the ledger feed to the backup vendor');
  });
});
