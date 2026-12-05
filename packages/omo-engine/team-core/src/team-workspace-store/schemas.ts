import * as z from "zod"

import { RUNTIME_STATUSES } from "../types"

export const WORKSPACE_METADATA_VERSION = 1
export const WORKSPACE_RECORD_VERSION = 1

export const WORKSPACE_RECORD_KINDS = ["agent_snapshot", "baseline", "integration_candidate"] as const

export const WorkspaceRecordIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
export const WorkspaceRecordKindSchema = z.enum(WORKSPACE_RECORD_KINDS)
const WorkspaceContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/)

export type WorkspaceJson =
  | string
  | number
  | boolean
  | null
  | WorkspaceJson[]
  | { [key: string]: WorkspaceJson }

export const WorkspaceJsonSchema: z.ZodType<WorkspaceJson> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(WorkspaceJsonSchema),
    z.record(z.string(), WorkspaceJsonSchema),
  ]),
)

export type WorkspaceRecordContent = { [key: string]: WorkspaceJson }

export const WorkspaceRecordContentSchema: z.ZodType<WorkspaceRecordContent> = z.record(
  z.string(),
  WorkspaceJsonSchema,
)

export const WorkspaceGoalSchema = z.object({
  objective: z.string().trim().min(1),
  strategy: z.enum(["solo", "workspace"]).optional(),
}).strict()

export const WorkspaceDefinitionRefsSchema = z.object({
  teamId: z.string().min(1).optional(),
  teamSnapshotId: WorkspaceRecordIdSchema.optional(),
  workflowId: z.string().min(1).optional(),
  workflowVersion: z.number().int().positive().optional(),
  workflowSnapshotId: WorkspaceRecordIdSchema.optional(),
  workflowSnapshotHash: WorkspaceContentHashSchema.optional(),
  agentSnapshotIds: z.array(WorkspaceRecordIdSchema).default([]),
}).strict().superRefine((refs, ctx) => {
  if ((refs.workflowSnapshotId === undefined) !== (refs.workflowSnapshotHash === undefined)) {
    ctx.addIssue({
      code: "custom",
      message: "workflowSnapshotId and workflowSnapshotHash must be present together",
      path: ["workflowSnapshotHash"],
    })
  }
  if (refs.workflowVersion !== undefined && refs.workflowId === undefined) {
    ctx.addIssue({
      code: "custom",
      message: "workflowVersion requires workflowId",
      path: ["workflowVersion"],
    })
  }
})

export const WorkspaceRefSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1).optional(),
  contentHash: WorkspaceContentHashSchema.optional(),
}).strict()

export const WorkspaceCapsSchema = z.object({
  maxMembers: z.number().int().positive().optional(),
  maxParallelMembers: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  maxCostUsd: z.number().positive().optional(),
  maxTasks: z.number().int().positive().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  maxWallClockMinutes: z.number().int().positive().optional(),
  maxMemberTurns: z.number().int().positive().optional(),
}).strict()

const WorkspaceSelectionMemberSchema = z.object({
  key: z.string().min(1).max(128),
  agentName: z.string().min(1),
  role: z.string().min(1).optional(),
  definitionId: z.string().min(1).optional(),
  snapshotId: WorkspaceRecordIdSchema,
  contentHash: WorkspaceContentHashSchema,
}).strict()

/**
 * Why a run uses the team it uses. Auto selection and an explicit user team
 * both persist here; the reason is part of the contract, not a UI label.
 */
export const WorkspaceSelectionSchema = z.object({
  version: z.literal(1),
  mode: z.enum(["auto", "explicit"]),
  source: z.enum(["packs", "ai-hr", "planner", "user-team"]).optional(),
  reason: z.string().trim().min(1).max(2_000),
  teamId: z.string().min(1),
  teamSnapshotId: WorkspaceRecordIdSchema.optional(),
  packs: z.array(z.string().min(1)).default([]),
  matchedSignals: z.array(z.string().min(1)).default([]),
  leader: WorkspaceSelectionMemberSchema,
  members: z.array(WorkspaceSelectionMemberSchema).default([]),
  selectionHash: WorkspaceContentHashSchema.optional(),
  selectedAt: z.number().int().positive(),
}).strict()

export const WorkspaceApprovalSchema = z.object({
  id: z.string().min(1),
  action: z.string().min(1),
  status: z.enum(["pending", "approved", "rejected"]),
  requestedAt: z.number().int().positive(),
  decidedAt: z.number().int().positive().optional(),
  decidedBy: z.string().min(1).optional(),
  reason: z.string().optional(),
  // The binding the decision UI shows and the approval gate re-derives. Optional so rows written
  // before task 37 still parse; a row without it is displayed but cannot be decided from the UI.
  target: z.string().min(1).optional(),
  candidateId: z.string().min(1).optional(),
  revision: z.string().min(1).optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  requestedBy: z.string().min(1).optional(),
  expiresAt: z.number().int().positive().optional(),
}).strict()

/**
 * Product metadata for one team-core run. Members, sessions and messages stay
 * in state.json, the tasklist and inboxes; `.strict()` keeps this file from
 * growing a second copy of them.
 */
export const WorkspaceMetadataSchema = z.object({
  version: z.literal(WORKSPACE_METADATA_VERSION),
  teamRunId: z.string().uuid(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  revision: z.number().int().positive(),
  goal: WorkspaceGoalSchema,
  definitions: WorkspaceDefinitionRefsSchema.default({ agentSnapshotIds: [] }),
  artifacts: z.array(WorkspaceRefSchema).default([]),
  evidence: z.array(WorkspaceRefSchema).default([]),
  baselineId: WorkspaceRecordIdSchema.optional(),
  integrationCandidateId: WorkspaceRecordIdSchema.optional(),
  selection: WorkspaceSelectionSchema.optional(),
  caps: WorkspaceCapsSchema.default({}),
  // Immutable resolved start request: request > workspace defaults, captured
  // before the first session exists. JSON-only because it is a receipt, not
  // a second state machine.
  start: WorkspaceJsonSchema.optional(),
  approvals: z.array(WorkspaceApprovalSchema).default([]),
}).strict()

export const WorkspaceMetadataInputSchema = WorkspaceMetadataSchema.omit({
  version: true,
  teamRunId: true,
  createdAt: true,
  updatedAt: true,
  revision: true,
})

/**
 * An immutable record is addressed by an id and a content hash. `content` is
 * validated as JSON here; the owning contract (agent definition, baseline,
 * integration candidate) adds its own fields when it consumes the record.
 */
export const WorkspaceRecordSchema = z.object({
  version: z.literal(WORKSPACE_RECORD_VERSION),
  kind: WorkspaceRecordKindSchema,
  id: WorkspaceRecordIdSchema,
  teamRunId: z.string().uuid(),
  createdAt: z.number().int().positive(),
  contentHash: WorkspaceContentHashSchema,
  content: WorkspaceRecordContentSchema,
}).strict()

export const WorkspaceRunAnchorSchema = z.object({
  teamRunId: z.string().uuid(),
  status: z.enum(RUNTIME_STATUSES),
  updatedAt: z.number().int().positive(),
}).strict()

export const WorkspaceRunAnchorPatchSchema = z.object({
  alcode: z.object({
    workspaceRun: WorkspaceRunAnchorSchema.nullable(),
  }),
})

export type WorkspaceGoal = z.infer<typeof WorkspaceGoalSchema>
export type WorkspaceDefinitionRefs = z.infer<typeof WorkspaceDefinitionRefsSchema>
export type WorkspaceRef = z.infer<typeof WorkspaceRefSchema>
export type WorkspaceCaps = z.infer<typeof WorkspaceCapsSchema>
type WorkspaceSelectionMember = z.infer<typeof WorkspaceSelectionMemberSchema>
type WorkspaceSelection = z.infer<typeof WorkspaceSelectionSchema>
export type WorkspaceApproval = z.infer<typeof WorkspaceApprovalSchema>
export type WorkspaceMetadata = z.infer<typeof WorkspaceMetadataSchema>
export type WorkspaceMetadataInput = z.input<typeof WorkspaceMetadataInputSchema>
export type WorkspaceRecordKind = z.infer<typeof WorkspaceRecordKindSchema>
export type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>
export type WorkspaceRunAnchor = z.infer<typeof WorkspaceRunAnchorSchema>
export type WorkspaceRunAnchorPatch = z.infer<typeof WorkspaceRunAnchorPatchSchema>
