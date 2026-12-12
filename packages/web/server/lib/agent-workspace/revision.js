// Content-sensitive workspace and artifact revisions for the Agent Workspace.
//
// This is the web-side face of the contract owned by
// `packages/omo-engine/senpi-task/src/verification/evidence-store.ts`. It is intentionally a
// standalone mirror instead of a cross-package import: the engine package is a leaf the web
// server consumes, not the reverse, and this package adds no dependency to reach it. The focused
// test asserts byte-for-byte parity with the engine implementation on one fixture, so the two
// cannot drift silently.
//
// The revision identifies the exact tree a check ran against, so an approval bound to it can never
// survive a content edit. A Git status string is not that tree: `XY PATH` is unchanged when an
// already-dirty file is edited again, when an untracked file's bytes change, or when a change is
// merely staged. This contract therefore hashes:
//   - HEAD (the commit the working tree is based on),
//   - the working-tree content of every path that differs from HEAD (staged and unstaged alike),
//   - the path and bytes of every untracked, non-ignored file,
// with one sorted, length-prefixed encoding so staging a change cannot alter the digest.
//
// Defined edge behaviour:
//   - binary files: raw working-tree bytes are hashed (no text conversion),
//   - symlinks: the link target bytes are hashed instead of the target file's content,
//   - submodules: the gitlink's checked-out commit (or its index commit) is hashed, never the
//     submodule's working tree; `--ignore-submodules=dirty` keeps nested dirt out of the digest,
//   - ignored files: excluded by `--exclude-standard`; changing one never invalidates evidence,
//   - paths: repo-relative Git bytes (forward slashes), sorted with byte comparison, so the result
//     does not depend on locale, creation order or staging state,
//   - unborn HEAD (a symbolic branch with no commit yet): hashed as `unborn` plus the same content
//     digest, because the working tree is still fully describable and `git status` lists every file;
//     an unreadable HEAD that is not an unborn branch throws instead of naming no tree,
//   - non-Git roots: throw instead of returning a revision that names no tree.
//
// Callers must pass the canonical integration candidate root (or anchor checkout) they will judge.
// The revision is always computed on that candidate, never on an individual worker's checkout.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';

const WORKSPACE_REVISION_FORMAT = 'alcode-workspace-revision-v2';
const WORKSPACE_REVISION_MAX_BUFFER = 512 * 1024 * 1024;
// The HEAD field for an unborn branch. Real object ids are hexadecimal, so this token cannot
// collide with a commit, and two unborn checkouts with the same bytes get the same revision.
const UNBORN_HEAD = 'unborn';

function gitBytes(workspaceDir, args) {
  return execFileSync('git', ['-C', workspaceDir, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: WORKSPACE_REVISION_MAX_BUFFER,
    // A revision read must never hold or rewrite the user's index.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}

function gitText(workspaceDir, args) {
  return gitBytes(workspaceDir, args).toString('utf8');
}

function splitNulList(bytes) {
  const parts = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0) {
      parts.push(bytes.subarray(start, index));
      start = index + 1;
    }
  }
  if (start < bytes.length) parts.push(bytes.subarray(start));
  return parts;
}

function hashField(hash, field) {
  hash.update(Buffer.from(`${field.length}:`, 'utf8'));
  hash.update(field);
}

function failureMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// One `git status` call supplies both halves of the working tree: tracked paths changed relative
// to HEAD (staged and unstaged) and untracked, non-ignored paths. `--untracked-files=all` expands
// untracked directories to files so their bytes are covered; a nested repository stays one `dir/`
// entry. Status is used only to enumerate and classify, never hashed as text.
//
// The status letter is normalized to the WORKTREE state so staging cannot change it: ` M`, `M `
// and `MM` are all M; `??` and `A ` are both A; ` D` and `D ` are both D. `AD` is the one
// disappearing case - a staged add removed from the worktree means the executable tree has no such
// path, exactly like a path that was never added - so it contributes no entry.
function normalizeStatus(xy) {
  if (xy === '??') return 'A';
  if (xy === 'AD') return null;
  if (xy.includes('U')) return 'U';
  const indexStatus = xy[0] ?? '';
  const worktreeStatus = xy[1] ?? '';
  if (indexStatus === 'D' || worktreeStatus === 'D') return 'D';
  if (indexStatus === 'A') return 'A';
  if (indexStatus === 'T' || worktreeStatus === 'T') return 'T';
  return 'M';
}

function revisionEntries(root) {
  const raw = gitBytes(root, [
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=no',
    '--ignore-submodules=dirty', '--no-renames',
  ]);
  const entries = [];
  for (const record of splitNulList(raw)) {
    if (record.length < 4 || record[2] !== 0x20) {
      throw new Error('workspace revision could not parse a Git status entry');
    }
    const status = normalizeStatus(record.subarray(0, 2).toString('latin1'));
    if (status === null) continue;
    entries.push({ path: record.subarray(3), status });
  }
  return entries;
}

// A single rev-parse resolves both facts on the happy path. Any failure takes the slow path, which
// names the actual cause: outside Git, an unborn branch, or an unreadable HEAD.
function worktreeIdentity(workspaceDir) {
  try {
    const output = gitText(workspaceDir, ['rev-parse', '--show-toplevel', '--verify', 'HEAD']);
    const lines = output.split(/\r?\n/).filter((line) => line.length > 0);
    if (lines.length === 2) return { root: lines[0], head: lines[1] };
  } catch {
    // Fall through to the slow path below, which distinguishes the failure modes.
  }
  return slowWorktreeIdentity(workspaceDir);
}

function slowWorktreeIdentity(workspaceDir) {
  let root;
  try {
    root = gitText(workspaceDir, ['rev-parse', '--show-toplevel']).trim();
  } catch (error) {
    throw new Error(`workspace revision requires a Git worktree at ${workspaceDir}: ${failureMessage(error)}`);
  }
  if (root.length === 0) {
    throw new Error(`workspace revision requires a Git worktree at ${workspaceDir}: Git reported no worktree root`);
  }
  try {
    return { root, head: gitText(root, ['rev-parse', '--verify', 'HEAD']).trim() };
  } catch (error) {
    // A symbolic HEAD whose branch has no commit is an unborn branch; the tree is still real.
    let symbolic = null;
    try {
      symbolic = gitText(root, ['symbolic-ref', '--quiet', 'HEAD']).trim();
    } catch {
      // No symbolic ref: this is not an unborn branch, so history genuinely cannot be named.
    }
    if (symbolic !== null && symbolic.startsWith('refs/')) return { root, head: UNBORN_HEAD };
    throw new Error(`workspace revision could not resolve HEAD in ${root}: ${failureMessage(error)}`);
  }
}

// A gitlink has no content in the superproject: its identity is the commit it records. The
// checked-out submodule HEAD wins because it can move before `git add`; the index entry covers an
// uninitialised submodule. A nested untracked repository is treated the same way.
function submoduleRevision(root, relativePath) {
  try {
    return gitText(path.join(root, relativePath), ['rev-parse', '--verify', 'HEAD']).trim();
  } catch {
    // The submodule is not initialised or has no commit; fall through to the superproject index.
  }
  try {
    const staged = gitText(root, ['ls-files', '--stage', '-z', '--', relativePath]);
    const sha = (staged.split('\0')[0] ?? '').split(' ')[1] ?? '';
    if (/^[0-9a-f]{40,64}$/.test(sha)) return sha;
  } catch {
    // An unreadable index is not evidence of a commit.
  }
  return 'unresolved';
}

function readWorktreeContent(root, entry) {
  if (entry.status === 'D') return { kind: 'deleted', bytes: Buffer.alloc(0) };
  const relativePath = entry.path.toString('utf8');
  const absolute = path.join(root, relativePath);
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch (error) {
    throw new Error(`workspace revision could not read ${relativePath}: ${failureMessage(error)}`);
  }
  if (stat.isSymbolicLink()) {
    return { kind: 'symlink', bytes: readlinkSync(absolute, { encoding: 'buffer' }) };
  }
  if (stat.isDirectory()) {
    // A tracked directory is a submodule; an untracked one is a nested repository.
    return { kind: 'gitlink', bytes: Buffer.from(submoduleRevision(root, relativePath), 'utf8') };
  }
  if (!stat.isFile()) {
    return { kind: 'special', bytes: Buffer.from(String(stat.mode), 'utf8') };
  }
  let bytes;
  try {
    bytes = readFileSync(absolute);
  } catch (error) {
    throw new Error(`workspace revision could not read ${relativePath}: ${failureMessage(error)}`);
  }
  return { kind: (stat.mode & 0o111) === 0 ? 'file' : 'executable', bytes };
}

export function workspaceRevision(workspaceDir) {
  const { root, head } = worktreeIdentity(workspaceDir);
  const entries = revisionEntries(root);
  entries.sort((left, right) => Buffer.compare(left.path, right.path));
  const hash = createHash('sha256');
  hashField(hash, Buffer.from(WORKSPACE_REVISION_FORMAT, 'utf8'));
  hashField(hash, Buffer.from(head, 'utf8'));
  hashField(hash, Buffer.from(String(entries.length), 'utf8'));
  let previousPath = null;
  for (const entry of entries) {
    if (previousPath !== null && Buffer.compare(previousPath, entry.path) === 0) {
      throw new Error(`workspace revision found duplicate path ${entry.path.toString('utf8')}`);
    }
    previousPath = entry.path;
    const content = readWorktreeContent(root, entry);
    hashField(hash, entry.path);
    hashField(hash, Buffer.from(entry.status, 'utf8'));
    hashField(hash, Buffer.from(content.kind, 'utf8'));
    hashField(hash, content.bytes);
  }
  return `${head}+v2-${hash.digest('hex')}`;
}

// Non-code deliverables (reports, spreadsheets, designs, images) have no working tree to describe:
// their identity is the exact bytes of the artifact version. The format prefix keeps a later
// content scheme distinguishable from today's digest, so old approvals cannot be re-interpreted.
export function artifactRevision(content) {
  return `artifact-v1-${createHash('sha256').update(content).digest('hex')}`;
}
