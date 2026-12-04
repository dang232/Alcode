/// <reference types="bun-types" />

import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import path from "node:path"

import { claimTask, BlockedByError } from "./claim"
import {
  createTaskGraph,
  DuplicateTaskIdError,
  loadTaskGraph,
  TaskDependencyCycleError,
  TaskGraphFanoutError,
  UnknownTaskDependencyError,
} from "./graph"
import { listTasks } from "./list"
import { buildTaskClaimMetadata, reassignTask } from "./admission"
import { readTaskWorkspaceMetadata } from "./task-metadata"
import { createTasklistFixture } from "./test-support"
import type { Task } from "../types"
import { updateTaskStatus } from "./update"
import { TeamModeConfigSchema } from "../config"

function taskByStableKey(tasks: readonly Task[], key: string): Task {
  const task = tasks.find((candidate) => readTaskWorkspaceMetadata(candidate.metadata).taskKey === key)
  if (task === undefined) throw new Error(`task '${key}' not found`)
  return task
}

async function completeTask(
  fixture: Awaited<ReturnType<typeof createTasklistFixture>>,
  task: Task,
  owner: string,
): Promise<void> {
  await claimTask(fixture.teamRunId, task.id, owner, fixture.config)
  await updateTaskStatus(fixture.teamRunId, task.id, "in_progress", owner, fixture.config)
  await updateTaskStatus(fixture.teamRunId, task.id, "completed", owner, fixture.config)
}

test("diamond graph persists in dependency order and refuses an early claim", async () => {
  const fixture = await createTasklistFixture()

  try {
    const graph = await createTaskGraph(fixture.teamRunId, [
      { id: "a", subject: "A", description: "root", owner: "alpha" },
      { id: "b", subject: "B", description: "left", owner: "beta", blockedBy: ["a"] },
      { id: "c", subject: "C", description: "right", owner: "gamma", blockedBy: ["a"] },
      { id: "d", subject: "D", description: "join", owner: "alpha", blockedBy: ["b", "c"] },
    ], fixture.config)

    expect(graph.orderKeys).toEqual(["a", "b", "c", "d"])
    expect(graph.tasks.map((task) => readTaskWorkspaceMetadata(task.metadata).taskKey))
      .toEqual(["a", "b", "c", "d"])

    const taskA = taskByStableKey(graph.tasks, "a")
    const taskB = taskByStableKey(graph.tasks, "b")
    const taskC = taskByStableKey(graph.tasks, "c")
    const taskD = taskByStableKey(graph.tasks, "d")

    expect([...taskD.blockedBy].sort()).toEqual([taskB.id, taskC.id].sort())
    expect(taskB.blockedBy).toEqual([taskA.id])
    expect(taskA.blocks.map(String).sort()).toEqual([taskB.id, taskC.id].sort())
    expect(readTaskWorkspaceMetadata(taskB.metadata).blockedByKeys).toEqual(["a"])

    await expect(claimTask(fixture.teamRunId, taskD.id, "alpha", fixture.config))
      .rejects.toBeInstanceOf(BlockedByError)

    await completeTask(fixture, taskA, "alpha")
    await expect(claimTask(fixture.teamRunId, taskD.id, "alpha", fixture.config))
      .rejects.toBeInstanceOf(BlockedByError)

    await completeTask(fixture, taskB, "beta")
    await completeTask(fixture, taskC, "gamma")

    const claimedD = await claimTask(fixture.teamRunId, taskD.id, "alpha", fixture.config)
    expect(claimedD.status).toBe("claimed")
    expect(claimedD.owner).toBe("alpha")

    const reloaded = await loadTaskGraph(fixture.teamRunId, fixture.config)
    expect(reloaded.orderKeys).toEqual(["a", "b", "c", "d"])
    expect(taskByStableKey(reloaded.tasks, "d").blockedBy.sort()).toEqual([taskB.id, taskC.id].sort())
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("cycle, unknown dependency, duplicate id and fan-out cap are rejected before any task file", async () => {
  const fixture = await createTasklistFixture()

  try {
    await expect(createTaskGraph(fixture.teamRunId, [
      { id: "a", subject: "A", description: "cycle a", blockedBy: ["b"] },
      { id: "b", subject: "B", description: "cycle b", blockedBy: ["a"] },
    ], fixture.config)).rejects.toBeInstanceOf(TaskDependencyCycleError)

    await expect(createTaskGraph(fixture.teamRunId, [
      { id: "a", subject: "A", description: "unknown", blockedBy: ["missing"] },
    ], fixture.config)).rejects.toBeInstanceOf(UnknownTaskDependencyError)

    await expect(createTaskGraph(fixture.teamRunId, [
      { id: "a", subject: "A", description: "one" },
      { id: "a", subject: "A again", description: "duplicate" },
    ], fixture.config)).rejects.toBeInstanceOf(DuplicateTaskIdError)

    await expect(createTaskGraph(fixture.teamRunId, [
      { id: "a", subject: "A", description: "one" },
      { id: "b", subject: "B", description: "two" },
      { id: "c", subject: "C", description: "three" },
    ], fixture.config, { maxTasks: 2 })).rejects.toBeInstanceOf(TaskGraphFanoutError)

    expect(await listTasks(fixture.teamRunId, fixture.config)).toEqual([])

    const runtimeDirectory = path.join(fixture.rootDirectory, "runtime", fixture.teamRunId)
    expect(await readdir(runtimeDirectory)).toContain("tasks")
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("a second graph cannot reuse a stable planner id in the same run", async () => {
  const fixture = await createTasklistFixture()

  try {
    await createTaskGraph(fixture.teamRunId, [
      { id: "build", subject: "Build", description: "first graph" },
    ], fixture.config)

    await expect(createTaskGraph(fixture.teamRunId, [
      { id: "build", subject: "Build again", description: "second graph" },
    ], fixture.config)).rejects.toBeInstanceOf(DuplicateTaskIdError)
    expect(await listTasks(fixture.teamRunId, fixture.config)).toHaveLength(1)
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("graph and attempt state reload after a restart without a second store", async () => {
  const fixture = await createTasklistFixture()

  try {
    const graph = await createTaskGraph(fixture.teamRunId, [
      { id: "build", subject: "Build", description: "build it", owner: "alpha" },
      { id: "ship", subject: "Ship", description: "ship it", owner: "beta", blockedBy: ["build"] },
    ], fixture.config)
    const buildTask = taskByStableKey(graph.tasks, "build")
    const claimed = await claimTask(
      fixture.teamRunId,
      buildTask.id,
      "alpha",
      fixture.config,
      { metadata: buildTaskClaimMetadata(buildTask, "alpha", "ses_build_1", 1_800_000_000_000) },
    )

    const restartedConfig = TeamModeConfigSchema.parse({
      base_dir: fixture.rootDirectory,
      enabled: true,
    })
    const reloaded = await loadTaskGraph(fixture.teamRunId, restartedConfig)
    const reloadedBuild = taskByStableKey(reloaded.tasks, "build")

    expect(reloaded.orderKeys).toEqual(["build", "ship"])
    expect(reloadedBuild.id).toBe(claimed.id)
    expect(readTaskWorkspaceMetadata(reloadedBuild.metadata)).toMatchObject({
      taskKey: "build",
      attempt: 1,
      childSessionId: "ses_build_1",
    })

    const runtimeDirectory = path.join(fixture.rootDirectory, "runtime", fixture.teamRunId)
    expect(await readdir(runtimeDirectory)).toEqual(["tasks"])
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("reassignment after an error keeps the old attempt in the audit trail", async () => {
  const fixture = await createTasklistFixture()

  try {
    const graph = await createTaskGraph(fixture.teamRunId, [
      { id: "fix", subject: "Fix", description: "fix it", owner: "alpha" },
    ], fixture.config)
    const task = graph.tasks[0]
    if (task === undefined) throw new Error("expected a task")
    await claimTask(
      fixture.teamRunId,
      task.id,
      "alpha",
      fixture.config,
      { metadata: buildTaskClaimMetadata(task, "alpha", "ses_alpha_1", 1_800_000_000_000) },
    )
    await updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "alpha", fixture.config)

    const reassigned = await reassignTask(
      fixture.teamRunId,
      task.id,
      { toOwner: "beta", reason: "child crashed" },
      fixture.config,
      1_800_000_000_100,
    )

    expect(reassigned.status).toBe("pending")
    expect(reassigned.owner).toBe("beta")
    expect(reassigned.claimedAt).toBeUndefined()
    expect(readTaskWorkspaceMetadata(reassigned.metadata)).toMatchObject({
      attempt: 2,
      assignmentHistory: [
        {
          event: "claimed",
          attempt: 1,
          owner: "alpha",
          childSessionId: "ses_alpha_1",
        },
        {
          event: "reassigned",
          attempt: 1,
          owner: "alpha",
          childSessionId: "ses_alpha_1",
          status: "in_progress",
          reason: "child crashed",
        },
      ],
    })
    expect(readTaskWorkspaceMetadata(reassigned.metadata).childSessionId).toBeUndefined()

    const reloaded = await listTasks(fixture.teamRunId, fixture.config)
    expect(readTaskWorkspaceMetadata(reloaded[0]?.metadata).assignmentHistory).toHaveLength(2)

    const reclaimed = await claimTask(
      fixture.teamRunId,
      task.id,
      "beta",
      fixture.config,
      { metadata: buildTaskClaimMetadata(reassigned, "beta", "ses_beta_1", 1_800_000_000_200) },
    )
    expect(readTaskWorkspaceMetadata(reclaimed.metadata)).toMatchObject({
      attempt: 3,
      childSessionId: "ses_beta_1",
    })
    expect(readTaskWorkspaceMetadata(reclaimed.metadata).assignmentHistory).toHaveLength(3)
  } finally {
    await fixture.cleanup()
  }
}, 30_000)
