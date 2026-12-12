/// <reference types="bun-types" />

import { expect, test } from "bun:test"

import { TaskSchema } from "../types"
import type { Task } from "../types"
import { AlreadyClaimedError, claimTask } from "./claim"
import {
  buildTaskClaimMetadata,
  InvalidTaskAdmissionError,
  reassignTask,
  selectReadyTasks,
  TaskNotReassignableError,
  writeScopesIntersect,
} from "./admission"
import { createTask } from "./store"
import { createTaskInput, createTasklistFixture } from "./test-support"
import { readTaskWorkspaceMetadata } from "./task-metadata"
import { updateTaskStatus } from "./update"

const NOW = 1_800_000_000_000

function buildTask(
  id: string,
  owner: string | undefined,
  status: Task["status"],
  metadata: Task["metadata"] = {},
  blockedBy: string[] = [],
): Task {
  const taskInput: Task = {
    version: 1,
    id,
    subject: `subject-${id}`,
    description: `description-${id}`,
    status,
    blocks: [],
    blockedBy,
    metadata,
    createdAt: NOW,
    updatedAt: NOW,
  }
  if (owner !== undefined) taskInput.owner = owner
  if (status === "claimed" || status === "in_progress") taskInput.claimedAt = NOW
  return TaskSchema.parse(taskInput)
}

test("write scope intersection treats a shared path or ancestor as unsafe", () => {
  expect(writeScopesIntersect(["src/api"], ["src/api"])).toBe(true)
  expect(writeScopesIntersect(["src/api"], ["src/api/handler.ts"])).toBe(true)
  expect(writeScopesIntersect(["src"], ["src/api/handler.ts"])).toBe(true)
  expect(writeScopesIntersect(["src/api"], ["src/web"])).toBe(false)
  expect(writeScopesIntersect(["src/api"], ["src-api"])).toBe(false)
  expect(writeScopesIntersect([], ["src/api"])).toBe(false)
  expect(writeScopesIntersect(["./src\\api"], ["src/api/file.ts"])).toBe(true)
})

test("selectReadyTasks honors dependencies, free slots and write-scope exclusion", () => {
  const active = buildTask("1", "alpha", "claimed", { writeScope: ["src/api"] })
  const overlapping = buildTask("2", "beta", "pending", { writeScope: ["src/api/handler.ts"] })
  const disjoint = buildTask("3", "gamma", "pending", { writeScope: ["docs"] })
  const ancestor = buildTask("4", "delta", "pending", { writeScope: ["src"] })
  const blocked = buildTask("5", "epsilon", "pending", {}, ["1"])

  const selected = selectReadyTasks([active, overlapping, disjoint, ancestor, blocked], { maxSlots: 3 })

  expect(selected.map((task) => task.id)).toEqual(["3"])
  expect(selectReadyTasks([active, disjoint], { maxSlots: 1 })).toEqual([])
})

test("selectReadyTasks admits a dependent only after its dependency completes", () => {
  const blocker = buildTask("1", "alpha", "pending")
  const dependent = buildTask("2", "beta", "pending", {}, ["1"])

  expect(selectReadyTasks([blocker, dependent], { maxSlots: 2 }).map((task) => task.id)).toEqual(["1"])

  const completedBlocker = buildTask("1", "alpha", "completed")
  expect(selectReadyTasks([completedBlocker, dependent], { maxSlots: 2 }).map((task) => task.id))
    .toEqual(["2"])
})

test("selectReadyTasks keeps one active task per owner and rejects invalid options", () => {
  const first = buildTask("1", "alpha", "pending")
  const second = buildTask("2", "alpha", "pending")
  const other = buildTask("3", "beta", "pending")

  expect(selectReadyTasks([first, second, other], { maxSlots: 4 }).map((task) => task.id))
    .toEqual(["1", "3"])
  expect(() => selectReadyTasks([first], { maxSlots: -1 })).toThrow(InvalidTaskAdmissionError)
})

test("two concurrent claims with attempt metadata have exactly one winner", async () => {
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(fixture.teamRunId, createTaskInput({ owner: "member-a" }), fixture.config)
    const results = await Promise.allSettled([
      claimTask(
        fixture.teamRunId,
        task.id,
        "member-a",
        fixture.config,
        { metadata: buildTaskClaimMetadata(task, "member-a", "ses_a", NOW) },
      ),
      claimTask(
        fixture.teamRunId,
        task.id,
        "member-b",
        fixture.config,
        { metadata: buildTaskClaimMetadata(task, "member-b", "ses_b", NOW) },
      ),
    ])
    const fulfilled = results.filter((result) => result.status === "fulfilled")
    const rejected = results.filter((result) => result.status === "rejected")

    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    if (rejected[0]?.status === "rejected") {
      expect(rejected[0].reason).toBeInstanceOf(AlreadyClaimedError)
    }
    const claimed = await Promise.resolve(fulfilled[0]?.status === "fulfilled" ? fulfilled[0].value : task)
    expect(readTaskWorkspaceMetadata(claimed.metadata).attempt).toBe(1)
    expect(readTaskWorkspaceMetadata(claimed.metadata).childSessionId).toMatch(/^ses_[ab]$/)
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("only a claimed or running task can be reassigned", async () => {
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(fixture.teamRunId, createTaskInput(), fixture.config)
    await expect(reassignTask(
      fixture.teamRunId,
      task.id,
      { toOwner: "member-b", reason: "not claimed yet" },
      fixture.config,
    )).rejects.toBeInstanceOf(TaskNotReassignableError)

    await claimTask(fixture.teamRunId, task.id, "member-a", fixture.config)
    await updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-a", fixture.config)
    await updateTaskStatus(fixture.teamRunId, task.id, "completed", "member-a", fixture.config)

    await expect(reassignTask(
      fixture.teamRunId,
      task.id,
      { toOwner: "member-b", reason: "too late" },
      fixture.config,
    )).rejects.toBeInstanceOf(TaskNotReassignableError)
  } finally {
    await fixture.cleanup()
  }
}, 30_000)
