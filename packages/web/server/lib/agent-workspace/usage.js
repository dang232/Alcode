/**
 * usage.js — run-scoped accounting and cap enforcement for Agent Workspace.
 *
 * The authoritative facts already exist: team-core `state.json` names every run
 * session and its persisted `bounds`, `workspace.json` carries the caps chosen
 * when the run started, the tasklist keeps every retry's child session, and the
 * AI HR audit/Factory records keep evaluator sessions. This module only reads
 * those owners and the OpenCode session records (session-level `tokens` and
 * `cost`, which OpenCode prices with the actual resolved model). It does not
 * create a second counter store, price model output itself, or rewrite a run
 * cap after the run starts.
 *
 * A cap that is absent is unlimited. The effective caps are the persisted
 * sidecar caps overlaid on the persisted `RuntimeState.bounds`; live settings
 * are never consulted, so lowering a default affects the next run and never a
 * running one unexpectedly.
 *
 * `enforce` is the stop seam: it returns a verdict and, when a cap is exceeded,
 * calls the injected `onCapExceeded` exactly once with the visible reason. The
 * caller owns the stop action (pause, cancel or event emission) through the
 * existing supervisor/event surface. `canContinue` is the retry/admission gate
 * the caller must consult before retrying a task.
 *
 * Unpriced usage is never billed as zero: a session with tokens and no reported
 * cost carries `pricing: "unpriced"`, and run totals report
 * `costStatus: "partial"` plus the unpriced token count.
 */

import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import { resolveBaseDir } from '../../../../omo-engine/team-core/src/team-registry/paths.ts';
import { readTaskWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-tasklist/index.ts';
import { loadRuntimeState, transitionRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { asNonEmptyString, isPlainObject } from '../shared/guards.js';

const USAGE_VERSION = 1;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

const WORKSPACE_USAGE_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_workspace_usage_request',
  runNotFound: 'workspace_usage_run_not_found',
  runCorrupt: 'workspace_usage_run_corrupt',
});

export class WorkspaceUsageError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'WorkspaceUsageError';
    this.code = code;
    if (isPlainObject(details)) this.details = Object.freeze({ ...details });
  }
}

const TokenTotalsSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  reasoning: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  total: z.number().nonnegative(),
}).strict();

const RunCapsSchema = z.object({
  maxTokens: z.number().int().positive().optional(),
  maxCostUsd: z.number().positive().optional(),
  maxTurns: z.number().int().positive().optional(),
  maxToolCalls: z.number().int().positive().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  maxWallClockMinutes: z.number().int().positive().optional(),
  maxWorktrees: z.number().int().positive().optional(),
}).strict();

const AgentCapsSchema = z.object({
  maxTokens: z.number().int().positive().optional(),
  maxCostUsd: z.number().positive().optional(),
  maxTurns: z.number().int().positive().optional(),
  maxToolCalls: z.number().int().positive().optional(),
  maxRetries: z.number().int().nonnegative().optional(),
  maxMinutes: z.number().int().positive().optional(),
  maxWorktrees: z.number().int().positive().optional(),
}).strict();

const WorkspaceUsageCapsSchema = z.object({
  run: RunCapsSchema,
  perAgent: AgentCapsSchema,
}).strict();

const WorkspaceUsageViolationSchema = z.object({
  scope: z.enum(['run', 'agent']),
  cap: z.enum(['tokens', 'cost', 'turns', 'toolCalls', 'retries', 'time', 'worktrees']),
  limit: z.number().nonnegative(),
  used: z.number().nonnegative(),
  agent: z.string().min(1).optional(),
  message: z.string().min(1),
}).strict();

const WorkspaceUsageAgentSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  kind: z.enum(['lead', 'specialist', 'reviewer', 'ai-hr', 'ai-hr-evaluator', 'session']),
  sessionIds: z.array(z.string().min(1)),
  sessions: z.number().int().nonnegative(),
  tokens: TokenTotalsSchema,
  costUsd: z.number().nonnegative(),
  costStatus: z.enum(['reported', 'partial', 'unavailable']),
  unpriced: z.boolean(),
  unpricedSessions: z.number().int().nonnegative(),
  unpricedTokens: z.number().nonnegative(),
  turns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  elapsedMs: z.number().nonnegative(),
  worktrees: z.number().int().nonnegative(),
  models: z.array(z.object({
    providerID: z.string().min(1),
    modelID: z.string().min(1),
    variant: z.string().optional(),
  }).strict()),
}).strict();

const WorkspaceUsageSessionSchema = z.object({
  sessionID: z.string().min(1),
  agentKey: z.string().min(1),
  agent: z.string().min(1),
  role: z.string().min(1),
  kind: z.enum(['lead', 'specialist', 'reviewer', 'ai-hr', 'ai-hr-evaluator', 'session']),
  status: z.enum(['read', 'missing']),
  model: z.object({
    providerID: z.string().min(1),
    modelID: z.string().min(1),
    variant: z.string().optional(),
  }).strict().nullable(),
  tokens: TokenTotalsSchema,
  costUsd: z.number().nonnegative(),
  pricing: z.enum(['reported', 'unpriced', 'unavailable']),
  turns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  startedAt: z.number().nonnegative().nullable(),
  updatedAt: z.number().nonnegative().nullable(),
  elapsedMs: z.number().nonnegative(),
  worktreePath: z.string().min(1).nullable(),
  error: z.string().min(1).optional(),
}).strict();

const WorkspaceUsageSnapshotSchema = z.object({
  version: z.literal(USAGE_VERSION),
  teamRunId: z.string().uuid(),
  teamName: z.string().min(1),
  runtimeStatus: z.string().min(1),
  generatedAt: z.number().int().nonnegative(),
  anchorSessionId: z.string().min(1).nullable(),
  caps: WorkspaceUsageCapsSchema,
  totals: z.object({
    sessions: z.number().int().nonnegative(),
    agents: z.number().int().nonnegative(),
    missingSessions: z.number().int().nonnegative(),
    tokens: TokenTotalsSchema,
    costUsd: z.number().nonnegative(),
    costStatus: z.enum(['reported', 'partial', 'unavailable']),
    costIsLowerBound: z.boolean(),
    unpricedSessions: z.number().int().nonnegative(),
    unpricedTokens: z.number().nonnegative(),
    turns: z.number().int().nonnegative(),
    failedTurns: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
    retries: z.number().int().nonnegative(),
    taskRetries: z.number().int().nonnegative(),
    elapsedMs: z.number().nonnegative(),
    worktrees: z.number().int().nonnegative(),
  }).strict(),
  status: z.enum(['ok', 'exceeded']),
  reason: z.string().min(1).nullable(),
  violations: z.array(WorkspaceUsageViolationSchema),
  warnings: z.array(z.string().min(1)),
  agents: z.array(WorkspaceUsageAgentSchema),
  sessions: z.array(WorkspaceUsageSessionSchema),
}).strict();

const emptyTokens = () => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
});

const finiteNonNegative = (value) => (
  Number.isFinite(value) && value >= 0 ? value : null
);

const unwrap = (response) => (
  isPlainObject(response) && response.data !== undefined ? response.data : response
);

const messageText = (error) => (error instanceof Error ? error.message : String(error));

function normalizeTokens(raw) {
  const tokens = emptyTokens();
  if (!isPlainObject(raw)) return tokens;
  tokens.input = finiteNonNegative(raw.input) ?? 0;
  tokens.output = finiteNonNegative(raw.output) ?? 0;
  tokens.reasoning = finiteNonNegative(raw.reasoning) ?? 0;
  const cache = isPlainObject(raw.cache) ? raw.cache : {};
  tokens.cacheRead = finiteNonNegative(raw.cacheRead) ?? finiteNonNegative(cache.read) ?? 0;
  tokens.cacheWrite = finiteNonNegative(raw.cacheWrite) ?? finiteNonNegative(cache.write) ?? 0;
  tokens.total = finiteNonNegative(raw.total)
    ?? tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite;
  return tokens;
}

function addTokens(target, value) {
  target.input += value.input;
  target.output += value.output;
  target.reasoning += value.reasoning;
  target.cacheRead += value.cacheRead;
  target.cacheWrite += value.cacheWrite;
  target.total += value.total;
}

function normalizeModel(raw) {
  if (!isPlainObject(raw)) return null;
  const providerID = asNonEmptyString(raw.providerID) ?? asNonEmptyString(raw.provider);
  const modelID = asNonEmptyString(raw.modelID) ?? asNonEmptyString(raw.id) ?? asNonEmptyString(raw.model);
  if (providerID === null || modelID === null) return null;
  const variant = asNonEmptyString(raw.variant);
  return variant === null ? { providerID, modelID } : { providerID, modelID, variant };
}

function messageInfo(message) {
  if (!isPlainObject(message)) return null;
  return isPlainObject(message.info) ? message.info : message;
}

function messageParts(message, info) {
  if (Array.isArray(message?.parts)) return message.parts;
  if (Array.isArray(info?.parts)) return info.parts;
  if (Array.isArray(message?.content)) return message.content;
  if (Array.isArray(info?.content)) return info.content;
  return [];
}

const isAssistant = (info) => info?.role === 'assistant' || info?.type === 'assistant';
const isSummary = (info) => info?.summary === true;
const isFailedTurn = (info) => (
  info?.stopReason === 'error'
  || info?.stopReason === 'aborted'
  || (isPlainObject(info?.error) && info.error !== null)
);

function tokenSnapshotFromMessages(messages) {
  // Session-level totals are authoritative. When the session record omits
  // them, fall back to the newest assistant snapshot, matching the session-goal
  // accounting contract: cache reads already include earlier context, so
  // summing every message would double-count it.
  let latest = emptyTokens();
  for (const message of messages) {
    const info = messageInfo(message);
    if (!isAssistant(info) || isSummary(info)) continue;
    const tokens = normalizeTokens(info.tokens);
    if (tokens.total > 0) latest = tokens;
  }
  return latest;
}

function sessionCostFromMessages(messages) {
  let total = 0;
  let saw = false;
  for (const message of messages) {
    const info = messageInfo(message);
    if (!isAssistant(info) || isSummary(info) || isFailedTurn(info)) continue;
    const cost = finiteNonNegative(info.cost);
    if (cost === null) continue;
    total += cost;
    saw = true;
  }
  return saw ? total : null;
}

function countMessageFacts(messages) {
  let turns = 0;
  let failedTurns = 0;
  let toolCalls = 0;
  let retries = 0;
  for (const message of messages) {
    const info = messageInfo(message);
    if (!isAssistant(info) || isSummary(info)) continue;
    if (isFailedTurn(info)) {
      failedTurns += 1;
      continue;
    }
    turns += 1;
    for (const part of messageParts(message, info)) {
      if (!isPlainObject(part)) continue;
      if (part.type === 'tool' || part.type === 'tool-call' || part.type === 'tool-invocation') toolCalls += 1;
    }
    const retry = isPlainObject(info.retry) ? info.retry.attempt : null;
    if (Number.isInteger(retry) && retry > 0) retries += 1;
  }
  return { turns, failedTurns, toolCalls, retries };
}

function emptyAgent(key, name, role, kind) {
  return {
    key,
    name,
    role,
    kind,
    sessionIds: [],
    sessions: 0,
    tokens: emptyTokens(),
    costUsd: 0,
    costStatus: 'unavailable',
    unpriced: false,
    unpricedSessions: 0,
    unpricedTokens: 0,
    turns: 0,
    failedTurns: 0,
    toolCalls: 0,
    retries: 0,
    elapsedMs: 0,
    worktrees: 0,
    models: [],
  };
}

function addModel(agent, model) {
  if (model === null) return;
  const exists = agent.models.some((candidate) => (
    candidate.providerID === model.providerID
    && candidate.modelID === model.modelID
    && candidate.variant === model.variant
  ));
  if (!exists) agent.models.push(model);
}

function selectionRole(selection, memberName, agentName) {
  const members = Array.isArray(selection?.members) ? selection.members : [];
  const byKey = members.find((member) => member.key === memberName);
  if (byKey !== undefined) return byKey.role ?? null;
  const byAgent = members.find((member) => member.agentName === agentName);
  if (byAgent !== undefined) return byAgent.role ?? null;
  return null;
}

function roleKind(role, fallbackKind = 'specialist') {
  if (role === null || role === undefined) return fallbackKind;
  const normalized = String(role).toLowerCase();
  if (normalized.includes('review') || normalized.includes('qa')) return 'reviewer';
  return fallbackKind;
}

function effectiveCaps(sidecarCaps, bounds) {
  const run = {};
  if (sidecarCaps?.maxTokens !== undefined) run.maxTokens = sidecarCaps.maxTokens;
  else if (bounds.maxTokensPerRun !== undefined) run.maxTokens = bounds.maxTokensPerRun;
  if (sidecarCaps?.maxCostUsd !== undefined) run.maxCostUsd = sidecarCaps.maxCostUsd;
  else if (bounds.maxCostUsdPerRun !== undefined) run.maxCostUsd = bounds.maxCostUsdPerRun;
  if (bounds.maxTurnsPerRun !== undefined) run.maxTurns = bounds.maxTurnsPerRun;
  if (bounds.maxToolCallsPerRun !== undefined) run.maxToolCalls = bounds.maxToolCallsPerRun;
  if (sidecarCaps?.maxRetries !== undefined) run.maxRetries = sidecarCaps.maxRetries;
  if (sidecarCaps?.maxWallClockMinutes !== undefined) run.maxWallClockMinutes = sidecarCaps.maxWallClockMinutes;
  else if (bounds.maxWallClockMinutes !== undefined) run.maxWallClockMinutes = bounds.maxWallClockMinutes;
  if (bounds.maxWorktreesPerRun !== undefined) run.maxWorktrees = bounds.maxWorktreesPerRun;

  const perAgent = {};
  if (bounds.maxTokensPerAgent !== undefined) perAgent.maxTokens = bounds.maxTokensPerAgent;
  if (bounds.maxCostUsdPerAgent !== undefined) perAgent.maxCostUsd = bounds.maxCostUsdPerAgent;
  if (sidecarCaps?.maxMemberTurns !== undefined) perAgent.maxTurns = sidecarCaps.maxMemberTurns;
  else if (bounds.maxTurnsPerAgent !== undefined) perAgent.maxTurns = bounds.maxTurnsPerAgent;
  else if (bounds.maxMemberTurns !== undefined) perAgent.maxTurns = bounds.maxMemberTurns;
  if (bounds.maxToolCallsPerAgent !== undefined) perAgent.maxToolCalls = bounds.maxToolCallsPerAgent;
  if (bounds.maxRetriesPerAgent !== undefined) perAgent.maxRetries = bounds.maxRetriesPerAgent;
  if (bounds.maxMinutesPerAgent !== undefined) perAgent.maxMinutes = bounds.maxMinutesPerAgent;
  if (bounds.maxWorktreesPerAgent !== undefined) perAgent.maxWorktrees = bounds.maxWorktreesPerAgent;
  return { run, perAgent };
}

function violation(scope, cap, limit, used, message, agent) {
  const entry = { scope, cap, limit, used, message };
  if (agent !== undefined) entry.agent = agent;
  return entry;
}

function evaluateCaps(snapshot, caps) {
  const violations = [];
  const warnings = [];
  const run = caps.run;
  if (run.maxTokens !== undefined && snapshot.totals.tokens.total > run.maxTokens) {
    violations.push(violation(
      'run',
      'tokens',
      run.maxTokens,
      snapshot.totals.tokens.total,
      `token cap reached: ${snapshot.totals.tokens.total}/${run.maxTokens} tokens across every agent`,
    ));
  }
  if (run.maxCostUsd !== undefined && snapshot.totals.costUsd > run.maxCostUsd) {
    violations.push(violation(
      'run',
      'cost',
      run.maxCostUsd,
      snapshot.totals.costUsd,
      `cost cap reached: $${snapshot.totals.costUsd.toFixed(4)}/$${run.maxCostUsd.toFixed(4)} across every agent`,
    ));
  } else if (run.maxCostUsd !== undefined && snapshot.totals.costIsLowerBound) {
    warnings.push('cost cap is a lower bound: unpriced usage is marked, not billed as zero');
  }
  if (run.maxTurns !== undefined && snapshot.totals.turns > run.maxTurns) {
    violations.push(violation(
      'run',
      'turns',
      run.maxTurns,
      snapshot.totals.turns,
      `turn cap reached: ${snapshot.totals.turns}/${run.maxTurns} turns`,
    ));
  }
  if (run.maxToolCalls !== undefined && snapshot.totals.toolCalls > run.maxToolCalls) {
    violations.push(violation(
      'run',
      'toolCalls',
      run.maxToolCalls,
      snapshot.totals.toolCalls,
      `tool cap reached: ${snapshot.totals.toolCalls}/${run.maxToolCalls} tool calls`,
    ));
  }
  if (run.maxRetries !== undefined && snapshot.totals.retries > run.maxRetries) {
    violations.push(violation(
      'run',
      'retries',
      run.maxRetries,
      snapshot.totals.retries,
      `retry cap reached: ${snapshot.totals.retries}/${run.maxRetries} retries; work stops instead of retrying past the budget`,
    ));
  }
  if (run.maxWallClockMinutes !== undefined && snapshot.totals.elapsedMs > run.maxWallClockMinutes * 60_000) {
    violations.push(violation(
      'run',
      'time',
      run.maxWallClockMinutes * 60_000,
      snapshot.totals.elapsedMs,
      `time cap reached: ${Math.round(snapshot.totals.elapsedMs / 60_000)}/${run.maxWallClockMinutes} minutes`,
    ));
  }
  if (run.maxWorktrees !== undefined && snapshot.totals.worktrees > run.maxWorktrees) {
    violations.push(violation(
      'run',
      'worktrees',
      run.maxWorktrees,
      snapshot.totals.worktrees,
      `worktree cap reached: ${snapshot.totals.worktrees}/${run.maxWorktrees} worktrees`,
    ));
  }

  for (const agent of snapshot.agents) {
    const limit = caps.perAgent;
    if (limit.maxTokens !== undefined && agent.tokens.total > limit.maxTokens) {
      violations.push(violation(
        'agent',
        'tokens',
        limit.maxTokens,
        agent.tokens.total,
        `agent '${agent.name}' token cap reached: ${agent.tokens.total}/${limit.maxTokens} tokens`,
        agent.key,
      ));
    }
    if (limit.maxCostUsd !== undefined && agent.costUsd > limit.maxCostUsd) {
      violations.push(violation(
        'agent',
        'cost',
        limit.maxCostUsd,
        agent.costUsd,
        `agent '${agent.name}' cost cap reached: $${agent.costUsd.toFixed(4)}/$${limit.maxCostUsd.toFixed(4)}`,
        agent.key,
      ));
    }
    if (limit.maxTurns !== undefined && agent.turns > limit.maxTurns) {
      violations.push(violation(
        'agent',
        'turns',
        limit.maxTurns,
        agent.turns,
        `agent '${agent.name}' turn cap reached: ${agent.turns}/${limit.maxTurns} turns`,
        agent.key,
      ));
    }
    if (limit.maxToolCalls !== undefined && agent.toolCalls > limit.maxToolCalls) {
      violations.push(violation(
        'agent',
        'toolCalls',
        limit.maxToolCalls,
        agent.toolCalls,
        `agent '${agent.name}' tool cap reached: ${agent.toolCalls}/${limit.maxToolCalls} tool calls`,
        agent.key,
      ));
    }
    if (limit.maxRetries !== undefined && agent.retries > limit.maxRetries) {
      violations.push(violation(
        'agent',
        'retries',
        limit.maxRetries,
        agent.retries,
        `agent '${agent.name}' retry cap reached: ${agent.retries}/${limit.maxRetries} retries`,
        agent.key,
      ));
    }
    if (limit.maxMinutes !== undefined && agent.elapsedMs > limit.maxMinutes * 60_000) {
      violations.push(violation(
        'agent',
        'time',
        limit.maxMinutes * 60_000,
        agent.elapsedMs,
        `agent '${agent.name}' time cap reached: ${Math.round(agent.elapsedMs / 60_000)}/${limit.maxMinutes} minutes`,
        agent.key,
      ));
    }
    if (limit.maxWorktrees !== undefined && agent.worktrees > limit.maxWorktrees) {
      violations.push(violation(
        'agent',
        'worktrees',
        limit.maxWorktrees,
        agent.worktrees,
        `agent '${agent.name}' worktree cap reached: ${agent.worktrees}/${limit.maxWorktrees} worktrees`,
        agent.key,
      ));
    }
  }
  return { violations, warnings };
}

function aggregateCostStatus(sessions) {
  const withTokens = sessions.filter((session) => session.tokens.total > 0);
  if (withTokens.length === 0) return 'unavailable';
  const unpriced = withTokens.filter((session) => session.pricing === 'unpriced').length;
  if (unpriced === 0) return 'reported';
  return unpriced === withTokens.length ? 'unavailable' : 'partial';
}

function toRunSnapshot({ teamRunId, runtimeState, sidecar, sessions, agents, taskRetries, now, anchorSessionId }) {
  const totals = {
    sessions: sessions.length,
    agents: agents.length,
    missingSessions: sessions.filter((session) => session.status === 'missing').length,
    tokens: emptyTokens(),
    costUsd: 0,
    costStatus: 'unavailable',
    costIsLowerBound: false,
    unpricedSessions: 0,
    unpricedTokens: 0,
    turns: 0,
    failedTurns: 0,
    toolCalls: 0,
    retries: 0,
    taskRetries,
    elapsedMs: Math.max(0, now - runtimeState.createdAt),
    worktrees: new Set(
      runtimeState.members.map((member) => member.worktreePath).filter((worktree) => worktree !== undefined),
    ).size,
  };
  for (const session of sessions) {
    addTokens(totals.tokens, session.tokens);
    totals.costUsd += session.costUsd;
    totals.turns += session.turns;
    totals.failedTurns += session.failedTurns;
    totals.toolCalls += session.toolCalls;
    totals.retries += session.retries;
    if (session.pricing === 'unpriced') {
      totals.unpricedSessions += 1;
      totals.unpricedTokens += session.tokens.total;
    }
  }
  totals.retries += taskRetries;
  totals.costStatus = aggregateCostStatus(sessions);
  totals.costIsLowerBound = totals.unpricedTokens > 0;

  const caps = effectiveCaps(sidecar.caps, runtimeState.bounds);
  const base = {
    version: USAGE_VERSION,
    teamRunId,
    teamName: runtimeState.teamName,
    runtimeStatus: runtimeState.status,
    generatedAt: now,
    anchorSessionId,
    caps,
    totals,
    status: 'ok',
    reason: null,
    violations: [],
    warnings: [],
    agents,
    sessions,
  };
  const { violations, warnings } = evaluateCaps(base, caps);
  base.status = violations.length > 0 ? 'exceeded' : 'ok';
  base.reason = violations.length > 0 ? violations[0].message : null;
  base.violations = violations;
  base.warnings = warnings;
  return base;
}

function normalizeTaskRetries(tasks) {
  const byOwner = new Map();
  let total = 0;
  for (const task of tasks) {
    let metadata;
    try {
      metadata = readTaskWorkspaceMetadata(task.metadata);
    } catch {
      metadata = null;
    }
    const attempt = Number.isInteger(metadata?.attempt) && metadata.attempt > 1 ? metadata.attempt - 1 : 0;
    if (attempt === 0) continue;
    total += attempt;
    const owner = asNonEmptyString(task.owner) ?? asNonEmptyString(metadata?.assignmentHistory?.at(-1)?.owner);
    if (owner !== null) byOwner.set(owner, (byOwner.get(owner) ?? 0) + attempt);
  }
  return { total, byOwner };
}

function taskSessionIds(tasks) {
  const entries = [];
  for (const task of tasks) {
    let metadata;
    try {
      metadata = readTaskWorkspaceMetadata(task.metadata);
    } catch {
      metadata = null;
    }
    const owner = asNonEmptyString(task.owner);
    const current = asNonEmptyString(metadata?.childSessionId);
    if (current !== null) entries.push({ sessionID: current, owner, source: 'task-current' });
    const history = Array.isArray(metadata?.assignmentHistory) ? metadata.assignmentHistory : [];
    for (const event of history) {
      const sessionID = asNonEmptyString(event?.childSessionId);
      if (sessionID !== null) entries.push({ sessionID, owner: asNonEmptyString(event?.owner) ?? owner, source: 'task-retry' });
    }
  }
  return entries;
}

function lifecycleSessionIds(audits) {
  const entries = [];
  for (const record of audits) {
    const agentName = asNonEmptyString(record.agentName);
    const hrSessionID = asNonEmptyString(record.hrSessionID);
    if (hrSessionID !== null) {
      entries.push({
        sessionID: hrSessionID,
        name: agentName === null ? 'ai-hr' : `ai-hr:${agentName}`,
        role: 'hr',
        kind: 'ai-hr',
      });
    }
    const sessionID = asNonEmptyString(record.sessionID);
    if (sessionID !== null) {
      entries.push({
        sessionID,
        name: agentName === null ? 'ai-hr' : `ai-hr:${agentName}`,
        role: 'hr',
        kind: 'ai-hr',
      });
    }
  }
  return entries;
}

function evaluationSessionIds(evaluations, auditEvaluationIds) {
  const entries = [];
  for (const evaluation of evaluations) {
    const evaluationId = asNonEmptyString(evaluation?.evaluationId);
    if (evaluationId === null || !auditEvaluationIds.has(evaluationId)) continue;
    const sessionID = asNonEmptyString(evaluation?.evidence?.session?.sessionID);
    if (sessionID === null) continue;
    const agentName = asNonEmptyString(evaluation?.candidate?.agentName);
    entries.push({
      sessionID,
      name: agentName === null ? 'ai-hr-evaluator' : `ai-hr-evaluator:${agentName}`,
      role: 'evaluator',
      kind: 'ai-hr-evaluator',
    });
  }
  return entries;
}

/**
 * @param {object} deps
 * @param {string} deps.stateDir team-core state root; runs live under `<stateDir>/teams`.
 * @param {object} [deps.sessionContext] team-core `TeamSessionContext`.
 * @param {Function} [deps.readSession] overrides `sessionContext.client.session.get`.
 * @param {Function} [deps.readMessages] overrides `sessionContext.client.session.messages`.
 * @param {object} [deps.lifecycle] task-25 lifecycle service (`listAudit`).
 * @param {Function} [deps.listEvaluations] returns Agent Factory evaluation records.
 * @param {Function} [deps.isPricedModel] `{providerID, modelID}` -> priced?, for free models.
 * @param {Array} [deps.additionalSessions] extra reviewer/evaluator session descriptors.
 * @param {Function} [deps.now] clock injection.
 * @param {object} [deps.bounds] team bounds used only to resolve the team-core base dir.
 */
export function createWorkspaceUsageService(deps = {}) {
  const stateDir = asNonEmptyString(deps.stateDir);
  if (stateDir === null) throw new WorkspaceUsageError(WORKSPACE_USAGE_ERROR_CODES.invalidRequest, 'stateDir is required');
  const configBundle = resolveTeamRuntimeConfig(stateDir, deps.bounds);
  const config = configBundle.config;
  const now = deps.now instanceof Function ? deps.now : Date.now;
  const stoppedRuns = new Set();

  const readSession = deps.readSession instanceof Function
    ? deps.readSession
    : async (sessionID) => {
      const client = deps.sessionContext?.client;
      if (!(client?.session?.get instanceof Function)) {
        throw new WorkspaceUsageError(
          WORKSPACE_USAGE_ERROR_CODES.invalidRequest,
          'sessionContext.client.session.get or readSession is required',
        );
      }
      return unwrap(await client.session.get({ path: { id: sessionID } }));
    };

  const readMessages = deps.readMessages instanceof Function
    ? deps.readMessages
    : async (sessionID) => {
      const client = deps.sessionContext?.client;
      if (!(client?.session?.messages instanceof Function)) return [];
      return unwrap(await client.session.messages({ path: { id: sessionID } }));
    };

  const isPricedModel = deps.isPricedModel instanceof Function ? deps.isPricedModel : () => undefined;

  const listAdditional = async () => {
    if (Array.isArray(deps.additionalSessions)) return deps.additionalSessions;
    if (deps.additionalSessions instanceof Function) return deps.additionalSessions();
    return [];
  };

  async function readLifecycleSessions(teamRunId) {
    const empty = { audits: [], sessions: [], evaluationIds: new Set(), warnings: [] };
    if (deps.lifecycle === null || deps.lifecycle === undefined) return empty;
    if (!(deps.lifecycle.listAudit instanceof Function)) {
      throw new WorkspaceUsageError(
        WORKSPACE_USAGE_ERROR_CODES.invalidRequest,
        'lifecycle must expose listAudit to count AI HR usage',
      );
    }
    try {
      const result = await deps.lifecycle.listAudit({ runId: teamRunId, limit: 500 });
      const audits = Array.isArray(result?.audits) ? result.audits : [];
      const evaluationIds = new Set(
        audits.map((record) => asNonEmptyString(record.evaluationId)).filter((value) => value !== null),
      );
      const evaluations = deps.listEvaluations instanceof Function ? await deps.listEvaluations() : [];
      return {
        audits,
        sessions: [...lifecycleSessionIds(audits), ...evaluationSessionIds(evaluations, evaluationIds)],
        evaluationIds,
        warnings: [],
      };
    } catch (error) {
      return {
        ...empty,
        warnings: [`AI HR/evaluator sessions could not be read: ${messageText(error)}`],
      };
    }
  }

  async function buildAgentSide(sessionID, hint, sessionRecord, messages, errors) {
    if (hint.kind === 'missing') {
      errors.push(`session ${sessionID} could not be read: ${hint.error}`);
      return {
        sessionID,
        agentKey: hint.agentKey,
        agent: hint.name,
        role: hint.role,
        kind: hint.kind === 'missing' ? 'session' : hint.kind,
        status: 'missing',
        model: null,
        tokens: emptyTokens(),
        costUsd: 0,
        pricing: 'unavailable',
        turns: 0,
        failedTurns: 0,
        toolCalls: 0,
        retries: 0,
        startedAt: null,
        updatedAt: null,
        elapsedMs: 0,
        worktreePath: hint.worktreePath ?? null,
        error: hint.error,
      };
    }
    const record = isPlainObject(sessionRecord) ? sessionRecord : {};
    const messageFacts = countMessageFacts(messages);
    const sessionTokens = normalizeTokens(record.tokens);
    const tokens = sessionTokens.total > 0 || sessionTokens.input + sessionTokens.output > 0
      ? sessionTokens
      : tokenSnapshotFromMessages(messages);
    const recordCost = finiteNonNegative(record.cost);
    const messageCost = recordCost === null ? sessionCostFromMessages(messages) : null;
    const costUsd = recordCost ?? messageCost ?? 0;
    const model = normalizeModel(record.model) ?? latestMessageModel(messages);
    const priced = model === null ? undefined : isPricedModel(model);
    let pricing;
    if (tokens.total === 0 && costUsd === 0) pricing = 'unavailable';
    else if (costUsd > 0 || priced === true) pricing = 'reported';
    else pricing = 'unpriced';
    const startedAt = Number.isFinite(record.time?.created) ? record.time.created : null;
    const updatedAt = Number.isFinite(record.time?.updated) ? record.time.updated : null;
    const elapsedMs = startedAt !== null && updatedAt !== null ? Math.max(0, updatedAt - startedAt) : 0;
    return {
      sessionID,
      agentKey: hint.agentKey,
      agent: hint.name,
      role: hint.role,
      kind: hint.kind,
      status: 'read',
      model,
      tokens,
      costUsd,
      pricing,
      turns: messageFacts.turns,
      failedTurns: messageFacts.failedTurns,
      toolCalls: messageFacts.toolCalls,
      retries: messageFacts.retries,
      startedAt,
      updatedAt,
      elapsedMs,
      worktreePath: hint.worktreePath ?? null,
    };
  }

  function latestMessageModel(messages) {
    let latest = null;
    for (const message of messages) {
      const info = messageInfo(message);
      if (!isAssistant(info) || isSummary(info)) continue;
      const model = normalizeModel(info.model) ?? normalizeModel({
        providerID: info.providerID,
        modelID: info.modelID,
      });
      if (model !== null) latest = model;
    }
    return latest;
  }

  async function snapshot(rawTeamRunId, options = {}) {
    const teamRunId = asNonEmptyString(rawTeamRunId);
    if (teamRunId === null) {
      throw new WorkspaceUsageError(WORKSPACE_USAGE_ERROR_CODES.invalidRequest, 'teamRunId is required');
    }
    let runtimeState;
    let sidecar;
    try {
      runtimeState = await loadRuntimeState(teamRunId, config);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new WorkspaceUsageError(
          WORKSPACE_USAGE_ERROR_CODES.runNotFound,
          `workspace run ${teamRunId} was not found`,
        );
      }
      if (error instanceof Error && error.name === 'RuntimeStateError' && error.code !== 'invalid_runtime_state') {
        throw new WorkspaceUsageError(
          WORKSPACE_USAGE_ERROR_CODES.runNotFound,
          `workspace run ${teamRunId} was not found`,
        );
      }
      throw new WorkspaceUsageError(
        WORKSPACE_USAGE_ERROR_CODES.runCorrupt,
        `workspace run ${teamRunId} has no readable runtime state: ${messageText(error)}`,
      );
    }
    try {
      sidecar = await loadWorkspaceMetadata(teamRunId, config);
    } catch (error) {
      throw new WorkspaceUsageError(
        WORKSPACE_USAGE_ERROR_CODES.runNotFound,
        `workspace run ${teamRunId} has no workspace sidecar: ${messageText(error)}`,
      );
    }

    let teamTasks;
    const errors = [];
    try {
      teamTasks = await listTeamTasks({ teamRunId, config });
    } catch (error) {
      teamTasks = [];
      errors.push(`run tasklist could not be read: ${messageText(error)}`);
    }
    const hints = new Map();
    const leadSessionID = asNonEmptyString(runtimeState.leadSessionId);
    if (leadSessionID !== null) {
      hints.set(leadSessionID, {
        name: 'team-lead',
        role: 'lead',
        kind: 'lead',
        agentKey: 'team-lead',
        worktreePath: null,
      });
    }
    for (const member of runtimeState.members) {
      const sessionID = asNonEmptyString(member.sessionId);
      if (sessionID === null) continue;
      const role = selectionRole(sidecar.selection, member.name, member.subagent_type ?? member.category ?? member.name);
      const resolvedRole = role ?? (member.agentType === 'leader' ? 'lead' : 'specialist');
      hints.set(sessionID, {
        name: member.name,
        role: resolvedRole,
        kind: member.agentType === 'leader' ? 'lead' : roleKind(resolvedRole),
        agentKey: member.name,
        worktreePath: member.worktreePath ?? null,
      });
    }
    const taskEntries = taskSessionIds(teamTasks);
    for (const entry of taskEntries) {
      if (hints.has(entry.sessionID)) continue;
      const owner = entry.owner ?? 'task';
      const role = selectionRole(sidecar.selection, owner, owner);
      hints.set(entry.sessionID, {
        name: owner,
        role: role ?? 'specialist',
        kind: roleKind(role, 'specialist'),
        agentKey: owner,
        worktreePath: null,
      });
    }
    const lifecycle = await readLifecycleSessions(teamRunId);
    errors.push(...lifecycle.warnings);
    for (const entry of lifecycle.sessions) {
      if (hints.has(entry.sessionID)) continue;
      hints.set(entry.sessionID, {
        name: entry.name,
        role: entry.role,
        kind: entry.kind,
        agentKey: entry.name,
        worktreePath: null,
      });
    }
    for (const entry of await listAdditional()) {
      const sessionID = asNonEmptyString(entry.sessionID);
      if (sessionID === null || hints.has(sessionID)) continue;
      hints.set(sessionID, {
        name: asNonEmptyString(entry.name) ?? `session:${sessionID}`,
        role: asNonEmptyString(entry.role) ?? 'session',
        kind: entry.kind ?? 'session',
        agentKey: asNonEmptyString(entry.name) ?? `session:${sessionID}`,
        worktreePath: null,
      });
    }

    const sessions = [];
    const agentMap = new Map();
    for (const [sessionID, hint] of hints) {
      let record = null;
      let messages = [];
      let failure = null;
      try {
        record = await readSession(sessionID);
      } catch (error) {
        failure = messageText(error);
      }
      if (record === null || record === undefined) failure = failure ?? 'session not found';
      if (failure === null) {
        try {
          const raw = await readMessages(sessionID);
          messages = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
        } catch (error) {
          errors.push(`session ${sessionID} messages could not be read: ${messageText(error)}`);
        }
      }
      const resolvedHint = failure === null
        ? hint
        : { ...hint, kind: 'missing', error: failure };
      const session = await buildAgentSide(sessionID, resolvedHint, record, messages, errors);
      sessions.push(session);

      const key = hint.agentKey;
      let agent = agentMap.get(key);
      if (agent === undefined) {
        agent = emptyAgent(key, hint.name, hint.role, hint.kind);
        agentMap.set(key, agent);
      }
      agent.sessions += 1;
      agent.sessionIds.push(sessionID);
      addTokens(agent.tokens, session.tokens);
      agent.costUsd += session.costUsd;
      if (session.pricing === 'unpriced') {
        agent.unpriced = true;
        agent.unpricedSessions += 1;
        agent.unpricedTokens += session.tokens.total;
      }
      agent.turns += session.turns;
      agent.failedTurns += session.failedTurns;
      agent.toolCalls += session.toolCalls;
      agent.retries += session.retries;
      agent.elapsedMs += session.elapsedMs;
      agent.worktrees = session.worktreePath === null ? agent.worktrees : 1;
      addModel(agent, session.model);
    }

    const taskRetries = normalizeTaskRetries(teamTasks);
    for (const [owner, retries] of taskRetries.byOwner) {
      const agent = [...agentMap.values()].find((candidate) => candidate.name === owner || candidate.key === owner);
      if (agent !== undefined) {
        agent.retries += retries;
        if (agent.kind === 'specialist' && retries > 0 && (sidecar.selection?.members ?? []).some((member) => (
          member.key === owner && String(member.role ?? '').includes('review')
        ))) {
          agent.kind = 'reviewer';
        }
      }
    }
    for (const agent of agentMap.values()) {
      agent.sessionIds.sort();
      agent.costStatus = aggregateCostStatus(sessions.filter((session) => session.agentKey === agent.key));
    }
    sessions.sort((left, right) => (
      left.agentKey.localeCompare(right.agentKey) || left.sessionID.localeCompare(right.sessionID)
    ));

    const snapshotValue = toRunSnapshot({
      teamRunId,
      runtimeState,
      sidecar,
      sessions,
      agents: [...agentMap.values()],
      taskRetries: taskRetries.total,
      now: now(),
      anchorSessionId: asNonEmptyString(options.anchorSessionId) ?? null,
    });
    snapshotValue.warnings.push(...errors);
    return WorkspaceUsageSnapshotSchema.parse(snapshotValue);
  }

  async function enforce(teamRunId, options = {}) {
    const value = await snapshot(teamRunId, options);
    if (value.status !== 'exceeded') {
      stoppedRuns.delete(value.teamRunId);
      return { stopped: false, alreadyStopped: false, snapshot: value };
    }
    if (stoppedRuns.has(value.teamRunId)) {
      return { stopped: true, alreadyStopped: true, snapshot: value };
    }
    stoppedRuns.add(value.teamRunId);
    if (options.onCapExceeded instanceof Function) {
      await options.onCapExceeded({
        teamRunId: value.teamRunId,
        reason: value.reason,
        violations: value.violations,
        snapshot: value,
      });
    }
    return { stopped: true, alreadyStopped: false, snapshot: value };
  }

  /**
   * Persist the caps resolved when the run started into the same runtime state
   * the service reads. This is the seam for a team run whose controller
   * narrowed its bounds, and for per-agent caps the request schema does not
   * carry. Call it once at start with the start-time values, never with live
   * settings, so a later settings change cannot alter a running run.
   */
  async function persistRunCaps(rawTeamRunId, caps = {}) {
    const teamRunId = asNonEmptyString(rawTeamRunId);
    if (teamRunId === null) {
      throw new WorkspaceUsageError(WORKSPACE_USAGE_ERROR_CODES.invalidRequest, 'teamRunId is required');
    }
    return transitionRuntimeState(teamRunId, (state) => {
      const bounds = { ...state.bounds };
      if (caps.maxTokensPerRun !== undefined) bounds.maxTokensPerRun = caps.maxTokensPerRun;
      if (caps.maxCostUsdPerRun !== undefined) bounds.maxCostUsdPerRun = caps.maxCostUsdPerRun;
      if (caps.maxTurnsPerRun !== undefined) bounds.maxTurnsPerRun = caps.maxTurnsPerRun;
      if (caps.maxToolCallsPerRun !== undefined) bounds.maxToolCallsPerRun = caps.maxToolCallsPerRun;
      if (caps.maxRetriesPerRun !== undefined) bounds.maxRetriesPerRun = caps.maxRetriesPerRun;
      if (caps.maxWorktreesPerRun !== undefined) bounds.maxWorktreesPerRun = caps.maxWorktreesPerRun;
      if (caps.maxTokensPerAgent !== undefined) bounds.maxTokensPerAgent = caps.maxTokensPerAgent;
      if (caps.maxCostUsdPerAgent !== undefined) bounds.maxCostUsdPerAgent = caps.maxCostUsdPerAgent;
      if (caps.maxTurnsPerAgent !== undefined) bounds.maxTurnsPerAgent = caps.maxTurnsPerAgent;
      if (caps.maxToolCallsPerAgent !== undefined) bounds.maxToolCallsPerAgent = caps.maxToolCallsPerAgent;
      if (caps.maxRetriesPerAgent !== undefined) bounds.maxRetriesPerAgent = caps.maxRetriesPerAgent;
      if (caps.maxMinutesPerAgent !== undefined) bounds.maxMinutesPerAgent = caps.maxMinutesPerAgent;
      if (caps.maxWorktreesPerAgent !== undefined) bounds.maxWorktreesPerAgent = caps.maxWorktreesPerAgent;
      return { ...state, bounds };
    }, config);
  }

  async function canContinue(teamRunId, options = {}) {
    const value = await snapshot(teamRunId, options);
    if (value.status === 'exceeded') {
      return {
        allowed: false,
        reason: value.reason,
        violations: value.violations,
        snapshot: value,
      };
    }
    const attempt = options.attempt;
    if (Number.isInteger(attempt) && value.caps.run.maxRetries !== undefined) {
      if (attempt > value.caps.run.maxRetries) {
        return {
          allowed: false,
          reason: `retry cap reached: attempt ${attempt}/${value.caps.run.maxRetries}`,
          violations: [{
            scope: 'run',
            cap: 'retries',
            limit: value.caps.run.maxRetries,
            used: attempt,
            message: `retry cap reached: attempt ${attempt}/${value.caps.run.maxRetries}`,
          }],
          snapshot: value,
        };
      }
    }
    return { allowed: true, reason: null, violations: [], snapshot: value };
  }

  async function listRuns(options = {}) {
    const limit = Number.isInteger(options.limit) && options.limit > 0
      ? Math.min(options.limit, MAX_LIST_LIMIT)
      : DEFAULT_LIST_LIMIT;
    const baseDir = resolveBaseDir(config);
    let entries;
    try {
      entries = await readdir(path.join(baseDir, 'runtime'), { withFileTypes: true });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { runs: [], errors: [] };
      }
      throw error;
    }
    const runs = [];
    const errors = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const value = await snapshot(entry.name, options);
        runs.push(value);
      } catch (error) {
        const code = error instanceof WorkspaceUsageError ? error.code : 'workspace_usage_read_failed';
        errors.push({ teamRunId: entry.name, code, message: messageText(error) });
      }
    }
    runs.sort((left, right) => right.generatedAt - left.generatedAt || left.teamName.localeCompare(right.teamName));
    return { runs: runs.slice(0, limit), errors };
  }

  return {
    version: USAGE_VERSION,
    snapshot,
    enforce,
    persistRunCaps,
    canContinue,
    listRuns,
  };
}
