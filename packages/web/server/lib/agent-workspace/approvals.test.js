import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
import {
  WORKSPACE_APPROVAL_TTL_MS,
  WORKSPACE_CONSEQUENTIAL_ACTIONS,
  authorizeWorkspaceAction,
  decideWorkspaceApproval,
  requestWorkspaceApproval,
  runConsequentialWorkspaceAction,
} from './approvals.js';
import { IntegrationCandidateSchema, snapshotContentHash } from './contracts.js';
import { workspaceRevision } from './revision.js';

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const CANDIDATE_ID = 'candidate-1';
const TARGET = 'origin/main';
const USER = { kind: 'user', sub: 'user-1' };
const NOW = 1_800_000_000_000;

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
let emitted;

async function seedRun() {
  const spec = TeamSpecSchema.parse({
    name: 'approval-team',
    leadAgentId: 'lead',
    members: [{ kind: 'subagent_type', name: 'lead', subagent_type: 'lead' }],
  });
  await createRuntimeState(spec, 'ses_lead', 'user', config, RUN_ID);
  await createWorkspaceMetadata(RUN_ID, {
    goal: { objective: 'ship an approved candidate', strategy: 'workspace' },
  }, config);
}

async function seedCandidate(candidateId, revision) {
  const baseContent = {
    version: 1,
    candidateId,
    teamRunId: RUN_ID,
    baselineId: 'baseline-1',
    status: 'ready',
    baseCommit: git(repo, ['rev-parse', 'HEAD']),
    branch: 'alcode/integration',
    worktreePath: repo,
    revision,
    patches: [],
    conflicts: [],
    followUpTaskIds: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
  const content = IntegrationCandidateSchema.parse({ ...baseContent, contentHash: snapshotContentHash(baseContent) });
  await writeWorkspaceRecord(RUN_ID, 'integration_candidate', { content, id: candidateId }, config);
  await updateWorkspaceMetadata(RUN_ID, (current) => ({
    ...current,
    integrationCandidateId: candidateId,
    updatedAt: Math.max(NOW, current.updatedAt),
    revision: current.revision + 1,
  }), config);
  return content;
}

const binding = (overrides = {}) => ({
  teamRunId: RUN_ID,
  config,
  action: 'push',
  target: TARGET,
  integrationCandidateId: CANDIDATE_ID,
  authorityRoot,
  now: () => NOW,
  emitEvent: (event) => emitted.push(event),
  ...overrides,
});

const request = (overrides = {}) => requestWorkspaceApproval(binding({
  requestedBy: { kind: 'agent', instanceId: 'coder', sessionId: 'ses_coder' },
  ...overrides,
}));

const decide = (overrides = {}) => decideWorkspaceApproval(binding({ principal: USER, decision: 'approve', ...overrides }));

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-approval-'));
  repo = path.join(root, 'repo');
  authorityRoot = path.join(root, 'authority');
  emitted = [];
  await mkdir(repo, { recursive: true });
  await mkdir(path.join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['config', 'core.eol', 'lf']);
  await writeFile(path.join(repo, 'src', 'feature.txt'), 'the integrated feature\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'initial']);
  config = resolveTeamRuntimeConfig(path.join(root, 'state'), {
    maxMembers: 2,
    maxParallelMembers: 1,
    maxWallClockMinutes: 10,
  }).config;
  await ensureBaseDirs(config.base_dir);
  await seedRun();
  await seedCandidate(CANDIDATE_ID, workspaceRevision(repo));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('consequential workspace approvals', () => {
  it('pauses a push for the user and never executes it', async () => {
    const pending = await request();
    expect(pending).toMatchObject({ ok: true, status: 'approval_required', candidateId: CANDIDATE_ID });
    expect(pending.row).toMatchObject({ action: 'push', status: 'pending' });
    expect(pending.row.reason).toContain(TARGET);
    expect(pending.row.reason).toContain('requested by agent instance coder session ses_coder');

    const sidecar = await loadWorkspaceMetadata(RUN_ID, config);
    expect(sidecar.approvals).toEqual([
      expect.objectContaining({ id: pending.approvalId, action: 'push', status: 'pending' }),
    ]);
    expect(readApprovals(approvalAuthorityFor(repo, authorityRoot), '.').records).toEqual([]);
    expect(emitted.map((event) => event.type)).toEqual(['alcode:workspace.approval.updated']);
    expect(emitted[0].properties.teamRunId).toBe(RUN_ID);

    let executed = 0;
    const outcome = await runConsequentialWorkspaceAction(binding(), async () => { executed += 1; });
    expect(outcome).toMatchObject({ ok: false, code: 'approval_required', executed: false });
    expect(executed).toBe(0);
  });

  it('executes once after the user approves the exact action and target', async () => {
    const pending = await request();
    const decided = await decide({ displayedFingerprint: pending.fingerprint, reason: 'ship it' });
    expect(decided).toMatchObject({ ok: true, status: 'approved', approvalId: pending.approvalId });
    expect(decided.row).toMatchObject({ status: 'approved', decidedBy: 'alcode:user-1', decidedAt: NOW });

    const read = readApprovals(approvalAuthorityFor(repo, authorityRoot), '.');
    expect(read.ok).toBe(true);
    expect(read.records).toHaveLength(1);
    expect(read.records[0]).toMatchObject({
      status: 'approved',
      approvedBy: 'alcode:user-1',
      checkId: 'workspace-action:push',
      command: [TARGET, read.records[0].command[1]],
      timeoutMs: WORKSPACE_APPROVAL_TTL_MS,
      workspaceId: '.',
    });

    let executed = 0;
    const outcome = await runConsequentialWorkspaceAction(binding(), async (approval) => {
      executed += 1;
      return approval.action;
    });
    expect(outcome).toMatchObject({ ok: true, status: 'approved', executed: true, result: 'push' });
    expect(executed).toBe(1);
    expect(emitted.map((event) => event.properties.approval.status)).toEqual(['pending', 'approved']);
  });

  it('requires a new approval after the integrated candidate content changes', async () => {
    const pending = await request();
    await decide({ displayedFingerprint: pending.fingerprint });

    await writeFile(path.join(repo, 'src', 'feature.txt'), 'changed after approval\n');
    const nextRevision = workspaceRevision(repo);
    expect(nextRevision).not.toBe(pending.revision);

    // The canonical candidate was re-integrated: the recorded revision is current, but no user has
    // approved this new content yet.
    await seedCandidate('candidate-2', nextRevision);
    const needsApproval = await authorizeWorkspaceAction(binding({ integrationCandidateId: 'candidate-2' }));
    expect(needsApproval).toMatchObject({ ok: false, code: 'approval_required' });

    let executed = 0;
    const outcome = await runConsequentialWorkspaceAction(binding({ integrationCandidateId: 'candidate-2' }), async () => { executed += 1; });
    expect(outcome).toMatchObject({ ok: false, code: 'approval_required', executed: false });
    expect(executed).toBe(0);
  });

  it('refuses an edited candidate that was never re-integrated', async () => {
    const pending = await request();
    await decide({ displayedFingerprint: pending.fingerprint });
    await writeFile(path.join(repo, 'src', 'feature.txt'), 'edited outside integration\n');

    const outcome = await authorizeWorkspaceAction(binding());
    expect(outcome).toMatchObject({ ok: false, code: 'candidate_stale' });
    expect(outcome.reason).toContain('needs a new integration');
  });

  it('refuses an agent-originated approval and leaves the request pending', async () => {
    const pending = await request();
    const refused = await decideWorkspaceApproval(binding({
      principal: { kind: 'agent', sub: 'agent:coder', sid: 'ses_coder' },
      decision: 'approve',
      displayedFingerprint: pending.fingerprint,
    }));
    expect(refused).toMatchObject({ ok: false, code: 'agent_cannot_approve' });

    const sidecar = await loadWorkspaceMetadata(RUN_ID, config);
    expect(sidecar.approvals[0]).toMatchObject({ status: 'pending' });
    expect(readApprovals(approvalAuthorityFor(repo, authorityRoot), '.').records).toEqual([]);
    expect((await authorizeWorkspaceAction(binding())).code).toBe('approval_required');
  });

  it('refuses a decision from the requesting session even under a user principal', async () => {
    const requestedBySessionId = 'ses_agent_coder';
    await request();
    const refused = await decide({
      principal: { kind: 'user', sub: 'user-1', sid: requestedBySessionId },
      requestedBySessionId,
    });
    expect(refused).toMatchObject({ ok: false, code: 'agent_cannot_approve' });
  });

  it('leaves a rejected action unexecuted and records the denial', async () => {
    const pending = await request();
    const rejected = await decide({ decision: 'reject', displayedFingerprint: pending.fingerprint, reason: 'not yet' });
    expect(rejected).toMatchObject({ ok: true, status: 'rejected' });

    const read = readApprovals(approvalAuthorityFor(repo, authorityRoot), '.');
    expect(read.records[0]).toMatchObject({ status: 'rejected', approvedBy: 'alcode:user-1' });

    let executed = 0;
    const outcome = await runConsequentialWorkspaceAction(binding(), async () => { executed += 1; });
    expect(outcome).toMatchObject({ ok: false, code: 'approval_rejected', executed: false });
    expect(executed).toBe(0);
  });

  it('leaves an expired approval unexecuted', async () => {
    const pending = await request();
    await decide({ displayedFingerprint: pending.fingerprint });

    let executed = 0;
    const outcome = await runConsequentialWorkspaceAction(
      binding({ now: () => NOW + WORKSPACE_APPROVAL_TTL_MS + 1 }),
      async () => { executed += 1; },
    );
    expect(outcome).toMatchObject({ ok: false, code: 'approval_expired', executed: false });
    expect(executed).toBe(0);
  });

  it('records an expired pending request as a system rejection', async () => {
    const pending = await request();
    const outcome = await authorizeWorkspaceAction(binding({ now: () => NOW + WORKSPACE_APPROVAL_TTL_MS + 1 }));
    expect(outcome).toMatchObject({ ok: false, code: 'approval_expired' });

    const read = readApprovals(approvalAuthorityFor(repo, authorityRoot), '.');
    expect(read.records[0]).toMatchObject({ status: 'rejected', approvedBy: 'system:expiry' });
    const sidecar = await loadWorkspaceMetadata(RUN_ID, config);
    expect(sidecar.approvals[0]).toMatchObject({ status: 'rejected', decidedBy: 'system:expiry' });
    expect(pending.status).toBe('approval_required');
  });

  it('binds the approval to the target as well as the action and revision', async () => {
    const pending = await request();
    await decide({ displayedFingerprint: pending.fingerprint });
    const otherTarget = await authorizeWorkspaceAction(binding({ target: 'origin/release' }));
    expect(otherTarget).toMatchObject({ ok: false, code: 'approval_required' });
  });

  it('refuses an action outside the consequential vocabulary and an unknown candidate', async () => {
    const benign = await requestWorkspaceApproval(binding({ action: 'lint' }));
    expect(benign).toMatchObject({ ok: false, code: 'action_not_consequential' });

    const missing = await requestWorkspaceApproval(binding({ integrationCandidateId: 'candidate-missing' }));
    expect(missing).toMatchObject({ ok: false, code: 'candidate_unknown' });
  });

  it('does not treat a request as an approval, however often it repeats', async () => {
    const first = await request();
    const second = await request();
    expect(second).toMatchObject({ ok: true, status: 'approval_required', approvalId: first.approvalId });
    expect(emitted).toHaveLength(1);
    expect((await authorizeWorkspaceAction(binding())).code).toBe('approval_required');
  });

  it('refuses a stale displayed fingerprint', async () => {
    const pending = await request();
    const mismatch = await decide({ displayedFingerprint: 'f'.repeat(64) });
    expect(mismatch).toMatchObject({ ok: false, code: 'approval_fingerprint_mismatch' });
    expect(pending.fingerprint).toHaveLength(64);
  });

  it('pauses every mapped action until the user decides it', async () => {
    const fingerprints = new Set();
    for (const action of WORKSPACE_CONSEQUENTIAL_ACTIONS) {
      const pending = await request({ action, target: `${action}-target` });
      expect(pending).toMatchObject({ ok: true, status: 'approval_required' });
      fingerprints.add(pending.fingerprint);
      let executed = 0;
      const outcome = await runConsequentialWorkspaceAction(
        binding({ action, target: `${action}-target` }),
        async () => { executed += 1; },
      );
      expect(outcome).toMatchObject({ ok: false, code: 'approval_required', executed: false });
      expect(executed).toBe(0);
    }
    expect(fingerprints.size).toBe(WORKSPACE_CONSEQUENTIAL_ACTIONS.length);
  });

  it('has no input that auto-approves, including a permission mode or a caller-supplied decision', async () => {
    const pending = await request({
      autoApprove: true,
      approved: true,
      permissionMode: 'auto',
      status: 'approved',
    });
    expect(pending).toMatchObject({ ok: true, status: 'approval_required' });
    const outcome = await authorizeWorkspaceAction(binding({ autoApprove: true, permissionMode: 'auto' }));
    expect(outcome).toMatchObject({ ok: false, code: 'approval_required' });
    expect(readApprovals(approvalAuthorityFor(repo, authorityRoot), '.').records).toEqual([]);
  });
});
