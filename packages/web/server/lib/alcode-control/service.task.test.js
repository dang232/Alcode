import { describe, expect, test } from 'vitest';
import { createAlcodeControlService } from './service.js';

const makeService = (overrides = {}) => createAlcodeControlService({
  readSettingsFromDiskMigrated: async () => ({}),
  sanitizeProjects: (value) => value,
  buildOpenCodeUrl: () => 'http://localhost',
  getOpenCodeAuthHeaders: () => ({}),
  waitForOpenCodeReady: async () => {},
  sessionService: {},
  scheduledTaskService: {},
  ...overrides,
});

describe('task.list and task.replan', () => {
  test('task.list returns the engine tasklist for the run', async () => {
    const service = makeService({
      listRunTasks: async ({ teamRunId }) => [{ id: '1', subject: `Task for ${teamRunId}`, status: 'pending', owner: null, blocks: [], blockedBy: [] }],
    });
    const result = await service.execute('task.list', { teamRunId: 'run-1' }, '/repo', {});
    expect(result.tasks).toEqual([{ id: '1', subject: 'Task for run-1', status: 'pending', owner: null, blocks: [], blockedBy: [] }]);
  });

  test('a re-plan is executed and announced in the room once', async () => {
    const calls = [];
    const appended = [];
    const broadcast = [];
    const service = makeService({
      replanTasks: async (input) => {
        calls.push(input);
        return { teamRunId: input.teamRunId, removed: ['1', '2'], created: ['3'] };
      },
      broadcastRoomEntry: (teamRunId, entry, directory) => broadcast.push({ teamRunId, text: entry.text, directory }),
      roomStore: { append: (teamRunId, entry) => { appended.push(entry); return { entry, duplicate: false }; } },
    });
    const result = await service.execute(
      'task.replan',
      { teamRunId: 'run-1', reason: 'provider blocked', tasks: [{ subject: 'Fallback provider' }] },
      '/repo',
      { contextSessionId: 'ses_lead' },
    );
    expect(result).toEqual({ teamRunId: 'run-1', removed: ['1', '2'], created: ['3'] });
    expect(calls[0]).toMatchObject({ teamRunId: 'run-1', reason: 'provider blocked', directory: '/repo' });
    expect(appended).toHaveLength(1);
    expect(appended[0].text).toContain('2 unstarted task(s) replaced by 1');
    expect(appended[0].authorName).toBe('team-lead');
    expect(broadcast).toHaveLength(1);
  });

  test('a re-plan without a run, without tasks, or unwired is refused', async () => {
    const service = makeService({ replanTasks: null, roomStore: { append: () => ({ duplicate: false }) } });
    await expect(service.execute('task.replan', { tasks: [] }, '/repo', {})).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.execute('task.replan', { teamRunId: 'run-1' }, '/repo', {})).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.execute('task.replan', { teamRunId: 'run-1', tasks: [{ subject: 'x' }] }, '/repo', {}))
      .rejects.toMatchObject({ statusCode: 503 });
    const refusing = makeService({
      replanTasks: async () => { throw new Error('run is shutdown_requested, not active'); },
      roomStore: { append: () => ({ duplicate: false }) },
    });
    await expect(refusing.execute('task.replan', { teamRunId: 'run-1', tasks: [{ subject: 'x' }] }, '/repo', {}))
      .rejects.toThrow('not active');
  });
});
