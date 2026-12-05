/// <reference types="bun-types" />

import { expect, test } from "bun:test"

import { claimTask } from "./claim"
import { getTask } from "./get"
import { createTask } from "./store"
import { readTaskWorkspaceMetadata } from "./task-metadata"
import { createTaskInput, createTasklistFixture } from "./test-support"
import { CrossOwnerUpdateError, InvalidTaskTransitionError, annotateTask, updateTaskStatus } from "./update"

test("updateTaskStatus supports the one-way claim to complete flow", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(fixture.teamRunId, createTaskInput(), fixture.config)
    await claimTask(fixture.teamRunId, task.id, "member-a", fixture.config)

    // when
    await updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-a", fixture.config)
    const completedTask = await updateTaskStatus(fixture.teamRunId, task.id, "completed", "member-a", fixture.config)
    const loadedTask = await getTask(fixture.teamRunId, task.id, fixture.config)

    // then
    expect(completedTask.status).toBe("completed")
    expect(loadedTask.status).toBe("completed")
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("updateTaskStatus auto-claims when a member starts a pending task directly", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(fixture.teamRunId, createTaskInput(), fixture.config)

    // when
    const inProgressTask = await updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-a", fixture.config)
    const loadedTask = await getTask(fixture.teamRunId, task.id, fixture.config)

    // then
    expect(inProgressTask.status).toBe("in_progress")
    expect(inProgressTask.owner).toBe("member-a")
    expect(typeof inProgressTask.claimedAt).toBe("number")
    expect(loadedTask.status).toBe("in_progress")
    expect(loadedTask.owner).toBe("member-a")
    expect(typeof loadedTask.claimedAt).toBe("number")
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("updateTaskStatus rejects reverse transitions", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(
      fixture.teamRunId,
      createTaskInput({ status: "completed", owner: "member-a", claimedAt: Date.now() }),
      fixture.config,
    )

    // when
    const reversedTransition = updateTaskStatus(fixture.teamRunId, task.id, "claimed", "member-a", fixture.config)

    // then
    await expect(reversedTransition).rejects.toBeInstanceOf(InvalidTaskTransitionError)
    await expect(reversedTransition).rejects.toHaveProperty(
      "message",
      "no reverse transitions from completed to claimed",
    )
  } finally {
    await fixture.cleanup()
  }
})

test("updateTaskStatus rejects non-owner updates except deletion", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(
      fixture.teamRunId,
      createTaskInput({ status: "claimed", owner: "member-a", claimedAt: Date.now() }),
      fixture.config,
    )

    // when
    const crossOwnerUpdate = updateTaskStatus(fixture.teamRunId, task.id, "in_progress", "member-b", fixture.config)

    // then
    await expect(crossOwnerUpdate).rejects.toBeInstanceOf(CrossOwnerUpdateError)

    // when
    const deletedTask = await updateTaskStatus(fixture.teamRunId, task.id, "deleted", "lead-member", fixture.config)

    // then
    expect(deletedTask.status).toBe("deleted")
  } finally {
    await fixture.cleanup()
  }
})

test("#given a claimed task #when annotating supervision metadata #then the lifecycle status is preserved and the patch survives reload", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    const task = await createTask(fixture.teamRunId, createTaskInput(), fixture.config)
    await claimTask(fixture.teamRunId, task.id, "member-a", fixture.config)

    // when
    const annotated = await annotateTask(
      fixture.teamRunId,
      task.id,
      { supervision: { outcome: "failed", reason: "owner_session_lost_retry_exhausted", at: 1 } },
      fixture.config,
    )
    const loadedTask = await getTask(fixture.teamRunId, task.id, fixture.config)

    // then
    expect(annotated.status).toBe("claimed")
    expect(annotated.owner).toBe("member-a")
    expect(loadedTask.metadata?.supervision).toEqual({
      outcome: "failed",
      reason: "owner_session_lost_retry_exhausted",
      at: 1,
    })
    expect(readTaskWorkspaceMetadata(loadedTask.metadata).supervision).toEqual({
      outcome: "failed",
      reason: "owner_session_lost_retry_exhausted",
      at: 1,
    })
  } finally {
    await fixture.cleanup()
  }
}, 30_000)

test("#given traversal task id #when updating a task #then it rejects before writing outside the task directory", async () => {
  // given
  const fixture = await createTasklistFixture()

  try {
    // when
    const updatedTask = updateTaskStatus(fixture.teamRunId, "../escape", "completed", "member-a", fixture.config)

    // then
    await expect(updatedTask).rejects.toThrow("team path escapes base directory")
  } finally {
    await fixture.cleanup()
  }
})
