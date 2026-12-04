// Agent Workspace wire contracts.
//
// The server owns runtime validation here; `packages/ui/src/lib/agentWorkspaceContracts.ts`
// is a type-only mirror of these parsed shapes. The task-21 team member
// snapshot fields and `executionMode` are additive; the UI mirror will pick
// them up with the Manage team surface (task 34) without a second contract.
// Nothing in this module stores prompts or
// models for the *current* agent definition: `AgentDefinition` joins the existing agent
// config by `agentName`, and only the immutable `AgentDefinitionSnapshot` freezes the
// execution-relevant fields a run needs to reconstruct itself.
//
// Shapes that the team-core runtime already owns stay owned there. `Task` and `Message`
// below are workspace API projections of `team-core` TaskSchema/MessageSchema, not a
// second task store or mailbox; `WorkspaceRun` references their ids instead of copying
// the records into `workspace.json`.
//
// Ids and hashes intentionally match `team-core/src/team-workspace-store/schemas.ts`
// (`WorkspaceRecordIdSchema`, `WorkspaceContentHashSchema`) so an agent snapshot,
// baseline or integration candidate can be persisted by the task-7 record store
// without translation. The focused test asserts parity of the hash algorithm with
// `workspaceContentHash`, the way `revision.js` mirrors its engine owner.
//
// The sidecar itself is not implemented here. Its task-7 location is
// `<baseDir>/runtime/<teamRunId>/workspace.json`; contracts carry `teamRunId` and
// record ids, never paths.

import { createHash } from 'node:crypto';
import { z } from 'zod';

const WORKSPACE_CONTRACT_VERSION = 1;

const SchemaVersionSchema = z.literal(WORKSPACE_CONTRACT_VERSION);
const IdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const UuidSchema = z.string().uuid();
const ContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const TimestampSchema = z.number().int().positive();
const DefinitionVersionSchema = z.number().int().positive();
const NonEmptyStringSchema = z.string().trim().min(1);
const StringListSchema = z.array(NonEmptyStringSchema).default([]);

// ============== shared primitives ==============

const AgentDefinitionScopeSchema = z.enum(['builtin', 'organization', 'personal', 'project']);
const DefinitionLifecycleSchema = z.enum(['draft', 'active', 'disabled', 'archived']);

const ModelResolutionProvenanceSchema = z.enum([
  'override',
  'category-default',
  'provider-fallback',
  'system-default',
]);

/** A concrete provider/model/variant binding, never a display label. */
export const ModelBindingSchema = z.object({
  providerID: NonEmptyStringSchema,
  modelID: NonEmptyStringSchema,
  variant: NonEmptyStringSchema.optional(),
}).strict();

/** Sampling parameters carried by AgentEntity's `request.body`. */
const ModelParametersSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  maxTokens: z.number().int().positive().optional(),
  reasoning: NonEmptyStringSchema.optional(),
  reasoningEffort: NonEmptyStringSchema.optional(),
  thinking: z.object({
    type: z.enum(['enabled', 'disabled']),
    budgetTokens: z.number().int().positive().optional(),
  }).strict().optional(),
}).strict();

/** Mirrors `ModelResolutionResult` in model-core. */
const ModelResolutionSchema = z.object({
  model: NonEmptyStringSchema,
  provenance: ModelResolutionProvenanceSchema,
  variant: NonEmptyStringSchema.optional(),
  attempted: z.array(NonEmptyStringSchema).optional(),
  reason: z.string().optional(),
}).strict();

/** Explicit fallback policy: the chain is recorded, never silently substituted. */
const ModelFallbackSchema = z.object({
  policy: z.enum(['none', 'explicit']),
  entries: z.array(ModelResolutionSchema).default([]),
}).strict().superRefine((fallback, ctx) => {
  if (fallback.policy === 'none' && fallback.entries.length > 0) {
    ctx.addIssue({
      code: 'custom',
      message: 'a "none" fallback policy cannot carry fallback entries',
      path: ['entries'],
    });
  }
  if (fallback.policy === 'explicit' && fallback.entries.length === 0) {
    ctx.addIssue({
      code: 'custom',
      message: 'an "explicit" fallback policy requires at least one entry',
      path: ['entries'],
    });
  }
});

/** Skills and knowledge are referenced by id/version; blobs never live in a definition. */
const SkillRefSchema = z.object({
  id: NonEmptyStringSchema,
  version: NonEmptyStringSchema,
  source: NonEmptyStringSchema.optional(),
}).strict();

const KnowledgeRefSchema = z.object({
  id: NonEmptyStringSchema,
  version: NonEmptyStringSchema,
  source: NonEmptyStringSchema.optional(),
}).strict();

const OutputContractSchema = z.object({
  format: z.enum(['markdown', 'text', 'json', 'files', 'structured']),
  description: z.string().optional(),
  requiredSections: StringListSchema,
  requiredArtifacts: z.array(z.object({
    kind: NonEmptyStringSchema,
    mediaType: NonEmptyStringSchema.optional(),
    minCount: z.number().int().positive().default(1),
  }).strict()).default([]),
  acceptanceCriteria: StringListSchema,
}).strict();

/** Customization precedence (D14): run > project > team > agent > workspace > built-in. */
const PRECEDENCE_LAYERS = ['run', 'project', 'team', 'agent', 'workspace', 'builtin'];

const PrecedenceSchema = z.object({
  order: z.array(z.enum(PRECEDENCE_LAYERS)).min(1),
  effectiveLayer: z.enum(PRECEDENCE_LAYERS),
}).strict().superRefine((precedence, ctx) => {
  if (!precedence.order.includes(precedence.effectiveLayer)) {
    ctx.addIssue({
      code: 'custom',
      message: 'effectiveLayer must appear in the precedence order',
      path: ['effectiveLayer'],
    });
  }
});

export const WorkspaceCapsSchema = z.object({
  maxMembers: z.number().int().positive().optional(),
  maxParallelMembers: z.number().int().positive().optional(),
  maxMessagesPerRun: z.number().int().positive().optional(),
  maxWallClockMinutes: z.number().int().positive().optional(),
  maxMemberTurns: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  maxCostUsd: z.number().positive().optional(),
  maxTasks: z.number().int().positive().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
}).strict();

// ============== agent definition + immutable snapshot ==============

/**
 * The current library record for one agent. Execution fields are deliberately
 * absent: `agentName` joins the existing `AgentEntity` config, which remains the
 * single source of truth for instructions/model/parameters. A per-agent tool,
 * permission or MCP allowlist is not part of this contract and `.strict()`
 * rejects any attempt to add one.
 */
export const AgentDefinitionSchema = z.object({
  version: SchemaVersionSchema,
  id: IdSchema,
  agentName: NonEmptyStringSchema,
  displayName: NonEmptyStringSchema,
  description: z.string().optional(),
  scope: AgentDefinitionScopeSchema,
  lifecycle: DefinitionLifecycleSchema,
  definitionVersion: DefinitionVersionSchema,
  currentSnapshotId: IdSchema,
  currentSnapshotHash: ContentHashSchema,
  tags: StringListSchema,
  domains: StringListSchema,
  outputContract: OutputContractSchema,
  evaluationStatus: z.enum(['unrated', 'pending', 'passed', 'failed']).default('unrated'),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
}).strict();

// Persisted as a team-core `agent_snapshot` record, the record `content` is this
// object without `contentHash`; the record's own `contentHash` equals the snapshot's
// `contentHash`, because both are the canonical-JSON SHA-256 of that content.
const AgentDefinitionSnapshotContentSchema = z.object({
  version: SchemaVersionSchema,
  snapshotId: IdSchema,
  definitionId: IdSchema,
  definitionVersion: DefinitionVersionSchema,
  agentName: NonEmptyStringSchema,
  immutable: z.literal(true),
  capturedAt: TimestampSchema,
  /** Frozen copy of the AgentEntity system prompt / markdown body for this run. */
  instructions: NonEmptyStringSchema,
  model: ModelBindingSchema,
  parameters: ModelParametersSchema.default({}),
  resolution: ModelResolutionSchema,
  fallback: ModelFallbackSchema,
  skills: z.array(SkillRefSchema).default([]),
  knowledge: z.array(KnowledgeRefSchema).default([]),
  outputContract: OutputContractSchema,
  tags: StringListSchema,
  domains: StringListSchema,
  precedence: PrecedenceSchema,
  /** Hash of the current AgentEntity config this snapshot was taken from. */
  sourceConfigHash: ContentHashSchema,
}).strict();

const valueTag = (value) => Object.prototype.toString.call(value);

function canonicalJson(value) {
  if (value === null) return 'null';
  const tag = valueTag(value);
  if (tag === '[object String]' || tag === '[object Number]' || tag === '[object Boolean]') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/**
 * Same algorithm as team-core's `workspaceContentHash`: key-sorted canonical JSON
 * plus SHA-256 hex. Passing a snapshot object with `contentHash` included hashes
 * that field too, so callers pass the content without it.
 */
export function snapshotContentHash(content) {
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

export const AgentDefinitionSnapshotSchema = AgentDefinitionSnapshotContentSchema.extend({
  contentHash: ContentHashSchema,
}).strict().superRefine((snapshot, ctx) => {
  const { contentHash, ...content } = snapshot;
  if (snapshotContentHash(content) !== contentHash) {
    ctx.addIssue({
      code: 'custom',
      message: 'contentHash does not match the snapshot content',
      path: ['contentHash'],
    });
  }
});

/**
 * Validate a snapshot body and bind its content hash. The returned object is
 * deeply frozen, so an in-memory edit cannot silently change a run's snapshot.
 */
export function createAgentDefinitionSnapshot(input) {
  const content = AgentDefinitionSnapshotContentSchema.parse(input);
  const snapshot = AgentDefinitionSnapshotSchema.parse({
    ...content,
    contentHash: snapshotContentHash(content),
  });
  return deepFreeze(snapshot);
}

function deepFreeze(value) {
  const tag = valueTag(value);
  if (value !== null && (tag === '[object Object]' || Array.isArray(value))) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// ============== instances and visible actors ==============

export const AgentInstanceSchema = z.object({
  version: SchemaVersionSchema,
  instanceId: IdSchema,
  teamRunId: UuidSchema,
  definitionId: IdSchema,
  definitionVersion: DefinitionVersionSchema,
  definitionSnapshotId: IdSchema,
  definitionSnapshotHash: ContentHashSchema,
  agentName: NonEmptyStringSchema,
  actorKind: z.enum(['team-lead', 'ai-hr', 'specialist', 'qa-review']),
  sessionId: NonEmptyStringSchema.optional(),
  taskId: NonEmptyStringSchema.optional(),
  model: ModelBindingSchema,
  resolution: ModelResolutionSchema,
  status: z.enum(['pending', 'running', 'idle', 'completed', 'failed', 'cancelled']),
  worktreePath: NonEmptyStringSchema.optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
}).strict();

export const WorkspaceActorSchema = z.object({
  version: SchemaVersionSchema,
  actorId: IdSchema,
  teamRunId: UuidSchema,
  kind: z.enum(['team-lead', 'ai-hr', 'specialist', 'qa-review', 'controller', 'factory', 'watcher']),
  name: NonEmptyStringSchema,
  status: z.enum(['idle', 'running', 'waiting', 'completed', 'failed', 'cancelled']),
  instanceId: IdSchema.optional(),
  sessionId: NonEmptyStringSchema.optional(),
  definitionSnapshotId: IdSchema.optional(),
  definitionSnapshotHash: ContentHashSchema.optional(),
  updatedAt: TimestampSchema,
}).strict().superRefine((actor, ctx) => {
  if ((actor.definitionSnapshotId === undefined) !== (actor.definitionSnapshotHash === undefined)) {
    ctx.addIssue({
      code: 'custom',
      message: 'definitionSnapshotId and definitionSnapshotHash must be present together',
      path: ['definitionSnapshotHash'],
    });
  }
});

// ============== versioned team + workflow definitions ==============

export const TeamExecutionModeSchema = z.enum(['parallel', 'serial']);

export const TeamDefinitionQualityPolicySchema = z.object({
  requireIndependentReview: z.boolean().default(false),
  requiredEvidence: StringListSchema,
}).strict();

const TeamMemberSchema = z.object({
  key: z.string().regex(/^[a-z0-9-]+$/).max(64),
  agentDefinitionId: IdSchema,
  // Copied from the pinned snapshot at save time so a TeamSpec materializes
  // without reading the current library record.
  agentName: NonEmptyStringSchema,
  definitionSnapshotId: IdSchema,
  definitionSnapshotHash: ContentHashSchema,
  role: NonEmptyStringSchema.optional(),
  modelOverride: ModelBindingSchema.optional(),
  prompt: NonEmptyStringSchema.max(8_000).optional(),
}).strict();

export const TeamDefinitionSchema = z.object({
  version: SchemaVersionSchema,
  id: IdSchema,
  name: z.string().regex(/^[a-z0-9-]+$/),
  displayName: NonEmptyStringSchema,
  description: z.string().optional(),
  definitionVersion: DefinitionVersionSchema,
  scope: AgentDefinitionScopeSchema,
  lifecycle: DefinitionLifecycleSchema,
  lead: z.object({
    memberKey: NonEmptyStringSchema,
    agentDefinitionId: IdSchema,
  }).strict(),
  // Order is the team order; the same agent definition may appear more than
  // once with distinct instance keys. The cap is the legacy 8-member limit.
  members: z.array(TeamMemberSchema).min(1).max(8),
  executionMode: TeamExecutionModeSchema.default('parallel'),
  workflow: z.object({
    definitionId: IdSchema,
    definitionVersion: DefinitionVersionSchema,
  }).strict(),
  caps: WorkspaceCapsSchema.default({}),
  qualityPolicy: TeamDefinitionQualityPolicySchema.optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
}).strict().superRefine((team, ctx) => {
  const keys = new Set();
  for (const [index, member] of team.members.entries()) {
    if (keys.has(member.key)) {
      ctx.addIssue({ code: 'custom', message: `duplicate team member key: ${member.key}`, path: ['members', index, 'key'] });
    }
    keys.add(member.key);
  }
  if (!keys.has(team.lead.memberKey)) {
    ctx.addIssue({ code: 'custom', message: 'lead.memberKey must name a team member', path: ['lead', 'memberKey'] });
  }
  const leadMember = team.members.find((member) => member.key === team.lead.memberKey);
  if (leadMember !== undefined && leadMember.agentDefinitionId !== team.lead.agentDefinitionId) {
    ctx.addIssue({
      code: 'custom',
      message: 'lead.agentDefinitionId must match the lead member definition',
      path: ['lead', 'agentDefinitionId'],
    });
  }
});

/** Verification gate carried from a workflow stage onto its materialized task. */
const WorkflowQualityGateSchema = z.object({
  requiredEvidence: StringListSchema,
  requireIndependentReview: z.boolean().default(false),
}).strict();

/**
 * One declarative stage. A stage must route to a required role or an agent
 * definition; the run resolves that hint to a team member before any spawn.
 */
export const WorkflowStageSchema = z.object({
  id: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  description: z.string().optional(),
  dependsOn: StringListSchema,
  agentDefinitionId: IdSchema.optional(),
  agentRole: NonEmptyStringSchema.optional(),
  approvalRequired: z.boolean().default(false),
  qualityGate: WorkflowQualityGateSchema.optional(),
  inputs: StringListSchema,
  outputs: StringListSchema,
  acceptance: StringListSchema,
  retries: z.number().int().nonnegative().optional(),
  timeoutSeconds: z.number().int().positive().optional(),
}).strict().superRefine((stage, ctx) => {
  if (stage.agentDefinitionId === undefined && stage.agentRole === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'a workflow stage needs agentDefinitionId or agentRole',
      path: ['agentRole'],
    });
  }
});

const WorkflowStagesSchema = z.array(WorkflowStageSchema).min(1).superRefine((stages, ctx) => {
  const ids = new Set();
  for (const [index, stage] of stages.entries()) {
    if (ids.has(stage.id)) {
      ctx.addIssue({ code: 'custom', message: `duplicate workflow stage id: ${stage.id}`, path: [index, 'id'] });
    }
    ids.add(stage.id);
  }

  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  for (const [index, stage] of stages.entries()) {
    for (const dependency of stage.dependsOn) {
      if (!byId.has(dependency)) {
        ctx.addIssue({
          code: 'custom',
          message: `unknown workflow dependency: ${dependency}`,
          path: [index, 'dependsOn'],
        });
      }
    }
  }

  const visiting = new Set();
  const done = new Set();
  const visit = (id) => {
    if (done.has(id)) return;
    if (visiting.has(id)) {
      ctx.addIssue({ code: 'custom', message: `workflow dependency cycle at stage: ${id}`, path: [] });
      return;
    }
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency);
    visiting.delete(id);
    done.add(id);
  };
  for (const stage of stages) visit(stage.id);
});

export const WorkflowDefinitionSchema = z.object({
  version: SchemaVersionSchema,
  id: IdSchema,
  name: z.string().regex(/^[a-z0-9-]+$/),
  displayName: NonEmptyStringSchema,
  description: z.string().optional(),
  definitionVersion: DefinitionVersionSchema,
  scope: AgentDefinitionScopeSchema,
  lifecycle: DefinitionLifecycleSchema,
  stages: WorkflowStagesSchema,
  /** Maximum tasks this workflow may materialize in one run. */
  maxFanOut: z.number().int().positive().default(16),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
}).strict().superRefine((workflow, ctx) => {
  if (workflow.stages.length > workflow.maxFanOut) {
    ctx.addIssue({
      code: 'custom',
      message: `workflow declares ${workflow.stages.length} stages, over its maxFanOut ${workflow.maxFanOut}`,
      path: ['stages'],
    });
  }
});

// ============== run record ==============

const WorkspaceRunDefinitionRefSchema = z.object({
  definitionId: IdSchema,
  definitionVersion: DefinitionVersionSchema,
  snapshotId: IdSchema,
  snapshotHash: ContentHashSchema,
  agentName: NonEmptyStringSchema,
}).strict();

const WorkspaceRunModelSchema = z.object({
  instanceKey: NonEmptyStringSchema,
  agentDefinitionId: IdSchema,
  providerID: NonEmptyStringSchema,
  modelID: NonEmptyStringSchema,
  variant: NonEmptyStringSchema.optional(),
  provenance: ModelResolutionProvenanceSchema,
  attempted: z.array(NonEmptyStringSchema).optional(),
}).strict();

export const WorkspaceRunSchema = z.object({
  version: SchemaVersionSchema,
  teamRunId: UuidSchema,
  goal: z.object({
    id: IdSchema.optional(),
    objective: NonEmptyStringSchema,
    strategy: z.literal('workspace').default('workspace'),
  }).strict(),
  status: z.enum(['planning', 'running', 'paused', 'blocked', 'completed', 'failed', 'cancelled']),
  anchorSessionId: NonEmptyStringSchema.optional(),
  team: z.object({
    definitionId: IdSchema,
    definitionVersion: DefinitionVersionSchema,
  }).strict(),
  workflow: z.object({
    definitionId: IdSchema,
    definitionVersion: DefinitionVersionSchema,
  }).strict(),
  definitions: z.array(WorkspaceRunDefinitionRefSchema).min(1),
  models: z.array(WorkspaceRunModelSchema).min(1),
  caps: WorkspaceCapsSchema.default({}),
  baseline: z.object({
    id: IdSchema,
    contentHash: ContentHashSchema,
  }).strict().optional(),
  integrationCandidate: z.object({
    id: IdSchema,
    contentHash: ContentHashSchema,
  }).strict().optional(),
  artifactIds: StringListSchema,
  evidenceIds: StringListSchema,
  approvalIds: StringListSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
}).strict().superRefine((run, ctx) => {
  const snapshotIds = new Set();
  for (const [index, definition] of run.definitions.entries()) {
    if (snapshotIds.has(definition.snapshotId)) {
      ctx.addIssue({
        code: 'custom',
        message: `duplicate definition snapshot: ${definition.snapshotId}`,
        path: ['definitions', index, 'snapshotId'],
      });
    }
    snapshotIds.add(definition.snapshotId);
  }
  const instanceKeys = new Set();
  for (const [index, model] of run.models.entries()) {
    if (instanceKeys.has(model.instanceKey)) {
      ctx.addIssue({
        code: 'custom',
        message: `duplicate run model instance: ${model.instanceKey}`,
        path: ['models', index, 'instanceKey'],
      });
    }
    instanceKeys.add(model.instanceKey);
  }
});

// ============== task + message projections (team-core owns storage) ==============

const TASK_STATUSES = ['pending', 'claimed', 'in_progress', 'completed', 'deleted'];

/** Immutable workflow/stage binding carried by every materialized task. */
const WorkflowTaskRefSchema = z.object({
  definitionId: IdSchema,
  definitionVersion: DefinitionVersionSchema,
  snapshotId: IdSchema,
  snapshotHash: ContentHashSchema,
  stageId: IdSchema,
  stageName: NonEmptyStringSchema,
  stageIndex: z.number().int().nonnegative(),
  agentDefinitionId: IdSchema.optional(),
  agentRole: NonEmptyStringSchema.optional(),
  approvalRequired: z.boolean().default(false),
  qualityGate: WorkflowQualityGateSchema.optional(),
  retries: z.number().int().nonnegative().optional(),
  timeoutSeconds: z.number().int().positive().optional(),
  inputs: StringListSchema,
  outputs: StringListSchema,
}).strict();

const TaskWorkspaceMetadataSchema = z.object({
  agentDefinitionId: IdSchema.optional(),
  definitionSnapshotId: IdSchema.optional(),
  definitionSnapshotHash: ContentHashSchema.optional(),
  workflow: WorkflowTaskRefSchema.optional(),
  instanceKey: NonEmptyStringSchema.optional(),
  acceptanceCriteria: StringListSchema,
  artifactNamespace: NonEmptyStringSchema.optional(),
  writeScope: StringListSchema,
  baseline: z.object({
    id: IdSchema,
    contentHash: ContentHashSchema,
  }).strict().optional(),
  integrationCandidate: z.object({
    id: IdSchema,
    contentHash: ContentHashSchema,
  }).strict().optional(),
}).strict().superRefine((metadata, ctx) => {
  if ((metadata.definitionSnapshotId === undefined) !== (metadata.definitionSnapshotHash === undefined)) {
    ctx.addIssue({
      code: 'custom',
      message: 'definitionSnapshotId and definitionSnapshotHash must be present together',
      path: ['definitionSnapshotHash'],
    });
  }
});

export const TaskSchema = z.object({
  version: SchemaVersionSchema,
  teamRunId: UuidSchema,
  id: NonEmptyStringSchema,
  subject: NonEmptyStringSchema,
  description: z.string(),
  activeForm: z.string().optional(),
  status: z.enum(TASK_STATUSES),
  owner: NonEmptyStringSchema.optional(),
  blocks: StringListSchema,
  blockedBy: StringListSchema,
  metadata: TaskWorkspaceMetadataSchema.default({}),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  claimedAt: TimestampSchema.optional(),
}).strict();

const MESSAGE_KINDS = ['message', 'shutdown_request', 'shutdown_approved', 'shutdown_rejected', 'announcement'];

export const MessageSchema = z.object({
  version: SchemaVersionSchema,
  teamRunId: UuidSchema,
  messageId: UuidSchema,
  from: NonEmptyStringSchema,
  to: NonEmptyStringSchema,
  kind: z.enum(MESSAGE_KINDS),
  body: z.string().max(32 * 1024),
  summary: z.string().optional(),
  references: z.array(z.object({
    path: z.string(),
    description: z.string().optional(),
  }).strict()).optional(),
  timestamp: TimestampSchema,
  correlationId: UuidSchema.optional(),
  color: z.string().optional(),
}).strict();

// ============== artifacts, evidence, approvals ==============

export const ArtifactSchema = z.object({
  version: SchemaVersionSchema,
  artifactId: IdSchema,
  teamRunId: UuidSchema,
  taskId: NonEmptyStringSchema,
  versionNumber: z.number().int().positive(),
  contentHash: ContentHashSchema,
  mediaType: NonEmptyStringSchema,
  byteSize: z.number().int().nonnegative(),
  filename: NonEmptyStringSchema,
  provenance: z.object({
    createdBy: z.enum(['agent', 'user', 'system']),
    instanceId: IdSchema.optional(),
    definitionSnapshotId: IdSchema.optional(),
    sourceRefs: StringListSchema,
    calculation: z.object({
      inputsHash: ContentHashSchema,
      formula: NonEmptyStringSchema,
      label: z.enum(['actual', 'estimate', 'forecast']),
      validated: z.boolean(),
    }).strict().optional(),
  }).strict(),
  createdAt: TimestampSchema,
}).strict();

export const EvidenceSchema = z.object({
  version: SchemaVersionSchema,
  evidenceId: IdSchema,
  teamRunId: UuidSchema,
  taskId: NonEmptyStringSchema.optional(),
  instanceId: IdSchema.optional(),
  kind: z.enum(['test', 'build', 'typecheck', 'lint', 'review', 'finance', 'artifact', 'gate', 'manual']),
  status: z.enum(['pending', 'pass', 'fail', 'blocked']),
  summary: NonEmptyStringSchema,
  command: z.string().optional(),
  exitCode: z.number().int().optional(),
  revision: NonEmptyStringSchema.optional(),
  artifactRefs: z.array(z.object({
    artifactId: IdSchema,
    contentHash: ContentHashSchema,
  }).strict()).default([]),
  createdAt: TimestampSchema,
}).strict();

/** Matches task-7's embedded sidecar approval shape, with the run binding added. */
export const ApprovalSchema = z.object({
  version: SchemaVersionSchema,
  id: IdSchema,
  teamRunId: UuidSchema,
  action: NonEmptyStringSchema,
  status: z.enum(['pending', 'approved', 'rejected']),
  requestedAt: TimestampSchema,
  decidedAt: TimestampSchema.optional(),
  decidedBy: NonEmptyStringSchema.optional(),
  reason: z.string().optional(),
  workspaceRevision: NonEmptyStringSchema.optional(),
  baselineHash: ContentHashSchema.optional(),
}).strict();

// ============== baseline + integration candidate ==============

export const BaselineSchema = z.object({
  version: SchemaVersionSchema,
  baselineId: IdSchema,
  teamRunId: UuidSchema,
  mode: z.enum(['snapshot-current-work', 'clean-repository']),
  /** Empty for an unborn HEAD; the content hashes still describe the tree. */
  baseCommit: z.string(),
  contentRevision: NonEmptyStringSchema,
  trackedContentHash: ContentHashSchema,
  untrackedContentHash: ContentHashSchema,
  untrackedFiles: StringListSchema,
  nested: z.array(z.object({
    relativePath: NonEmptyStringSchema,
    baseCommit: z.string(),
    contentRevision: NonEmptyStringSchema,
    trackedContentHash: ContentHashSchema,
    untrackedContentHash: ContentHashSchema,
  }).strict()).default([]),
  provenance: z.object({
    capturedAt: TimestampSchema,
    capturedBy: z.enum(['controller', 'system', 'user']),
    source: NonEmptyStringSchema,
  }).strict(),
  createdAt: TimestampSchema,
}).strict();

const IntegrationPatchSchema = z.object({
  taskId: NonEmptyStringSchema,
  instanceId: IdSchema,
  order: z.number().int().nonnegative(),
  status: z.enum(['pending', 'applied', 'conflict', 'skipped']),
  contentHash: ContentHashSchema.optional(),
}).strict();

export const IntegrationCandidateSchema = z.object({
  version: SchemaVersionSchema,
  candidateId: IdSchema,
  teamRunId: UuidSchema,
  baselineId: IdSchema,
  status: z.enum(['pending', 'integrating', 'ready', 'blocked', 'failed']),
  baseCommit: z.string(),
  branch: NonEmptyStringSchema,
  worktreePath: NonEmptyStringSchema,
  revision: NonEmptyStringSchema,
  contentHash: ContentHashSchema,
  patches: z.array(IntegrationPatchSchema).default([]),
  conflicts: z.array(z.object({
    taskId: NonEmptyStringSchema,
    paths: StringListSchema,
    followUpTaskId: NonEmptyStringSchema.optional(),
  }).strict()).default([]),
  followUpTaskIds: StringListSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
}).strict();

// ============== lookup table used by tasks 9/15/16/19 ==============

export const WORKSPACE_CONTRACTS = {
  agentDefinition: AgentDefinitionSchema,
  agentDefinitionSnapshot: AgentDefinitionSnapshotSchema,
  agentInstance: AgentInstanceSchema,
  workspaceActor: WorkspaceActorSchema,
  teamDefinition: TeamDefinitionSchema,
  workflowDefinition: WorkflowDefinitionSchema,
  workspaceRun: WorkspaceRunSchema,
  task: TaskSchema,
  message: MessageSchema,
  artifact: ArtifactSchema,
  evidence: EvidenceSchema,
  approval: ApprovalSchema,
  baseline: BaselineSchema,
  integrationCandidate: IntegrationCandidateSchema,
};
