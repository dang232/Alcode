// Deterministic evidence gate for the built-in Research pack.
//
// The pack's workflow says what must exist; this module checks the immutable
// artifact versions the run already wrote and only then appends one system
// `research-gate.md` receipt. It owns no content store, session, scheduler or
// search client: every read and write goes through the task-16 artifact store
// under the run's own namespace.
//
// Citations are checked structurally, never fetched. A source id or URL used in
// the claim map or report must already appear in the source inventory, so a
// fabricated citation is rejected without any network call. Facts need a
// supporting source; estimates must be labeled as estimates and low-confidence
// claims must be marked. Review is explicit data: exactly one final
// `VERDICT: APPROVE|REQUEST_CHANGES` line. The gate never trusts an approving
// review when its own checks fail, and it writes nothing on rejection.
import { RESEARCH_REQUIRED_INPUTS } from './research-pack.js';

export const RESEARCH_REVIEW_FILENAME = 'review-summary.md';
export const RESEARCH_GATE_FILENAME = 'research-gate.md';
const RESEARCH_GATE_TASK_ID = 'review';

const SOURCE_LINE = /^\s*[-*]\s*SOURCE:\s*(S\d+)\s*\|\s*(.*)$/i;
const CLAIM_LINE = /^\s*[-*]\s*CLAIM:\s*(C\d+)\s*\|\s*(.*)$/i;
const INLINE_CITATION = /\[(S\d+)\]/gi;
const URL_PATTERN = /https?:\/\/[^\s)\]>"',]+/gi;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const REVIEW_VERDICT_SCAN = /^\s*VERDICT:\s*(APPROVE|REQUEST_CHANGES)\s*$/gim;
const REVIEW_VERDICT_LINE = /^\s*VERDICT:\s*(APPROVE|REQUEST_CHANGES)\s*$/i;
const LOW_CONFIDENCE_MARK = /low[\s-]*confidence|confidence:\s*low/i;
const CLAIM_TYPES = new Set(['FACT', 'ESTIMATE']);
const QUALITY_LEVELS = new Set(['high', 'medium', 'low']);

const valueTag = (value) => Object.prototype.toString.call(value);

const artifactKey = (taskId, filename) => `${taskId}\n${filename}`;

export class ResearchGateError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'ResearchGateError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

function fail(code, message, details) {
  throw new ResearchGateError(message, code, details);
}

function requireArtifactStore(artifactStore) {
  if (artifactStore === undefined || artifactStore === null) {
    fail('research_gate_invalid_dependency', 'the Research gate requires an artifact store');
  }
  if (
    !(artifactStore.list instanceof Function)
    || !(artifactStore.read instanceof Function)
    || !(artifactStore.write instanceof Function)
  ) {
    fail(
      'research_gate_invalid_dependency',
      'the Research gate requires an artifact store with list, read and write',
    );
  }
}

function requireTeamRunId(teamRunId) {
  if (valueTag(teamRunId) !== '[object String]' || teamRunId.trim() === '') {
    fail('research_gate_invalid_dependency', 'the Research gate requires a teamRunId');
  }
  return teamRunId.trim();
}

function requireText(value, label) {
  if (valueTag(value) !== '[object String]') {
    fail('research_gate_invalid_input', `the Research gate needs ${label} as text`);
  }
  return value;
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

function findLine(text, pattern) {
  for (const line of text.split(/\r?\n/)) {
    const match = pattern.exec(line);
    if (match !== null) return match;
  }
  return null;
}

function parseFields(body) {
  const fields = new Map();
  for (const part of body.split('|')) {
    const separator = part.indexOf(':');
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim().toUpperCase();
    const value = part.slice(separator + 1).trim();
    fields.set(key, value);
  }
  return fields;
}

function stripUrl(value) {
  return value.replace(/[.,;:]+$/, '');
}

function isIsoDate(value) {
  const match = ISO_DATE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function finding(code, message, details = {}) {
  return Object.freeze({ code, severity: 'blocking', message, ...details });
}

function uniqueFindings(findings) {
  const seen = new Set();
  return findings.filter((item) => {
    const key = [item.code, item.claimId ?? '', item.sourceId ?? '', item.message].join('\n');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseSourceInventory(text, findings) {
  const sources = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = SOURCE_LINE.exec(line);
    if (match === null) continue;
    const id = match[1].toUpperCase();
    const fields = parseFields(match[2]);
    const rawUrl = fields.get('URL') ?? '';
    const url = stripUrl(rawUrl);
    const retrieved = fields.get('RETRIEVED') ?? '';
    if (sources.has(id)) {
      findings.push(finding('research_source_duplicate', `source ${id} is listed more than once`, { sourceId: id }));
      continue;
    }
    if (!/^https?:\/\//i.test(url)) {
      findings.push(finding('research_source_url_missing', `source ${id} has no http(s) URL`, { sourceId: id }));
    }
    if (!isIsoDate(retrieved)) {
      findings.push(finding(
        'research_source_retrieval_date_missing',
        `source ${id} has no valid retrieval date (YYYY-MM-DD)`,
        { sourceId: id },
      ));
    }
    sources.set(id, Object.freeze({
      id,
      title: fields.get('TITLE') ?? '',
      url,
      retrieved,
    }));
  }
  if (sources.size === 0) {
    findings.push(finding('research_sources_missing', 'the source inventory contains no source entry'));
  }
  return sources;
}

function parseSourceQuality(text, sources, findings) {
  const assessed = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = SOURCE_LINE.exec(line);
    if (match === null) continue;
    const id = match[1].toUpperCase();
    const fields = parseFields(match[2]);
    const quality = (fields.get('QUALITY') ?? '').trim().toLowerCase();
    if (assessed.has(id)) {
      findings.push(finding(
        'research_source_quality_duplicate',
        `source ${id} has more than one quality note`,
        { sourceId: id },
      ));
      continue;
    }
    if (!QUALITY_LEVELS.has(quality)) {
      findings.push(finding(
        'research_source_quality_invalid',
        `source ${id} quality must be high, medium or low`,
        { sourceId: id },
      ));
    }
    if (!sources.has(id)) {
      findings.push(finding(
        'research_source_quality_unknown_source',
        `source quality names ${id}, which is absent from the source inventory`,
        { sourceId: id },
      ));
    }
    assessed.set(id, Object.freeze({
      id,
      quality,
      notes: fields.get('NOTES') ?? '',
    }));
  }
  for (const sourceId of sources.keys()) {
    if (!assessed.has(sourceId)) {
      findings.push(finding(
        'research_source_quality_missing',
        `source ${sourceId} has no quality assessment`,
        { sourceId },
      ));
    }
  }
  return assessed;
}

function parseClaimMap(text, sources, findings) {
  const claims = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = CLAIM_LINE.exec(line);
    if (match === null) continue;
    const id = match[1].toUpperCase();
    const fields = parseFields(match[2]);
    const type = (fields.get('TYPE') ?? '').trim().toUpperCase();
    const confidence = (fields.get('CONFIDENCE') ?? '').trim().toLowerCase();
    const sourceField = (fields.get('SOURCES') ?? '').trim();
    const sourceIds = sourceField.toLowerCase() === 'none' || sourceField === ''
      ? []
      : sourceField.split(',').map((value) => value.trim().toUpperCase()).filter((value) => value !== '');

    if (claims.has(id)) {
      findings.push(finding('research_claim_duplicate', `claim ${id} is listed more than once`, { claimId: id }));
      continue;
    }
    if (!CLAIM_TYPES.has(type)) {
      findings.push(finding(
        'research_claim_type_invalid',
        `claim ${id} must be typed FACT or ESTIMATE`,
        { claimId: id },
      ));
    }
    if (!['high', 'medium', 'low'].includes(confidence)) {
      findings.push(finding(
        'research_claim_confidence_missing',
        `claim ${id} needs a high, medium or low confidence`,
        { claimId: id },
      ));
    }
    if (type === 'FACT' && sourceIds.length === 0) {
      findings.push(finding(
        'research_claim_unsupported',
        `fact ${id} has no supporting source`,
        { claimId: id },
      ));
    }
    for (const sourceId of sourceIds) {
      if (!sources.has(sourceId)) {
        findings.push(finding(
          'research_fabricated_citation',
          `claim ${id} cites ${sourceId}, which is absent from the source inventory`,
          { claimId: id, sourceId },
        ));
      }
    }
    claims.set(id, Object.freeze({
      id,
      statement: fields.get('STATEMENT') ?? '',
      type,
      confidence,
      sourceIds: Object.freeze(sourceIds),
    }));
  }
  if (claims.size === 0) {
    findings.push(finding('research_claim_map_missing', 'the claim map contains no claim entry'));
  }
  return claims;
}

function splitSections(text) {
  const sections = new Map();
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading !== null) {
      current = heading[1].trim().toLowerCase();
      sections.set(current, []);
      continue;
    }
    if (current !== null) sections.get(current).push(line);
  }
  return sections;
}

function lineWithClaim(lines, claimId) {
  const pattern = new RegExp(`\\b${claimId}\\b`);
  return lines.find((line) => pattern.test(line)) ?? null;
}

function looksLikeLowConfidence(line) {
  return LOW_CONFIDENCE_MARK.test(line);
}

function checkReport(text, sources, claims, findings) {
  const sections = splitSections(text);
  const facts = sections.get('facts');
  const estimates = sections.get('estimates');
  if (facts === undefined || estimates === undefined) {
    findings.push(finding(
      'research_report_sections_missing',
      'the report needs separate Facts and Estimates sections',
    ));
  }

  const expectedSections = {
    fact: { heading: 'facts', lines: facts ?? [], otherLines: estimates ?? [] },
    estimate: { heading: 'estimates', lines: estimates ?? [], otherLines: facts ?? [] },
  };
  for (const claim of claims.values()) {
    const expected = claim.type === 'FACT' ? expectedSections.fact : expectedSections.estimate;
    const expectedLine = lineWithClaim(expected.lines, claim.id);
    if (expectedLine === null) {
      if (lineWithClaim(expected.otherLines, claim.id) !== null) {
        findings.push(finding(
          'research_fact_estimate_misclassified',
          `claim ${claim.id} is a ${claim.type} but appears in the wrong report section`,
          { claimId: claim.id, claimType: claim.type },
        ));
      } else {
        findings.push(finding(
          'research_claim_unreported',
          `claim ${claim.id} does not appear in the report's ${expected.heading} section`,
          { claimId: claim.id },
        ));
      }
      continue;
    }
    if (claim.confidence === 'low' && !looksLikeLowConfidence(expectedLine)) {
      findings.push(finding(
        'research_low_confidence_unmarked',
        `low-confidence claim ${claim.id} is not marked in the report`,
        { claimId: claim.id },
      ));
    }
  }

  const inventoryUrls = new Set([...sources.values()].map((source) => source.url));
  for (const match of text.matchAll(INLINE_CITATION)) {
    const sourceId = match[1].toUpperCase();
    if (!sources.has(sourceId)) {
      findings.push(finding(
        'research_fabricated_citation',
        `the report cites ${sourceId}, which is absent from the source inventory`,
        { sourceId },
      ));
    }
  }
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = stripUrl(match[0]);
    if (!inventoryUrls.has(url)) {
      findings.push(finding(
        'research_fabricated_citation',
        `the report cites ${url}, which is absent from the source inventory`,
      ));
    }
  }
}

function checkReview(reviewSummary, findings) {
  const verdicts = [...reviewSummary.matchAll(REVIEW_VERDICT_SCAN)].map((match) => match[1].toUpperCase());
  if (verdicts.length !== 1) {
    findings.push(finding(
      'research_review_invalid',
      'the review summary must contain exactly one VERDICT line',
      { verdictCount: verdicts.length },
    ));
    return null;
  }
  const nonEmptyLines = reviewSummary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const lastLine = nonEmptyLines[nonEmptyLines.length - 1] ?? '';
  if (!REVIEW_VERDICT_LINE.test(lastLine)) {
    findings.push(finding(
      'research_review_invalid',
      'the review verdict must be the final non-empty line of the review summary',
    ));
    return null;
  }
  if (verdicts[0] !== 'APPROVE') {
    findings.push(finding(
      'research_review_blocked',
      `the review verdict is ${verdicts[0]}; delivery needs VERDICT: APPROVE`,
      { verdict: verdicts[0] },
    ));
  }
  return verdicts[0];
}

/**
 * Evaluate the research evidence set without reading or writing files.
 *
 * This is the pure check used by the store-backed gate and by tests. Findings
 * are blocking; an empty list means the evidence set is internally consistent.
 *
 * @param {object} input
 * @param {string} input.sourceInventory source inventory markdown.
 * @param {string} input.claimMap claim-to-source map markdown.
 * @param {string} input.sourceQuality source-quality markdown.
 * @param {string} input.report research report markdown.
 * @param {string} input.reviewSummary independent reviewer summary markdown.
 */
export function evaluateResearchEvidence({
  sourceInventory,
  claimMap,
  sourceQuality,
  report,
  reviewSummary,
} = {}) {
  const findings = [];
  const sources = parseSourceInventory(requireText(sourceInventory, 'the source inventory'), findings);
  const claims = parseClaimMap(requireText(claimMap, 'the claim map'), sources, findings);
  parseSourceQuality(requireText(sourceQuality, 'the source-quality assessment'), sources, findings);
  checkReport(requireText(report, 'the research report'), sources, claims, findings);
  const verdict = checkReview(requireText(reviewSummary, 'the review summary'), findings);

  const unique = uniqueFindings(findings);
  const facts = [...claims.values()].filter((claim) => claim.type === 'FACT').length;
  const estimates = [...claims.values()].filter((claim) => claim.type === 'ESTIMATE').length;
  const lowConfidence = [...claims.values()].filter((claim) => claim.confidence === 'low').length;
  return Object.freeze({
    findings: Object.freeze(unique),
    verdict,
    counts: Object.freeze({
      sources: sources.size,
      claims: claims.size,
      facts,
      estimates,
      lowConfidence,
    }),
    sources: Object.freeze([...sources.values()]),
    claims: Object.freeze([...claims.values()]),
  });
}

function renderGateReport(input) {
  const lines = [
    '# Research evidence gate',
    '',
    `Run: ${input.teamRunId}`,
    'GATE: PASS',
    '',
    '## Counts',
    '',
    `- Sources: ${input.counts.sources}`,
    `- Claims: ${input.counts.claims}`,
    `- Facts: ${input.counts.facts}`,
    `- Estimates: ${input.counts.estimates}`,
    `- Low-confidence claims: ${input.counts.lowConfidence}`,
    '',
    '## Checks',
    '',
    '- Every source has an id, URL and retrieval date.',
    '- Every claim is typed FACT or ESTIMATE with a confidence.',
    '- Every fact has an inventory source and every citation resolves to the inventory.',
    '- Every source has one quality note.',
    '- The report separates Facts from Estimates and marks low-confidence claims.',
    '- The reviewer verdict is APPROVE.',
    '',
    '## Review',
    '',
    `- Verdict: ${input.verdict}`,
    `- Review artifact: review/${RESEARCH_REVIEW_FILENAME} v${input.review.versionNumber} (${input.review.contentHash})`,
    '',
    '## Evidence',
    '',
    '| Task | Artifact | Version | SHA-256 |',
    '| --- | --- | --- | --- |',
    ...input.inputs.map((item) => (
      `| ${item.taskId} | ${item.filename} | v${item.artifact.versionNumber} | ${item.artifact.contentHash} |`
    )),
    '',
    '## Sources',
    '',
    '| Id | URL | Retrieved |',
    '| --- | --- | --- |',
    ...input.sources.map((source) => `| ${source.id} | ${source.url} | ${source.retrieved} |`),
    '',
    '## Claims',
    '',
    '| Id | Type | Confidence | Sources |',
    '| --- | --- | --- | --- |',
    ...input.claims.map((claim) => (
      `| ${claim.id} | ${claim.type} | ${claim.confidence} | ${claim.sourceIds.join(', ') || 'none'} |`
    )),
    '',
  ];
  return lines.join('\n');
}

/**
 * Validate the run's immutable research artifacts and append one gate receipt.
 *
 * Every declared input must exist. Any unsupported fact, fabricated citation,
 * missing retrieval date, missing quality note, misclassified fact/estimate,
 * unmarked low-confidence claim, malformed review or non-approving verdict
 * throws a `ResearchGateError` and writes nothing. A successful call appends
 * `review/research-gate.md` and returns the counts it certified.
 *
 * @param {object} input
 * @param {string} input.teamRunId the run whose artifact namespace is read.
 * @param {object} input.artifactStore task-16 store (`list`, `read`, `write`).
 */
export async function runResearchReviewGate({ teamRunId, artifactStore } = {}) {
  const runId = requireTeamRunId(teamRunId);
  requireArtifactStore(artifactStore);

  const artifacts = await artifactStore.list({ teamRunId: runId });
  const latest = latestArtifacts(artifacts);
  const missing = RESEARCH_REQUIRED_INPUTS
    .filter((deliverable) => !latest.has(artifactKey(deliverable.taskId, deliverable.filename)))
    .map((deliverable) => `${deliverable.taskId}/${deliverable.filename}`);
  if (missing.length > 0) {
    fail(
      'research_delivery_blocked',
      `missing required research artifacts: ${missing.join(', ')}`,
      { missing },
    );
  }

  const inputs = RESEARCH_REQUIRED_INPUTS.map((deliverable) => ({
    ...deliverable,
    artifact: latest.get(artifactKey(deliverable.taskId, deliverable.filename)),
  }));
  const byName = new Map(inputs.map((item) => [item.filename, item]));
  const sourceInventory = byName.get('source-inventory.md');
  const claimMap = byName.get('claim-map.md');
  const sourceQuality = byName.get('source-quality.md');
  const report = byName.get('research-report.md');
  const review = byName.get(RESEARCH_REVIEW_FILENAME);
  if (
    sourceInventory === undefined
    || claimMap === undefined
    || sourceQuality === undefined
    || report === undefined
    || review === undefined
  ) {
    fail('research_delivery_blocked', 'the research artifact set is incomplete');
  }

  const [sourceText, claimText, qualityText, reportText, reviewText] = await Promise.all([
    readArtifactText(artifactStore, runId, sourceInventory.artifact),
    readArtifactText(artifactStore, runId, claimMap.artifact),
    readArtifactText(artifactStore, runId, sourceQuality.artifact),
    readArtifactText(artifactStore, runId, report.artifact),
    readArtifactText(artifactStore, runId, review.artifact),
  ]);

  const evaluation = evaluateResearchEvidence({
    sourceInventory: sourceText,
    claimMap: claimText,
    sourceQuality: qualityText,
    report: reportText,
    reviewSummary: reviewText,
  });
  if (evaluation.findings.length > 0) {
    fail(
      'research_gate_rejected',
      `the research evidence set has ${evaluation.findings.length} blocking finding(s)`,
      { findings: evaluation.findings },
    );
  }

  const content = renderGateReport({
    teamRunId: runId,
    verdict: evaluation.verdict,
    counts: evaluation.counts,
    sources: evaluation.sources,
    claims: evaluation.claims,
    review: review.artifact,
    inputs,
  });
  const artifact = await artifactStore.write({
    teamRunId: runId,
    taskId: RESEARCH_GATE_TASK_ID,
    filename: RESEARCH_GATE_FILENAME,
    content,
    mediaType: 'text/markdown',
    provenance: {
      createdBy: 'system',
      sourceRefs: inputs.map((item) => `artifact:${item.artifact.artifactId}@${item.artifact.contentHash}`),
    },
  });

  return Object.freeze({
    passed: true,
    teamRunId: runId,
    verdict: evaluation.verdict,
    counts: evaluation.counts,
    findings: Object.freeze([]),
    artifact,
  });
}
