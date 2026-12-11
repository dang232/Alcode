/**
 * isolation.js — declared baselines, per-worker sandboxes and one canonical candidate.
 *
 * The Agent Workspace must never run two code workers against one mutable
 * checkout, and it must never silently start from clean HEAD. This module owns
 * that policy and the orchestration around it; the mechanics stay in the
 * existing owners:
 *
 * - `isolation-core` captures the starting tree (`captureBaseline`), creates a
 *   dirty-baseline clone per worker (`ensureIsolation`) and renders/applies the
 *   worker delta (`captureDeltaPatch`, `mergeIsolatedChanges`).
 * - team-core keeps the run state, the tasklist, the immutable baseline and
 *   integration records (`writeWorkspaceRecord`) and the `worktreePath` member
 *   field. The native team adapter already forwards `member.worktreePath` to the
 *   canonical session factory.
 * - `contracts.js` owns the persisted Baseline/IntegrationCandidate shapes and
 *   `revision.js` computes the content-sensitive revision of the candidate root.
 *
 * No second isolation engine, worktree manager, merge engine, scheduler or task
 * store lives here: every state change goes through the modules above.
 *
 * Baseline modes
 * --------------
 * `snapshot-current-work` (default, and the only automatic choice) captures
 * HEAD plus staged and unstaged tracked modifications plus every untracked,
 * non-ignored file. Ignored files and embedded repository contents (reported by
 * Git as one directory entry) are excluded; nested repositories are captured
 * separately as their own baselines.
 *
 * `clean-repository` is explicit only. The caller must pass
 * `confirmCleanRepository: true`, and the returned warning names exactly what is
 * excluded. A dirty checkout in this mode is never a silent clean start.
 *
 * Sandboxes
 * ---------
 * A snapshot-current-work run clones the dirty baseline through isolation-core,
 * one clone per writing worker plus one integration clone. A clean-repository
 * run uses detached Git worktrees at HEAD; the existing team-core manager's
 * path guard rejects the absolute and deeply-relative state paths a run needs,
 * so this module issues the same primitive Git command with the same ownership
 * rules and records the worktree in the run's own manifest.
 *
 * Integration
 * -----------
 * Worker patches are applied in a declared order to one canonical integration
 * root. A rejected patch is a conflict: the candidate is `blocked`, the worker
 * checkout is retained, and a follow-up task is written to the same team-core
 * tasklist. Work is never dropped from the candidate silently.
 *
 * Cancellation retains every sandbox (the run supervisor owns stopping child
 * sessions); cleanup only removes entries this run created, after their patches
 * were integrated, and only after verifying their ownership marker or Git
 * worktree registration. Unrelated files and worktrees are never touched.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import {
  ApfsBackend,
  BlockCloneBackend,
  BtrfsBackend,
  OverlayfsBackend,
  RcopyBackend,
  ReflinkBackend,
  ZfsBackend,
  captureBaseline,
  captureDeltaPatch,
  ensureIsolation,
  mergeIsolatedChanges,
  parseDiffGitLinePaths,
  runGit,
} from '../../../../omo-engine/isolation-core/src/index.ts';
import { getRuntimeStateDir, getWorktreeDir, resolveBaseDir } from '../../../../omo-engine/team-core/src/team-registry/paths.ts';
import { atomicWrite, withLock } from '../../../../omo-engine/team-core/src/team-state-store/locks.ts';
import { loadRuntimeState, transitionRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import {
  WorkspaceMetadataError,
  WorkspaceRecordError,
  loadWorkspaceRecord,
  updateWorkspaceMetadata,
  writeWorkspaceRecord,
} from '../../../../omo-engine/team-core/src/team-workspace-store/index.ts';
import { createTeamTask, listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import {
  BaselineSchema,
  IntegrationCandidateSchema,
  snapshotContentHash,
} from './contracts.js';
import { workspaceRevision } from './revision.js';

export const WORKSPACE_ISOLATION_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_workspace_isolation_request',
  notAGitCheckout: 'workspace_isolation_not_git',
  invalidBaselineMode: 'invalid_workspace_baseline_mode',
  cleanModeNotConfirmed: 'clean_repository_not_confirmed',
  baselineMissing: 'workspace_baseline_missing',
  baselineDrift: 'workspace_baseline_drift',
  sidecarMissing: 'workspace_sidecar_missing',
  manifestCorrupt: 'workspace_isolation_manifest_corrupt',
  workerDuplicate: 'workspace_isolation_worker_duplicate',
  workerReused: 'workspace_isolation_worker_reused',
  integrationOrderInvalid: 'workspace_integration_order_invalid',
  integrationFailed: 'workspace_integration_failed',
  cleanupRefused: 'workspace_isolation_cleanup_refused',
});

export class WorkspaceIsolationError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'WorkspaceIsolationError';
    this.code = code;
    if (isPlainObject(details)) this.details = Object.freeze({ ...details });
  }
}

const BASELINE_MODES = Object.freeze(['snapshot-current-work', 'clean-repository']);
const DEFAULT_BASELINE_MODE = 'snapshot-current-work';

const VIOLATION_CODES = WORKSPACE_ISOLATION_ERROR_CODES;
const CLEAN_MODE_WARNING = 'clean_repository_excludes_uncommitted_work';
const MANIFEST_VERSION = 1;
const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const BRANCH_PREFIX = 'workspace/';
const ISOLATION_OWNER_FILE = '.omo-isolation-owner.json';

const isFunctionValue = (value) => Object.prototype.toString.call(value).endsWith('Function]');
const isEnoent = (error) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const sorted = (values) => [...values].sort();
const nowOf = (clock) => (isFunctionValue(clock) ? clock() : Date.now());
const canonicalGitPath = (value) => path.resolve(value).replace(/\\/g, '/');

const invalid = (message, details) =>
  new WorkspaceIsolationError(VIOLATION_CODES.invalidRequest, message, details);

const baselineMissing = (message) =>
  new WorkspaceIsolationError(VIOLATION_CODES.baselineMissing, message);

const manifestCorrupt = (message, cause) => {
  const error = new WorkspaceIsolationError(VIOLATION_CODES.manifestCorrupt, message);
  if (cause !== undefined) error.cause = cause;
  return error;
};

// ============== internal shapes ==============

const WarningSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  dirty: z.boolean().optional(),
  excludedFiles: z.number().int().nonnegative().optional(),
}).strict();

const SandboxKindSchema = z.enum(['isolation-clone', 'git-worktree']);
const SandboxStateSchema = z.enum(['prepared', 'integrated', 'conflict', 'failed', 'retained', 'removed']);

const WorkerEntrySchema = z.object({
  name: z.string().min(1),
  kind: SandboxKindSchema,
  directory: z.string().min(1),
  baseCommit: z.string(),
  state: SandboxStateSchema,
  updatedAt: z.number().int().positive(),
  baseDir: z.string().min(1).optional(),
  mergedDir: z.string().min(1).optional(),
  backend: z.string().min(1).optional(),
  isolationId: z.string().min(1).optional(),
}).strict();

const IntegrationEntrySchema = z.object({
  kind: SandboxKindSchema,
  directory: z.string().min(1),
  baseCommit: z.string(),
  branch: z.string().min(1),
  state: z.enum(['prepared', 'ready', 'blocked', 'failed', 'retained', 'removed']),
  updatedAt: z.number().int().positive(),
  baseDir: z.string().min(1).optional(),
  mergedDir: z.string().min(1).optional(),
  backend: z.string().min(1).optional(),
  isolationId: z.string().min(1).optional(),
  candidateId: z.string().min(1).optional(),
}).strict();

const ManifestSchema = z.object({
  version: z.literal(MANIFEST_VERSION),
  teamRunId: z.string().uuid(),
  repoRoot: z.string().min(1),
  mode: z.enum(BASELINE_MODES),
  baselineId: z.string().min(1),
  baselineContentRevision: z.string().min(1),
  baseCommit: z.string(),
  warnings: z.array(WarningSchema).default([]),
  workers: z.array(WorkerEntrySchema).default([]),
  integration: IntegrationEntrySchema.optional(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
}).strict();

function defaultBackends() {
  return [
    new ApfsBackend(),
    new BtrfsBackend(),
    new ZfsBackend(),
    new ReflinkBackend(),
    new OverlayfsBackend(),
    new BlockCloneBackend(),
    new RcopyBackend(),
  ];
}

function runDirOf(teamRunId, config) {
  return getRuntimeStateDir(resolveBaseDir(config), teamRunId);
}

function isolationDirOf(teamRunId, config) {
  return path.join(runDirOf(teamRunId, config), 'isolation');
}

function manifestPathOf(teamRunId, config) {
  return path.join(isolationDirOf(teamRunId, config), 'manifest.json');
}

function rawBaselinePathOf(teamRunId, config) {
  return path.join(isolationDirOf(teamRunId, config), 'baseline.json');
}

function integrationWorktreePathOf(teamRunId, config) {
  return path.join(runDirOf(teamRunId, config), 'integration-worktree');
}

function integrationBranchOf(teamRunId) {
  return `${BRANCH_PREFIX}${teamRunId}/integration`;
}

function workerIsolationId(teamRunId, workerName) {
  return `${teamRunId}-worker-${workerName}`;
}

function integrationIsolationId(teamRunId) {
  return `${teamRunId}-integration`;
}

// ============== baseline reading ==============

async function resolveCheckout(workspaceDirectory) {
  const directory = asNonEmptyString(workspaceDirectory);
  if (directory === null) throw invalid('workspaceDirectory is required');
  try {
    const result = await runGit(['rev-parse', '--show-toplevel'], { cwd: directory });
    const repoRoot = result.stdout.toString().trim();
    return repoRoot.length > 0 ? repoRoot : null;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'isolation_unavailable') return null;
    return null;
  }
}

function repoDirty(repoBaseline) {
  return repoBaseline.staged.trim().length > 0
    || repoBaseline.unstaged.trim().length > 0
    || repoBaseline.untrackedFiles.length > 0;
}

function worktreeDirty(baseline) {
  return repoDirty(baseline.root) || baseline.nested.some((entry) => repoDirty(entry.baseline));
}

function cleanRepoBaseline(repoBaseline) {
  return {
    repoRoot: repoBaseline.repoRoot,
    headCommit: repoBaseline.headCommit,
    staged: '',
    unstaged: '',
    untrackedFiles: [],
    untrackedPatch: '',
  };
}

function cleanWorktreeBaseline(baseline) {
  // HEAD-only: untracked embedded repositories are outside the clean baseline,
  // so a clean worktree carries no nested repository baseline to replay.
  return { root: cleanRepoBaseline(baseline.root), nested: [] };
}

/**
 * Content-sensitive identity of one repository's captured baseline. The patch
 * bytes are the working-tree content Git will replay; the path list is sorted
 * so the same baseline captured in two clones yields one revision.
 */
function repoBaselineRevision(repoBaseline) {
  return `${repoBaseline.headCommit || 'unborn'}+baseline-v1-${sha256(JSON.stringify([
    repoBaseline.headCommit,
    repoBaseline.staged,
    repoBaseline.unstaged,
    repoBaseline.untrackedPatch,
    sorted(repoBaseline.untrackedFiles),
  ]))}`;
}

function sameRepoBaseline(left, right) {
  return left.headCommit === right.headCommit
    && left.staged === right.staged
    && left.unstaged === right.unstaged
    && left.untrackedPatch === right.untrackedPatch
    && sorted(left.untrackedFiles).join('\0') === sorted(right.untrackedFiles).join('\0');
}

function sameWorktreeBaseline(left, right) {
  if (!sameRepoBaseline(left.root, right.root)) return false;
  if (left.nested.length !== right.nested.length) return false;
  const byPath = new Map(right.nested.map((entry) => [entry.relativePath, entry.baseline]));
  return left.nested.every((entry) => {
    const candidate = byPath.get(entry.relativePath);
    return candidate !== undefined && sameRepoBaseline(entry.baseline, candidate);
  });
}

function baselineRecordContent(input) {
  const { baselineId, teamRunId, mode, baseline, capturedAt } = input;
  return BaselineSchema.parse({
    version: 1,
    baselineId,
    teamRunId,
    mode,
    baseCommit: baseline.root.headCommit,
    contentRevision: repoBaselineRevision(baseline.root),
    trackedContentHash: sha256(`${baseline.root.staged}\0${baseline.root.unstaged}`),
    untrackedContentHash: sha256(baseline.root.untrackedPatch),
    untrackedFiles: sorted(baseline.root.untrackedFiles),
    nested: baseline.nested.map((entry) => ({
      relativePath: entry.relativePath,
      baseCommit: entry.baseline.headCommit,
      contentRevision: repoBaselineRevision(entry.baseline),
      trackedContentHash: sha256(`${entry.baseline.staged}\0${entry.baseline.unstaged}`),
      untrackedContentHash: sha256(entry.baseline.untrackedPatch),
    })),
    provenance: {
      capturedAt,
      capturedBy: input.capturedBy,
      source: baseline.root.repoRoot,
    },
    createdAt: capturedAt,
  });
}

function baselineIdOf(teamRunId, repoRoot, mode, contentRevision) {
  return `baseline-${sha256([teamRunId, repoRoot, mode, contentRevision].join('\0')).slice(0, 32)}`;
}

// ============== manifest ==============

async function readManifest(teamRunId, config) {
  let content;
  try {
    content = await readFile(manifestPathOf(teamRunId, config), 'utf8');
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }

  let parsedJson;
  try {
    parsedJson = JSON.parse(content);
  } catch (error) {
    throw manifestCorrupt(`isolation manifest for ${teamRunId} is not valid JSON`, error);
  }
  const parsed = ManifestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw manifestCorrupt(`isolation manifest for ${teamRunId} is invalid: ${parsed.error.message}`);
  }
  if (parsed.data.teamRunId !== teamRunId) {
    throw manifestCorrupt(`isolation manifest belongs to ${parsed.data.teamRunId}, not ${teamRunId}`);
  }
  return parsed.data;
}

async function writeManifest(teamRunId, config, manifest) {
  const parsed = ManifestSchema.parse(manifest);
  await mkdir(isolationDirOf(teamRunId, config), { recursive: true, mode: 0o700 });
  await atomicWrite(manifestPathOf(teamRunId, config), `${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}

async function requireManifest(teamRunId, config) {
  const manifest = await readManifest(teamRunId, config);
  if (manifest === null) throw baselineMissing(`no isolation manifest exists for ${teamRunId}`);
  return manifest;
}

async function writeRawBaseline(teamRunId, config, baseline) {
  await mkdir(isolationDirOf(teamRunId, config), { recursive: true, mode: 0o700 });
  await atomicWrite(rawBaselinePathOf(teamRunId, config), `${JSON.stringify(baseline, null, 2)}\n`);
}

async function readRawBaseline(teamRunId, config) {
  let content;
  try {
    content = await readFile(rawBaselinePathOf(teamRunId, config), 'utf8');
  } catch (error) {
    if (isEnoent(error)) throw baselineMissing(`the captured baseline for ${teamRunId} was not retained`);
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw baselineMissing(`the captured baseline for ${teamRunId} is not valid JSON`);
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.root) || !Array.isArray(parsed.nested)) {
    throw baselineMissing(`the captured baseline for ${teamRunId} has an unexpected shape`);
  }
  return parsed;
}

// ============== sidecar ==============

async function persistMemberWorktrees(teamRunId, config, workers) {
  let state;
  try {
    state = await loadRuntimeState(teamRunId, config);
  } catch (error) {
    if (isEnoent(error)) return;
    throw error;
  }
  const byName = new Map(workers.map((worker) => [worker.name, worker.worktreePath]));
  const changed = state.members.some((member) => (
    byName.has(member.name) && member.worktreePath !== byName.get(member.name)
  ));
  if (!changed) return;
  await transitionRuntimeState(teamRunId, (current) => ({
    ...current,
    members: current.members.map((member) => {
      const worktreePath = byName.get(member.name);
      return worktreePath === undefined ? member : { ...member, worktreePath };
    }),
  }), config);
}

async function syncSidecar(teamRunId, config, patch, now) {
  try {
    return await updateWorkspaceMetadata(teamRunId, (current) => ({
      ...current,
      ...patch,
      updatedAt: Math.max(now, current.updatedAt),
      revision: current.revision + 1,
    }), config);
  } catch (error) {
    if (error instanceof WorkspaceMetadataError && error.code === 'workspace_metadata_not_found') {
      throw new WorkspaceIsolationError(
        VIOLATION_CODES.sidecarMissing,
        `workspace run ${teamRunId} has no workspace sidecar to record isolation state`,
      );
    }
    throw error;
  }
}

// ============== records ==============

async function loadRecordOrNull(teamRunId, kind, recordId, config) {
  try {
    return await loadWorkspaceRecord(teamRunId, kind, recordId, config);
  } catch (error) {
    if (error instanceof WorkspaceRecordError && error.code === 'workspace_record_not_found') return null;
    throw error;
  }
}

// ============== sandbox creation ==============

async function createIsolationClone(input) {
  const { repoRoot, teamRunId, name, preferred, homeDir, backends, ownerPid } = input;
  const isolationId = workerIsolationId(teamRunId, name);
  const ensureInput = {
    repoRoot,
    id: isolationId,
    backends,
    owner: { host: { pid: ownerPid } },
  };
  if (preferred !== undefined) ensureInput.preferred = preferred;
  if (homeDir !== undefined) ensureInput.homeDir = homeDir;

  let handle;
  try {
    handle = await ensureIsolation(ensureInput);
  } catch (error) {
    throw new WorkspaceIsolationError(
      VIOLATION_CODES.invalidRequest,
      `the isolation clone for worker '${name}' could not be created: ${error instanceof Error ? error.message : String(error)}`,
      { worker: name },
    );
  }
  return {
    kind: 'isolation-clone',
    directory: handle.mergedDir,
    baseDir: handle.baseDir,
    mergedDir: handle.mergedDir,
    backend: handle.backend,
    isolationId,
  };
}

async function createGitWorktree(input) {
  const { repoRoot, directory, baseCommit } = input;
  await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
  try {
    await runGit(['worktree', 'add', '--detach', directory], { cwd: repoRoot });
  } catch (error) {
    throw new WorkspaceIsolationError(
      VIOLATION_CODES.invalidRequest,
      `the clean worktree at ${directory} could not be created: ${error instanceof Error ? error.message : String(error)}`,
      { directory },
    );
  }
  const head = (await runGit(['rev-parse', 'HEAD'], { cwd: directory })).stdout.toString().trim();
  if (baseCommit.length > 0 && head !== baseCommit) {
    await removeGitWorktree(repoRoot, directory).catch(() => undefined);
    throw new WorkspaceIsolationError(
      VIOLATION_CODES.baselineDrift,
      `the clean worktree at ${directory} is at ${head}, not the declared baseline ${baseCommit}`,
    );
  }
  return { kind: 'git-worktree', directory, baseCommit };
}

async function removeIsolationSandbox(entry, backends) {
  const backend = backends.find((candidate) => candidate.kind === entry.backend);
  if (backend === undefined) {
    throw new WorkspaceIsolationError(
      VIOLATION_CODES.cleanupRefused,
      `no ${entry.backend} backend is available to stop ${entry.baseDir}`,
    );
  }
  await backend.stop(entry.mergedDir);
  await rm(entry.baseDir, { recursive: true, force: true });
}

async function removeGitWorktree(repoRoot, directory) {
  await runGit(['worktree', 'remove', '--force', directory], { cwd: repoRoot });
  await runGit(['worktree', 'prune'], { cwd: repoRoot });
}

async function isolationOwnerMatches(entry) {
  if (entry.baseDir === undefined || entry.mergedDir === undefined || entry.isolationId === undefined) return false;
  if (path.resolve(entry.mergedDir) !== path.resolve(path.join(entry.baseDir, 'm'))) return false;
  if (path.resolve(entry.directory) !== path.resolve(entry.mergedDir)) return false;
  try {
    const marker = JSON.parse(await readFile(path.join(entry.baseDir, ISOLATION_OWNER_FILE), 'utf8'));
    return isPlainObject(marker) && marker.id === entry.isolationId && marker.hostname === hostname();
  } catch {
    return false;
  }
}

async function gitWorktreeRegistered(repoRoot, directory) {
  try {
    const result = await runGit(['worktree', 'list', '--porcelain'], { cwd: repoRoot });
    const prefix = 'worktree ';
    const target = canonicalGitPath(directory);
    return result.stdout.toString().split(/\r?\n/).some((line) => (
      line.startsWith(prefix) && canonicalGitPath(line.slice(prefix.length)) === target
    ));
  } catch {
    return false;
  }
}

async function verifySandboxBaseline(input) {
  const { entry, baseline, teamRunId, backends } = input;
  const observed = await captureBaseline(entry.directory);
  if (sameWorktreeBaseline(observed, baseline)) return;

  if (entry.kind === 'isolation-clone') {
    await removeIsolationSandbox(entry, backends).catch(() => undefined);
  } else {
    await removeGitWorktree(baseline.root.repoRoot, entry.directory).catch(() => undefined);
  }
  throw new WorkspaceIsolationError(
    VIOLATION_CODES.baselineDrift,
    `worker '${entry.name ?? 'integration'}' does not match the declared baseline for ${teamRunId}`,
    { mode: baseline.root.headCommit, observed: observed.root.headCommit },
  );
}

// ============== baseline declaration ==============

/**
 * Capture the starting checkout before any worker exists.
 *
 * Returns the persisted baseline id, the raw captured baseline (the input the
 * merge engine needs), the mode and the user-visible warnings. A clean-repository
 * request must be confirmed explicitly and always warns about excluded work.
 */
export async function declareWorkspaceBaseline(input) {
  const teamRunId = asNonEmptyString(input?.teamRunId);
  const config = input?.config;
  if (teamRunId === null) throw invalid('teamRunId is required');
  if (!isPlainObject(config)) throw invalid('team-core config is required');
  const capturedBy = asNonEmptyString(input.capturedBy) ?? 'controller';
  if (!['controller', 'system', 'user'].includes(capturedBy)) throw invalid(`unknown baseline capture identity: ${capturedBy}`);
  const requestedMode = asNonEmptyString(input.mode);
  if (requestedMode !== null && !BASELINE_MODES.includes(requestedMode)) {
    throw new WorkspaceIsolationError(VIOLATION_CODES.invalidBaselineMode, `unknown baseline mode: ${requestedMode}`);
  }

  const existingManifest = await readManifest(teamRunId, config);
  if (existingManifest !== null) {
    if (requestedMode !== null && requestedMode !== existingManifest.mode) {
      throw new WorkspaceIsolationError(
        VIOLATION_CODES.baselineMissing,
        `workspace run ${teamRunId} already declares ${existingManifest.mode}, not ${requestedMode}`,
      );
    }
    const record = await loadWorkspaceRecord(teamRunId, 'baseline', existingManifest.baselineId, config);
    const baseline = await readRawBaseline(teamRunId, config);
    if (repoBaselineRevision(baseline.root) !== existingManifest.baselineContentRevision) {
      throw baselineMissing(
        `the retained baseline for ${teamRunId} does not match manifest ${existingManifest.baselineId}`,
      );
    }
    return {
      baselineId: existingManifest.baselineId,
      mode: existingManifest.mode,
      record,
      baseline,
      rawBaseline: baseline,
      contentRevision: existingManifest.baselineContentRevision,
      baseCommit: existingManifest.baseCommit,
      dirty: worktreeDirty(baseline),
      warnings: [...existingManifest.warnings],
    };
  }

  const repoRoot = await resolveCheckout(input.workspaceDirectory);
  if (repoRoot === null) {
    throw new WorkspaceIsolationError(
      VIOLATION_CODES.notAGitCheckout,
      `workspace isolation requires a Git checkout; ${input.workspaceDirectory} is not one`,
    );
  }

  const mode = requestedMode ?? DEFAULT_BASELINE_MODE;
  if (mode === 'clean-repository' && input.confirmCleanRepository !== true) {
    throw new WorkspaceIsolationError(
      VIOLATION_CODES.cleanModeNotConfirmed,
      'clean-repository baseline is explicit only; confirm that uncommitted work is excluded',
    );
  }

  const now = nowOf(input.clock);
  const capture = isFunctionValue(input.capture) ? input.capture : captureBaseline;
  const captured = await capture(repoRoot);
  const dirty = worktreeDirty(captured);
  const baseline = mode === 'clean-repository' ? cleanWorktreeBaseline(captured) : captured;

  const contentRevision = repoBaselineRevision(baseline.root);
  const baselineId = baselineIdOf(teamRunId, repoRoot, mode, contentRevision);
  const content = baselineRecordContent({
    baselineId,
    teamRunId,
    mode,
    baseline,
    capturedAt: now,
    capturedBy,
  });

  const warnings = [];
  if (mode === 'clean-repository') {
    const excludedPaths = new Set(captured.root.untrackedFiles);
    for (const line of captured.root.staged.split('\n')) {
      for (const entry of parseDiffGitLinePaths(line)) excludedPaths.add(entry);
    }
    for (const line of captured.root.unstaged.split('\n')) {
      for (const entry of parseDiffGitLinePaths(line)) excludedPaths.add(entry);
    }
    const excludedFiles = excludedPaths.size;
    warnings.push({
      code: CLEAN_MODE_WARNING,
      message: dirty
        ? `Clean-repository baseline: uncommitted tracked changes and untracked files in ${repoRoot} are excluded from this run.`
        : `Clean-repository baseline: this run starts from ${repoRoot} at HEAD only.`,
      dirty,
      excludedFiles,
    });
  }

  await mkdir(runDirOf(teamRunId, config), { recursive: true, mode: 0o700 });
  await withLock(path.join(runDirOf(teamRunId, config), 'isolation.lock'), async () => {
    await writeRawBaseline(teamRunId, config, baseline);
    const existing = await loadRecordOrNull(teamRunId, 'baseline', baselineId, config);
    if (existing === null) {
      await writeWorkspaceRecord(teamRunId, 'baseline', { content, id: baselineId }, config);
    }
  }, { ownerTag: `workspace-isolation-baseline:${teamRunId}` });

  const record = await loadWorkspaceRecord(teamRunId, 'baseline', baselineId, config);
  const manifest = await readManifest(teamRunId, config) ?? {
    version: MANIFEST_VERSION,
    teamRunId,
    repoRoot,
    mode,
    baselineId,
    baselineContentRevision: contentRevision,
    baseCommit: baseline.root.headCommit,
    warnings,
    workers: [],
    createdAt: now,
    updatedAt: now,
  };
  if (manifest.baselineId !== baselineId || manifest.repoRoot !== repoRoot || manifest.mode !== mode) {
    throw new WorkspaceIsolationError(
      VIOLATION_CODES.baselineMissing,
      `workspace run ${teamRunId} already declares a different baseline`,
      { declared: manifest.baselineId, requested: baselineId },
    );
  }
  manifest.warnings = warnings;
  manifest.updatedAt = Math.max(manifest.updatedAt, now);
  await writeManifest(teamRunId, config, manifest);

  return {
    baselineId,
    mode,
    record,
    baseline,
    rawBaseline: baseline,
    contentRevision,
    baseCommit: baseline.root.headCommit,
    dirty,
    warnings,
  };
}

// ============== worker preparation ==============

/**
 * Create one independent sandbox per writing worker, all from the same declared
 * baseline, and persist each path in the manifest. The returned `worktreePath`
 * values are what a plan puts on `member.worktreePath`; the controller already
 * forwards that field to the canonical session factory.
 *
 * A fresh `snapshot-current-work` baseline is declared when no `baselineId` is
 * supplied. Supplying one requires the raw capture retained by `declare...`.
 */
export async function prepareWorkspaceIsolation(input) {
  const teamRunId = asNonEmptyString(input?.teamRunId);
  const config = input?.config;
  if (teamRunId === null) throw invalid('teamRunId is required');
  if (!isPlainObject(config)) throw invalid('team-core config is required');
  if (!Array.isArray(input.workers)) throw invalid('workers must be an array');

  const workerNames = input.workers.map((worker) => asNonEmptyString(worker?.name));
  if (workerNames.some((name) => name === null)) throw invalid('every worker needs a name');
  for (const name of workerNames) {
    if (!WORKER_NAME_PATTERN.test(name)) throw invalid(`invalid worker name: ${name}`);
  }
  const duplicate = workerNames.find((name, index) => workerNames.indexOf(name) !== index);
  if (duplicate !== undefined) {
    throw new WorkspaceIsolationError(VIOLATION_CODES.workerDuplicate, `worker '${duplicate}' is declared twice`);
  }

  const backends = Array.isArray(input.backends) && input.backends.length > 0 ? input.backends : defaultBackends();
  const preferred = asNonEmptyString(input.preferred);
  const ownerPid = Number.isSafeInteger(input.ownerPid) && input.ownerPid > 0 ? input.ownerPid : process.pid;
  const now = nowOf(input.clock);

  let baseline;
  if (input.baselineId !== undefined) {
    const baselineId = asNonEmptyString(input.baselineId);
    if (baselineId === null) throw invalid('baselineId must be a non-empty string');
    const record = await loadWorkspaceRecord(teamRunId, 'baseline', baselineId, config);
    const rawBaseline = await readRawBaseline(teamRunId, config);
    if (repoBaselineRevision(rawBaseline.root) !== record.content.contentRevision) {
      throw baselineMissing(
        `the retained baseline for ${teamRunId} does not match record ${baselineId}`,
      );
    }
    baseline = {
      baselineId,
      mode: record.content.mode,
      rawBaseline,
      baseCommit: record.content.baseCommit,
      warnings: [],
    };
  } else {
    baseline = await declareWorkspaceBaseline({
      teamRunId,
      config,
      workspaceDirectory: input.workspaceDirectory,
      mode: input.mode,
      confirmCleanRepository: input.confirmCleanRepository,
      capturedBy: input.capturedBy,
      clock: input.clock,
    });
  }

  const manifest = await readManifest(teamRunId, config) ?? {
    version: MANIFEST_VERSION,
    teamRunId,
    repoRoot: baseline.rawBaseline.root.repoRoot,
    mode: baseline.mode,
    baselineId: baseline.baselineId,
    baselineContentRevision: repoBaselineRevision(baseline.rawBaseline.root),
    baseCommit: baseline.baseCommit,
    warnings: baseline.warnings ?? [],
    workers: [],
    createdAt: now,
    updatedAt: now,
  };
  if (manifest.baselineId !== baseline.baselineId) {
    throw new WorkspaceIsolationError(
      VIOLATION_CODES.baselineMissing,
      `workspace run ${teamRunId} is bound to baseline ${manifest.baselineId}, not ${baseline.baselineId}`,
    );
  }
  const repoRoot = manifest.repoRoot;
  const created = [];

  for (const name of workerNames) {
    const existing = manifest.workers.find((worker) => worker.name === name);
    if (existing !== undefined) {
      if (existing.state === 'removed' || existing.state === 'conflict' || existing.state === 'failed') {
        throw new WorkspaceIsolationError(
          VIOLATION_CODES.workerReused,
          `worker '${name}' already has a ${existing.state} sandbox; retain it and start a new run instead`,
        );
      }
      created.push({ name, worktreePath: existing.directory, baselineId: manifest.baselineId, reused: true });
      continue;
    }

    const entry = manifest.mode === 'snapshot-current-work'
      ? await createIsolationClone({
        repoRoot,
        teamRunId,
        name,
        preferred: preferred ?? undefined,
        homeDir: input.homeDir,
        backends,
        ownerPid,
      })
      : await createGitWorktree({
        repoRoot,
        directory: getWorktreeDir(resolveBaseDir(config), teamRunId, name),
        baseCommit: manifest.baseCommit,
      });

    const withState = {
      ...entry,
      name,
      baseCommit: manifest.baseCommit,
      state: 'prepared',
      updatedAt: now,
    };
    await verifySandboxBaseline({ entry: withState, baseline: baseline.rawBaseline, teamRunId, config, backends });
    manifest.workers.push(withState);
    manifest.updatedAt = now;
    await writeManifest(teamRunId, config, manifest);
    created.push({ name, worktreePath: withState.directory, baselineId: manifest.baselineId, reused: false });
  }

  manifest.updatedAt = now;
  await writeManifest(teamRunId, config, manifest);
  await syncSidecar(teamRunId, config, { baselineId: manifest.baselineId }, now);
  await persistMemberWorktrees(teamRunId, config, created);

  return {
    baselineId: manifest.baselineId,
    mode: manifest.mode,
    baseCommit: manifest.baseCommit,
    workers: created,
    warnings: [...manifest.warnings],
  };
}

// ============== integration ==============

function deltaPaths(delta) {
  const paths = new Set();
  for (const line of delta.rootPatch.split('\n')) {
    for (const entry of parseDiffGitLinePaths(line)) paths.add(entry);
  }
  for (const nested of delta.nestedPatches) {
    for (const line of nested.patch.split('\n')) {
      for (const entry of parseDiffGitLinePaths(line)) paths.add(`${nested.relativePath}/${entry}`);
    }
  }
  return [...paths].sort();
}

function deltaHash(delta) {
  return sha256(JSON.stringify([
    delta.rootPatch,
    delta.nestedPatches.map((entry) => [entry.relativePath, entry.patch]),
  ]));
}

function conflictPaths(result) {
  const paths = new Set();
  if (Array.isArray(result.nested_failed)) {
    for (const failure of result.nested_failed) {
      const failurePath = isPlainObject(failure) ? asNonEmptyString(failure.path) : null;
      if (failurePath !== null) paths.add(failurePath);
    }
  }
  const conflictText = asNonEmptyString(result.conflict);
  if (conflictText !== null) {
    for (const line of conflictText.split(/\r?\n/)) {
      const failed = line.match(/^error: patch failed: (.+?):\d+$/);
      if (failed !== null) paths.add(failed[1]);
      const doesNotApply = line.match(/^error: (.+?): patch does not apply$/);
      if (doesNotApply !== null) paths.add(doesNotApply[1]);
    }
  }
  return [...paths].sort();
}

async function ensureConflictFollowUp(input) {
  const { teamRunId, config, workerName, paths, candidateId, baselineId, retainedWorktree, now } = input;
  const context = { teamRunId, config };
  const tasks = await listTeamTasks(context);
  const existing = tasks.find((task) => isPlainObject(task.metadata)
    && task.metadata.kind === 'integration-conflict'
    && task.metadata.worker === workerName
    && task.metadata.integrationCandidateId === candidateId);
  if (existing !== undefined) return existing.id;

  const task = await createTeamTask(context, {
    subject: `Resolve integration conflict: ${workerName}`,
    description: [
      `Worker '${workerName}' could not be applied to integration candidate ${candidateId}.`,
      `The worker checkout is retained at ${retainedWorktree}; its changes are not in the candidate.`,
      paths.length > 0 ? `Conflicting paths: ${paths.join(', ')}` : 'The conflicting paths could not be read from Git.',
      'Reconcile the change against the integrated candidate, then integrate the worker again.',
    ].join('\n'),
    status: 'pending',
    owner: workerName,
    metadata: {
      taskKey: `integration-conflict-${workerName}-${candidateId.slice(-8)}`,
      kind: 'integration-conflict',
      worker: workerName,
      baselineId,
      integrationCandidateId: candidateId,
      writeScope: paths,
      retainedWorktree,
      createdAt: now,
    },
  });
  return task.id;
}

function candidateIdOf(teamRunId, baselineId, revision, patches, conflicts) {
  return `candidate-${sha256(JSON.stringify([
    teamRunId,
    baselineId,
    revision,
    patches.map((entry) => [entry.taskId, entry.instanceId, entry.order, entry.status, entry.contentHash ?? null]),
    conflicts.map((entry) => [entry.taskId, entry.paths]),
  ])).slice(0, 32)}`;
}

async function createIntegrationSandbox(input) {
  const { manifest, teamRunId, config, backends, preferred, homeDir, ownerPid, now } = input;
  const branch = integrationBranchOf(teamRunId);

  if (manifest.integration !== undefined && manifest.integration.state !== 'removed') {
    return manifest.integration;
  }

  let entry;
  if (manifest.mode === 'snapshot-current-work') {
    const ensureInput = {
      repoRoot: manifest.repoRoot,
      id: integrationIsolationId(teamRunId),
      backends,
      owner: { host: { pid: ownerPid } },
    };
    if (preferred !== undefined) ensureInput.preferred = preferred;
    if (homeDir !== undefined) ensureInput.homeDir = homeDir;
    const handle = await ensureIsolation(ensureInput);
    entry = {
      kind: 'isolation-clone',
      directory: handle.mergedDir,
      baseDir: handle.baseDir,
      mergedDir: handle.mergedDir,
      backend: handle.backend,
      isolationId: integrationIsolationId(teamRunId),
    };
  } else {
    const directory = integrationWorktreePathOf(teamRunId, config);
    const existingBranch = await runGit(
      ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
      { cwd: manifest.repoRoot, allowedExitCodes: [0, 1, 128] },
    );
    if (existingBranch.code === 0) {
      throw new WorkspaceIsolationError(
        VIOLATION_CODES.integrationFailed,
        `integration branch ${branch} already exists in the user's repository`,
      );
    }
    entry = {
      kind: 'git-worktree',
      directory,
      baseCommit: manifest.baseCommit,
      ...(await createGitWorktree({
        repoRoot: manifest.repoRoot,
        directory,
        baseCommit: manifest.baseCommit,
      })),
    };
  }

  const rawBaseline = await readRawBaseline(teamRunId, config);
  const withState = {
    ...entry,
    branch,
    baseCommit: manifest.baseCommit,
    state: 'prepared',
    updatedAt: now,
  };
  await verifySandboxBaseline({ entry: withState, baseline: rawBaseline, teamRunId, config, backends });
  await runGit(['checkout', '-b', branch], { cwd: withState.directory });

  manifest.integration = withState;
  manifest.updatedAt = now;
  await writeManifest(teamRunId, config, manifest);
  return withState;
}

/**
 * Integrate every worker's delta into one canonical candidate, in the declared
 * order. A rejected patch becomes a conflict with a follow-up task; later
 * independent patches are still attempted, and the candidate is `blocked` while
 * any conflict remains. Worker sandboxes are retained on conflict.
 */
export async function integrateWorkspaceChanges(input) {
  const teamRunId = asNonEmptyString(input?.teamRunId);
  const config = input?.config;
  if (teamRunId === null) throw invalid('teamRunId is required');
  if (!isPlainObject(config)) throw invalid('team-core config is required');
  const now = nowOf(input.clock);

  const manifest = await requireManifest(teamRunId, config);
  const rawBaseline = await readRawBaseline(teamRunId, config);
  const backends = Array.isArray(input.backends) && input.backends.length > 0 ? input.backends : defaultBackends();
  const preferred = asNonEmptyString(input.preferred);
  const ownerPid = Number.isSafeInteger(input.ownerPid) && input.ownerPid > 0 ? input.ownerPid : process.pid;

  const manifestNames = manifest.workers.map((worker) => worker.name);
  const order = Array.isArray(input.order) ? input.order.map((name) => asNonEmptyString(name)) : manifestNames;
  if (order.some((name) => name === null) || order.length !== manifestNames.length) {
    throw new WorkspaceIsolationError(
      VIOLATION_CODES.integrationOrderInvalid,
      'the integration order must name every prepared worker exactly once',
    );
  }
  for (const name of manifestNames) {
    if (order.filter((candidate) => candidate === name).length !== 1) {
      throw new WorkspaceIsolationError(
        VIOLATION_CODES.integrationOrderInvalid,
        `worker '${name}' must appear exactly once in the integration order`,
      );
    }
  }

  const integration = await createIntegrationSandbox({
    manifest,
    teamRunId,
    config,
    backends,
    preferred: preferred ?? undefined,
    homeDir: input.homeDir,
    ownerPid,
    now,
  });

  const tasks = await listTeamTasks({ teamRunId, config });
  const patches = [];
  const conflicts = [];
  let orderIndex = 0;

  for (const name of order) {
    const worker = manifest.workers.find((entry) => entry.name === name);
    if (worker === undefined) {
      throw new WorkspaceIsolationError(VIOLATION_CODES.integrationOrderInvalid, `unknown worker: ${name}`);
    }
    const ownedTasks = tasks
      .filter((task) => !(isPlainObject(task.metadata) && task.metadata.kind === 'integration-conflict'))
      .filter((task) => (isPlainObject(task.metadata) && asNonEmptyString(task.metadata.instanceKey) === name) || task.owner === name)
      .sort((left, right) => Number.parseInt(left.id, 10) - Number.parseInt(right.id, 10));
    const taskIds = ownedTasks.length > 0 ? ownedTasks.map((task) => String(task.id)) : [name];

    let delta;
    try {
      delta = await captureDeltaPatch(worker.directory, rawBaseline);
    } catch {
      for (const taskId of taskIds) {
        patches.push({ taskId, instanceId: name, order: orderIndex, status: 'conflict' });
        orderIndex += 1;
      }
      conflicts.push({ taskId: taskIds[0], paths: [], workerName: name, reason: 'delta_unreadable' });
      worker.state = 'conflict';
      worker.updatedAt = now;
      continue;
    }

    const paths = deltaPaths(delta);
    const hash = deltaHash(delta);
    const empty = !delta.rootPatch.trim() && !delta.nestedPatches.some((entry) => entry.patch.trim());
    if (empty) {
      for (const taskId of taskIds) {
        patches.push({ taskId, instanceId: name, order: orderIndex, status: 'skipped' });
        orderIndex += 1;
      }
      worker.state = 'integrated';
      worker.updatedAt = now;
      continue;
    }

    const result = await mergeIsolatedChanges({
      mode: 'patch',
      apply: true,
      repoRoot: integration.directory,
      isolationDir: worker.directory,
      baseline: rawBaseline,
      delta,
      id: name,
      artifactsDir: runDirOf(teamRunId, config),
    });

    const applied = result.changes_applied === true && result.partial !== true;
    const status = applied ? 'applied' : 'conflict';
    for (const taskId of taskIds) {
      patches.push({ taskId, instanceId: name, order: orderIndex, status, contentHash: hash });
      orderIndex += 1;
    }

    if (applied) {
      worker.state = 'integrated';
      worker.updatedAt = now;
      continue;
    }

    const conflict = conflictPaths(result);
    const effectivePaths = conflict.length > 0 ? conflict : paths;
    worker.state = 'conflict';
    worker.updatedAt = now;
    conflicts.push({ taskId: taskIds[0], paths: effectivePaths, workerName: name, reason: 'patch_rejected' });
  }

  const revision = workspaceRevision(integration.directory);
  const createdAt = now;
  const status = conflicts.length > 0 ? 'blocked' : 'ready';
  const candidateId = candidateIdOf(teamRunId, manifest.baselineId, revision, patches, conflicts);
  const followUpTaskIds = [];
  for (const conflict of conflicts) {
    const followUpTaskId = await ensureConflictFollowUp({
      teamRunId,
      config,
      workerName: conflict.workerName,
      paths: conflict.paths,
      candidateId,
      baselineId: manifest.baselineId,
      retainedWorktree: manifest.workers.find((worker) => worker.name === conflict.workerName)?.directory
        ?? integration.directory,
      now,
    });
    conflict.followUpTaskId = followUpTaskId;
    followUpTaskIds.push(followUpTaskId);
  }
  const baseContent = {
    version: 1,
    candidateId,
    teamRunId,
    baselineId: manifest.baselineId,
    status,
    baseCommit: manifest.baseCommit,
    branch: integration.branch,
    worktreePath: integration.directory,
    revision,
    patches,
    conflicts: conflicts.map((conflict) => {
      const entry = { taskId: conflict.taskId, paths: conflict.paths };
      if (conflict.followUpTaskId !== undefined) entry.followUpTaskId = conflict.followUpTaskId;
      return entry;
    }),
    followUpTaskIds,
    createdAt,
    updatedAt: createdAt,
  };
  const contentHash = snapshotContentHash(baseContent);
  const content = IntegrationCandidateSchema.parse({ ...baseContent, contentHash });

  const existing = await loadRecordOrNull(teamRunId, 'integration_candidate', candidateId, config);
  if (existing === null) {
    await writeWorkspaceRecord(
      teamRunId,
      'integration_candidate',
      { content, id: candidateId },
      config,
    );
  }

  integration.state = status === 'ready' ? 'ready' : 'blocked';
  integration.updatedAt = now;
  integration.candidateId = candidateId;
  manifest.integration = integration;
  manifest.updatedAt = now;
  await writeManifest(teamRunId, config, manifest);

  await syncSidecar(teamRunId, config, {
    baselineId: manifest.baselineId,
    integrationCandidateId: candidateId,
  }, now);

  const record = await loadWorkspaceRecord(teamRunId, 'integration_candidate', candidateId, config);
  return {
    candidateId,
    contentHash: record.contentHash,
    status,
    revision,
    baselineId: manifest.baselineId,
    branch: integration.branch,
    worktreePath: integration.directory,
    patches,
    conflicts: conflicts.map((conflict) => {
      const entry = { taskId: conflict.taskId, paths: conflict.paths };
      if (conflict.followUpTaskId !== undefined) entry.followUpTaskId = conflict.followUpTaskId;
      return entry;
    }),
    followUpTaskIds,
    warnings: [],
  };
}

// ============== cancel + cleanup ==============

/**
 * Retain every sandbox this run created. The run supervisor owns stopping child
 * sessions and new dispatches; when it supplies `stopOwnedChildren`, this call
 * invokes that seam before returning. Nothing is deleted here.
 */
export async function cancelWorkspaceIsolation(input) {
  const teamRunId = asNonEmptyString(input?.teamRunId);
  const config = input?.config;
  if (teamRunId === null) throw invalid('teamRunId is required');
  if (!isPlainObject(config)) throw invalid('team-core config is required');
  const now = nowOf(input.clock);
  const manifest = await requireManifest(teamRunId, config);
  const retained = [];

  for (const worker of manifest.workers) {
    if (worker.state === 'removed') continue;
    worker.state = 'retained';
    worker.updatedAt = now;
    retained.push(worker.directory);
  }
  if (manifest.integration !== undefined && manifest.integration.state !== 'removed') {
    manifest.integration.state = 'retained';
    manifest.integration.updatedAt = now;
    retained.push(manifest.integration.directory);
  }
  manifest.updatedAt = now;
  await writeManifest(teamRunId, config, manifest);

  let stoppedChildren = false;
  if (isFunctionValue(input.stopOwnedChildren)) {
    await input.stopOwnedChildren({ teamRunId, reason: asNonEmptyString(input.reason) ?? 'workspace run cancelled' });
    stoppedChildren = true;
  }

  return { retained, stoppedChildren, warnings: [] };
}

function expectedWorktreePath(manifest, config, entry, teamRunId) {
  if (entry.kind === 'git-worktree') {
    if (entry.name === undefined) return integrationWorktreePathOf(teamRunId, config);
    return getWorktreeDir(resolveBaseDir(config), teamRunId, entry.name);
  }
  return entry.directory;
}

/**
 * Remove only sandboxes this run created and already integrated. A conflicting,
 * retained, failed or foreign entry stays in place. The candidate checkout is
 * kept unless the caller explicitly asks for it after a `ready` result, because
 * the quality gate judges that candidate.
 */
export async function cleanupWorkspaceIsolation(input) {
  const teamRunId = asNonEmptyString(input?.teamRunId);
  const config = input?.config;
  if (teamRunId === null) throw invalid('teamRunId is required');
  if (!isPlainObject(config)) throw invalid('team-core config is required');
  const now = nowOf(input.clock);
  const backends = Array.isArray(input.backends) && input.backends.length > 0 ? input.backends : defaultBackends();
  const manifest = await requireManifest(teamRunId, config);
  const removed = [];
  const retained = [];

  const removeEntry = async (entry, expectedPath, branch) => {
    if (entry.kind === 'isolation-clone') {
      if (!(await isolationOwnerMatches(entry))) {
        retained.push({ directory: entry.directory, reason: 'owner_marker_mismatch' });
        return false;
      }
    } else {
      if (path.resolve(entry.directory) !== path.resolve(expectedPath)) {
        retained.push({ directory: entry.directory, reason: 'path_not_owned' });
        return false;
      }
      if (!(await gitWorktreeRegistered(manifest.repoRoot, entry.directory))) {
        retained.push({ directory: entry.directory, reason: 'worktree_not_registered' });
        return false;
      }
    }

    try {
      if (entry.kind === 'isolation-clone') {
        await removeIsolationSandbox(entry, backends);
      } else {
        await removeGitWorktree(manifest.repoRoot, entry.directory);
        if (branch !== undefined) {
          const expectedBranch = integrationBranchOf(teamRunId);
          if (branch === expectedBranch) {
            await runGit(['branch', '-D', branch], { cwd: manifest.repoRoot, allowedExitCodes: [0, 1] });
          } else {
            retained.push({ directory: entry.directory, reason: 'unexpected_branch', branch });
            return false;
          }
        }
      }
    } catch (error) {
      retained.push({
        directory: entry.directory,
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    removed.push(entry.directory);
    return true;
  };

  for (const worker of manifest.workers) {
    if (worker.state !== 'integrated') {
      retained.push({ directory: worker.directory, reason: `state_${worker.state}` });
      continue;
    }
    const expected = expectedWorktreePath(manifest, config, worker, teamRunId);
    const didRemove = await removeEntry(worker, expected, undefined);
    if (didRemove) {
      worker.state = 'removed';
      worker.updatedAt = now;
    }
  }

  if (input.includeCandidate === true && manifest.integration !== undefined) {
    const integration = manifest.integration;
    if (integration.state !== 'ready') {
      retained.push({ directory: integration.directory, reason: `candidate_${integration.state}` });
    } else {
      const expected = expectedWorktreePath(manifest, config, integration, teamRunId);
      const didRemove = await removeEntry(integration, expected, integration.branch);
      if (didRemove) {
        integration.state = 'removed';
        integration.updatedAt = now;
      }
    }
  }

  manifest.updatedAt = now;
  await writeManifest(teamRunId, config, manifest);
  return { removed, retained, warnings: [] };
}

// ============== recovery read ==============

/**
 * One visible recovery read for the supervisor: the manifest, the raw captured
 * baseline and the persisted public records. A missing or corrupt file throws;
 * it never reads as an empty run.
 */
export async function loadWorkspaceIsolationState(input) {
  const teamRunId = asNonEmptyString(input?.teamRunId);
  const config = input?.config;
  if (teamRunId === null) throw invalid('teamRunId is required');
  if (!isPlainObject(config)) throw invalid('team-core config is required');
  const manifest = await requireManifest(teamRunId, config);
  const baseline = await readRawBaseline(teamRunId, config);
  const baselineRecord = await loadWorkspaceRecord(teamRunId, 'baseline', manifest.baselineId, config);
  const candidateRecord = manifest.integration?.candidateId === undefined
    ? null
    : await loadWorkspaceRecord(teamRunId, 'integration_candidate', manifest.integration.candidateId, config);
  return { manifest, baseline, baselineRecord, candidateRecord };
}
