import * as z from "zod"

import type { TeamModeConfig } from "../config"
import { getTaskClaimLockPath, getTaskFilePath, resolveBaseDir } from "../team-registry"
import { atomicWrite, withLock } from "../team-state-store/locks"
import { TaskSchema } from "../types"
import type { Task } from "../types"
import { canClaim } from "./dependencies"
import { getTask } from "./get"
import {
  readTaskWorkspaceMetadata,
  type TaskAssignmentEvent,
} from "./task-metadata"

const TASK_ADMISSION_ERROR_CODES = {
  invalid: "invalid_task_admission",
  notReassignable: "task_not_reassignable",
} as const

export type TaskAdmissionErrorCode = (typeof TASK_ADMISSION_ERROR_CODES)[keyof typeof TASK_ADMISSION_ERROR_CODES]

export class TaskAdmissionError extends Error {
  constructor(public readonly code: TaskAdmissionErrorCode, message: string) {
    super(message)
    this.name = "TaskAdmissionError"
  }
}

export class InvalidTaskAdmissionError extends TaskAdmissionError {
  constructor(message: string) {
    super(TASK_ADMISSION_ERROR_CODES.invalid, message)
    this.name = "InvalidTaskAdmissionError"
  }
}

export class InvalidTaskReassignmentError extends TaskAdmissionError {
  constructor(message: string) {
    super(TASK_ADMISSION_ERROR_CODES.invalid, message)
    this.name = "InvalidTaskReassignmentError"
  }
}

export class TaskNotReassignableError extends TaskAdmissionError {
  constructor(taskId: string, status: Task["status"]) {
    super(
      TASK_ADMISSION_ERROR_CODES.notReassignable,
      `task '${taskId}' cannot be reassigned from status '${status}'`,
    )
    this.name = "TaskNotReassignableError"
  }
}

export const TaskAdmissionOptionsSchema = z.object({
  maxSlots: z.number().int().nonnegative(),
}).strict()

export type TaskAdmissionOptions = z.infer<typeof TaskAdmissionOptionsSchema>

export const TASK_WORK_STATES = ["running", "queued", "blocked", "completed", "deleted"] as const

export type TaskWorkState = (typeof TASK_WORK_STATES)[number]

/** One task's derived admission state; never persisted beside the task file. */
export type TaskWorkStateEntry = {
  readonly taskId: string
  readonly taskKey?: string
  readonly owner?: string
  readonly state: TaskWorkState
}

/** The run cap and the task frontier it currently admits. */
export type TaskCapProjection = {
  readonly cap: number
  readonly availableSlots: number
  readonly capReached: boolean
  readonly running: readonly TaskWorkStateEntry[]
  readonly queued: readonly TaskWorkStateEntry[]
  readonly blocked: readonly TaskWorkStateEntry[]
  readonly completed: readonly TaskWorkStateEntry[]
  readonly deleted: readonly TaskWorkStateEntry[]
}

export const TaskReassignmentSchema = z.object({
  toOwner: z.string().trim().min(1),
  reason: z.string().trim().min(1),
}).strict()

export type TaskReassignment = z.infer<typeof TaskReassignmentSchema>

function scopeSegments(scope: string): string[] {
  return scope
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
}

function segmentsOverlap(leftSegments: readonly string[], rightSegments: readonly string[]): boolean {
  const sharedLength = Math.min(leftSegments.length, rightSegments.length)
  for (let index = 0; index < sharedLength; index += 1) {
    if (leftSegments[index] !== rightSegments[index]) return false
  }
  return true
}

/**
 * Two write scopes are unsafe to run together when one is the other or one is
 * its ancestor path. Globs are deliberately not interpreted: a declared scope
 * is a real path, not a pattern.
 */
export function writeScopesIntersect(left: readonly string[], right: readonly string[]): boolean {
  for (const leftScope of left) {
    const leftSegments = scopeSegments(leftScope)
    if (leftSegments.length === 0) continue
    for (const rightScope of right) {
      const rightSegments = scopeSegments(rightScope)
      if (rightSegments.length === 0) continue
      if (segmentsOverlap(leftSegments, rightSegments)) return true
    }
  }
  return false
}

/**
 * Tasks the run may admit right now: already claimable, one per owner, inside
 * the free slot count, and with a write scope that does not intersect an
 * active or just-selected task.
 */
export function selectReadyTasks(
  tasks: readonly Task[],
  options: TaskAdmissionOptions,
): Task[] {
  const parsedOptions = TaskAdmissionOptionsSchema.safeParse(options)
  if (!parsedOptions.success) {
    throw new InvalidTaskAdmissionError(`task admission options are invalid: ${parsedOptions.error.message}`)
  }

  const activeOwners = new Set<string>()
  const activeScopes: string[][] = []
  let activeTaskCount = 0
  for (const task of tasks) {
    if (task.status !== "claimed" && task.status !== "in_progress") continue
    activeTaskCount += 1
    if (task.owner !== undefined) activeOwners.add(task.owner)
    const scope = readTaskWorkspaceMetadata(task.metadata).writeScope ?? []
    if (scope.length > 0) activeScopes.push(scope)
  }

  const availableSlots = Math.max(0, parsedOptions.data.maxSlots - activeTaskCount)
  if (availableSlots === 0) return []

  const selected: Task[] = []
  const selectedOwners = new Set<string>()
  const selectedScopes: string[][] = []
  for (const task of tasks) {
    if (selected.length >= availableSlots) break
    if (task.status !== "pending") continue
    if (task.owner === undefined) continue
    if (activeOwners.has(task.owner) || selectedOwners.has(task.owner)) continue
    if (!canClaim(task, tasks)) continue

    const scope = readTaskWorkspaceMetadata(task.metadata).writeScope ?? []
    const intersectsActive = activeScopes.some((activeScope) => writeScopesIntersect(activeScope, scope))
    const intersectsSelected = selectedScopes.some((selectedScope) => writeScopesIntersect(selectedScope, scope))
    if (intersectsActive || intersectsSelected) continue

    selected.push(task)
    selectedOwners.add(task.owner)
    if (scope.length > 0) selectedScopes.push(scope)
  }

  return selected
}

function readTaskKey(task: Task): string | undefined {
  return readTaskWorkspaceMetadata(task.metadata).taskKey
}

type MutableTaskWorkStateEntry = {
  taskId: string
  taskKey?: string
  owner?: string
  state: TaskWorkState
}

function toWorkStateEntry(task: Task, state: TaskWorkState): TaskWorkStateEntry {
  const entry: MutableTaskWorkStateEntry = { taskId: task.id, state }
  const taskKey = readTaskKey(task)
  if (taskKey !== undefined) entry.taskKey = taskKey
  if (task.owner !== undefined) entry.owner = task.owner
  return entry
}

function classifyTaskWorkState(task: Task, allTasks: readonly Task[]): TaskWorkState {
  if (task.status === "claimed" || task.status === "in_progress") return "running"
  if (task.status === "completed") return "completed"
  if (task.status === "deleted") return "deleted"
  return canClaim(task, allTasks) ? "queued" : "blocked"
}

/**
 * Derives the run's task frontier from the authoritative task files: running
 * tasks count against the cap, dependency-blocked tasks are `blocked`, and a
 * claimable task waiting for a cap/owner/scope slot is `queued`. This is a
 * projection, not a second scheduler or status store: it never writes.
 */
export function projectTaskCapState(
  tasks: readonly Task[],
  options: TaskAdmissionOptions,
): TaskCapProjection {
  const parsedOptions = TaskAdmissionOptionsSchema.safeParse(options)
  if (!parsedOptions.success) {
    throw new InvalidTaskAdmissionError(`task admission options are invalid: ${parsedOptions.error.message}`)
  }

  const running: TaskWorkStateEntry[] = []
  const queued: TaskWorkStateEntry[] = []
  const blocked: TaskWorkStateEntry[] = []
  const completed: TaskWorkStateEntry[] = []
  const deleted: TaskWorkStateEntry[] = []

  for (const task of tasks) {
    const state = classifyTaskWorkState(task, tasks)
    const entry = toWorkStateEntry(task, state)
    if (state === "running") running.push(entry)
    else if (state === "queued") queued.push(entry)
    else if (state === "blocked") blocked.push(entry)
    else if (state === "completed") completed.push(entry)
    else deleted.push(entry)
  }

  const availableSlots = Math.max(0, parsedOptions.data.maxSlots - running.length)
  return {
    cap: parsedOptions.data.maxSlots,
    availableSlots,
    capReached: availableSlots === 0 && queued.length > 0,
    running,
    queued,
    blocked,
    completed,
    deleted,
  }
}

/**
 * The metadata patch a claim writes in the same atomic task-file update: the
 * attempt number, the child session when the caller already has it, and an
 * audit entry. Existing metadata is preserved by `claimTask`.
 */
export function buildTaskClaimMetadata(
  task: Task,
  memberName: string,
  childSessionId?: string,
  now: number = Date.now(),
): Task["metadata"] {
  const metadata = readTaskWorkspaceMetadata(task.metadata)
  const attempt = (metadata.attempt ?? 0) + 1
  const event: TaskAssignmentEvent = {
    event: "claimed",
    attempt,
    owner: memberName,
    status: "claimed",
    at: now,
  }
  if (childSessionId !== undefined) event.childSessionId = childSessionId

  const patch: Task["metadata"] = {
    attempt,
    assignmentHistory: [...(metadata.assignmentHistory ?? []), event],
  }
  if (childSessionId !== undefined) patch.childSessionId = childSessionId
  return patch
}

/**
 * Reassign a claimed or running task after an error. The task returns to
 * `pending` for the new owner, the attempt advances, and the old owner/session
 * stays in `assignmentHistory`. The claim lock serializes this with a claim.
 */
export async function reassignTask(
  teamRunId: string,
  taskId: string,
  reassignment: TaskReassignment,
  config: TeamModeConfig,
  now: number = Date.now(),
): Promise<Task> {
  const parsedReassignment = TaskReassignmentSchema.safeParse(reassignment)
  if (!parsedReassignment.success) {
    throw new InvalidTaskReassignmentError(`task reassignment is invalid: ${parsedReassignment.error.message}`)
  }

  const baseDirectory = resolveBaseDir(config)
  const claimLockPath = getTaskClaimLockPath(baseDirectory, teamRunId, taskId)

  return withLock(claimLockPath, async () => {
    const task = await getTask(teamRunId, taskId, config)
    if (task.status !== "claimed" && task.status !== "in_progress") {
      throw new TaskNotReassignableError(taskId, task.status)
    }

    const metadata = readTaskWorkspaceMetadata(task.metadata)
    const previousAttempt = metadata.attempt ?? 1
    const event: TaskAssignmentEvent = {
      event: "reassigned",
      attempt: previousAttempt,
      status: task.status,
      reason: parsedReassignment.data.reason,
      at: now,
    }
    if (task.owner !== undefined) event.owner = task.owner
    if (metadata.childSessionId !== undefined) event.childSessionId = metadata.childSessionId
    const nextMetadata: Task["metadata"] = {
      ...(task.metadata ?? {}),
      attempt: previousAttempt + 1,
      assignmentHistory: [...(metadata.assignmentHistory ?? []), event],
    }
    delete nextMetadata.childSessionId

    const updatedTask = TaskSchema.parse({
      ...task,
      status: "pending",
      owner: parsedReassignment.data.toOwner,
      claimedAt: undefined,
      metadata: nextMetadata,
      updatedAt: now,
    })

    await atomicWrite(
      getTaskFilePath(baseDirectory, teamRunId, taskId),
      `${JSON.stringify(updatedTask, null, 2)}\n`,
    )
    return updatedTask
  }, { ownerTag: `reassign-task:${parsedReassignment.data.toOwner}` })
}
