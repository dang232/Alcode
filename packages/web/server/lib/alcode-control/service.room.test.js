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

  test('a new agent line is broadcast to the open windows, and a duplicate is not', async () => {
    const broadcast = [];
    const service = createAlcodeControlService({
      readSettingsFromDiskMigrated: async () => ({}),
      sanitizeProjects: (value) => value,
      buildOpenCodeUrl: () => 'http://localhost',
      getOpenCodeAuthHeaders: () => ({}),
      waitForOpenCodeReady: async () => {},
      sessionService: {},
      scheduledTaskService: {},
      broadcastRoomEntry: (teamRunId, entry, directory) => broadcast.push({ teamRunId, messageId: entry.messageId, directory }),
      roomStore: {
        append: (teamRunId, entry) => ({ entry, duplicate: entry.text === 'again' }),
        read: () => [],
      },
    });
    await service.execute('room.post', { teamRunId: 'run-1', text: 'live line' }, '/repo', { contextSessionId: 'ses_arch' });
    await service.execute('room.post', { teamRunId: 'run-1', text: 'again' }, '/repo', { contextSessionId: 'ses_arch' });
    expect(broadcast).toHaveLength(1);
    expect(broadcast[0].teamRunId).toBe('run-1');
    // The frame must carry the run's directory; `global` lands in a store the
    // run view never reads, which is why a manual refresh was needed.
    expect(broadcast[0].directory).toBe('/repo');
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

  test('an @mention wakes exactly that participant', async () => {
    const sent = [];
    const service = createAlcodeControlService({
      readSettingsFromDiskMigrated: async () => ({}),
      sanitizeProjects: (value) => value,
      buildOpenCodeUrl: () => 'http://localhost',
      getOpenCodeAuthHeaders: () => ({}),
      waitForOpenCodeReady: async () => {},
      sessionService: {},
      scheduledTaskService: {},
      sendSessionPrompt: async (action, input) => { sent.push({ action, sessionId: input.sessionId, prompt: input.prompt }); },
      roomStore: {
        append: (teamRunId, entry) => ({ entry, duplicate: false }),
        read: () => [],
        readParticipants: () => [
          { name: 'team-lead', sessionId: 'ses_lead' },
          { name: 'architect', sessionId: 'ses_arch' },
          { name: 'tester', sessionId: 'ses_test' },
        ],
      },
    });
    await service.execute('room.post', { teamRunId: 'run-1', text: '@tester is the suite green?' }, '/repo', 1000, { contextSessionId: 'ses_arch' });
    expect(sent.map((row) => row.sessionId)).toEqual(['ses_test']);
  });

  test('a member post is delivered to the rest of the roster, never echoed to the author', async () => {
    const appended = [];
    const sent = [];
    const service = createAlcodeControlService({
      readSettingsFromDiskMigrated: async () => ({}),
      sanitizeProjects: (value) => value,
      buildOpenCodeUrl: () => 'http://localhost',
      getOpenCodeAuthHeaders: () => ({}),
      waitForOpenCodeReady: async () => {},
      sessionService: {},
      scheduledTaskService: {},
      sendSessionPrompt: async (action, input) => { sent.push({ action, sessionId: input.sessionId, prompt: input.prompt }); },
      roomStore: {
        append: (teamRunId, entry) => { appended.push(entry); return { entry, duplicate: false }; },
        read: () => [{ authorKind: 'agent', authorName: 'architect', text: 'is the baseline stale?' }],
        readParticipants: () => [
          { name: 'team-lead', sessionId: 'ses_lead' },
          { name: 'architect', sessionId: 'ses_arch' },
          { name: 'tester', sessionId: 'ses_test' },
        ],
      },
    });
    const result = await service.execute(
      'room.post',
      { teamRunId: 'run-1', text: 'is the baseline stale?' },
      '/repo',
      { contextSessionId: 'ses_arch' },
    );
    // AIGIT gate: an unmentioned member line wakes the lead alone.
    expect(sent.map((row) => row.sessionId)).toEqual(['ses_lead']);
    expect(sent[0].action).toBe('session.send');
    expect(sent[0].prompt).toContain('Room transcript:');
    expect(sent[0].prompt).toContain('[architect] is the baseline stale?');
    expect(sent[0].prompt).toContain('action room.post');
    expect(result.delivery.every((row) => row.delivered)).toBe(true);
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
