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

const isOneEditApart = (left, right) => {
  if (left === right) return true;
  const lengthDelta = Math.abs(left.length - right.length);
  if (lengthDelta > 1) return false;
  if (left.length === right.length) {
    let edits = 0;
    let i = 0;
    while (i < left.length) {
      if (left[i] === right[i]) {
        i += 1;
        continue;
      }
      edits += 1;
      if (edits > 1) return false;
      // An adjacent transposition (anlayze -> analyze) is one keystroke slip.
      if (left[i] === right[i + 1] && left[i + 1] === right[i]) {
        i += 2;
        continue;
      }
      i += 1;
    }
    return edits <= 1;
  }
  const [shorter, longer] = left.length < right.length ? [left, right] : [right, left];
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    j += 1;
  }
  return edits + (longer.length - j) <= 1;
};

// The research verbs people actually type drift into typos (analize,
// anhalize, anlayze), so the analyze family also accepts a one-edit neighbor
// of its core verbs — close enough that the intent is unambiguous, and the
// core verbs are long and distinctive enough that unrelated words stay
// outside the neighborhood.
const ANALYZE_DISTANCE_STEMS = Object.freeze(['analyze', 'analise', 'analize', 'research', 'investigate', 'audit', 'survey', 'compare', 'explain', 'summarize']);

const matchesAnalyzeToken = (tokens) => tokens.some((token) => {
  const stem = stemToken(token);
  if (ANALYZE_TOKENS.has(token) || ANALYZE_TOKENS.has(stem)) return true;
  if (token.length < 5) return false;
  return ANALYZE_DISTANCE_STEMS.some((stemVerb) => isOneEditApart(token, stemVerb) || isOneEditApart(stem, stemVerb));
});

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
  const analyzes = matchesAnyPhrase(normalized, ANALYZE_PHRASES) || matchesAnalyzeToken(tokens);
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
