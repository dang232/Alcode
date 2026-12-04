/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFile, rm, writeFile } from "node:fs/promises"

import { getWorkspaceMetadataPath } from "../team-registry/paths"
import { TeamPathTraversalError } from "../team-registry/paths"
import { InvalidTransitionError, loadRuntimeState, transitionRuntimeState } from "../team-state-store/store"
import {
  InvalidWorkspaceMetadataTransitionError,
  WorkspaceMetadataError,
} from "./errors"
import type { WorkspaceMetadataInput } from "./schemas"
import {
  createWorkspaceMetadata,
  loadWorkspaceMetadata,
  updateWorkspaceMetadata,
} from "./store"
import {
  createTeamModeConfig,
  createTemporaryWorkspaceBaseDir,
  createWorkspaceRun,
} from "./test-support"

function validWorkspaceInput(): WorkspaceMetadataInput {
  return {
    goal: { objective: "Ship the Agent Workspace", strategy: "workspace" },
    definitions: {
      teamId: "software",
      teamSnapshotId: "team-snapshot-1",
      workflowId: "software-delivery",
      workflowVersion: 1,
      workflowSnapshotId: "workflow-snapshot-1",
      workflowSnapshotHash: "b".repeat(64),
      agentSnapshotIds: ["agent-snapshot-1"],
    },
    artifacts: [{ id: "artifact-1", kind: "report", contentHash: "a".repeat(64) }],
    evidence: [{ id: "evidence-1", kind: "test" }],
    baselineId: "baseline-1",
    integrationCandidateId: "candidate-1",
    caps: { maxTokens: 10_000, maxCostUsd: 2.5, maxTasks: 12 },
    approvals: [{ id: "approval-1", action: "push", status: "pending", requestedAt: Date.now() }],
  }
}

describe("workspace metadata sidecar", () => {
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(async (directoryPath) => {
      await rm(directoryPath, { recursive: true, force: true })
    }))
  })

  test("#given a created team run and sidecar #when a fresh reader loads both #then state and workspace metadata are visible", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const metadata = await createWorkspaceMetadata(runtimeState.teamRunId, validWorkspaceInput(), config)

    // when
    const freshConfig = createTeamModeConfig(baseDir)
    const loadedState = await loadRuntimeState(runtimeState.teamRunId, freshConfig)
    const loadedMetadata = await loadWorkspaceMetadata(runtimeState.teamRunId, freshConfig)
    const activeState = await transitionRuntimeState(
      runtimeState.teamRunId,
      (current) => ({ ...current, status: "active" }),
      freshConfig,
    )
    const metadataAfterTransition = await loadWorkspaceMetadata(runtimeState.teamRunId, freshConfig)

    // then
    expect(loadedState.teamRunId).toBe(runtimeState.teamRunId)
    expect(loadedState.status).toBe("creating")
    expect(loadedMetadata).toEqual(metadata)
    expect(loadedMetadata.goal.objective).toBe("Ship the Agent Workspace")
    expect(loadedMetadata.baselineId).toBe("baseline-1")
    expect(loadedMetadata.integrationCandidateId).toBe("candidate-1")
    expect(loadedMetadata.definitions).toMatchObject({
      workflowVersion: 1,
      workflowSnapshotId: "workflow-snapshot-1",
      workflowSnapshotHash: "b".repeat(64),
    })
    expect(activeState.status).toBe("active")
    expect(metadataAfterTransition.revision).toBe(1)
  })

  test("#given a sidecar with an auto selection #when it round-trips #then the reason and chosen members stay visible", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const input = {
      ...validWorkspaceInput(),
      selection: {
        version: 1 as const,
        mode: "auto" as const,
        source: "packs" as const,
        reason: "Goal matches software and marketing signals.",
        teamId: "auto-software-marketing",
        packs: ["software", "marketing"],
        matchedSignals: ["api", "campaign"],
        leader: {
          key: "team-lead",
          agentName: "atlas",
          snapshotId: "snap-lead",
          contentHash: "c".repeat(64),
        },
        members: [{
          key: "software-implementer-api",
          agentName: "sisyphus",
          role: "implementer-api",
          definitionId: "def_sisyphus",
          snapshotId: "snap-coder",
          contentHash: "d".repeat(64),
        }],
        selectedAt: Date.now(),
      },
    }

    // when
    const created = await createWorkspaceMetadata(runtimeState.teamRunId, input, config)
    const loaded = await loadWorkspaceMetadata(runtimeState.teamRunId, config)

    // then
    expect(loaded.selection).toEqual(created.selection)
    expect(loaded.selection?.reason).toBe("Goal matches software and marketing signals.")
    expect(loaded.selection?.members.map((member) => member.key)).toEqual(["software-implementer-api"])
  })

  test("#given a selection without a reason #when the sidecar is created #then it is rejected", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const input = {
      ...validWorkspaceInput(),
      selection: {
        version: 1,
        mode: "auto",
        reason: "   ",
        teamId: "software",
        leader: {
          key: "team-lead",
          agentName: "atlas",
          snapshotId: "snap-lead",
          contentHash: "c".repeat(64),
        },
        selectedAt: Date.now(),
      },
    }

    // when
    const create = () => createWorkspaceMetadata(runtimeState.teamRunId, input, config)

    // then
    await expect(create()).rejects.toMatchObject({ code: "invalid_workspace_metadata" })
  })

  test("#given an active run #when an allowed and a reverse state transition are attempted #then only the allowed one succeeds", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    await transitionRuntimeState(
      runtimeState.teamRunId,
      (current) => ({ ...current, status: "active" }),
      config,
    )

    // when
    const reverseTransition = transitionRuntimeState(
      runtimeState.teamRunId,
      (current) => ({ ...current, status: "creating" }),
      config,
    )

    // then
    await expect(reverseTransition).rejects.toBeInstanceOf(InvalidTransitionError)
    expect((await loadRuntimeState(runtimeState.teamRunId, config)).status).toBe("active")
  })

  test("#given corrupt sidecar content #when it is read #then the read fails instead of returning empty metadata", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const metadataPath = getWorkspaceMetadataPath(baseDir, runtimeState.teamRunId)
    await writeFile(metadataPath, "{not-json")

    // when
    const malformedRead = loadWorkspaceMetadata(runtimeState.teamRunId, config)

    // then
    await expect(malformedRead).rejects.toBeInstanceOf(WorkspaceMetadataError)
    await expect(malformedRead).rejects.toMatchObject({ code: "invalid_workspace_metadata" })
  })

  test("#given a sidecar carrying members #when it is read or written #then the duplicate member data is rejected", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const metadata = await createWorkspaceMetadata(runtimeState.teamRunId, validWorkspaceInput(), config)
    const metadataPath = getWorkspaceMetadataPath(baseDir, runtimeState.teamRunId)
    const persistedMetadata = JSON.parse(await readFile(metadataPath, "utf8"))
    await writeFile(metadataPath, JSON.stringify({ ...persistedMetadata, members: metadata.goal }))

    // when
    const readSidecarWithMembers = () => loadWorkspaceMetadata(runtimeState.teamRunId, config)
    const inputWithMembers = { ...validWorkspaceInput(), members: [] }
    const secondRuntime = await createWorkspaceRun(config)
    const createWithMembers = () => createWorkspaceMetadata(secondRuntime.teamRunId, inputWithMembers, config)

    // then
    await expect(readSidecarWithMembers()).rejects.toMatchObject({ code: "invalid_workspace_metadata" })
    await expect(createWithMembers()).rejects.toMatchObject({ code: "invalid_workspace_metadata" })
  })

  test("#given a written sidecar #when its raw JSON is inspected #then it contains no members or messages", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)

    // when
    await createWorkspaceMetadata(runtimeState.teamRunId, validWorkspaceInput(), config)
    const persistedMetadata = JSON.parse(await readFile(getWorkspaceMetadataPath(baseDir, runtimeState.teamRunId), "utf8"))

    // then
    expect(Object.keys(persistedMetadata)).not.toContain("members")
    expect(Object.keys(persistedMetadata)).not.toContain("messages")
  })

  test("#given an existing sidecar #when it is created again #then the existing metadata is preserved", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const metadata = await createWorkspaceMetadata(runtimeState.teamRunId, validWorkspaceInput(), config)

    // when
    const duplicateCreate = createWorkspaceMetadata(runtimeState.teamRunId, validWorkspaceInput(), config)

    // then
    await expect(duplicateCreate).rejects.toBeInstanceOf(WorkspaceMetadataError)
    await expect(duplicateCreate).rejects.toMatchObject({ code: "workspace_metadata_exists" })
    expect(await loadWorkspaceMetadata(runtimeState.teamRunId, config)).toEqual(metadata)
  })

  test("#given two concurrent sidecar updates #when both run #then the lock serializes them and both revisions land", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    await createWorkspaceMetadata(runtimeState.teamRunId, validWorkspaceInput(), config)

    const appendArtifact = (artifactId: string) => (current: Awaited<ReturnType<typeof loadWorkspaceMetadata>>) => ({
      ...current,
      revision: current.revision + 1,
      updatedAt: current.updatedAt + 1,
      artifacts: [...current.artifacts, { id: artifactId }],
    })

    // when
    await Promise.all([
      updateWorkspaceMetadata(runtimeState.teamRunId, appendArtifact("artifact-2"), config),
      updateWorkspaceMetadata(runtimeState.teamRunId, appendArtifact("artifact-3"), config),
    ])
    const updatedMetadata = await loadWorkspaceMetadata(runtimeState.teamRunId, config)

    // then
    expect(updatedMetadata.revision).toBe(3)
    expect(updatedMetadata.artifacts.map((artifact) => artifact.id).sort()).toEqual([
      "artifact-1",
      "artifact-2",
      "artifact-3",
    ])
  })

  test("#given a sidecar update #when identity changes or the revision does not advance #then the transition is rejected", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    await createWorkspaceMetadata(runtimeState.teamRunId, validWorkspaceInput(), config)

    // when
    const sameRevision = () => updateWorkspaceMetadata(
      runtimeState.teamRunId,
      (current) => ({ ...current, updatedAt: current.updatedAt + 1 }),
      config,
    )
    const changedIdentity = () => updateWorkspaceMetadata(
      runtimeState.teamRunId,
      (current) => ({
        ...current,
        teamRunId: randomUUID(),
        revision: current.revision + 1,
        updatedAt: current.updatedAt + 1,
      }),
      config,
    )
    const backwardsTime = () => updateWorkspaceMetadata(
      runtimeState.teamRunId,
      (current) => ({ ...current, revision: current.revision + 1, updatedAt: current.updatedAt - 1 }),
      config,
    )

    // then
    await expect(sameRevision()).rejects.toBeInstanceOf(InvalidWorkspaceMetadataTransitionError)
    await expect(changedIdentity()).rejects.toBeInstanceOf(InvalidWorkspaceMetadataTransitionError)
    await expect(backwardsTime()).rejects.toBeInstanceOf(InvalidWorkspaceMetadataTransitionError)
  })

  test("#given a traversal-shaped run id #when metadata is created or read #then the path is rejected", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)

    // when
    const createResult = () => createWorkspaceMetadata("../../escape", validWorkspaceInput(), config)
    const readResult = () => loadWorkspaceMetadata("..\\escape", config)

    // then
    await expect(createResult()).rejects.toBeInstanceOf(TeamPathTraversalError)
    await expect(readResult()).rejects.toBeInstanceOf(TeamPathTraversalError)
  })
})
