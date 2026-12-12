import { describe, expect, it } from 'vitest';

import { classifyWorkspaceIntent } from './intent.js';

describe('classifyWorkspaceIntent', () => {
  it.each([
    'hi',
    'Hello',
    '  hey  ',
    'HOW ARE YOU?',
    "how's it going",
    'what can you do',
    'thanks!',
    'smoke test',
    'test',
    'is this working?',
  ])('treats %j as conversational', (objective) => {
    const result = classifyWorkspaceIntent(objective);
    expect(result.kind).toBe('conversational');
    expect(result.reason.trim().length).toBeGreaterThan(0);
  });

  it.each([
    'build a REST API',
    'analyze financial performance',
    'research competitors',
    'hi, build me an api',
    'help me debug the login flow',
    'hello world',
    'test the checkout flow end to end',
  ])('treats %j as a workspace task', (objective) => {
    expect(classifyWorkspaceIntent(objective).kind).toBe('workspace-task');
  });

  it('leaves empty and non-string input to goal validation', () => {
    expect(classifyWorkspaceIntent('').kind).toBe('workspace-task');
    expect(classifyWorkspaceIntent('   ').kind).toBe('workspace-task');
    expect(classifyWorkspaceIntent(null).kind).toBe('workspace-task');
    expect(classifyWorkspaceIntent(undefined).kind).toBe('workspace-task');
  });
});
