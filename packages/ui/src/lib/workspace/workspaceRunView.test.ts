import { describe, expect, test } from 'bun:test';

import {
  boundRows,
  buildWorkspaceTimeline,
  createLiveOnlyView,
  groupArtifactVersions,
  mergeWorkspaceRunView,
  parseWorkspaceRunView,
  taskBlockerReasons,
  taskDependencyLabels,
  workspaceCalculations,
  workspaceFinanceChecks,
  workspaceGateCheck,
  WORKSPACE_RUN_ROW_LIMIT,
  type WorkspaceLiveRows,
  type WorkspaceRunViewDoc,
} from './workspaceRunView';

const HASH = (character: string) => character.repeat(64);

const baseDoc = (): WorkspaceRunViewDoc => ({
  version: 1,
  teamRunId: '11111111-1111-4111-8111-111111111111',
  anchorSessionId: 'ses_anchor',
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
      id: '1',
      subject: 'Reconcile revenue',
      description: 'Reconcile revenue against the ledger.',
      status: 'completed',
      owner: 'reviewer',
      blocks: ['2'],
      blockedBy: [],
      activeForm: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_010_000,
      metadata: {
        taskKey: 'reconcile',
        instanceKey: 'reviewer',
        childSessionId: 'ses_reviewer',
        attempt: 1,
        acceptanceCriteria: ['Totals match the ledger'],
        writeScope: ['finance/**'],
        baselineId: 'baseline-1',
        integrationCandidateId: null,
        supervision: null,
        assignmentHistory: [],
      },
    },
    {
      id: '2',
      subject: 'Explain variance',
      description: 'Explain every variance above the threshold.',
      status: 'in_progress',
      owner: 'reviewer',
      blocks: [],
      blockedBy: ['1'],
      activeForm: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_020_000,
      metadata: {
        taskKey: 'variance',
        instanceKey: null,
        childSessionId: null,
        attempt: 1,
        acceptanceCriteria: ['Every variance names its driver'],
        writeScope: [],
        baselineId: null,
        integrationCandidateId: null,
        supervision: { outcome: 'failed', reason: 'reviewer exited', at: 1_700_000_030_000 },
        assignmentHistory: [],
      },
    },
  ],
  agents: [
    {
      instanceKey: 'lead',
      name: 'team-lead',
      kind: 'team-lead',
      role: 'lead',
      status: 'running',
      model: { providerID: 'test', modelID: 'lead-model' },
      sessionId: 'ses_lead',
      taskId: null,
      definitionSnapshotId: 'snap-lead',
      definitionSnapshotHash: HASH('a'),
      worktreePath: null,
    },
    {
      instanceKey: 'reviewer',
      name: 'reviewer',
      kind: 'qa-review',
      role: 'qa-review',
      status: 'running',
      model: { providerID: 'test', modelID: 'review-model', variant: 'high' },
      sessionId: 'ses_reviewer',
      taskId: '1',
      definitionSnapshotId: 'snap-reviewer',
      definitionSnapshotHash: HASH('b'),
      worktreePath: '/work/reviewer',
    },
  ],
  actors: [
    { actorId: 'run:team-lead', kind: 'team-lead', name: 'team-lead', status: 'running', sessionId: 'ses_lead', updatedAt: 1_800_000_000_000 },
    { actorId: 'run:ai-hr', kind: 'ai-hr', name: 'ai-hr', status: 'idle', updatedAt: 1_800_000_000_000 },
    { actorId: 'run:watcher', kind: 'watcher', name: 'watcher', status: 'running', updatedAt: 1_800_000_000_000 },
  ],
  watcher: {
    paused: false,
    cancel: null,
    runtimeStatus: 'active',
    stuckTaskIds: ['2'],
    failedTaskIds: [],
    retriedTaskIds: [],
    source: 'supervision-record',
  },
  baseline: {
    baselineId: 'baseline-1',
    mode: 'snapshot-current-work',
    baseCommit: 'abc123',
    contentRevision: HASH('c'),
    trackedContentHash: HASH('d'),
    untrackedContentHash: HASH('e'),
    untrackedFiles: ['notes.md'],
    nested: [],
    createdAt: 1_700_000_000_000,
    contentHash: HASH('f'),
  },
  integration: {
    candidateId: 'candidate-1',
    status: 'ready',
    baselineId: 'baseline-1',
    baseCommit: 'abc123',
    branch: 'alcode/workspace/integration',
    worktreePath: '/work/integration',
    revision: HASH('1'),
    contentHash: HASH('2'),
    patches: [{ taskId: '1', instanceId: 'reviewer', order: 0, status: 'applied', contentHash: HASH('3') }],
    conflicts: [],
    followUpTaskIds: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_040_000,
  },
  artifacts: [
    {
      artifactId: 'artifact-1',
      teamRunId: '11111111-1111-4111-8111-111111111111',
      taskId: '1',
      versionNumber: 2,
      contentHash: HASH('4'),
      mediaType: 'text/markdown',
      byteSize: 420,
      filename: 'reconciliation.md',
      provenance: {
        createdBy: 'agent',
        instanceId: 'reviewer',
        sourceRefs: ['ledger'],
        calculation: {
          inputsHash: HASH('5'),
          formula: 'sum(revenue)-sum(cost)',
          label: 'actual',
          validated: true,
        },
      },
      createdAt: 1_700_000_050_000,
    },
  ],
  checks: [
    { evidenceId: 'gate-1', teamRunId: '11111111-1111-4111-8111-111111111111', kind: 'gate', status: 'pass', summary: 'Gate passed', createdAt: 1_700_000_060_000 },
    { evidenceId: 'finance-1', teamRunId: '11111111-1111-4111-8111-111111111111', kind: 'finance', status: 'pass', summary: 'Ledger matches', createdAt: 1_700_000_060_000 },
  ],
  approvals: [
    { id: 'approval-1', teamRunId: '11111111-1111-4111-8111-111111111111', action: 'push', status: 'pending', requestedAt: 1_700_000_070_000 },
  ],
  unavailable: { artifacts: null, checks: null, watcher: null, records: [] },
  snapshot: { written: true, path: '.omo/dag-runs/ses_anchor.snapshot.json' },
});

const emptyLive = (): WorkspaceLiveRows => ({
  run: undefined,
  tasks: [],
  agents: [],
  actors: [],
  watcher: undefined,
  baseline: undefined,
  integrations: [],
  artifacts: [],
  checks: [],
  approvals: [],
});

describe('workspace run view projection', () => {
  test('parses a valid document and rejects a malformed one', () => {
    const doc = baseDoc();
    expect(parseWorkspaceRunView(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    expect(parseWorkspaceRunView({ version: 1, teamRunId: 'only' })).toBeNull();
    expect(parseWorkspaceRunView([])).toBeNull();
  });

  test('merges live task/agent/check rows without erasing document slices', () => {
    const merged = mergeWorkspaceRunView(baseDoc(), {
      ...emptyLive(),
      tasks: [{ teamRunId: '11111111-1111-4111-8111-111111111111', taskId: '2', subject: 'Explain variance', status: 'completed', owner: 'reviewer', updatedAt: 1_700_000_100_000 }],
      agents: [{
        teamRunId: '11111111-1111-4111-8111-111111111111',
        instanceKey: 'lead',
        name: 'team-lead',
        kind: 'team-lead',
        status: 'running',
        model: { providerID: 'test', modelID: 'lead-model' },
        sessionId: 'ses_lead',
        updatedAt: 1_800_000_100_000,
      }],
      checks: [{ evidenceId: 'test-1', teamRunId: '11111111-1111-4111-8111-111111111111', kind: 'test', status: 'pass', summary: 'Focused tests pass', createdAt: 1_700_000_080_000 }],
    });
    expect(merged.tasks.find((task) => task.id === '2')?.status).toBe('completed');
    expect(merged.agents.find((agent) => agent.instanceKey === 'lead')?.status).toBe('running');
    expect(merged.checks.map((check) => check.evidenceId)).toContain('gate-1');
    expect(merged.checks.map((check) => check.evidenceId)).toContain('finance-1');
    expect(merged.checks.map((check) => check.evidenceId)).toContain('test-1');
    expect(merged.baseline?.mode).toBe('snapshot-current-work');
    expect(merged.integration?.status).toBe('ready');
  });

  test('a controller child with an agent but no task tool part is never completed', () => {
    const doc = baseDoc();
    const lead = doc.agents.find((agent) => agent.kind === 'team-lead');
    expect(lead?.taskId).toBeNull();
    expect(lead?.status).toBe('running');
    const merged = mergeWorkspaceRunView(doc, emptyLive());
    const mergedLead = merged.agents.find((agent) => agent.kind === 'team-lead');
    expect(mergedLead?.status).toBe('running');
    expect(mergedLead?.status).not.toBe('completed');
    const liveOnly = createLiveOnlyView(doc.teamRunId, emptyLive(), 'ses_anchor', 1);
    expect(liveOnly.run.status).toBe('running');
  });

  test('resolves dependencies, blockers, gate, finance and calculation provenance', () => {
    const doc = baseDoc();
    expect(taskDependencyLabels(doc.tasks, doc.tasks[1].blockedBy)).toEqual(['Reconcile revenue']);
    const blockers = taskBlockerReasons(doc.tasks[1], doc);
    expect(blockers.map((blocker) => blocker.kind)).toEqual(['watcher-stuck', 'supervision']);
    expect(workspaceGateCheck(doc)?.status).toBe('pass');
    expect(workspaceFinanceChecks(doc)).toHaveLength(1);
    expect(workspaceCalculations(doc)[0]).toMatchObject({ formula: 'sum(revenue)-sum(cost)', label: 'actual', validated: true });
    const groups = groupArtifactVersions(doc.artifacts);
    expect(groups[0].versions[0].versionNumber).toBe(2);
  });

  test('bounds a large run and builds a bounded timeline', () => {
    const doc = baseDoc();
    doc.tasks = Array.from({ length: 2000 }, (_, index) => ({
      ...doc.tasks[0],
      id: String(index + 1),
      subject: `Task ${index + 1}`,
    }));
    const bounded = boundRows(doc.tasks);
    expect(bounded.rows).toHaveLength(WORKSPACE_RUN_ROW_LIMIT);
    expect(bounded.hidden).toBe(2000 - WORKSPACE_RUN_ROW_LIMIT);
    const timeline = buildWorkspaceTimeline(doc);
    expect(timeline.length).toBeLessThanOrEqual(200);
    expect(timeline[0].kind).toBeDefined();
  });

  test('a live-only document names the missing route instead of faking authoritative data', () => {
    const live = createLiveOnlyView('11111111-1111-4111-8111-111111111111', emptyLive(), 'ses_anchor', 1);
    expect(live.snapshot.written).toBe(false);
    expect(live.unavailable.artifacts).toBe('no_run_view_route');
    expect(live.tasks).toEqual([]);
  });
});
