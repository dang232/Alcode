import { describe, expect, test } from 'vitest';
import { createAlcodeControlService } from './service.js';

const makeService = (roomStore) => createAlcodeControlService({
  readSettingsFromDiskMigrated: async () => ({}),
  sanitizeProjects: (value) => value,
  buildOpenCodeUrl: () => 'http://localhost',
  getOpenCodeAuthHeaders: () => ({}),
  waitForOpenCodeReady: async () => {},
  sessionService: {},
  scheduledTaskService: {},
  roomStore,
});

describe('room.post action', () => {
  test('a member post is written to the run room with the calling session as author', async () => {
    const appended = [];
    const service = makeService({
      append: (teamRunId, entry) => {
        appended.push({ teamRunId, entry });
        return { entry, duplicate: false };
      },
      read: () => [],
    });
    const result = await service.execute(
      'room.post',
      { teamRunId: 'run-1', text: 'the baseline is wrong' },
      '/repo',
      { contextSessionId: 'ses_arch' },
    );
    expect(result.duplicate).toBe(false);
    expect(appended[0].teamRunId).toBe('run-1');
    expect(appended[0].entry).toMatchObject({
      authorKind: 'agent',
      sessionId: 'ses_arch',
      text: 'the baseline is wrong',
    });
    expect(typeof appended[0].entry.messageId).toBe('string');
  });

  test('an addressed post carries the participant name', async () => {
    const appended = [];
    const service = makeService({
      append: (teamRunId, entry) => {
        appended.push(entry);
        return { entry, duplicate: false };
      },
      read: () => [],
    });
    await service.execute(
      'room.post',
      { teamRunId: 'run-1', text: 'found it', targetName: 'tester' },
      '/repo',
      { contextSessionId: 'ses_arch' },
    );
    expect(appended[0].targetName).toBe('tester');
  });

  test('a post without a run or text is refused, and an unwired room answers 503', async () => {
    const service = makeService({ append: () => ({ entry: {}, duplicate: false }), read: () => [] });
    await expect(service.execute('room.post', { text: 'x' }, '/repo', {})).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.execute('room.post', { teamRunId: 'run-1' }, '/repo', {})).rejects.toMatchObject({ statusCode: 400 });
    const unwired = makeService(null);
    await expect(unwired.execute('room.post', { teamRunId: 'run-1', text: 'x' }, '/repo', {}))
      .rejects.toMatchObject({ statusCode: 503 });
  });
});
