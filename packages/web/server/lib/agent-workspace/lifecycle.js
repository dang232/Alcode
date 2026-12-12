/**
 * AI HR agent lifecycle — discovery, evaluation, save, instantiate and manage.
 *
 * This service composes the owners that already exist: `ai-hr.js` decides
 * reuse/add-instance/gap, `factory.js` validates and evaluates deterministically,
 * `library.js` owns definition versions and immutable snapshots, and
 * `sessions.js` is the only child-session factory. It adds no second agent
 * store: the only new durable data is an append-only audit log that references
 * library ids and hashes, lives under `<dataDir>/agent-workspace/lifecycle/`,
 * and never contains instructions or copied definitions.
 *
 * Creation order is deliberate: discovery first (a duplicate is a reuse, not a
 * creation), then the per-run/window cap reservation (before any evaluation or
 * session exists), then the visible AI HR session, then the Factory evaluation,
 * then the library save only when the evaluation passed. A failed evaluation is
 * returned as a draft and never written to the library.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { asNonEmptyString, isPlainObject, isString } from '../shared/guards.js';
import { formatModelSelection, parseModelSelection } from '../opencode/config-v2.js';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import { snapshotContentHash } from './contracts.js';
import { definitionIdForAgentName } from './library.js';
import { createWorkspaceSession } from './sessions.js';

const LIFECYCLE_VERSION = 1;
const LIFECYCLE_DIR_NAME = 'agent-workspace';
const LIFECYCLE_SUBDIR_NAME = 'lifecycle';
const AUDIT_DIR_NAME = 'audit';
const AUDIT_FILE_SUFFIX = '.json';
const SAFE_AUDIT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PRECEDENCE_ORDER = ['run', 'project', 'team', 'agent', 'workspace', 'builtin'];

const DEFAULT_CAPS = Object.freeze({
  maxCreationsPerRun: 5,
  maxCreationsPerWindow: 20,
  windowMs: 24 * 60 * 60 * 1000,
});

const AUDIT_EVENTS = [
  'creation_started',
  'creation_saved',
  'creation_draft',
  'creation_failed',
  'creation_denied',
  'creation_reused',
  'instantiated',
  'usage_reported',
  'version_improved',
  'version_rolled_back',
  'retired',
];

const AUDIT_STATUSES = [
  'started',
  'saved',
  'draft',
  'failed',
  'denied',
  'reused',
  'instantiated',
  'reported',
  'improved',
  'rolled_back',
  'retired',
];

const OUTCOMES = ['success', 'failure', 'cancelled'];
const SCOPES = ['builtin', 'organization', 'personal', 'project'];

export const AGENT_LIFECYCLE_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_agent_lifecycle_request',
  organizationPublishRequiresAdmin: 'organization_publish_requires_admin',
  creationCapReached: 'agent_creation_cap_reached',
  definitionNotActive: 'agent_definition_not_active',
  savedSnapshotMismatch: 'saved_snapshot_mismatch',
  evaluationUsedFallback: 'evaluation_used_fallback',
  auditCorrupt: 'corrupt_lifecycle_audit',
  auditLocked: 'lifecycle_audit_locked',
  auditConflict: 'lifecycle_audit_conflict',
  auditWriteFailed: 'lifecycle_audit_write_failed',
  evaluationStoreUnavailable: 'lifecycle_evaluation_store_unavailable',
});

export class AgentLifecycleError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'AgentLifecycleError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

const invalid = (message, details) =>
  new AgentLifecycleError(AGENT_LIFECYCLE_ERROR_CODES.invalidRequest, message, details);

const NonEmptyStringSchema = z.string().trim().min(1);
const ParentSchema = z.object({
  sessionID: NonEmptyStringSchema.optional(),
  id: NonEmptyStringSchema.optional(),
}).passthrough().optional();
const ParentFields = {
  parentSessionID: NonEmptyStringSchema.optional(),
  parentSessionId: NonEmptyStringSchema.optional(),
  parent: ParentSchema,
};

const ProposalSchema = z.object({
  agentName: NonEmptyStringSchema,
  scope: z.enum(SCOPES).optional(),
}).passthrough();

const FixtureSchema = z.object({}).passthrough();

const CreationRequestSchema = z.object({
  ...ParentFields,
  runId: NonEmptyStringSchema.optional(),
  title: NonEmptyStringSchema.optional(),
  proposal: ProposalSchema,
  fixtures: z.array(FixtureSchema).min(1).max(12),
  discovery: z.object({}).passthrough().optional(),
  evaluationCaps: z.object({}).passthrough().optional(),
  organizationPublish: z.boolean().optional(),
}).strict();

const InstantiateRequestSchema = z.object({
  ...ParentFields,
  snapshotId: NonEmptyStringSchema.optional(),
  runId: NonEmptyStringSchema.optional(),
  title: NonEmptyStringSchema.optional(),
  prompt: NonEmptyStringSchema.optional(),
  worktreeDirectory: NonEmptyStringSchema.optional(),
  run: z.object({}).passthrough().optional(),
  task: z.object({}).passthrough().optional(),
}).strict();

const ImproveRequestSchema = z.object({
  ...ParentFields,
  runId: NonEmptyStringSchema.optional(),
  title: NonEmptyStringSchema.optional(),
  updates: z.object({}).passthrough(),
}).strict();

const RollbackRequestSchema = z.object({
  ...ParentFields,
  runId: NonEmptyStringSchema.optional(),
  title: NonEmptyStringSchema.optional(),
  snapshotId: NonEmptyStringSchema.optional(),
}).strict();

const RetireRequestSchema = z.object({
  ...ParentFields,
  runId: NonEmptyStringSchema.optional(),
  title: NonEmptyStringSchema.optional(),
  mode: z.enum(['archive', 'disable']).default('archive'),
}).strict();

const UsageRequestSchema = z.object({
  runId: NonEmptyStringSchema,
  sessionID: NonEmptyStringSchema.optional(),
  outcome: z.enum(OUTCOMES),
  failureReason: z.string().optional(),
  tokensUsed: z.number().int().nonnegative().optional(),
}).strict();

const ObservationQuerySchema = z.object({
  definitionId: NonEmptyStringSchema.optional(),
  agentName: NonEmptyStringSchema.optional(),
  runId: NonEmptyStringSchema.optional(),
  event: z.enum(AUDIT_EVENTS).optional(),
  limit: z.number().int().positive().max(500).optional(),
}).strict();

const AuditRecordSchema = z.object({
  version: z.literal(LIFECYCLE_VERSION),
  auditId: NonEmptyStringSchema,
  at: z.number().int().positive(),
  event: z.enum(AUDIT_EVENTS),
  status: z.enum(AUDIT_STATUSES),
  runId: NonEmptyStringSchema.optional(),
  parentSessionID: NonEmptyStringSchema.optional(),
  hrSessionID: NonEmptyStringSchema.optional(),
  agentName: NonEmptyStringSchema.optional(),
  definitionId: NonEmptyStringSchema.optional(),
  snapshotId: NonEmptyStringSchema.optional(),
  snapshotHash: NonEmptyStringSchema.optional(),
  evaluationId: NonEmptyStringSchema.optional(),
  sessionID: NonEmptyStringSchema.optional(),
  decision: z.enum(['reuse', 'add-instance', 'gap']).optional(),
  reason: z.string().optional(),
  score: z.number().min(0).max(1).optional(),
  matchedAgentName: NonEmptyStringSchema.optional(),
  evaluationStatus: z.enum(['unrated', 'pending', 'passed', 'failed']).optional(),
  scope: z.enum(SCOPES).optional(),
  definitionVersion: z.number().int().positive().optional(),
  outcome: z.enum(OUTCOMES).optional(),
  tokensUsed: z.number().int().nonnegative().optional(),
  failureReason: z.string().optional(),
  message: z.string().optional(),
}).strict();

const parseWith = (schema, input, label) => {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw invalid(`${label} is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
};

const errorCode = (error) => {
  if (!(error instanceof Error)) return null;
  return isString(error.code) ? String(error.code) : null;
};

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

const parentSessionIDOf = (request) => (
  asNonEmptyString(request.parentSessionID)
  ?? asNonEmptyString(request.parentSessionId)
  ?? asNonEmptyString(request.parent?.sessionID)
  ?? asNonEmptyString(request.parent?.id)
);

const requireParent = (request) => {
  const parentSessionID = parentSessionIDOf(request);
  if (parentSessionID === null) throw invalid('a parent session identity is required');
  return parentSessionID;
};

const requireWorkspace = (workspaceDirectory) => {
  if (workspaceDirectory === null) {
    throw invalid('a workspace directory is required for agent lifecycle sessions');
  }
};

const resolveRunId = (request, parentSessionID) => asNonEmptyString(request.runId) ?? parentSessionID;

const lifecycleHome = (dataDir) => path.join(
  dataDir,
  LIFECYCLE_DIR_NAME,
  LIFECYCLE_SUBDIR_NAME,
);

const precedenceForScope = (scope) => ({
  order: [...PRECEDENCE_ORDER],
  effectiveLayer: scope === 'project' ? 'project' : scope === 'organization' ? 'workspace' : 'agent',
});

const sameValue = (left, right) => snapshotContentHash({ value: left }) === snapshotContentHash({ value: right });

const definitionView = (definition) => ({
  ...definition,
  isBuiltIn: definition.scope === 'builtin',
  readOnly: definition.scope === 'builtin',
});

const snapshotSummary = (snapshot) => ({
  snapshotId: snapshot.snapshotId,
  definitionId: snapshot.definitionId,
  definitionVersion: snapshot.definitionVersion,
  contentHash: snapshot.contentHash,
  capturedAt: snapshot.capturedAt,
  model: snapshot.model,
  tags: snapshot.tags,
  domains: snapshot.domains,
  sourceConfigHash: snapshot.sourceConfigHash,
});

const sessionView = (session) => ({
  sessionID: session.sessionID,
  parentID: session.parentID,
  title: session.title,
  directory: session.directory,
  selectionAgent: session.selectionAgent,
  selectionModel: session.selectionModel,
  actualAgent: session.actualAgent,
  actualModel: session.actualModel,
  visible: true,
  definition: session.definition === null || session.definition === undefined
    ? null
    : {
      snapshotId: session.definition.id,
      contentHash: session.definition.hash,
    },
});

const hrSessionView = (session) => ({
  sessionID: session.sessionID,
  parentID: session.parentID,
  title: session.title,
  directory: session.directory,
  selectionAgent: session.selectionAgent,
  selectionModel: session.selectionModel,
  visible: session.visible === true,
  definition: session.definition,
});

const auditFilePath = (rootDir, auditId) => {
  if (!SAFE_AUDIT_ID.test(auditId) || auditId.length > 128) {
    throw new AgentLifecycleError(
      AGENT_LIFECYCLE_ERROR_CODES.auditCorrupt,
      'auditId is not a safe record identifier',
    );
  }
  return path.join(rootDir, `${auditId}${AUDIT_FILE_SUFFIX}`);
};

const parseAuditRecord = (content, filePath) => {
  let raw;
  try {
    raw = JSON.parse(content);
  } catch (error) {
    throw new AgentLifecycleError(
      AGENT_LIFECYCLE_ERROR_CODES.auditCorrupt,
      `audit record ${filePath} is not valid JSON: ${messageOf(error)}`,
    );
  }
  const parsed = AuditRecordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AgentLifecycleError(
      AGENT_LIFECYCLE_ERROR_CODES.auditCorrupt,
      `audit record ${filePath} does not match its contract: ${parsed.error.message}`,
    );
  }
  const expectedName = `${parsed.data.auditId}${AUDIT_FILE_SUFFIX}`;
  if (path.basename(filePath) !== expectedName) {
    throw new AgentLifecycleError(
      AGENT_LIFECYCLE_ERROR_CODES.auditCorrupt,
      `audit record ${filePath} does not match its file identity`,
    );
  }
  return parsed.data;
};

const createAuditStore = ({ dataDir, now }) => {
  const rootDir = lifecycleHome(dataDir);
  const auditDir = path.join(rootDir, AUDIT_DIR_NAME);
  const lockPath = path.join(rootDir, `${AUDIT_DIR_NAME}.lock`);

  const withLock = async (operation) => {
    try {
      return await withSourceControlFileLock(lockPath, operation);
    } catch (error) {
      if (error instanceof AgentLifecycleError) throw error;
      const code = errorCode(error);
      if (code === 'SOURCE_CONTROL_LOCK_BUSY') {
        throw new AgentLifecycleError(
          AGENT_LIFECYCLE_ERROR_CODES.auditLocked,
          'the lifecycle audit log is busy; retry in a moment',
          { cause: error },
        );
      }
      throw new AgentLifecycleError(
        AGENT_LIFECYCLE_ERROR_CODES.auditWriteFailed,
        `the lifecycle audit log operation failed: ${messageOf(error)}`,
        { cause: error },
      );
    }
  };

  const readUnlocked = async () => {
    let entries;
    try {
      entries = await fs.promises.readdir(auditDir, { withFileTypes: true });
    } catch (error) {
      if (error instanceof Error && isString(error.code) && error.code === 'ENOENT') return [];
      throw new AgentLifecycleError(
        AGENT_LIFECYCLE_ERROR_CODES.auditWriteFailed,
        `the lifecycle audit log is unreadable: ${messageOf(error)}`,
        { cause: error },
      );
    }
    const records = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(AUDIT_FILE_SUFFIX) || entry.name.startsWith('.')) continue;
      const filePath = path.join(auditDir, entry.name);
      const content = await fs.promises.readFile(filePath, 'utf8');
      records.push(parseAuditRecord(content, filePath));
    }
    records.sort((left, right) => (
      left.at - right.at || left.auditId.localeCompare(right.auditId)
    ));
    return records;
  };

  const writeUnlocked = async (input) => {
    const parsed = AuditRecordSchema.parse(input);
    const filePath = auditFilePath(auditDir, parsed.auditId);
    await fs.promises.mkdir(auditDir, { recursive: true, mode: 0o700 });
    try {
      await fs.promises.writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
      return parsed;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EEXIST') {
        throw new AgentLifecycleError(
          AGENT_LIFECYCLE_ERROR_CODES.auditConflict,
          `audit record ${parsed.auditId} already exists`,
        );
      }
      throw new AgentLifecycleError(
        AGENT_LIFECYCLE_ERROR_CODES.auditWriteFailed,
        `audit record ${parsed.auditId} could not be written: ${messageOf(error)}`,
        { cause: error },
      );
    }
  };

  const makeRecord = (input) => ({
    version: LIFECYCLE_VERSION,
    auditId: input.auditId ?? `aud_${randomUUID()}`,
    at: now(),
    ...input,
  });

  return {
    rootDir,
    auditDir,
    makeRecord,
    async write(input) {
      return withLock(async () => writeUnlocked(input));
    },
    async list() {
      return withLock(readUnlocked);
    },
    /**
     * One atomic read-decide-write transaction. Creation caps need the count
     * and the reservation record under the same lock or two callers can both
     * pass the last slot.
     */
    async reserveCreation(decide) {
      return withLock(async () => decide({
        list: readUnlocked,
        write: writeUnlocked,
      }));
    },
  };
};

const buildAuditInput = ({
  event,
  status,
  runId,
  parentSessionID,
  hrSessionID,
  agentName,
  definitionId,
  snapshotId,
  snapshotHash,
  evaluationId,
  sessionID,
  decision,
  reason,
  score,
  matchedAgentName,
  evaluationStatus,
  scope,
  definitionVersion,
  outcome,
  tokensUsed,
  failureReason,
  message,
}) => ({
  event,
  status,
  runId,
  parentSessionID,
  hrSessionID,
  agentName,
  definitionId,
  snapshotId,
  snapshotHash,
  evaluationId,
  sessionID,
  decision,
  reason,
  score,
  matchedAgentName,
  evaluationStatus,
  scope,
  definitionVersion,
  outcome,
  tokensUsed,
  failureReason,
  message,
});

const normalizeCap = (value, fallback) => {
  if (value === undefined) return fallback;
  const parsed = z.number().int().positive().safeParse(value);
  if (!parsed.success) throw invalid('lifecycle caps must be positive integers');
  return parsed.data;
};

const resolveCaps = (input) => {
  const source = isPlainObject(input) ? input : {};
  const caps = {
    maxCreationsPerRun: normalizeCap(source.maxCreationsPerRun, DEFAULT_CAPS.maxCreationsPerRun),
    maxCreationsPerWindow: normalizeCap(source.maxCreationsPerWindow, DEFAULT_CAPS.maxCreationsPerWindow),
    windowMs: normalizeCap(source.windowMs, DEFAULT_CAPS.windowMs),
  };
  return Object.freeze(caps);
};

const compareExecutionContract = (evaluation, candidate, record, config) => {
  const snapshot = evaluation.candidate.snapshot;
  if (!isPlainObject(snapshot)) {
    return { fields: ['snapshot'], warnings: [] };
  }
  const expectedModel = parseModelSelection(config.model);
  const fields = [];
  if (snapshot.agentName !== candidate.agentName) fields.push('agentName');
  if (snapshot.definitionId !== candidate.definitionId) fields.push('definitionId');
  if (snapshot.definitionVersion !== 1) fields.push('definitionVersion');
  if (snapshot.instructions !== record.instructions) fields.push('instructions');
  if (!sameValue(snapshot.model, expectedModel)) fields.push('model');
  if (!sameValue(snapshot.parameters, record.parameters)) fields.push('parameters');
  if (!sameValue(snapshot.outputContract, record.outputContract)) fields.push('outputContract');
  if (!sameValue(snapshot.tags, record.tags)) fields.push('tags');
  if (!sameValue(snapshot.domains, record.domains)) fields.push('domains');
  if (!sameValue(snapshot.skills, record.skills)) fields.push('skills');
  if (!sameValue(snapshot.knowledge, record.knowledge)) fields.push('knowledge');
  if (!sameValue(snapshot.precedence, precedenceForScope(record.scope))) fields.push('precedence');

  const warnings = [];
  if (isPlainObject(snapshot.fallback) && snapshot.fallback.policy === 'explicit') {
    warnings.push('the evaluation declared a fallback policy that the agent config layer does not persist');
  }
  return { fields, warnings };
};

const prepareSave = (evaluation) => {
  const candidate = evaluation.candidate;
  const record = candidate.definition;
  const model = formatModelSelection(record.model);
  if (model === null) {
    return {
      error: {
        code: AGENT_LIFECYCLE_ERROR_CODES.savedSnapshotMismatch,
        message: 'the evaluated candidate has no usable model binding to save',
      },
    };
  }
  const config = {
    system: record.instructions,
    model,
    mode: record.mode,
  };
  if (record.description !== null) config.description = record.description;
  if (Object.keys(record.parameters).length > 0) {
    config.request = { body: record.parameters };
  }
  const compared = compareExecutionContract(evaluation, candidate, record, config);
  if (compared.fields.length > 0) {
    return {
      error: {
        code: AGENT_LIFECYCLE_ERROR_CODES.savedSnapshotMismatch,
        message: `the saved snapshot would not match the evaluated definition (${compared.fields.join(', ')})`,
        details: { fields: compared.fields },
      },
    };
  }
  if (evaluation.evidence.session !== null && evaluation.evidence.session.fallbackUsed === true) {
    return {
      error: {
        code: AGENT_LIFECYCLE_ERROR_CODES.evaluationUsedFallback,
        message: 'the evaluation passed on a fallback model, so the saved primary model was never proven',
      },
    };
  }
  return {
    input: {
      agentName: record.agentName,
      displayName: record.displayName,
      description: record.description ?? undefined,
      scope: record.scope,
      config,
      lifecycle: 'active',
      tags: record.tags,
      domains: record.domains,
      outputContract: record.outputContract,
      evaluationStatus: 'passed',
      skills: record.skills,
      knowledge: record.knowledge,
    },
    warnings: compared.warnings,
  };
};

const summarizeUsage = (records) => {
  const starts = records.filter((record) => record.event === 'creation_started');
  const saves = records.filter((record) => record.event === 'creation_saved');
  const drafts = records.filter((record) => record.event === 'creation_draft');
  const denied = records.filter((record) => record.event === 'creation_denied');
  const reused = records.filter((record) => record.event === 'creation_reused');
  const instantiations = records.filter((record) => record.event === 'instantiated');
  const usage = records.filter((record) => record.event === 'usage_reported');
  const successes = usage.filter((record) => record.outcome === 'success');
  const failures = usage.filter((record) => record.outcome === 'failure');
  const cancelled = usage.filter((record) => record.outcome === 'cancelled');
  const failureReasons = [...new Set([
    ...drafts.map((record) => record.message).filter((value) => value !== undefined),
    ...failures.map((record) => record.failureReason ?? record.message).filter((value) => value !== undefined),
  ])];
  const usedAt = [...instantiations, ...usage].map((record) => record.at);
  const tokensUsed = usage.reduce((total, record) => total + (record.tokensUsed ?? 0), 0);
  return {
    creationsStarted: starts.length,
    creationsSaved: saves.length,
    drafts: drafts.length,
    denied: denied.length,
    reused: reused.length,
    instantiations: instantiations.length,
    successes: successes.length,
    failures: failures.length,
    cancelled: cancelled.length,
    tokensUsed,
    lastUsedAt: usedAt.length === 0 ? null : Math.max(...usedAt),
    failureReasons: failureReasons.slice(-5),
  };
};

const evaluationSummary = (record) => ({
  evaluationId: record.evaluationId,
  createdAt: record.createdAt,
  result: record.result,
  status: record.status,
  score: record.scorecard.score,
  model: record.scorecard.key.model,
  sourceRevision: record.scorecard.key.sourceRevision,
  saved: record.saved,
});

/**
 * Build the lifecycle service over the existing library, factory, AI HR and
 * session factory. Every durable definition write goes through `library`.
 */
export const createAgentLifecycle = (input = {}) => {
  if (!isPlainObject(input)) throw invalid('agent lifecycle options are required');
  const dataDir = asNonEmptyString(input.dataDir);
  if (dataDir === null) throw invalid('agent lifecycle requires a data directory');
  const library = input.library;
  if (!isPlainObject(library)) throw invalid('the agent library is required');
  for (const method of [
    'getDefinition',
    'createDefinition',
    'updateDefinition',
    'rollbackDefinition',
    'disableDefinition',
    'archiveDefinition',
    'listSnapshots',
    'getSnapshot',
  ]) {
    if (!(library[method] instanceof Function)) {
      throw invalid(`the agent library must expose ${method}`);
    }
  }
  const factory = input.factory;
  if (!isPlainObject(factory) || !(factory.evaluate instanceof Function)) {
    throw invalid('the Agent Factory is required');
  }
  const aiHr = input.aiHr;
  if (!isPlainObject(aiHr) || !(aiHr.openSession instanceof Function)) {
    throw invalid('the AI HR service is required');
  }
  const openCodeSessionClient = input.openCodeSessionClient;
  if (!(openCodeSessionClient instanceof Function)) {
    throw invalid('openCodeSessionClient is required to instantiate agents');
  }
  const workspaceDirectory = asNonEmptyString(input.workspaceDirectory);
  const now = input.now instanceof Function ? input.now : Date.now;
  const createAuditId = input.createAuditId instanceof Function
    ? input.createAuditId
    : () => `aud_${randomUUID()}`;
  const caps = resolveCaps(input.caps);
  const audit = createAuditStore({ dataDir, now });

  const recordAudit = async (fields) => audit.write(audit.makeRecord({
    ...fields,
    auditId: createAuditId(),
  }));

  const failureAudit = async (fields, primaryError) => {
    try {
      return await recordAudit(fields);
    } catch (auditError) {
      console.error(`[agent-lifecycle] audit write failed after ${fields.event}: ${messageOf(auditError)}; primary error: ${messageOf(primaryError)}`);
      return null;
    }
  };

  const openHrSession = async ({ parentSessionID, runId, title, task }) => {
    if (workspaceDirectory === null) {
      throw invalid('a workspace directory is required for the visible AI HR session');
    }
    try {
      const session = await aiHr.openSession({
        parentSessionID,
        title,
        run: { lifecycleRunId: runId },
        task,
      });
      return session;
    } catch (error) {
      if (error instanceof AgentLifecycleError) throw error;
      throw new AgentLifecycleError(
        'ai_hr_unavailable',
        `the visible AI HR session could not be opened: ${messageOf(error)}`,
        { cause: error },
      );
    }
  };

  const resolveExistingCandidate = async (candidate) => {
    const identifier = asNonEmptyString(candidate?.definitionId)
      ?? asNonEmptyString(candidate?.agentName);
    if (identifier === null) {
      throw new AgentLifecycleError(
        AGENT_LIFECYCLE_ERROR_CODES.invalidRequest,
        'AI HR returned a reuse decision without a usable definition identity',
      );
    }
    const definition = await library.getDefinition(identifier);
    if (definition.lifecycle !== 'active') {
      throw new AgentLifecycleError(
        AGENT_LIFECYCLE_ERROR_CODES.definitionNotActive,
        `agent definition ${definition.agentName} is ${definition.lifecycle}, not active`,
        { definitionId: definition.id, lifecycle: definition.lifecycle },
      );
    }
    return definition;
  };

  const create = async (rawRequest) => {
    const request = parseWith(CreationRequestSchema, rawRequest, 'agent creation request');
    requireWorkspace(workspaceDirectory);
    const parentSessionID = requireParent(request);
    const runId = resolveRunId(request, parentSessionID);
    if (request.organizationPublish === true || request.proposal.scope === 'organization') {
      throw new AgentLifecycleError(
        AGENT_LIFECYCLE_ERROR_CODES.organizationPublishRequiresAdmin,
        'organization publishing requires an administrator-controlled publishing path',
      );
    }

    const discovery = await aiHr.search({
      ...(request.discovery ?? {}),
      proposal: request.proposal,
    });
    if (discovery.decision !== 'gap') {
      const definition = await resolveExistingCandidate(discovery.candidate);
      const hrSession = await openHrSession({
        parentSessionID,
        runId,
        title: request.title ?? `AI HR: reuse ${definition.agentName}`,
        task: { operation: 'reuse', agentName: definition.agentName },
      });
      const auditRecord = await recordAudit(buildAuditInput({
        event: 'creation_reused',
        status: 'reused',
        runId,
        parentSessionID,
        hrSessionID: hrSession.sessionID,
        agentName: definition.agentName,
        definitionId: definition.id,
        snapshotId: definition.currentSnapshotId,
        snapshotHash: definition.currentSnapshotHash,
        decision: discovery.decision,
        reason: discovery.reason,
        score: discovery.candidate?.score,
        matchedAgentName: definition.agentName,
        evaluationStatus: definition.evaluationStatus,
        scope: definition.scope,
        definitionVersion: definition.definitionVersion,
      }));
      return {
        outcome: 'reused',
        reused: true,
        saved: false,
        runId,
        parentSessionID,
        decision: discovery.decision,
        reason: discovery.reason,
        hrSession: hrSessionView(hrSession),
        definition: definitionView(definition),
        snapshot: null,
        evaluation: null,
        audits: [auditRecord],
        warnings: discovery.warnings,
      };
    }

    let expectedDefinitionId;
    try {
      expectedDefinitionId = definitionIdForAgentName(request.proposal.agentName);
    } catch (error) {
      throw invalid(`proposal agentName is not a safe agent name: ${messageOf(error)}`);
    }
    const scope = isString(request.proposal.scope) ? request.proposal.scope : null;
    const reservation = await audit.reserveCreation(async (ledger) => {
      const records = await ledger.list();
      const windowStart = now() - caps.windowMs;
      const starts = records.filter((record) => record.event === 'creation_started' && record.at >= windowStart);
      const runCount = starts.filter((record) => record.runId === runId).length;
      const windowCount = starts.length;
      const overRun = runCount >= caps.maxCreationsPerRun;
      const overWindow = windowCount >= caps.maxCreationsPerWindow;
      if (overRun || overWindow) {
        const denied = await ledger.write(audit.makeRecord({
          ...buildAuditInput({
            event: 'creation_denied',
            status: 'denied',
            runId,
            parentSessionID,
            agentName: request.proposal.agentName,
            definitionId: expectedDefinitionId,
            scope: scope ?? undefined,
            reason: overRun ? 'run_creation_cap' : 'window_creation_cap',
            message: overRun
              ? `run ${runId} already started ${runCount} creations (cap ${caps.maxCreationsPerRun})`
              : `${windowCount} creations were started in the current window (cap ${caps.maxCreationsPerWindow})`,
          }),
          auditId: createAuditId(),
        }));
        return {
          allowed: false,
          counts: { run: runCount, window: windowCount },
          audit: denied,
        };
      }
      const started = await ledger.write(audit.makeRecord({
        ...buildAuditInput({
          event: 'creation_started',
          status: 'started',
          runId,
          parentSessionID,
          agentName: request.proposal.agentName,
          definitionId: expectedDefinitionId,
          scope: scope ?? undefined,
          reason: discovery.reason,
        }),
        auditId: createAuditId(),
      }));
      return {
        allowed: true,
        counts: { run: runCount + 1, window: windowCount + 1 },
        audit: started,
      };
    });

    if (!reservation.allowed) {
      throw new AgentLifecycleError(
        AGENT_LIFECYCLE_ERROR_CODES.creationCapReached,
        'the agent creation cap was reached before evaluation',
        {
          runId,
          caps,
          counts: reservation.counts,
          auditId: reservation.audit.auditId,
        },
      );
    }

    const startedAudit = reservation.audit;
    let hrSession = null;
    try {
      hrSession = await openHrSession({
        parentSessionID,
        runId,
        title: request.title ?? `AI HR: create ${request.proposal.agentName}`,
        task: { operation: 'create', agentName: request.proposal.agentName },
      });

      const evaluation = await factory.evaluate({
        definition: request.proposal,
        fixtures: request.fixtures,
        parentSessionID,
        title: request.title,
        caps: request.evaluationCaps,
      });

      if (evaluation.result !== 'pass') {
        const draftAudit = await recordAudit(buildAuditInput({
          event: 'creation_draft',
          status: 'draft',
          runId,
          parentSessionID,
          hrSessionID: hrSession.sessionID,
          agentName: evaluation.candidate.agentName,
          definitionId: evaluation.candidate.definitionId,
          snapshotId: evaluation.candidate.snapshotId ?? undefined,
          snapshotHash: evaluation.candidate.snapshotHash ?? undefined,
          evaluationId: evaluation.evaluationId,
          decision: 'gap',
          reason: evaluation.stage,
          evaluationStatus: 'failed',
          scope: evaluation.candidate.scope,
          message: evaluation.findings.map((finding) => finding.message).join('; '),
        }));
        return {
          outcome: 'draft',
          reused: false,
          saved: false,
          runId,
          parentSessionID,
          decision: 'gap',
          reason: evaluation.stage,
          hrSession: hrSessionView(hrSession),
          definition: null,
          snapshot: null,
          evaluation,
          audits: [startedAudit, draftAudit],
          warnings: evaluation.evidence.warnings,
        };
      }

      const savePlan = prepareSave(evaluation);
      if (savePlan.error !== undefined) {
        const draftAudit = await recordAudit(buildAuditInput({
          event: 'creation_draft',
          status: 'draft',
          runId,
          parentSessionID,
          hrSessionID: hrSession.sessionID,
          agentName: evaluation.candidate.agentName,
          definitionId: evaluation.candidate.definitionId,
          snapshotId: evaluation.candidate.snapshotId ?? undefined,
          snapshotHash: evaluation.candidate.snapshotHash ?? undefined,
          evaluationId: evaluation.evaluationId,
          decision: 'gap',
          reason: savePlan.error.code,
          evaluationStatus: 'failed',
          scope: evaluation.candidate.scope,
          message: savePlan.error.message,
        }));
        return {
          outcome: 'draft',
          reused: false,
          saved: false,
          runId,
          parentSessionID,
          decision: 'gap',
          reason: savePlan.error.code,
          hrSession: hrSessionView(hrSession),
          definition: null,
          snapshot: null,
          evaluation,
          audits: [startedAudit, draftAudit],
          warnings: [...evaluation.evidence.warnings, ...(savePlan.warnings ?? [])],
        };
      }

      let definition;
      try {
        definition = await library.createDefinition(savePlan.input);
      } catch (error) {
        if (errorCode(error) === 'definition_exists') {
          const existing = await resolveExistingCandidate({
            agentName: evaluation.candidate.agentName,
            definitionId: evaluation.candidate.definitionId,
          });
          const reusedAudit = await recordAudit(buildAuditInput({
            event: 'creation_reused',
            status: 'reused',
            runId,
            parentSessionID,
            hrSessionID: hrSession.sessionID,
            agentName: existing.agentName,
            definitionId: existing.id,
            snapshotId: existing.currentSnapshotId,
            snapshotHash: existing.currentSnapshotHash,
            evaluationId: evaluation.evaluationId,
            decision: 'reuse',
            reason: 'definition_exists',
            evaluationStatus: existing.evaluationStatus,
            scope: existing.scope,
            definitionVersion: existing.definitionVersion,
          }));
          return {
            outcome: 'reused',
            reused: true,
            saved: false,
            runId,
            parentSessionID,
            decision: 'reuse',
            reason: 'definition_exists',
            hrSession: hrSessionView(hrSession),
            definition: definitionView(existing),
            snapshot: null,
            evaluation,
            audits: [startedAudit, reusedAudit],
            warnings: [...evaluation.evidence.warnings, ...savePlan.warnings],
          };
        }
        throw error;
      }

      const savedSnapshot = await library.getSnapshot(definition.id, definition.currentSnapshotId);
      const savedAudit = await recordAudit(buildAuditInput({
        event: 'creation_saved',
        status: 'saved',
        runId,
        parentSessionID,
        hrSessionID: hrSession.sessionID,
        agentName: definition.agentName,
        definitionId: definition.id,
        snapshotId: definition.currentSnapshotId,
        snapshotHash: definition.currentSnapshotHash,
        evaluationId: evaluation.evaluationId,
        decision: 'gap',
        reason: 'evaluation_passed',
        evaluationStatus: definition.evaluationStatus,
        scope: definition.scope,
        definitionVersion: definition.definitionVersion,
      }));
      return {
        outcome: 'saved',
        reused: false,
        saved: true,
        runId,
        parentSessionID,
        decision: 'gap',
        reason: 'evaluation_passed',
        hrSession: hrSessionView(hrSession),
        definition: definitionView(definition),
        snapshot: snapshotSummary(savedSnapshot),
        evaluation,
        audits: [startedAudit, savedAudit],
        warnings: [...evaluation.evidence.warnings, ...savePlan.warnings],
      };
    } catch (error) {
      await failureAudit(buildAuditInput({
        event: 'creation_failed',
        status: 'failed',
        runId,
        parentSessionID,
        hrSessionID: hrSession?.sessionID,
        agentName: request.proposal.agentName,
        definitionId: expectedDefinitionId,
        reason: errorCode(error) ?? 'creation_failed',
        scope: scope ?? undefined,
        message: messageOf(error),
        outcome: 'failure',
      }), error);
      throw error;
    }
  };

  const instantiate = async (idOrName, rawRequest) => {
    const request = parseWith(InstantiateRequestSchema, rawRequest, 'agent instance request');
    requireWorkspace(workspaceDirectory);
    const parentSessionID = requireParent(request);
    const runId = resolveRunId(request, parentSessionID);
    const definition = await library.getDefinition(idOrName);
    if (definition.lifecycle !== 'active') {
      throw new AgentLifecycleError(
        AGENT_LIFECYCLE_ERROR_CODES.definitionNotActive,
        `agent definition ${definition.agentName} is ${definition.lifecycle}, not active`,
        { definitionId: definition.id, lifecycle: definition.lifecycle },
      );
    }
    const snapshotId = request.snapshotId ?? definition.currentSnapshotId;
    const snapshot = await library.getSnapshot(definition.id, snapshotId);
    const run = {
      ...(request.run ?? {}),
      lifecycleRunId: runId,
      definitionId: definition.id,
      definitionVersion: definition.definitionVersion,
      snapshotId: snapshot.snapshotId,
      snapshotHash: snapshot.contentHash,
    };
    const task = request.task ?? { definitionId: definition.id };
    const sessionInput = {
      openCodeSessionClient,
      workspaceDirectory,
      parent: { sessionID: parentSessionID },
      title: request.title ?? `agent: ${definition.agentName}`,
      agent: definition.agentName,
      model: snapshot.model,
      definition: {
        snapshotId: snapshot.snapshotId,
        contentHash: snapshot.contentHash,
        content: snapshot,
      },
      run,
      task,
    };
    if (request.prompt !== undefined) sessionInput.prompt = request.prompt;
    if (request.worktreeDirectory !== undefined) sessionInput.worktreeDirectory = request.worktreeDirectory;
    const session = await createWorkspaceSession(sessionInput);
    const auditRecord = await recordAudit(buildAuditInput({
      event: 'instantiated',
      status: 'instantiated',
      runId,
      parentSessionID,
      agentName: definition.agentName,
      definitionId: definition.id,
      snapshotId: snapshot.snapshotId,
      snapshotHash: snapshot.contentHash,
      sessionID: session.sessionID,
      evaluationStatus: definition.evaluationStatus,
      scope: definition.scope,
      definitionVersion: definition.definitionVersion,
    }));
    return {
      runId,
      parentSessionID,
      definition: definitionView(definition),
      snapshot: snapshotSummary(snapshot),
      binding: {
        definitionId: definition.id,
        definitionVersion: definition.definitionVersion,
        snapshotId: snapshot.snapshotId,
        snapshotHash: snapshot.contentHash,
        model: snapshot.model,
      },
      session: sessionView(session),
      audit: auditRecord,
    };
  };

  const improve = async (idOrName, rawRequest) => {
    const request = parseWith(ImproveRequestSchema, rawRequest, 'agent improvement request');
    requireWorkspace(workspaceDirectory);
    const parentSessionID = requireParent(request);
    const runId = resolveRunId(request, parentSessionID);
    const current = await library.getDefinition(idOrName);
    const hrSession = await openHrSession({
      parentSessionID,
      runId,
      title: request.title ?? `AI HR: improve ${current.agentName}`,
      task: { operation: 'improve', agentName: current.agentName },
    });
    const next = await library.updateDefinition(idOrName, request.updates);
    const snapshot = await library.getSnapshot(next.id, next.currentSnapshotId);
    const auditRecord = await recordAudit(buildAuditInput({
      event: 'version_improved',
      status: 'improved',
      runId,
      parentSessionID,
      hrSessionID: hrSession.sessionID,
      agentName: next.agentName,
      definitionId: next.id,
      snapshotId: next.currentSnapshotId,
      snapshotHash: next.currentSnapshotHash,
      definitionVersion: next.definitionVersion,
      scope: next.scope,
      evaluationStatus: next.evaluationStatus,
      reason: `version ${current.definitionVersion} -> ${next.definitionVersion}`,
    }));
    return {
      runId,
      parentSessionID,
      hrSession: hrSessionView(hrSession),
      definition: definitionView(next),
      snapshot: snapshotSummary(snapshot),
      previous: {
        definitionVersion: current.definitionVersion,
        snapshotId: current.currentSnapshotId,
        snapshotHash: current.currentSnapshotHash,
      },
      audit: auditRecord,
    };
  };

  const rollback = async (idOrName, rawRequest) => {
    const request = parseWith(RollbackRequestSchema, rawRequest, 'agent rollback request');
    requireWorkspace(workspaceDirectory);
    const parentSessionID = requireParent(request);
    const runId = resolveRunId(request, parentSessionID);
    const current = await library.getDefinition(idOrName);
    const history = await library.listSnapshots(current.id);
    const target = request.snapshotId === undefined
      ? history.filter((snapshot) => snapshot.snapshotId !== current.currentSnapshotId).at(-1)
      : history.find((snapshot) => snapshot.snapshotId === request.snapshotId);
    if (target === undefined) {
      throw new AgentLifecycleError('snapshot_not_found', `snapshot ${request.snapshotId ?? ''} was not found`);
    }
    if (target.snapshotId === current.currentSnapshotId) {
      throw new AgentLifecycleError('rollback_to_current', 'rollback target is already the current definition');
    }
    const hrSession = await openHrSession({
      parentSessionID,
      runId,
      title: request.title ?? `AI HR: rollback ${current.agentName}`,
      task: { operation: 'rollback', agentName: current.agentName },
    });
    const next = await library.rollbackDefinition(idOrName, request.snapshotId === undefined
      ? {}
      : { snapshotId: request.snapshotId });
    const snapshot = await library.getSnapshot(next.id, next.currentSnapshotId);
    const auditRecord = await recordAudit(buildAuditInput({
      event: 'version_rolled_back',
      status: 'rolled_back',
      runId,
      parentSessionID,
      hrSessionID: hrSession.sessionID,
      agentName: next.agentName,
      definitionId: next.id,
      snapshotId: next.currentSnapshotId,
      snapshotHash: next.currentSnapshotHash,
      definitionVersion: next.definitionVersion,
      scope: next.scope,
      evaluationStatus: next.evaluationStatus,
      reason: `restored ${target.snapshotId}`,
    }));
    return {
      runId,
      parentSessionID,
      hrSession: hrSessionView(hrSession),
      definition: definitionView(next),
      snapshot: snapshotSummary(snapshot),
      restoredFrom: {
        snapshotId: target.snapshotId,
        contentHash: target.contentHash,
      },
      audit: auditRecord,
    };
  };

  const retire = async (idOrName, rawRequest) => {
    const request = parseWith(RetireRequestSchema, rawRequest, 'agent retirement request');
    requireWorkspace(workspaceDirectory);
    const parentSessionID = requireParent(request);
    const runId = resolveRunId(request, parentSessionID);
    const current = await library.getDefinition(idOrName);
    const hrSession = await openHrSession({
      parentSessionID,
      runId,
      title: request.title ?? `AI HR: retire ${current.agentName}`,
      task: { operation: 'retire', agentName: current.agentName },
    });
    const next = request.mode === 'disable'
      ? await library.disableDefinition(idOrName)
      : await library.archiveDefinition(idOrName);
    const auditRecord = await recordAudit(buildAuditInput({
      event: 'retired',
      status: 'retired',
      runId,
      parentSessionID,
      hrSessionID: hrSession.sessionID,
      agentName: next.agentName,
      definitionId: next.id,
      snapshotId: next.currentSnapshotId,
      snapshotHash: next.currentSnapshotHash,
      definitionVersion: next.definitionVersion,
      scope: next.scope,
      evaluationStatus: next.evaluationStatus,
      reason: request.mode,
    }));
    return {
      runId,
      parentSessionID,
      hrSession: hrSessionView(hrSession),
      definition: definitionView(next),
      audit: auditRecord,
    };
  };

  const recordUsage = async (idOrName, rawRequest) => {
    const request = parseWith(UsageRequestSchema, rawRequest, 'agent usage report');
    const definition = await library.getDefinition(idOrName);
    const auditRecord = await recordAudit(buildAuditInput({
      event: 'usage_reported',
      status: 'reported',
      runId: request.runId,
      sessionID: request.sessionID,
      agentName: definition.agentName,
      definitionId: definition.id,
      snapshotId: definition.currentSnapshotId,
      snapshotHash: definition.currentSnapshotHash,
      definitionVersion: definition.definitionVersion,
      scope: definition.scope,
      evaluationStatus: definition.evaluationStatus,
      outcome: request.outcome,
      tokensUsed: request.tokensUsed,
      failureReason: request.failureReason,
      message: request.failureReason,
    }));
    return {
      definition: definitionView(definition),
      audit: auditRecord,
    };
  };

  const listAudit = async (rawQuery = {}) => {
    const query = parseWith(ObservationQuerySchema, rawQuery, 'lifecycle audit query');
    const records = await audit.list();
    const filtered = records.filter((record) => {
      if (query.definitionId !== undefined && record.definitionId !== query.definitionId) return false;
      if (query.agentName !== undefined && record.agentName !== query.agentName) return false;
      if (query.runId !== undefined && record.runId !== query.runId) return false;
      if (query.event !== undefined && record.event !== query.event) return false;
      return true;
    });
    const limit = query.limit ?? 100;
    return {
      audits: filtered.slice(-limit),
      total: filtered.length,
    };
  };

  const observe = async (idOrName) => {
    const definition = await library.getDefinition(idOrName);
    const snapshots = await library.listSnapshots(definition.id);
    const records = await audit.list();
    const relevant = records.filter((record) => (
      record.definitionId === definition.id || record.agentName === definition.agentName
    ));
    const recordStore = factory.recordStore;
    if (!isPlainObject(recordStore) || !(recordStore.list instanceof Function)) {
      throw new AgentLifecycleError(
        AGENT_LIFECYCLE_ERROR_CODES.evaluationStoreUnavailable,
        'the Agent Factory evaluation store is unavailable',
      );
    }
    const evaluations = (await recordStore.list())
      .filter((record) => record.candidate.agentName === definition.agentName)
      .map(evaluationSummary);
    return {
      definition: definitionView(definition),
      versions: snapshots.map(snapshotSummary),
      evaluations: evaluations.slice(-10),
      usage: summarizeUsage(relevant),
      latestAuditAt: relevant.length === 0 ? null : relevant.at(-1).at,
      caps,
    };
  };

  return {
    version: LIFECYCLE_VERSION,
    caps,
    auditDir: audit.auditDir,
    create,
    instantiate,
    improve,
    rollback,
    retire,
    recordUsage,
    observe,
    listAudit,
    search: (request) => aiHr.search(request),
  };
};
