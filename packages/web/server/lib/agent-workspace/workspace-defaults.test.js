import { describe, expect, it } from 'vitest';

import { applyWorkspaceDefaults } from './workspace-defaults.js';

const request = (overrides = {}) => ({
  goal: { objective: 'Ship the workspace start seam' },
  ...overrides,
});

describe('workspace defaults', () => {
  it('applies defaultTeam only when the request leaves team choice open', () => {
    const applied = applyWorkspaceDefaults({
      request: request(),
      workspaceSettings: { defaultTeam: 'team-builtin' },
    });
    expect(applied.request.team).toEqual({ teamId: 'team-builtin' });
    expect(applied.applied).toContain('defaultTeam');
  });

  it('applies defaultTeam when the UI sends auto: true without a team', () => {
    const applied = applyWorkspaceDefaults({
      request: request({ auto: true }),
      workspaceSettings: { defaultTeam: 'team-builtin' },
    });
    expect(applied.request.team).toEqual({ teamId: 'team-builtin' });
    expect(applied.applied).toContain('defaultTeam');
  });

  it('keeps an explicit request team over the workspace default', () => {
    const applied = applyWorkspaceDefaults({
      request: request({ team: { teamId: 'team-request', snapshotId: 'snap-1' } }),
      workspaceSettings: { defaultTeam: 'team-workspace' },
    });
    expect(applied.request.team).toEqual({ teamId: 'team-request', snapshotId: 'snap-1' });
    expect(applied.applied).not.toContain('defaultTeam');
  });

  it('keeps request caps and fills only absent caps from workspace settings', () => {
    const applied = applyWorkspaceDefaults({
      request: request({ caps: { maxTokens: 100, maxParallelMembers: 3 } }),
      workspaceSettings: { maxTokens: 500, maxCostUsd: 12.5, maxParallelMembers: 4 },
    });
    expect(applied.request.caps).toEqual({
      maxTokens: 100,
      maxCostUsd: 12.5,
      maxParallelMembers: 3,
    });
    expect(applied.applied).toEqual(['maxCostUsd']);
  });

  it('treats zero and non-positive workspace caps as unlimited, not as a cap', () => {
    const applied = applyWorkspaceDefaults({
      request: request(),
      workspaceSettings: { maxTokens: 0, maxCostUsd: 0, maxParallelMembers: 0 },
    });
    expect(applied.request.caps).toBeUndefined();
    expect(applied.applied).toEqual([]);
  });

  it('resolves model, workflow, output, notification and MCP fields into the start snapshot', () => {
    const applied = applyWorkspaceDefaults({
      request: request(),
      workspaceSettings: {
        defaultModel: 'anthropic/claude',
        defaultVariant: 'high',
        defaultWorkflow: 'workflow-1',
        outputDirectory: '/tmp/out',
        outputFormat: 'json',
        notifications: true,
        mcpServerNames: [' docs ', 'files', 'docs'],
      },
    });
    expect(applied.request.workspace).toEqual({
      defaultModel: 'anthropic/claude',
      defaultVariant: 'high',
      defaultWorkflow: 'workflow-1',
      outputDirectory: '/tmp/out',
      outputFormat: 'json',
      notifications: true,
      mcpServerNames: ['docs', 'files'],
    });
    expect(applied.applied).toEqual([
      'defaultModel',
      'defaultVariant',
      'defaultWorkflow',
      'outputDirectory',
      'outputFormat',
      'notifications',
      'mcpServerNames',
    ]);
  });

  it('leaves empty or invalid workspace fields out of the snapshot', () => {
    const applied = applyWorkspaceDefaults({
      request: request(),
      workspaceSettings: {
        defaultModel: '  ',
        outputFormat: 'pdf',
        notifications: 'yes',
        mcpServerNames: ['', '  '],
      },
    });
    expect(applied.request.workspace).toBeUndefined();
    expect(applied.applied).toEqual([]);
  });

  it('does not mutate the caller request', () => {
    const input = request({ caps: { maxTokens: 10 } });
    const snapshot = JSON.parse(JSON.stringify(input));
    applyWorkspaceDefaults({ request: input, workspaceSettings: { defaultTeam: 'team-x', maxCostUsd: 4 } });
    expect(input).toEqual(snapshot);
  });
});
