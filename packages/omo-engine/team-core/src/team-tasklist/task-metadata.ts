import * as z from "zod"

import { TASK_STATUSES } from "../types"
import type { Task } from "../types"

/**
 * The workspace-owned part of a team-core task's metadata. The tasklist itself
 * only knows the generic `metadata` record; this schema is the one place that
 * names the plan identity, execution binding and audit entries the workspace
 * stores there.
 */
export const TaskAssignmentEventSchema = z.object({
  event: z.enum(["claimed", "reassigned"]),
  attempt: z.number().int().positive(),
  owner: z.string().optional(),
  childSessionId: z.string().optional(),
  status: z.enum(TASK_STATUSES).optional(),
  reason: z.string().optional(),
  at: z.number().int().positive(),
})

export const TaskWorkspaceMetadataSchema = z.object({
  taskKey: z.string().optional(),
  instanceKey: z.string().optional(),
  definitionId: z.string().optional(),
  definitionSnapshotId: z.string().optional(),
  definitionSnapshotHash: z.string().optional(),
  acceptanceCriteria: z.array(z.string()).optional(),
  artifactNamespace: z.string().optional(),
  writeScope: z.array(z.string()).optional(),
  baselineId: z.string().optional(),
  integrationCandidateId: z.string().optional(),
  attempt: z.number().int().positive().optional(),
  childSessionId: z.string().optional(),
  assignmentHistory: z.array(TaskAssignmentEventSchema).optional(),
  blockedByKeys: z.array(z.string()).optional(),
  blocksKeys: z.array(z.string()).optional(),
  supervision: z.object({
    outcome: z.literal("failed"),
    reason: z.string().min(1),
    at: z.number().int().positive(),
  }).optional(),
}).partial()

export type TaskAssignmentEvent = z.infer<typeof TaskAssignmentEventSchema>
export type TaskWorkspaceMetadata = z.infer<typeof TaskWorkspaceMetadataSchema>

export class InvalidTaskMetadataError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidTaskMetadataError"
  }
}

export function readTaskWorkspaceMetadata(metadata: Task["metadata"]): TaskWorkspaceMetadata {
  const parsedMetadata = TaskWorkspaceMetadataSchema.safeParse(metadata ?? {})
  if (!parsedMetadata.success) {
    throw new InvalidTaskMetadataError(`task metadata is invalid: ${parsedMetadata.error.message}`)
  }
  return parsedMetadata.data
}

/** Stable planner id when present; legacy tasks fall back to their numeric id. */
export function taskStableKey(task: Task): string {
  return readTaskWorkspaceMetadata(task.metadata).taskKey ?? task.id
}

export function taskWriteScope(task: Task): string[] {
  return readTaskWorkspaceMetadata(task.metadata).writeScope ?? []
}
