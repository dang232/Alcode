/**
 * quality-gate.js — one completion decision for a workspace task or run.
 *
 * This module adds the workspace binding around the existing verification
 * vocabulary; it is not a second gate. Three owners keep their existing
 * authority:
 *
 * - `senpi-task/src/verification/completion-gate.ts` decides whether the
 *   approved checks ran against the current tree and wrote host-captured
 *   evidence. It is called here with the canonical candidate as its workspace.
 * - `senpi-task/src/agents/builtin/gate-reviewer.ts` names the independent
 *   reviewer. A review is only accepted from that identity, on a different
 *   instance than any executor, against the same candidate revision.
 * - `finance-gate.js` recomputes the finance model. Agent arithmetic is never
 *   accepted as a calculation result.
 *
 * The new facts are the workspace bindings the engine cannot know:
 *
 * - the canonical integration candidate from task 15 (a worker checkout is not
 *   a candidate),
 * - the per-criterion evidence map for the task's acceptance criteria,
 * - artifact content hashes,
 * - and the follow-up tasks created from blocking findings on the existing
 *   team-core tasklist.
 *
 * Every failure returns `blocked` with the existing three-word vocabulary. A
 * missing, stale, timed-out, crashed or worker-authored evidence record never
 * decays into a pass, and a gate result never mints an approval. Approval stays
 * in the existing host-owned approval authority.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { GATE_REVIEWER_AGENT } from '../../../../omo-engine/senpi-task/src/agents/builtin/gate-reviewer.ts';
import { evaluateOrdinaryCompletion } from '../../../../omo-engine/senpi-task/src/verification/completion-gate.ts';
import { createTeamTask, listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { loadWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import { IntegrationCandidateSchema, snapshotContentHash } from './contracts.js';
import { FinanceGateError, evaluateFinanceRun } from './finance-gate.js';
import { workspaceRevision } from './revision.js';

export const QUALITY_GATE_FINDING_KIND = 'quality-gate-finding';

// The builtin reviewer owns the identity. The legacy spelling is accepted for
// the same reason the engine aliases it: an existing run may have recorded it.
const REVIEWER_AGENT_NAMES = Object.freeze([GATE_REVIEWER_AGENT.name, 'omo-senpi-gate-reviewer']);
const TRUSTED_EVIDENCE_SOURCES = new Set(['host']);
const PASSING_STATUS = 'passed';
const ACCEPTING_REVIEW = 'pass';
const REJECTED_REVIEW_RESULTS = new Set(['reject', 'rejected']);
const MISSING_REVIEW_RESULTS = new Set([
  'missing',
  'pending',
  'timeout',
  'timed_out',
  'crash',
  'crashed',
  'cancelled',
]);

const digest = (content) => createHash('sha256').update(content).digest('hex');

function finding(code, reason, extra = {}) {
  return Object.freeze({ code, reason, ...extra });
}

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error);
}

async function loadIntegrationCandidate(input) {
  const candidateId = asNonEmptyString(input.integrationCandidateId);
  if (candidateId === null) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        'no canonical integration candidate id was supplied; a worker checkout cannot be approved',
      ),
    };
  }
  if (!isPlainObject(input.config)) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        'the team-core config is required to read the canonical integration candidate',
      ),
    };
  }
  let record;
  try {
    record = await loadWorkspaceRecord(input.teamRunId, 'integration_candidate', candidateId, input.config);
  } catch (error) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        `no integration candidate ${candidateId} was written by the canonical integration step: ${reasonOf(error)}`,
      ),
    };
  }
  let workspace;
  try {
    workspace = await loadWorkspaceMetadata(input.teamRunId, input.config);
  } catch (error) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        `the workspace sidecar cannot name the canonical candidate: ${reasonOf(error)}`,
      ),
    };
  }
  if (workspace.integrationCandidateId !== candidateId) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        `candidate ${candidateId} is not the run's current canonical candidate (${workspace.integrationCandidateId ?? 'none'})`,
      ),
    };
  }
  const parsed = IntegrationCandidateSchema.safeParse(record.content);
  if (!parsed.success) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        `integration candidate is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      ),
    };
  }
  const candidate = parsed.data;
  if (candidate.candidateId !== candidateId || record.id !== candidateId) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        `integration record ${record.id} does not describe candidate ${candidate.candidateId}`,
      ),
    };
  }
  if (candidate.teamRunId !== input.teamRunId) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        `integration candidate belongs to run ${candidate.teamRunId}, not ${input.teamRunId}`,
      ),
    };
  }
  if (candidate.status !== 'ready') {
    return {
      finding: finding(
        'verification_provenance_unknown',
        `integration candidate ${candidate.candidateId} is ${candidate.status}; only a ready integrated candidate can be approved`,
      ),
    };
  }
  const { contentHash, ...body } = candidate;
  if (snapshotContentHash(body) !== contentHash) {
    return {
      finding: finding(
        'verification_evidence_malformed',
        `integration candidate ${candidate.candidateId} does not match its recorded content hash`,
      ),
    };
  }
  let revision;
  try {
    revision = workspaceRevision(candidate.worktreePath);
  } catch (error) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        `integration candidate ${candidate.candidateId} has no readable revision: ${reasonOf(error)}`,
      ),
    };
  }
  if (revision !== candidate.revision) {
    return {
      finding: finding(
        'verification_stale',
        `integration candidate ${candidate.candidateId} records revision ${candidate.revision}, but its tree is ${revision}; a candidate edit invalidates the pass`,
      ),
    };
  }
  return { candidate, revision };
}

function runVerificationGate(input, candidate, revision) {
  if (!isPlainObject(input.verification)) {
    return {
      finding: finding(
        'verification_evidence_missing',
        'no verification gate input was supplied; a workspace run needs host-captured evidence',
      ),
    };
  }
  if (asNonEmptyString(input.verification.taskId) === null) {
    return {
      finding: finding(
        'verification_evidence_missing',
        'the verification gate input must name the task whose evidence namespace it reads',
      ),
    };
  }
  const suppliedWorkspace = asNonEmptyString(input.verification.workspaceDir);
  if (suppliedWorkspace !== null && resolve(suppliedWorkspace) !== resolve(candidate.worktreePath)) {
    return {
      finding: finding(
        'verification_provenance_unknown',
        'verification evidence was captured against a directory other than the integrated candidate',
      ),
    };
  }
  const suppliedRevision = asNonEmptyString(input.verification.sourceRevision);
  if (suppliedRevision !== null && suppliedRevision !== revision) {
    return {
      finding: finding(
        'verification_stale',
        'verification evidence was captured against a revision other than the integrated candidate',
      ),
    };
  }
  let verdict;
  try {
    verdict = evaluateOrdinaryCompletion({
      ...input.verification,
      workspaceDir: candidate.worktreePath,
      sourceRevision: revision,
    });
  } catch (error) {
    return {
      finding: finding(
        'verification_evidence_malformed',
        `verification gate could not read the evidence: ${reasonOf(error)}`,
      ),
    };
  }
  if (verdict.verification === 'verified') return { finding: null };
  if (verdict.verification === 'unverified') {
    return {
      finding: finding(
        'verification_evidence_missing',
        verdict.reason ?? 'no approved verification checks apply to this workspace, so no pass is claimed',
      ),
    };
  }
  const code = verdict.code ?? 'verification_evidence_missing';
  return { finding: finding(code, verdict.reason ?? 'verification evidence is not acceptable') };
}

function isEvidenceRecord(value) {
  return isPlainObject(value)
    && asNonEmptyString(value.evidenceId) !== null
    && asNonEmptyString(value.status) !== null
    && asNonEmptyString(value.revision) !== null;
}

function supportingRecords(records, criterion) {
  return records.filter((record) => Array.isArray(record.criteria) && record.criteria.includes(criterion));
}

// The one acceptance rule for a criterion or a required-evidence label. The
// exact words are deliberate: only a host-captured `passed` record on the
// candidate revision accepts. Everything else keeps its most specific reason so
// a repair knows what to rerun.
function evidenceBlockingFinding(records, label, candidateRevision) {
  if (records.length === 0) {
    return finding('verification_evidence_missing', `${label} has no evidence record`, { criterion: label });
  }
  const untrusted = records.find((record) => !TRUSTED_EVIDENCE_SOURCES.has(asNonEmptyString(record.capturedBy) ?? ''));
  if (untrusted !== undefined) {
    return finding(
      'verification_evidence_malformed',
      `${label} is supported only by worker-authored evidence; an executor's self-report never approves`,
      { criterion: label },
    );
  }
  const failed = records.find((record) => record.status !== PASSING_STATUS);
  if (failed !== undefined) {
    return finding(
      'verification_failed',
      `${label} evidence is ${failed.status}; a run passes only with a passed record`,
      { criterion: label },
    );
  }
  const stale = records.find((record) => record.revision !== candidateRevision);
  if (stale !== undefined) {
    return finding(
      'verification_stale',
      `${label} evidence was captured against ${stale.revision}, not the integrated candidate`,
      { criterion: label },
    );
  }
  return finding('verification_evidence_missing', `${label} has no current evidence`, { criterion: label });
}

function criterionResults(input, candidateRevision) {
  const criteria = Array.isArray(input.acceptanceCriteria) ? input.acceptanceCriteria : [];
  const records = Array.isArray(input.evidence) ? input.evidence.filter(isEvidenceRecord) : [];
  const results = [];
  const findings = [];
  for (const rawCriterion of criteria) {
    const criterion = asNonEmptyString(rawCriterion);
    if (criterion === null) continue;
    const supporting = supportingRecords(records, criterion);
    const accepted = supporting.filter((record) => (
      record.status === PASSING_STATUS
      && TRUSTED_EVIDENCE_SOURCES.has(asNonEmptyString(record.capturedBy) ?? '')
      && record.revision === candidateRevision
    ));
    if (accepted.length > 0) {
      results.push({ criterion, coveredBy: accepted.map((record) => record.evidenceId) });
      continue;
    }
    findings.push(evidenceBlockingFinding(supporting, criterion, candidateRevision));
  }
  return { results, findings };
}

function requiredEvidenceResults(input, candidateRevision, reviewAccepted, financeAccepted) {
  const labels = Array.isArray(input.requiredEvidence) ? input.requiredEvidence : [];
  const records = Array.isArray(input.evidence) ? input.evidence.filter(isEvidenceRecord) : [];
  const results = [];
  const findings = [];
  for (const rawLabel of labels) {
    const label = asNonEmptyString(rawLabel);
    if (label === null) continue;
    if (label === 'review' && reviewAccepted) {
      results.push({ label, coveredBy: ['review'] });
      continue;
    }
    if (label === 'finance' && financeAccepted) {
      results.push({ label, coveredBy: ['finance'] });
      continue;
    }
    const supporting = records.filter((record) => {
      const kind = asNonEmptyString(record.kind);
      const recordLabels = Array.isArray(record.labels) ? record.labels : [];
      return kind === label || recordLabels.includes(label);
    });
    const accepted = supporting.filter((record) => (
      record.status === PASSING_STATUS
      && TRUSTED_EVIDENCE_SOURCES.has(asNonEmptyString(record.capturedBy) ?? '')
      && record.revision === candidateRevision
    ));
    if (accepted.length > 0) {
      results.push({ label, coveredBy: accepted.map((record) => record.evidenceId) });
      continue;
    }
    findings.push(evidenceBlockingFinding(supporting, label, candidateRevision));
  }
  return { results, findings };
}

function reviewFinding(input, candidate, revision) {
  const review = input.review;
  if (!isPlainObject(review)) {
    return {
      finding: finding('verification_evidence_missing', 'no independent reviewer result was supplied'),
      accepted: false,
    };
  }
  const result = asNonEmptyString(review.result);
  if (result !== null && REJECTED_REVIEW_RESULTS.has(result)) {
    return {
      finding: finding('verification_failed', `the independent reviewer rejected the candidate: ${asNonEmptyString(review.reason) ?? 'no reason given'}`),
      accepted: false,
    };
  }
  if (result === null || MISSING_REVIEW_RESULTS.has(result)) {
    return {
      finding: finding(
        'verification_evidence_missing',
        `the independent reviewer did not return a passing result (${result ?? 'missing'})`,
      ),
      accepted: false,
    };
  }
  if (result !== ACCEPTING_REVIEW) {
    return {
      finding: finding('verification_evidence_malformed', `unknown reviewer result: ${result}`),
      accepted: false,
    };
  }
  const agentName = asNonEmptyString(review.agentName);
  if (agentName === null || !REVIEWER_AGENT_NAMES.includes(agentName)) {
    return {
      finding: finding(
        'verification_evidence_malformed',
        `the review must come from ${GATE_REVIEWER_AGENT.name}, not ${agentName ?? 'an unnamed agent'}`,
      ),
      accepted: false,
    };
  }
  const instanceId = asNonEmptyString(review.instanceId);
  if (instanceId === null) {
    return {
      finding: finding('verification_evidence_malformed', 'the reviewer instance is missing'),
      accepted: false,
    };
  }
  const executors = Array.isArray(input.executorInstanceIds) ? input.executorInstanceIds : null;
  if (executors === null) {
    return {
      finding: finding(
        'verification_evidence_malformed',
        'executor instance ids are required to prove the reviewer is independent',
      ),
      accepted: false,
    };
  }
  if (executors.includes(instanceId)) {
    return {
      finding: finding(
        'verification_evidence_malformed',
        'the reviewer is the executor; an executor cannot approve its own work',
      ),
      accepted: false,
    };
  }
  if (review.candidateId !== undefined && review.candidateId !== candidate.candidateId) {
    return {
      finding: finding('verification_stale', 'the review names a different integration candidate'),
      accepted: false,
    };
  }
  if (asNonEmptyString(review.revision) !== revision) {
    return {
      finding: finding(
        'verification_stale',
        'the review was written against a different integration revision',
      ),
      accepted: false,
    };
  }
  return {
    finding: null,
    accepted: true,
    review: Object.freeze({ agentName, instanceId, revision }),
  };
}

function collectArtifactRefs(input) {
  const refs = [];
  const seen = new Set();
  const candidates = [];
  if (Array.isArray(input.artifacts)) candidates.push(...input.artifacts);
  if (Array.isArray(input.evidence)) {
    for (const record of input.evidence) {
      if (isPlainObject(record) && Array.isArray(record.artifactRefs)) candidates.push(...record.artifactRefs);
    }
  }
  for (const ref of candidates) {
    if (!isPlainObject(ref)) {
      refs.push({ artifactId: null, contentHash: null });
      continue;
    }
    const artifactId = asNonEmptyString(ref.artifactId);
    const contentHash = asNonEmptyString(ref.contentHash);
    const key = `${artifactId ?? ''}\n${contentHash ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ artifactId, contentHash });
  }
  return refs;
}

async function artifactFindings(input) {
  const refs = collectArtifactRefs(input);
  if (refs.length === 0) return [];
  if (!isPlainObject(input.artifactStore) || !(input.artifactStore.read instanceof Function)) {
    return [finding('verification_evidence_malformed', 'artifact hashes cannot be verified without an artifact store')];
  }
  const findings = [];
  for (const ref of refs) {
    if (ref.artifactId === null || ref.contentHash === null || !/^[a-f0-9]{64}$/.test(ref.contentHash)) {
      findings.push(finding('verification_evidence_malformed', 'an artifact reference is missing its id or a valid content hash'));
      continue;
    }
    let read;
    try {
      read = await input.artifactStore.read({ teamRunId: input.teamRunId, artifactId: ref.artifactId });
    } catch (error) {
      findings.push(finding(
        'verification_evidence_malformed',
        `artifact ${ref.artifactId} cannot be read: ${reasonOf(error)}`,
      ));
      continue;
    }
    if (digest(read.content) !== ref.contentHash) {
      findings.push(finding(
        'verification_evidence_malformed',
        `artifact ${ref.artifactId} does not match its recorded content hash`,
      ));
    }
  }
  return findings;
}

function financeRequired(input) {
  if (isPlainObject(input.finance) && input.finance.required === true) return true;
  const labels = Array.isArray(input.requiredEvidence) ? input.requiredEvidence : [];
  return labels.includes('finance');
}

async function financeEvaluation(input, nowValue) {
  if (!financeRequired(input)) return { findings: [], accepted: false, evaluation: null };
  const financeStore = isPlainObject(input.finance) && isPlainObject(input.finance.artifactStore)
    ? input.finance.artifactStore
    : input.artifactStore;
  if (!isPlainObject(financeStore)) {
    return {
      findings: [finding('verification_evidence_malformed', 'finance criteria require the task-16 artifact store')],
      accepted: false,
      evaluation: null,
    };
  }
  try {
    const evaluation = await evaluateFinanceRun({
      teamRunId: input.teamRunId,
      artifactStore: financeStore,
      now: () => nowValue,
    });
    return { findings: [], accepted: true, evaluation };
  } catch (error) {
    if (error instanceof FinanceGateError) {
      return {
        findings: [finding('verification_failed', `${error.code}: ${error.message}`)],
        accepted: false,
        evaluation: null,
      };
    }
    return {
      findings: [finding('verification_failed', `finance calculation failed: ${reasonOf(error)}`)],
      accepted: false,
      evaluation: null,
    };
  }
}

async function ensureFollowUpTask(input, candidate, item, now) {
  if (input.createFollowUpTask instanceof Function) {
    return input.createFollowUpTask({ teamRunId: input.teamRunId, candidateId: candidate.candidateId, finding: item });
  }
  if (!isPlainObject(input.config)) {
    throw new Error('team-core config is required to create a gate follow-up task');
  }
  const context = { teamRunId: input.teamRunId, config: input.config };
  const tasks = await listTeamTasks(context);
  const key = `${candidate.candidateId}\n${item.code}\n${item.criterion ?? ''}`;
  const existing = tasks.find((task) => isPlainObject(task.metadata)
    && task.metadata.kind === QUALITY_GATE_FINDING_KIND
    && `${task.metadata.candidateId}\n${task.metadata.code}\n${task.metadata.criterion ?? ''}` === key);
  if (existing !== undefined) return String(existing.id);
  const taskInput = {
    subject: `Resolve quality gate finding: ${item.code}`,
    description: [
      item.reason,
      `Integration candidate: ${candidate.candidateId}`,
      item.criterion === undefined ? null : `Criterion: ${item.criterion}`,
      'Repair the cause, rerun the required evidence against the same integrated candidate, and request a new independent review.',
    ].filter((line) => line !== null).join('\n'),
    status: 'pending',
    metadata: {
      taskKey: `quality-gate-${digest(key).slice(0, 12)}`,
      kind: QUALITY_GATE_FINDING_KIND,
      candidateId: candidate.candidateId,
      code: item.code,
      revision: candidate.revision,
      createdAt: now,
    },
  };
  const owner = asNonEmptyString(item.owner);
  if (owner !== null) taskInput.owner = owner;
  if (item.criterion !== undefined) taskInput.metadata.criterion = item.criterion;
  const task = await createTeamTask(context, taskInput);
  return String(task.id);
}

async function followUpTasks(input, candidate, findings, now) {
  if (findings.length === 0 || input.followUp === false) return { ids: [], warnings: [] };
  const ids = [];
  const warnings = [];
  for (const item of findings) {
    try {
      ids.push(await ensureFollowUpTask(input, candidate, item, now));
    } catch (error) {
      warnings.push(`quality gate follow-up task failed: ${reasonOf(error)}`);
    }
  }
  return { ids, warnings };
}

/**
 * Evaluate one workspace completion.
 *
 * @param {object} input
 * @param {string} input.teamRunId the run the candidate belongs to.
 * @param {string} input.integrationCandidateId the task-15 record id; the gate reads it
 *   from the team-core record store, never from a caller-shaped object.
 * @param {object} input.config team-core config used to read the candidate and write tasks.
 * @param {object} input.verification the existing completion-gate input
 *   (`catalogue`, `evidenceRoot`, `epoch`, optional requirements/receiptRoot).
 * @param {string[]} [input.acceptanceCriteria] task acceptance criteria.
 * @param {object[]} [input.evidence] workspace evidence records:
 *   `{evidenceId, kind, labels, status, capturedBy, revision, criteria, artifactRefs}`.
 * @param {string[]} [input.requiredEvidence] workflow quality-gate labels.
 * @param {string[]} [input.executorInstanceIds] instances that authored the work.
 * @param {object} [input.review] `{agentName, instanceId, result, revision, candidateId?}`.
 * @param {object} [input.artifactStore] task-16 store used to verify artifact hashes.
 * @param {object} [input.finance] `{required, artifactStore}`.
 * @param {object} [input.config] team-core config when follow-up tasks are written.
 * @param {Function} [input.createFollowUpTask] injected task writer override.
 * @param {Function} [input.now] clock injection.
 * @returns {Promise<object>} frozen gate result; only `verified` may complete a run.
 */
export async function evaluateWorkspaceQualityGate(input) {
  if (!isPlainObject(input)) throw new TypeError('quality gate input is required');
  const teamRunId = asNonEmptyString(input.teamRunId);
  if (teamRunId === null) throw new TypeError('teamRunId is required');
  const nowValue = input.now instanceof Function ? input.now() : Date.now();

  const integration = await loadIntegrationCandidate({ ...input, teamRunId });
  if (integration.finding !== undefined) {
    return Object.freeze({
      verdict: Object.freeze({ verification: 'blocked', code: integration.finding.code, reason: integration.finding.reason }),
      candidateId: null,
      revision: null,
      criteria: Object.freeze([]),
      requiredEvidence: Object.freeze([]),
      review: null,
      finance: null,
      findings: Object.freeze([integration.finding]),
      followUpTaskIds: Object.freeze([]),
      warnings: Object.freeze([]),
    });
  }

  const { candidate, revision } = integration;
  const findings = [];
  const verification = runVerificationGate(input, candidate, revision);
  if (verification.finding !== null) findings.push(verification.finding);

  const criteria = criterionResults(input, revision);
  findings.push(...criteria.findings);

  const reviewed = reviewFinding(input, candidate, revision);
  if (reviewed.finding !== null) findings.push(reviewed.finding);

  const finance = await financeEvaluation(input, nowValue);
  findings.push(...finance.findings);

  const required = requiredEvidenceResults(
    input,
    revision,
    reviewed.accepted,
    finance.accepted,
  );
  findings.push(...required.findings);

  const artifacts = await artifactFindings(input);
  findings.push(...artifacts);

  // A missing follow-up task must not turn a refusal into a pass; it is visible
  // in `warnings` beside the block instead.
  const followUp = await followUpTasks(input, candidate, findings, nowValue);
  const verdict = findings.length === 0
    ? Object.freeze({ verification: 'verified' })
    : Object.freeze({
      verification: 'blocked',
      code: findings[0].code,
      reason: findings.map((item) => item.reason).join('; '),
    });

  return Object.freeze({
    verdict,
    candidateId: candidate.candidateId,
    revision,
    criteria: Object.freeze(criteria.results.map((entry) => Object.freeze(entry))),
    requiredEvidence: Object.freeze(required.results.map((entry) => Object.freeze(entry))),
    review: reviewed.accepted ? reviewed.review : null,
    finance: finance.evaluation === null
      ? null
      : Object.freeze({
        label: finance.evaluation.label,
        inputsHash: finance.evaluation.inputsHash,
        checks: finance.evaluation.checks.length,
        sourceRefs: finance.evaluation.sourceRefs,
      }),
    findings: Object.freeze(findings),
    followUpTaskIds: Object.freeze(followUp.ids),
    warnings: Object.freeze(followUp.warnings),
  });
}
