import type { TeamModeConfig } from "../config"
import { getTaskClaimLockPath, getTaskFilePath, resolveBaseDir } from "../team-registry"
import { atomicWrite, withLock } from "../team-state-store/locks"
import { TaskSchema } from "../types"
import type { Task } from "../types"
import { claimTask } from "./claim"
import { getTask } from "./get"

const ALLOWED_TRANSITIONS: Readonly<Record<Task["status"], ReadonlyArray<Task["status"]>>> = {
  pending: ["claimed", "deleted"],
  claimed: ["in_progress", "deleted"],
  in_progress: ["completed", "deleted"],
  completed: ["deleted"],
  deleted: [],
}

function isValidTransition(currentStatus: Task["status"], nextStatus: Task["status"]): boolean {
  if (currentStatus === nextStatus) return true
  return ALLOWED_TRANSITIONS[currentStatus].includes(nextStatus)
}

export class InvalidTaskTransitionError extends Error {
  constructor(currentStatus: Task["status"], nextStatus: Task["status"]) {
    super(`no reverse transitions from ${currentStatus} to ${nextStatus}`)
    this.name = "InvalidTaskTransitionError"
  }
}

export class CrossOwnerUpdateError extends Error {
  constructor(message = "cross-owner updates are not allowed") {
    super(message)
    this.name = "CrossOwnerUpdateError"
  }
}

export async function updateTaskStatus(
  teamRunId: string,
  taskId: string,
  newStatus: Task["status"],
  memberName: string,
  config: TeamModeConfig,
): Promise<Task> {
  const task = await getTask(teamRunId, taskId, config)

  if (task.status === newStatus) return task

  if (task.status === "pending" && newStatus === "in_progress") {
    await claimTask(teamRunId, taskId, memberName, config)
    return updateTaskStatus(teamRunId, taskId, newStatus, memberName, config)
  }

  if (!isValidTransition(task.status, newStatus)) {
    throw new InvalidTaskTransitionError(task.status, newStatus)
  }

  if (newStatus !== "deleted" && task.owner !== memberName) {
    throw new CrossOwnerUpdateError()
  }

  const updatedTask = TaskSchema.parse({
    ...task,
    status: newStatus,
    updatedAt: Date.now(),
  })

  await atomicWrite(
    getTaskFilePath(resolveBaseDir(config), teamRunId, taskId),
    `${JSON.stringify(updatedTask, null, 2)}\n`,
  )

  return updatedTask
}

/**
 * Merge supervision metadata into one task without changing its lifecycle
 * status. Used when a task can no longer make progress (for example its owner
 * session was lost past the retry policy): the disposition is recorded in the
 * task file so task views do not keep showing it as in-progress work. The
 * write takes the same claim lock as a claim/reassign, so it cannot race one.
 */
export async function annotateTask(
  teamRunId: string,
  taskId: string,
  metadata: NonNullable<Task["metadata"]>,
  config: TeamModeConfig,
): Promise<Task> {
  const baseDirectory = resolveBaseDir(config)
  const claimLockPath = getTaskClaimLockPath(baseDirectory, teamRunId, taskId)

  return withLock(claimLockPath, async () => {
    const task = await getTask(teamRunId, taskId, config)
    const updatedTask = TaskSchema.parse({
      ...task,
      metadata: { ...task.metadata, ...metadata },
      updatedAt: Date.now(),
    })

    await atomicWrite(
      getTaskFilePath(baseDirectory, teamRunId, taskId),
      `${JSON.stringify(updatedTask, null, 2)}\n`,
    )
    return updatedTask
  }, { ownerTag: `annotate-task:${teamRunId}` })
}
