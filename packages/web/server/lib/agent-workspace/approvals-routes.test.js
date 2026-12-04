import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ensureBaseDirs } from '../../../../omo-engine/team-core/src/team-registry/paths.ts';
import { createRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { TeamSpecSchema } from '../../../../omo-engine/team-core/src/types.ts';
import { writeWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import {
  createWorkspaceMetadata,
  loadWorkspaceMetadata,
  updateWorkspaceMetadata,
} from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { approvalAuthorityFor } from '../../../../omo-engine/senpi-task/src/verification/approval-authority.ts';
import { readApprovals } from '../../../../omo-engine/senpi-task/src/verification/approval-store.ts';
import { registerWorkspaceApprovalRoutes } from './approvals-routes.js';
import { IntegrationCandidateSchema, snapshotContentHash } from './contracts.js';
import { workspaceRevision } from './revision.js';

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const CANDIDATE_ID = 'candidate-1';
const TARGET = 'origin/main';
const NOW = 1_800_000_000_000;
const RUN_PATH = `/api/agent-workspace/runs/${RUN_ID}/approvals`;

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Alcode Test',
  GIT_AUTHOR_EMAIL: 'test@alcode.local',
  GIT_COMMITTER_NAME: 'Alcode Test',
  GIT_COMMITTER_EMAIL: 'test@alcode.local',
};

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();

let root;
let repo;
let config;
let authorityRoot;

async function seedRun() {
  const spec = TeamSpecSchema.parse({
    name: 'approval-routes-team',
    leadAgentId: 'lead',
    members: [{ kind: 'subagent_type', name: 'lead', subagent_type: 'lead' }],
  });
  await createRuntimeState(spec, 'ses_lead', 'user', config, RUN_ID);
  await createWorkspaceMetadata(RUN_ID, {
    goal: { objective: 'ship an approved candidate', strategy: 'workspace' },
  }, config);
  const baseContent = {
    version: 1,
    candidateId: CANDIDATE_ID,
    teamRunId: RUN_ID,
    baselineId: 'baseline-1',
    status: 'ready',
    baseCommit: git(repo, ['rev-parse', 'HEAD']),
    branch: 'alcode/integration',
    worktreePath: repo,
    revision: workspaceRevision(repo),
    patches: [],
    conflicts: [],
    followUpTaskIds: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
  const content = IntegrationCandidateSchema.parse({ ...baseContent, contentHash: snapshotContentHash(baseContent) });
  await writeWorkspaceRecord(RUN_ID, 'integration_candidate', { content, id: CANDIDATE_ID }, config);
  await updateWorkspaceMetadata(RUN_ID, (current) => ({
    ...current,
    integrationCandidateId: CANDIDATE_ID,
    updatedAt: Math.max(NOW, current.updatedAt),
    revision: current.revision + 1,
  }), config);
}

function makeApp(overrides = {}) {
  const app = express();
  registerWorkspaceApprovalRoutes(app, {
    requireAuth: (_req, _res, next) => next(),
    resolveRequestAlcoreSub: async () => 'user-1',
    resolveOptionalProjectDirectory: async () => ({ directory: repo, error: null }),
    configOf: () => config,
    authorityRoot,
    now: () => NOW,
    emitEvent: () => {},
    ...overrides,
  });
  return app;
}

const approvalBody = (overrides = {}) => ({
  action: 'deploy',
  target: TARGET,
  integrationCandidateId: CANDIDATE_ID,
  ...overrides,
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-approval-routes-'));
  repo = path.join(root, 'repo');
  authorityRoot = path.join(root, 'authority');
  await mkdir(repo, { recursive: true });
  await mkdir(path.join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['config', 'core.eol', 'lf']);
  await writeFile(path.join(repo, 'src', 'feature.txt'), 'deployable\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'initial']);
  config = resolveTeamRuntimeConfig(path.join(root, 'state'), {
    maxMembers: 2,
    maxParallelMembers: 1,
    maxWallClockMinutes: 10,
  }).config;
  await ensureBaseDirs(config.base_dir);
  await seedRun();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspace approval routes', () => {
  it('pauses a deploy through the request route', async () => {
    const response = await request(makeApp()).post(`${RUN_PATH}/request`).send(approvalBody());
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ ok: true, status: 'approval_required', candidateId: CANDIDATE_ID });
    const sidecar = await loadWorkspaceMetadata(RUN_ID, config);
    expect(sidecar.approvals[0]).toMatchObject({ action: 'deploy', status: 'pending' });
  });

  it('records the decision under the host subject, never the body', async () => {
    const app = makeApp();
    const pending = await request(app).post(`${RUN_PATH}/request`).send(approvalBody());
    const decided = await request(app)
      .post(`${RUN_PATH}/decision`)
      .send(approvalBody({
        decision: 'approve',
        displayedFingerprint: pending.body.fingerprint,
        approvedBy: 'agent:attacker',
        principal: { kind: 'agent', sub: 'agent:attacker' },
        revision: 'forged-revision',
      }));
    expect(decided.status).toBe(200);
    expect(decided.body).toMatchObject({ ok: true, status: 'approved', revision: pending.body.revision });

    const read = readApprovals(approvalAuthorityFor(repo, authorityRoot), '.');
    expect(read.records[0]).toMatchObject({ status: 'approved', approvedBy: 'alcode:user-1' });
    expect(read.records[0].command[1]).toBe(pending.body.revision);
    const sidecar = await loadWorkspaceMetadata(RUN_ID, config);
    expect(sidecar.approvals[0]).toMatchObject({ status: 'approved', decidedBy: 'alcode:user-1' });
  });

  it('refuses a request or decision without a verified subject', async () => {
    const app = makeApp({ resolveRequestAlcoreSub: async () => '' });
    const requested = await request(app).post(`${RUN_PATH}/request`).send(approvalBody());
    expect(requested.status).toBe(401);
    const decided = await request(app).post(`${RUN_PATH}/decision`).send(approvalBody({ decision: 'approve' }));
    expect(decided.status).toBe(401);
    expect((await loadWorkspaceMetadata(RUN_ID, config)).approvals).toEqual([]);
  });

  it('keeps the existing auth guard ahead of every handler', async () => {
    const app = makeApp({ requireAuth: (_req, res) => res.status(401).json({ error: 'Unauthorized' }) });
    const requested = await request(app).post(`${RUN_PATH}/request`).send(approvalBody());
    expect(requested.status).toBe(401);
  });

  it('refuses a decision for an action that was never requested', async () => {
    const response = await request(makeApp())
      .post(`${RUN_PATH}/decision`)
      .send(approvalBody({ decision: 'approve' }));
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('approval_not_requested');
  });

  it('refuses an unknown action and a non-ready candidate without writing an approval', async () => {
    const app = makeApp();
    const notConsequential = await request(app).post(`${RUN_PATH}/request`).send(approvalBody({ action: 'lint' }));
    expect(notConsequential.status).toBe(422);
    expect(notConsequential.body.code).toBe('action_not_consequential');
    expect((await loadWorkspaceMetadata(RUN_ID, config)).approvals).toEqual([]);
  });
});
