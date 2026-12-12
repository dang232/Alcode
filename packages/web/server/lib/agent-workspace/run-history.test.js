import { mkdir, mkdtemp, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { collectPriorRuns, formatPriorRunsBlock } from './run-history.js';

let root;

const sidecar = (objective, directory) => ({
  version: 1,
  goal: { objective, strategy: 'workspace' },
  start: { directory },
});

const seedRun = async (teamRunId, objective, directory, mtime, status) => {
  const runDir = path.join(root, 'teams', 'runtime', teamRunId);
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, 'workspace.json'), JSON.stringify(sidecar(objective, directory)));
  if (status !== undefined) await writeFile(path.join(runDir, 'state.json'), JSON.stringify({ status }));
  if (mtime !== undefined) {
    const at = new Date(mtime);
    await utimes(path.join(runDir, 'workspace.json'), at, at);
  }
};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-run-history-'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('collectPriorRuns', () => {
  const DIR = 'C:/projects/demo';

  it('lists the same-directory runs newest first and excludes the started run', async () => {
    await seedRun('run-old', 'Old analyze', DIR, Date.parse('2026-12-06T10:00:00Z'));
    await seedRun('run-new', 'New analyze', DIR, Date.parse('2026-12-06T12:00:00Z'), 'active');
    await seedRun('run-excluded', 'Excluded analyze', DIR, Date.parse('2026-12-06T13:00:00Z'));
    await seedRun('run-other', 'Other project', 'C:/projects/other', Date.parse('2026-12-06T14:00:00Z'));

    const result = await collectPriorRuns({ stateDir: root, directory: DIR, excludeTeamRunId: 'run-excluded' });

    expect(result.lines).toHaveLength(2);
    expect(result.lines[0]).toContain('New analyze');
    expect(result.lines[0]).toContain('completed');
    expect(result.lines[1]).toContain('Old analyze');
    expect(result.lines.join('\n')).not.toContain('Other project');
    expect(result.lines.join('\n')).not.toContain('Excluded analyze');
    expect(result.skipped).toBe(0);
  });

  it('skips unreadable, foreign-directory and goal-less sidecars and counts them', async () => {
    await mkdir(path.join(root, 'teams', 'runtime', 'run-corrupt'), { recursive: true });
    await writeFile(path.join(root, 'teams', 'runtime', 'run-corrupt', 'workspace.json'), '{ not json');
    await seedRun('run-nogoal', '', DIR, Date.parse('2026-12-06T10:00:00Z'));
    await seedRun('run-nodir', 'No directory recorded', undefined, Date.parse('2026-12-06T11:00:00Z'));
    await seedRun('run-good', 'Good analyze', DIR, Date.parse('2026-12-06T12:00:00Z'));

    const result = await collectPriorRuns({ stateDir: root, directory: DIR });

    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toContain('Good analyze');
    expect(result.skipped).toBe(2);
  });

  it('caps the list at the requested limit', async () => {
    for (const index of [1, 2, 3, 4, 5]) {
      await seedRun(`run-${index}`, `Run ${index}`, DIR, Date.parse(`2026-12-06T1${index}:00:00Z`));
    }

    const result = await collectPriorRuns({ stateDir: root, directory: DIR, limit: 2 });

    expect(result.lines).toHaveLength(2);
    expect(result.lines[0]).toContain('Run 5');
    expect(result.lines[1]).toContain('Run 4');
  });

  it('returns empty on a missing runtime root or blank directory', async () => {
    const missing = await collectPriorRuns({ stateDir: path.join(root, 'nope'), directory: DIR });
    expect(missing).toEqual({ lines: [], skipped: 0 });

    const blank = await collectPriorRuns({ stateDir: root, directory: '   ' });
    expect(blank).toEqual({ lines: [], skipped: 0 });
  });
});

describe('formatPriorRunsBlock', () => {
  it('joins the header and lines, and is empty without content', () => {
    const block = formatPriorRunsBlock({ lines: ['- 2026-12-06 12:00 · "analize repo" · completed'] });
    expect(block).toContain('Prior workspace runs in this project');
    expect(block).toContain('do not redo their work');
    expect(block).toContain('analize repo');

    expect(formatPriorRunsBlock({ lines: [] })).toBe('');
    expect(formatPriorRunsBlock(null)).toBe('');
  });
});
