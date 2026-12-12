import { describe, expect, test } from 'vitest';
import { ROOM_DELIVERY_MODES, buildRoomWakeText, deliverRoomEntry, planRoomDelivery, resolveTeamVoice } from './room-fanout.js';

const PARTICIPANTS = [
  { name: 'team-lead', sessionId: 'ses_lead', busy: true },
  { name: 'architect', sessionId: 'ses_arch', busy: false },
  { name: 'tester', sessionId: 'ses_test', busy: true },
];

describe('room fan-out', () => {
  test('a plain message reaches everyone, steering the busy and following up the idle', () => {
    const targets = planRoomDelivery({ entry: { authorKind: 'user', authorName: 'you' }, participants: PARTICIPANTS });
    expect(targets).toEqual([
      { name: 'team-lead', sessionId: 'ses_lead', delivery: ROOM_DELIVERY_MODES.busy },
      { name: 'architect', sessionId: 'ses_arch', delivery: ROOM_DELIVERY_MODES.idle },
      { name: 'tester', sessionId: 'ses_test', delivery: ROOM_DELIVERY_MODES.busy },
    ]);
  });

  test('the wake text tells a member to answer first and to read with native tools', () => {
    const text = buildRoomWakeText({
      transcript: '[owner] status?',
      teamRunId: 'run-1',
      voice: 'Answer concisely: at most three sentences.',
    });
    expect(text).toContain('room.post (teamRunId run-1)');
    expect(text).toContain('before you continue working');
    expect(text).toContain('read, glob and grep tools');
    expect(text).toContain('Team voice: Answer concisely');
  });

  test('the owner voice comes from the preset, or the custom text, and nothing else', () => {
    expect(resolveTeamVoice({ teamVoicePreset: 'concise' })).toContain('at most three sentences');
    expect(resolveTeamVoice({ teamVoicePreset: 'custom', teamVoice: '  call me dang  ' })).toBe('call me dang');
    expect(resolveTeamVoice({ teamVoicePreset: 'custom', teamVoice: '' })).toBe('');
    expect(resolveTeamVoice({})).toBe('');
    expect(resolveTeamVoice({ teamVoicePreset: 'default' })).toBe('');
  });

  test('an addressed message goes only to its target', () => {
    const targets = planRoomDelivery({
      entry: { authorKind: 'user', authorName: 'you', targetName: 'tester' },
      participants: PARTICIPANTS,
    });
    expect(targets.map((target) => target.sessionId)).toEqual(['ses_test']);
  });

  test('a mention the roster does not know reaches the lead instead of nobody', () => {
    const targets = planRoomDelivery({
      entry: { authorKind: 'user', authorName: 'you', targetName: 'workspace-software-team-lead' },
      participants: PARTICIPANTS,
    });
    expect(targets.map((target) => target.name)).toEqual(['team-lead']);
  });

  test('a member never receives its own message, and an unaddressed line goes to the lead only', () => {
    const targets = planRoomDelivery({
      entry: { authorKind: 'agent', authorName: 'architect' },
      participants: PARTICIPANTS,
    });
    expect(targets.map((target) => target.name)).toEqual(['team-lead']);
  });

  test('an unaddressed owner line wakes every participant: N calls, busy steer and idle queue', () => {
    const targets = planRoomDelivery({
      entry: { authorKind: 'user', authorName: 'you', text: 'status?' },
      participants: PARTICIPANTS,
    });
    expect(targets).toHaveLength(3);
    expect(targets.map((target) => `${target.sessionId}:${target.delivery}`)).toEqual([
      'ses_lead:steer',
      'ses_arch:queue',
      'ses_test:steer',
    ]);
  });

  test('missing or duplicated sessions are dropped, not guessed', () => {
    const targets = planRoomDelivery({
      entry: { authorKind: 'user', authorName: 'you' },
      participants: [
        { name: 'lead', sessionId: 'ses_lead' },
        { name: 'lead-shadow', sessionId: 'ses_lead' },
        { name: 'no-session', sessionId: '' },
        { name: '', sessionId: 'ses_x' },
      ],
    });
    expect(targets).toEqual([{ name: 'lead', sessionId: 'ses_lead', delivery: ROOM_DELIVERY_MODES.idle }]);
  });

  test('a failing prompt is reported per target and never aborts the rest', async () => {
    const calls = [];
    const results = await deliverRoomEntry({
      entry: { authorKind: 'user', authorName: 'you', text: 'status?' },
      participants: PARTICIPANTS,
      prompt: async ({ sessionId, delivery }) => {
        calls.push(`${sessionId}:${delivery}`);
        if (sessionId === 'ses_lead') throw new Error('provider down');
      },
    });
    expect(calls).toEqual(['ses_lead:steer', 'ses_arch:queue', 'ses_test:steer']);
    expect(results.map((result) => [result.sessionId, result.delivered])).toEqual([
      ['ses_lead', false],
      ['ses_arch', true],
      ['ses_test', true],
    ]);
    expect(results[0].error).toBe('provider down');
  });

  test('a member line wakes only the participants it mentions', () => {
    const targets = planRoomDelivery({
      entry: { authorKind: 'agent', authorName: 'architect', text: '@tester is the suite green?' },
      participants: PARTICIPANTS,
    });
    expect(targets.map((target) => target.name)).toEqual(['tester']);
  });

  test('a member line with no mention wakes the lead alone, never the whole room', () => {
    const targets = planRoomDelivery({
      entry: { authorKind: 'agent', authorName: 'tester', text: 'baseline is stale' },
      participants: PARTICIPANTS,
    });
    expect(targets.map((target) => target.name)).toEqual(['team-lead']);
  });

  test('an owner line still wakes everyone', () => {
    const targets = planRoomDelivery({
      entry: { authorKind: 'user', authorName: 'you', text: 'scope changed' },
      participants: PARTICIPANTS,
    });
    expect(targets.map((target) => target.name)).toEqual(['team-lead', 'architect', 'tester']);
  });

  test('the room goes quiet after six agent-to-agent wakes since the owner spoke', () => {
    const targets = planRoomDelivery({
      entry: { authorKind: 'agent', authorName: 'tester', text: '@team-lead done' },
      participants: PARTICIPANTS,
      agentHops: 6,
    });
    expect(targets).toEqual([]);
  });
});
