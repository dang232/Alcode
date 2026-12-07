import { describe, expect, it } from 'vitest';

import { classifyWorkspaceShape, WORKSPACE_SHAPES } from './shape.js';

describe('classifyWorkspaceShape', () => {
  it.each([
    'Analyze the I:/df_test workspace and report the structure',
    'analize the repo',
    'anhalize repo',
    'anlayze the repo structure',
    'analize the repo, then tell me the structure',
    'Research competitors in the EDR market',
    'How does session resumption work here?',
    'What is the planner responsible for?',
    'Compare the two caching approaches and summarize',
    'Audit the auth flow for gaps, no fixes',
  ])('treats %j as analysis work', (objective) => {
    const result = classifyWorkspaceShape(objective);
    expect(result.kind).toBe('analyze');
    expect(result.reason.trim().length).toBeGreaterThan(0);
  });

  it.each([
    'Fix the typo in the login label',
    'Rename the temp variable in one function',
    'Add a small guard to this one component',
    'fix: one-line null check in parser',
  ])('treats %j as a small change', (objective) => {
    expect(classifyWorkspaceShape(objective).kind).toBe('small');
  });

  it.each([
    'Build a REST API with integration tests',
    'Integrate the new billing function into checkout',
    'Refactor the session store across three modules',
    'Migrate the database to the new schema',
    'Write tests for the checkout flow end to end',
  ])('treats %j as full-change work', (objective) => {
    expect(classifyWorkspaceShape(objective).kind).toBe('full');
  });

  it.each([
    'Audit the login flow for vulnerabilities',
    'Threat-model the new webhook receiver',
    'Reverse engineer the legacy unpack routine',
    'Analyze the sample for malware behavior, do not clean it',
    'Detect aimbots in match replays without touching the client',
  ])('treats %j as sec-ops work on the full skeleton', (objective) => {
    expect(classifyWorkspaceShape(objective).kind).toBe('secops');
  });

  it.each([
    'Analyze the login flow then implement the fix',
    'What is the best way to implement request retries?',
  ])('treats mixed research-plus-change %j as full, never a guess', (objective) => {
    const result = classifyWorkspaceShape(objective);
    expect(result.kind).toBe('full');
    expect(result.reason).toMatch(/mix|safe default|guessing/i);
  });

  it.each(['', '   ', null, undefined, 42])('falls back to full for %j', (objective) => {
    const result = classifyWorkspaceShape(objective);
    expect(result.kind).toBe('full');
    expect(result.reason.trim().length).toBeGreaterThan(0);
  });

  it('ignores case and trailing punctuation', () => {
    expect(classifyWorkspaceShape('ANALYZE THE REPO!').kind).toBe('analyze');
    expect(classifyWorkspaceShape('  Fix the TYPO...  ').kind).toBe('small');
  });

  it('exposes exactly the four documented shapes', () => {
    expect([...WORKSPACE_SHAPES].sort()).toEqual(['analyze', 'full', 'secops', 'small']);
  });
});
