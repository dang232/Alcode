import { describe, expect, test } from "bun:test"

import type { SyncEvent } from "@/lib/opencode/events"
import { applyDirectoryEvent } from "./event-reducer"
import { INITIAL_STATE, type State } from "./types"

const RUN = "7a3d3f2e-1b4c-4d5e-8f90-1234567890ab"

const state = (): State => structuredClone(INITIAL_STATE)

const runEvent = (status: "planning" | "running", updatedAt: number): SyncEvent => ({
  type: "workspace.run.updated",
  properties: { teamRunId: RUN, status, runtimeStatus: "active", updatedAt },
})

const actorEvent = (status: "waiting" | "running", updatedAt: number): SyncEvent => ({
  type: "workspace.actor.updated",
  properties: {
    teamRunId: RUN,
    actor: {
      version: 1,
      actorId: `specialist-${RUN}-coder`,
      teamRunId: RUN,
      kind: "specialist",
      name: "coder",
      status,
      updatedAt,
    },
  },
})

describe("workspace events in the directory store", () => {
  test("a run transition lands without a poll and a replay is a no-op", () => {
    const draft = state()
    const event = runEvent("running", 20)

    expect(applyDirectoryEvent(draft, event)).toBe(true)
    expect(draft.workspace.runs[RUN]).toMatchObject({ status: "running", runtimeStatus: "active", updatedAt: 20 })

    expect(applyDirectoryEvent(draft, event)).toBe(false)
    expect(Object.keys(draft.workspace.runs)).toEqual([RUN])
  })

  test("an older run event cannot roll the row back", () => {
    const draft = state()
    applyDirectoryEvent(draft, runEvent("running", 20))
    applyDirectoryEvent(draft, runEvent("planning", 10))
    expect(draft.workspace.runs[RUN]?.status).toBe("running")
  })

  test("an actor row is replaced by id, never duplicated", () => {
    const draft = state()
    expect(applyDirectoryEvent(draft, actorEvent("waiting", 20))).toBe(true)
    expect(applyDirectoryEvent(draft, actorEvent("running", 30))).toBe(true)
    expect(Object.values(draft.workspace.actors)).toHaveLength(1)
    expect(Object.values(draft.workspace.actors)[0]?.status).toBe("running")
  })

  test("the task-state projection replaces the run snapshot instead of appending", () => {
    const draft = state()
    const snapshot = (updatedAt: number, running: string[]): SyncEvent => ({
      type: "workspace.task.updated",
      properties: {
        teamRunId: RUN,
        updatedAt,
        cap: { maxParallelMembers: 2, active: running.length, availableSlots: 2 - running.length, capReached: false },
        taskStates: { running, queued: [], blocked: [], completed: [], deleted: [] },
      },
    })

    applyDirectoryEvent(draft, snapshot(10, ["1"]))
    applyDirectoryEvent(draft, snapshot(20, ["1", "2"]))
    expect(draft.workspace.taskStates[RUN]?.taskStates.running).toEqual(["1", "2"])
    expect(draft.workspace.taskStates[RUN]?.taskStates.completed).toEqual([])
  })

  test("every workspace kind is accepted by the same store", () => {
    const draft = state()
    const events: SyncEvent[] = [
      runEvent("planning", 1),
      actorEvent("waiting", 1),
      { type: "workspace.agent.updated", properties: { teamRunId: RUN, agent: {
        instanceKey: "coder", name: "coder", kind: "specialist", status: "waiting",
        model: { providerID: "test", modelID: "m" }, updatedAt: 1,
      } } },
      { type: "workspace.watcher.updated", properties: {
        teamRunId: RUN, paused: false, runtimeStatus: "active", cancel: null,
        stuckTaskIds: [], failedTaskIds: [], retriedTaskIds: [], at: 1,
      } },
      { type: "workspace.baseline.updated", properties: {
        teamRunId: RUN, baselineId: "baseline-1", mode: "snapshot-current-work",
        status: "ready", workerCount: 2, updatedAt: 1,
      } },
      { type: "workspace.integration.updated", properties: {
        teamRunId: RUN, candidateId: "candidate-1", contentHash: "hash", status: "pending",
        revision: "rev", baselineId: "baseline-1", patches: [], conflicts: [], followUpTaskIds: [], updatedAt: 1,
      } },
      { type: "workspace.artifact.updated", properties: { teamRunId: RUN, artifact: {
        artifactId: "artifact-1", teamRunId: RUN, taskId: "1", versionNumber: 1,
        contentHash: "hash", mediaType: "text/markdown", byteSize: 10, filename: "report.md", createdAt: 1,
      } } },
      { type: "workspace.check.updated", properties: { teamRunId: RUN, check: {
        evidenceId: "check-1", teamRunId: RUN, kind: "test", status: "pass", summary: "ok", createdAt: 1,
      } } },
      { type: "workspace.approval.updated", properties: { teamRunId: RUN, approval: {
        id: "approval-1", teamRunId: RUN, action: "push", status: "pending", requestedAt: 1,
        target: "origin/main", candidateId: "candidate-1", revision: "rev-1", fingerprint: "f".repeat(64),
        requestedBy: "agent instance coder", expiresAt: 10,
      } } },
    ]

    for (const event of events) expect(applyDirectoryEvent(draft, event)).toBe(true)

    expect(draft.workspace.runs[RUN]).toBeDefined()
    expect(Object.keys(draft.workspace.actors)).toHaveLength(1)
    expect(Object.keys(draft.workspace.agents)).toHaveLength(1)
    expect(draft.workspace.watchers[RUN]).toBeDefined()
    expect(draft.workspace.baselines[RUN]).toBeDefined()
    expect(draft.workspace.integrations["candidate-1"]).toBeDefined()
    expect(draft.workspace.artifacts["artifact-1"]).toBeDefined()
    expect(draft.workspace.checks["check-1"]).toBeDefined()
    expect(draft.workspace.approvals["approval-1"]).toBeDefined()
    expect(draft.workspace.approvals["approval-1"]).toMatchObject({
      target: "origin/main",
      candidateId: "candidate-1",
      revision: "rev-1",
      requestedBy: "agent instance coder",
      expiresAt: 10,
    })
  })
})
