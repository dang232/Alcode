import { beforeEach, describe, expect, it, vi } from 'vitest';

const writeObjectiveMock = vi.fn(async () => undefined);
const generateSmallModelTextMock = vi.fn(async () => ({ text: '' }));

vi.mock('./objectives.js', () => ({
  GOAL_OBJECTIVE_CHAR_LIMIT: 5_000,
  writeObjective: writeObjectiveMock,
}));

vi.mock('../small-model/index.js', () => ({
  generateSmallModelText: generateSmallModelTextMock,
}));

const { buildGoalIntroText, createGoalMetadataWriter, createSessionGoal, goalMetadataPatch, normalizeGoalStrategy } = await import('./create.js');

describe('session goal creation', () => {
  beforeEach(() => {
    writeObjectiveMock.mockReset().mockResolvedValue(undefined);
    generateSmallModelTextMock.mockReset().mockResolvedValue({ text: '' });
  });

  it('saves the goal in Alcode\'s own store, never through OpenCode', async () => {
    const fetchMock = vi.fn();
    const persistSessionGoal = vi.fn(async () => undefined);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const goal = await createSessionGoal({
        baseUrl: 'http://opencode.test',
        authHeaders: { Authorization: 'Bearer test' },
        sessionID: 'ses_123',
        directory: '/repo/app',
        objective: 'Finish and verify the migration',
        tokenBudget: 200_000,
        providerID: 'openai',
        modelID: 'gpt-5.5',
        persistSessionGoal,
      });

      expect(writeObjectiveMock).toHaveBeenCalledWith('ses_123', 'Finish and verify the migration');
      expect(goal).toMatchObject({ objective: '', objectiveFile: true, status: 'active', tokenBudget: 200_000 });
      expect(persistSessionGoal).toHaveBeenCalledWith('ses_123', '/repo/app', goal);
      // v2 has no session-metadata route; nothing may be sent to OpenCode.
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('falls back to an inline objective when the objective file cannot be written', async () => {
    writeObjectiveMock.mockRejectedValueOnce(new Error('disk unavailable'));
    const persistSessionGoal = vi.fn(async () => undefined);

    await createSessionGoal({
      sessionID: 'ses_123',
      directory: '/repo/app',
      objective: 'Finish the migration',
      onWarning: vi.fn(),
      persistSessionGoal,
    });

    const [, , goal] = persistSessionGoal.mock.calls[0];
    expect(goal).toMatchObject({ objective: 'Finish the migration', objectiveFile: false });
  });

  it('refuses to report a goal it has nowhere to save', async () => {
    await expect(createSessionGoal({
      sessionID: 'ses_123',
      directory: '/repo/app',
      objective: 'Finish the migration',
    })).rejects.toThrow(/needs a session metadata store/);
  });

  it('builds the same goal intro with an optional budget', () => {
    expect(buildGoalIntroText(null)).toContain('Goal mode is active for this session.');
    expect(buildGoalIntroText(200_000)).toContain('A token budget of 200000 tokens applies to this goal.');
  });
});

describe('goal strategy', () => {
  it('defaults a goal to solo, unchanged from before workspaces existed', async () => {
    const persistSessionGoal = vi.fn(async () => undefined);
    const goal = await createSessionGoal({
      sessionID: 'ses_solo',
      directory: '/repo/app',
      objective: 'Finish the migration',
      persistSessionGoal,
    });
    expect(goal.strategy).toBe('solo');
    expect(persistSessionGoal.mock.calls[0][2].strategy).toBe('solo');
  });

  it('keeps workspace explicit and aliases the legacy double name', async () => {
    const persistSessionGoal = vi.fn(async () => undefined);
    const workspace = await createSessionGoal({
      sessionID: 'ses_workspace',
      directory: '/repo/app',
      objective: 'Build the app',
      strategy: 'workspace',
      persistSessionGoal,
    });
    const legacy = await createSessionGoal({
      sessionID: 'ses_double',
      directory: '/repo/app',
      objective: 'Review the app',
      strategy: 'double',
      persistSessionGoal,
    });

    expect(workspace.strategy).toBe('workspace');
    expect(legacy.strategy).toBe('workspace');
  });

  it('falls back to solo for a malformed strategy', () => {
    for (const value of [undefined, null, '', 'team', 42, {}, ['workspace']]) {
      expect(normalizeGoalStrategy(value)).toBe('solo');
    }
  });
});

describe('goal metadata patch', () => {
  it('writes the one namespace the session-goal runtime reads', () => {
    const goal = { id: 'goal_1', status: 'active', strategy: 'solo' };
    expect(goalMetadataPatch(goal)).toEqual({ alcode: { goal } });
  });

  it('gives every creation path the same arming patch', async () => {
    const persistSessionMetadataPatch = vi.fn(async () => ({ alcode: { goal: { id: 'goal_1' } } }));
    const persistGoal = createGoalMetadataWriter(persistSessionMetadataPatch);
    const goal = { id: 'goal_1', status: 'active', strategy: 'solo' };

    await persistGoal('ses_123', '/repo/app', goal);

    expect(persistSessionMetadataPatch).toHaveBeenCalledWith(
      'ses_123',
      { alcode: { goal } },
      { directory: '/repo/app' },
    );
    const [, patch] = persistSessionMetadataPatch.mock.calls[0];
    // This exact predicate is what arms the goal loop in server/index.js.
    expect(patch.alcode && 'goal' in patch.alcode).toBe(true);
  });
});
