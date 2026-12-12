import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createTask } from '../../../../omo-engine/team-core/src/team-tasklist/store.ts';
import { listTasks } from '../../../../omo-engine/team-core/src/team-tasklist/list.ts';
import { updateTaskStatus } from '../../../../omo-engine/team-core/src/team-tasklist/update.ts';
import { listRunTasks, replanRunTasks } from './task-replan.js';

const roots = [];
const config = () => {
  const base_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replan-'));
  roots.push(base_dir);
  return { enabled: true, base_dir };
};

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('replanRunTasks', () => {
  test('replaces unstarted tasks, keeps work in flight, and the new plan is the tasklist', async () => {
    const teamMode = config();
    const run = 'run-replan';
    const first = await createTask(run, { subject: 'old A', description: 'a', status: 'pending', blocks: [], blockedBy: [] }, teamMode);
    const second = await createTask(run, { subject: 'old B', description: 'b', status: 'pending', blocks: [], blockedBy: [] }, teamMode);
    const working = await createTask(run, { subject: 'in flight', description: 'c', status: 'pending', blocks: [], blockedBy: [] }, teamMode);
    await updateTaskStatus(run, working.id, 'in_progress', 'architect', teamMode);

    const result = await replanRunTasks({
      teamRunId: run,
      reason: 'provider blocked',
      tasks: [
        { subject: 'fallback provider', owner: 'implementer-api' },
        { subject: 'verify fallback' },
      ],
      config: teamMode,
    });

    expect(result.removed).toEqual([first.id, second.id]);
    expect(result.created).toHaveLength(2);

    const raw = await listTasks(run, teamMode);
    const byId = new Map(raw.map((task) => [task.id, task]));
    expect(byId.get(first.id).status).toBe('deleted');
    expect(byId.get(second.id).status).toBe('deleted');
    expect(byId.get(working.id).status).toBe('in_progress');
    expect(byId.get(result.created[0]).metadata).toMatchObject({ origin: 'replan', replanReason: 'provider blocked' });
    expect(byId.get(result.created[0]).owner).toBe('implementer-api');

    const visible = await listRunTasks({ teamRunId: run, config: teamMode });
    expect(visible.map((task) => task.subject)).toEqual(['in flight', 'fallback provider', 'verify fallback']);
    expect(visible.map((task) => task.status)).toEqual(['in_progress', 'pending', 'pending']);
  });

  test('refuses an empty plan, an oversized plan, and a task with no subject', async () => {
    const teamMode = config();
    await expect(replanRunTasks({ teamRunId: 'run-x', tasks: [], config: teamMode })).rejects.toThrow('1-24');
    await expect(replanRunTasks({ teamRunId: 'run-x', tasks: [{ subject: '  ' }], config: teamMode })).rejects.toThrow('subject');
    const many = Array.from({ length: 25 }, (_, index) => ({ subject: `t${index}` }));
    await expect(replanRunTasks({ teamRunId: 'run-x', tasks: many, config: teamMode })).rejects.toThrow('1-24');
  });
});
