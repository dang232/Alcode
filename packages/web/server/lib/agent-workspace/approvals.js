/**
 * The one gate between an Agent Workspace run and an action that leaves the machine or changes
 * production.
 *
 * Ownership:
 * - This module owns the *workspace action* vocabulary (push, merge, deploy, send, pay, trade and a
 *   destructive data change), the binding of one approval to the action + target + canonical
 *   integrated-candidate revision, the expiry window, and the decision record for that action.
 * - It owns no approval storage. The durable authority is the existing host-owned approval store
 *   (`senpi-task/src/verification/approval-authority.ts`, `approval-store.ts`, `approval.ts`): the
 *   same key, the same MAC, the same fingerprint-derived record files and the same fail-closed read.
 *   The run sidecar's `approvals` rows remain the projection the completed workspace UI renders.
 * - It owns no UI and no queue. A request becomes one pending sidecar row and one
 *   `alcode:workspace.approval.updated` event in the event family task 35 already defines, so the
 *   existing approval display shows it; there is no parallel queue, no second notification path.
 *
 * What it must keep true:
 * - The caller (an agent, controller, or user surface) chooses WHICH action on WHICH target it asks
 *   about, never the approver, the fingerprint, the revision or the expiry. Those are recomputed
 *   from the trusted sidecar + record store + live working tree on every call.
 * - An approval authorizes exactly one action, one target, one integrated-candidate revision and one
 *   expiry window. Editing the candidate, re-integrating it, or naming a different target produces a
 *   different fingerprint, so an old approval cannot be reused.
 * - Only a host-verified user principal decides. `agent`, `system` and unnamed principals are
 *   refused, and the HTTP route never reads an approver from its body.
 * - Expiry is signed into the record: it is `approvedAt + timeoutMs` where both fields are covered
 *   by the authority MAC. There is no mutable "still valid" flag to flip.
 * - Nothing here auto-approves, consults a permission mode, or executes an action. `authorize` is a
 *   read, and every refusal leaves the executor uncalled.
 */
import { approveCandidate, readApprovals, rejectCandidate } from '../../../../omo-engine/senpi-task/src/verification/approval-store.ts';
import { approvalAuthorityFor } from '../../../../omo-engine/senpi-task/src/verification/approval-authority.ts';
import { approvalFingerprint } from '../../../../omo-engine/senpi-task/src/verification/approval.ts';
import { loadWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import { loadWorkspaceMetadata, updateWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import { IntegrationCandidateSchema, snapshotContentHash } from './contracts.js';
import { buildWorkspaceApprovalEvent } from './events.js';
import { workspaceRevision } from './revision.js';

/** The closed vocabulary this gate exists for. An unknown action is refused, never passed through. */
export const WORKSPACE_CONSEQUENTIAL_ACTIONS = Object.freeze([
  'push',
  'merge',
  'deploy',
  'send',
  'pay',
  'trade',
  'destructive-data-change',
]);

const ACTION_SET = new Set(WORKSPACE_CONSEQUENTIAL_ACTIONS);

// Bumped when the approval subject changes shape. It is part of the fingerprint, so an old record
// cannot be re-interpreted under a newer binding.
const WORKSPACE_APPROVAL_CONTRACT_VERSION = 1;

/** How long one decision authorizes its exact action. Signed into the record as `timeoutMs`. */
export const WORKSPACE_APPROVAL_TTL_MS = 30 * 60 * 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TARGET_LENGTH = 1024;
const MAX_REASON_LENGTH = 2000;
const APPROVAL_ID_PREFIX = 'approval-';
const APPROVAL_ID_HASH_LENGTH = 16;

export const WORKSPACE_APPROVAL_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_workspace_action_request',
  notConsequential: 'action_not_consequential',
  candidateUnknown: 'candidate_unknown',
  candidateInvalid: 'candidate_invalid',
  candidateUnavailable: 'candidate_unavailable',
  candidateStale: 'candidate_stale',
  candidateUnreadable: 'candidate_unreadable',
  runUnavailable: 'run_unavailable',
  authorityUnavailable: 'approval_authority_unavailable',
  approvalNotRequested: 'approval_not_requested',
  approvalRequired: 'approval_required',
  approvalRejected: 'approval_rejected',
  approvalRevoked: 'approval_revoked',
  approvalExpired: 'approval_expired',
  fingerprintMismatch: 'approval_fingerprint_mismatch',
  agentCannotApprove: 'agent_cannot_approve',
  approvalDenied: 'approval_denied',
});

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

const nowOf = (value) => {
  if (value instanceof Function) return value();
  return Number.isFinite(value) ? value : Date.now();
};

const refuse = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra });

const canonicalAction = (value) => {
  const action = asNonEmptyString(value);
  return action !== null && ACTION_SET.has(action) ? action : null;
};

const isExpiredAt = (approvedAt, timeoutMs, now) => {
  const expiresAt = expiryOf(approvedAt, timeoutMs);
  return expiresAt === null || now >= expiresAt;
};

/** One signed expiry instant, or null when the record cannot name one (treated as expired). */
const expiryOf = (approvedAt, timeoutMs) => {
  const started = Date.parse(approvedAt);
  if (!Number.isFinite(started) || !Number.isFinite(timeoutMs)) return null;
  return started + timeoutMs;
};

const approvalIdOf = (fingerprint) => `${APPROVAL_ID_PREFIX}${fingerprint.slice(0, APPROVAL_ID_HASH_LENGTH)}`;

const requesterLabel = (value) => {
  if (!isPlainObject(value)) return 'an unrecorded caller';
  const kind = asNonEmptyString(value.kind) ?? 'unknown';
  const instanceId = asNonEmptyString(value.instanceId);
  const sessionId = asNonEmptyString(value.sessionId);
  const parts = [kind];
  if (instanceId !== null) parts.push(`instance ${instanceId}`);
  if (sessionId !== null) parts.push(`session ${sessionId}`);
  return parts.join(' ');
};

const truncateReason = (value) => (value.length > MAX_REASON_LENGTH ? value.slice(0, MAX_REASON_LENGTH) : value);

/**
 * Resolve the canonical integrated candidate and the revision the approval will bind to.
 *
 * The candidate id is caller-supplied, so every trust property is re-established here instead of
 * being trusted: the record must exist, be the run's current candidate, be `ready`, match its own
 * content hash, and its live tree must still be the revision it recorded. A worker checkout or an
 * edited candidate is refused rather than silently approved.
 */
async function loadCandidateBinding(input) {
  const teamRunId = asNonEmptyString(input.teamRunId);
  if (teamRunId === null || !UUID_PATTERN.test(teamRunId)) {
    return refuse(WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest, 'teamRunId must be a UUID');
  }
  if (!isPlainObject(input.config)) {
    return refuse(WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest, 'the team-core config is required to read the run');
  }
  const candidateId = asNonEmptyString(input.integrationCandidateId);
  if (candidateId === null) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.candidateUnknown,
      'no canonical integration candidate id was supplied; a worker checkout cannot be approved',
    );
  }

  let record;
  try {
    record = await loadWorkspaceRecord(teamRunId, 'integration_candidate', candidateId, input.config);
  } catch (error) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.candidateUnknown,
      `no integration candidate ${candidateId} was written by the canonical integration step: ${messageOf(error)}`,
    );
  }

  let sidecar;
  try {
    sidecar = await loadWorkspaceMetadata(teamRunId, input.config);
  } catch (error) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.runUnavailable,
      `workspace run ${teamRunId} has no readable sidecar: ${messageOf(error)}`,
    );
  }
  if (sidecar.integrationCandidateId !== candidateId) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.candidateUnknown,
      `candidate ${candidateId} is not the run's current canonical candidate (${sidecar.integrationCandidateId ?? 'none'})`,
    );
  }

  const parsed = IntegrationCandidateSchema.safeParse(record.content);
  if (!parsed.success) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.candidateInvalid,
      `integration candidate is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  const candidate = parsed.data;
  if (candidate.candidateId !== candidateId || candidate.teamRunId !== teamRunId) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.candidateInvalid,
      `integration record ${record.id} does not describe candidate ${candidate.candidateId} of run ${candidate.teamRunId}`,
    );
  }
  if (candidate.status !== 'ready') {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.candidateUnavailable,
      `integration candidate ${candidate.candidateId} is ${candidate.status}; only a ready integrated candidate can be approved`,
    );
  }
  const { contentHash, ...body } = candidate;
  if (snapshotContentHash(body) !== contentHash) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.candidateInvalid,
      `integration candidate ${candidate.candidateId} does not match its recorded content hash`,
    );
  }

  let revision;
  try {
    revision = workspaceRevision(candidate.worktreePath);
  } catch (error) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.candidateUnreadable,
      `integration candidate ${candidate.candidateId} has no readable revision: ${messageOf(error)}`,
    );
  }
  if (revision !== candidate.revision) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.candidateStale,
      `integration candidate ${candidate.candidateId} records revision ${candidate.revision}, but its tree is ${revision}; a candidate edit needs a new integration before approval`,
      { candidateId, revision },
    );
  }

  return { ok: true, teamRunId, candidateId, candidate, revision, sidecar };
}

/**
 * The approval subject. Every field here is either host-owned or re-derived; the target and the
 * candidate revision are the only caller-named facts, and both are exactly what the user approves.
 *
 * `workspaceId` is the authority's file scope, not the candidate: the authority directory is already
 * derived from the candidate worktree's real path, and every candidate of that tree must share one
 * scope so an older candidate's record can be read (and correctly refused) instead of reported as a
 * foreign-workspace diagnostic. The candidate id belongs in `packageScope`, exactly as it does for
 * a verification check's package scope.
 */
function approvalIdentity(binding, action, target) {
  const subject = Object.freeze({
    workspaceId: '.',
    checkId: `workspace-action:${action}`,
    command: Object.freeze([target, binding.revision]),
    cwd: binding.candidate.worktreePath,
    packageScope: `run:${binding.teamRunId}:candidate:${binding.candidateId}`,
    timeoutMs: WORKSPACE_APPROVAL_TTL_MS,
    configVersion: WORKSPACE_APPROVAL_CONTRACT_VERSION,
  });
  const fingerprint = approvalFingerprint(subject);
  return {
    subject,
    fingerprint,
    approvalId: approvalIdOf(fingerprint),
    candidateId: binding.candidateId,
    candidate: Object.freeze({
      fingerprint,
      checkId: subject.checkId,
      command: subject.command,
      cwd: subject.cwd,
      packageScope: subject.packageScope,
      timeoutMs: subject.timeoutMs,
    }),
  };
}

const authorityOf = (input, binding) => {
  if (isPlainObject(input.authority)) return input.authority;
  const authorityRoot = asNonEmptyString(input.authorityRoot);
  return approvalAuthorityFor(binding.candidate.worktreePath, authorityRoot ?? undefined);
};

const readBindingApprovals = (input, binding, identity) => {
  const authority = authorityOf(input, binding);
  const read = readApprovals(authority, identity.subject.workspaceId);
  if (!read.ok) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.authorityUnavailable,
      `the host approval authority is unavailable: ${read.diagnostics.join('; ')}`,
    );
  }
  const record = read.records.find((entry) => entry.fingerprint === identity.fingerprint);
  const row = binding.sidecar.approvals.find((entry) => entry.id === identity.approvalId) ?? null;
  return { ok: true, authority, record, row };
};

const approvalView = (binding, identity, action, record) => ({
  approvalId: identity.approvalId,
  fingerprint: identity.fingerprint,
  action,
  target: record.command[0] ?? '',
  candidateId: binding.candidateId,
  revision: binding.revision,
  approvedBy: record.approvedBy,
  approvedAt: record.approvedAt,
  expiresAt: expiryOf(record.approvedAt, record.timeoutMs),
});

const pendingExpiredAt = (row) => (Number.isFinite(row.requestedAt) ? row.requestedAt + WORKSPACE_APPROVAL_TTL_MS : Number.NaN);

const pendingIsExpired = (row, now) => {
  const expiresAt = pendingExpiredAt(row);
  return !Number.isFinite(expiresAt) || now >= expiresAt;
};

const emitRow = (input, teamRunId, row) => {
  if (!(input.emitEvent instanceof Function)) return;
  const directory = asNonEmptyString(input.directory);
  input.emitEvent(buildWorkspaceApprovalEvent({ ...row, teamRunId }, directory ?? undefined));
};

async function writeApprovalRow(input, teamRunId, row, now) {
  const metadata = await updateWorkspaceMetadata(teamRunId, (current) => {
    const approvals = current.approvals.filter((entry) => entry.id !== row.id);
    approvals.push(row);
    approvals.sort((left, right) => left.requestedAt - right.requestedAt);
    return {
      ...current,
      approvals,
      updatedAt: Math.max(now, current.updatedAt),
      revision: current.revision + 1,
    };
  }, input.config);
  const stored = metadata.approvals.find((entry) => entry.id === row.id) ?? row;
  emitRow(input, teamRunId, stored);
  return stored;
}

const pendingRow = (identity, action, target, requestedBy, now) => ({
  id: identity.approvalId,
  action,
  status: 'pending',
  requestedAt: now,
  target,
  candidateId: identity.candidateId,
  revision: identity.subject.command[1],
  fingerprint: identity.fingerprint,
  requestedBy: requesterLabel(requestedBy),
  expiresAt: now + WORKSPACE_APPROVAL_TTL_MS,
  reason: truncateReason(
    `Target ${target} at integrated candidate ${identity.candidateId}; requested by ${requesterLabel(requestedBy)}; expires ${new Date(now + WORKSPACE_APPROVAL_TTL_MS).toISOString()}`,
  ),
});

const decisionRow = (row, status, before, after, decidedBy, decidedAt, expiresAt) => {
  const reason = asNonEmptyString(after) === null ? before : `${before}; ${after}`;
  const next = { ...row, status, decidedAt, decidedBy, reason: truncateReason(reason) };
  if (Number.isFinite(expiresAt)) next.expiresAt = expiresAt;
  return next;
};

/**
 * Ask for approval of one consequential action. Never approves: it records a pending request (or
 * reports an existing, still-valid decision) and returns.
 */
export async function requestWorkspaceApproval(input) {
  if (!isPlainObject(input)) return refuse(WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest, 'a request is required');
  const action = canonicalAction(input.action);
  if (action === null) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.notConsequential,
      `'${String(input.action ?? '')}' is not a consequential workspace action; the closed vocabulary is ${WORKSPACE_CONSEQUENTIAL_ACTIONS.join(', ')}`,
    );
  }
  const target = asNonEmptyString(input.target);
  if (target === null || target.length > MAX_TARGET_LENGTH) {
    return refuse(WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest, `target must be a non-empty string of at most ${MAX_TARGET_LENGTH} characters`);
  }
  const now = nowOf(input.now);
  const binding = await loadCandidateBinding(input);
  if (!binding.ok) return binding;
  const identity = approvalIdentity(binding, action, target);

  const read = readBindingApprovals(input, binding, identity);
  if (!read.ok) return read;
  const { record, row } = read;

  if (record !== undefined && record.status === 'approved' && !isExpiredAt(record.approvedAt, record.timeoutMs, now)) {
    const approvedAtMs = Date.parse(record.approvedAt);
    const current = row ?? {
      id: identity.approvalId,
      action,
      status: 'approved',
      requestedAt: approvedAtMs,
      decidedAt: approvedAtMs,
      decidedBy: record.approvedBy,
      target,
      candidateId: binding.candidateId,
      revision: binding.revision,
      fingerprint: identity.fingerprint,
      expiresAt: expiryOf(record.approvedAt, record.timeoutMs),
      reason: `Target ${target} at integrated candidate ${binding.candidateId}; approved by ${record.approvedBy}`,
    };
    const stored = row === null
      ? await writeApprovalRow(input, binding.teamRunId, current, now)
      : row;
    return {
      ok: true,
      status: 'approved',
      approvalId: identity.approvalId,
      fingerprint: identity.fingerprint,
      candidateId: binding.candidateId,
      revision: binding.revision,
      expiresAt: expiryOf(record.approvedAt, record.timeoutMs),
      row: stored,
    };
  }

  if (row !== null && row.status === 'pending' && !pendingIsExpired(row, now)) {
    return {
      ok: true,
      status: 'approval_required',
      approvalId: identity.approvalId,
      fingerprint: identity.fingerprint,
      candidateId: binding.candidateId,
      revision: binding.revision,
      expiresAt: pendingExpiredAt(row),
      row,
    };
  }

  // A pending request that ran out is recorded as a system rejection before the new request, so
  // the expiry is auditable instead of disappearing when the row is replaced.
  if (row !== null && row.status === 'pending' && pendingIsExpired(row, now)) {
    await recordDecision(input, binding, identity, action, target, row, 'reject', 'system:expiry', now, 'expired before a decision');
  }

  const stored = await writeApprovalRow(input, binding.teamRunId, pendingRow(identity, action, target, input.requestedBy, now), now);
  return {
    ok: true,
    status: 'approval_required',
    approvalId: identity.approvalId,
    fingerprint: identity.fingerprint,
    candidateId: binding.candidateId,
    revision: binding.revision,
    expiresAt: pendingExpiredAt(stored),
    row: stored,
  };
}

/**
 * Record one user decision for one exact pending request.
 *
 * `principal` is host-derived: the HTTP route builds it from the verified UI subject, and the
 * in-process callers pass the same `kind: 'user'` shape. Every other kind is refused here, which is
 * what makes "an agent cannot approve its own action" structural rather than a UI rule.
 */
export async function decideWorkspaceApproval(input) {
  if (!isPlainObject(input)) return refuse(WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest, 'a decision request is required');
  if (!isPlainObject(input.principal) || input.principal.kind !== 'user' || asNonEmptyString(input.principal.sub) === null) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.agentCannotApprove,
      'only a verified host user principal can record a workspace approval decision; an agent, child session or system caller cannot approve its own action',
    );
  }
  const sub = asNonEmptyString(input.principal.sub);
  const requestedBySessionId = asNonEmptyString(input.principal.sid);
  if (requestedBySessionId !== null && requestedBySessionId === asNonEmptyString(input.requestedBySessionId)) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.agentCannotApprove,
      'the deciding session is the requesting session; an executor cannot approve its own action',
    );
  }
  const decision = asNonEmptyString(input.decision);
  if (decision !== 'approve' && decision !== 'reject') {
    return refuse(WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest, "decision must be 'approve' or 'reject'");
  }
  const action = canonicalAction(input.action);
  if (action === null) {
    return refuse(WORKSPACE_APPROVAL_ERROR_CODES.notConsequential, `'${String(input.action ?? '')}' is not a consequential workspace action`);
  }
  const target = asNonEmptyString(input.target);
  if (target === null || target.length > MAX_TARGET_LENGTH) {
    return refuse(WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest, `target must be a non-empty string of at most ${MAX_TARGET_LENGTH} characters`);
  }
  const now = nowOf(input.now);
  const binding = await loadCandidateBinding(input);
  if (!binding.ok) return binding;
  const identity = approvalIdentity(binding, action, target);

  const displayedFingerprint = asNonEmptyString(input.displayedFingerprint);
  if (displayedFingerprint !== null && displayedFingerprint !== identity.fingerprint) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.fingerprintMismatch,
      'the action, target or integrated candidate changed after it was displayed; review it again',
    );
  }

  const read = readBindingApprovals(input, binding, identity);
  if (!read.ok) return read;
  const { row } = read;
  if (row === null) {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.approvalNotRequested,
      `no approval was requested for ${action} on ${target} at candidate ${binding.candidateId}; request it before deciding`,
    );
  }
  // A repeated click on a decided row reports the decision it already made; it never records a
  // second, opposing decision under the same request.
  if (row.status === 'approved' || row.status === 'rejected') {
    return {
      ok: true,
      status: row.status,
      approvalId: identity.approvalId,
      fingerprint: identity.fingerprint,
      candidateId: binding.candidateId,
      revision: binding.revision,
      row,
    };
  }
  if (pendingIsExpired(row, now)) {
    const expired = await recordDecision(input, binding, identity, action, target, row, 'reject', 'system:expiry', now, 'expired before a decision');
    return refuse(WORKSPACE_APPROVAL_ERROR_CODES.approvalExpired, 'the approval request expired before this decision; request it again', { row: expired });
  }

  const decidedBy = `alcode:${sub}`;
  const decided = await recordDecision(input, binding, identity, action, target, row, decision, decidedBy, now, input.reason);
  return {
    ok: true,
    status: decided.status,
    approvalId: identity.approvalId,
    fingerprint: identity.fingerprint,
    candidateId: binding.candidateId,
    revision: binding.revision,
    expiresAt: decision === 'approve' ? now + WORKSPACE_APPROVAL_TTL_MS : undefined,
    row: decided,
  };
}

async function recordDecision(input, binding, identity, action, target, row, decision, decidedBy, now, userReason) {
  const before = asNonEmptyString(row.reason);
  const suffix = [decidedBy, asNonEmptyString(userReason)].filter((entry) => entry !== null).join(': ');
  if (decision === 'approve') {
    approveCandidate({
      authority: authorityOf(input, binding),
      candidate: identity.candidate,
      workspaceId: identity.subject.workspaceId,
      configVersion: WORKSPACE_APPROVAL_CONTRACT_VERSION,
      approvedBy: decidedBy,
      approvedAt: new Date(now).toISOString(),
    });
  } else {
    rejectCandidate({
      authority: authorityOf(input, binding),
      candidate: identity.candidate,
      workspaceId: identity.subject.workspaceId,
      configVersion: WORKSPACE_APPROVAL_CONTRACT_VERSION,
      rejectedBy: decidedBy,
      rejectedAt: new Date(now).toISOString(),
    });
  }
  const status = decision === 'approve' ? 'approved' : 'rejected';
  const next = decisionRow(
    row,
    status,
    before ?? `Target ${target} at candidate ${binding.candidateId}`,
    suffix,
    decidedBy,
    now,
    decision === 'approve' ? now + WORKSPACE_APPROVAL_TTL_MS : undefined,
  );
  return writeApprovalRow(input, binding.teamRunId, next, now);
}

/**
 * The read an executor calls immediately before acting. It never writes except to record a pending
 * request's expiry, and it never executes anything itself.
 */
export async function authorizeWorkspaceAction(input) {
  if (!isPlainObject(input)) return refuse(WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest, 'an authorization request is required');
  const action = canonicalAction(input.action);
  if (action === null) {
    return refuse(WORKSPACE_APPROVAL_ERROR_CODES.notConsequential, `'${String(input.action ?? '')}' is not a consequential workspace action`);
  }
  const target = asNonEmptyString(input.target);
  if (target === null || target.length > MAX_TARGET_LENGTH) {
    return refuse(WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest, `target must be a non-empty string of at most ${MAX_TARGET_LENGTH} characters`);
  }
  const now = nowOf(input.now);
  const binding = await loadCandidateBinding(input);
  if (!binding.ok) return binding;
  const identity = approvalIdentity(binding, action, target);

  const read = readBindingApprovals(input, binding, identity);
  if (!read.ok) return read;
  const { record, row } = read;

  if (record !== undefined && record.status === 'approved') {
    if (!isExpiredAt(record.approvedAt, record.timeoutMs, now)) {
      return {
        ok: true,
        status: 'approved',
        approval: approvalView(binding, identity, action, record),
        row,
      };
    }
    const expiresAt = expiryOf(record.approvedAt, record.timeoutMs);
    if (row === null || row.status !== 'pending' || pendingIsExpired(row, now)) {
      return refuse(
        WORKSPACE_APPROVAL_ERROR_CODES.approvalExpired,
        `the approval for ${action} on ${target} expired${expiresAt === null ? '' : ` at ${new Date(expiresAt).toISOString()}`}; request it again`,
        { approvalId: identity.approvalId, expiresAt },
      );
    }
  }

  if (row !== null && row.status === 'pending') {
    if (!pendingIsExpired(row, now)) {
      return refuse(
        WORKSPACE_APPROVAL_ERROR_CODES.approvalRequired,
        `the user has not decided ${action} on ${target}; the action is not executed`,
        { approvalId: identity.approvalId, expiresAt: pendingExpiredAt(row) },
      );
    }
    await recordDecision(input, binding, identity, action, target, row, 'reject', 'system:expiry', now, 'expired before a decision');
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.approvalExpired,
      `the approval request for ${action} on ${target} expired; the action is not executed`,
      { approvalId: identity.approvalId, expiresAt: pendingExpiredAt(row) },
    );
  }

  if (record !== undefined && record.status === 'rejected') {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.approvalRejected,
      `the user rejected ${action} on ${target}; the action is not executed`,
      { approvalId: identity.approvalId },
    );
  }
  if (record !== undefined && record.status === 'revoked') {
    return refuse(
      WORKSPACE_APPROVAL_ERROR_CODES.approvalRevoked,
      `the approval for ${action} on ${target} was revoked; the action is not executed`,
      { approvalId: identity.approvalId },
    );
  }
  return refuse(
    WORKSPACE_APPROVAL_ERROR_CODES.approvalRequired,
    `no user approval covers ${action} on ${target} at candidate ${binding.candidateId} revision ${binding.revision}; the action is not executed`,
    { approvalId: identity.approvalId },
  );
}

/**
 * Execute a consequential action only after its approval passes. The executor is not called on any
 * refusal, which is the observable "unexecuted" guarantee every denial path is tested against.
 */
export async function runConsequentialWorkspaceAction(input, execute) {
  if (!(execute instanceof Function)) throw new TypeError('a consequential action executor is required');
  const authorization = await authorizeWorkspaceAction(input);
  if (!authorization.ok) return { ...authorization, executed: false };
  const result = await execute(authorization.approval);
  return { ...authorization, executed: true, result };
}
