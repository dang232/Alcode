/**
 * Mid-run re-plan mutations, kept out of the controller so the engine's real
 * tasklist store can be driven in a test with a temp `base_dir`.
 *
 * A re-plan removes only tasks nobody started: `pending -> deleted`. A task a
 * member claimed or is working stays, so a blocker never yanks work in flight.
 * The new tasks are ordinary engine tasks, which is what makes the re-plan a
 * visible diff in the run view.
 */
import { createTask } from '../../../../omo-engine/team-core/src/team-tasklist/store.ts';
import { listTasks } from '../../../../omo-engine/team-core/src/team-tasklist/list.ts';
import { updateTaskStatus } from '../../../../omo-engine/team-core/src/team-tasklist/update.ts';

const MAX_REPLAN_TASKS = 24;

export class TaskReplanError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TaskReplanError';
  }
}

const text = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null);

export const listRunTasks = async ({ teamRunId, config }) => {
  const tasks = await listTasks(teamRunId, config);
  return tasks
    .filter((task) => task.status !== 'deleted')
    .map((task) => ({
      id: task.id,
      subject: task.subject,
      status: task.status,
      owner: text(task.owner),
      blocks: Array.isArray(task.blocks) ? task.blocks : [],
      blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy : [],
    }));
};

export const replanRunTasks = async ({ teamRunId, tasks, reason, config, now = Date.now }) => {
  if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > MAX_REPLAN_TASKS) {
    throw new TaskReplanError(`tasks must be 1-${MAX_REPLAN_TASKS} entries`);
  }
  for (const plan of tasks) {
    if (text(plan?.subject) === null) throw new TaskReplanError('every replanned task needs a subject');
  }

  const existing = await listTasks(teamRunId, config);
  const removed = [];
  for (const task of existing) {
    if (task.status !== 'pending') continue;
    await updateTaskStatus(teamRunId, task.id, 'deleted', 'team-lead', config);
    removed.push(task.id);
  }

  const created = [];
  const stamp = now();
  for (const [index, plan] of tasks.entries()) {
    const subject = text(plan?.subject);
    const task = await createTask(teamRunId, {
      subject,
      description: text(plan?.description) ?? subject,
      status: 'pending',
      blocks: [],
      blockedBy: [],
      metadata: {
        taskKey: text(plan?.key) ?? `replan-${stamp}-${index}`,
        origin: 'replan',
        ...(text(reason) !== null ? { replanReason: text(reason) } : {}),
      },
      ...(text(plan?.owner) !== null ? { owner: text(plan.owner) } : {}),
    }, config);
    created.push(task.id);
  }

  return { teamRunId, removed, created };
};
