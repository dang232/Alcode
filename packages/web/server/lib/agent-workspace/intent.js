/**
 * intent.js — conversational vs workspace-task classification.
 *
 * The workspace composer is a run launcher, not chat: every goal it sends
 * used to become a team-selection attempt, so a greeting like `hi` burned an
 * AI HR search and died as `workspace_auto_selection_failed`. This module is
 * the narrow gate before that: only an input that normalizes to a known
 * smoke-test or small-talk pattern is conversational. Everything else —
 * including ambiguous business goals — is a workspace task and keeps the
 * existing strict behavior (pack match, AI HR reuse, or a named gap/ambiguity
 * error). The gate never weakens the five pack scoring thresholds and never
 * assigns a team.
 *
 * Matching is exact on the normalized whole input (lowercase, collapsed
 * whitespace, no trailing punctuation), so `hi, build me an API` stays a
 * workspace task while bare `hi` does not.
 */

const CONVERSATIONAL_OBJECTIVES = new Set([
  // greetings
  'hi',
  'hello',
  'hey',
  'yo',
  'sup',
  'hi there',
  'hello there',
  'hey there',
  'good morning',
  'good afternoon',
  'good evening',
  'greetings',
  // small talk
  'how are you',
  'hows it going',
  'how is it going',
  'how are things',
  'what can you do',
  'what can u do',
  'who are you',
  'what is this',
  'what is this place',
  'help',
  'thanks',
  'thank you',
  'bye',
  'goodbye',
  'see you',
  'see you later',
  'ok',
  'okay',
  // smoke probes
  'test',
  'ping',
  'testing',
  'smoke test',
  'is this working',
  'is it working',
  'does this work',
  'is this thing on',
]);

const normalizeObjective = (objective) => {
  const collapsed = objective.toLowerCase().trim().replace(/\s+/g, ' ');
  const denormalized = collapsed
    .replace(/[’‘]/g, "'")
    .replace("how's", 'hows');
  const stripped = denormalized.replace(/[!?.,;:]+$/g, '').trim();
  return stripped.replace(/\s+/g, ' ');
};

/**
 * Classify one workspace goal objective.
 *
 * @param {unknown} objective raw goal text
 * @returns {{kind: 'conversational' | 'workspace-task', reason: string}}
 */
export const classifyWorkspaceIntent = (objective) => {
  const text = typeof objective === 'string' ? objective : '';
  const normalized = normalizeObjective(text);
  if (normalized.length > 0 && CONVERSATIONAL_OBJECTIVES.has(normalized)) {
    return {
      kind: 'conversational',
      reason: `the goal reads as small talk or a smoke test ('${normalized}'), not a workspace task`,
    };
  }
  return {
    kind: 'workspace-task',
    reason: 'the goal does not match a known conversational pattern',
  };
};
