import { readFile } from "node:fs/promises"
import path from "node:path"

import type { TeamModeConfig } from "../config"
import { getRuntimeStateDir, getWorkspaceMetadataPath, resolveBaseDir } from "../team-registry/paths"
import { atomicWrite, withLock } from "../team-state-store/locks"
import { loadRuntimeState } from "../team-state-store/store"
import { InvalidWorkspaceMetadataTransitionError, WorkspaceMetadataError } from "./errors"
import {
  WORKSPACE_METADATA_VERSION,
  WorkspaceMetadataInputSchema,
  WorkspaceMetadataSchema,
  type WorkspaceMetadata,
  type WorkspaceMetadataInput,
} from "./schemas"

const WORKSPACE_LOCK_FILE = "workspace.lock"

function isEnoentError(error: Error): boolean {
  return "code" in error && error.code === "ENOENT"
}

function workspaceLockPath(baseDir: string, teamRunId: string): string {
  return path.join(getRuntimeStateDir(baseDir, teamRunId), WORKSPACE_LOCK_FILE)
}

function serializeWorkspaceMetadata(metadata: WorkspaceMetadata): string {
  return `${JSON.stringify(WorkspaceMetadataSchema.parse(metadata), null, 2)}\n`
}

function parseWorkspaceMetadata(content: string, teamRunId: string): WorkspaceMetadata {
  let parsedMetadata: ReturnType<typeof WorkspaceMetadataSchema.safeParse>
  try {
    parsedMetadata = WorkspaceMetadataSchema.safeParse(JSON.parse(content))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new WorkspaceMetadataError(
      `workspace metadata invalid for ${teamRunId}: ${message}`,
      "invalid_workspace_metadata",
    )
  }

  if (!parsedMetadata.success) {
    throw new WorkspaceMetadataError(
      `workspace metadata invalid for ${teamRunId}: ${parsedMetadata.error.message}`,
      "invalid_workspace_metadata",
    )
  }
  if (parsedMetadata.data.teamRunId !== teamRunId) {
    throw new WorkspaceMetadataError(
      `workspace metadata teamRunId mismatch: expected ${teamRunId}, found ${parsedMetadata.data.teamRunId}`,
      "invalid_workspace_metadata",
    )
  }

  return parsedMetadata.data
}

/** Create the sidecar once. An existing sidecar is never overwritten silently. */
export async function createWorkspaceMetadata(
  teamRunId: string,
  input: WorkspaceMetadataInput,
  config: TeamModeConfig,
): Promise<WorkspaceMetadata> {
  const baseDir = resolveBaseDir(config)
  const metadataPath = getWorkspaceMetadataPath(baseDir, teamRunId)

  return withLock(workspaceLockPath(baseDir, teamRunId), async () => {
    await loadRuntimeState(teamRunId, config)

    let metadataExists = false
    try {
      await readFile(metadataPath, "utf8")
      metadataExists = true
    } catch (error) {
      if (!isEnoentError(error instanceof Error ? error : new Error(String(error)))) throw error
    }
    if (metadataExists) {
      throw new WorkspaceMetadataError(
        `workspace metadata already exists for ${teamRunId}`,
        "workspace_metadata_exists",
      )
    }

    const parsedInput = WorkspaceMetadataInputSchema.safeParse(input)
    if (!parsedInput.success) {
      throw new WorkspaceMetadataError(
        `workspace metadata invalid for ${teamRunId}: ${parsedInput.error.message}`,
        "invalid_workspace_metadata",
      )
    }

    const now = Date.now()
    const metadata = WorkspaceMetadataSchema.parse({
      ...parsedInput.data,
      version: WORKSPACE_METADATA_VERSION,
      teamRunId,
      createdAt: now,
      updatedAt: now,
      revision: 1,
    })

    await atomicWrite(metadataPath, serializeWorkspaceMetadata(metadata))
    return metadata
  }, { ownerTag: `workspace-metadata:create:${teamRunId}` })
}

/** Read the sidecar. Missing is not empty: both missing and corrupt files throw. */
export async function loadWorkspaceMetadata(
  teamRunId: string,
  config: TeamModeConfig,
): Promise<WorkspaceMetadata> {
  const baseDir = resolveBaseDir(config)
  const metadataPath = getWorkspaceMetadataPath(baseDir, teamRunId)

  let content: string
  try {
    content = await readFile(metadataPath, "utf8")
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error))
    if (isEnoentError(cause)) {
      throw new WorkspaceMetadataError(
        `workspace metadata not found for ${teamRunId}`,
        "workspace_metadata_not_found",
      )
    }
    throw error
  }

  return parseWorkspaceMetadata(content, teamRunId)
}

/**
 * Apply one sidecar revision under the workspace lock. Identity fields never
 * change, and the revision must advance by exactly one so concurrent updates
 * cannot silently overwrite each other.
 */
export async function updateWorkspaceMetadata(
  teamRunId: string,
  update: (current: WorkspaceMetadata) => WorkspaceMetadata,
  config: TeamModeConfig,
): Promise<WorkspaceMetadata> {
  const baseDir = resolveBaseDir(config)
  const metadataPath = getWorkspaceMetadataPath(baseDir, teamRunId)

  return withLock(workspaceLockPath(baseDir, teamRunId), async () => {
    await loadRuntimeState(teamRunId, config)
    const current = await loadWorkspaceMetadata(teamRunId, config)
    const parsedNext = WorkspaceMetadataSchema.safeParse(update(current))

    if (!parsedNext.success) {
      throw new WorkspaceMetadataError(
        `workspace metadata invalid for ${teamRunId}: ${parsedNext.error.message}`,
        "invalid_workspace_metadata",
      )
    }

    const next = parsedNext.data
    if (
      next.version !== current.version
      || next.teamRunId !== current.teamRunId
      || next.createdAt !== current.createdAt
    ) {
      throw new InvalidWorkspaceMetadataTransitionError(
        `workspace metadata identity cannot change for ${teamRunId}`,
      )
    }
    if (next.revision !== current.revision + 1) {
      throw new InvalidWorkspaceMetadataTransitionError(
        `workspace metadata revision must advance from ${current.revision} to ${current.revision + 1}, got ${next.revision}`,
      )
    }
    if (next.updatedAt < current.updatedAt) {
      throw new InvalidWorkspaceMetadataTransitionError(
        `workspace metadata updatedAt cannot move backwards for ${teamRunId}`,
      )
    }

    await atomicWrite(metadataPath, serializeWorkspaceMetadata(next))
    return next
  }, { ownerTag: `workspace-metadata:update:${teamRunId}` })
}
