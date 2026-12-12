// Deterministic verification gate for the built-in Finance pack.
//
// The pack's workflow says what must exist; this module re-reads the immutable
// artifact versions the run already wrote, recomputes the model with
// `finance-calc.js`, compares every declared output, checks the review verdict
// and only then appends one `verify/validation-report.json` version. It owns no
// content store, session, scheduler, spreadsheet parser or financial
// integration: every read and write goes through the task-16 artifact store
// under the run's own namespace.
//
// Agent arithmetic is never evidence. `declaredOutputs` in the model artifact
// must match the deterministic recomputation, and a declared actual basis that
// disagrees with the source/model basis fails. The gate holds no credential and
// performs no payment, trade, transfer or other external action.
import {
  FINANCE_ENGINE_VERSION,
  FINANCE_MODEL_VERSION,
  FinanceCalculationError,
  calculateFinanceModel,
  renderFinanceReport,
} from './finance-calc.js';
import { FINANCE_REQUIRED_INPUTS } from './finance-pack.js';

export const FINANCE_VALIDATION_TASK_ID = 'verify';
export const FINANCE_VALIDATION_FILENAME = 'validation-report.json';
export const FINANCE_SOURCE_FILENAME = 'source-data.json';
export const FINANCE_ASSUMPTIONS_FILENAME = 'assumptions.json';
export const FINANCE_MODEL_FILENAME = 'financial-model.json';
export const FINANCE_REVIEW_FILENAME = 'review-summary.md';

const VERDICT_PATTERN = /^\s*VERDICT:\s*(APPROVE|REQUEST_CHANGES)\s*$/i;
const VERDICT_SCAN = /^\s*VERDICT:\s*(APPROVE|REQUEST_CHANGES)\s*$/gim;

const valueTag = (value) => Object.prototype.toString.call(value);

const artifactKey = (taskId, filename) => `${taskId}\n${filename}`;

export class FinanceGateError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'FinanceGateError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

const fail = (code, message, details) => {
  throw new FinanceGateError(message, code, details);
};

function requireArtifactStore(artifactStore) {
  if (artifactStore === undefined || artifactStore === null) {
    fail('finance_gate_invalid_dependency', 'the Finance gate requires an artifact store');
  }
  if (
    !(artifactStore.list instanceof Function)
    || !(artifactStore.read instanceof Function)
  ) {
    fail(
      'finance_gate_invalid_dependency',
      'the Finance gate requires an artifact store with list and read',
    );
  }
}

// Only the writer path needs `write`. The read-only evaluation runs beside a
// caller that already owns the store and must not be able to append a report.
function requireWritableArtifactStore(artifactStore) {
  requireArtifactStore(artifactStore);
  if (!(artifactStore.write instanceof Function)) {
    fail(
      'finance_gate_invalid_dependency',
      'the Finance gate writer requires an artifact store with write',
    );
  }
}

function requireTeamRunId(teamRunId) {
  if (valueTag(teamRunId) !== '[object String]' || teamRunId.trim() === '') {
    fail('finance_gate_invalid_dependency', 'the Finance gate requires a teamRunId');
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

function parseJsonArtifact(text, filename) {
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || valueTag(parsed) !== '[object Object]') {
      fail('finance_gate_invalid_json', `${filename} must contain a JSON object`, { filename });
    }
    return parsed;
  } catch (error) {
    if (error instanceof FinanceGateError) throw error;
    fail('finance_gate_invalid_json', `${filename} is not valid JSON: ${error.message}`, { filename });
  }
}

function assertReviewVerdict(reviewText) {
  const verdicts = [...reviewText.matchAll(VERDICT_SCAN)].map((match) => match[1].toUpperCase());
  if (verdicts.length !== 1) {
    fail(
      'finance_review_invalid',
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
      'finance_review_invalid',
      'the review verdict must be the final non-empty line of the review summary',
    );
  }
  if (verdicts[0] !== 'APPROVE') {
    fail(
      'finance_review_blocked',
      `the review verdict is ${verdicts[0]}; validation needs VERDICT: APPROVE`,
      { verdict: verdicts[0] },
    );
  }
  return verdicts[0];
}

function samePeriods(left, right) {
  if (left.length !== right.length) return false;
  return left.every((period, index) => period === right[index]);
}

function assertModelArtifacts(source, assumptions, model) {
  if (!Array.isArray(model.formulas) || model.formulas.length === 0) {
    fail('finance_formulas_missing', 'financial-model.json needs at least one formula');
  }
  if (!Array.isArray(model.declaredOutputs) || model.declaredOutputs.length === 0) {
    fail(
      'finance_declared_outputs_missing',
      'financial-model.json needs declaredOutputs so the gate can compare agent arithmetic with the recomputation',
    );
  }
  if (!Array.isArray(assumptions.assumptions)) {
    fail('finance_assumption_invalid', 'assumptions.json needs an assumptions array');
  }
  if (!Array.isArray(source.periods) || !Array.isArray(source.lines)) {
    fail('finance_source_invalid', 'source-data.json needs periods and lines');
  }
  if (Array.isArray(model.periods) && !samePeriods(model.periods, source.periods)) {
    fail(
      'finance_inputs_inconsistent',
      'financial-model.json periods do not match source-data.json periods',
      { sourcePeriods: source.periods, modelPeriods: model.periods },
    );
  }
}

function buildCalculationInput(source, assumptions, model) {
  return {
    version: model.version ?? FINANCE_MODEL_VERSION,
    currency: model.currency ?? source.currency,
    periods: source.periods,
    sources: source.sources,
    lines: source.lines,
    assumptions: assumptions.assumptions,
    formulas: model.formulas,
    declaredOutputs: model.declaredOutputs,
    checks: model.checks ?? [],
    tolerance: model.tolerance,
  };
}

function calculationFailure(error) {
  if (!(error instanceof FinanceCalculationError)) throw error;
  const details = error.details === undefined ? {} : { ...error.details };
  fail('finance_gate_failed', error.message, { cause: error.code, ...details });
}

function buildReport(input) {
  const outputs = input.result.outputs.map((output) => ({
    id: output.id,
    label: output.label,
    formula: output.formula,
    basis: output.basis,
    values: output.values,
    total: output.total,
  }));
  return {
    version: input.result.version,
    engine: input.result.engine,
    teamRunId: input.teamRunId,
    label: input.result.label,
    inputsHash: input.result.inputsHash,
    sourceRefs: input.sourceRefs,
    sources: input.result.sources,
    lines: input.result.lines,
    formulas: outputs.map((output) => ({
      id: output.id,
      label: output.label,
      formula: output.formula,
      basis: output.basis,
    })),
    assumptions: input.result.assumptions,
    outputs,
    checks: input.result.checks,
    validation: {
      ok: true,
      result: 'PASS',
      declaredOutputs: 'matched',
      reconciliationChecks: input.result.checks.length,
      review: input.verdict === null ? 'pending' : 'approved',
      issues: [],
    },
    actualVsEstimate: {
      basis: input.result.label,
      outputs: outputs.map((output) => ({ id: output.id, basis: output.basis })),
      note: input.result.label === 'actual'
        ? 'All outputs are actuals.'
        : `${input.result.label} outputs are not actual results.`,
    },
    provenance: {
      engine: input.result.engine,
      modelVersion: input.result.version,
      inputsHash: input.result.inputsHash,
      generatedAt: input.generatedAt,
      artifactVersions: input.artifactVersions,
    },
    review: input.verdict === null
      ? null
      : {
        verdict: input.verdict,
        artifactId: input.review.artifactId,
        contentHash: input.review.contentHash,
      },
  };
}

/**
 * Recompute the run's finance model without writing anything.
 *
 * Required inputs are every `FINANCE_REQUIRED_INPUTS` version. Any missing
 * artifact, malformed JSON, missing declared output, mismatched computation,
 * failed reconciliation or non-approving review throws. This is the one
 * deterministic calculation used by every caller: the ordinary writer below
 * appends the report it returns, and the workspace quality gate uses the same
 * result as proof instead of trusting an agent's arithmetic.
 *
 * @param {object} options
 * @param {string} options.teamRunId the run whose artifact namespace is read.
 * @param {object} options.artifactStore task-16 store (`list`, `read`).
 * @param {Function} [options.now] clock injection; defaults to `Date.now`.
 */
export async function evaluateFinanceRun({ teamRunId, artifactStore, now = Date.now } = {}) {
  const runId = requireTeamRunId(teamRunId);
  requireArtifactStore(artifactStore);
  if (!(now instanceof Function)) {
    fail('finance_gate_invalid_dependency', 'the Finance gate clock must be a function');
  }

  const artifacts = await artifactStore.list({ teamRunId: runId });
  const latest = latestArtifacts(artifacts);

  const missing = FINANCE_REQUIRED_INPUTS
    .filter((deliverable) => !latest.has(artifactKey(deliverable.taskId, deliverable.filename)))
    .map((deliverable) => `${deliverable.taskId}/${deliverable.filename}`);
  if (missing.length > 0) {
    fail(
      'finance_gate_blocked',
      `missing required finance artifacts: ${missing.join(', ')}`,
      { missing },
    );
  }

  const sourceArtifact = latest.get(artifactKey('validate', FINANCE_SOURCE_FILENAME));
  const assumptionsArtifact = latest.get(artifactKey('validate', FINANCE_ASSUMPTIONS_FILENAME));
  const modelArtifact = latest.get(artifactKey('model', FINANCE_MODEL_FILENAME));
  const reviewArtifact = latest.get(artifactKey('review', FINANCE_REVIEW_FILENAME));
  if (
    sourceArtifact === undefined
    || assumptionsArtifact === undefined
    || modelArtifact === undefined
  ) {
    fail('finance_gate_blocked', 'the finance artifact set is incomplete');
  }

  const [sourceText, assumptionsText, modelText] = await Promise.all([
    readArtifactText(artifactStore, runId, sourceArtifact),
    readArtifactText(artifactStore, runId, assumptionsArtifact),
    readArtifactText(artifactStore, runId, modelArtifact),
  ]);
  const source = parseJsonArtifact(sourceText, FINANCE_SOURCE_FILENAME);
  const assumptions = parseJsonArtifact(assumptionsText, FINANCE_ASSUMPTIONS_FILENAME);
  const model = parseJsonArtifact(modelText, FINANCE_MODEL_FILENAME);
  assertModelArtifacts(source, assumptions, model);

  let result;
  try {
    result = calculateFinanceModel(buildCalculationInput(source, assumptions, model));
  } catch (error) {
    calculationFailure(error);
  }
  // The verify stage runs before the reviewer, so an absent review is pending,
  // not a pass. When a review version exists it must carry one approving
  // final verdict; a later gate run appends the verdict-bound evidence version.
  const verdict = reviewArtifact === undefined
    ? null
    : assertReviewVerdict(await readArtifactText(artifactStore, runId, reviewArtifact));

  const required = FINANCE_REQUIRED_INPUTS.map((deliverable) => ({
    ...deliverable,
    artifact: latest.get(artifactKey(deliverable.taskId, deliverable.filename)),
  }));
  const evidenced = reviewArtifact === undefined
    ? required
    : [...required, { taskId: 'review', filename: FINANCE_REVIEW_FILENAME, artifact: reviewArtifact }];
  const sourceRefs = evidenced.map((deliverable) => (
    `artifact:${deliverable.artifact.artifactId}@${deliverable.artifact.contentHash}`
  ));
  const generatedAt = new Date(now()).toISOString();
  const artifactVersions = evidenced.map((deliverable) => ({
    taskId: deliverable.taskId,
    filename: deliverable.filename,
    versionNumber: deliverable.artifact.versionNumber,
    contentHash: deliverable.artifact.contentHash,
  }));

  const report = buildReport({
    teamRunId: runId,
    result,
    sourceRefs,
    artifactVersions,
    generatedAt,
    verdict,
    review: reviewArtifact,
  });
  // Rendering here, not only in the writer, proves the human-facing report is
  // complete for read-only callers too and keeps the required section list in
  // one owner.
  renderFinanceReport(result, { generatedAt, sourceRefs });

  return Object.freeze({
    validated: true,
    teamRunId: runId,
    label: result.label,
    inputsHash: result.inputsHash,
    outputs: result.outputs,
    checks: result.checks,
    sourceRefs: Object.freeze(sourceRefs),
    artifactVersions: Object.freeze(artifactVersions),
    generatedAt,
    report,
    review: Object.freeze({
      verdict,
      artifactId: reviewArtifact?.artifactId ?? null,
      contentHash: reviewArtifact?.contentHash ?? null,
    }),
  });
}

/**
 * Validate the run's immutable finance artifacts and append one validation
 * report version.
 *
 * This is the writer over `evaluateFinanceRun`: the deterministic result is
 * computed once, then persisted as `verify/validation-report.json` with source
 * references, formulas, assumptions, outputs, validation, basis labels, version
 * and `calculation` provenance.
 *
 * @param {object} options
 * @param {string} options.teamRunId the run whose artifact namespace is read.
 * @param {object} options.artifactStore task-16 store (`list`, `read`, `write`).
 * @param {Function} [options.now] clock injection; defaults to `Date.now`.
 */
export async function validateFinanceRun({ teamRunId, artifactStore, now = Date.now } = {}) {
  requireWritableArtifactStore(artifactStore);
  const evaluation = await evaluateFinanceRun({ teamRunId, artifactStore, now });
  const artifact = await artifactStore.write({
    teamRunId: evaluation.teamRunId,
    taskId: FINANCE_VALIDATION_TASK_ID,
    filename: FINANCE_VALIDATION_FILENAME,
    content: `${JSON.stringify(evaluation.report, null, 2)}\n`,
    mediaType: 'application/json',
    provenance: {
      createdBy: 'system',
      sourceRefs: evaluation.sourceRefs,
      calculation: {
        inputsHash: evaluation.inputsHash,
        formula: `${FINANCE_ENGINE_VERSION}:${evaluation.outputs.map((output) => output.id).join('+')}`,
        label: evaluation.label,
        validated: true,
      },
    },
  });

  return Object.freeze({
    validated: true,
    teamRunId: evaluation.teamRunId,
    label: evaluation.label,
    inputsHash: evaluation.inputsHash,
    artifact,
    outputs: evaluation.outputs,
    checks: evaluation.checks,
    sourceRefs: evaluation.sourceRefs,
    review: evaluation.review,
  });
}
