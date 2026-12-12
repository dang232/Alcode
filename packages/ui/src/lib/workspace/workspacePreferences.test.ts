import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_WORKSPACE_PREFERENCES,
  parseWorkspacePreferences,
} from './workspacePreferences';

describe('workspace preferences', () => {
  test('fills defaults for a partial document', () => {
    expect(parseWorkspacePreferences({ name: 'Revenue' })).toEqual({
      ...DEFAULT_WORKSPACE_PREFERENCES,
      name: 'Revenue',
    });
  });

  test('keeps only bounded, typed fields and drops unknown keys', () => {
    const parsed = parseWorkspacePreferences({
      name: `  ${'n'.repeat(130)}  `,
      description: 'x'.repeat(2100),
      maxParallelMembers: 64,
      maxTokens: 5000,
      maxCostUsd: 1.5,
      outputFormat: 'json',
      notifications: false,
      mcpServerNames: [' files ', 'files', '', 'search'],
    });

    expect(parsed?.name).toHaveLength(120);
    expect(parsed?.description).toHaveLength(2000);
    expect(parsed?.maxParallelMembers).toBe(64);
    expect(parsed?.maxTokens).toBe(5000);
    expect(parsed?.maxCostUsd).toBe(1.5);
    expect(parsed?.outputFormat).toBe('json');
    expect(parsed?.notifications).toBe(false);
    expect(parsed?.mcpServerNames).toEqual(['files', 'files', 'search']);
    expect(parsed).not.toHaveProperty('unknownKey');
  });

  test('rejects invalid bounds, enums and non-object documents', () => {
    const parsed = parseWorkspacePreferences({
      maxParallelMembers: 0,
      maxTokens: -1,
      maxCostUsd: Number.POSITIVE_INFINITY,
      outputFormat: 'pdf',
      notifications: 'yes',
      mcpServerNames: 'files',
    } as never);

    expect(parsed).toEqual(DEFAULT_WORKSPACE_PREFERENCES);
    expect(parseWorkspacePreferences(null)).toBeUndefined();
    expect(parseWorkspacePreferences([])).toBeUndefined();
  });

  test('caps the shared MCP name list at 64 entries', () => {
    const parsed = parseWorkspacePreferences({
      mcpServerNames: Array.from({ length: 70 }, (_, index) => `server-${index}`),
    });
    expect(parsed?.mcpServerNames).toHaveLength(64);
  });
});
