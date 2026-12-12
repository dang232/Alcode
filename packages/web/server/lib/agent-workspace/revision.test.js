import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { artifactRevision, workspaceRevision } from './revision.js';
import {
  artifactRevision as engineArtifactRevision,
  workspaceRevision as engineWorkspaceRevision,
} from '../../../../omo-engine/senpi-task/src/verification/evidence-store.ts';

function gitRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-workspace-rev-'));
  const run = (args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  run(['init']);
  run(['config', 'user.email', 'qa@example.invalid']);
  run(['config', 'user.name', 'qa']);
  writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1\n');
  run(['add', '.']);
  run(['commit', '-m', 'initial']);
  return dir;
}

function runGit(dir, args) {
  execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
}

describe('agent workspace revision', () => {
  it('mirrors the engine contract byte-for-byte across tracked, staged, untracked, binary and ignored state', () => {
    const dir = gitRepo();
    writeFileSync(path.join(dir, '.gitignore'), 'ignored.log\n');
    writeFileSync(path.join(dir, 'ignored.log'), 'noise\n');
    writeFileSync(path.join(dir, 'a.ts'), 'export const a = 2\n');
    writeFileSync(path.join(dir, 'added.ts'), 'export const added = true\n');
    writeFileSync(path.join(dir, 'payload.bin'), Buffer.from([0, 1, 2, 255]));

    const unstaged = workspaceRevision(dir);
    expect(unstaged).toBe(engineWorkspaceRevision(dir));

    writeFileSync(path.join(dir, 'ignored.log'), 'different noise\n');
    expect(workspaceRevision(dir)).toBe(unstaged);

    runGit(dir, ['add', 'a.ts', 'added.ts', '.gitignore', 'payload.bin']);
    const staged = workspaceRevision(dir);
    expect(staged).toBe(engineWorkspaceRevision(dir));
    expect(staged).toBe(unstaged);

    writeFileSync(path.join(dir, 'payload.bin'), Buffer.from([0, 1, 2, 254]));
    const binaryEdit = workspaceRevision(dir);
    expect(binaryEdit).toBe(engineWorkspaceRevision(dir));
    expect(binaryEdit).not.toBe(staged);
  }, 120_000);

  it('changes when an already-dirty tracked file is edited again', () => {
    const dir = gitRepo();
    writeFileSync(path.join(dir, 'a.ts'), 'export const a = 2\n');
    const firstEdit = workspaceRevision(dir);
    writeFileSync(path.join(dir, 'a.ts'), 'export const a = 3\n');
    expect(workspaceRevision(dir)).not.toBe(firstEdit);
  }, 120_000);

  it('supersedes a missing commit with the same unborn sentinel as the engine', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-workspace-unborn-'));
    execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
    writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1\n');

    const unborn = workspaceRevision(dir);
    expect(unborn.startsWith('unborn+v2-')).toBe(true);
    expect(unborn).toBe(engineWorkspaceRevision(dir));

    writeFileSync(path.join(dir, 'a.ts'), 'export const a = 2\n');
    const edited = workspaceRevision(dir);
    expect(edited).toBe(engineWorkspaceRevision(dir));
    expect(edited).not.toBe(unborn);
  }, 60_000);

  it('fails closed outside Git instead of inventing a revision', () => {
    const plain = mkdtempSync(path.join(os.tmpdir(), 'agent-workspace-not-a-repo-'));
    expect(() => workspaceRevision(plain)).toThrow(/requires a Git worktree/);
  }, 30_000);

  it('revisions a non-code artifact by content exactly like the engine contract', () => {
    const text = 'quarterly report';
    expect(artifactRevision(text)).toBe(engineArtifactRevision(text));
    expect(artifactRevision(text)).not.toBe(artifactRevision('quarterly report v2'));
    expect(artifactRevision(Buffer.from(text, 'utf8'))).toBe(artifactRevision(text));
  }, 30_000);
});
