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

describe('team.roster and team.hire', () => {
  test('the roster names the lead first and every member with its session', async () => {
    const service = makeService({
      listHireCandidates: async () => [{ agentName: 'workspace-software-security', displayName: 'Software · Security' }],
      roomStore: {
        readParticipants: () => [
          { name: 'team-lead', sessionId: 'ses_lead' },
          { name: 'architect', sessionId: 'ses_arch' },
        ],
      },
    });
    const roster = await service.execute('team.roster', { teamRunId: 'run-1' }, '/repo', {});
    expect(roster.members).toEqual([
      { name: 'team-lead', sessionId: 'ses_lead', lead: true },
      { name: 'architect', sessionId: 'ses_arch', lead: false },
    ]);
    expect(roster.available).toEqual([{ agentName: 'workspace-software-security', displayName: 'Software · Security' }]);
  });

  test('a hire calls the controller for this run and directory, then announces it once', async () => {
    const calls = [];
    const appended = [];
    const broadcast = [];
    const service = makeService({
      hireMember: async (input) => {
        calls.push(input);
        return { teamRunId: input.teamRunId, member: { name: 'security', agentName: 'workspace-software-security' }, members: 3 };
      },
      broadcastRoomEntry: (teamRunId, entry, directory) => broadcast.push({ teamRunId, text: entry.text, directory }),
      roomStore: {
        append: (teamRunId, entry) => { appended.push({ teamRunId, entry }); return { entry, duplicate: false }; },
      },
    });
    const result = await service.execute(
      'team.hire',
      { teamRunId: 'run-1', agentName: 'workspace-software-security', reason: 'crypto review' },
      '/repo',
      { contextSessionId: 'ses_lead' },
    );
    expect(calls).toEqual([{ teamRunId: 'run-1', agentName: 'workspace-software-security', name: undefined, directory: '/repo' }]);
    expect(result.members).toBe(3);
    expect(appended).toHaveLength(1);
    expect(appended[0].entry.authorName).toBe('ai-hr');
    expect(appended[0].entry.text).toContain('Hired security (workspace-software-security)');
    expect(appended[0].entry.text).toContain('crypto review');
    expect(broadcast).toHaveLength(1);
    expect(broadcast[0].directory).toBe('/repo');
  });

  test('a hire without a run, an agent, or a wiring is refused, and the controller error travels', async () => {
    const service = makeService({ hireMember: null, roomStore: { append: () => ({ duplicate: false }) } });
    await expect(service.execute('team.hire', { agentName: 'x' }, '/repo', {})).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.execute('team.hire', { teamRunId: 'run-1' }, '/repo', {})).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.execute('team.hire', { teamRunId: 'run-1', agentName: 'x' }, '/repo', {}))
      .rejects.toMatchObject({ statusCode: 503 });

    const refusing = makeService({
      hireMember: async () => { throw new Error('the run roster is full'); },
      roomStore: { append: () => ({ duplicate: false }) },
    });
    await expect(refusing.execute('team.hire', { teamRunId: 'run-1', agentName: 'x' }, '/repo', {}))
      .rejects.toThrow('the run roster is full');
  });
});
