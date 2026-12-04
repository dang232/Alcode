/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"

import { getWorkspaceBaselinePath, getWorkspaceIntegrationCandidatePath } from "../team-registry/paths"
import {
  WorkspaceRecordConflictError,
  WorkspaceRecordError,
} from "./errors"
import {
  loadWorkspaceRecord,
  workspaceContentHash,
  writeWorkspaceRecord,
} from "./records"
import {
  createTeamModeConfig,
  createTemporaryWorkspaceBaseDir,
  createWorkspaceRun,
} from "./test-support"

describe("immutable workspace records", () => {
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(async (directoryPath) => {
      await rm(directoryPath, { recursive: true, force: true })
    }))
  })

  test("#given agent, baseline and integration records #when a fresh reader loads them #then ids and content round-trip", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const agentRecord = await writeWorkspaceRecord(runtimeState.teamRunId, "agent_snapshot", {
      id: "agent-snapshot-1",
      content: { agentName: "coder", instructions: "Implement the task" },
    }, config)
    const baselineRecord = await writeWorkspaceRecord(runtimeState.teamRunId, "baseline", {
      id: "baseline-1",
      content: { mode: "snapshot-current-work", baseCommit: "abc123" },
    }, config)
    const integrationRecord = await writeWorkspaceRecord(runtimeState.teamRunId, "integration_candidate", {
      id: "candidate-1",
      content: { branch: "workspace/integration", order: ["worker-a"] },
    }, config)

    // when
    const freshConfig = createTeamModeConfig(baseDir)
    const loadedAgent = await loadWorkspaceRecord(runtimeState.teamRunId, "agent_snapshot", "agent-snapshot-1", freshConfig)
    const loadedBaseline = await loadWorkspaceRecord(runtimeState.teamRunId, "baseline", "baseline-1", freshConfig)
    const loadedIntegration = await loadWorkspaceRecord(runtimeState.teamRunId, "integration_candidate", "candidate-1", freshConfig)

    // then
    expect(loadedAgent).toEqual(agentRecord)
    expect(loadedBaseline).toEqual(baselineRecord)
    expect(loadedIntegration).toEqual(integrationRecord)
    expect(loadedAgent.content).toEqual({ agentName: "coder", instructions: "Implement the task" })
    expect(loadedBaseline.content).toEqual({ mode: "snapshot-current-work", baseCommit: "abc123" })
    expect(loadedIntegration.content).toEqual({ branch: "workspace/integration", order: ["worker-a"] })
  })

  test("#given the same record id and content #when it is written twice #then the existing record is reused", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const firstRecord = await writeWorkspaceRecord(runtimeState.teamRunId, "baseline", {
      id: "baseline-1",
      content: { mode: "clean-repository-baseline", baseCommit: "def456" },
      createdAt: 1_800_000_000_000,
    }, config)

    // when
    const secondRecord = await writeWorkspaceRecord(runtimeState.teamRunId, "baseline", {
      id: "baseline-1",
      content: { mode: "clean-repository-baseline", baseCommit: "def456" },
      createdAt: 1_900_000_000_000,
    }, config)

    // then
    expect(secondRecord).toEqual(firstRecord)
    expect(secondRecord.createdAt).toBe(1_800_000_000_000)
  })

  test("#given an existing record id #when different content is written under it #then the write is a conflict", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const originalRecord = await writeWorkspaceRecord(runtimeState.teamRunId, "baseline", {
      id: "baseline-1",
      content: { mode: "snapshot-current-work" },
    }, config)

    // when
    const conflictingWrite = writeWorkspaceRecord(runtimeState.teamRunId, "baseline", {
      id: "baseline-1",
      content: { mode: "clean-repository-baseline" },
    }, config)

    // then
    await expect(conflictingWrite).rejects.toBeInstanceOf(WorkspaceRecordConflictError)
    expect(await loadWorkspaceRecord(runtimeState.teamRunId, "baseline", "baseline-1", config)).toEqual(originalRecord)
  })

  test("#given equal content with different key order #when the id is omitted #then both writes reuse the content-addressed id", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)

    // when
    const firstRecord = await writeWorkspaceRecord(runtimeState.teamRunId, "agent_snapshot", {
      content: { agentName: "researcher", model: { providerID: "alcore", modelID: "research-1" } },
    }, config)
    const secondRecord = await writeWorkspaceRecord(runtimeState.teamRunId, "agent_snapshot", {
      content: { model: { modelID: "research-1", providerID: "alcore" }, agentName: "researcher" },
    }, config)

    // then
    expect(secondRecord.id).toBe(firstRecord.id)
    expect(secondRecord.contentHash).toBe(firstRecord.contentHash)
    expect(secondRecord.id).toBe(workspaceContentHash({
      agentName: "researcher",
      model: { providerID: "alcore", modelID: "research-1" },
    }))
  })

  test("#given corrupt record JSON #when it is loaded #then the read fails instead of returning empty content", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    await writeWorkspaceRecord(runtimeState.teamRunId, "baseline", {
      id: "baseline-1",
      content: { mode: "snapshot-current-work" },
    }, config)
    await writeFile(getWorkspaceBaselinePath(baseDir, runtimeState.teamRunId, "baseline-1"), "{not-json")

    // when
    const corruptRead = loadWorkspaceRecord(runtimeState.teamRunId, "baseline", "baseline-1", config)

    // then
    await expect(corruptRead).rejects.toBeInstanceOf(WorkspaceRecordError)
    await expect(corruptRead).rejects.toMatchObject({ code: "invalid_workspace_record" })
  })

  test("#given a record with a broken content hash #when it is loaded #then the read fails visibly", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    await writeWorkspaceRecord(runtimeState.teamRunId, "integration_candidate", {
      id: "candidate-1",
      content: { branch: "workspace/integration" },
    }, config)
    await writeFile(getWorkspaceIntegrationCandidatePath(baseDir, runtimeState.teamRunId, "candidate-1"), JSON.stringify({
      version: 1,
      kind: "integration_candidate",
      id: "candidate-1",
      teamRunId: runtimeState.teamRunId,
      createdAt: Date.now(),
      contentHash: "0".repeat(64),
      content: { branch: "workspace/integration" },
    }))

    // when
    const mismatchedRead = loadWorkspaceRecord(runtimeState.teamRunId, "integration_candidate", "candidate-1", config)

    // then
    await expect(mismatchedRead).rejects.toMatchObject({ code: "invalid_workspace_record" })
  })

  test("#given a traversal-shaped record id #when it is written or read #then it is rejected before touching the filesystem", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)

    // when
    const writeResult = () => writeWorkspaceRecord(runtimeState.teamRunId, "baseline", {
      id: "../escape",
      content: { mode: "snapshot-current-work" },
    }, config)
    const readResult = () => loadWorkspaceRecord(runtimeState.teamRunId, "baseline", "a/b", config)

    // then
    await expect(writeResult()).rejects.toMatchObject({ code: "invalid_workspace_record_id" })
    await expect(readResult()).rejects.toMatchObject({ code: "invalid_workspace_record_id" })
  })
})
