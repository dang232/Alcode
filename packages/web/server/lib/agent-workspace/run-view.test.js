import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntimeState, transitionRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { createTask } from '../../../../omo-engine/team-core/src/team-tasklist/index.ts';
import { createWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { writeWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { registerRunGraphRoutes } from '../run-graph/routes.js';
import {
  createWorkspaceRunViewService,
  registerWorkspaceRunViewRoutes,
} from './run-view.js';

const NOW = 1_800_000_000_000;
const BOUNDS = { maxMembers: 6, maxParallelMembers: 3, maxWallClockMinutes: 120 };
const HASH = (character) => character.repeat(64);

const selection = {
  version: 1,
  mode: 'auto',
  source: 'ai-hr',
  reason: 'The goal needs a reviewer the built-in pack does not provide.',
  teamId: 'team-finance-review',
  leader: {
    key: 'lead',
    agentName: 'team-lead',
    role: 'lead',
    snapshotId: 'snap-lead',
    contentHash: HASH('a'),
  },
  members: [
    {
      key: 'reviewer',
      agentName: 'reviewer',
      role: 'qa-review',
      definitionId: 'reviewer',
      snapshotId: 'snap-reviewer',
      contentHash: HASH('b'),
    },
  ],
  selectedAt: NOW,
};

describe('Agent Workspace run view', () => {
  let root;
  let workspace;
  let teamRunId;
  let config;
  const anchorSessionId = 'ses_anchor';

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-run-view-'));
    workspace = path.join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    config = resolveTeamRuntimeConfig(root, BOUNDS).config;
    const runtime = await createRuntimeState(
      { name: 'finance-review', leadAgentId: 'team-lead', members: [{ name: 'team-lead' }, { name: 'reviewer' }] },
      'ses_lead',
      'user',
      config,
    );
    teamRunId = runtime.teamRunId;
    await transitionRuntimeState(teamRunId, (state) => ({
      ...state,
      status: 'active',
      members: state.members.map((member) => {
        if (member.name === 'team-lead') {
          return {
            ...member,
            status: 'running',
            sessionId: 'ses_lead',
            model: { providerID: 'test', modelID: 'lead-model' },
          };
        }
        return {
          ...member,
          status: 'running',
          sessionId: 'ses_reviewer',
          model: { providerID: 'test', modelID: 'review-model', variant: 'high' },
        };
      }),
    }), config);

    await createWorkspaceMetadata(teamRunId, {
      goal: { objective: 'Reconcile the quarter and report the variance', strategy: 'workspace' },
      caps: { maxParallelMembers: 3 },
      selection,
      baselineId: 'baseline-1',
      integrationCandidateId: 'candidate-1',
      approvals: [
        { id: 'approval-1', action: 'push', status: 'pending', requestedAt: NOW },
      ],
    }, config);
    await writeWorkspaceRecord(teamRunId, 'baseline', {
      id: 'baseline-1',
      content: {
        baselineId: 'baseline-1',
        teamRunId,
        mode: 'snapshot-current-work',
        baseCommit: 'abc123',
        contentRevision: HASH('e'),
        trackedContentHash: HASH('f'),
        untrackedContentHash: HASH('0'),
        untrackedFiles: ['notes.md'],
        nested: [],
        provenance: { capturedAt: NOW, capturedBy: 'controller', source: 'workspace-start' },
        createdAt: NOW,
      },
      createdAt: NOW,
    }, config);
    await writeWorkspaceRecord(teamRunId, 'integration_candidate', {
      id: 'candidate-1',
      content: {
        candidateId: 'candidate-1',
        teamRunId,
        baselineId: 'baseline-1',
        status: 'ready',
        baseCommit: 'abc123',
        branch: 'alcode/workspace/integration',
        worktreePath: path.join(root, 'integration'),
        revision: HASH('2'),
        contentHash: HASH('3'),
        patches: [{ taskId: '1', instanceId: 'reviewer', order: 0, status: 'applied', contentHash: HASH('4') }],
        conflicts: [],
        followUpTaskIds: [],
        createdAt: NOW,
        updatedAt: NOW,
      },
      createdAt: NOW,
    }, config);
    const baseDir = path.join(root, 'teams');
    await mkdir(path.join(baseDir, 'supervision'), { recursive: true });
    await writeFile(
      path.join(baseDir, 'supervision', `${teamRunId}.json`),
      JSON.stringify({ teamRunId, paused: false, cancel: null }),
      'utf8',
    );

    await createTask(teamRunId, {
      subject: 'Reconcile revenue',
      description: 'Reconcile revenue against the ledger.',
      status: 'completed',
      owner: 'reviewer',
      metadata: {
        taskKey: 'reconcile',
        childSessionId: 'ses_reviewer',
        acceptanceCriteria: ['Totals match the ledger'],
      },
    }, config);
    await createTask(teamRunId, {
      subject: 'Explain variance',
      description: 'Explain every variance above the threshold.',
      status: 'in_progress',
      owner: 'reviewer',
      blockedBy: ['1'],
      metadata: { acceptanceCriteria: ['Every variance names its driver'] },
    }, config);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const artifacts = () => [{
    artifactId: 'artifact-1',
    teamRunId,
    taskId: '1',
    versionNumber: 2,
    contentHash: HASH('6'),
    mediaType: 'text/markdown',
    byteSize: 420,
    filename: 'reconciliation.md',
    provenance: {
      createdBy: 'agent',
      instanceId: 'reviewer',
      sourceRefs: ['ledger-2026-q1'],
      calculation: {
        inputsHash: HASH('7'),
        formula: 'sum(revenue)-sum(cost)',
        label: 'actual',
        validated: true,
      },
    },
    createdAt: NOW,
  }];

  const checks = () => [
    {
      evidenceId: 'evidence-gate',
      teamRunId,
      taskId: '1',
      kind: 'gate',
      status: 'pass',
      summary: 'Independent review passed the integrated candidate',
      createdAt: NOW,
    },
    {
      evidenceId: 'evidence-finance',
      teamRunId,
      taskId: '1',
      kind: 'finance',
      status: 'pass',
      summary: 'Variance calculation matched the ledger',
      createdAt: NOW,
    },
  ];

  const service = (overrides = {}) => createWorkspaceRunViewService({
    stateDir: root,
    bounds: BOUNDS,
    now: () => NOW,
    listArtifacts: async () => artifacts(),
    listChecks: async () => checks(),
    ...overrides,
  });

  it('projects tasks, agents, actors, baseline, candidate, artifacts and checks', async () => {
    const view = await service().read(teamRunId, { directory: workspace, anchorSessionId });

    expect(view.run.status).toBe('running');
    expect(view.run.goal.objective).toContain('Reconcile the quarter');
    expect(view.tasks.map((task) => task.id)).toEqual(['1', '2']);
    expect(view.tasks[1].blockedBy).toEqual(['1']);
    expect(view.tasks[1].owner).toBe('reviewer');
    expect(view.tasks[1].metadata.acceptanceCriteria).toEqual(['Every variance names its driver']);
    expect(view.tasks[1].status).toBe('in_progress');

    const lead = view.agents.find((agent) => agent.kind === 'team-lead');
    expect(lead.sessionId).toBe('ses_lead');
    expect(lead.model).toEqual({ providerID: 'test', modelID: 'lead-model' });
    const reviewer = view.agents.find((agent) => agent.kind === 'qa-review');
    expect(reviewer.sessionId).toBe('ses_reviewer');
    expect(reviewer.taskId).toBe('1');
    expect(reviewer.model).toEqual({ providerID: 'test', modelID: 'review-model', variant: 'high' });

    expect(view.actors.map((actor) => actor.kind)).toEqual(expect.arrayContaining(['team-lead', 'qa-review', 'watcher', 'ai-hr']));
    const watcher = view.actors.find((actor) => actor.kind === 'watcher');
    expect(watcher.status).toBe('running');

    expect(view.baseline.mode).toBe('snapshot-current-work');
    expect(view.baseline.untrackedFiles).toEqual(['notes.md']);
    expect(view.integration.status).toBe('ready');
    expect(view.integration.patches[0].status).toBe('applied');
    expect(view.artifacts[0].versionNumber).toBe(2);
    expect(view.artifacts[0].provenance.calculation).toMatchObject({
      formula: 'sum(revenue)-sum(cost)',
      label: 'actual',
      validated: true,
    });
    expect(view.checks.map((check) => check.kind)).toEqual(['gate', 'finance']);
    expect(view.approvals[0]).toMatchObject({ teamRunId, id: 'approval-1', action: 'push', status: 'pending' });
    expect(view.snapshot.written).toBe(true);
  });

  it('publishes the run-graph snapshot the Activity/DAG pane reads, without a completed controller child', async () => {
    const view = await service().read(teamRunId, { directory: workspace, anchorSessionId });

    const snapshotPath = path.join(workspace, '.omo', 'dag-runs', `${anchorSessionId}.snapshot.json`);
    const document = JSON.parse(await readFile(snapshotPath, 'utf8'));
    expect(document.sessionId).toBe(anchorSessionId);
    expect(document.workspace.teamRunId).toBe(teamRunId);
    expect(document.dag.runs[0].run_key).toBe(`workspace:${teamRunId}`);
    expect(document.dag.runs[0].nodes.find((node) => node.task_id === '2')).toMatchObject({
      state: 'running',
      depends_on: [document.dag.runs[0].nodes.find((node) => node.task_id === '1').id],
    });
    // The lead child has a session but no task tool part: team-core says it is
    // running, and the snapshot must not turn that into a completed node.
    const leadNode = document.dag.runs[0].nodes.find((node) => node.id === 'ses_lead');
    expect(leadNode).toMatchObject({ state: 'running', workspace_status: 'running' });
    expect(leadNode.state).not.toBe('completed');

    const app = express();
    registerRunGraphRoutes(app);
    const response = await request(app)
      .get('/api/run-graph/snapshot')
      .query({ directory: workspace, conversationId: anchorSessionId });
    expect(response.status).toBe(200);
    expect(response.body.workspace.teamRunId).toBe(teamRunId);
    expect(response.body.dag.runs[0].nodes.find((node) => node.id === 'ses_lead').state).toBe('running');
    expect(view.snapshot.written).toBe(true);
  });

  it('serves the view route and refuses a missing directory instead of guessing one', async () => {
    const app = express();
    registerWorkspaceRunViewRoutes(app, {
      resolveOptionalProjectDirectory: async (req) => (req.query.directory === undefined
        ? { error: 'directory is required' }
        : { directory: String(req.query.directory) }),
      getViewService: () => service(),
    });

    const missing = await request(app)
      .get(`/api/agent-workspace/runs/${teamRunId}/view`)
      .query({ anchorSessionId });
    expect(missing.status).toBe(422);
    expect(missing.body.code).toBe('run_view_directory_required');

    const ok = await request(app)
      .get(`/api/agent-workspace/runs/${teamRunId}/view`)
      .query({ directory: workspace, anchorSessionId });
    expect(ok.status).toBe(200);
    expect(ok.body.teamRunId).toBe(teamRunId);
    expect(ok.body.tasks.length).toBe(2);
    expect(ok.body.snapshot.written).toBe(true);
  });

  it('reuses the task-16 artifact store reader when one is supplied', async () => {
    const view = await service({
      listArtifacts: undefined,
      artifactStore: {
        list: async (input) => {
          expect(input.teamRunId).toBe(teamRunId);
          return artifacts();
        },
      },
    }).read(teamRunId, { directory: workspace, anchorSessionId });
    expect(view.artifacts[0]).toMatchObject({ versionNumber: 2, filename: 'reconciliation.md' });
    expect(view.unavailable.artifacts).toBeNull();
  });

  it('names an absent artifact/check reader instead of returning an empty success', async () => {
    const view = await service({ listArtifacts: undefined, listChecks: undefined }).read(teamRunId, {
      directory: workspace,
      anchorSessionId,
    });
    expect(view.artifacts).toEqual([]);
    expect(view.unavailable.artifacts).toBe('no_artifact_store');
    expect(view.unavailable.checks).toBe('no_evidence_store');
  });
});
