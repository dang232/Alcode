/**
 * controller.js — one goal becomes exactly one native team-core run.
 *
 * The controller owns the planning phase and nothing the existing runtime
 * already owns: it validates the request and plan, selects a team
 * deterministically when the request leaves it on Auto, creates the visible
 * Team Lead as a real native session through `sessions.js`, persists the
 * task-7 workspace sidecar (including the selection reason), materializes the
 * plan on the team-core tasklist, and then hands the same run to the native
 * team adapter. Members are created only by
 * the adapter through the canonical factory; this module never calls
 * `session.create`.
 *
 * Status is not a second state machine. The authoritative status is the
 * team-core `RuntimeState.status`; `mapTeamRuntimeStatusToWorkspaceStatus`
 * projects it onto the workspace status vocabulary, and
 * `mapTeamMemberStatusToWorkspaceActorStatus` does the same for members. The
 * event stream is the existing broadcaster injected as `emitEvent`.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';

import { ensureBaseDirs } from '../../../../omo-engine/team-core/src/team-registry/paths.ts';
import {
  RuntimeStateError,
  createRuntimeState,
  loadRuntimeState,
  saveRuntimeState,
  transitionRuntimeState,
} from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import {
  createWorkspaceMetadata,
  loadWorkspaceMetadata,
} from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { writeWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import { listTasks } from '../../../../omo-engine/team-core/src/team-tasklist/list.ts';
import { createTask } from '../../../../omo-engine/team-core/src/team-tasklist/store.ts';
import { updateTaskStatus } from '../../../../omo-engine/team-core/src/team-tasklist/update.ts';
import { WorkspaceSelectionSchema } from '../../../../omo-engine/team-core/src/team-workspace-store/schemas.ts';
import {
  buildWorkspaceRunAnchor,
  readWorkspaceRunAnchor,
  workspaceRunAnchorPatch,
} from '../../../../omo-engine/team-core/src/team-workspace-store/anchor.ts';
import { RUNTIME_STATUSES, TeamSpecSchema } from '../../../../omo-engine/team-core/src/types.ts';
import { createTeam, resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import {
  claimTeamTask,
  createTeamTaskGraph,
  listTeamTasks,
  validateTeamTaskGraph,
} from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import {
  buildTaskClaimMetadata,
  projectTaskCapState,
  selectReadyTasks,
} from '../../../../omo-engine/team-core/src/team-tasklist/index.ts';
import { mergeMetadataPatch } from '../alcode-sessions/session-metadata-store.js';
import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import { WorkspaceActorSchema, snapshotContentHash } from './contracts.js';
import {
  buildWorkspaceActorEvent,
  buildWorkspaceAgentEvent,
  buildWorkspaceBaselineEvent,
  buildWorkspaceIntegrationEvent,
  buildWorkspaceRunEvent,
  buildWorkspaceTaskSnapshotEvent,
} from './events.js';
import { classifyWorkspaceIntent } from './intent.js';
import {
  WORKSPACE_ISOLATION_ERROR_CODES,
  declareWorkspaceBaseline,
  integrateWorkspaceChanges,
  prepareWorkspaceIsolation,
} from './isolation.js';
import { createWorkspaceSession } from './sessions.js';
import { resolveShapePlan } from './shape-stages.js';
import { collectPriorRuns, formatPriorRunsBlock } from './run-history.js';
import { toAgentSnapshotRecordContent } from './snapshots.js';
import { createSharedEnvironmentSessionClient } from './tool-environment.js';
import {
  BUSINESS_OPS_TEAM_DISPLAY_NAME,
  BUSINESS_OPS_TEAM_NAME,
} from './business-ops-pack.js';
import {
  FINANCE_TEAM_DISPLAY_NAME,
  FINANCE_TEAM_NAME,
} from './finance-pack.js';
import {
  MARKETING_TEAM_DISPLAY_NAME,
  MARKETING_TEAM_NAME,
} from './marketing-pack.js';
import {
  RESEARCH_TEAM_DISPLAY_NAME,
  RESEARCH_TEAM_NAME,
} from './research-pack.js';
import {
  SOFTWARE_TEAM_DISPLAY_NAME,
  SOFTWARE_TEAM_NAME,
} from './software-pack.js';

export const WORKSPACE_CONTROLLER_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_workspace_request',
  invalidPlan: 'invalid_workspace_plan',
  plannerFailed: 'workspace_planner_failed',
  anchorUnresolved: 'workspace_anchor_unresolved',
  anchorAlreadyHasRun: 'workspace_anchor_already_has_run',
  runCorrupt: 'workspace_run_corrupt',
  unknownRuntimeStatus: 'unknown_team_runtime_status',
  autoSelectionFailed: 'workspace_auto_selection_failed',
  capExceeded: 'workspace_cap_exceeded',
  conversationalInput: 'workspace_conversational_input',
  plannerUnavailable: 'workspace_planner_unavailable',
  startFailed: 'workspace_start_failed',
  hireFailed: 'workspace_hire_failed',
});

export const AUTO_SELECTION_ERROR_CODES = Object.freeze({
  invalidGoal: 'auto_selection_invalid_goal',
  unavailable: 'auto_selection_unavailable',
  packUnavailable: 'auto_selection_pack_unavailable',
  ambiguous: 'auto_selection_ambiguous',
  conversational: 'auto_selection_conversational',
  gap: 'auto_selection_gap',
  leaderUnavailable: 'auto_selection_leader_unavailable',
  noRelevantRole: 'auto_selection_no_relevant_role',
});

export class AutoTeamSelectionError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'AutoTeamSelectionError';
    this.code = code;
    if (isPlainObject(details)) this.details = Object.freeze({ ...details });
  }
}

export class WorkspaceControllerError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'WorkspaceControllerError';
    this.code = code;
    if (isPlainObject(details)) this.details = Object.freeze({ ...details });
  }
}

const invalidRequest = (message) =>
  new WorkspaceControllerError(WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest, message);
const invalidPlan = (message) =>
  new WorkspaceControllerError(WORKSPACE_CONTROLLER_ERROR_CODES.invalidPlan, message);

const isFunctionValue = (value) => Object.prototype.toString.call(value).endsWith('Function]');
const isNotGitCheckout = (error) => error instanceof Error
  && 'code' in error
  && error.code === WORKSPACE_ISOLATION_ERROR_CODES.notAGitCheckout;

/** Total projection from the seven team-core runtime states. */
export const WORKSPACE_STATUS_BY_RUNTIME_STATUS = Object.freeze({
  creating: 'planning',
  active: 'running',
  shutdown_requested: 'paused',
  deleting: 'cancelled',
  deleted: 'cancelled',
  failed: 'failed',
  orphaned: 'blocked',
});

const WORKSPACE_RUN_STATUSES = ['planning', 'running', 'paused', 'blocked', 'completed', 'failed', 'cancelled'];
const WORKSPACE_ACTOR_STATUSES = ['idle', 'running', 'waiting', 'completed', 'failed', 'cancelled'];

/** Total projection from a team-core member status to a workspace actor status. */
export const WORKSPACE_ACTOR_STATUS_BY_MEMBER_STATUS = Object.freeze({
  pending: 'waiting',
  running: 'running',
  idle: 'idle',
  errored: 'failed',
  completed: 'completed',
  shutdown_approved: 'cancelled',
});

function assertTotalMapping(mapping, expectedKeys, allowedValues, label) {
  const actualKeys = Object.keys(mapping).sort();
  const sortedExpected = [...expectedKeys].sort();
  if (actualKeys.join('\n') !== sortedExpected.join('\n')) {
    throw new Error(`${label} is not a total mapping over its owner vocabulary`);
  }
  for (const status of expectedKeys) {
    if (!allowedValues.includes(mapping[status])) {
      throw new Error(`${label} produced an unknown workspace status for ${status}`);
    }
  }
}

assertTotalMapping(WORKSPACE_STATUS_BY_RUNTIME_STATUS, RUNTIME_STATUSES, WORKSPACE_RUN_STATUSES, 'workspace run status');
assertTotalMapping(
  WORKSPACE_ACTOR_STATUS_BY_MEMBER_STATUS,
  ['pending', 'running', 'idle', 'errored', 'completed', 'shutdown_approved'],
  WORKSPACE_ACTOR_STATUSES,
  'workspace actor status',
);

export const mapTeamRuntimeStatusToWorkspaceStatus = (runtimeStatus) => {
  const status = asNonEmptyString(runtimeStatus);
  const mapped = status === null ? undefined : WORKSPACE_STATUS_BY_RUNTIME_STATUS[status];
  if (mapped === undefined) {
    throw new WorkspaceControllerError(
      WORKSPACE_CONTROLLER_ERROR_CODES.unknownRuntimeStatus,
      'the team-core runtime reported a status the workspace does not know',
    );
  }
  return mapped;
};

export const mapTeamMemberStatusToWorkspaceActorStatus = (memberStatus) => {
  const status = asNonEmptyString(memberStatus);
  const mapped = status === null ? undefined : WORKSPACE_ACTOR_STATUS_BY_MEMBER_STATUS[status];
  if (mapped === undefined) {
    throw new WorkspaceControllerError(
      WORKSPACE_CONTROLLER_ERROR_CODES.unknownRuntimeStatus,
      'the team-core member reported a status the workspace does not know',
    );
  }
  return mapped;
};

// ============== request + plan contracts ==============

const NonEmptyStringSchema = z.string().trim().min(1);
const IdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const NamespaceSchema = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/);
const ContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

const ModelSchema = z.object({
  providerID: NonEmptyStringSchema,
  id: NonEmptyStringSchema.optional(),
  modelID: NonEmptyStringSchema.optional(),
  variant: NonEmptyStringSchema.optional(),
}).strict().superRefine((model, context) => {
  if (model.id === undefined && model.modelID === undefined) {
    context.addIssue({ code: 'custom', message: 'a model needs id or modelID', path: ['id'] });
  }
  if (model.id !== undefined && model.modelID !== undefined && model.id !== model.modelID) {
    context.addIssue({ code: 'custom', message: 'id and modelID disagree', path: ['modelID'] });
  }
});

const DefinitionSchema = z.object({
  snapshotId: IdSchema,
  contentHash: ContentHashSchema,
}).strict();

const ParametersSchema = z.object({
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

const BindingSchema = z.object({
  agentName: NonEmptyStringSchema,
  model: ModelSchema,
  definition: DefinitionSchema,
  parameters: ParametersSchema.optional(),
  fallbackModel: ModelSchema.optional(),
}).strict();

const CapsSchema = z.object({
  maxTokens: z.number().int().positive().optional(),
  maxCostUsd: z.number().positive().optional(),
  maxParallelMembers: z.number().int().positive().optional(),
  maxTasks: z.number().int().positive().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  maxWallClockMinutes: z.number().int().positive().optional(),
  maxMemberTurns: z.number().int().positive().optional(),
}).strict();

const TeamSelectionSchema = z.object({
  teamId: IdSchema,
  snapshotId: IdSchema.optional(),
}).strict();

const WorkspaceStartDefaultsSchema = z.object({
  defaultModel: NonEmptyStringSchema.optional(),
  modelTiers: z.object({
    simple: NonEmptyStringSchema.optional(),
    mid: NonEmptyStringSchema.optional(),
    extreme: NonEmptyStringSchema.optional(),
  }).strict().optional(),
  defaultVariant: NonEmptyStringSchema.optional(),
  defaultWorkflow: NonEmptyStringSchema.optional(),
  outputDirectory: NonEmptyStringSchema.optional(),
  outputFormat: z.enum(['markdown', 'json', 'files']).optional(),
  notifications: z.boolean().optional(),
  mcpServerNames: z.array(NonEmptyStringSchema).max(64).optional(),
}).strict();

const StartRequestSchema = z.object({
  anchorSessionId: NonEmptyStringSchema,
  key: NonEmptyStringSchema.max(200).optional(),
  goal: z.object({
    id: IdSchema.optional(),
    objective: NonEmptyStringSchema.max(20_000),
  }).strict(),
  lead: BindingSchema.optional(),
  team: TeamSelectionSchema.optional(),
  auto: z.boolean().optional(),
  model: NonEmptyStringSchema.optional(),
  caps: CapsSchema.optional(),
  baselineId: IdSchema.optional(),
  integrationCandidateId: IdSchema.optional(),
  workspace: WorkspaceStartDefaultsSchema.optional(),
  // Immutable, JSON-only snapshot of what the route resolved (workspace
  // defaults + request precedence). It is persisted with the sidecar.
  start: z.record(z.string(), z.unknown()).optional(),
}).strict().superRefine((request, ctx) => {
  if (request.team === undefined && request.lead === undefined && request.auto === false) {
    ctx.addIssue({
      code: 'custom',
      message: 'lead or team is required when Auto is disabled',
      path: ['lead'],
    });
  }
});

const MemberPlanSchema = z.object({
  name: z.string().regex(/^[a-z0-9-]+$/).max(64),
  agentName: NonEmptyStringSchema,
  model: ModelSchema,
  definition: DefinitionSchema,
  parameters: ParametersSchema.optional(),
  fallbackModel: ModelSchema.optional(),
  prompt: NonEmptyStringSchema.max(8_000).optional(),
  worktreePath: NonEmptyStringSchema.optional(),
  role: z.enum(['specialist', 'qa-review']).default('specialist'),
}).strict();

const WorkflowTaskPlanSchema = z.object({
  definitionId: IdSchema,
  definitionVersion: z.number().int().positive(),
  snapshotId: IdSchema,
  snapshotHash: ContentHashSchema,
  stageId: IdSchema,
  stageName: NonEmptyStringSchema,
  stageIndex: z.number().int().nonnegative(),
  agentDefinitionId: IdSchema.optional(),
  agentRole: NonEmptyStringSchema.optional(),
  approvalRequired: z.boolean().default(false),
  qualityGate: z.object({
    requiredEvidence: z.array(NonEmptyStringSchema),
    requireIndependentReview: z.boolean(),
  }).strict().optional(),
  retries: z.number().int().nonnegative().optional(),
  timeoutSeconds: z.number().int().positive().optional(),
  inputs: z.array(NonEmptyStringSchema),
  outputs: z.array(NonEmptyStringSchema),
}).strict();

const TaskPlanSchema = z.object({
  key: IdSchema,
  subject: NonEmptyStringSchema.max(200),
  description: NonEmptyStringSchema.max(20_000),
  owner: NonEmptyStringSchema,
  activeForm: NonEmptyStringSchema.max(80).optional(),
  acceptanceCriteria: z.array(NonEmptyStringSchema).default([]),
  writeScope: z.array(NonEmptyStringSchema).default([]),
  artifactNamespace: NamespaceSchema.optional(),
  baselineId: IdSchema.optional(),
  integrationCandidateId: IdSchema.optional(),
  workflow: WorkflowTaskPlanSchema.optional(),
  tier: z.enum(['simple', 'mid', 'extreme']).optional(),
  blocks: z.array(IdSchema).default([]),
  blockedBy: z.array(IdSchema).default([]),
}).strict();

const PlanSchema = z.object({
  classification: z.object({
    strategy: NonEmptyStringSchema.optional(),
    summary: z.string().max(4_000).optional(),
  }).strict().optional(),
  team: z.object({
    name: z.string().regex(/^[a-z0-9-]+$/).max(64),
    description: z.string().max(2_000).optional(),
    members: z.array(MemberPlanSchema).min(1).max(8),
  }).strict(),
  tasks: z.array(TaskPlanSchema).default([]),
}).strict();

const invalidInput = (schema, value, code, label) => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || label}: ${issue.message}`)
      .join('; ');
    throw new WorkspaceControllerError(code, `${label} is invalid: ${detail}`);
  }
  return parsed.data;
};

const toFactoryModel = (model) => {
  const id = model.id ?? model.modelID;
  const factoryModel = { providerID: model.providerID, id };
  if (model.variant !== undefined) factoryModel.variant = model.variant;
  return factoryModel;
};

const toAdapterModel = (model) => {
  const id = model.id ?? model.modelID;
  return { providerID: model.providerID, modelID: id };
};

const toRequestModel = (model) => {
  const requestModel = { providerID: model.providerID, modelID: model.modelID };
  if (model.variant !== undefined) requestModel.variant = model.variant;
  return requestModel;
};

const LEAD_SENTINEL = 'lead';

// ============== Auto team selection ==============
//
// Auto selection is deterministic server code over the installed built-in
// packs and the Agent Library. It owns no team store, no agent store and no
// session; it reads the same team registry the explicit path uses and returns
// a materialized team plus the reason that must be persisted in the sidecar.

const MAX_AUTO_SPECIALISTS = 7;
const AUTO_PACK_STRONG_WEIGHT = 3;

const GOAL_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into',
  'is', 'it', 'of', 'on', 'or', 'that', 'the', 'their', 'this', 'to', 'with',
]);

const ROLE_HINTS = Object.freeze({
  software: Object.freeze({
    architect: ['architecture', 'design', 'schema', 'migration', 'plan', 'system design'],
    'implementer-api': ['api', 'backend', 'server', 'endpoint', 'database', 'service'],
    'implementer-ui': ['ui', 'frontend', 'web', 'component', 'screen', 'style', 'react'],
    tester: ['test', 'tests', 'verify', 'qa', 'build', 'lint', 'typecheck'],
    reviewer: ['review'],
  }),
  marketing: Object.freeze({
    strategist: ['strategy', 'audience', 'positioning', 'competitor', 'market brief'],
    copywriter: ['copy', 'content', 'campaign', 'seo', 'calendar', 'creative brief'],
    'designer-content-producer': ['design', 'creative', 'produce', 'deliver'],
    reviewer: ['review'],
  }),
  finance: Object.freeze({
    'financial-analyst': ['source data', 'input', 'assumption', 'analyse', 'analyze'],
    modeler: ['model', 'forecast', 'scenario', 'formula'],
    'fpa-cashflow': ['cashflow', 'cash flow', 'fpa', 'budget', 'variance'],
    risk: ['risk', 'sensitivity', 'stress'],
    reviewer: ['review'],
  }),
  research: Object.freeze({
    researcher: ['collect', 'source', 'sources', 'citation', 'literature'],
    'source-auditor': ['audit', 'quality', 'assess', 'credibility'],
    synthesizer: ['synthesize', 'report', 'comparison', 'summary'],
    reviewer: ['review'],
  }),
  'business-operations': Object.freeze({
    'process-mapper': ['process', 'map', 'current state', 'onboarding', 'handoff'],
    analyst: ['impact', 'assess', 'analysis', 'baseline', 'bottleneck'],
    'implementation-planner': ['implementation', 'rollout', 'plan', 'validation'],
  }),
});

const PACK_CATALOG = Object.freeze([
  Object.freeze({
    name: SOFTWARE_TEAM_NAME,
    displayName: SOFTWARE_TEAM_DISPLAY_NAME,
    strong: [
      'software', 'coding', 'code', 'api', 'backend', 'frontend', 'web app', 'rest api',
      'typescript', 'javascript', 'database', 'migration', 'bug', 'refactor', 'repository',
      'unit test', 'integration test', 'deploy', 'feature',
    ],
    weak: ['app', 'service', 'build', 'test', 'tests', 'ui', 'engineer', 'implementation'],
  }),
  Object.freeze({
    name: MARKETING_TEAM_NAME,
    displayName: MARKETING_TEAM_DISPLAY_NAME,
    strong: [
      'marketing', 'campaign', 'brand', 'branding', 'seo', 'content', 'copywriting', 'copy',
      'audience', 'positioning', 'launch', 'competitor', 'social media', 'advertising',
      'newsletter', 'market brief',
    ],
    weak: ['market', 'promotion', 'design', 'creative'],
  }),
  Object.freeze({
    name: FINANCE_TEAM_NAME,
    displayName: FINANCE_TEAM_DISPLAY_NAME,
    strong: [
      'finance', 'financial', 'budget', 'cashflow', 'cash flow', 'forecast', 'revenue',
      'income statement', 'balance sheet', 'variance', 'valuation', 'accounting', 'profit',
      'margin', 'expense', 'roi', 'p&l',
    ],
    weak: ['cost', 'price', 'rate', 'model'],
  }),
  Object.freeze({
    name: RESEARCH_TEAM_NAME,
    displayName: RESEARCH_TEAM_DISPLAY_NAME,
    strong: [
      'research', 'source', 'source citation', 'citation', 'literature', 'comparison',
      'investigate', 'evidence', 'study', 'survey', 'benchmark', 'bibliography',
    ],
    weak: ['report', 'analysis', 'analyze', 'find'],
  }),
  Object.freeze({
    name: BUSINESS_OPS_TEAM_NAME,
    displayName: BUSINESS_OPS_TEAM_DISPLAY_NAME,
    strong: [
      'operations', 'operational', 'process', 'onboarding', 'sop', 'bottleneck', 'handoff',
      'supply chain', 'workflow', 'efficiency', 'procurement', 'fulfillment',
    ],
    weak: ['plan', 'map', 'procedure', 'policy'],
  }),
]);

const QA_ROLE_KEYS = new Set(['reviewer', 'tester', 'source-auditor']);
const SHARED_REVIEW_ROLE_KEYS = new Set(['reviewer']);

const goalTokens = (text) => {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return tokens.filter((token) => token.length > 1 && !GOAL_STOPWORDS.has(token));
};

const normalizeGoalToken = (token) => {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 3 && token.endsWith('ed')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('er')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
};

const normalizedGoal = (objective) => {
  const normalized = goalTokens(objective).map(normalizeGoalToken);
  return { normalized, joined: normalized.join(' ') };
};

const signalMatches = (signal, goal) => {
  const phrase = signal.toLowerCase();
  if (phrase.includes(' ')) return goal.joined.includes(phrase);
  const token = normalizeGoalToken(phrase);
  return goal.normalized.some((candidate) => {
    if (candidate === token) return true;
    if (token.length < 4 || candidate.length < 4) return false;
    return candidate.startsWith(token) || token.startsWith(candidate);
  });
};

const scorePack = (pack, goal) => {
  const strongSignals = pack.strong.filter((signal) => signalMatches(signal, goal));
  const weakSignals = pack.weak.filter((signal) => signalMatches(signal, goal));
  return {
    pack,
    score: strongSignals.length * AUTO_PACK_STRONG_WEIGHT + weakSignals.length,
    strongSignals,
    weakSignals,
  };
};

const roleHintList = (packName, role) => {
  const explicit = ROLE_HINTS[packName]?.[role.key] ?? [];
  return [
    ...explicit,
    ...role.title.toLowerCase().split(/[^\p{L}\p{N}]+/u),
    ...role.key.split('-'),
  ].filter((value) => value.length > 1);
};

const scoreRole = (packName, role, goal) => {
  const matched = roleHintList(packName, role)
    .filter((signal) => signalMatches(signal, goal));
  return { role, score: matched.length, matched };
};

const isQaRole = (roleKey) => QA_ROLE_KEYS.has(roleKey);

const chooseMixedRoles = (materialization, goal) => {
  const leadKey = materialization.team.lead?.memberKey;
  const specialists = materialization.members.filter((member) => member.key !== leadKey);
  const scored = specialists.map((member) => scoreRole(
    materialization.team.name,
    { key: member.role ?? member.key, title: member.role ?? member.key, member },
    goal,
  ));
  const positive = scored.filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);
  const chosen = positive.slice(0, 2).map((entry) => entry.role.key);
  if (chosen.length === 0 && specialists.length > 0) {
    chosen.push(specialists[0].role ?? specialists[0].key);
  }
  const qa = specialists.find((member) => isQaRole(member.role ?? member.key));
  if (qa !== undefined && !chosen.includes(qa.role ?? qa.key)) {
    chosen.push(qa.role ?? qa.key);
  }
  return specialists.filter((member) => chosen.includes(member.role ?? member.key));
};

const selectionMember = (member) => {
  const key = asNonEmptyString(member.key) ?? asNonEmptyString(member.name);
  if (key === null || !isPlainObject(member.definition)) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.noRelevantRole,
      'the selected team member has no key or pinned definition snapshot',
    );
  }
  const record = {
    key,
    agentName: member.agentName,
    snapshotId: member.definition.snapshotId,
    contentHash: member.definition.contentHash,
  };
  const role = member.teamRole ?? member.role;
  if (role !== undefined) record.role = role;
  if (member.agentDefinitionId !== undefined) record.definitionId = member.agentDefinitionId;
  return record;
};

/** Persist the exact selection with its reason; both are part of the sidecar contract. */
export const buildWorkspaceSelection = (input) => {
  const leader = selectionMember(input.leader);
  const members = (Array.isArray(input.members) ? input.members : []).map(selectionMember);
  const candidate = {
    version: 1,
    mode: input.mode,
    reason: input.reason,
    teamId: input.teamId,
    packs: [...new Set(input.packs ?? [])],
    matchedSignals: [...new Set(input.matchedSignals ?? [])].slice(0, 40),
    leader,
    members,
    selectedAt: input.now(),
  };
  if (input.source !== undefined) candidate.source = input.source;
  if (input.teamSnapshotId !== undefined) candidate.teamSnapshotId = input.teamSnapshotId;
  candidate.selectionHash = snapshotContentHash({
    version: 1,
    mode: candidate.mode,
    source: candidate.source,
    reason: candidate.reason,
    teamId: candidate.teamId,
    packs: candidate.packs,
    leader: candidate.leader,
    members: candidate.members,
  });
  return WorkspaceSelectionSchema.parse(candidate);
};

const haveTeamRegistry = (input) => isPlainObject(input.teamRegistry)
  && isFunctionValue(input.teamRegistry.resolveRunTeam);

/**
 * A run-bind model override: `{ providerID, modelID }` from a `provider/model`
 * string. The library snapshots stay pinned; only this run's lead and member
 * bindings use the override, so a stale or missing catalog model (or a later
 * workspace default) never kills a run and never rewrites another run.
 */
const parseRunModel = (value, label) => {
  const text = asNonEmptyString(value);
  if (text === null) return null;
  const slash = text.indexOf('/');
  if (slash <= 0 || slash === text.length - 1) {
    throw invalidRequest(`${label} must be a provider/model binding like 'anthropic/claude-opus-4-5'`);
  }
  return { providerID: text.slice(0, slash), modelID: text.slice(slash + 1) };
};

const applyRunModelOverride = (teamRun, model) => {
  const binding = { providerID: model.providerID, modelID: model.modelID };
  teamRun.lead = { ...teamRun.lead, model: { ...binding } };
  teamRun.members = teamRun.members.map((member) => ({ ...member, model: { ...binding } }));
  const models = {};
  for (const member of teamRun.members) models[member.key] = { ...binding };
  teamRun.models = models;
};

const packTeamSelection = async (input, scored, goal) => {
  const pack = scored.pack;
  if (!haveTeamRegistry(input)) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.unavailable,
      `the goal matches the ${pack.displayName} pack but the workspace team registry is unavailable`,
      { pack: pack.name },
    );
  }
  let materialization;
  try {
    materialization = await input.teamRegistry.resolveRunTeam({ teamId: pack.name });
  } catch (error) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.packUnavailable,
      `the built-in ${pack.displayName} pack could not be resolved: ${errorMessage(error)}`,
      { pack: pack.name, cause: error },
    );
  }
  const selection = buildWorkspaceSelection({
    mode: 'auto',
    source: 'packs',
    reason: `Goal matches ${pack.displayName} signals (${scored.strongSignals.join(', ')}); using the built-in ${pack.displayName} pack.`,
    teamId: materialization.team.id,
    teamSnapshotId: materialization.team.currentSnapshotId,
    packs: [pack.name],
    matchedSignals: scored.strongSignals,
    leader: materialization.lead,
    members: materialization.members,
    now: input.now,
  });
  return { teamRun: materialization, selection };
};

const mixedTeamSelection = async (input, qualified, goal) => {
  if (!haveTeamRegistry(input)) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.unavailable,
      'the goal matches multiple built-in packs but the workspace team registry is unavailable',
      { packs: qualified.map((entry) => entry.pack.name) },
    );
  }
  const materializations = [];
  for (const scored of qualified) {
    try {
      materializations.push({
        scored,
        materialization: await input.teamRegistry.resolveRunTeam({ teamId: scored.pack.name }),
      });
    } catch (error) {
      throw new AutoTeamSelectionError(
        AUTO_SELECTION_ERROR_CODES.packUnavailable,
        `the built-in ${scored.pack.displayName} pack could not be resolved: ${errorMessage(error)}`,
        { pack: scored.pack.name, cause: error },
      );
    }
  }

  const top = materializations[0];
  if (!isPlainObject(top?.materialization.lead)) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.leaderUnavailable,
      `the built-in ${top?.scored.pack.displayName ?? 'selected'} pack has no resolvable Team Lead`,
    );
  }

  const claimedSharedRoles = new Set();
  const candidates = [];
  materializations.forEach(({ scored, materialization }, packIndex) => {
    for (const member of chooseMixedRoles(materialization, goal)) {
      const roleKey = member.role ?? member.key;
      if (SHARED_REVIEW_ROLE_KEYS.has(roleKey) && claimedSharedRoles.has(roleKey)) continue;
      claimedSharedRoles.add(roleKey);
      candidates.push({
        key: `${scored.pack.name}-${member.key}`,
        roleKey,
        agentName: member.agentName,
        model: member.model,
        definition: member.definition,
        parameters: member.parameters,
        agentDefinitionId: member.agentDefinitionId,
        role: isQaRole(roleKey) ? 'qa-review' : 'specialist',
        score: scored.score,
        packIndex,
      });
    }
  });

  if (candidates.length === 0) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.noRelevantRole,
      'the mixed goal matched packs but no relevant specialist role',
    );
  }

  const ordered = [...candidates].sort((left, right) => (
    right.score - left.score
    || left.packIndex - right.packIndex
    || left.key.localeCompare(right.key)
  ));
  const qa = ordered.find((candidate) => candidate.role === 'qa-review');
  let kept = qa === undefined
    ? ordered.slice(0, MAX_AUTO_SPECIALISTS)
    : [...ordered.filter((candidate) => candidate !== qa).slice(0, MAX_AUTO_SPECIALISTS - 1), qa];
  kept = kept.sort((left, right) => left.packIndex - right.packIndex || left.key.localeCompare(right.key));

  const packs = materializations.map((entry) => entry.scored.pack.name);
  const teamName = `auto-${packs.join('-')}`;
  const members = kept.map((candidate) => ({
    key: candidate.key,
    agentName: candidate.agentName,
    model: candidate.model,
    definition: candidate.definition,
    parameters: candidate.parameters,
    agentDefinitionId: candidate.agentDefinitionId,
    role: candidate.role,
    teamRole: candidate.roleKey,
  }));
  const agentNames = [...new Set([top.materialization.lead.agentName, ...members.map((member) => member.agentName)])];
  const models = {};
  for (const member of members) models[member.key] = toAdapterModel(member.model);
  const teamRun = {
    team: {
      id: `auto:${packs.join('+')}`,
      name: teamName,
      displayName: `Auto: ${packs.map((name) => PACK_CATALOG.find((pack) => pack.name === name)?.displayName ?? name).join(' + ')}`,
      definitionVersion: 1,
      lifecycle: 'active',
    },
    lead: top.materialization.lead,
    members,
    models,
    bounds: {
      maxMembers: members.length,
      maxParallelMembers: Math.max(1, Math.min(4, members.length)),
      maxWallClockMinutes: 120,
    },
    agentNames,
    sidecarDefinitions: {
      teamId: `auto:${packs.join('+')}`,
      agentSnapshotIds: [...new Set([
        top.materialization.lead.definition.snapshotId,
        ...members.map((member) => member.definition.snapshotId),
      ])],
    },
  };
  const matchedSignals = qualified.flatMap((entry) => entry.strongSignals);
  const selection = buildWorkspaceSelection({
    mode: 'auto',
    source: 'packs',
    reason: `Goal matches ${packs.join(', ')} signals (${matchedSignals.join(', ')}); assembled ${members.length} relevant specialists across ${packs.length} packs.`,
    teamId: teamRun.team.id,
    packs,
    matchedSignals,
    leader: teamRun.lead,
    members,
    now: input.now,
  });
  return { teamRun, selection };
};

const libraryConnection = async (agentLibrary, idOrName) => {
  const definition = await agentLibrary.getDefinition(idOrName);
  if (!isPlainObject(definition) || definition.lifecycle !== 'active') {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.leaderUnavailable,
      `agent definition ${idOrName} is not active`,
    );
  }
  const snapshot = await agentLibrary.getSnapshot(definition.id, definition.currentSnapshotId);
  if (!isPlainObject(snapshot) || snapshot.contentHash !== definition.currentSnapshotHash) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.leaderUnavailable,
      `agent definition ${idOrName} has no matching pinned snapshot`,
    );
  }
  return { definition, snapshot };
};

const runMemberFromLibrary = (key, role, { definition, snapshot }) => {
  const model = { providerID: snapshot.model.providerID, modelID: snapshot.model.modelID };
  if (snapshot.model.variant !== undefined) model.variant = snapshot.model.variant;
  return {
    key,
    agentName: definition.agentName,
    model,
    definition: { snapshotId: snapshot.snapshotId, contentHash: snapshot.contentHash },
    parameters: snapshot.parameters,
    agentDefinitionId: definition.id,
    role,
  };
};

const aiHrTeamSelection = async (input, objective, now) => {
  if (!input.aiHr || !(input.aiHr.search instanceof Function) || !isPlainObject(input.agentLibrary)) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.unavailable,
      'Auto selection found no built-in pack match and AI HR discovery is not available',
    );
  }
  let discovery;
  try {
    discovery = await input.aiHr.search({ goal: objective, description: objective });
  } catch (error) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.unavailable,
      `AI HR discovery failed: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  if (discovery.decision === 'gap') {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.gap,
      'Auto selection found no built-in pack match and AI HR reports a capability gap; create the specialist through AI HR before starting.',
      { gap: discovery.gap, reason: discovery.reason },
    );
  }
  const candidate = discovery.candidate;
  if (!isPlainObject(candidate)) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.unavailable,
      'AI HR returned no usable specialist for the new domain',
    );
  }

  let specialist;
  let leader;
  try {
    specialist = await libraryConnection(
      input.agentLibrary,
      candidate.definitionId ?? candidate.agentName,
    );
    leader = await libraryConnection(input.agentLibrary, 'atlas');
  } catch (error) {
    if (error instanceof AutoTeamSelectionError) throw error;
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.unavailable,
      `the AI HR specialist or Team Lead could not be resolved: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  const slug = specialist.definition.agentName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const memberKey = `specialist-${slug}`.slice(0, 64);
  const leadMember = runMemberFromLibrary('team-lead', 'team-lead', leader);
  const specialistMember = runMemberFromLibrary(memberKey, 'specialist', specialist);
  const members = [specialistMember];
  const teamId = 'auto:ai-hr';
  const teamRun = {
    team: {
      id: teamId,
      name: 'auto-ai-hr',
      displayName: 'Auto team (AI HR)',
      definitionVersion: 1,
      lifecycle: 'active',
    },
    lead: leadMember,
    members,
    models: { [memberKey]: toAdapterModel(specialistMember.model) },
    bounds: { maxMembers: 1, maxParallelMembers: 1, maxWallClockMinutes: 120 },
    agentNames: [leader.definition.agentName, specialist.definition.agentName],
    sidecarDefinitions: {
      teamId,
      agentSnapshotIds: [leader.snapshot.snapshotId, specialist.snapshot.snapshotId],
    },
  };
  const selection = buildWorkspaceSelection({
    mode: 'auto',
    source: 'ai-hr',
    reason: `No built-in pack matched the goal strongly; AI HR reused '${specialist.definition.agentName}' (${discovery.reason}).`,
    teamId,
    packs: [],
    matchedSignals: candidate.matched ?? [],
    leader: leadMember,
    members,
    now,
  });
  return { teamRun, selection };
};

/**
 * Deterministic goal -> team decision.
 *
 * A single qualified pack is used whole so its workflow still materializes.
 * Multiple qualified packs produce one mixed team of only the roles whose
 * hints match the goal, with one leader and at most one shared reviewer. A goal
 * with no qualified pack goes to AI HR; a gap or ambiguity is a named error,
 * never a solo run. Conversational input (greetings, small talk, smoke tests)
 * is rejected before scoring; it never reaches AI HR and never selects a team.
 */
export async function selectWorkspaceTeam(input = {}) {
  const objective = asNonEmptyString(input.goal?.objective);
  if (objective === null) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.invalidGoal,
      'Auto team selection requires a non-empty goal objective',
    );
  }
  if (classifyWorkspaceIntent(objective).kind === 'conversational') {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.conversational,
      'This looks like a greeting or a smoke test, not a workspace task. Describe the goal to work on, or select a team explicitly.',
    );
  }
  const now = isFunctionValue(input.now) ? input.now : Date.now;
  const goal = normalizedGoal(objective);
  const scored = PACK_CATALOG.map((pack, order) => ({ ...scorePack(pack, goal), order }));
  const qualified = scored
    .filter((entry) => entry.strongSignals.length > 0)
    .sort((left, right) => right.score - left.score || left.order - right.order);

  if (qualified.length === 1) return packTeamSelection(input, qualified[0], goal);
  if (qualified.length > 1) return mixedTeamSelection(input, qualified, goal);

  const weak = scored.filter((entry) => entry.score > 0);
  if (weak.length > 1) {
    throw new AutoTeamSelectionError(
      AUTO_SELECTION_ERROR_CODES.ambiguous,
      `Auto team selection is ambiguous: multiple packs match only weakly (${weak.map((entry) => entry.pack.name).join(', ')}); name the domain or select a team explicitly.`,
      { candidates: weak.map((entry) => ({ pack: entry.pack.name, score: entry.score })) },
    );
  }
  return aiHrTeamSelection(input, objective, now);
}

// ============== deterministic run identity ==============

/**
 * The idempotency key is the anchor session plus the caller's goal key. D19
 * allows one active workspace run per anchor, and a goal retried in the same
 * anchor must return that run; two anchors may still own separate runs.
 */
export const deriveWorkspaceRunKey = (input) => {
  const goalKey = asNonEmptyString(input.key)
    ?? asNonEmptyString(input.goal?.id)
    ?? asNonEmptyString(input.goal?.objective);
  if (goalKey === null) throw invalidRequest('a goal key or objective is required');
  return `${input.anchorSessionId}\n${goalKey}`;
};

/** Derives a stable UUID-shaped run id from the key; no second key index exists. */
export const deriveWorkspaceRunId = (runKey) => {
  const bytes = createHash('sha256').update(runKey).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

// ============== plan validation ==============

function validatePlan(plan, input) {
  const memberNames = new Set();
  for (const member of plan.team.members) {
    if (member.name === LEAD_SENTINEL) {
      throw invalidPlan(`team member name '${LEAD_SENTINEL}' is reserved for the visible Team Lead`);
    }
    if (memberNames.has(member.name)) {
      throw invalidPlan(`duplicate team member name: ${member.name}`);
    }
    memberNames.add(member.name);
    if (!input.ports.isKnownAgent(member.agentName)) {
      throw invalidPlan(`team member '${member.name}' references an unknown agent definition`);
    }
  }

  if (plan.team.members.length > input.maxMembers) {
    throw invalidPlan(`the plan declares ${plan.team.members.length} members, over the ${input.maxMembers} member cap`);
  }

  const taskByKey = new Map();
  for (const task of plan.tasks) {
    if (taskByKey.has(task.key)) {
      throw invalidPlan(`duplicate task key: ${task.key}`);
    }
    if (!memberNames.has(task.owner)) {
      throw invalidPlan(`task '${task.key}' is owned by unknown member '${task.owner}'`);
    }
    taskByKey.set(task.key, task);
  }

  let validated;
  try {
    validated = validateTeamTaskGraph(plan.tasks.map((task) => {
      const graphNode = {
        id: task.key,
        subject: task.subject,
        description: task.description,
        owner: task.owner,
        blocks: task.blocks,
        blockedBy: task.blockedBy,
      };
      if (task.activeForm !== undefined) graphNode.activeForm = task.activeForm;
      return graphNode;
    }), { maxTasks: input.maxTasks });
  } catch (error) {
    throw invalidPlan(error instanceof Error ? error.message : String(error));
  }

  return validated.order.map((node) => {
    const task = taskByKey.get(node.id);
    if (task === undefined) throw invalidPlan(`unknown task key: ${node.id}`);
    return task;
  });
}

const TIER_RANK = Object.freeze({ simple: 0, mid: 1, extreme: 2 });

/**
 * Bind per-difficulty tier models to the plan members: each member's model
 * resolves to the tier model of its HARDEST assigned task. A tier with no
 * configured model falls back to that member's existing binding (run model
 * override or pinned definition), never to a guess.
 */
const applyTierModels = (plan, tiers) => {
  if (!isPlainObject(tiers)) return;
  const hardestByOwner = new Map();
  for (const task of plan.tasks) {
    if (task.tier === undefined) continue;
    const current = hardestByOwner.get(task.owner);
    if (current === undefined || TIER_RANK[task.tier] > TIER_RANK[current]) hardestByOwner.set(task.owner, task.tier);
  }
  for (const member of plan.team.members) {
    const tier = hardestByOwner.get(member.name);
    if (tier === undefined) continue;
    const tierModel = parseRunModel(tiers[tier], `${tier} tier model`);
    if (tierModel === null) continue;
    member.model = { ...member.model, providerID: tierModel.providerID, modelID: tierModel.modelID };
  }
};

function buildTeamSpec(plan) {
  try {
    const members = plan.team.members.map((member) => {
      const entry = {
        kind: 'subagent_type',
        name: member.name,
        subagent_type: member.agentName,
        backendType: 'in-process',
        isActive: true,
      };
      if (member.prompt !== undefined) entry.prompt = member.prompt;
      if (member.worktreePath !== undefined) entry.worktreePath = member.worktreePath;
      return entry;
    });
    const specInput = {
      version: 1,
      name: plan.team.name,
      leadAgentId: LEAD_SENTINEL,
      members,
    };
    if (plan.team.description !== undefined) specInput.description = plan.team.description;
    return TeamSpecSchema.parse(specInput);
  } catch (error) {
    throw invalidPlan(`the team plan is not a valid team-core spec: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Resolve a workflow stage's routing hint to exactly one team member key. */
function resolveWorkflowStageOwner(stage, members) {
  const matches = members.filter((member) => {
    const roleMatches = stage.agentRole === undefined
      || member.key === stage.agentRole
      || member.role === stage.agentRole;
    const definitionMatches = stage.agentDefinitionId === undefined
      || member.agentDefinitionId === stage.agentDefinitionId
      || (stage.agentName !== undefined && member.agentName === stage.agentName);
    return roleMatches && definitionMatches;
  });
  if (matches.length === 0) {
    throw invalidPlan(`workflow stage '${stage.id}' does not match any team member`);
  }
  if (matches.length > 1) {
    throw invalidPlan(`workflow stage '${stage.id}' matches multiple team members`);
  }
  return matches[0].key;
}

/** Convert materialized workflow stages into the controller's task-plan shape. */
function buildWorkflowTaskPlans(workflowRun, teamRun) {
  return workflowRun.stages.map((stage) => {
    const task = {
      key: stage.id,
      subject: stage.name,
      description: stage.description ?? `Workflow stage '${stage.name}'`,
      owner: resolveWorkflowStageOwner(stage, teamRun.members),
      acceptanceCriteria: [...stage.acceptance],
      writeScope: [],
      blocks: [...stage.blocks],
      blockedBy: [...stage.dependsOn],
      workflow: {
        definitionId: workflowRun.workflow.id,
        definitionVersion: workflowRun.workflow.definitionVersion,
        snapshotId: workflowRun.snapshot.snapshotId,
        snapshotHash: workflowRun.snapshot.snapshotHash,
        stageId: stage.id,
        stageName: stage.name,
        stageIndex: stage.index,
        approvalRequired: stage.approvalRequired,
        inputs: [...stage.inputs],
        outputs: [...stage.outputs],
      },
    };
    if (stage.agentDefinitionId !== undefined) task.workflow.agentDefinitionId = stage.agentDefinitionId;
    if (stage.agentRole !== undefined) task.workflow.agentRole = stage.agentRole;
    if (stage.qualityGate !== undefined) task.workflow.qualityGate = stage.qualityGate;
    if (stage.retries !== undefined) task.workflow.retries = stage.retries;
    if (stage.timeoutSeconds !== undefined) task.workflow.timeoutSeconds = stage.timeoutSeconds;
    return task;
  });
}

/** A team registry materialization becomes the same plan shape the planner returns. */
function bindPlannerPlanToSelection(rawPlan, teamRun) {
  const selected = buildPlanFromTeamRun(teamRun, []);
  const memberNames = new Set(selected.team.members.map((member) => member.name));
  for (const task of rawPlan.tasks) {
    if (!memberNames.has(task.owner)) {
      throw invalidPlan(
        `planner task '${task.key}' is owned by '${task.owner}', which Auto did not select`,
      );
    }
  }
  const plan = { team: selected.team, tasks: rawPlan.tasks };
  if (rawPlan.classification !== undefined) plan.classification = rawPlan.classification;
  return plan;
}

function buildPlanFromTeamRun(teamRun, workflowTasks = []) {
  const members = teamRun.members.map((member) => {
    const planned = {
      name: member.key,
      agentName: member.agentName,
      model: toRequestModel(member.model),
      definition: member.definition,
      role: member.role === 'qa-review' ? 'qa-review' : 'specialist',
    };
    if (member.parameters !== undefined) planned.parameters = member.parameters;
    if (member.prompt !== undefined) planned.prompt = member.prompt;
    return planned;
  });
  const plan = {
    team: {
      name: teamRun.team.name,
      members,
    },
    tasks: workflowTasks,
  };
  if (teamRun.team.description !== undefined) plan.team.description = teamRun.team.description;
  return plan;
}

// ============== actors + events ==============

const actorId = (kind, teamRunId, suffix) =>
  suffix === undefined ? `${kind}-${teamRunId}` : `${kind}-${teamRunId}-${suffix}`;

/**
 * One visible actor record. The supervisor reuses this for the Watcher so the
 * actor identity/shape cannot drift between the controller and the Watcher.
 */
export function buildWorkspaceActor({ kind, name, status, teamRunId, updatedAt, sessionId, definition, suffix }) {
  const payload = {
    version: 1,
    actorId: actorId(kind, teamRunId, suffix),
    teamRunId,
    kind,
    name,
    status,
    updatedAt,
  };
  if (sessionId !== undefined) payload.sessionId = sessionId;
  if (isPlainObject(definition)) {
    payload.definitionSnapshotId = definition.snapshotId;
    payload.definitionSnapshotHash = definition.contentHash;
  }
  return WorkspaceActorSchema.parse(payload);
}

function actor(kind, name, status, teamRunId, updatedAt, extra = {}) {
  return buildWorkspaceActor({ kind, name, status, teamRunId, updatedAt, ...extra });
}

function buildActors(input) {
  const { teamRunId, plan, leadSessionId, runtimeState, updatedAt } = input;
  const actors = [
    actor('team-lead', input.leadName, 'running', teamRunId, updatedAt, {
      sessionId: leadSessionId,
      definition: input.leadDefinition,
    }),
    actor('ai-hr', 'ai-hr', 'idle', teamRunId, updatedAt),
    actor('watcher', 'watcher', 'idle', teamRunId, updatedAt),
  ];

  const membersByName = new Map();
  if (runtimeState !== null) {
    for (const member of runtimeState.members) membersByName.set(member.name, member);
  }

  let qaEmitted = false;
  if (plan !== null) {
    for (const planned of plan.team.members) {
      const runtimeMember = membersByName.get(planned.name);
      const status = runtimeMember === undefined
        ? 'waiting'
        : mapTeamMemberStatusToWorkspaceActorStatus(runtimeMember.status);
      const kind = planned.role === 'qa-review' ? 'qa-review' : 'specialist';
      if (kind === 'qa-review') qaEmitted = true;
      const actorExtra = { definition: planned.definition, suffix: planned.name };
      if (runtimeMember?.sessionId !== undefined) actorExtra.sessionId = runtimeMember.sessionId;
      actors.push(actor(kind, planned.name, status, teamRunId, updatedAt, actorExtra));
    }
  } else if (runtimeState !== null) {
    for (const member of runtimeState.members) {
      const actorExtra = { suffix: member.name };
      if (member.sessionId !== undefined) actorExtra.sessionId = member.sessionId;
      actors.push(actor('specialist', member.name, mapTeamMemberStatusToWorkspaceActorStatus(member.status), teamRunId, updatedAt, actorExtra));
    }
  }

  if (!qaEmitted) {
    actors.push(actor('qa-review', 'qa-review', 'idle', teamRunId, updatedAt));
  }

  return actors;
}

const buildTaskCapView = (tasks, maxParallelMembers) => {
  const projection = projectTaskCapState(tasks, { maxSlots: maxParallelMembers });
  return {
    cap: {
      maxParallelMembers,
      active: projection.running.length,
      availableSlots: projection.availableSlots,
      capReached: projection.capReached,
    },
    taskStates: {
      running: projection.running,
      queued: projection.queued,
      blocked: projection.blocked,
      completed: projection.completed,
      deleted: projection.deleted,
    },
  };
};

// ============== task admission ==============

/**
 * Claim the ready frontier of one run's task graph. Selection is the team-core
 * `selectReadyTasks` contract (dependencies, slots, write scope); this loop
 * only performs the atomic claim and records the attempt/child session in the
 * same task-file write. It is not a second scheduler: blocked or intersected
 * tasks stay pending for the next call.
 */
export async function admitReadyTasks(input) {
  const teamRunId = asNonEmptyString(input.teamRunId);
  if (teamRunId === null) throw invalidRequest('teamRunId is required for admission');
  if (!isPlainObject(input.config)) throw invalidRequest('team tasklist config is required for admission');

  const maxSlots = input.maxSlots ?? input.config.max_parallel_members;
  const childSessionIdByOwner = input.childSessionIdByOwner instanceof Map
    ? input.childSessionIdByOwner
    : new Map();
  const context = { teamRunId, config: input.config };
  const tasks = await listTeamTasks(context);
  const ready = selectReadyTasks(tasks, { maxSlots });
  const eligibleOwners = input.eligibleOwners instanceof Set ? input.eligibleOwners : null;
  const claimed = [];
  const skipped = [];

  for (const task of ready) {
    const owner = asNonEmptyString(task.owner);
    if (owner === null) {
      skipped.push({ taskId: task.id, reason: 'unowned' });
      continue;
    }
    if (eligibleOwners !== null && !eligibleOwners.has(owner)) {
      skipped.push({ taskId: task.id, reason: 'owner_unavailable' });
      continue;
    }

    const metadata = buildTaskClaimMetadata(task, owner, childSessionIdByOwner.get(owner));
    try {
      claimed.push(await claimTeamTask(context, task.id, owner, { metadata }));
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'claim_failed';
      if (reason === 'AlreadyClaimedError' || reason === 'BlockedByError') {
        skipped.push({ taskId: task.id, reason });
        continue;
      }
      throw error;
    }
  }

  const admittedTasks = await listTeamTasks(context);
  const view = buildTaskCapView(admittedTasks, maxSlots);
  return { claimed, skipped, cap: view.cap, taskStates: view.taskStates };
}

// ============== controller ==============

const isEnoent = (error) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

const readSession = async (client, sessionID) => {
  let session;
  try {
    session = await client.session.get({ sessionID });
  } catch {
    session = null;
  }
  if (!isPlainObject(session) || asNonEmptyString(session.id) !== sessionID) {
    throw new WorkspaceControllerError(
      WORKSPACE_CONTROLLER_ERROR_CODES.anchorUnresolved,
      `the anchor session ${sessionID} could not be resolved`,
      { sessionID },
    );
  }
  return session;
};

const writeRunAnchor = async (client, sessionID, anchor) => {
  const session = await readSession(client, sessionID);
  const metadata = isPlainObject(session.metadata) ? session.metadata : {};
  const merged = mergeMetadataPatch(metadata, workspaceRunAnchorPatch(anchor));
  await client.session.update({ sessionID, metadata: merged });
};

const attachCause = (controllerError, cause) => {
  controllerError.cause = cause;
  return controllerError;
};

/**
 * @param {object} deps
 * @param {string} deps.stateDir team-core state root; runs live under `<stateDir>/teams`.
 * @param {string} deps.workspaceDirectory directory-scoped anchor/workspace root.
 * @param {Function} deps.openCodeSessionClient server's directory-scoped client factory.
 * @param {object} deps.teamHostClient native team adapter host client (cancel/rollback surface).
 * @param {object} [deps.workflowRegistry] workspace workflow registry; required
 *   before a team run that selects a workflow.
 * @param {object} [deps.agentLibrary] Agent Library used by Auto selection when
 *   no built-in pack matches; omitted Auto is a named error, not a solo run.
 * @param {object} [deps.aiHr] AI HR discovery service used by Auto selection.
 * @param {Function} deps.planner async `{goal, lead, runKey, teamRunId}` -> plan.
 * @param {object} deps.ports `{isKnownAgent, isCategoryResolvable}` vocabulary ports.
 * @param {Function} [deps.emitEvent] existing global UI event broadcaster.
 * @param {Function} [deps.readWorkspaceMcpConfigs] task-11 MCP resolver override.
 * @param {object} [deps.bounds] team bounds override.
 * @param {Function} [deps.now] clock injection.
 * @param {object|false} [deps.isolation] baseline/sandbox/integration service override.
 *   Omit for the real service; pass `false` to disable isolation explicitly.
 */
export function createWorkspaceController(deps = {}) {
  const stateDir = asNonEmptyString(deps.stateDir);
  const workspaceDirectory = asNonEmptyString(deps.workspaceDirectory);
  if (stateDir === null) throw invalidRequest('stateDir is required');
  if (workspaceDirectory === null) throw invalidRequest('workspaceDirectory is required');
  if (!isFunctionValue(deps.openCodeSessionClient)) throw invalidRequest('openCodeSessionClient is required');
  if (!isPlainObject(deps.teamHostClient)) throw invalidRequest('teamHostClient is required');
  if (!isFunctionValue(deps.planner)) throw invalidRequest('planner is required');
  if (!isPlainObject(deps.ports) || !isFunctionValue(deps.ports.isKnownAgent) || !isFunctionValue(deps.ports.isCategoryResolvable)) {
    throw invalidRequest('ports with isKnownAgent and isCategoryResolvable are required');
  }

  const emitEvent = isFunctionValue(deps.emitEvent) ? deps.emitEvent : () => undefined;
  const now = isFunctionValue(deps.now) ? deps.now : Date.now;
  const configBundle = resolveTeamRuntimeConfig(stateDir, deps.bounds);
  // Optional accounting service (usage.js): the run-menu canContinue gate
  // stops a run at its next member admission when the persisted caps are
  // exceeded. Without it the caps stay recorded but unenforced.
  const usageService = deps.usageService ?? null;
  const inFlight = new Map();
  const isolation = deps.isolation === false
    ? null
    : (isPlainObject(deps.isolation)
      ? deps.isolation
      : Object.freeze({ declareWorkspaceBaseline, prepareWorkspaceIsolation, integrateWorkspaceChanges }));

  const wrappedClientInput = {
    workspaceDirectory,
    openCodeSessionClient: deps.openCodeSessionClient,
  };
  if (deps.readWorkspaceMcpConfigs !== undefined) {
    wrappedClientInput.readConfigs = deps.readWorkspaceMcpConfigs;
  }
  const wrappedClient = createSharedEnvironmentSessionClient(wrappedClientInput);
  const emit = (payload, sink) => {
    try {
      emitEvent(payload, { directory: workspaceDirectory });
    } catch (error) {
      sink.push(`event emission failed: ${errorMessage(error)}`);
    }
  };

  const emitRun = (teamRunId, runtimeStatus, goalId, sink) => {
    const eventInput = {
      teamRunId,
      runtimeStatus,
      status: mapTeamRuntimeStatusToWorkspaceStatus(runtimeStatus),
      updatedAt: now(),
    };
    if (goalId !== undefined) eventInput.goalId = goalId;
    emit(buildWorkspaceRunEvent(eventInput, workspaceDirectory), sink);
  };

  const emitActors = (actors, sink) => {
    for (const entry of actors) emit(buildWorkspaceActorEvent(entry, workspaceDirectory), sink);
  };

  const emitTaskStates = (teamRunId, cap, taskStates, sink) => {
    emit(buildWorkspaceTaskSnapshotEvent({ teamRunId, cap, taskStates, updatedAt: now() }, workspaceDirectory), sink);
  };

  /**
   * One agent row per real session. Status is the same team-core projection as
   * the actor row; this event adds the model actually selected for the
   * instance, which the Agents view needs without a second fetch.
   */
  const emitAgents = (input, sink) => {
    const { teamRunId, plan, runtimeState, models, updatedAt } = input;
    const runtimeByName = new Map();
    if (runtimeState !== null && runtimeState !== undefined) {
      for (const member of runtimeState.members) runtimeByName.set(member.name, member);
    }
    emit(buildWorkspaceAgentEvent({
      teamRunId,
      agent: {
        instanceKey: 'lead',
        name: input.leadName,
        kind: 'team-lead',
        status: 'running',
        model: input.leadModel,
        sessionId: input.leadSessionId,
        definitionSnapshotId: input.leadDefinition?.snapshotId,
        definitionSnapshotHash: input.leadDefinition?.contentHash,
        updatedAt,
      },
    }, workspaceDirectory), sink);
    for (const member of plan?.team.members ?? []) {
      const runtimeMember = runtimeByName.get(member.name);
      emit(buildWorkspaceAgentEvent({
        teamRunId,
        agent: {
          instanceKey: member.name,
          name: member.name,
          kind: member.role === 'qa-review' ? 'qa-review' : 'specialist',
          status: mapTeamMemberStatusToWorkspaceActorStatus(runtimeMember?.status ?? 'pending'),
          model: models?.[member.name] ?? member.model,
          sessionId: runtimeMember?.sessionId,
          definitionSnapshotId: member.definition?.snapshotId,
          definitionSnapshotHash: member.definition?.contentHash,
          updatedAt,
        },
      }, workspaceDirectory), sink);
    }
  };

  const existingResult = async (teamRunId, anchorSessionId) => {
    let runtimeState;
    try {
      runtimeState = await loadRuntimeState(teamRunId, configBundle.config);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }

    let sidecar;
    try {
      sidecar = await loadWorkspaceMetadata(teamRunId, configBundle.config);
    } catch (error) {
      throw attachCause(
        new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.runCorrupt,
          `workspace run ${teamRunId} has no readable sidecar`,
        ),
        error,
      );
    }

    const tasks = await listTeamTasks({ teamRunId, config: configBundle.config });
    const taskView = buildTaskCapView(
      tasks,
      sidecar.caps?.maxParallelMembers ?? configBundle.bounds.maxParallelMembers,
    );
    const updatedAt = now();
    const actors = buildActors({
      teamRunId,
      plan: null,
      leadName: 'team-lead',
      leadSessionId: runtimeState.leadSessionId,
      leadDefinition: null,
      runtimeState,
      updatedAt,
    });

    const result = {
      teamRunId,
      runtimeStatus: runtimeState.status,
      status: mapTeamRuntimeStatusToWorkspaceStatus(runtimeState.status),
      anchorSessionId,
      leadSessionId: runtimeState.leadSessionId,
      sidecar: { revision: sidecar.revision, createdAt: sidecar.createdAt },
      selection: sidecar.selection ?? null,
      caps: sidecar.caps,
      cap: { maxMembers: configBundle.bounds.maxMembers, ...taskView.cap },
      taskStates: taskView.taskStates,
      taskIds: tasks.map((task) => task.id),
      baselineId: sidecar.baselineId,
      integrationCandidateId: sidecar.integrationCandidateId,
      members: runtimeState.members.map((member) => {
        const projected = {
          name: member.name,
          role: 'specialist',
          status: member.status,
        };
        if (member.sessionId !== undefined) projected.sessionId = member.sessionId;
        if (member.worktreePath !== undefined) projected.worktreePath = member.worktreePath;
        return projected;
      }),
      actors,
      warnings: [],
      messagingGaps: [],
      existing: true,
    };
    return result;
  };

  const failCreatedRun = async (teamRunId, anchorClient, anchorSessionId, sink) => {
    const failures = [];
    let runtimeState;
    try {
      runtimeState = await loadRuntimeState(teamRunId, configBundle.config);
    } catch (error) {
      return { warnings: [`failed-run state could not be read: ${errorMessage(error)}`] };
    }

    if (runtimeState.status === 'creating') {
      try {
        runtimeState = await transitionRuntimeState(
          teamRunId,
          (state) => ({ ...state, status: 'failed' }),
          configBundle.config,
        );
      } catch (error) {
        failures.push(`creating -> failed transition failed: ${errorMessage(error)}`);
      }
    }

    try {
      await writeRunAnchor(anchorClient, anchorSessionId, buildWorkspaceRunAnchor(runtimeState, now()));
    } catch (error) {
      failures.push(`failed-run anchor update failed: ${errorMessage(error)}`);
    }

    emitRun(teamRunId, runtimeState.status, undefined, sink);
    return { warnings: failures };
  };

  const start = async (rawRequest) => {
    const request = invalidInput(
      StartRequestSchema,
      rawRequest,
      WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest,
      'workspace start request',
    );
    const runKey = deriveWorkspaceRunKey(request);
    const teamRunId = deriveWorkspaceRunId(runKey);

    const running = inFlight.get(teamRunId);
    if (running !== undefined) return running;

    const operation = performStart(request, runKey, teamRunId).finally(() => {
      inFlight.delete(teamRunId);
    });
    inFlight.set(teamRunId, operation);
    return operation;
  };

  const resolveAutoTeam = async (goal) => {
    try {
      return await selectWorkspaceTeam({
        goal,
        teamRegistry: deps.teamRegistry,
        agentLibrary: deps.agentLibrary,
        aiHr: deps.aiHr,
        now,
      });
    } catch (error) {
      if (error instanceof WorkspaceControllerError) throw error;
      if (error instanceof AutoTeamSelectionError && error.code === AUTO_SELECTION_ERROR_CODES.conversational) {
        throw attachCause(
          new WorkspaceControllerError(
            WORKSPACE_CONTROLLER_ERROR_CODES.conversationalInput,
            error.message,
            { selectionCode: error.code },
          ),
          error,
        );
      }
      if (error instanceof AutoTeamSelectionError) {
        throw attachCause(
          new WorkspaceControllerError(
            WORKSPACE_CONTROLLER_ERROR_CODES.autoSelectionFailed,
            error.message,
            { selectionCode: error.code, ...(error.details ?? {}) },
          ),
          error,
        );
      }
      throw attachCause(
        new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.autoSelectionFailed,
          `Auto team selection failed: ${errorMessage(error)}`,
        ),
        error,
      );
    }
  };

  const resolveTeamRunSelection = async (selection) => {
    const registry = deps.teamRegistry;
    if (!isPlainObject(registry) || !isFunctionValue(registry.resolveRunTeam)) {
      throw invalidRequest('a workspace team registry is required to start a team run');
    }
    try {
      return await registry.resolveRunTeam(selection);
    } catch (error) {
      if (error instanceof WorkspaceControllerError) throw error;
      throw attachCause(
        new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest,
          `the workspace team could not be resolved: ${errorMessage(error)}`,
        ),
        error,
      );
    }
  };

  const resolveTeamWorkflow = async (teamRun) => {
    if (teamRun.workflow === undefined) return null;
    const registry = deps.workflowRegistry;
    if (!isPlainObject(registry) || !isFunctionValue(registry.resolveRunWorkflow)) {
      throw invalidRequest('a workspace workflow registry is required to start a team run');
    }
    try {
      return await registry.resolveRunWorkflow({
        workflowId: teamRun.workflow.definitionId,
        definitionVersion: teamRun.workflow.definitionVersion,
      });
    } catch (error) {
      if (error instanceof WorkspaceControllerError) throw error;
      throw attachCause(
        new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.invalidRequest,
          `the workspace workflow could not be resolved: ${errorMessage(error)}`,
        ),
        error,
      );
    }
  };

  const resolveTeamBounds = (teamRun) => {
    const maxMembers = Math.min(teamRun.bounds.maxMembers, configBundle.bounds.maxMembers);
    const maxParallelMembers = Math.max(
      1,
      Math.min(teamRun.bounds.maxParallelMembers, configBundle.bounds.maxParallelMembers, maxMembers),
    );
    const maxWallClockMinutes = Math.min(teamRun.bounds.maxWallClockMinutes, configBundle.bounds.maxWallClockMinutes);
    if (teamRun.members.length < 1) {
      throw invalidRequest('the workspace team has no specialist members to run');
    }
    if (teamRun.members.length > maxMembers) {
      throw invalidRequest(
        `the workspace team declares ${teamRun.members.length} specialists, over the configured ${maxMembers} member cap`,
      );
    }
    return { maxMembers, maxParallelMembers, maxWallClockMinutes };
  };

  const performStart = async (request, runKey, teamRunId) => {
    const runWarnings = [];

    const existing = await existingResult(teamRunId, request.anchorSessionId);
    if (existing !== null) return existing;

    const anchorClient = await wrappedClient({ directory: workspaceDirectory });
    const anchorSession = await readSession(anchorClient, request.anchorSessionId);
    const anchor = readWorkspaceRunAnchor(anchorSession.metadata);
    if (anchor !== null) {
      throw new WorkspaceControllerError(
        WORKSPACE_CONTROLLER_ERROR_CODES.anchorAlreadyHasRun,
        `the anchor session already points at workspace run ${anchor.teamRunId}`,
      );
    }

    const autoRequested = request.team === undefined && request.lead === undefined;
    const runModel = parseRunModel(request.model, 'model')
      ?? parseRunModel(request.workspace?.defaultModel, 'workspace default model');
    let teamRun = null;
    let autoSelection = null;
    if (request.team !== undefined) {
      teamRun = await resolveTeamRunSelection(request.team);
    } else if (autoRequested) {
      const selected = await resolveAutoTeam(request.goal);
      teamRun = selected.teamRun;
      autoSelection = selected.selection;
    }
    let selectionRecord = autoSelection;
    if (teamRun !== null && selectionRecord === null) {
      selectionRecord = buildWorkspaceSelection({
        mode: 'explicit',
        source: 'user-team',
        reason: `User selected the '${teamRun.team.name}' team.`,
        teamId: teamRun.team.id,
        teamSnapshotId: teamRun.team.currentSnapshotId,
        packs: [teamRun.team.name],
        matchedSignals: [],
        leader: teamRun.lead,
        members: teamRun.members,
        now,
      });
    }
    if (teamRun !== null && runModel !== null) applyRunModelOverride(teamRun, runModel);
    const shapePlan = teamRun !== null && autoSelection !== null
      ? resolveShapePlan({ teamRun, goal: request.goal })
      : null;
    if (shapePlan !== null) {
      teamRun = shapePlan.teamRun;
      selectionRecord = buildWorkspaceSelection({
        mode: autoSelection.mode,
        source: autoSelection.source,
        reason: `${autoSelection.reason} Shaped '${shapePlan.shape.kind}': ${shapePlan.shape.reason}`,
        teamId: teamRun.team.id,
        packs: [...(autoSelection.packs ?? [])],
        matchedSignals: [...(autoSelection.matchedSignals ?? [])],
        leader: teamRun.lead,
        members: teamRun.members,
        now,
        ...(autoSelection.teamSnapshotId !== undefined ? { teamSnapshotId: autoSelection.teamSnapshotId } : {}),
      });
    }
    // Resolve the exact workflow version and its routing before a session is
    // created, so a cycle, unknown stage or over-cap graph creates nothing.
    const workflowRun = teamRun === null ? null : await resolveTeamWorkflow(teamRun);
    const workflowTasks = workflowRun === null ? [] : buildWorkflowTaskPlans(workflowRun, teamRun);
    const leadBinding = teamRun === null ? request.lead : teamRun.lead;
    if (leadBinding === undefined) {
      throw invalidRequest('a lead binding or a workspace team is required');
    }
    const requestedParallelMembers = request.caps?.maxParallelMembers;
    const applyStartBounds = (bounds) => {
      if (requestedParallelMembers === undefined) return bounds;
      return {
        ...bounds,
        maxParallelMembers: Math.max(1, Math.min(bounds.maxParallelMembers, requestedParallelMembers)),
      };
    };
    const teamBounds = teamRun === null ? null : applyStartBounds(resolveTeamBounds(teamRun));
    const activeBounds = teamBounds ?? applyStartBounds(configBundle.bounds);
    const activeBundle = resolveTeamRuntimeConfig(stateDir, activeBounds);
    const leadTitle = teamRun === null
      ? `workspace Team Lead: ${request.goal.id ?? 'goal'}`
      : `workspace Team Lead: ${teamRun.team.name}`;
    let priorRunsBlock = '';
    if (teamRun !== null) {
      try {
        const priorRuns = await collectPriorRuns({
          stateDir,
          directory: workspaceDirectory,
          excludeTeamRunId: teamRunId,
        });
        priorRunsBlock = formatPriorRunsBlock(priorRuns);
        if (priorRuns.skipped > 0) {
          runWarnings.push(`${priorRuns.skipped} prior run sidecar(s) were unreadable and left out of the brief`);
        }
      } catch {
        runWarnings.push('the prior-runs brief could not be read; the lead starts without it');
      }
    }
    let leadPrompt = teamRun === null
      ? [
        `You are the visible Team Lead for this workspace goal: ${request.goal.objective}`,
        'Classify the goal, choose the smallest team that can complete it, and define the tasks with owners and acceptance criteria.',
        'The controller validates and materializes your plan; reply with the structured plan it requested.',
      ].join('\n\n')
      : [
        `You are the visible Team Lead for workspace team '${teamRun.team.name}': ${request.goal.objective}`,
        'Coordinate the ordered team members. The controller has materialized the team from its pinned definitions; reply with the structured plan requested for any additional tasks.',
      ].join('\n\n');
    if (priorRunsBlock !== '') {
      leadPrompt = `${leadPrompt}\n\n${priorRunsBlock}`;
    }

    const leadInput = {
      openCodeSessionClient: wrappedClient,
      workspaceDirectory,
      parent: { sessionID: request.anchorSessionId },
      title: leadTitle,
      agent: leadBinding.agentName,
      model: toFactoryModel(leadBinding.model),
      definition: leadBinding.definition,
      run: { workspaceGoalKey: runKey, teamRunId },
      prompt: leadPrompt,
    };
    if (leadBinding.parameters !== undefined) leadInput.parameters = leadBinding.parameters;
    if (leadBinding.fallbackModel !== undefined) {
      leadInput.fallbackModel = toFactoryModel(leadBinding.fallbackModel);
    }
    const lead = await createWorkspaceSession(leadInput);

    let plan;
    let orderedTasks;
    const needsPlanner = teamRun === null || (autoSelection !== null && teamRun.workflow === undefined);
    if (needsPlanner) {
      const plannerInput = {
        goal: request.goal,
        anchorSessionId: request.anchorSessionId,
        teamRunId,
        runKey,
        lead: {
          sessionID: lead.sessionID,
          agent: lead.selectionAgent,
          model: lead.selectionModel,
        },
      };
      if (teamRun !== null) {
        plannerInput.team = {
          name: teamRun.team.name,
          leader: teamRun.lead.key,
          members: teamRun.members.map((member) => ({
            key: member.key,
            agentName: member.agentName,
            role: member.role,
          })),
        };
      }
      let rawPlan;
      if (shapePlan !== null) {
        rawPlan = shapePlan.rawPlan;
      } else {
      try {
        rawPlan = await deps.planner(plannerInput);
      } catch (error) {
        if (error instanceof WorkspaceControllerError) throw error;
        if (error?.code === WORKSPACE_CONTROLLER_ERROR_CODES.plannerUnavailable) {
          throw attachCause(
            new WorkspaceControllerError(
              WORKSPACE_CONTROLLER_ERROR_CODES.plannerUnavailable,
              error.message ?? 'no workspace planner is available for this request',
            ),
            error,
          );
        }
        throw attachCause(
          new WorkspaceControllerError(
            WORKSPACE_CONTROLLER_ERROR_CODES.plannerFailed,
            'the workspace planner failed before a plan was produced',
          ),
          error,
        );
      }
      }

      const parsedPlan = invalidInput(
        PlanSchema,
        rawPlan,
        WORKSPACE_CONTROLLER_ERROR_CODES.invalidPlan,
        'workspace plan',
      );
      let planPorts = deps.ports;
      if (autoSelection !== null) {
        plan = bindPlannerPlanToSelection(parsedPlan, teamRun);
        planPorts = {
          isKnownAgent: (agentName) => teamRun.agentNames.includes(agentName),
          isCategoryResolvable: () => false,
        };
      } else {
        plan = parsedPlan;
        selectionRecord = buildWorkspaceSelection({
          mode: 'explicit',
          source: 'planner',
          reason: 'The caller supplied the Team Lead binding; the planner selected the members.',
          teamId: parsedPlan.team.name,
          packs: [],
          matchedSignals: [],
          leader: { key: LEAD_SENTINEL, ...request.lead },
          members: parsedPlan.team.members,
          now,
        });
      }
      orderedTasks = validatePlan(plan, {
        ports: planPorts,
        maxMembers: configBundle.bounds.maxMembers,
        maxTasks: request.caps?.maxTasks ?? Number.MAX_SAFE_INTEGER,
      });
      applyTierModels(plan, request.workspace?.modelTiers);
    } else {
      plan = invalidInput(
        PlanSchema,
        buildPlanFromTeamRun(teamRun, workflowTasks),
        WORKSPACE_CONTROLLER_ERROR_CODES.invalidPlan,
        'workspace team plan',
      );
      orderedTasks = plan.tasks;
    }
    let spec = buildTeamSpec(plan);

    await ensureBaseDirs(activeBundle.baseDir);

    let runtimeState;
    try {
      runtimeState = await createRuntimeState(
        spec,
        lead.sessionID,
        'user',
        activeBundle.config,
        teamRunId,
      );
    } catch (error) {
      if (error instanceof RuntimeStateError && error.code === 'runtime_state_exists') {
        const raced = await existingResult(teamRunId, request.anchorSessionId);
        if (raced !== null) return raced;
      }
      throw error;
    }

    let sidecar;
    try {
      const caps = {
        ...(request.caps ?? {}),
        maxMembers: activeBundle.bounds.maxMembers,
        maxParallelMembers: activeBundle.bounds.maxParallelMembers,
      };
      if (teamBounds !== null) caps.maxWallClockMinutes = activeBundle.bounds.maxWallClockMinutes;
      if (workflowRun !== null) {
        caps.maxTasks = request.caps?.maxTasks === undefined
          ? workflowRun.maxFanOut
          : Math.min(request.caps.maxTasks, workflowRun.maxFanOut);
      }
      const sidecarDefinitions = teamRun === null
        ? { teamId: plan.team.name }
        : { ...(teamRun.sidecarDefinitions ?? {}) };
      if (teamRun !== null && teamRun.workflow !== undefined) {
        sidecarDefinitions.workflowId = teamRun.workflow.definitionId;
        if (workflowRun !== null) {
          sidecarDefinitions.workflowVersion = workflowRun.workflow.definitionVersion;
          sidecarDefinitions.workflowSnapshotId = workflowRun.snapshot.snapshotId;
          sidecarDefinitions.workflowSnapshotHash = workflowRun.snapshot.snapshotHash;
        }
      }
      const sidecarInput = {
        goal: { objective: request.goal.objective, strategy: 'workspace' },
        definitions: sidecarDefinitions,
        caps,
      };
      if (selectionRecord !== null) sidecarInput.selection = selectionRecord;
      if (request.start !== undefined) sidecarInput.start = request.start;
      sidecar = await createWorkspaceMetadata(teamRunId, sidecarInput, activeBundle.config);
      await writeRunAnchor(anchorClient, request.anchorSessionId, buildWorkspaceRunAnchor(runtimeState, now()));
    } catch (error) {
      const settled = await failCreatedRun(teamRunId, anchorClient, request.anchorSessionId, runWarnings);
      throw attachCause(
        new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.startFailed,
          `workspace planning could not be persisted: ${errorMessage(error)}`,
          { phase: 'planning', warnings: [...runWarnings, ...settled.warnings] },
        ),
        error,
      );
    }

    // The run sidecar names the pinned agent snapshots. Persist the same
    // immutable task-7 records the supervisor restores on resume, so recovery
    // never depends on a record no production path wrote. A controller used
    // without a library (legacy planner-only tests) keeps its old behavior.
    const pinnedBindings = [leadBinding, ...plan.team.members];
    const writtenSnapshotIds = new Set();
    if (isPlainObject(deps.agentLibrary)
      && isFunctionValue(deps.agentLibrary.getDefinition)
      && isFunctionValue(deps.agentLibrary.getSnapshot)) {
      try {
        for (const binding of pinnedBindings) {
          const snapshotId = asNonEmptyString(binding?.definition?.snapshotId);
          if (snapshotId === null || writtenSnapshotIds.has(snapshotId)) continue;
          const definition = await deps.agentLibrary.getDefinition(binding.agentName);
          const snapshot = await deps.agentLibrary.getSnapshot(definition.id, snapshotId);
          await writeWorkspaceRecord(teamRunId, 'agent_snapshot', {
            id: snapshotId,
            content: toAgentSnapshotRecordContent(snapshot),
          }, activeBundle.config);
          writtenSnapshotIds.add(snapshotId);
        }
      } catch (error) {
        const settled = await failCreatedRun(teamRunId, anchorClient, request.anchorSessionId, runWarnings);
        throw attachCause(
          new WorkspaceControllerError(
            WORKSPACE_CONTROLLER_ERROR_CODES.startFailed,
            `the pinned agent snapshots could not be persisted: ${errorMessage(error)}`,
            { phase: 'snapshots', warnings: [...runWarnings, ...settled.warnings] },
          ),
          error,
        );
      }
    }

    // Baseline and worker sandboxes come before any spawn. A Git checkout is
    // isolated; a non-Git workspace keeps the pre-isolation behavior because
    // there is no checkout a worker could be isolated from. A failed isolation
    // refuses the run instead of silently using the user's tree.
    let isolationState = null;
    let declaredBaseline = null;
    if (isolation !== null) {
      try {
        let baselineId = request.baselineId;
        if (baselineId === undefined) {
          declaredBaseline = await isolation.declareWorkspaceBaseline({
            teamRunId,
            config: activeBundle.config,
            workspaceDirectory,
          });
          baselineId = declaredBaseline.baselineId;
        }
        const workers = [...new Set(orderedTasks.map((task) => task.owner))].map((name) => ({ name }));
        const prepared = await isolation.prepareWorkspaceIsolation({
          teamRunId,
          config: activeBundle.config,
          workspaceDirectory,
          baselineId,
          workers,
        });
        for (const worker of prepared.workers) {
          const member = plan.team.members.find((candidate) => candidate.name === worker.name);
          if (member !== undefined) member.worktreePath = worker.worktreePath;
        }
        spec = buildTeamSpec(plan);
        isolationState = { baselineId: prepared.baselineId, workers: prepared.workers };
        for (const warning of prepared.warnings) runWarnings.push(warning.message);
      } catch (error) {
        if (isNotGitCheckout(error)) {
          isolationState = null;
        } else {
          const settled = await failCreatedRun(teamRunId, anchorClient, request.anchorSessionId, runWarnings);
          throw attachCause(
            new WorkspaceControllerError(
              WORKSPACE_CONTROLLER_ERROR_CODES.startFailed,
              `workspace isolation could not be prepared: ${errorMessage(error)}`,
              { phase: 'isolation', warnings: [...runWarnings, ...settled.warnings] },
            ),
            error,
          );
        }
      }
    }

    let sidecarView = { revision: sidecar.revision, createdAt: sidecar.createdAt };
    if (isolationState !== null) {
      emit(buildWorkspaceBaselineEvent({
        teamRunId,
        baselineId: isolationState.baselineId,
        mode: declaredBaseline?.mode,
        contentRevision: declaredBaseline?.contentRevision,
        baseCommit: declaredBaseline?.baseCommit,
        dirty: declaredBaseline?.dirty,
        status: 'ready',
        workerCount: isolationState.workers.length,
        updatedAt: now(),
      }, workspaceDirectory), runWarnings);
      try {
        const currentSidecar = await loadWorkspaceMetadata(teamRunId, configBundle.config);
        sidecarView = { revision: currentSidecar.revision, createdAt: currentSidecar.createdAt };
      } catch (error) {
        runWarnings.push(`sidecar refresh after isolation failed: ${errorMessage(error)}`);
      }
    }

    emitRun(teamRunId, runtimeState.status, request.goal.id, runWarnings);
    emitActors(buildActors({
      teamRunId,
      plan,
      leadName: leadBinding.agentName,
      leadSessionId: lead.sessionID,
      leadDefinition: leadBinding.definition,
      runtimeState,
      updatedAt: now(),
    }), runWarnings);
    emitAgents({
      teamRunId,
      plan,
      runtimeState,
      models: null,
      leadName: leadBinding.agentName,
      leadSessionId: lead.sessionID,
      leadModel: toAdapterModel(leadBinding.model),
      leadDefinition: leadBinding.definition,
      updatedAt: now(),
    }, runWarnings);

    const plannedByName = new Map(plan.team.members.map((member) => [member.name, member]));
    const taskContext = { teamRunId, config: activeBundle.config };
    const graphInputs = orderedTasks.map((task) => {
      const member = plannedByName.get(task.owner);
      if (member === undefined) {
        throw invalidPlan(`task '${task.key}' is owned by unknown member '${task.owner}'`);
      }

      const metadata = {
        taskKey: task.key,
        instanceKey: member.name,
        definitionId: member.agentName,
        definitionSnapshotId: member.definition.snapshotId,
        definitionSnapshotHash: member.definition.contentHash,
        acceptanceCriteria: task.acceptanceCriteria,
        artifactNamespace: task.artifactNamespace ?? `${teamRunId}/${task.key}`,
        writeScope: task.writeScope,
      };
      if (task.workflow !== undefined) metadata.workflow = task.workflow;
      const baselineId = task.baselineId ?? isolationState?.baselineId ?? request.baselineId;
      if (baselineId !== undefined) metadata.baselineId = baselineId;
      const integrationCandidateId = task.integrationCandidateId ?? request.integrationCandidateId;
      if (integrationCandidateId !== undefined) metadata.integrationCandidateId = integrationCandidateId;

      const graphInput = {
        id: task.key,
        subject: task.subject,
        description: task.description,
        owner: task.owner,
        blocks: task.blocks,
        blockedBy: task.blockedBy,
        metadata,
      };
      if (task.activeForm !== undefined) graphInput.activeForm = task.activeForm;
      return graphInput;
    });

    let graph;
    const graphMaxTasks = workflowRun === null
      ? request.caps?.maxTasks
      : Math.min(request.caps?.maxTasks ?? workflowRun.maxFanOut, workflowRun.maxFanOut);
    try {
      graph = await createTeamTaskGraph(taskContext, graphInputs, { maxTasks: graphMaxTasks });
    } catch (error) {
      const settled = await failCreatedRun(teamRunId, anchorClient, request.anchorSessionId, runWarnings);
      throw attachCause(
        new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.startFailed,
          `the plan could not be materialized on the tasklist: ${errorMessage(error)}`,
          { phase: 'tasks', warnings: [...runWarnings, ...settled.warnings] },
        ),
        error,
      );
    }
    const createdTaskIds = graph.tasks.map((task) => task.id);

    const models = {};
    for (const member of plan.team.members) {
      models[member.name] = toAdapterModel(member.model);
    }

    let capStopReason = null;
    const starter = async (memberRequest) => {
      if (usageService !== null) {
        const admission = await usageService.canContinue(teamRunId);
        if (!admission.allowed) {
          // The engine boundary rewraps member-create failures, so the verdict
          // travels in this closure, not on the error instance.
          capStopReason = admission.reason;
          try {
            const failedState = await transitionRuntimeState(
              teamRunId,
              (state) => ({ ...state, status: 'failed' }),
              activeBundle.config,
            );
            emitRun(teamRunId, failedState.status, request.goal.id, runWarnings);
          } catch {
            runWarnings.push('the cap-exceeded run transition failed; the run stays in its current status');
          }
          throw new WorkspaceControllerError(
            WORKSPACE_CONTROLLER_ERROR_CODES.capExceeded,
            admission.reason,
          );
        }
      }
      const planned = plannedByName.get(memberRequest.memberName);
      if (planned === undefined) {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.invalidPlan,
          `the team adapter asked for an unplanned member: ${memberRequest.memberName}`,
        );
      }
      const memberInput = {
        openCodeSessionClient: wrappedClient,
        workspaceDirectory,
        parent: { sessionID: memberRequest.parentSessionId },
        title: memberRequest.title,
        agent: planned.agentName,
        model: toFactoryModel(planned.model),
        definition: planned.definition,
        run: { teamRunId: memberRequest.teamRunId },
        task: { taskID: memberRequest.memberName },
        prompt: planned.prompt ?? memberRequest.prompt,
      };
      if (memberRequest.worktreeDirectory !== undefined) {
        memberInput.worktreeDirectory = memberRequest.worktreeDirectory;
      }
      if (planned.parameters !== undefined) memberInput.parameters = planned.parameters;
      if (planned.fallbackModel !== undefined) {
        memberInput.fallbackModel = toFactoryModel(planned.fallbackModel);
      }
      const created = await createWorkspaceSession(memberInput);
      return { sessionId: created.sessionID };
    };

    let created;
    try {
      created = await createTeam({
        spec,
        source: 'inline',
        ports: teamRun === null
          ? deps.ports
          : {
            isKnownAgent: (agentName) => teamRun.agentNames.includes(agentName),
            isCategoryResolvable: () => false,
          },
        parentSessionId: lead.sessionID,
        directory: workspaceDirectory,
        stateDir,
        client: deps.teamHostClient,
        createAndStartMember: starter,
        bounds: activeBundle.bounds,
        models,
        runtimeState,
      });
    } catch (error) {
      const settled = await failCreatedRun(teamRunId, anchorClient, request.anchorSessionId, runWarnings);
      // A cap stop is a named domain verdict, not a broken start: keep its
      // code so the route maps it to 409 and the composer shows the reason.
      throw attachCause(
        new WorkspaceControllerError(
          capStopReason !== null ? WORKSPACE_CONTROLLER_ERROR_CODES.capExceeded : WORKSPACE_CONTROLLER_ERROR_CODES.startFailed,
          capStopReason !== null ? capStopReason : `the native team adapter could not start the run: ${errorMessage(error)}`,
          { phase: 'spawn', warnings: [...runWarnings, ...settled.warnings] },
        ),
        error,
      );
    }

    try {
      await writeRunAnchor(anchorClient, request.anchorSessionId, buildWorkspaceRunAnchor(created.runtimeState, now()));
    } catch (error) {
      runWarnings.push(`active-run anchor update failed: ${errorMessage(error)}`);
    }

    const childSessionIdByOwner = new Map();
    for (const member of created.runtimeState.members) {
      if (member.sessionId !== undefined) childSessionIdByOwner.set(member.name, member.sessionId);
    }
    let taskView;
    try {
      const admission = await admitReadyTasks({
        teamRunId,
        config: activeBundle.config,
        maxSlots: activeBundle.bounds.maxParallelMembers,
        childSessionIdByOwner,
      });
      taskView = {
        cap: { maxMembers: activeBundle.bounds.maxMembers, ...admission.cap },
        taskStates: admission.taskStates,
      };
    } catch (error) {
      runWarnings.push(`task admission failed: ${errorMessage(error)}`);
      const tasks = await listTeamTasks(taskContext).catch(() => []);
      const fallback = buildTaskCapView(tasks, activeBundle.bounds.maxParallelMembers);
      taskView = {
        cap: { maxMembers: activeBundle.bounds.maxMembers, ...fallback.cap },
        taskStates: fallback.taskStates,
      };
    }

    const updatedAt = now();
    const actors = buildActors({
      teamRunId,
      plan,
      leadName: leadBinding.agentName,
      leadSessionId: lead.sessionID,
      leadDefinition: leadBinding.definition,
      runtimeState: created.runtimeState,
      updatedAt,
    });
    emitRun(teamRunId, created.runtimeState.status, request.goal.id, runWarnings);
    emitActors(actors, runWarnings);
    emitAgents({
      teamRunId,
      plan,
      runtimeState: created.runtimeState,
      models,
      leadName: leadBinding.agentName,
      leadSessionId: lead.sessionID,
      leadModel: toAdapterModel(leadBinding.model),
      leadDefinition: leadBinding.definition,
      updatedAt,
    }, runWarnings);
    emitTaskStates(teamRunId, taskView.cap, taskView.taskStates, runWarnings);

    return {
      teamRunId,
      runtimeStatus: created.runtimeState.status,
      status: mapTeamRuntimeStatusToWorkspaceStatus(created.runtimeState.status),
      anchorSessionId: request.anchorSessionId,
      leadSessionId: lead.sessionID,
      sidecar: sidecarView,
      selection: selectionRecord,
      caps: sidecar.caps,
      cap: taskView.cap,
      taskStates: taskView.taskStates,
      taskIds: createdTaskIds,
      baselineId: isolationState?.baselineId ?? request.baselineId,
      members: created.runtimeState.members.map((member) => {
        const planned = plannedByName.get(member.name);
        const projected = {
          name: member.name,
          role: planned?.role ?? 'specialist',
          status: member.status,
        };
        if (member.sessionId !== undefined) projected.sessionId = member.sessionId;
        if (member.worktreePath !== undefined) projected.worktreePath = member.worktreePath;
        return projected;
      }),
      actors,
      warnings: [...runWarnings],
      // Named, not silent: a member started without OMO_TEAM_* must be visible
      // to the caller even when the host falls back to SDK prompt injection.
      messagingGaps: [...created.messagingGaps],
      existing: false,
    };
  };

  return Object.freeze({
    start,
    /**
     * Hire an existing library specialist into a running run. The supervisor
     * spawns a session for any member the state lists without one, so appending
     * the member is the whole hire; creating a brand-new agent stays outside
     * this path (it changes the team's shape and needs the owner's approval).
     */
    /** Library specialists a lead could still hire into this run. `team.roster`
     * shows them beside the current members so a hire can name its target. */
    hireCandidates: async ({ teamRunId } = {}) => {
      const id = asNonEmptyString(teamRunId);
      if (id === null) throw invalidRequest('teamRunId is required');
      if (!isPlainObject(deps.agentLibrary) || !isFunctionValue(deps.agentLibrary.listDefinitions)) return [];
      const state = await loadRuntimeState(id, configBundle.config);
      const taken = new Set(
        state.members
          .map((member) => asNonEmptyString(member.subagent_type))
          .filter((name) => name !== null),
      );
      const definitions = await deps.agentLibrary.listDefinitions();
      return (Array.isArray(definitions) ? definitions : [])
        .filter((definition) => isPlainObject(definition)
          && definition.lifecycle === 'active'
          && typeof definition.agentName === 'string'
          && definition.agentName.startsWith('workspace-')
          && !taken.has(definition.agentName))
        .map((definition) => ({
          agentName: definition.agentName,
          displayName: asNonEmptyString(definition.displayName) ?? definition.agentName,
        }))
        .slice(0, 40);
    },
    /** The run's tasklist as the engine holds it (deleted rows omitted). */
    listRunTasks: async ({ teamRunId } = {}) => {
      const id = asNonEmptyString(teamRunId);
      if (id === null) throw invalidRequest('teamRunId is required');
      const tasks = await listTasks(id, configBundle.config);
      return tasks
        .filter((task) => task.status !== 'deleted')
        .map((task) => ({
          id: task.id,
          subject: task.subject,
          status: task.status,
          owner: asNonEmptyString(task.owner),
          blocks: Array.isArray(task.blocks) ? task.blocks : [],
          blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy : [],
        }));
    },
    /**
     * The lead's mid-run re-plan. Only tasks nobody started are removable
     * (pending -> deleted), so a working member is never yanked; the new tasks
     * land in the same engine tasklist the run view already renders, which is
     * what makes the re-plan visible as a diff.
     */
    replanTasks: async ({ teamRunId, tasks, reason } = {}) => {
      const id = asNonEmptyString(teamRunId);
      if (id === null) throw invalidRequest('teamRunId is required');
      if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > 24) {
        throw invalidRequest('tasks must be 1-24 entries');
      }
      const state = await loadRuntimeState(id, configBundle.config);
      if (state.status !== 'active') {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.hireFailed,
          `run ${id} is ${state.status}, not active`,
        );
      }
      const existing = await listTasks(id, configBundle.config);
      const removed = [];
      for (const task of existing) {
        if (task.status !== 'pending') continue;
        await updateTaskStatus(id, task.id, 'deleted', 'team-lead', configBundle.config);
        removed.push(task.id);
      }
      const created = [];
      const stamp = Date.now();
      for (const [index, plan] of tasks.entries()) {
        const subject = asNonEmptyString(plan?.subject);
        if (subject === null) throw invalidRequest('every replanned task needs a subject');
        const description = asNonEmptyString(plan?.description) ?? subject;
        const task = await createTask(id, {
          subject,
          description,
          status: 'pending',
          blocks: [],
          blockedBy: [],
          metadata: {
            taskKey: asNonEmptyString(plan?.key) ?? `replan-${stamp}-${index}`,
            origin: 'replan',
            ...(asNonEmptyString(reason) !== null ? { replanReason: reason } : {}),
          },
          ...(asNonEmptyString(plan?.owner) !== null ? { owner: plan.owner } : {}),
        }, configBundle.config);
        created.push(task.id);
      }
      return { teamRunId: id, removed, created };
    },
    hire: async ({ teamRunId, agentName, name } = {}) => {
      const id = asNonEmptyString(teamRunId);
      if (id === null) throw invalidRequest('teamRunId is required');
      const requestedAgent = asNonEmptyString(agentName);
      if (requestedAgent === null) throw invalidRequest('agentName is required');
      if (!isPlainObject(deps.agentLibrary)
        || !isFunctionValue(deps.agentLibrary.getDefinition)
        || !isFunctionValue(deps.agentLibrary.getSnapshot)) {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.hireFailed,
          'hiring needs the Agent Library on this server',
        );
      }
      const state = await loadRuntimeState(id, configBundle.config);
      if (state.status !== 'active') {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.hireFailed,
          `run ${id} is ${state.status}, not active`,
        );
      }
      const maxMembers = state.bounds?.maxMembers ?? configBundle.bounds.maxMembers;
      if (state.members.length + 1 >= maxMembers) {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.capExceeded,
          `the run roster is full (${state.members.length} members plus the lead, cap ${maxMembers})`,
        );
      }
      let connection;
      try {
        connection = await libraryConnection(deps.agentLibrary, requestedAgent);
      } catch (error) {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.hireFailed,
          errorMessage(error),
          { agentName: requestedAgent },
        );
      }
      const memberName = asNonEmptyString(name) ?? connection.definition.agentName.replace(/^workspace-/, '');
      if (state.members.some((member) => member.name === memberName)) {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.hireFailed,
          `${memberName} is already on this roster`,
        );
      }
      const planned = runMemberFromLibrary(memberName, 'specialist', connection);
      const next = {
        ...state,
        members: [...state.members, {
          name: memberName,
          agentType: 'general-purpose',
          subagent_type: connection.definition.agentName,
          model: planned.model,
          status: 'pending',
          pendingInjectedMessageIds: [],
        }],
      };
      await saveRuntimeState(next, configBundle.config);
      return {
        teamRunId: id,
        member: { name: memberName, agentName: connection.definition.agentName, role: 'specialist' },
        members: next.members.length,
      };
    },
    integrate: async (teamRunId, options = {}) => {
      const id = asNonEmptyString(teamRunId);
      if (id === null) throw invalidRequest('teamRunId is required');
      if (isolation === null) {
        throw new WorkspaceControllerError(
          WORKSPACE_CONTROLLER_ERROR_CODES.startFailed,
          'workspace isolation is disabled for this controller',
        );
      }
      const integrated = await isolation.integrateWorkspaceChanges({
        ...options,
        teamRunId: id,
        config: configBundle.config,
      });
      const warnings = [];
      emit(buildWorkspaceIntegrationEvent({
        teamRunId: id,
        candidateId: integrated.candidateId,
        contentHash: integrated.contentHash,
        status: integrated.status,
        revision: integrated.revision,
        baselineId: integrated.baselineId,
        branch: integrated.branch,
        patches: integrated.patches,
        conflicts: integrated.conflicts,
        followUpTaskIds: integrated.followUpTaskIds,
        updatedAt: now(),
      }, workspaceDirectory), warnings);
      if (warnings.length > 0) integrated.warnings = [...integrated.warnings, ...warnings];
      return integrated;
    },
    admit: async (teamRunId, options = {}) => {
      let childSessionIdByOwner = options.childSessionIdByOwner;
      if (childSessionIdByOwner === undefined) {
        const runtimeState = await loadRuntimeState(teamRunId, configBundle.config);
        childSessionIdByOwner = new Map();
        for (const member of runtimeState.members) {
          if (member.sessionId !== undefined) childSessionIdByOwner.set(member.name, member.sessionId);
        }
      }
      const admission = await admitReadyTasks({
        teamRunId,
        config: configBundle.config,
        maxSlots: options.maxSlots ?? configBundle.bounds.maxParallelMembers,
        childSessionIdByOwner,
        eligibleOwners: options.eligibleOwners,
      });
      const cap = { maxMembers: configBundle.bounds.maxMembers, ...admission.cap };
      const warnings = [];
      emitTaskStates(teamRunId, cap, admission.taskStates, warnings);
      return { ...admission, cap, warnings };
    },
    runKey: deriveWorkspaceRunKey,
    runId: deriveWorkspaceRunId,
    mapRuntimeStatus: mapTeamRuntimeStatusToWorkspaceStatus,
  });
}
