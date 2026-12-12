import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { captureBaseline } from '../../../../omo-engine/isolation-core/src/index.ts';
import { ensureBaseDirs } from '../../../../omo-engine/team-core/src/team-registry/paths.ts';
import { createRuntimeState, loadRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { loadWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import {
  createWorkspaceMetadata,
  loadWorkspaceMetadata,
} from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { TeamSpecSchema } from '../../../../omo-engine/team-core/src/types.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { createTeamTask, listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { IntegrationCandidateSchema } from './contracts.js';
import {
  cancelWorkspaceIsolation,
  cleanupWorkspaceIsolation,
  declareWorkspaceBaseline,
  integrateWorkspaceChanges,
  loadWorkspaceIsolationState,
  prepareWorkspaceIsolation,
  WorkspaceIsolationError,
} from './isolation.js';

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const CLEAN_RUN_ID = '22222222-2222-4222-8222-222222222222';
const UNCONFIRMED_RUN_ID = '33333333-3333-4333-8333-333333333333';
const CONCURRENT_RUN_IDS = [
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
  '66666666-6666-4666-8666-666666666666',
];
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Alcode Test',
  GIT_AUTHOR_EMAIL: 'test@alcode.local',
  GIT_COMMITTER_NAME: 'Alcode Test',
  GIT_COMMITTER_EMAIL: 'test@alcode.local',
};

let root;
let repo;
let homeDir;
let config;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();
}

async function seedRun(teamRunId) {
  const spec = TeamSpecSchema.parse({
    name: 'goal-team',
    leadAgentId: 'lead',
    members: [
      { kind: 'subagent_type', name: 'lead', subagent_type: 'lead' },
      { kind: 'subagent_type', name: 'coder', subagent_type: 'coder' },
      { kind: 'subagent_type', name: 'coder-two', subagent_type: 'coder' },
      { kind: 'subagent_type', name: 'reviewer', subagent_type: 'reviewer' },
    ],
  });
  await createRuntimeState(spec, 'ses_lead', 'user', config, teamRunId);
  await createWorkspaceMetadata(teamRunId, {
    goal: { objective: 'ship the feature', strategy: 'workspace' },
  }, config);
}

async function prepareWorkers(teamRunId, names) {
  return prepareWorkspaceIsolation({
    teamRunId,
    config,
    workspaceDirectory: repo,
    workers: names.map((name) => ({ name })),
    homeDir,
    preferred: 'rcopy',
  });
}

async function integrate(teamRunId, order) {
  const input = { teamRunId, config, homeDir, preferred: 'rcopy' };
  if (order !== undefined) input.order = order;
  return integrateWorkspaceChanges(input);
}

async function addTask(teamRunId, owner, taskKey) {
  return createTeamTask({ teamRunId, config }, {
    subject: `Task ${taskKey}`,
    description: `Do ${taskKey}`,
    status: 'pending',
    owner,
    metadata: { taskKey, instanceKey: owner, writeScope: ['src'] },
  });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-isolation-'));
  repo = path.join(root, 'repo');
  homeDir = path.join(root, 'home');
  await mkdir(repo, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['config', 'core.eol', 'lf']);
  // Exercises the private-config renderer's quoted-value path in every clone.
  git(repo, ['config', 'user.name', 'Alcode Test User']);
  await writeFile(path.join(repo, 'tracked.txt'), 'base\n');
  await writeFile(path.join(repo, 'other.txt'), 'other\n');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src', 'shared.txt'), 'line one\nline two\nline three\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'initial']);

  config = resolveTeamRuntimeConfig(path.join(root, 'state'), {
    maxMembers: 4,
    maxParallelMembers: 2,
    maxWallClockMinutes: 10,
  }).config;
  await ensureBaseDirs(config.base_dir);
  await seedRun(RUN_ID);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspace baseline isolation', () => {
  it('captures dirty tracked work and untracked user files in snapshot-current-work', async () => {
    await writeFile(path.join(repo, 'tracked.txt'), 'base\nchanged by the user\n');
    await writeFile(path.join(repo, 'untracked-user.txt'), 'user scratch\n');

    const declared = await declareWorkspaceBaseline({
      teamRunId: RUN_ID,
      config,
      workspaceDirectory: repo,
    });

    expect(declared.mode).toBe('snapshot-current-work');
    expect(declared.dirty).toBe(true);
    expect(declared.warnings).toEqual([]);
    expect(declared.baseCommit).toBe(git(repo, ['rev-parse', 'HEAD']));

    const record = await loadWorkspaceRecord(RUN_ID, 'baseline', declared.baselineId, config);
    expect(record.kind).toBe('baseline');
    expect(record.content.mode).toBe('snapshot-current-work');
    expect(record.content.untrackedFiles).toEqual(['untracked-user.txt']);
    expect(record.content.untrackedContentHash).toBe(sha256(declared.rawBaseline.root.untrackedPatch));
    expect(record.content.trackedContentHash).not.toBe(sha256(''));
    expect(record.content.contentRevision).toBe(
      `${record.content.baseCommit}+baseline-v1-${sha256(JSON.stringify([
        record.content.baseCommit,
        declared.rawBaseline.root.staged,
        declared.rawBaseline.root.unstaged,
        declared.rawBaseline.root.untrackedPatch,
        ['untracked-user.txt'],
      ]))}`,
    );
  });

  it('discovers nested repositories through index gitlinks without the submodule helper', async () => {
    const nested = path.join(repo, 'vendor', 'nested');
    await mkdir(nested, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: nested, env: GIT_ENV });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: nested, env: GIT_ENV });
    await writeFile(path.join(nested, 'nested.txt'), 'nested\n');
    execFileSync('git', ['add', '.'], { cwd: nested, env: GIT_ENV });
    execFileSync('git', ['commit', '-qm', 'nested'], { cwd: nested, env: GIT_ENV });
    const nestedHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: nested, encoding: 'utf8', env: GIT_ENV,
    }).trim();
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `160000,${nestedHead},vendor/nested`], {
      cwd: repo, env: GIT_ENV,
    });

    const baseline = await captureBaseline(repo);
    expect(baseline.nested).toEqual([]);
  });

  it('requires explicit confirmation for clean-repository and warns what is excluded', async () => {
    await writeFile(path.join(repo, 'tracked.txt'), 'base\nuncommitted\n');
    await writeFile(path.join(repo, 'untracked-user.txt'), 'excluded\n');

    await expect(declareWorkspaceBaseline({
      teamRunId: UNCONFIRMED_RUN_ID,
      config,
      workspaceDirectory: repo,
      mode: 'clean-repository',
    })).rejects.toMatchObject({ code: 'clean_repository_not_confirmed' });

    const clean = await declareWorkspaceBaseline({
      teamRunId: CLEAN_RUN_ID,
      config,
      workspaceDirectory: repo,
      mode: 'clean-repository',
      confirmCleanRepository: true,
    });

    expect(clean.mode).toBe('clean-repository');
    expect(clean.dirty).toBe(true);
    expect(clean.warnings).toHaveLength(1);
    expect(clean.warnings[0]).toMatchObject({
      code: 'clean_repository_excludes_uncommitted_work',
      dirty: true,
      excludedFiles: 2,
    });
    const record = await loadWorkspaceRecord(CLEAN_RUN_ID, 'baseline', clean.baselineId, config);
    expect(record.content.untrackedFiles).toEqual([]);
    expect(record.content.trackedContentHash).toBe(sha256('\0'));
    expect(record.content.contentRevision).toBe(
      `${clean.baseCommit}+baseline-v1-${sha256(JSON.stringify([clean.baseCommit, '', '', '', []]))}`,
    );
  });

  it('creates one independent sandbox per worker from the same dirty baseline and leaves the user checkout alone', async () => {
    await writeFile(path.join(repo, 'tracked.txt'), 'base\nuser baseline\n');
    await writeFile(path.join(repo, 'untracked-user.txt'), 'user file\n');

    const prepared = await prepareWorkers(RUN_ID, ['coder', 'coder-two']);
    expect(prepared.mode).toBe('snapshot-current-work');
    expect(prepared.warnings).toEqual([]);
    const coder = prepared.workers.find((worker) => worker.name === 'coder');
    const coderTwo = prepared.workers.find((worker) => worker.name === 'coder-two');
    expect(coder.worktreePath).not.toBe(coderTwo.worktreePath);
    for (const worker of prepared.workers) {
      expect(await readFile(path.join(worker.worktreePath, 'tracked.txt'), 'utf8')).toBe('base\nuser baseline\n');
      expect(await readFile(path.join(worker.worktreePath, 'untracked-user.txt'), 'utf8')).toBe('user file\n');
      expect(worker.baselineId).toBe(prepared.baselineId);
    }

    await writeFile(path.join(coder.worktreePath, 'coder-only.txt'), 'coder work\n');
    await writeFile(path.join(coderTwo.worktreePath, 'coder-two-only.txt'), 'second work\n');

    expect(existsSync(path.join(coder.worktreePath, 'coder-two-only.txt'))).toBe(false);
    expect(existsSync(path.join(coderTwo.worktreePath, 'coder-only.txt'))).toBe(false);

    // The user's checkout keeps only the user's own work.
    expect(existsSync(path.join(repo, 'coder-only.txt'))).toBe(false);
    expect(existsSync(path.join(repo, 'coder-two-only.txt'))).toBe(false);
    expect(await readFile(path.join(repo, 'tracked.txt'), 'utf8')).toBe('base\nuser baseline\n');
    expect(await readFile(path.join(repo, 'untracked-user.txt'), 'utf8')).toBe('user file\n');

    const sidecar = await loadWorkspaceMetadata(RUN_ID, config);
    expect(sidecar.baselineId).toBe(prepared.baselineId);
    const runtime = await loadRuntimeState(RUN_ID, config);
    for (const worker of prepared.workers) {
      expect(runtime.members.find((member) => member.name === worker.name).worktreePath).toBe(worker.worktreePath);
    }
    const state = await loadWorkspaceIsolationState({ teamRunId: RUN_ID, config });
    expect(state.manifest.workers.map((worker) => worker.directory).sort()).toEqual(
      prepared.workers.map((worker) => worker.worktreePath).sort(),
    );
  });

  it('prepares several two-worker runs concurrently without racing on clone Git metadata', async () => {
    for (const teamRunId of CONCURRENT_RUN_IDS) await seedRun(teamRunId);

    const preparedRuns = await Promise.all(CONCURRENT_RUN_IDS.map((teamRunId) => (
      prepareWorkspaceIsolation({
        teamRunId,
        config,
        workspaceDirectory: repo,
        workers: [{ name: 'coder' }, { name: 'coder-two' }],
        homeDir,
        preferred: 'rcopy',
      })
    )));

    const allPaths = preparedRuns.flatMap((run) => run.workers.map((worker) => worker.worktreePath));
    expect(new Set(allPaths).size).toBe(allPaths.length);
    for (const run of preparedRuns) {
      expect(run.workers).toHaveLength(2);
      for (const worker of run.workers) {
        expect(existsSync(worker.worktreePath)).toBe(true);
        // The one-write private config preserves a quoted value verbatim.
        expect(execFileSync('git', ['-C', worker.worktreePath, 'config', 'user.name'], {
          encoding: 'utf8', env: GIT_ENV,
        }).trim()).toBe('Alcode Test User');
      }
    }
    // The source checkout is still clean and no worktree registration leaks.
    expect(git(repo, ['status', '--porcelain'])).toBe('');
    expect(git(repo, ['worktree', 'list', '--porcelain']).match(/^worktree /gm) ?? []).toHaveLength(1);
  });

  it('gives clean-repository workers HEAD only while the user retains uncommitted work', async () => {
    await writeFile(path.join(repo, 'tracked.txt'), 'base\nuncommitted\n');
    await writeFile(path.join(repo, 'untracked-user.txt'), 'excluded\n');
    await seedRun(CLEAN_RUN_ID);

    const prepared = await prepareWorkspaceIsolation({
      teamRunId: CLEAN_RUN_ID,
      config,
      workspaceDirectory: repo,
      workers: [{ name: 'coder' }, { name: 'coder-two' }],
      mode: 'clean-repository',
      confirmCleanRepository: true,
      homeDir,
    });

    expect(prepared.mode).toBe('clean-repository');
    expect(prepared.warnings[0]).toMatchObject({ code: 'clean_repository_excludes_uncommitted_work' });
    for (const worker of prepared.workers) {
      expect(await readFile(path.join(worker.worktreePath, 'tracked.txt'), 'utf8')).toBe('base\n');
      expect(existsSync(path.join(worker.worktreePath, 'untracked-user.txt'))).toBe(false);
    }
    expect(await readFile(path.join(repo, 'tracked.txt'), 'utf8')).toBe('base\nuncommitted\n');
    expect(await readFile(path.join(repo, 'untracked-user.txt'), 'utf8')).toBe('excluded\n');
  });
});

describe('canonical integration', () => {
  it('applies independent worker patches in the declared order to one candidate', async () => {
    const prepared = await prepareWorkers(RUN_ID, ['coder', 'coder-two']);
    const coder = prepared.workers.find((worker) => worker.name === 'coder');
    const coderTwo = prepared.workers.find((worker) => worker.name === 'coder-two');
    const firstTask = await addTask(RUN_ID, 'coder', 'first');
    const secondTask = await addTask(RUN_ID, 'coder-two', 'second');

    await writeFile(path.join(coder.worktreePath, 'src', 'first.txt'), 'first work\n');
    await writeFile(path.join(coderTwo.worktreePath, 'src', 'second.txt'), 'second work\n');

    const candidate = await integrate(RUN_ID, ['coder', 'coder-two']);

    expect(candidate.status).toBe('ready');
    expect(candidate.conflicts).toEqual([]);
    expect(candidate.followUpTaskIds).toEqual([]);
    expect(candidate.patches.map((patch) => patch.order)).toEqual([0, 1]);
    expect(candidate.patches.map((patch) => patch.taskId)).toEqual([firstTask.id, secondTask.id]);
    expect(candidate.patches.map((patch) => patch.status)).toEqual(['applied', 'applied']);
    expect(candidate.revision).toMatch(/\+v2-[a-f0-9]{64}$/);

    expect(await readFile(path.join(candidate.worktreePath, 'src', 'first.txt'), 'utf8')).toBe('first work\n');
    expect(await readFile(path.join(candidate.worktreePath, 'src', 'second.txt'), 'utf8')).toBe('second work\n');
    expect(existsSync(path.join(repo, 'src', 'first.txt'))).toBe(false);
    expect(existsSync(path.join(repo, 'src', 'second.txt'))).toBe(false);

    const record = await loadWorkspaceRecord(RUN_ID, 'integration_candidate', candidate.candidateId, config);
    expect(IntegrationCandidateSchema.safeParse(record.content).success).toBe(true);
    expect(record.content).toMatchObject({
      status: 'ready',
      baselineId: prepared.baselineId,
      revision: candidate.revision,
      worktreePath: candidate.worktreePath,
    });
    const sidecar = await loadWorkspaceMetadata(RUN_ID, config);
    expect(sidecar.integrationCandidateId).toBe(candidate.candidateId);
  });

  it('turns a rejected patch into a conflict follow-up task and retains the unmerged work', async () => {
    const prepared = await prepareWorkers(RUN_ID, ['coder', 'coder-two']);
    const coder = prepared.workers.find((worker) => worker.name === 'coder');
    const coderTwo = prepared.workers.find((worker) => worker.name === 'coder-two');
    const firstTask = await addTask(RUN_ID, 'coder', 'first');
    const secondTask = await addTask(RUN_ID, 'coder-two', 'second');

    await writeFile(path.join(coder.worktreePath, 'src', 'shared.txt'), 'line one\ncoder edit\nline three\n');
    await writeFile(path.join(coderTwo.worktreePath, 'src', 'shared.txt'), 'line one\nsecond coder edit\nline three\n');

    const candidate = await integrate(RUN_ID, ['coder', 'coder-two']);

    expect(candidate.status).toBe('blocked');
    expect(candidate.patches.map((patch) => patch.taskId)).toEqual([firstTask.id, secondTask.id]);
    expect(candidate.patches.map((patch) => patch.status)).toEqual(['applied', 'conflict']);
    expect(candidate.conflicts).toHaveLength(1);
    expect(candidate.conflicts[0].taskId).toBe(secondTask.id);
    expect(candidate.conflicts[0].paths).toContain('src/shared.txt');
    expect(candidate.followUpTaskIds).toHaveLength(1);
    expect(candidate.conflicts[0].followUpTaskId).toBe(candidate.followUpTaskIds[0]);

    // The first worker's patch is in the candidate; the second worker's is not dropped.
    expect(await readFile(path.join(candidate.worktreePath, 'src', 'shared.txt'), 'utf8')).toBe(
      'line one\ncoder edit\nline three\n',
    );
    expect(await readFile(path.join(coderTwo.worktreePath, 'src', 'shared.txt'), 'utf8')).toBe(
      'line one\nsecond coder edit\nline three\n',
    );

    const tasks = await listTeamTasks({ teamRunId: RUN_ID, config });
    const followUp = tasks.find((task) => task.id === candidate.followUpTaskIds[0]);
    expect(followUp).toMatchObject({ status: 'pending', owner: 'coder-two' });
    expect(followUp.metadata).toMatchObject({
      kind: 'integration-conflict',
      worker: 'coder-two',
      integrationCandidateId: candidate.candidateId,
      baselineId: prepared.baselineId,
    });
    expect(followUp.metadata.writeScope).toContain('src/shared.txt');

    const state = await loadWorkspaceIsolationState({ teamRunId: RUN_ID, config });
    expect(state.manifest.workers.find((worker) => worker.name === 'coder').state).toBe('integrated');
    expect(state.manifest.workers.find((worker) => worker.name === 'coder-two').state).toBe('conflict');
    expect(state.manifest.integration.state).toBe('blocked');
    expect(state.candidateRecord.content.status).toBe('blocked');
  });
});

describe('clean-repository integration', () => {
  it('integrates and cleans a clean-repository run without creating a user branch or touching its dirty tree', async () => {
    await writeFile(path.join(repo, 'tracked.txt'), 'base\nuser dirty\n');
    await writeFile(path.join(repo, 'untracked-user.txt'), 'excluded\n');
    await seedRun(CLEAN_RUN_ID);
    const prepared = await prepareWorkspaceIsolation({
      teamRunId: CLEAN_RUN_ID,
      config,
      workspaceDirectory: repo,
      workers: [{ name: 'coder' }, { name: 'coder-two' }],
      mode: 'clean-repository',
      confirmCleanRepository: true,
    });
    const coder = prepared.workers.find((worker) => worker.name === 'coder');
    const coderTwo = prepared.workers.find((worker) => worker.name === 'coder-two');
    await addTask(CLEAN_RUN_ID, 'coder', 'first');
    await addTask(CLEAN_RUN_ID, 'coder-two', 'second');
    await writeFile(path.join(coder.worktreePath, 'src', 'first.txt'), 'first work\n');
    await writeFile(path.join(coderTwo.worktreePath, 'src', 'second.txt'), 'second work\n');

    const candidate = await integrate(CLEAN_RUN_ID);

    expect(candidate.status).toBe('ready');
    expect(candidate.branch).toBe(`workspace/${CLEAN_RUN_ID}/integration`);
    expect(git(repo, ['branch', '--list', candidate.branch])).toContain(candidate.branch);
    expect(await readFile(path.join(candidate.worktreePath, 'src', 'first.txt'), 'utf8')).toBe('first work\n');
    expect(await readFile(path.join(candidate.worktreePath, 'src', 'second.txt'), 'utf8')).toBe('second work\n');
    expect(await readFile(path.join(repo, 'tracked.txt'), 'utf8')).toBe('base\nuser dirty\n');

    const cleanup = await cleanupWorkspaceIsolation({
      teamRunId: CLEAN_RUN_ID,
      config,
      includeCandidate: true,
    });

    expect(cleanup.removed.sort()).toEqual([
      ...prepared.workers.map((worker) => worker.worktreePath),
      candidate.worktreePath,
    ].sort());
    for (const worker of prepared.workers) expect(existsSync(worker.worktreePath)).toBe(false);
    expect(existsSync(candidate.worktreePath)).toBe(false);
    expect(git(repo, ['branch', '--list', candidate.branch])).toBe('');
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain('integration-worktree');
    expect(await readFile(path.join(repo, 'tracked.txt'), 'utf8')).toBe('base\nuser dirty\n');
    expect(await readFile(path.join(repo, 'untracked-user.txt'), 'utf8')).toBe('excluded\n');
  });
});

describe('cancellation and cleanup', () => {
  it('retains unmerged worktrees and stops owned children on cancel', async () => {
    const prepared = await prepareWorkers(RUN_ID, ['coder', 'coder-two']);
    const coder = prepared.workers.find((worker) => worker.name === 'coder');
    await writeFile(path.join(coder.worktreePath, 'src', 'unfinished.txt'), 'unfinished\n');

    let stopped = null;
    const result = await cancelWorkspaceIsolation({
      teamRunId: RUN_ID,
      config,
      reason: 'user cancelled',
      stopOwnedChildren: async (request) => {
        stopped = request;
      },
    });

    expect(stopped).toEqual({ teamRunId: RUN_ID, reason: 'user cancelled' });
    expect(result.stoppedChildren).toBe(true);
    expect(result.retained.sort()).toEqual(prepared.workers.map((worker) => worker.worktreePath).sort());
    for (const worker of prepared.workers) {
      expect(existsSync(worker.worktreePath)).toBe(true);
    }
    expect(await readFile(path.join(coder.worktreePath, 'src', 'unfinished.txt'), 'utf8')).toBe('unfinished\n');
    const state = await loadWorkspaceIsolationState({ teamRunId: RUN_ID, config });
    expect(state.manifest.workers.map((worker) => worker.state)).toEqual(['retained', 'retained']);
  });

  it('cleans only integrated sandboxes and never touches unrelated files or worktrees', async () => {
    const prepared = await prepareWorkers(RUN_ID, ['coder', 'coder-two']);
    const coder = prepared.workers.find((worker) => worker.name === 'coder');
    const coderTwo = prepared.workers.find((worker) => worker.name === 'coder-two');
    await addTask(RUN_ID, 'coder', 'first');
    await addTask(RUN_ID, 'coder-two', 'second');
    await writeFile(path.join(coder.worktreePath, 'src', 'first.txt'), 'first work\n');
    await writeFile(path.join(coderTwo.worktreePath, 'src', 'second.txt'), 'second work\n');
    const candidate = await integrate(RUN_ID);
    expect(candidate.status).toBe('ready');

    const unrelatedWorktree = path.join(root, 'unrelated-worktree');
    git(repo, ['worktree', 'add', '--detach', unrelatedWorktree, 'HEAD']);
    const unrelatedFile = path.join(root, 'unrelated-user-file.txt');
    await writeFile(unrelatedFile, 'do not delete\n');
    await writeFile(path.join(repo, 'user-notes.txt'), 'user notes\n');

    const result = await cleanupWorkspaceIsolation({ teamRunId: RUN_ID, config });

    expect(result.removed.sort()).toEqual(prepared.workers.map((worker) => worker.worktreePath).sort());
    for (const worker of prepared.workers) {
      expect(existsSync(worker.worktreePath)).toBe(false);
    }
    expect(existsSync(unrelatedWorktree)).toBe(true);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).toContain('unrelated-worktree');
    expect(await readFile(unrelatedFile, 'utf8')).toBe('do not delete\n');
    expect(await readFile(path.join(repo, 'user-notes.txt'), 'utf8')).toBe('user notes\n');
    // The candidate checkout stays for the quality gate until asked otherwise.
    expect(existsSync(candidate.worktreePath)).toBe(true);
    expect(await readFile(path.join(candidate.worktreePath, 'src', 'first.txt'), 'utf8')).toBe('first work\n');
  });

  it('retains a conflicted sandbox during cleanup', async () => {
    const prepared = await prepareWorkers(RUN_ID, ['coder', 'coder-two']);
    const coder = prepared.workers.find((worker) => worker.name === 'coder');
    const coderTwo = prepared.workers.find((worker) => worker.name === 'coder-two');
    await writeFile(path.join(coder.worktreePath, 'src', 'shared.txt'), 'line one\ncoder edit\nline three\n');
    await writeFile(path.join(coderTwo.worktreePath, 'src', 'shared.txt'), 'line one\nsecond coder edit\nline three\n');
    const candidate = await integrate(RUN_ID);
    expect(candidate.status).toBe('blocked');

    const result = await cleanupWorkspaceIsolation({ teamRunId: RUN_ID, config });

    expect(result.removed).toEqual([coder.worktreePath]);
    expect(result.retained.some((entry) => entry.directory === coderTwo.worktreePath && entry.reason === 'state_conflict')).toBe(true);
    expect(existsSync(coder.worktreePath)).toBe(false);
    expect(existsSync(coderTwo.worktreePath)).toBe(true);
    expect(await readFile(path.join(coderTwo.worktreePath, 'src', 'shared.txt'), 'utf8')).toBe(
      'line one\nsecond coder edit\nline three\n',
    );
  });

  it('fails visibly on a corrupt manifest instead of reading an empty run', async () => {
    await prepareWorkers(RUN_ID, ['coder']);
    const manifestPath = path.join(root, 'state', 'teams', 'runtime', RUN_ID, 'isolation', 'manifest.json');
    await writeFile(manifestPath, '{"version":1');

    await expect(loadWorkspaceIsolationState({ teamRunId: RUN_ID, config })).rejects.toBeInstanceOf(WorkspaceIsolationError);
    await expect(loadWorkspaceIsolationState({ teamRunId: RUN_ID, config })).rejects.toMatchObject({
      code: 'workspace_isolation_manifest_corrupt',
    });
  });
});
