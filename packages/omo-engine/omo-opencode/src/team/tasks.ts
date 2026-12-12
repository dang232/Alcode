/**
 * Native team member operations: team tasklist over team-core.
 *
 * Binds a team-core tasklist to a single native team run: the run id plus the
 * team-core config. Every orchestration call curries these two so callers
 * never re-thread them.
 */
import {
  canClaim,
  claimTask,
  createTask,
  createTaskGraph,
  getTask,
  listTasks,
  loadTaskGraph,
  reassignTask,
  selectReadyTasks,
  updateTaskStatus,
  validateTaskGraph,
} from "../../../team-core/src/team-tasklist/index.ts"
import type {
  ClaimTaskOptions,
  TaskAdmissionOptions,
  TaskGraphLimits,
  TaskGraphNodeInput,
  TaskGraphResult,
  TaskReassignment,
  ValidatedTaskGraph,
} from "../../../team-core/src/team-tasklist/index.ts"
import type { Task } from "../../../team-core/src/types.ts"

import type { TeamModeConfig } from "../../../team-core/src/config.ts"

export type TeamTasklistContext = {
  readonly teamRunId: string
  readonly config: TeamModeConfig
}

export type CreateTeamTaskInput = {
  readonly subject: string
  readonly description: string
  readonly status: Task["status"]
  readonly owner?: string
  readonly activeForm?: string
  readonly blocks?: readonly string[]
  readonly blockedBy?: readonly string[]
  readonly metadata?: Task["metadata"]
}

export type TeamTaskFilter = {
  readonly status?: Task["status"]
  readonly owner?: string
}

export function createTeamTask(ctx: TeamTasklistContext, input: CreateTeamTaskInput): Promise<Task> {
  const taskInput: Omit<Task, "id" | "createdAt" | "updatedAt" | "version"> = {
    subject: input.subject,
    description: input.description,
    status: input.status,
    blocks: [...(input.blocks ?? [])],
    blockedBy: [...(input.blockedBy ?? [])],
  }
  if (input.owner !== undefined) taskInput.owner = input.owner
  if (input.activeForm !== undefined) taskInput.activeForm = input.activeForm
  if (input.metadata !== undefined) taskInput.metadata = input.metadata
  return createTask(ctx.teamRunId, taskInput, ctx.config)
}

export function listTeamTasks(ctx: TeamTasklistContext, filter?: TeamTaskFilter): Promise<Task[]> {
  return listTasks(ctx.teamRunId, ctx.config, filter)
}

export function getTeamTask(ctx: TeamTasklistContext, taskId: string): Promise<Task> {
  return getTask(ctx.teamRunId, taskId, ctx.config)
}

export function claimTeamTask(
  ctx: TeamTasklistContext,
  taskId: string,
  memberName: string,
  options?: ClaimTaskOptions,
): Promise<Task> {
  return claimTask(ctx.teamRunId, taskId, memberName, ctx.config, options)
}

export function validateTeamTaskGraph(
  tasks: readonly TaskGraphNodeInput[],
  limits?: TaskGraphLimits,
): ValidatedTaskGraph {
  return validateTaskGraph(tasks, limits)
}

export function createTeamTaskGraph(
  ctx: TeamTasklistContext,
  tasks: readonly TaskGraphNodeInput[],
  limits?: TaskGraphLimits,
): Promise<TaskGraphResult> {
  return createTaskGraph(ctx.teamRunId, tasks, ctx.config, limits)
}

function loadTeamTaskGraph(ctx: TeamTasklistContext): Promise<TaskGraphResult> {
  return loadTaskGraph(ctx.teamRunId, ctx.config)
}

function selectAdmissibleTeamTasks(
  tasks: readonly Task[],
  options: TaskAdmissionOptions,
): Task[] {
  return selectReadyTasks(tasks, options)
}

export function reassignTeamTask(
  ctx: TeamTasklistContext,
  taskId: string,
  reassignment: TaskReassignment,
  now?: number,
): Promise<Task> {
  return reassignTask(ctx.teamRunId, taskId, reassignment, ctx.config, now)
}

export function updateTeamTaskStatus(
  ctx: TeamTasklistContext,
  taskId: string,
  status: Task["status"],
  memberName: string,
): Promise<Task> {
  return updateTaskStatus(ctx.teamRunId, taskId, status, memberName, ctx.config)
}

/**
 * Whether the task's `blockedBy` dependencies are all satisfied (completed or
 * absent), so a member may claim it now. Reads the task and the full run
 * tasklist and applies team-core's `canClaim`.
 */
export async function canClaimTeamTask(ctx: TeamTasklistContext, taskId: string): Promise<boolean> {
  const task = await getTeamTask(ctx, taskId)
  const allTasks = await listTeamTasks(ctx)
  return canClaim(task, allTasks)
}
