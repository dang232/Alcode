/**
 * run-history.js — the prior-runs brief for a new workspace run.
 *
 * Runs are deliberately isolated: each start spawns a fresh session tree and
 * imports no history, so a lead opened its project knowing nothing about what
 * previous runs in the same workspace found. This module closes that gap
 * deterministically: it reads the run sidecars already on the shared state
 * root, keeps the most recent runs from the SAME project directory (other
 * projects never leak), and formats a bounded text block the controller
 * appends to the lead prompt. It never calls a model and never blocks a
 * start: every read error is skipped, an unreadable run is just absent.
 */

import path from 'node:path';

import { readFile, readdir, stat } from 'node:fs/promises';

const OBJECTIVE_LIMIT = 160;
const DEFAULT_LIMIT = 3;

const nonEmptyString = (value) => (
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
);

const isPlainObject = (value) => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const readJson = async (filePath) => JSON.parse(await readFile(filePath, 'utf8'));

const friendlyStatus = (status) => {
  const mapped = { active: 'completed', creating: 'starting' };
  return mapped[status] ?? status;
};

const formatDate = (mtimeMs) => new Date(mtimeMs).toISOString().slice(0, 16).replace('T', ' ');

/**
 * Collect the most recent prior runs for one project directory.
 *
 * @param {object} input
 * @param {string} input.stateDir workspace state root (the controller's stateDir)
 * @param {string} input.directory project directory the new run targets
 * @param {string} [input.excludeTeamRunId] the run being started, never listed
 * @param {number} [input.limit] maximum prior runs returned (default 3)
 * @returns {Promise<{lines: string[], skipped: number}>}
 */
export const collectPriorRuns = async ({ stateDir, directory, excludeTeamRunId, limit = DEFAULT_LIMIT }) => {
  const runtimeRoot = path.join(stateDir, 'teams', 'runtime');
  const wantDirectory = nonEmptyString(directory);
  const wanted = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;
  const lines = [];
  let skipped = 0;
  if (wantDirectory === null) return { lines, skipped };

  let entries;
  try {
    entries = await readdir(runtimeRoot, { withFileTypes: true });
  } catch {
    return { lines, skipped };
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === excludeTeamRunId) continue;
    const runDir = path.join(runtimeRoot, entry.name);
    let sidecar;
    try {
      sidecar = await readJson(path.join(runDir, 'workspace.json'));
    } catch {
      skipped += 1;
      continue;
    }
    if (!isPlainObject(sidecar) || !isPlainObject(sidecar.goal)) {
      skipped += 1;
      continue;
    }
    const startDirectory = nonEmptyString(sidecar.start?.directory);
    if (startDirectory === null || startDirectory !== wantDirectory) continue;
    const objective = nonEmptyString(sidecar.goal.objective);
    if (objective === null) {
      skipped += 1;
      continue;
    }
    let status = 'unknown';
    try {
      const runtimeState = await readJson(path.join(runDir, 'state.json'));
      if (isPlainObject(runtimeState) && nonEmptyString(runtimeState.status) !== null) status = runtimeState.status;
    } catch {
      // The sidecar alone still carries the goal: list it with an unknown status.
    }
    let mtimeMs = 0;
    try {
      mtimeMs = (await stat(path.join(runDir, 'workspace.json'))).mtimeMs;
    } catch {
      // Unsortable without a timestamp: keep it at the end.
    }
    candidates.push({ objective, status, mtimeMs });
  }

  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const candidate of candidates.slice(0, wanted)) {
    lines.push(
      `- ${formatDate(candidate.mtimeMs)} · "${candidate.objective.length > OBJECTIVE_LIMIT ? `${candidate.objective.slice(0, OBJECTIVE_LIMIT - 1)}…` : candidate.objective}" · ${friendlyStatus(candidate.status)}`,
    );
  }
  return { lines, skipped };
};

/**
 * The lead-prompt block for the collected runs, or an empty string when the
 * project has none: the controller appends this only when it has content.
 *
 * @param {{lines: string[]}} priorRuns
 * @returns {string}
 */
export const formatPriorRunsBlock = (priorRuns) => {
  if (!isPlainObject(priorRuns) || !Array.isArray(priorRuns.lines) || priorRuns.lines.length === 0) return '';
  return [
    'Prior workspace runs in this project (most recent first; context only — do not redo their work):',
    ...priorRuns.lines,
  ].join('\n');
};
