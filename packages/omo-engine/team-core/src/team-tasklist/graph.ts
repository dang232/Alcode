import { access, mkdir, rm } from "node:fs/promises"
import path from "node:path"

import * as z from "zod"

import type { TeamModeConfig } from "../config"
import { getTaskFilePath, getTasksDir, resolveBaseDir } from "../team-registry"
import { atomicWrite, withLock } from "../team-state-store/locks"
import { TaskSchema } from "../types"
import type { Task } from "../types"
import { listTasks } from "./list"
import { readTaskHighWatermark, writeTaskHighWatermark } from "./store"
import { taskStableKey } from "./task-metadata"

export const TASK_GRAPH_ERROR_CODES = {
  invalid: "invalid_task_graph",
  duplicateId: "duplicate_task_id",
  unknownDependency: "unknown_task_dependency",
  cycle: "task_dependency_cycle",
  fanout: "task_fanout_exceeded",
  conflict: "task_graph_conflict",
} as const

export type TaskGraphErrorCode = (typeof TASK_GRAPH_ERROR_CODES)[keyof typeof TASK_GRAPH_ERROR_CODES]

export class TaskGraphError extends Error {
  constructor(public readonly code: TaskGraphErrorCode, message: string) {
    super(message)
    this.name = "TaskGraphError"
  }
}

export class InvalidTaskGraphError extends TaskGraphError {
  constructor(message: string) {
    super(TASK_GRAPH_ERROR_CODES.invalid, message)
    this.name = "InvalidTaskGraphError"
  }
}

export class DuplicateTaskIdError extends TaskGraphError {
  constructor(taskId: string) {
    super(TASK_GRAPH_ERROR_CODES.duplicateId, `duplicate task id: ${taskId}`)
    this.name = "DuplicateTaskIdError"
  }
}

export class UnknownTaskDependencyError extends TaskGraphError {
  constructor(taskId: string, dependencyId: string) {
    super(
      TASK_GRAPH_ERROR_CODES.unknownDependency,
      `task '${taskId}' references unknown dependency '${dependencyId}'`,
    )
    this.name = "UnknownTaskDependencyError"
  }
}

export class TaskDependencyCycleError extends TaskGraphError {
  constructor(taskId: string) {
    super(TASK_GRAPH_ERROR_CODES.cycle, `task dependency cycle at '${taskId}'`)
    this.name = "TaskDependencyCycleError"
  }
}

export class TaskGraphFanoutError extends TaskGraphError {
  constructor(declaredTasks: number, maxTasks: number) {
    super(
      TASK_GRAPH_ERROR_CODES.fanout,
      `the graph declares ${declaredTasks} tasks, over the ${maxTasks} task cap`,
    )
    this.name = "TaskGraphFanoutError"
  }
}

export class TaskGraphConflictError extends TaskGraphError {
  constructor(taskId: string) {
    super(TASK_GRAPH_ERROR_CODES.conflict, `task id '${taskId}' already exists in this run`)
    this.name = "TaskGraphConflictError"
  }
}

export const TaskGraphNodeSchema = z.object({
  id: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  subject: z.string(),
  description: z.string(),
  activeForm: z.string().optional(),
  owner: z.string().optional(),
  blocks: z.array(z.string()).default([]),
  blockedBy: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.json()).optional(),
}).strict()

export type TaskGraphNode = z.infer<typeof TaskGraphNodeSchema>
export type TaskGraphNodeInput = z.input<typeof TaskGraphNodeSchema>

export type TaskGraphLimits = {
  readonly maxTasks?: number
}

export type ValidatedTaskGraph = {
  readonly nodes: readonly TaskGraphNode[]
  readonly order: readonly TaskGraphNode[]
}

export type TaskGraphResult = {
  readonly tasks: readonly Task[]
  readonly idByKey: ReadonlyMap<string, string>
  readonly orderKeys: readonly string[]
}

type TaskEdges = {
  readonly blockedBy: Map<string, Set<string>>
  readonly blocks: Map<string, Set<string>>
}

function parseNodes(rawNodes: readonly TaskGraphNodeInput[]): TaskGraphNode[] {
  const nodes: TaskGraphNode[] = []
  for (const [index, rawNode] of rawNodes.entries()) {
    const parsedNode = TaskGraphNodeSchema.safeParse(rawNode)
    if (!parsedNode.success) {
      throw new InvalidTaskGraphError(`task graph node ${index} is invalid: ${parsedNode.error.message}`)
    }
    nodes.push(parsedNode.data)
  }
  return nodes
}

function buildEdges(nodes: readonly TaskGraphNode[]): TaskEdges {
  const nodeIds = new Set(nodes.map((node) => node.id))
  const blockedBy = new Map<string, Set<string>>()
  const blocks = new Map<string, Set<string>>()
  for (const node of nodes) {
    blockedBy.set(node.id, new Set(node.blockedBy))
    blocks.set(node.id, new Set(node.blocks))
  }

  for (const node of nodes) {
    for (const dependencyId of node.blockedBy) {
      if (!nodeIds.has(dependencyId)) {
        throw new UnknownTaskDependencyError(node.id, dependencyId)
      }
    }
    for (const blockedId of node.blocks) {
      if (!nodeIds.has(blockedId)) {
        throw new UnknownTaskDependencyError(node.id, blockedId)
      }
      blockedBy.get(blockedId)?.add(node.id)
    }
  }

  for (const node of nodes) {
    for (const dependencyId of blockedBy.get(node.id) ?? []) {
      blocks.get(dependencyId)?.add(node.id)
    }
  }

  return { blockedBy, blocks }
}

function sortedByDeclaration(ids: Iterable<string>, declarationIndex: ReadonlyMap<string, number>): string[] {
  return [...ids].sort((leftId, rightId) => {
    const leftIndex = declarationIndex.get(leftId) ?? Number.MAX_SAFE_INTEGER
    const rightIndex = declarationIndex.get(rightId) ?? Number.MAX_SAFE_INTEGER
    return leftIndex - rightIndex
  })
}

type GraphNodeIdentity = {
  readonly id: string
}

function topologicalOrder(
  nodes: readonly GraphNodeIdentity[],
  blockedBy: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const declarationIndex = new Map(nodes.map((node, index) => [node.id, index]))
  const state = new Map<string, "visiting" | "done">()
  const order: string[] = []

  const visit = (taskId: string) => {
    const currentState = state.get(taskId)
    if (currentState === "done") return
    if (currentState === "visiting") throw new TaskDependencyCycleError(taskId)
    state.set(taskId, "visiting")
    for (const dependencyId of sortedByDeclaration(blockedBy.get(taskId) ?? [], declarationIndex)) {
      visit(dependencyId)
    }
    state.set(taskId, "done")
    order.push(taskId)
  }

  for (const node of nodes) visit(node.id)
  return order
}

function normalizeNodes(
  nodes: readonly TaskGraphNode[],
  edges: TaskEdges,
): Map<string, TaskGraphNode> {
  const declarationIndex = new Map(nodes.map((node, index) => [node.id, index]))
  const normalized = new Map<string, TaskGraphNode>()
  for (const node of nodes) {
    normalized.set(node.id, {
      ...node,
      blockedBy: sortedByDeclaration(edges.blockedBy.get(node.id) ?? [], declarationIndex),
      blocks: sortedByDeclaration(edges.blocks.get(node.id) ?? [], declarationIndex),
    })
  }
  return normalized
}

function requiredNode(nodes: ReadonlyMap<string, TaskGraphNode>, taskId: string): TaskGraphNode {
  const node = nodes.get(taskId)
  if (node === undefined) throw new InvalidTaskGraphError(`task graph lost node '${taskId}'`)
  return node
}

function requiredId(idByKey: ReadonlyMap<string, string>, key: string): string {
  const taskId = idByKey.get(key)
  if (taskId === undefined) throw new InvalidTaskGraphError(`task graph lost the id for '${key}'`)
  return taskId
}

function assertNoDuplicateIds(nodes: readonly TaskGraphNode[]): void {
  const seenIds = new Set<string>()
  for (const node of nodes) {
    if (seenIds.has(node.id)) throw new DuplicateTaskIdError(node.id)
    seenIds.add(node.id)
  }
}

/**
 * Validate the full planner graph before anything is written: duplicate stable
 * ids, unknown dependencies, cycles and the task cap are all refused here.
 */
export function validateTaskGraph(
  rawNodes: readonly TaskGraphNodeInput[],
  limits: TaskGraphLimits = {},
): ValidatedTaskGraph {
  const nodes = parseNodes(rawNodes)
  assertNoDuplicateIds(nodes)
  if (limits.maxTasks !== undefined && nodes.length > limits.maxTasks) {
    throw new TaskGraphFanoutError(nodes.length, limits.maxTasks)
  }

  const edges = buildEdges(nodes)
  const order = topologicalOrder(nodes, edges.blockedBy)
  const normalizedById = normalizeNodes(nodes, edges)

  return {
    nodes: nodes.map((node) => requiredNode(normalizedById, node.id)),
    order: order.map((taskId) => requiredNode(normalizedById, taskId)),
  }
}

async function taskFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

function buildTaskMetadata(node: TaskGraphNode): Task["metadata"] {
  const declaredKey = node.metadata?.taskKey
  if (declaredKey !== undefined && declaredKey !== node.id) {
    throw new InvalidTaskGraphError(
      `task '${node.id}' carries a different metadata.taskKey '${String(declaredKey)}'`,
    )
  }

  return {
    ...(node.metadata ?? {}),
    taskKey: node.id,
    blockedByKeys: [...node.blockedBy],
    blocksKeys: [...node.blocks],
  }
}

function buildTask(
  node: TaskGraphNode,
  idByKey: ReadonlyMap<string, string>,
  now: number,
): Task {
  const taskInput: Task = {
    version: 1,
    id: requiredId(idByKey, node.id),
    subject: node.subject,
    description: node.description,
    status: "pending",
    blocks: node.blocks.map((blockedKey) => requiredId(idByKey, blockedKey)),
    blockedBy: node.blockedBy.map((dependencyKey) => requiredId(idByKey, dependencyKey)),
    metadata: buildTaskMetadata(node),
    createdAt: now,
    updatedAt: now,
  }
  if (node.activeForm !== undefined) taskInput.activeForm = node.activeForm
  if (node.owner !== undefined) taskInput.owner = node.owner
  return TaskSchema.parse(taskInput)
}

/**
 * Persist the whole validated graph in one lock acquisition before dispatch.
 * Stable planner ids live in `metadata.taskKey`; task files keep the decimal
 * ids the existing store, path guard and claim locks already use. A write
 * failure removes the files this call wrote and restores the watermark.
 */
export async function createTaskGraph(
  teamRunId: string,
  rawNodes: readonly TaskGraphNodeInput[],
  config: TeamModeConfig,
  limits: TaskGraphLimits = {},
): Promise<TaskGraphResult> {
  const validated = validateTaskGraph(rawNodes, limits)
  const baseDirectory = resolveBaseDir(config)
  const tasksDirectory = getTasksDir(baseDirectory, teamRunId)
  await mkdir(tasksDirectory, { recursive: true, mode: 0o700 })
  await mkdir(path.join(tasksDirectory, "claims"), { recursive: true, mode: 0o700 })

  return withLock(path.join(tasksDirectory, ".lock"), async () => {
    const existingKeys = new Set(
      (await listTasks(teamRunId, config)).map((task) => taskStableKey(task)),
    )
    for (const node of validated.nodes) {
      if (existingKeys.has(node.id)) throw new DuplicateTaskIdError(node.id)
    }

    const previousWatermark = await readTaskHighWatermark(tasksDirectory)
    const idByKey = new Map<string, string>()
    let nextTaskId = previousWatermark + 1
    for (const node of validated.nodes) {
      idByKey.set(node.id, String(nextTaskId))
      nextTaskId += 1
    }

    for (const taskId of idByKey.values()) {
      if (await taskFileExists(getTaskFilePath(baseDirectory, teamRunId, taskId))) {
        throw new TaskGraphConflictError(taskId)
      }
    }

    const now = Date.now()
    const taskById = new Map<string, Task>()
    for (const node of validated.nodes) {
      const task = buildTask(node, idByKey, now)
      taskById.set(task.id, task)
    }
    const orderedTasks = validated.order.map((node) => {
      const task = taskById.get(requiredId(idByKey, node.id))
      if (task === undefined) throw new InvalidTaskGraphError(`task graph lost task '${node.id}'`)
      return task
    })

    const writtenFiles: string[] = []
    try {
      for (const task of orderedTasks) {
        const taskPath = getTaskFilePath(baseDirectory, teamRunId, task.id)
        await atomicWrite(taskPath, `${JSON.stringify(task, null, 2)}\n`)
        writtenFiles.push(taskPath)
      }
      await writeTaskHighWatermark(tasksDirectory, nextTaskId - 1)
    } catch (error) {
      await Promise.allSettled(writtenFiles.map((filePath) => rm(filePath, { force: true })))
      await Promise.allSettled([writeTaskHighWatermark(tasksDirectory, previousWatermark)])
      throw error
    }

    return {
      tasks: orderedTasks,
      idByKey,
      orderKeys: validated.order.map((node) => node.id),
    }
  }, { ownerTag: `create-task-graph:${teamRunId}` })
}

function validatePersistedTasks(tasks: readonly Task[]) {
  const tasksById = new Map<string, Task>()
  const keyById = new Map<string, string>()
  for (const task of tasks) {
    if (tasksById.has(task.id)) throw new DuplicateTaskIdError(task.id)
    tasksById.set(task.id, task)
    const stableKey = taskStableKey(task)
    if (keyById.has(stableKey)) throw new DuplicateTaskIdError(stableKey)
    keyById.set(stableKey, task.id)
  }

  const blockedBy = new Map<string, Set<string>>()
  for (const task of tasks) {
    blockedBy.set(task.id, new Set(task.blockedBy))
    for (const dependencyId of task.blockedBy) {
      if (!tasksById.has(dependencyId)) throw new UnknownTaskDependencyError(task.id, dependencyId)
    }
    for (const blockedId of task.blocks) {
      if (!tasksById.has(blockedId)) throw new UnknownTaskDependencyError(task.id, blockedId)
    }
  }
  return { blockedBy }
}

/** Reload the persisted graph and re-check its edges; corruption fails visibly. */
export async function loadTaskGraph(
  teamRunId: string,
  config: TeamModeConfig,
): Promise<TaskGraphResult> {
  const tasks = await listTasks(teamRunId, config)
  const { blockedBy } = validatePersistedTasks(tasks)
  const tasksById = new Map(tasks.map((task) => [task.id, task]))
  const order = topologicalOrder(
    tasks.map((task) => ({
      ...task,
      id: task.id,
      blocks: task.blocks,
      blockedBy: task.blockedBy,
    })),
    blockedBy,
  )
  const idByKey = new Map<string, string>()
  for (const task of tasks) idByKey.set(taskStableKey(task), task.id)
  const orderedTasks = order.map((taskId) => {
    const task = tasksById.get(taskId)
    if (task === undefined) throw new InvalidTaskGraphError(`task graph lost task '${taskId}'`)
    return task
  })

  return {
    tasks: orderedTasks,
    idByKey,
    orderKeys: orderedTasks.map(taskStableKey),
  }
}
