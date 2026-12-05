// Deterministic delivery gate for the built-in Marketing pack.
//
// The pack's workflow says what must exist; this module checks the immutable
// artifact versions the run already wrote and only then appends one
// `delivery-package.md` version. It owns no content store, no session, no
// scheduler and no publishing client: every read and write goes through the
// task-16 artifact store under the run's own namespace.
//
// Review and approval are explicit data, never inferred. The reviewer writes
// exactly one `VERDICT: APPROVE|REQUEST_CHANGES` line, and the approval record
// must carry `STATUS: APPROVED` plus `APPROVED BY: <name>`. A missing,
// pending, rejected or malformed record blocks delivery. Nothing in this
// module posts, publishes, sends, uploads or schedules content, and no
// publishing credential is read.
import { MARKETING_REQUIRED_INPUTS } from './marketing-pack.js';

const MARKETING_REVIEW_FILENAME = 'review-summary.md';
const MARKETING_APPROVAL_FILENAME = 'approval-record.md';
export const MARKETING_DELIVERY_FILENAME = 'delivery-package.md';
export const MARKETING_DELIVERY_TASK_ID = 'deliver';

const SOURCE_URL_PATTERN = /https?:\/\/[^\s)\]>"',]+/gi;
const ESTIMATE_MARKER_PATTERN = /\b(?:estimate|estimated|estimate-only|assumption|assumed)\b/i;
const VERDICT_PATTERN = /^\s*VERDICT:\s*(APPROVE|REQUEST_CHANGES)\s*$/i;
const VERDICT_SCAN = /^\s*VERDICT:\s*(APPROVE|REQUEST_CHANGES)\s*$/gim;
const APPROVAL_STATUS_SCAN = /^\s*STATUS:\s*(APPROVED|REJECTED|PENDING)\s*$/gim;
const APPROVED_BY_PATTERN = /^\s*APPROVED BY:\s*(.+?)\s*$/im;

const valueTag = (value) => Object.prototype.toString.call(value);

const artifactKey = (taskId, filename) => `${taskId}\n${filename}`;

export class MarketingDeliveryError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'MarketingDeliveryError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

function fail(code, message, details) {
  throw new MarketingDeliveryError(message, code, details);
}

function requireArtifactStore(artifactStore) {
  if (artifactStore === undefined || artifactStore === null) {
    fail(
      'marketing_delivery_invalid_dependency',
      'the Marketing delivery gate requires an artifact store',
    );
  }
  if (
    !(artifactStore.list instanceof Function)
    || !(artifactStore.read instanceof Function)
    || !(artifactStore.write instanceof Function)
  ) {
    fail(
      'marketing_delivery_invalid_dependency',
      'the Marketing delivery gate requires an artifact store with list, read and write',
    );
  }
}

function requireTeamRunId(teamRunId) {
  if (valueTag(teamRunId) !== '[object String]' || teamRunId.trim() === '') {
    fail('marketing_delivery_invalid_dependency', 'the Marketing delivery gate requires a teamRunId');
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

function assertReviewVerdict(reviewText) {
  const verdicts = [...reviewText.matchAll(VERDICT_SCAN)].map((match) => match[1].toUpperCase());
  if (verdicts.length !== 1) {
    fail(
      'marketing_review_invalid',
      'the review summary must contain exactly one VERDICT line',
      { verdictCount: verdicts.length },
    );
  }
  const nonEmptyLines = reviewText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const lastLine = nonEmptyLines[nonEmptyLines.length - 1] ?? '';
  if (VERDICT_PATTERN.exec(lastLine) === null) {
    fail(
      'marketing_review_invalid',
      'the review verdict must be the final non-empty line of the review summary',
    );
  }
  if (verdicts[0] !== 'APPROVE') {
    fail(
      'marketing_review_blocked',
      `the review verdict is ${verdicts[0]}; delivery needs VERDICT: APPROVE`,
      { verdict: verdicts[0] },
    );
  }
  return verdicts[0];
}

function assertExplicitApproval(approvalText) {
  const statuses = [...approvalText.matchAll(APPROVAL_STATUS_SCAN)].map((match) => match[1].toUpperCase());
  if (statuses.length !== 1) {
    fail(
      'marketing_approval_invalid',
      'the approval record must contain exactly one STATUS line',
      { statusCount: statuses.length },
    );
  }
  if (statuses[0] !== 'APPROVED') {
    fail(
      'marketing_approval_blocked',
      `the approval status is ${statuses[0]}; delivery needs STATUS: APPROVED`,
      { status: statuses[0] },
    );
  }
  const approvedBy = APPROVED_BY_PATTERN.exec(approvalText);
  if (approvedBy === null || approvedBy[1].trim() === '') {
    fail(
      'marketing_approval_invalid',
      'the approval record must name the approver on an APPROVED BY line',
    );
  }
  return approvedBy[1].trim();
}

function assertSourceInventory(sourceText) {
  const sourceUrls = [...new Set(
    (sourceText.match(SOURCE_URL_PATTERN) ?? [])
      .map((url) => url.replace(/[.,;:]+$/, '')),
  )];
  if (sourceUrls.length === 0) {
    fail(
      'marketing_sources_missing',
      'the source inventory contains no source link',
    );
  }
  return sourceUrls;
}

function assertEstimateLabels(budgetText) {
  if (!ESTIMATE_MARKER_PATTERN.test(budgetText)) {
    fail(
      'marketing_estimate_labels_missing',
      'the budget assumptions contain no visible estimate or assumption marker',
    );
  }
}

function renderDeliveryPackage(input) {
  const lines = [
    '# Marketing delivery package',
    '',
    `Run: ${input.teamRunId}`,
    'Delivery status: approved for delivery',
    'EXTERNAL PUBLISH: none',
    '',
    '## Review evidence',
    '',
    `Review verdict: ${input.verdict}`,
    `Review artifact: review/${MARKETING_REVIEW_FILENAME} v${input.review.versionNumber} (${input.review.contentHash})`,
    '',
    '```text',
    input.reviewText.trim(),
    '```',
    '',
    '## Approval',
    '',
    `Approved by: ${input.approvedBy}`,
    `Approval artifact: approve/${MARKETING_APPROVAL_FILENAME} v${input.approval.versionNumber} (${input.approval.contentHash})`,
    '',
    '## Deliverables',
    '',
    '| Task | Artifact | Version | SHA-256 |',
    '| --- | --- | --- | --- |',
    ...input.deliverables.map((deliverable) => (
      `| ${deliverable.taskId} | ${deliverable.filename} | v${deliverable.versionNumber} | ${deliverable.contentHash} |`
    )),
    '',
    '## Sources',
    '',
    ...input.sourceUrls.map((url) => `- ${url}`),
    '',
    '## Estimate and assumption labels',
    '',
    `- draft/budget-assumptions.md v${input.budget.versionNumber} carries visible estimate/assumption markers.`,
    '',
    '## Boundary',
    '',
    '- Nothing was published, posted, sent, uploaded or scheduled.',
    '- No external publishing credential was read or used.',
    '- Publishing requires a separate explicit human action outside this run.',
    '',
  ];
  return lines.join('\n');
}

/**
 * Validate the run's immutable marketing artifacts and append one delivery
 * package version.
 *
 * Required inputs are every `MARKETING_REQUIRED_INPUTS` version plus an
 * approving review summary and an explicit approval record. Any missing
 * input, non-approving verdict, non-approved status or missing source/estimate
 * marker throws a `MarketingDeliveryError` and writes nothing. A successful
 * call appends `deliver/delivery-package.md` and reports `published: false`.
 *
 * @param {object} input
 * @param {string} input.teamRunId the run whose artifact namespace is read.
 * @param {object} input.artifactStore task-16 store (`list`, `read`, `write`).
 */
export async function assembleMarketingDeliveryPackage({ teamRunId, artifactStore } = {}) {
  const runId = requireTeamRunId(teamRunId);
  requireArtifactStore(artifactStore);

  const artifacts = await artifactStore.list({ teamRunId: runId });
  const latest = latestArtifacts(artifacts);

  const missing = MARKETING_REQUIRED_INPUTS
    .filter((deliverable) => !latest.has(artifactKey(deliverable.taskId, deliverable.filename)))
    .map((deliverable) => `${deliverable.taskId}/${deliverable.filename}`);
  if (missing.length > 0) {
    fail(
      'marketing_delivery_blocked',
      `missing required marketing artifacts: ${missing.join(', ')}`,
      { missing },
    );
  }

  const required = MARKETING_REQUIRED_INPUTS.map((deliverable) => ({
    ...deliverable,
    artifact: latest.get(artifactKey(deliverable.taskId, deliverable.filename)),
  }));
  const byName = new Map(required.map((item) => [item.filename, item]));

  const review = byName.get(MARKETING_REVIEW_FILENAME);
  const approval = byName.get(MARKETING_APPROVAL_FILENAME);
  const sourceInventory = byName.get('source-inventory.md');
  const budgetAssumptions = byName.get('budget-assumptions.md');
  if (
    review === undefined
    || approval === undefined
    || sourceInventory === undefined
    || budgetAssumptions === undefined
  ) {
    fail(
      'marketing_delivery_blocked',
      'the marketing artifact set is incomplete',
    );
  }

  const reviewText = await readArtifactText(artifactStore, runId, review.artifact);
  const approvalText = await readArtifactText(artifactStore, runId, approval.artifact);
  const sourceText = await readArtifactText(artifactStore, runId, sourceInventory.artifact);
  const budgetText = await readArtifactText(artifactStore, runId, budgetAssumptions.artifact);

  const verdict = assertReviewVerdict(reviewText);
  const approvedBy = assertExplicitApproval(approvalText);
  const sourceUrls = assertSourceInventory(sourceText);
  assertEstimateLabels(budgetText);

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
  const content = renderDeliveryPackage({
    teamRunId: runId,
    verdict,
    review: review.artifact,
    reviewText,
    approval: approval.artifact,
    approvedBy,
    budget: budgetAssumptions.artifact,
    deliverables,
    sourceUrls,
  });

  const artifact = await artifactStore.write({
    teamRunId: runId,
    taskId: MARKETING_DELIVERY_TASK_ID,
    filename: MARKETING_DELIVERY_FILENAME,
    content,
    mediaType: 'text/markdown',
    provenance: {
      createdBy: 'system',
      sourceRefs,
    },
  });

  return Object.freeze({
    delivered: true,
    published: false,
    teamRunId: runId,
    artifact,
    deliverables,
    review: Object.freeze({
      verdict,
      artifactId: review.artifact.artifactId,
      contentHash: review.artifact.contentHash,
    }),
    approval: Object.freeze({
      approvedBy,
      artifactId: approval.artifact.artifactId,
      contentHash: approval.artifact.contentHash,
    }),
    sourceUrls: Object.freeze(sourceUrls),
  });
}
