import { createHash } from "node:crypto"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"

import type { TeamModeConfig } from "../config"
import {
  getRuntimeStateDir,
  getWorkspaceAgentSnapshotPath,
  getWorkspaceAgentSnapshotsDir,
  getWorkspaceBaselinePath,
  getWorkspaceBaselinesDir,
  getWorkspaceIntegrationCandidatePath,
  getWorkspaceIntegrationDir,
  resolveBaseDir,
} from "../team-registry/paths"
import { atomicWrite, withLock } from "../team-state-store/locks"
import { WorkspaceRecordConflictError, WorkspaceRecordError } from "./errors"
import {
  WORKSPACE_RECORD_VERSION,
  WorkspaceRecordContentSchema,
  WorkspaceRecordIdSchema,
  WorkspaceRecordSchema,
  type WorkspaceJson,
  type WorkspaceRecord,
  type WorkspaceRecordContent,
  type WorkspaceRecordKind,
} from "./schemas"

export type WorkspaceRecordWriteInput = {
  readonly content: WorkspaceRecordContent
  readonly id?: string
  readonly createdAt?: number
}

function isEnoentError(error: Error): boolean {
  return "code" in error && error.code === "ENOENT"
}

function canonicalize(value: WorkspaceJson): WorkspaceJson {
  if (Array.isArray(value)) {
    return value.map(canonicalize)
  }

  const parsedObject = WorkspaceRecordContentSchema.safeParse(value)
  if (!parsedObject.success) {
    return value
  }

  const sortedObject: WorkspaceRecordContent = {}
  for (const key of Object.keys(parsedObject.data).sort()) {
    const childValue = parsedObject.data[key]
    if (childValue !== undefined) sortedObject[key] = canonicalize(childValue)
  }
  return sortedObject
}

function canonicalJson(value: WorkspaceRecordContent): string {
  return JSON.stringify(canonicalize(value))
}

export function workspaceContentHash(content: WorkspaceRecordContent): string {
  return createHash("sha256").update(canonicalJson(WorkspaceRecordContentSchema.parse(content))).digest("hex")
}

function recordPath(baseDir: string, teamRunId: string, kind: WorkspaceRecordKind, recordId: string): string {
  switch (kind) {
    case "agent_snapshot":
      return getWorkspaceAgentSnapshotPath(baseDir, teamRunId, recordId)
    case "baseline":
      return getWorkspaceBaselinePath(baseDir, teamRunId, recordId)
    case "integration_candidate":
      return getWorkspaceIntegrationCandidatePath(baseDir, teamRunId, recordId)
  }
}

function recordDirectory(baseDir: string, teamRunId: string, kind: WorkspaceRecordKind): string {
  switch (kind) {
    case "agent_snapshot":
      return getWorkspaceAgentSnapshotsDir(baseDir, teamRunId)
    case "baseline":
      return getWorkspaceBaselinesDir(baseDir, teamRunId)
    case "integration_candidate":
      return getWorkspaceIntegrationDir(baseDir, teamRunId)
  }
}

function parseWorkspaceRecord(content: string, teamRunId: string, kind: WorkspaceRecordKind, recordId: string): WorkspaceRecord {
  let parsedRecord: ReturnType<typeof WorkspaceRecordSchema.safeParse>
  try {
    parsedRecord = WorkspaceRecordSchema.safeParse(JSON.parse(content))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new WorkspaceRecordError(
      `workspace record invalid for ${teamRunId}/${kind}/${recordId}: ${message}`,
      "invalid_workspace_record",
    )
  }

  if (!parsedRecord.success) {
    throw new WorkspaceRecordError(
      `workspace record invalid for ${teamRunId}/${kind}/${recordId}: ${parsedRecord.error.message}`,
      "invalid_workspace_record",
    )
  }
  if (
    parsedRecord.data.teamRunId !== teamRunId
    || parsedRecord.data.kind !== kind
    || parsedRecord.data.id !== recordId
  ) {
    throw new WorkspaceRecordError(
      `workspace record identity mismatch for ${teamRunId}/${kind}/${recordId}`,
      "invalid_workspace_record",
    )
  }
  if (parsedRecord.data.contentHash !== workspaceContentHash(parsedRecord.data.content)) {
    throw new WorkspaceRecordError(
      `workspace record content hash mismatch for ${teamRunId}/${kind}/${recordId}`,
      "invalid_workspace_record",
    )
  }

  return parsedRecord.data
}

/**
 * Write one immutable record. The id defaults to the content hash, so equal
 * content reuses the same record. Reusing an explicit id with different
 * content is a conflict, never an overwrite.
 */
export async function writeWorkspaceRecord(
  teamRunId: string,
  kind: WorkspaceRecordKind,
  input: WorkspaceRecordWriteInput,
  config: TeamModeConfig,
): Promise<WorkspaceRecord> {
  const baseDir = resolveBaseDir(config)
  const contentHash = workspaceContentHash(input.content)
  const recordId = input.id ?? contentHash
  const parsedRecordId = WorkspaceRecordIdSchema.safeParse(recordId)
  if (!parsedRecordId.success) {
    throw new WorkspaceRecordError(
      `workspace record id invalid for ${teamRunId}/${kind}: ${parsedRecordId.error.message}`,
      "invalid_workspace_record_id",
    )
  }

  const filePath = recordPath(baseDir, teamRunId, kind, parsedRecordId.data)
  const directoryPath = recordDirectory(baseDir, teamRunId, kind)

  return withLock(path.join(getRuntimeStateDir(baseDir, teamRunId), "workspace.lock"), async () => {
    let existingContent: string | null = null
    try {
      existingContent = await readFile(filePath, "utf8")
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error))
      if (!isEnoentError(cause)) throw error
    }

    if (existingContent !== null) {
      const existingRecord = parseWorkspaceRecord(existingContent, teamRunId, kind, parsedRecordId.data)
      if (existingRecord.contentHash === contentHash) {
        return existingRecord
      }
      throw new WorkspaceRecordConflictError(
        `workspace record ${kind}/${parsedRecordId.data} already exists with different content`,
      )
    }

    const record = WorkspaceRecordSchema.parse({
      version: WORKSPACE_RECORD_VERSION,
      kind,
      id: parsedRecordId.data,
      teamRunId,
      createdAt: input.createdAt ?? Date.now(),
      contentHash,
      content: input.content,
    })

    await mkdir(directoryPath, { recursive: true, mode: 0o700 })
    await atomicWrite(filePath, `${JSON.stringify(record, null, 2)}\n`)
    return record
  }, { ownerTag: `workspace-record:${kind}:${teamRunId}` })
}

export async function loadWorkspaceRecord(
  teamRunId: string,
  kind: WorkspaceRecordKind,
  recordId: string,
  config: TeamModeConfig,
): Promise<WorkspaceRecord> {
  const parsedRecordId = WorkspaceRecordIdSchema.safeParse(recordId)
  if (!parsedRecordId.success) {
    throw new WorkspaceRecordError(
      `workspace record id invalid for ${teamRunId}/${kind}: ${parsedRecordId.error.message}`,
      "invalid_workspace_record_id",
    )
  }

  const filePath = recordPath(resolveBaseDir(config), teamRunId, kind, parsedRecordId.data)
  let content: string
  try {
    content = await readFile(filePath, "utf8")
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error))
    if (isEnoentError(cause)) {
      throw new WorkspaceRecordError(
        `workspace record not found for ${teamRunId}/${kind}/${recordId}`,
        "workspace_record_not_found",
      )
    }
    throw error
  }

  return parseWorkspaceRecord(content, teamRunId, kind, parsedRecordId.data)
}
