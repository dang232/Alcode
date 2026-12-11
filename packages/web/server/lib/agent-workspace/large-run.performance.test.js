import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TeamModeConfigSchema } from '../../../../omo-engine/team-core/src/config.ts';
import { projectTaskCapState, selectReadyTasks } from '../../../../omo-engine/team-core/src/team-tasklist/admission.ts';
import { createTaskGraph, loadTaskGraph } from '../../../../omo-engine/team-core/src/team-tasklist/graph.ts';

/**
 * A large-run check for the admission path the workspace controller uses.
 * It measures the whole persisted lifecycle of a 400-task run — validate and
 * write, reload, select a ready frontier under a cap, and project the run
 * state — because those are the steps that run once per planning and once per
 * admission tick. The budget is deliberately generous: the point is to catch
 * an accidental quadratic re-read, not to rank machines.
 */

const TASK_COUNT = 400;
const OWNER_COUNT = 40;
const CAP = 8;
const TIME_BUDGET_MS = 20_000;

const buildNodes = () => Array.from({ length: TASK_COUNT }, (_, index) => {
  const owner = `worker-${index % OWNER_COUNT}`;
  return {
    id: `task-${index}`,
    subject: `Task ${index}`,
    description: `Deliver slice ${index}`,
    owner,
    metadata: {
      taskKey: `task-${index}`,
      instanceKey: owner,
      writeScope: [`src/slice-${index}`],
    },
  };
});

describe('large workspace run performance', () => {
  let root;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'alcode-large-run-'));
  });

  afterEach(async () => {
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  });

  it('plans, reloads and admits a 400-task run inside the budget', async () => {
    const config = TeamModeConfigSchema.parse({ base_dir: root, enabled: true });
    const teamRunId = randomUUID();
    const nodes = buildNodes();
    const timings = {};

    const startedAt = performance.now();
    let mark = startedAt;
    const created = await createTaskGraph(teamRunId, nodes, config);
    timings.write = Math.round(performance.now() - mark);
    expect(created.tasks).toHaveLength(TASK_COUNT);

    mark = performance.now();
    const loaded = await loadTaskGraph(teamRunId, config);
    timings.reload = Math.round(performance.now() - mark);
    expect(loaded.tasks).toHaveLength(TASK_COUNT);
    expect(loaded.orderKeys).toHaveLength(TASK_COUNT);

    mark = performance.now();
    const ready = selectReadyTasks(loaded.tasks, { maxSlots: CAP });
    timings.admit = Math.round(performance.now() - mark);
    expect(ready).toHaveLength(CAP);
    expect(new Set(ready.map((task) => task.owner)).size).toBe(CAP);

    mark = performance.now();
    const projection = projectTaskCapState(loaded.tasks, { maxSlots: CAP });
    timings.project = Math.round(performance.now() - mark);
    expect(projection.cap).toBe(CAP);
    expect(projection.running).toHaveLength(0);
    expect(projection.queued).toHaveLength(TASK_COUNT);
    expect(projection.blocked).toHaveLength(0);
    expect(projection.availableSlots).toBe(CAP);

    mark = performance.now();
    const secondProjection = projectTaskCapState(loaded.tasks, { maxSlots: CAP });
    timings.projectAgain = Math.round(performance.now() - mark);
    expect(secondProjection.queued).toHaveLength(TASK_COUNT);

    timings.total = Math.round(performance.now() - startedAt);
    console.log(`[large-run] ${TASK_COUNT} tasks, cap ${CAP}: ${JSON.stringify(timings)}ms`);

    expect(timings.total).toBeLessThan(TIME_BUDGET_MS);
  }, 60_000);
});
