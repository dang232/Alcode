/**
 * shape.js — goal-shape classification for adaptive workspace runs.
 *
 * The software pack runs one fixed 7-stage workflow for every goal, which is
 * overkill for analysis-only work and blind to domain duties (sec-ops, game
 * reversing). This module is the narrow gate that picks the run shape before
 * staging: `analyze` (recon + totalize, no implement), `small` (one bounded
 * unit, no parallel slices), `full` (the whole chain), or `secops` (full
 * skeleton plus defensive/reversing duties). Matching is deterministic —
 * normalized whole input against fixed signal lists — so a shape is always
 * explainable, and ambiguity falls back to `full`, never to a silently
 * smaller run.
 */

const KIND_ANALYZE = 'analyze';
const KIND_SMALL = 'small';
const KIND_FULL = 'full';
const KIND_SECOPS = 'secops';

export const WORKSPACE_SHAPES = Object.freeze([KIND_ANALYZE, KIND_SMALL, KIND_FULL, KIND_SECOPS]);

const normalizeObjective = (objective) => {
  const kept = String(objective)
    .split(/\s+/)
    .filter((segment) => segment.length > 0 && !/[:\\/]/.test(segment) && !/\.[a-z0-9]/i.test(segment));
  const collapsed = kept.join(' ').toLowerCase().trim().replace(/[-_]+/g, ' ');
  return collapsed.replace(/\s+/g, ' ').replace(/[’‘]/g, "'").replace(/[!?.,;:]+$/g, '').trim();
};

const tokenize = (normalized) => normalized
  .split(/\s+/)
  .filter((segment) => segment.length > 0 && !/[:\\/.]/.test(segment))
  .flatMap((segment) => segment.split(/[^a-z0-9']+/))
  .filter((token) => token.length > 0);

const SECOPS_PHRASES = Object.freeze([
  'malware analysis',
  'reverse engineer',
  'reverse engineering',
  'reversing',
  'cheat detection',
  'patch diff',
  'exploit analysis',
]);

const SECOPS_TOKENS = new Set([
  'security',
  'vulnerability',
  'vulnerabilities',
  'threat',
  'pentest',
  'intrusion',
  'malware',
  'unpack',
  'decompile',
  'decompiler',
  'aimbot',
  'cheat',
  'cheating',
]);

const ANALYZE_PHRASES = Object.freeze([
  'how does',
  'how do',
  'what is',
  'what are',
  'report on',
]);

const ANALYZE_TOKENS = new Set([
  'analyze',
  'analysed',
  'analysing',
  'analisation',
  // Spelling variants and common misspellings of the same intent.
  'analise',
  'analised',
  'analising',
  'analize',
  'analized',
  'analizing',
  'analysis',
  'research',
  'reserch',
  'investigate',
  'investigation',
  'compare',
  'comparison',
  'survey',
  'map',
  'mapping',
  'audit',
  'explain',
  'summarize',
  'summary',
]);

const CHANGE_TOKENS = new Set([
  'implement',
  'implementing',
  'implementation',
  'integrate',
  'integrating',
  'integration',
  'fix',
  'fixing',
  'refactor',
  'refactoring',
  'add',
  'adding',
  'build',
  'building',
  'migrate',
  'migration',
  'migrating',
  'upgrade',
  'upgrading',
  'optimize',
  'optimizing',
  'test',
  'tests',
  'testing',
]);

const SMALL_PHRASES = Object.freeze([
  'one line',
  'single file',
  'one file',
  'single function',
  'one function',
  'single component',
  'one component',
]);

const SMALL_TOKENS = new Set(['typo', 'small', 'rename']);

const matchesAnyPhrase = (normalized, phrases) => phrases.some((phrase) => normalized.includes(phrase));

const stemToken = (token) => (
  token.length > 4 && token.endsWith('s') && !token.endsWith('ss') ? token.slice(0, -1) : token
);

const matchesAnyToken = (tokens, set) => tokens.some((token) => set.has(token) || set.has(stemToken(token)));

/**
 * Classify one workspace goal objective into a run shape.
 *
 * @param {unknown} objective raw goal text
 * @returns {{kind: 'analyze' | 'small' | 'full' | 'secops', reason: string}}
 */
export const classifyWorkspaceShape = (objective) => {
  const text = typeof objective === 'string' ? objective : '';
  const normalized = normalizeObjective(text);
  if (normalized.length === 0) {
    return { kind: KIND_FULL, reason: 'no goal text to shape; the full chain is the safe default' };
  }
  const tokens = tokenize(normalized);
  const secops = matchesAnyPhrase(normalized, SECOPS_PHRASES) || matchesAnyToken(tokens, SECOPS_TOKENS);
  if (secops) {
    return { kind: KIND_SECOPS, reason: 'the goal names defensive security or reversing work, so the full skeleton runs with sec-ops duties' };
  }
  const analyzes = matchesAnyPhrase(normalized, ANALYZE_PHRASES) || matchesAnyToken(tokens, ANALYZE_TOKENS);
  const changes = matchesAnyToken(tokens, CHANGE_TOKENS);
  if (analyzes && changes) {
    return { kind: KIND_FULL, reason: 'the goal mixes research and change language, so the full chain runs instead of guessing' };
  }
  if (analyzes) {
    return { kind: KIND_ANALYZE, reason: 'the goal asks for understanding, not a change, so implement and integrate stages are skipped' };
  }
  const small = matchesAnyPhrase(normalized, SMALL_PHRASES) || matchesAnyToken(tokens, SMALL_TOKENS);
  if (small) {
    return { kind: KIND_SMALL, reason: 'the goal names one bounded unit, so a single implementer runs with no parallel slices' };
  }
  if (changes) {
    return { kind: KIND_FULL, reason: 'the goal requests a change with no single-unit bound, so the full chain runs' };
  }
  return { kind: KIND_FULL, reason: 'the goal matches no narrow shape, so the full chain is the safe default' };
};
