/**
 * Agent Factory — deterministic validation and evaluation of a proposed agent.
 *
 * The Factory is server code, not a model. It validates the proposed
 * definition and its immutable snapshot, checks the whole library for a
 * duplicate through the task-23 discovery service, resolves and records the
 * model/fallback policy, creates one bounded session through the task-10
 * canonical factory, and runs a deterministic fixture corpus against the
 * declared output contract.
 *
 * Nothing here saves a definition. A passing evaluation returns (and stores)
 * an evaluation record that task 25 may save or instantiate; a failing one is
 * a draft with findings. The library index and snapshot store are read-only
 * inputs. Scorecards live in `<dataDir>/agent-factory/evaluations/`.
 *
 * The default fixture runner returns the fixture's declared output, so an
 * evaluation needs no provider. A real session-backed runner can be injected;
 * it receives the created session, the isolated sandbox and the deadline, and
 * owns any model call it makes.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

import { formatModelSelection, fromAgentEntity, parseModelSelection } from '../opencode/config-v2.js';
import { writeMdFile } from '../opencode/shared.js';
import { asNonEmptyString, isPlainObject, isString } from '../shared/guards.js';
import { discoverAgentCapability, loadDiscoverableLibrary } from './ai-hr.js';
import {
  AgentDefinitionSnapshotSchema,
  createAgentDefinitionSnapshot,
  snapshotContentHash,
} from './contracts.js';
import { definitionIdForAgentName } from './library.js';
import { createWorkspaceSession } from './sessions.js';

const FACTORY_VERSION = 1;
const RECORDS_DIR_NAME = 'agent-factory';
const EVALUATIONS_DIR_NAME = 'evaluations';
const DEFAULT_SANDBOX_PARENT = path.join(os.tmpdir(), 'alcode-agent-factory');
const MAX_FIXTURES = 12;
const DEFAULT_CAPS = Object.freeze({
  deadlineMs: 60_000,
  maxTurns: 4,
  maxTokens: 8_000,
});
const PRECEDENCE_ORDER = ['run', 'project', 'team', 'agent', 'workspace', 'builtin'];
const SCOPES = ['personal', 'project'];
const AGENT_MODES = ['primary', 'subagent', 'all'];
const OUTPUT_FORMATS = ['markdown', 'text', 'json', 'files', 'structured'];

export const AGENT_FACTORY_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_agent_factory_request',
  invalidCandidate: 'invalid_candidate_definition',
  recordNotFound: 'evaluation_record_not_found',
  recordConflict: 'evaluation_record_conflict',
  recordCorrupt: 'corrupt_evaluation_record',
});

export class AgentFactoryError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'AgentFactoryError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

const invalid = (message, details) =>
  new AgentFactoryError(AGENT_FACTORY_ERROR_CODES.invalidRequest, message, details);

const invalidCandidate = (message, details) =>
  new AgentFactoryError(AGENT_FACTORY_ERROR_CODES.invalidCandidate, message, details);

const isFunctionValue = (value) => value instanceof Function;
const isEnoent = (error) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const messageOf = (error) => (error instanceof Error ? error.message : String(error));
const sha256 = (value) => snapshotContentHash(value);

class EvaluationDeadlineError extends Error {
  constructor() {
    super('evaluation deadline exceeded');
    this.name = 'EvaluationDeadlineError';
  }
}

/** Bound one operation by the evaluation deadline; the operation also gets an abort signal. */
const withDeadline = async (operation, { deadlineAt, now }) => {
  const remaining = deadlineAt - now();
  if (remaining <= 0) throw new EvaluationDeadlineError();
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new EvaluationDeadlineError());
      try {
        controller.abort(new EvaluationDeadlineError());
      } catch {
        // The race has already rejected with the deadline error.
      }
    }, remaining);
    if (isFunctionValue(timer.unref)) timer.unref();
  });
  const work = Promise.resolve().then(() => operation(controller.signal));
  work.catch(() => undefined);
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const NonEmptyStringSchema = z.string().trim().min(1);
const ScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const BindingSchema = z.object({
  providerID: NonEmptyStringSchema,
  modelID: NonEmptyStringSchema,
  variant: NonEmptyStringSchema.optional(),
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
const SkillRefSchema = z.object({
  id: NonEmptyStringSchema,
  version: NonEmptyStringSchema,
  source: NonEmptyStringSchema.optional(),
}).strict();
const PrecedenceSchema = z.object({
  order: z.array(z.enum(PRECEDENCE_ORDER)).min(1),
  effectiveLayer: z.enum(PRECEDENCE_ORDER),
}).strict();
const FallbackEntrySchema = z.object({
  model: NonEmptyStringSchema,
  provenance: z.enum(['override', 'category-default', 'provider-fallback', 'system-default']),
  variant: NonEmptyStringSchema.optional(),
  attempted: z.array(NonEmptyStringSchema).optional(),
  reason: z.string().optional(),
}).strict();
const FallbackSchema = z.object({
  policy: z.enum(['none', 'explicit']),
  entries: z.array(FallbackEntrySchema),
}).strict();

const ModelSelectionSchema = z.union([
  NonEmptyStringSchema,
  z.object({
    providerID: NonEmptyStringSchema,
    modelID: NonEmptyStringSchema.optional(),
    id: NonEmptyStringSchema.optional(),
    variant: NonEmptyStringSchema.optional(),
  }).strict(),
]);
const SkillInputSchema = z.union([
  NonEmptyStringSchema,
  z.object({
    id: NonEmptyStringSchema,
    version: NonEmptyStringSchema.optional(),
    source: NonEmptyStringSchema.optional(),
  }).strict(),
]);
const ArtifactRequirementInputSchema = z.object({
  kind: NonEmptyStringSchema,
  mediaType: NonEmptyStringSchema.optional(),
  minCount: z.number().int().positive().optional(),
}).strict();
const OutputContractInputSchema = z.object({
  format: z.enum(OUTPUT_FORMATS).optional(),
  description: z.string().optional(),
  requiredSections: z.array(NonEmptyStringSchema).optional(),
  requiredArtifacts: z.array(z.union([
    NonEmptyStringSchema,
    ArtifactRequirementInputSchema,
  ])).optional(),
  acceptanceCriteria: z.array(NonEmptyStringSchema).optional(),
}).strict();
const OutputContractSchema = z.object({
  format: z.enum(OUTPUT_FORMATS),
  description: z.string().optional(),
  requiredSections: z.array(NonEmptyStringSchema),
  requiredArtifacts: z.array(z.object({
    kind: NonEmptyStringSchema,
    mediaType: NonEmptyStringSchema.optional(),
    minCount: z.number().int().positive(),
  }).strict()),
  acceptanceCriteria: z.array(NonEmptyStringSchema),
}).strict();

const CandidateDefinitionSchema = z.object({
  agentName: NonEmptyStringSchema,
  displayName: NonEmptyStringSchema.optional(),
  description: z.string().optional(),
  role: NonEmptyStringSchema.optional(),
  scope: z.enum(SCOPES).default('personal'),
  instructions: NonEmptyStringSchema,
  model: ModelSelectionSchema.optional(),
  fallbackModels: z.array(ModelSelectionSchema).optional(),
  parameters: ParametersSchema.default({}),
  tags: z.array(NonEmptyStringSchema).default([]),
  domains: z.array(NonEmptyStringSchema).default([]),
  skills: z.array(SkillInputSchema).default([]),
  knowledge: z.array(SkillInputSchema).default([]),
  outputContract: OutputContractInputSchema.optional(),
  sourceRevision: NonEmptyStringSchema.optional(),
  definitionId: NonEmptyStringSchema.optional(),
  definitionVersion: z.number().int().positive().default(1),
  mode: z.enum(AGENT_MODES).default('subagent'),
}).strict();

const FixtureArtifactSchema = z.object({
  kind: NonEmptyStringSchema,
  name: z.string().optional(),
  mediaType: NonEmptyStringSchema.optional(),
  content: z.string().optional(),
}).strict();
const FixtureOutputSchema = z.object({
  text: z.string().optional(),
  json: z.object({}).passthrough().optional(),
  artifacts: z.array(FixtureArtifactSchema).optional(),
  tokens: z.number().int().nonnegative().optional(),
}).strict().superRefine((output, context) => {
  const hasText = typeof output.text === 'string' && output.text.length > 0;
  const hasJson = output.json !== undefined;
  const hasArtifacts = Array.isArray(output.artifacts) && output.artifacts.length > 0;
  if (!hasText && !hasJson && !hasArtifacts) {
    context.addIssue({
      code: 'custom',
      message: 'fixture output needs text, json or at least one artifact',
      path: [],
    });
  }
});

const FixtureCheckSchema = z.object({
  id: NonEmptyStringSchema,
  type: z.enum(['contains', 'not_contains', 'section', 'regex', 'json', 'artifact']),
  value: z.string().optional(),
  pattern: z.string().optional(),
  flags: z.string().optional(),
  path: z.string().optional(),
  equals: ScalarSchema.optional(),
  kind: NonEmptyStringSchema.optional(),
  minCount: z.number().int().positive().optional(),
  criterion: z.string().optional(),
  caseSensitive: z.boolean().optional(),
}).strict().superRefine((check, context) => {
  if (check.type === 'contains' || check.type === 'not_contains' || check.type === 'section') {
    if (check.value === undefined) {
      context.addIssue({ code: 'custom', message: `${check.type} needs a value`, path: ['value'] });
    }
  }
  if (check.type === 'regex' && check.pattern === undefined) {
    context.addIssue({ code: 'custom', message: 'regex needs a pattern', path: ['pattern'] });
  }
  if (check.type === 'artifact' && check.kind === undefined) {
    context.addIssue({ code: 'custom', message: 'artifact needs a kind', path: ['kind'] });
  }
});
const FixtureSchema = z.object({
  id: NonEmptyStringSchema,
  prompt: NonEmptyStringSchema,
  output: FixtureOutputSchema.optional(),
  checks: z.array(FixtureCheckSchema).default([]),
}).strict();

const CapsSchema = z.object({
  deadlineMs: z.number().int().positive().max(600_000).default(DEFAULT_CAPS.deadlineMs),
  maxTurns: z.number().int().positive().max(24).default(DEFAULT_CAPS.maxTurns),
  maxTokens: z.number().int().positive().max(1_000_000).default(DEFAULT_CAPS.maxTokens),
}).strict();

const EvaluationRequestSchema = z.object({
  definition: CandidateDefinitionSchema,
  fixtures: z.array(FixtureSchema).min(1).max(MAX_FIXTURES),
  parentSessionID: NonEmptyStringSchema,
  title: NonEmptyStringSchema.optional(),
  caps: CapsSchema.optional(),
}).strict();

const FindingSchema = z.object({
  code: NonEmptyStringSchema,
  message: NonEmptyStringSchema,
  severity: z.enum(['error', 'warning']),
  stage: z.enum(['validation', 'duplicate', 'library', 'model', 'budget', 'sandbox', 'session', 'complete', 'persistence']),
  caseId: z.string().nullable(),
  checkId: z.string().nullable(),
}).strict();
const CheckResultSchema = z.object({
  checkId: NonEmptyStringSchema,
  source: z.enum(['contract', 'fixture']),
  kind: NonEmptyStringSchema,
  status: z.enum(['pass', 'fail']),
  expected: ScalarSchema,
  actual: ScalarSchema,
  criterion: z.string().nullable(),
  message: z.string().nullable(),
}).strict();
const CaseResultSchema = z.object({
  caseId: NonEmptyStringSchema,
  status: z.enum(['pass', 'fail', 'error', 'skipped']),
  checks: z.array(CheckResultSchema),
  outputHash: z.string().nullable(),
  tokens: z.number().int().nonnegative(),
  error: z.string().nullable(),
}).strict();
const AcceptanceResultSchema = z.object({
  criterion: NonEmptyStringSchema,
  status: z.enum(['pass', 'fail', 'unverified']),
  coveredBy: z.array(NonEmptyStringSchema),
}).strict();
const DuplicateCheckSchema = z.object({
  rejected: z.boolean(),
  reason: z.string().nullable(),
  matchedAgentName: z.string().nullable(),
  matchedDefinitionId: z.string().nullable(),
  score: z.number().min(0).max(1),
}).strict();
const AvailabilitySchema = z.object({
  checked: z.boolean(),
  available: z.boolean().nullable(),
  reason: z.string().nullable(),
  source: z.string().nullable(),
}).strict();
const SandboxEvidenceSchema = z.object({
  root: NonEmptyStringSchema,
  project: NonEmptyStringSchema,
  profile: NonEmptyStringSchema,
  marker: NonEmptyStringSchema,
  cleaned: z.boolean(),
  retained: z.boolean(),
  reason: z.string().nullable(),
}).strict();
const SessionTurnSchema = z.object({
  verified: z.boolean(),
  messageID: z.string().nullable(),
  agent: z.string().nullable(),
  model: BindingSchema.nullable(),
}).strict();
const SessionEvidenceSchema = z.object({
  sessionID: NonEmptyStringSchema,
  directory: NonEmptyStringSchema,
  selectionAgent: z.string().nullable(),
  selectionModel: BindingSchema.nullable(),
  requestedModel: BindingSchema.nullable(),
  fallbackUsed: z.boolean(),
  turn: SessionTurnSchema.nullable(),
  promptedByEvaluator: z.literal(false),
}).strict();
const CandidateDefinitionRecordSchema = z.object({
  agentName: NonEmptyStringSchema,
  displayName: NonEmptyStringSchema,
  description: z.string().nullable(),
  role: z.string().nullable(),
  scope: z.enum(SCOPES),
  definitionId: NonEmptyStringSchema,
  definitionVersion: z.number().int().positive(),
  instructions: NonEmptyStringSchema,
  model: BindingSchema.nullable(),
  modelText: z.string().nullable(),
  parameters: ParametersSchema,
  tags: z.array(NonEmptyStringSchema),
  domains: z.array(NonEmptyStringSchema),
  skills: z.array(SkillRefSchema),
  knowledge: z.array(SkillRefSchema),
  outputContract: OutputContractSchema,
  precedence: PrecedenceSchema,
  mode: z.enum(AGENT_MODES),
  sourceRevision: z.string().nullable(),
}).strict();
const CandidateEvidenceSchema = z.object({
  agentName: NonEmptyStringSchema,
  displayName: NonEmptyStringSchema,
  description: z.string().nullable(),
  role: z.string().nullable(),
  scope: z.enum(SCOPES),
  definitionId: NonEmptyStringSchema,
  definitionVersion: z.number().int().positive(),
  snapshotId: z.string().nullable(),
  snapshotHash: z.string().nullable(),
  sourceRevision: z.string().nullable(),
  model: BindingSchema.nullable(),
  modelText: z.string().nullable(),
  fallback: FallbackSchema.nullable(),
  outputContract: OutputContractSchema,
  definition: CandidateDefinitionRecordSchema,
  snapshot: AgentDefinitionSnapshotSchema.nullable(),
}).strict();
const ScorecardSchema = z.object({
  key: z.object({
    agentId: NonEmptyStringSchema,
    version: z.number().int().positive(),
    model: z.string().nullable(),
    sourceRevision: z.string().nullable(),
  }).strict(),
  checks: z.object({
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }).strict(),
  score: z.number().min(0).max(1),
}).strict();
const BudgetSchema = z.object({
  deadlineMs: z.number().int().positive(),
  maxTurns: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  turnsUsed: z.number().int().nonnegative(),
  tokensUsed: z.number().int().nonnegative(),
  startedAt: z.number().int().positive(),
  deadlineAt: z.number().int().positive(),
  exceeded: z.boolean(),
}).strict();
const PersistenceSchema = z.object({
  status: z.enum(['stored', 'disabled', 'failed']),
  path: z.string().nullable(),
  error: z.string().nullable(),
}).strict();
const EvaluationEvidenceSchema = z.object({
  deterministic: z.boolean(),
  providerCalls: z.number().int().nonnegative(),
  availability: AvailabilitySchema,
  duplicateCheck: DuplicateCheckSchema.nullable(),
  sandbox: SandboxEvidenceSchema.nullable(),
  session: SessionEvidenceSchema.nullable(),
  cases: z.array(CaseResultSchema),
  acceptanceCriteria: z.array(AcceptanceResultSchema),
  warnings: z.array(z.string()),
}).strict();
const EvaluationRecordSchema = z.object({
  version: z.literal(FACTORY_VERSION),
  evaluationId: NonEmptyStringSchema,
  createdAt: z.number().int().positive(),
  result: z.enum(['pass', 'fail']),
  status: z.enum(['eligible', 'draft']),
  stage: z.enum(['validation', 'duplicate', 'library', 'model', 'budget', 'sandbox', 'session', 'complete', 'persistence']),
  evaluated: z.boolean(),
  saved: z.literal(false),
  candidate: CandidateEvidenceSchema,
  scorecard: ScorecardSchema,
  findings: z.array(FindingSchema),
  evidence: EvaluationEvidenceSchema,
  budget: BudgetSchema,
  persistence: PersistenceSchema,
}).strict();

const uniqueTrimmed = (values) => {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const text = asNonEmptyString(value);
    if (text === null || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
};

const uniqueSorted = (values) => uniqueTrimmed(values).sort((left, right) => left.localeCompare(right));

const normalizeSkills = (values) => {
  const out = [];
  for (const value of values) {
    if (isString(value)) {
      const id = asNonEmptyString(value);
      if (id !== null) out.push({ id, version: '1' });
      continue;
    }
    if (!isPlainObject(value)) continue;
    const id = asNonEmptyString(value.id);
    if (id === null) continue;
    const entry = { id, version: asNonEmptyString(value.version) ?? '1' };
    const source = asNonEmptyString(value.source);
    if (source !== null) entry.source = source;
    out.push(entry);
  }
  out.sort((left, right) => (
    left.id.localeCompare(right.id) || left.version.localeCompare(right.version)
  ));
  return out;
};

const normalizeModelValue = (value) => {
  if (isString(value)) return parseModelSelection(String(value));
  if (!isPlainObject(value)) return null;
  const providerID = asNonEmptyString(value.providerID);
  const modelID = asNonEmptyString(value.modelID) ?? asNonEmptyString(value.id);
  if (providerID === null || modelID === null) return null;
  const variant = asNonEmptyString(value.variant);
  const selection = { providerID, modelID };
  if (variant !== null) selection.variant = variant;
  return parseModelSelection(selection);
};

const bindingOf = (selection) => {
  if (selection === null || selection === undefined) return null;
  const binding = { providerID: selection.providerID, modelID: selection.modelID };
  if (selection.variant !== undefined) binding.variant = selection.variant;
  return binding;
};

const bindingText = (binding) => formatModelSelection(binding);

const normalizeFallback = (fallbackModels) => {
  const entries = [];
  for (const value of fallbackModels ?? []) {
    const selection = normalizeModelValue(value);
    if (selection === null) return null;
    const text = formatModelSelection(selection);
    if (text === null) return null;
    const entry = { model: text, provenance: 'provider-fallback' };
    if (selection.variant !== undefined) entry.variant = selection.variant;
    entries.push(entry);
  }
  if (entries.length === 0) return { policy: 'none', entries: [] };
  return { policy: 'explicit', entries };
};

const normalizeOutputContract = (input) => {
  const source = input ?? {};
  const contract = {
    format: source.format ?? 'markdown',
    requiredSections: uniqueTrimmed(source.requiredSections ?? []),
    requiredArtifacts: [],
    acceptanceCriteria: uniqueTrimmed(source.acceptanceCriteria ?? []),
  };
  if (source.description !== undefined) contract.description = source.description;
  for (const entry of source.requiredArtifacts ?? []) {
    if (isString(entry)) {
      contract.requiredArtifacts.push({ kind: String(entry), minCount: 1 });
      continue;
    }
    if (!isPlainObject(entry)) continue;
    const artifact = { kind: entry.kind, minCount: entry.minCount ?? 1 };
    if (entry.mediaType !== undefined) artifact.mediaType = entry.mediaType;
    contract.requiredArtifacts.push(artifact);
  }
  return OutputContractSchema.parse(contract);
};

const precedenceForScope = (scope) => ({
  order: [...PRECEDENCE_ORDER],
  effectiveLayer: scope === 'project' ? 'project' : 'agent',
});

const sortedSignature = (values) => [...values].sort().join('\u0000');

const skillSignature = (values) => values
  .map((entry) => `${entry.id}@${entry.version}@${entry.source ?? ''}`)
  .sort()
  .join('\u0000');

const fallbackSignature = (fallback) => {
  if (fallback === null || fallback === undefined) return 'none';
  return `${fallback.policy}:${fallback.entries.map((entry) => entry.model).join('|')}`;
};

const outputContractSignature = (contract) => snapshotContentHash({
  format: contract.format,
  description: contract.description ?? null,
  requiredSections: [...contract.requiredSections].sort(),
  requiredArtifacts: contract.requiredArtifacts
    .map((artifact) => `${artifact.kind}|${artifact.mediaType ?? ''}|${artifact.minCount}`)
    .sort(),
  acceptanceCriteria: [...contract.acceptanceCriteria].sort(),
});

const sourceConfigHashFor = ({ instructions, modelText, parameters, outputContract, tags, domains, skills, knowledge }) => (
  snapshotContentHash({
    instructions,
    model: modelText,
    parameters,
    outputContract,
    tags,
    domains,
    skills,
    knowledge,
  })
);

const normalizeCandidate = (definition) => {
  let definitionId;
  try {
    definitionId = definitionIdForAgentName(definition.agentName);
  } catch (error) {
    throw invalidCandidate(`agentName is not safe for an agent definition: ${messageOf(error)}`);
  }
  if (definition.definitionId !== undefined && definition.definitionId !== definitionId) {
    throw invalidCandidate(
      `definitionId ${definition.definitionId} does not match agentName ${definition.agentName}`,
      { expectedDefinitionId: definitionId, suppliedDefinitionId: definition.definitionId },
    );
  }

  const outputContract = normalizeOutputContract(definition.outputContract);
  const tags = uniqueSorted(definition.tags);
  const domains = uniqueSorted(definition.domains);
  const skills = normalizeSkills(definition.skills);
  const knowledge = normalizeSkills(definition.knowledge);
  const precedence = precedenceForScope(definition.scope);
  const displayName = definition.displayName ?? definition.agentName;
  const description = definition.description ?? null;
  const role = definition.role ?? null;
  const sourceRevision = definition.sourceRevision ?? null;

  let binding = null;
  let modelText = null;
  let modelError = null;
  if (definition.model === undefined) {
    modelError = {
      code: 'agent_model_unresolved',
      message: `agent ${definition.agentName} pins no model; an evaluation needs an explicit provider/model`,
    };
  } else {
    const selection = normalizeModelValue(definition.model);
    if (selection === null) {
      modelError = {
        code: 'invalid_agent_model',
        message: `agent ${definition.agentName} model is not a provider/model binding`,
      };
    } else {
      binding = bindingOf(selection);
      modelText = bindingText(binding);
    }
  }

  let fallback = null;
  if (modelError === null) {
    fallback = normalizeFallback(definition.fallbackModels);
    if (fallback === null) {
      modelError = {
        code: 'invalid_agent_model_fallback',
        message: `agent ${definition.agentName} fallbackModels contains a value that is not a provider/model binding`,
      };
    }
  }

  const record = {
    agentName: definition.agentName,
    displayName,
    description,
    role,
    scope: definition.scope,
    definitionId,
    definitionVersion: definition.definitionVersion,
    instructions: definition.instructions,
    model: binding,
    modelText,
    parameters: definition.parameters,
    tags,
    domains,
    skills,
    knowledge,
    outputContract,
    precedence,
    mode: definition.mode,
    sourceRevision,
  };

  return {
    definitionId,
    definitionVersion: definition.definitionVersion,
    agentName: definition.agentName,
    displayName,
    description,
    role,
    scope: definition.scope,
    instructions: definition.instructions,
    binding,
    modelText,
    fallback,
    modelError,
    parameters: definition.parameters,
    tags,
    domains,
    skills,
    knowledge,
    outputContract,
    precedence,
    mode: definition.mode,
    sourceRevision,
    record,
  };
};

const snapshotContent = (snapshot) => {
  const { contentHash, ...content } = snapshot;
  return content;
};

const buildSnapshot = ({ normalized, now, createSnapshotId }) => createAgentDefinitionSnapshot({
  version: FACTORY_VERSION,
  snapshotId: createSnapshotId(),
  definitionId: normalized.definitionId,
  definitionVersion: normalized.definitionVersion,
  agentName: normalized.agentName,
  immutable: true,
  capturedAt: now(),
  instructions: normalized.instructions,
  model: normalized.binding,
  parameters: normalized.parameters,
  resolution: { model: normalized.modelText, provenance: 'override' },
  fallback: normalized.fallback,
  skills: normalized.skills,
  knowledge: normalized.knowledge,
  outputContract: normalized.outputContract,
  tags: normalized.tags,
  domains: normalized.domains,
  precedence: normalized.precedence,
  sourceConfigHash: sourceConfigHashFor(normalized),
});

const validateProvidedSnapshot = (rawSnapshot, normalized) => {
  const parsed = AgentDefinitionSnapshotSchema.safeParse(rawSnapshot);
  if (!parsed.success) {
    return {
      error: {
        code: 'invalid_candidate_snapshot',
        message: `candidate snapshot does not match the immutable snapshot contract: ${parsed.error.message}`,
      },
      snapshot: null,
    };
  }
  const snapshot = parsed.data;
  const mismatches = [];
  if (snapshot.agentName !== normalized.agentName) mismatches.push('agentName');
  if (snapshot.definitionId !== normalized.definitionId) mismatches.push('definitionId');
  if (snapshot.definitionVersion !== normalized.definitionVersion) mismatches.push('definitionVersion');
  if (snapshot.instructions !== normalized.instructions) mismatches.push('instructions');
  if (sha256(snapshot.model) !== sha256(normalized.binding)) mismatches.push('model');
  if (sha256(snapshot.parameters) !== sha256(normalized.parameters)) mismatches.push('parameters');
  if (outputContractSignature(snapshot.outputContract) !== outputContractSignature(normalized.outputContract)) mismatches.push('outputContract');
  if (sortedSignature(snapshot.tags) !== sortedSignature(normalized.tags)) mismatches.push('tags');
  if (sortedSignature(snapshot.domains) !== sortedSignature(normalized.domains)) mismatches.push('domains');
  if (skillSignature(snapshot.skills) !== skillSignature(normalized.skills)) mismatches.push('skills');
  if (skillSignature(snapshot.knowledge) !== skillSignature(normalized.knowledge)) mismatches.push('knowledge');
  if (sha256(snapshot.precedence) !== sha256(normalized.precedence)) mismatches.push('precedence');
  if (fallbackSignature(snapshot.fallback) !== fallbackSignature(normalized.fallback)) mismatches.push('fallback');
  if (snapshot.resolution.model !== normalized.modelText) mismatches.push('resolution.model');
  if (mismatches.length > 0) {
    return {
      error: {
        code: 'candidate_snapshot_mismatch',
        message: `candidate snapshot does not match the proposed definition: ${mismatches.join(', ')}`,
        details: { mismatches },
      },
      snapshot,
    };
  }
  return { snapshot };
};

const sameBindingValue = (left, right) => {
  if (left === null || right === null) return left === right;
  return left.providerID === right.providerID
    && left.modelID === right.modelID
    && (left.variant ?? null) === (right.variant ?? null);
};

const sessionBinding = (value) => {
  if (!isPlainObject(value)) return null;
  const providerID = asNonEmptyString(value.providerID);
  const modelID = asNonEmptyString(value.modelID) ?? asNonEmptyString(value.id);
  if (providerID === null || modelID === null) return null;
  const binding = { providerID, modelID };
  const variant = asNonEmptyString(value.variant);
  if (variant !== null) binding.variant = variant;
  return binding;
};

const sessionEvidence = (session) => {
  const turn = isPlainObject(session.turn) ? {
    verified: session.turn.verified === true,
    messageID: asNonEmptyString(session.turn.messageID),
    agent: asNonEmptyString(session.turn.agent),
    model: sessionBinding(session.turn.model),
  } : null;
  return {
    sessionID: session.sessionID,
    directory: session.directory,
    selectionAgent: asNonEmptyString(session.selectionAgent),
    selectionModel: sessionBinding(session.selectionModel),
    requestedModel: sessionBinding(session.requestedModel),
    fallbackUsed: session.fallbackUsed === true,
    turn,
    promptedByEvaluator: false,
  };
};

const sandboxEvidence = (sandbox) => ({
  root: sandbox.root,
  project: sandbox.project,
  profile: sandbox.profile,
  marker: sandbox.marker,
  cleaned: false,
  retained: true,
  reason: null,
});

const sandboxEnvironment = ({ root, home, config, data, tmp }) => ({
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: config,
  XDG_DATA_HOME: data,
  OPENCODE_CONFIG_DIR: path.join(config, 'opencode'),
  TMPDIR: tmp,
  TEMP: tmp,
  TMP: tmp,
  ALCODE_AGENT_FACTORY_ROOT: root,
});

const createEvaluationSandbox = async ({ sandboxRoot, evaluationId, normalized, snapshot, now }) => {
  await mkdir(sandboxRoot, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(path.join(sandboxRoot, 'eval-'));
  const marker = path.join(root, '.alcode-evaluation-owner.json');
  const markerBody = {
    version: FACTORY_VERSION,
    evaluationId,
    root,
    createdAt: now(),
  };

  const profile = path.join(root, 'profile');
  const project = path.join(profile, 'project');
  const home = path.join(profile, 'home');
  const config = path.join(profile, 'config');
  const data = path.join(profile, 'data');
  const tmp = path.join(profile, 'tmp');
  const env = sandboxEnvironment({ root, home, config, data, tmp });

  try {
    await writeFile(marker, `${JSON.stringify(markerBody, null, 2)}\n`, { mode: 0o600 });
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await mkdir(project, { recursive: true, mode: 0o700 });
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(config, { recursive: true, mode: 0o700 });
    await mkdir(data, { recursive: true, mode: 0o700 });
    await mkdir(tmp, { recursive: true, mode: 0o700 });

    // The candidate lives only in this throwaway project profile. OpenCode
    // discovers `.opencode/agents` from the session directory, so the normal
    // session factory can load it without writing the user's agent layer.
    const agentPath = path.join(project, '.opencode', 'agents', `${normalized.agentName}.md`);
    await mkdir(path.dirname(agentPath), { recursive: true, mode: 0o700 });
    const entity = {
      description: normalized.description ?? undefined,
      model: normalized.modelText,
      mode: normalized.mode,
    };
    if (Object.keys(normalized.parameters).length > 0) entity.request = { body: normalized.parameters };
    const { fields, system } = fromAgentEntity(entity);
    writeMdFile(agentPath, fields, system.length > 0 ? system : normalized.instructions);

    await writeFile(
      path.join(profile, 'evaluation.json'),
      `${JSON.stringify({ definition: normalized.record, snapshot }, null, 2)}\n`,
      { mode: 0o600 },
    );

    return {
      root,
      profile,
      project,
      marker,
      env,
      agentPath,
    };
  } catch (error) {
    try {
      await rm(root, { recursive: true, force: true });
    } catch (cleanupError) {
      console.error(`[agent-factory] failed to remove ${root} after sandbox failure: ${messageOf(cleanupError)}`);
    }
    throw error;
  }
};

const cleanupEvaluationSandbox = async ({ sandbox, sandboxRoot, evaluationId }) => {
  if (sandbox === null) return { cleaned: true, retained: false, reason: null };
  const root = path.resolve(sandbox.root);
  const parent = path.resolve(sandboxRoot);
  const relative = path.relative(parent, root);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return { cleaned: false, retained: true, reason: 'sandbox is outside the owned root' };
  }

  let marker;
  try {
    marker = JSON.parse(await readFile(sandbox.marker, 'utf8'));
  } catch (error) {
    if (isEnoent(error) && !fs.existsSync(root)) {
      return { cleaned: true, retained: false, reason: null };
    }
    if (isEnoent(error)) {
      return { cleaned: false, retained: true, reason: 'owner marker is missing' };
    }
    return { cleaned: false, retained: true, reason: `owner marker is unreadable: ${messageOf(error)}` };
  }
  if (!isPlainObject(marker) || marker.evaluationId !== evaluationId || path.resolve(marker.root) !== root) {
    return { cleaned: false, retained: true, reason: 'owner marker does not match this evaluation' };
  }

  try {
    await rm(root, { recursive: true, force: true });
    return { cleaned: true, retained: false, reason: null };
  } catch (error) {
    return { cleaned: false, retained: true, reason: messageOf(error) };
  }
};

const deterministicFixtureRunner = async ({ fixture }) => {
  if (fixture.output === undefined) {
    throw new Error(`fixture ${fixture.id} has no deterministic output`);
  }
  return fixture.output;
};

const normalizeRunnerOutput = (raw) => {
  const candidate = isString(raw) ? { text: String(raw) } : raw;
  const parsed = FixtureOutputSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(`fixture runner returned an invalid output: ${parsed.error.message}`);
  }
  return parsed.data;
};

const textOf = (output) => (typeof output.text === 'string' ? output.text : '');

const artifactsOf = (output) => (Array.isArray(output.artifacts) ? output.artifacts : []);

const outputJsonOf = (output) => {
  if (isPlainObject(output.json)) return output.json;
  const text = textOf(output);
  if (text.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const sectionPresent = (text, section) => new RegExp(
  `^#{1,6}\\s+${escapeRegExp(section)}(?:\\s|$)`,
  'im',
).test(text);

const pathValue = (root, dotted) => {
  if (dotted === undefined || dotted.length === 0) return root;
  let current = root;
  for (const segment of dotted.split('.')) {
    if (!isPlainObject(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
};

const scalarValue = (value) => {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value === null) return null;
  if (value === undefined) return null;
  return JSON.stringify(value);
};

const outputContractChecks = (contract, output, caseId, text) => {
  const checks = [];
  const artifacts = artifactsOf(output);
  const formatCheck = (() => {
    if (contract.format === 'json') {
      const parsed = outputJsonOf(output);
      return {
        passed: parsed !== null,
        expected: 'valid JSON object',
        actual: parsed === null ? 'missing or invalid JSON' : 'valid JSON object',
      };
    }
    if (contract.format === 'files') {
      return {
        passed: artifacts.length > 0,
        expected: 'at least one artifact',
        actual: artifacts.length,
      };
    }
    if (contract.format === 'structured') {
      const parsed = outputJsonOf(output);
      return {
        passed: parsed !== null || text.trim().length > 0,
        expected: 'structured JSON or text',
        actual: parsed !== null ? 'JSON' : (text.trim().length > 0 ? 'text' : 'empty'),
      };
    }
    return {
      passed: text.trim().length > 0,
      expected: `${contract.format} text`,
      actual: text.trim().length > 0 ? 'text' : 'empty',
    };
  })();
  checks.push({
    checkId: `contract:${caseId}:format`,
    source: 'contract',
    kind: 'format',
    status: formatCheck.passed ? 'pass' : 'fail',
    expected: formatCheck.expected,
    actual: formatCheck.actual,
    criterion: null,
    message: formatCheck.passed ? null : `output format ${contract.format} was not satisfied`,
  });

  for (const section of contract.requiredSections) {
    const passed = sectionPresent(text, section);
    checks.push({
      checkId: `contract:${caseId}:section:${section}`,
      source: 'contract',
      kind: 'section',
      status: passed ? 'pass' : 'fail',
      expected: `section:${section}`,
      actual: passed ? 'present' : 'missing',
      criterion: null,
      message: passed ? null : `required section "${section}" is missing`,
    });
  }

  for (const requirement of contract.requiredArtifacts) {
    const count = artifacts.filter((artifact) => artifact.kind === requirement.kind).length;
    const passed = count >= requirement.minCount;
    checks.push({
      checkId: `contract:${caseId}:artifact:${requirement.kind}`,
      source: 'contract',
      kind: 'artifact',
      status: passed ? 'pass' : 'fail',
      expected: `>=${requirement.minCount}`,
      actual: count,
      criterion: null,
      message: passed ? null : `required artifact "${requirement.kind}" needs ${requirement.minCount}, found ${count}`,
    });
  }

  return checks;
};

const fixtureCheckResult = (check, output, caseId) => {
  const text = textOf(output);
  const artifacts = artifactsOf(output);
  const base = {
    checkId: `fixture:${caseId}:${check.id}`,
    source: 'fixture',
    kind: check.type,
    criterion: check.criterion ?? null,
  };

  if (check.type === 'contains' || check.type === 'not_contains') {
    const caseSensitive = check.caseSensitive !== false;
    const haystack = caseSensitive ? text : text.toLowerCase();
    const needle = caseSensitive ? check.value : check.value.toLowerCase();
    const present = haystack.includes(needle);
    const passed = check.type === 'contains' ? present : !present;
    return {
      ...base,
      status: passed ? 'pass' : 'fail',
      expected: `${check.type}:${check.value}`,
      actual: present ? 'present' : 'missing',
      message: passed ? null : `output did not satisfy ${check.type} "${check.value}"`,
    };
  }

  if (check.type === 'section') {
    const passed = sectionPresent(text, check.value);
    return {
      ...base,
      status: passed ? 'pass' : 'fail',
      expected: `section:${check.value}`,
      actual: passed ? 'present' : 'missing',
      message: passed ? null : `section "${check.value}" is missing`,
    };
  }

  if (check.type === 'regex') {
    try {
      const expression = new RegExp(check.pattern, check.flags ?? '');
      const match = expression.exec(text);
      return {
        ...base,
        status: match === null ? 'fail' : 'pass',
        expected: `regex:${check.pattern}`,
        actual: match === null ? 'no match' : match[0],
        message: match === null ? `output did not match /${check.pattern}/` : null,
      };
    } catch (error) {
      return {
        ...base,
        status: 'fail',
        expected: `regex:${check.pattern}`,
        actual: 'invalid regex',
        message: `check pattern is not a valid regular expression: ${messageOf(error)}`,
      };
    }
  }

  if (check.type === 'json') {
    const parsed = outputJsonOf(output);
    if (parsed === null) {
      return {
        ...base,
        status: 'fail',
        expected: check.path === undefined ? 'JSON object' : `JSON path ${check.path}`,
        actual: 'missing or invalid JSON',
        message: 'output is not a JSON object',
      };
    }
    const value = pathValue(parsed, check.path);
    const passed = check.equals === undefined ? value !== undefined : value === check.equals;
    return {
      ...base,
      status: passed ? 'pass' : 'fail',
      expected: check.equals === undefined ? (check.path ?? 'JSON object') : scalarValue(check.equals),
      actual: scalarValue(value),
      message: passed ? null : `JSON value at ${check.path ?? '(root)'} did not match`,
    };
  }

  const required = check.minCount ?? 1;
  const count = artifacts.filter((artifact) => artifact.kind === check.kind).length;
  return {
    ...base,
    status: count >= required ? 'pass' : 'fail',
    expected: `>=${required}`,
    actual: count,
    message: count >= required ? null : `artifact "${check.kind}" needs ${required}, found ${count}`,
  };
};

const addFinding = (record, finding) => {
  record.findings.push({
    code: finding.code,
    message: finding.message,
    severity: finding.severity ?? 'error',
    stage: finding.stage,
    caseId: finding.caseId ?? null,
    checkId: finding.checkId ?? null,
  });
};

const failRecord = (record, stage, code, message, options = {}) => {
  record.result = 'fail';
  record.status = 'draft';
  record.stage = stage;
  addFinding(record, {
    code,
    message,
    severity: 'error',
    stage,
    caseId: options.caseId,
    checkId: options.checkId,
  });
  return record;
};

const candidateEvidence = (normalized, snapshot) => ({
  agentName: normalized.agentName,
  displayName: normalized.displayName,
  description: normalized.description,
  role: normalized.role,
  scope: normalized.scope,
  definitionId: normalized.definitionId,
  definitionVersion: normalized.definitionVersion,
  snapshotId: snapshot === null ? null : snapshot.snapshotId,
  snapshotHash: snapshot === null ? null : snapshot.contentHash,
  sourceRevision: normalized.sourceRevision ?? (snapshot === null ? null : snapshot.contentHash),
  model: normalized.binding,
  modelText: normalized.modelText,
  fallback: normalized.fallback,
  outputContract: normalized.outputContract,
  definition: normalized.record,
  snapshot,
});

const makeRecord = ({ evaluationId, startedAt, caps, normalized, snapshot }) => {
  const candidate = candidateEvidence(normalized, snapshot);
  return {
    version: FACTORY_VERSION,
    evaluationId,
    createdAt: startedAt,
    result: 'fail',
    status: 'draft',
    stage: 'validation',
    evaluated: false,
    saved: false,
    candidate,
    scorecard: {
      key: {
        agentId: normalized.definitionId,
        version: normalized.definitionVersion,
        model: normalized.modelText,
        sourceRevision: candidate.sourceRevision,
      },
      checks: { total: 0, passed: 0, failed: 0 },
      score: 0,
    },
    findings: [],
    evidence: {
      deterministic: true,
      providerCalls: 0,
      availability: {
        checked: false,
        available: null,
        reason: null,
        source: null,
      },
      duplicateCheck: null,
      sandbox: null,
      session: null,
      cases: [],
      acceptanceCriteria: [],
      warnings: [],
    },
    budget: {
      deadlineMs: caps.deadlineMs,
      maxTurns: caps.maxTurns,
      maxTokens: caps.maxTokens,
      turnsUsed: 0,
      tokensUsed: 0,
      startedAt,
      deadlineAt: startedAt + caps.deadlineMs,
      exceeded: false,
    },
    persistence: {
      status: 'disabled',
      path: null,
      error: null,
    },
  };
};

const discoveryRequest = (normalized) => ({
  role: normalized.role ?? undefined,
  description: normalized.description ?? undefined,
  tags: normalized.tags,
  domains: normalized.domains,
  skills: normalized.skills,
  knowledge: normalized.knowledge,
  outputContract: normalized.outputContract,
  proposal: {
    agentName: normalized.agentName,
    displayName: normalized.displayName,
    role: normalized.role ?? undefined,
    description: normalized.description ?? undefined,
    instructions: normalized.instructions,
    tags: normalized.tags,
    domains: normalized.domains,
    skills: normalized.skills,
    knowledge: normalized.knowledge,
    outputContract: normalized.outputContract,
  },
});

const availabilityOf = async (probeModel, binding) => {
  if (!isFunctionValue(probeModel)) {
    return {
      checked: false,
      available: null,
      reason: 'deterministic fixture mode does not require a provider probe',
      source: 'evaluation-fixture',
    };
  }
  try {
    const result = await probeModel({ model: binding, modelText: bindingText(binding) });
    if (result === true) return { checked: true, available: true, reason: null, source: 'caller-probe' };
    if (result === false) return { checked: true, available: false, reason: 'probe reported unavailable', source: 'caller-probe' };
    if (isPlainObject(result)) {
      return {
        checked: true,
        available: result.available === true,
        reason: asNonEmptyString(result.reason),
        source: asNonEmptyString(result.source) ?? 'caller-probe',
      };
    }
    return {
      checked: true,
      available: false,
      reason: 'probe returned no availability decision',
      source: 'caller-probe',
    };
  } catch (error) {
    return {
      checked: true,
      available: false,
      reason: `probe failed: ${messageOf(error)}`,
      source: 'caller-probe',
    };
  }
};

const acceptanceResults = (criteria, cases) => criteria.map((criterion) => {
  const coveredBy = [];
  let failed = false;
  for (const caseResult of cases) {
    for (const check of caseResult.checks) {
      if (check.criterion !== criterion) continue;
      coveredBy.push(check.checkId);
      if (check.status === 'fail') failed = true;
    }
  }
  if (coveredBy.length === 0) return { criterion, status: 'unverified', coveredBy };
  return { criterion, status: failed ? 'fail' : 'pass', coveredBy };
});

const createEvaluationRecordStore = ({ dataDir }) => {
  const rootDir = path.join(dataDir, RECORDS_DIR_NAME, EVALUATIONS_DIR_NAME);
  const safeId = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

  const assertId = (evaluationId) => {
    if (!safeId.test(evaluationId) || evaluationId.length > 128) {
      throw new AgentFactoryError(
        AGENT_FACTORY_ERROR_CODES.invalidRequest,
        'evaluationId is not a safe record identifier',
      );
    }
  };

  const pathFor = (evaluationId) => {
    assertId(evaluationId);
    return path.join(rootDir, `${evaluationId}.json`);
  };

  const parseRecord = (content, filePath) => {
    let raw;
    try {
      raw = JSON.parse(content);
    } catch (error) {
      throw new AgentFactoryError(
        AGENT_FACTORY_ERROR_CODES.recordCorrupt,
        `evaluation record ${filePath} is not valid JSON: ${messageOf(error)}`,
      );
    }
    const parsed = EvaluationRecordSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AgentFactoryError(
        AGENT_FACTORY_ERROR_CODES.recordCorrupt,
        `evaluation record ${filePath} does not match its contract: ${parsed.error.message}`,
      );
    }
    return parsed.data;
  };

  const write = async (record) => {
    const parsed = EvaluationRecordSchema.parse(record);
    const filePath = pathFor(parsed.evaluationId);
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      return parsed;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      const existing = parseRecord(await readFile(filePath, 'utf8'), filePath);
      if (sha256(existing) === sha256(parsed)) return existing;
      throw new AgentFactoryError(
        AGENT_FACTORY_ERROR_CODES.recordConflict,
        `evaluation record ${parsed.evaluationId} already exists with different content`,
      );
    }
  };

  const read = async (evaluationId) => {
    const filePath = pathFor(evaluationId);
    try {
      return parseRecord(await readFile(filePath, 'utf8'), filePath);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      throw new AgentFactoryError(
        AGENT_FACTORY_ERROR_CODES.recordNotFound,
        `evaluation record ${evaluationId} was not found`,
      );
    }
  };

  const list = async () => {
    let entries;
    try {
      entries = await readdir(rootDir, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
    const records = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const filePath = path.join(rootDir, entry.name);
      records.push(parseRecord(await readFile(filePath, 'utf8'), filePath));
    }
    records.sort((left, right) => (
      left.createdAt - right.createdAt || left.evaluationId.localeCompare(right.evaluationId)
    ));
    return records;
  };

  const latestForKey = async (key) => {
    if (!isPlainObject(key)) return null;
    const records = await list();
    const matching = records.filter((record) => (
      record.scorecard.key.agentId === key.agentId
      && record.scorecard.key.version === key.version
      && record.scorecard.key.model === key.model
      && record.scorecard.key.sourceRevision === key.sourceRevision
    ));
    return matching.at(-1) ?? null;
  };

  return {
    rootDir,
    pathFor,
    write,
    read,
    list,
    latestForKey,
    findByKey: latestForKey,
  };
};

const unwrapRequest = (input) => (
  isPlainObject(input) && isPlainObject(input.request) ? input.request : input
);

const parseEvaluationInput = (input) => {
  const raw = unwrapRequest(input);
  if (!isPlainObject(raw)) throw invalid('an agent evaluation request is required');
  const rawSnapshot = raw.snapshot;
  const rawRunner = raw.runFixture;
  const rawProbe = raw.probeModel;
  const rawSessionClient = raw.openCodeSessionClient;
  if (rawProbe !== undefined && !isFunctionValue(rawProbe)) {
    throw invalid('probeModel must be a function when supplied');
  }
  if (rawSessionClient !== undefined && !isFunctionValue(rawSessionClient)) {
    throw invalid('openCodeSessionClient must be a function when supplied');
  }
  const request = { ...raw };
  if (request.definition === undefined && request.candidate !== undefined) {
    request.definition = request.candidate;
  }
  if (request.fixtures === undefined && request.cases !== undefined) {
    request.fixtures = request.cases;
  }
  if (request.parentSessionID === undefined) {
    request.parentSessionID = request.parentSessionId
      ?? request.parent?.sessionID
      ?? request.parent?.id;
  }
  delete request.candidate;
  delete request.cases;
  delete request.parentSessionId;
  delete request.parent;
  delete request.snapshot;
  delete request.runFixture;
  delete request.probeModel;
  delete request.openCodeSessionClient;
  const parsed = EvaluationRequestSchema.safeParse(request);
  if (!parsed.success) {
    throw invalid(`agent evaluation request is invalid: ${parsed.error.message}`, {
      issues: parsed.error.issues,
    });
  }
  return {
    definition: parsed.data.definition,
    fixtures: parsed.data.fixtures,
    parentSessionID: parsed.data.parentSessionID,
    title: parsed.data.title,
    caps: parsed.data.caps,
    snapshot: rawSnapshot,
    runFixture: rawRunner,
    probeModel: rawProbe,
    openCodeSessionClient: rawSessionClient,
  };
};

const persistRecord = async (recordStore, record) => {
  const parsed = EvaluationRecordSchema.parse(record);
  if (recordStore === null) return parsed;
  const stored = {
    ...parsed,
    persistence: {
      status: 'stored',
      path: recordStore.pathFor(parsed.evaluationId),
      error: null,
    },
  };
  const validated = EvaluationRecordSchema.parse(stored);
  try {
    return await recordStore.write(validated);
  } catch (error) {
    return EvaluationRecordSchema.parse({
      ...validated,
      result: 'fail',
      status: 'draft',
      stage: 'persistence',
      findings: [
        ...validated.findings,
        {
          code: 'evaluation_record_not_persisted',
          message: `evaluation record could not be stored: ${messageOf(error)}`,
          severity: 'error',
          stage: 'persistence',
          caseId: null,
          checkId: null,
        },
      ],
      persistence: {
        status: 'failed',
        path: null,
        error: messageOf(error),
      },
    });
  }
};

/**
 * Build one Agent Factory service. The library is read-only; `dataDir` owns
 * scorecards. `openCodeSessionClient` is the caller's canonical, directory-
 * scoped client. The evaluator never constructs a model client and never saves
 * a definition.
 */
export function createAgentFactory(options = {}) {
  if (!isPlainObject(options)) throw invalid('agent factory options are required');
  const dataDir = asNonEmptyString(options.dataDir);
  if (dataDir === null) throw invalid('agent factory requires a data directory');
  const library = options.library;
  if (!isPlainObject(library) || !(library.listDefinitionsReadOnly instanceof Function)) {
    throw invalid('the agent library must expose listDefinitionsReadOnly');
  }
  const openCodeSessionClient = options.openCodeSessionClient;
  if (openCodeSessionClient !== undefined && !(openCodeSessionClient instanceof Function)) {
    throw invalid('openCodeSessionClient must be a function when supplied');
  }
  const recordStore = options.recordStore === null
    ? null
    : (options.recordStore ?? createEvaluationRecordStore({ dataDir }));
  if (
    recordStore !== null
    && (
      !(recordStore.write instanceof Function)
      || !(recordStore.pathFor instanceof Function)
      || !(recordStore.latestForKey instanceof Function)
    )
  ) {
    throw invalid('recordStore must expose write, pathFor and latestForKey');
  }
  const sandboxRoot = asNonEmptyString(options.sandboxRoot) ?? DEFAULT_SANDBOX_PARENT;
  const now = isFunctionValue(options.now) ? options.now : Date.now;
  const createEvaluationId = isFunctionValue(options.createEvaluationId)
    ? options.createEvaluationId
    : () => `eval_${randomUUID()}`;
  const createSnapshotId = isFunctionValue(options.createSnapshotId)
    ? options.createSnapshotId
    : () => `snap_${randomUUID()}`;
  const probeModel = isFunctionValue(options.probeModel) ? options.probeModel : null;
  const configuredRunner = isFunctionValue(options.runFixture) ? options.runFixture : deterministicFixtureRunner;

  const evaluate = async (rawInput) => {
    const input = parseEvaluationInput(rawInput);
    const caps = { ...DEFAULT_CAPS, ...(input.caps ?? {}) };
    const startedAt = now();
    const evaluationId = createEvaluationId();
    const normalized = normalizeCandidate(input.definition);
    const record = makeRecord({ evaluationId, startedAt, caps, normalized, snapshot: null });
    const runFixture = isFunctionValue(input.runFixture) ? input.runFixture : configuredRunner;
    record.evidence.deterministic = !isFunctionValue(input.runFixture) && !isFunctionValue(options.runFixture);

    if (normalized.modelError !== null) {
      return persistRecord(
        recordStore,
        failRecord(record, 'model', normalized.modelError.code, normalized.modelError.message),
      );
    }

    let snapshotResult;
    if (input.snapshot === undefined || input.snapshot === null) {
      try {
        snapshotResult = { snapshot: buildSnapshot({ normalized, now, createSnapshotId }) };
      } catch (error) {
        return persistRecord(
          recordStore,
          failRecord(record, 'validation', 'invalid_candidate_snapshot', `candidate snapshot could not be built: ${messageOf(error)}`),
        );
      }
    } else {
      snapshotResult = validateProvidedSnapshot(input.snapshot, normalized);
    }
    if (snapshotResult.error !== undefined) {
      record.candidate = candidateEvidence(normalized, snapshotResult.snapshot);
      record.scorecard.key.model = normalized.modelText;
      record.scorecard.key.sourceRevision = record.candidate.sourceRevision;
      const failed = failRecord(
        record,
        'validation',
        snapshotResult.error.code,
        snapshotResult.error.message,
      );
      return persistRecord(recordStore, failed);
    }
    const snapshot = snapshotResult.snapshot;
    record.candidate = candidateEvidence(normalized, snapshot);
    record.scorecard.key.model = normalized.modelText;
    record.scorecard.key.sourceRevision = record.candidate.sourceRevision;

    let definitions;
    let snapshots;
    try {
      const loaded = await loadDiscoverableLibrary(library);
      definitions = loaded.definitions;
      snapshots = loaded.snapshots;
      record.evidence.warnings.push(...loaded.warnings);
    } catch (error) {
      return persistRecord(
        recordStore,
        failRecord(record, 'library', 'agent_library_unavailable', `the agent library could not be read: ${messageOf(error)}`),
      );
    }

    let discovery;
    try {
      discovery = discoverAgentCapability({
        request: discoveryRequest(normalized),
        definitions,
        snapshots,
        warnings: record.evidence.warnings,
      });
    } catch (error) {
      return persistRecord(
        recordStore,
        failRecord(record, 'duplicate', 'agent_duplicate_check_failed', `the duplicate check failed: ${messageOf(error)}`),
      );
    }
    record.evidence.duplicateCheck = discovery.duplicateCheck;
    if (discovery.duplicateCheck !== null && discovery.duplicateCheck.rejected === true) {
      const reason = discovery.duplicateCheck.reason ?? 'duplicate';
      return persistRecord(
        recordStore,
        failRecord(
          record,
          'duplicate',
          'candidate_duplicate',
          `candidate ${normalized.agentName} duplicates ${discovery.duplicateCheck.matchedAgentName ?? 'an existing agent'} (${reason})`,
        ),
      );
    }

    const activeProbe = isFunctionValue(input.probeModel) ? input.probeModel : probeModel;
    const availability = await availabilityOf(activeProbe, normalized.binding);
    record.evidence.availability = availability;
    if (!availability.checked) {
      addFinding(record, {
        code: 'model_availability_not_checked',
        message: availability.reason ?? 'model availability was not checked',
        severity: 'warning',
        stage: 'model',
      });
    } else if (availability.available !== true) {
      return persistRecord(
        recordStore,
        failRecord(
          record,
          'model',
          'agent_model_unavailable',
          `model ${normalized.modelText} is unavailable: ${availability.reason ?? 'no reason reported'}`,
        ),
      );
    }

    if (input.fixtures.length > caps.maxTurns) {
      return persistRecord(
        recordStore,
        failRecord(
          record,
          'budget',
          'evaluation_turn_budget_exceeded',
          `evaluation has ${input.fixtures.length} fixtures but maxTurns is ${caps.maxTurns}`,
        ),
      );
    }
    if (now() > record.budget.deadlineAt) {
      record.budget.exceeded = true;
      return persistRecord(
        recordStore,
        failRecord(
          record,
          'budget',
          'evaluation_deadline_exceeded',
          `evaluation deadline of ${caps.deadlineMs}ms was already exceeded before the session`,
        ),
      );
    }
    const sessionClient = isFunctionValue(input.openCodeSessionClient)
      ? input.openCodeSessionClient
      : openCodeSessionClient;
    if (!(sessionClient instanceof Function)) {
      return persistRecord(
        recordStore,
        failRecord(
          record,
          'session',
          'evaluation_session_factory_unavailable',
          'an openCodeSessionClient is required to create the bounded evaluation session',
        ),
      );
    }

    let sandbox = null;
    let cleanup = null;
    let sessionFailure = null;
    let sandboxFailure = null;
    try {
      try {
        sandbox = await createEvaluationSandbox({
          sandboxRoot,
          evaluationId,
          normalized,
          snapshot,
          now,
        });
      } catch (error) {
        sandboxFailure = error;
      }

      if (sandbox !== null) {
        record.evidence.sandbox = sandboxEvidence(sandbox);
        const fallbackEntry = normalized.fallback.entries[0];
        const fallbackSelection = fallbackEntry === undefined ? null : normalizeModelValue(fallbackEntry.model);
        const fallbackBinding = fallbackSelection === null ? null : bindingOf(fallbackSelection);
        const sessionInput = {
          openCodeSessionClient: async ({ directory }) => sessionClient({
            directory,
            profile: sandbox.env,
          }),
          workspaceDirectory: sandbox.project,
          parent: { sessionID: input.parentSessionID },
          title: input.title ?? `Agent evaluation: ${normalized.agentName}`,
          agent: normalized.agentName,
          model: normalized.binding,
          definition: {
            snapshotId: snapshot.snapshotId,
            contentHash: snapshot.contentHash,
            content: snapshotContent(snapshot),
          },
          run: { evaluationId },
          task: { evaluationId },
        };
        if (fallbackBinding !== null) sessionInput.fallbackModel = fallbackBinding;

        let session = null;
        try {
          session = await withDeadline(
            () => createWorkspaceSession(sessionInput),
            { deadlineAt: record.budget.deadlineAt, now },
          );
        } catch (error) {
          sessionFailure = error;
        }

        if (session !== null) {
          record.evidence.session = sessionEvidence(session);
          if (fallbackBinding !== null && sameBindingValue(record.evidence.session.selectionModel, fallbackBinding)) {
            record.evidence.session.fallbackUsed = true;
          }
          record.evaluated = true;
          const cases = [];
          record.evidence.cases = cases;

          for (const fixture of input.fixtures) {
            if (record.budget.tokensUsed > caps.maxTokens) break;
            if (record.budget.turnsUsed >= caps.maxTurns) {
              record.budget.exceeded = true;
              failRecord(record, 'budget', 'evaluation_turn_budget_exceeded', `maxTurns ${caps.maxTurns} was exhausted`);
              break;
            }
            if (now() > record.budget.deadlineAt) {
              record.budget.exceeded = true;
              failRecord(record, 'budget', 'evaluation_deadline_exceeded', `evaluation deadline of ${caps.deadlineMs}ms was exceeded`);
              break;
            }
            record.budget.turnsUsed += 1;

            let output;
            try {
              const rawOutput = await withDeadline(
                (signal) => runFixture({
                  evaluationId,
                  fixture,
                  definition: normalized.record,
                  snapshot,
                  sandbox: {
                    root: sandbox.root,
                    profile: sandbox.profile,
                    project: sandbox.project,
                    env: sandbox.env,
                  },
                  session: record.evidence.session,
                  deadlineAt: record.budget.deadlineAt,
                  signal,
                }),
                { deadlineAt: record.budget.deadlineAt, now },
              );
              output = normalizeRunnerOutput(rawOutput);
            } catch (error) {
              if (error instanceof EvaluationDeadlineError) {
                record.budget.exceeded = true;
                cases.push({
                  caseId: fixture.id,
                  status: 'skipped',
                  checks: [],
                  outputHash: null,
                  tokens: 0,
                  error: 'evaluation deadline exceeded',
                });
                failRecord(record, 'budget', 'evaluation_deadline_exceeded', `evaluation deadline of ${caps.deadlineMs}ms was exceeded during fixture ${fixture.id}`);
                break;
              }
              cases.push({
                caseId: fixture.id,
                status: 'error',
                checks: [],
                outputHash: null,
                tokens: 0,
                error: messageOf(error),
              });
              addFinding(record, {
                code: 'fixture_runner_failed',
                message: `fixture ${fixture.id} failed: ${messageOf(error)}`,
                severity: 'error',
                stage: 'complete',
                caseId: fixture.id,
              });
              continue;
            }

            const tokens = output.tokens ?? 0;
            record.budget.tokensUsed += tokens;
            const outputHash = sha256({
              text: output.text ?? null,
              json: output.json ?? null,
              artifacts: artifactsOf(output),
            });
            if (record.budget.tokensUsed > caps.maxTokens) {
              record.budget.exceeded = true;
              cases.push({
                caseId: fixture.id,
                status: 'skipped',
                checks: [],
                outputHash,
                tokens,
                error: `token budget ${caps.maxTokens} exceeded`,
              });
              failRecord(record, 'budget', 'evaluation_token_budget_exceeded', `token budget ${caps.maxTokens} was exceeded`);
              break;
            }

            const text = textOf(output);
            const checks = [
              ...outputContractChecks(normalized.outputContract, output, fixture.id, text),
              ...fixture.checks.map((check) => fixtureCheckResult(check, output, fixture.id)),
            ];
            const passed = checks.every((check) => check.status === 'pass');
            cases.push({
              caseId: fixture.id,
              status: passed ? 'pass' : 'fail',
              checks,
              outputHash,
              tokens,
              error: null,
            });
            for (const check of checks) {
              if (check.status === 'pass') continue;
              addFinding(record, {
                code: check.source === 'contract' ? 'output_contract_failed' : 'fixture_check_failed',
                message: check.message ?? `check ${check.checkId} failed`,
                severity: 'error',
                stage: 'complete',
                caseId: fixture.id,
                checkId: check.checkId,
              });
            }
          }

          record.evidence.acceptanceCriteria = acceptanceResults(
            normalized.outputContract.acceptanceCriteria,
            cases,
          );
          for (const criterion of record.evidence.acceptanceCriteria) {
            if (criterion.status === 'pass') continue;
            addFinding(record, {
              code: 'acceptance_criterion_unverified',
              message: criterion.status === 'unverified'
                ? `acceptance criterion "${criterion.criterion}" has no covering fixture check`
                : `acceptance criterion "${criterion.criterion}" is not satisfied`,
              severity: 'error',
              stage: 'complete',
            });
          }
        }
      }
    } catch (error) {
      failRecord(record, 'complete', 'evaluation_failed', `evaluation failed unexpectedly: ${messageOf(error)}`);
    } finally {
      cleanup = await cleanupEvaluationSandbox({ sandbox, sandboxRoot, evaluationId });
      if (record.evidence.sandbox !== null) {
        record.evidence.sandbox.cleaned = cleanup.cleaned;
        record.evidence.sandbox.retained = cleanup.retained;
        record.evidence.sandbox.reason = cleanup.reason;
      }
      if (!cleanup.cleaned) {
        failRecord(record, 'sandbox', 'evaluation_cleanup_failed', cleanup.reason ?? 'the evaluation sandbox could not be removed');
      }
    }

    if (sandboxFailure !== null) {
      failRecord(record, 'sandbox', 'evaluation_sandbox_failed', `the isolated evaluation profile could not be created: ${messageOf(sandboxFailure)}`);
    }
    if (sessionFailure instanceof EvaluationDeadlineError) {
      record.budget.exceeded = true;
      failRecord(record, 'budget', 'evaluation_deadline_exceeded', `evaluation deadline of ${caps.deadlineMs}ms was exceeded while creating the session`);
    } else if (sessionFailure !== null) {
      const code = sessionFailure instanceof Error && 'code' in sessionFailure && isString(sessionFailure.code)
        ? sessionFailure.code
        : 'evaluation_session_failed';
      failRecord(record, 'session', code, `the canonical session factory refused the evaluation session: ${messageOf(sessionFailure)}`);
    }

    const allChecks = record.evidence.cases.flatMap((caseResult) => caseResult.checks);
    const criteria = record.evidence.acceptanceCriteria;
    const passedChecks = allChecks.filter((check) => check.status === 'pass').length
      + criteria.filter((criterion) => criterion.status === 'pass').length;
    const totalChecks = allChecks.length + criteria.length;
    const failedChecks = totalChecks - passedChecks;
    record.scorecard.checks = { total: totalChecks, passed: passedChecks, failed: failedChecks };
    record.scorecard.score = totalChecks === 0 ? 0 : Number((passedChecks / totalChecks).toFixed(4));

    const caseErrors = record.evidence.cases.some((caseResult) => caseResult.status === 'error');
    const hasErrorFinding = record.findings.some((finding) => finding.severity === 'error');
    const hasSkipped = record.evidence.cases.some((caseResult) => caseResult.status === 'skipped');
    if (
      failedChecks === 0
      && !caseErrors
      && !hasSkipped
      && record.evidence.cases.length > 0
      && !hasErrorFinding
    ) {
      record.result = 'pass';
      record.status = 'eligible';
      record.stage = 'complete';
    } else {
      record.result = 'fail';
      record.status = 'draft';
      if (record.stage === 'validation') record.stage = 'complete';
    }

    return persistRecord(recordStore, record);
  };

  return {
    dataDir,
    sandboxRoot,
    recordStore,
    evaluationStore: recordStore,
    evaluate,
    evaluateCandidate: evaluate,
    evaluateDefinition: evaluate,
  };
}

export { createEvaluationRecordStore };
