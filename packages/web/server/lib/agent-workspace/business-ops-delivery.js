// Deterministic delivery/review gate for the built-in Business Operations pack.
//
// The pack's workflow says what must exist; this module checks the immutable
// artifact versions the run already wrote and only then appends one
// `business-ops-review.md` version. It owns no content store, session,
// scheduler or process engine: every read and write goes through the task-16
// artifact store under the run's own namespace.
//
// Impact evidence is explicit data, never inferred. `impact-estimate.md` must
// start with a `METHOD:` line, separate `MEASURED:` claims (which must name a
// data source) from `ESTIMATE:` claims (which are labeled by construction), and
// leave no numeric impact claim unlabeled. A missing label or an unsupported
// measured claim blocks the review and writes nothing. The module changes no
// production process, system or budget.
import { BUSINESS_OPS_REQUIRED_INPUTS } from './business-ops-pack.js';

const BUSINESS_OPS_CURRENT_STATE_FILENAME = 'current-state-map.md';
const BUSINESS_OPS_ASSUMPTIONS_FILENAME = 'assumptions.md';
const BUSINESS_OPS_PROPOSED_STATE_FILENAME = 'proposed-state-map.md';
const BUSINESS_OPS_IMPACT_FILENAME = 'impact-estimate.md';
const BUSINESS_OPS_VALIDATION_FILENAME = 'validation-steps.md';
const BUSINESS_OPS_IMPLEMENTATION_FILENAME = 'implementation-note.md';
export const BUSINESS_OPS_REVIEW_FILENAME = 'business-ops-review.md';
export const BUSINESS_OPS_REVIEW_TASK_ID = 'review';

const METHOD_PATTERN = /^\s*METHOD\s*:\s*(.+)\s*$/im;
const MEASURED_PATTERN = /^\s*(?:[-*]\s*)?MEASURED\s*:\s*(.+)\s*$/i;
const ESTIMATE_PATTERN = /^\s*(?:[-*]\s*)?ESTIMATED?\s*:\s*(.+)\s*$/i;
const MEASURED_SOURCE_PATTERN = /\b(?:source|data|observed|measured from|from artifact|artifact)\b\s*[:\-]/i;
const ASSUMPTION_PATTERN = /^\s*(?:[-*]\s*)?(?:ASSUMPTION|ASSUMPTIONS?|ASSUMED)\s*:\s*(.+)\s*$/i;
const ASSUMPTIONS_HEADING_PATTERN = /^#{1,6}\s*assumptions?\b/i;
const VALIDATION_EVIDENCE_PATTERN = /\b(?:baseline|before|after|metric|measure|compare|pilot|test|verify|validate|evidence|target)\b/i;
// A numeric impact claim is a percent, currency amount, duration, volume or
// multiplier. Plain dates and version numbers deliberately do not match.
const IMPACT_NUMBER_PATTERN = /(?:\d+(?:\.\d+)?\s?%|\$\s?\d|\b\d+(?:\.\d+)?\s*(?:days?|weeks?|hours?|minutes?|months?|customers?|users?|people|fte|orders?|tickets?|cases?)\b|\b\d+(?:\.\d+)?x\b)/i;

const valueTag = (value) => Object.prototype.toString.call(value);

const artifactKey = (taskId, filename) => `${taskId}\n${filename}`;

export class BusinessOpsDeliveryError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'BusinessOpsDeliveryError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

function fail(code, message, details) {
  throw new BusinessOpsDeliveryError(message, code, details);
}

function requireArtifactStore(artifactStore) {
  if (artifactStore === undefined || artifactStore === null) {
    fail(
      'business_ops_review_invalid_dependency',
      'the Business Operations review gate requires an artifact store',
    );
  }
  if (
    !(artifactStore.list instanceof Function)
    || !(artifactStore.read instanceof Function)
    || !(artifactStore.write instanceof Function)
  ) {
    fail(
      'business_ops_review_invalid_dependency',
      'the Business Operations review gate requires an artifact store with list, read and write',
    );
  }
}

function requireTeamRunId(teamRunId) {
  if (valueTag(teamRunId) !== '[object String]' || teamRunId.trim() === '') {
    fail('business_ops_review_invalid_dependency', 'the Business Operations review gate requires a teamRunId');
  }
  return teamRunId.trim();
}

function latestArtifacts(artifacts) {
  const latest = new Map();
  for (const artifact of artifacts) {
    const key = artifactKey(artifact.taskId, artifact.filename);
    const current = latest.get(key);
    if (current === undefined || artifact.versionNumber > current.versionNumber) {
      latest.set(key, artifact);
    }
  }
  return latest;
}

async function readArtifactText(artifactStore, teamRunId, artifact) {
  const read = await artifactStore.read({ teamRunId, artifactId: artifact.artifactId });
  return Buffer.from(read.content).toString('utf8');
}

function nonEmptyBody(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

function assertMap(text, filename, code) {
  const body = nonEmptyBody(text);
  if (body.length === 0 || body.join(' ').length < 20) {
    fail(code, `the ${filename} artifact is empty or too short to be a process map`);
  }
}

const PLACEHOLDER_PATTERN = /^(?:none|n\/a|no assumptions?|tbd|todo)\b/i;

function extractAssumptions(text) {
  const labeled = [];
  for (const line of text.split(/\r?\n/)) {
    const match = ASSUMPTION_PATTERN.exec(line);
    if (match !== null && !PLACEHOLDER_PATTERN.test(match[1].trim())) labeled.push(match[1].trim());
  }
  if (labeled.length > 0) return labeled;

  const lines = text.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => ASSUMPTIONS_HEADING_PATTERN.test(line.trim()));
  if (headingIndex !== -1) {
    const body = lines
      .slice(headingIndex + 1)
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
      .filter((line) => !PLACEHOLDER_PATTERN.test(line.replace(/^[-*]\s*/, '')));
    if (body.length > 0) return body;
  }

  fail(
    'business_ops_assumptions_missing',
    'the assumptions artifact must list at least one assumption',
  );
}

function extractMethod(text) {
  const match = METHOD_PATTERN.exec(text);
  if (match === null || match[1].trim() === '') {
    fail(
      'business_ops_impact_method_missing',
      'the impact estimate must start with a non-empty METHOD line',
    );
  }
  return match[1].trim();
}

function splitLabeledClaims(text) {
  const measured = [];
  const estimates = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const measuredMatch = MEASURED_PATTERN.exec(line);
    if (measuredMatch !== null) {
      measured.push({ lineNumber: index + 1, text: measuredMatch[1].trim() });
      continue;
    }
    const estimateMatch = ESTIMATE_PATTERN.exec(line);
    if (estimateMatch !== null) {
      estimates.push({ lineNumber: index + 1, text: estimateMatch[1].trim() });
    }
  }
  return { measured, estimates };
}

function findUnlabeledClaim(text) {
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (METHOD_PATTERN.test(line) || MEASURED_PATTERN.test(line) || ESTIMATE_PATTERN.test(line)) continue;
    if (IMPACT_NUMBER_PATTERN.test(line)) {
      return { lineNumber: index + 1, text: trimmed };
    }
  }
  return null;
}

function assertMeasuredSources(measured) {
  for (const claim of measured) {
    if (!MEASURED_SOURCE_PATTERN.test(claim.text)) {
      fail(
        'business_ops_measured_without_source',
        'a MEASURED claim names no data source; a measured impact needs data',
        { lineNumber: claim.lineNumber, text: claim.text },
      );
    }
  }
}

function assertImpactEstimate(text) {
  const method = extractMethod(text);
  const { measured, estimates } = splitLabeledClaims(text);
  const unlabeled = findUnlabeledClaim(text);
  if (unlabeled !== null) {
    fail(
      'business_ops_estimate_unlabeled',
      'the impact estimate contains a numeric claim without a MEASURED or ESTIMATE label',
      unlabeled,
    );
  }
  assertMeasuredSources(measured);
  if (measured.length === 0 && estimates.length === 0) {
    fail(
      'business_ops_impact_claim_missing',
      'the impact estimate contains no MEASURED or ESTIMATE claim',
    );
  }
  return { method, measured, estimates };
}

function assertValidationSteps(text) {
  const body = nonEmptyBody(text);
  if (body.length === 0 || body.join(' ').length < 20) {
    fail(
      'business_ops_validation_missing',
      'the validation-steps artifact is empty or too short to be a validation plan',
    );
  }
  if (!VALIDATION_EVIDENCE_PATTERN.test(text)) {
    fail(
      'business_ops_validation_missing',
      'the validation steps name no baseline, measure, comparison or evidence',
    );
  }
}

function assertImplementationNote(text) {
  const body = nonEmptyBody(text);
  if (body.length === 0 || body.join(' ').length < 20) {
    fail(
      'business_ops_implementation_missing',
      'the implementation-note artifact is empty or too short to be an implementation note',
    );
  }
}

function renderReview(input) {
  const lines = [
    '# Business operations review',
    '',
    `Run: ${input.teamRunId}`,
    'Review status: PASS',
    'Review type: deterministic delivery/review gate',
    '',
    '## Impact method',
    '',
    input.method,
    '',
    '## Measured data',
    '',
    ...(input.measured.length === 0
      ? ['- None claimed.']
      : input.measured.map((claim) => `- MEASURED: ${claim.text}`)),
    '',
    '## Estimates',
    '',
    ...(input.estimates.length === 0
      ? ['- None claimed.']
      : input.estimates.map((claim) => `- ESTIMATE: ${claim.text}`)),
    '',
    '## Assumptions',
    '',
    ...input.assumptions.map((assumption) => `- ${assumption}`),
    '',
    '## Deliverables',
    '',
    '| Task | Artifact | Version | SHA-256 |',
    '| --- | --- | --- | --- |',
    ...input.deliverables.map((deliverable) => (
      `| ${deliverable.taskId} | ${deliverable.filename} | v${deliverable.versionNumber} | ${deliverable.contentHash} |`
    )),
    '',
    '## Validation and implementation',
    '',
    `- plan/${BUSINESS_OPS_VALIDATION_FILENAME} v${input.validation.versionNumber} (${input.validation.contentHash})`,
    `- plan/${BUSINESS_OPS_IMPLEMENTATION_FILENAME} v${input.implementation.versionNumber} (${input.implementation.contentHash})`,
    '',
    '## Boundary',
    '',
    '- Measured claims cite a data source; every projected or inferred impact is labeled ESTIMATE.',
    '- No numeric impact claim is left unlabeled.',
    '- This review is a plan artifact; it changes no production process, system or budget.',
    '',
  ];
  return lines.join('\n');
}

/**
 * Validate the run's immutable business-operations artifacts and append one
 * review receipt.
 *
 * Required inputs are every `BUSINESS_OPS_REQUIRED_INPUTS` version. The current
 * and proposed maps must be non-empty, the assumption register must name at
 * least one assumption, the impact estimate must carry a `METHOD:` line, and
 * every numeric impact claim must be a `MEASURED:` claim with a data source or
 * an `ESTIMATE:` claim. Any missing, empty, unlabeled or unsupported input
 * throws a `BusinessOpsDeliveryError` and writes nothing. A successful call
 * appends `review/business-ops-review.md` and reports the separated measured
 * and estimated claims.
 *
 * @param {object} input
 * @param {string} input.teamRunId the run whose artifact namespace is read.
 * @param {object} input.artifactStore task-16 store (`list`, `read`, `write`).
 */
export async function reviewBusinessOpsDelivery({ teamRunId, artifactStore } = {}) {
  const runId = requireTeamRunId(teamRunId);
  requireArtifactStore(artifactStore);

  const artifacts = await artifactStore.list({ teamRunId: runId });
  const latest = latestArtifacts(artifacts);

  const missing = BUSINESS_OPS_REQUIRED_INPUTS
    .filter((deliverable) => !latest.has(artifactKey(deliverable.taskId, deliverable.filename)))
    .map((deliverable) => `${deliverable.taskId}/${deliverable.filename}`);
  if (missing.length > 0) {
    fail(
      'business_ops_review_blocked',
      `missing required business-operations artifacts: ${missing.join(', ')}`,
      { missing },
    );
  }

  const required = BUSINESS_OPS_REQUIRED_INPUTS.map((deliverable) => ({
    ...deliverable,
    artifact: latest.get(artifactKey(deliverable.taskId, deliverable.filename)),
  }));
  const byName = new Map(required.map((item) => [item.filename, item]));

  const current = byName.get(BUSINESS_OPS_CURRENT_STATE_FILENAME);
  const assumptions = byName.get(BUSINESS_OPS_ASSUMPTIONS_FILENAME);
  const proposed = byName.get(BUSINESS_OPS_PROPOSED_STATE_FILENAME);
  const impact = byName.get(BUSINESS_OPS_IMPACT_FILENAME);
  const validation = byName.get(BUSINESS_OPS_VALIDATION_FILENAME);
  const implementation = byName.get(BUSINESS_OPS_IMPLEMENTATION_FILENAME);
  if (
    current === undefined
    || assumptions === undefined
    || proposed === undefined
    || impact === undefined
    || validation === undefined
    || implementation === undefined
  ) {
    fail(
      'business_ops_review_blocked',
      'the business-operations artifact set is incomplete',
    );
  }

  const currentText = await readArtifactText(artifactStore, runId, current.artifact);
  const assumptionsText = await readArtifactText(artifactStore, runId, assumptions.artifact);
  const proposedText = await readArtifactText(artifactStore, runId, proposed.artifact);
  const impactText = await readArtifactText(artifactStore, runId, impact.artifact);
  const validationText = await readArtifactText(artifactStore, runId, validation.artifact);
  const implementationText = await readArtifactText(artifactStore, runId, implementation.artifact);

  assertMap(currentText, BUSINESS_OPS_CURRENT_STATE_FILENAME, 'business_ops_current_state_missing');
  assertMap(proposedText, BUSINESS_OPS_PROPOSED_STATE_FILENAME, 'business_ops_proposed_state_missing');
  const assumptionList = extractAssumptions(assumptionsText);
  const impactClaims = assertImpactEstimate(impactText);
  assertValidationSteps(validationText);
  assertImplementationNote(implementationText);

  const deliverables = required.map((item) => ({
    taskId: item.taskId,
    filename: item.filename,
    label: item.label,
    versionNumber: item.artifact.versionNumber,
    artifactId: item.artifact.artifactId,
    contentHash: item.artifact.contentHash,
  }));
  const sourceRefs = deliverables.map((deliverable) => (
    `artifact:${deliverable.artifactId}@${deliverable.contentHash}`
  ));
  const content = renderReview({
    teamRunId: runId,
    method: impactClaims.method,
    measured: impactClaims.measured,
    estimates: impactClaims.estimates,
    assumptions: assumptionList,
    validation: validation.artifact,
    implementation: implementation.artifact,
    deliverables,
  });

  const artifact = await artifactStore.write({
    teamRunId: runId,
    taskId: BUSINESS_OPS_REVIEW_TASK_ID,
    filename: BUSINESS_OPS_REVIEW_FILENAME,
    content,
    mediaType: 'text/markdown',
    provenance: {
      createdBy: 'system',
      sourceRefs,
    },
  });

  return Object.freeze({
    reviewed: true,
    passed: true,
    teamRunId: runId,
    artifact,
    method: impactClaims.method,
    measured: Object.freeze(impactClaims.measured.map((claim) => Object.freeze({ ...claim }))),
    estimates: Object.freeze(impactClaims.estimates.map((claim) => Object.freeze({ ...claim }))),
    assumptions: Object.freeze([...assumptionList]),
    deliverables: Object.freeze(deliverables.map((deliverable) => Object.freeze({ ...deliverable }))),
  });
}
