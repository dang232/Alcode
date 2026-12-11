/// <reference types="bun-types" />

import { expect, test } from "bun:test"

import { TaskSchema } from "../types"
import type { Task } from "../types"
import { projectTaskCapState, selectReadyTasks } from "./admission"

const NOW = 1_800_000_000_000

function buildTask(
  id: string,
  owner: string,
  status: Task["status"],
  blockedBy: string[] = [],
): Task {
  const task = {
    version: 1,
    id,
    subject: `subject-${id}`,
    description: `description-${id}`,
    status,
    owner,
    blocks: [],
    blockedBy,
    metadata: { taskKey: `key-${id}` },
    createdAt: NOW,
    updatedAt: NOW,
  }
  if (status === "claimed" || status === "in_progress") task.claimedAt = NOW
  return TaskSchema.parse(task)
}

test("cap projection reports running, queued, blocked and completed from the task files", () => {
  const running = buildTask("1", "alpha", "in_progress")
  const queued = buildTask("2", "beta", "pending")
  const blocked = buildTask("3", "gamma", "pending", ["1"])
  const completed = buildTask("4", "delta", "completed")

  const projection = projectTaskCapState([running, queued, blocked, completed], { maxSlots: 2 })

  expect(projection.cap).toBe(2)
  expect(projection.availableSlots).toBe(1)
  expect(projection.capReached).toBe(false)
  expect(projection.running.map((entry) => entry.taskKey)).toEqual(["key-1"])
  expect(projection.queued.map((entry) => entry.taskKey)).toEqual(["key-2"])
  expect(projection.blocked.map((entry) => entry.taskKey)).toEqual(["key-3"])
  expect(projection.completed.map((entry) => entry.taskKey)).toEqual(["key-4"])
})

test("a full cap leaves the ready frontier queued instead of failing it", () => {
  const running = [
    buildTask("1", "alpha", "claimed"),
    buildTask("2", "beta", "claimed"),
  ]
  const waiting = [
    buildTask("3", "gamma", "pending"),
    buildTask("4", "delta", "pending"),
  ]
  const tasks = [...running, ...waiting]

  const selected = selectReadyTasks(tasks, { maxSlots: 2 })
  const projection = projectTaskCapState(tasks, { maxSlots: 2 })

  expect(selected).toEqual([])
  expect(projection.running.map((entry) => entry.taskId)).toEqual(["1", "2"])
  expect(projection.queued.map((entry) => entry.taskId)).toEqual(["3", "4"])
  expect(projection.availableSlots).toBe(0)
  expect(projection.capReached).toBe(true)
})

test("two independent tasks stay in flight within the cap and a third waits", () => {
  const tasks = [
    buildTask("1", "alpha", "claimed"),
    buildTask("2", "beta", "in_progress"),
    buildTask("3", "gamma", "pending"),
  ]

  const projection = projectTaskCapState(tasks, { maxSlots: 2 })

  expect(projection.running.map((entry) => entry.taskId)).toEqual(["1", "2"])
  expect(projection.queued.map((entry) => entry.taskId)).toEqual(["3"])
  expect(projection.running.length).toBeLessThanOrEqual(projection.cap)
})

test("cap 1 selects one ready task and releases the next only after completion", () => {
  const first = buildTask("1", "alpha", "pending")
  const second = buildTask("2", "beta", "pending")

  expect(selectReadyTasks([first, second], { maxSlots: 1 }).map((task) => task.id)).toEqual(["1"])

  const completedFirst = buildTask("1", "alpha", "completed")
  expect(selectReadyTasks([completedFirst, second], { maxSlots: 1 }).map((task) => task.id)).toEqual(["2"])
})

test("a burst never selects more than the cap", () => {
  const tasks = Array.from({ length: 6 }, (_, index) => (
    buildTask(String(index + 1), `owner-${index + 1}`, "pending")
  ))

  const selected = selectReadyTasks(tasks, { maxSlots: 3 })

  expect(selected).toHaveLength(3)
  expect(projectTaskCapState(tasks, { maxSlots: 3 }).queued).toHaveLength(6)
})
