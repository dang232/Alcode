/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { rm } from "node:fs/promises"

import { transitionRuntimeState } from "../team-state-store/store"
import {
  buildWorkspaceRunAnchor,
  readWorkspaceRunAnchor,
  workspaceRunAnchorPatch,
} from "./anchor"
import { WorkspaceRunAnchorError } from "./errors"
import {
  createTeamModeConfig,
  createTemporaryWorkspaceBaseDir,
  createWorkspaceRun,
} from "./test-support"

describe("metadata.alcode.workspaceRun anchor", () => {
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map(async (directoryPath) => {
      await rm(directoryPath, { recursive: true, force: true })
    }))
  })

  test("#given a team runtime state #when the anchor is built #then it carries only teamRunId, status and updatedAt", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)

    // when
    const anchor = buildWorkspaceRunAnchor(runtimeState, 1_800_000_000_000)

    // then
    expect(anchor).toEqual({
      teamRunId: runtimeState.teamRunId,
      status: "creating",
      updatedAt: 1_800_000_000_000,
    })
    expect(Object.keys(anchor).sort()).toEqual(["status", "teamRunId", "updatedAt"])
  })

  test("#given an anchor written to session metadata #when it is read back #then the pointer round-trips and follows runtime status", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const activeState = await transitionRuntimeState(
      runtimeState.teamRunId,
      (current) => ({ ...current, status: "active" }),
      config,
    )
    const metadata = {
      alcode: {
        goal: { id: "goal_1", status: "active" },
        workspaceRun: buildWorkspaceRunAnchor(activeState, 1_800_000_000_001),
      },
    }

    // when
    const anchor = readWorkspaceRunAnchor(metadata)

    // then
    expect(anchor).toEqual({
      teamRunId: activeState.teamRunId,
      status: "active",
      updatedAt: 1_800_000_000_001,
    })
    expect(readWorkspaceRunAnchor({ alcode: { goal: { id: "goal_1" } } })).toBeNull()
    expect(readWorkspaceRunAnchor({})).toBeNull()
  })

  test("#given a malformed anchor #when it is read #then it fails visibly instead of being ignored", async () => {
    // given
    const metadata = {
      alcode: {
        workspaceRun: { teamRunId: "not-a-uuid", status: "active" },
      },
    }

    // when
    const readResult = () => readWorkspaceRunAnchor(metadata)

    // then
    expect(readResult).toThrow(WorkspaceRunAnchorError)
  })

  test("#given an anchor patch #when it is applied or cleared #then the patch shape is the only session-metadata mutation", async () => {
    // given
    const baseDir = await createTemporaryWorkspaceBaseDir()
    temporaryDirectories.push(baseDir)
    const config = createTeamModeConfig(baseDir)
    const runtimeState = await createWorkspaceRun(config)
    const anchor = buildWorkspaceRunAnchor(runtimeState, 1_800_000_000_000)

    // when
    const setPatch = workspaceRunAnchorPatch(anchor)
    const clearPatch = workspaceRunAnchorPatch(null)

    // then
    expect(setPatch).toEqual({ alcode: { workspaceRun: anchor } })
    expect(clearPatch).toEqual({ alcode: { workspaceRun: null } })
    expect(Object.keys(setPatch.alcode.workspaceRun ?? {}).sort()).toEqual(["status", "teamRunId", "updatedAt"])
  })
})
