import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { ROOM_ERROR_CODES, ROOM_MAX_ENTRIES, appendRoomEntry, appendRoomEntryForRun, readRoomEntries, readRunParticipants, findRunBySession } from './room-store.js';

const roots = [];
const makeRoot = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-room-'));
  roots.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const RUN = '11111111-1111-4111-8111-111111111111';

describe('workspace room store', () => {
  test('an empty room reads as an empty thread', () => {
    expect(readRoomEntries(makeRoot(), RUN)).toEqual([]);
  });

  test('entries come back in time order and keep their author', () => {
    const root = makeRoot();
    appendRoomEntry(root, RUN, { messageId: 'm2', authorKind: 'agent', authorName: 'architect', text: 'second', at: 2 });
    appendRoomEntry(root, RUN, { messageId: 'm1', authorKind: 'user', authorName: 'you', text: 'first', at: 1 });
    const entries = readRoomEntries(root, RUN);
    expect(entries.map((entry) => entry.messageId)).toEqual(['m1', 'm2']);
    expect(entries[1]).toMatchObject({ authorKind: 'agent', authorName: 'architect' });
  });

  test('a repeated messageId is a no-op, so a retried broadcast never duplicates', () => {
    const root = makeRoot();
    const first = appendRoomEntry(root, RUN, { messageId: 'm1', authorKind: 'user', authorName: 'you', text: 'hi', at: 1 });
    const again = appendRoomEntry(root, RUN, { messageId: 'm1', authorKind: 'user', authorName: 'you', text: 'hi', at: 9 });
    expect(first.duplicate).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(again.entry.at).toBe(1);
    expect(readRoomEntries(root, RUN)).toHaveLength(1);
  });

  test('the newest entries win and the room stays bounded', () => {
    const root = makeRoot();
    for (let index = 0; index < ROOM_MAX_ENTRIES + 5; index += 1) {
      appendRoomEntry(root, RUN, { messageId: `m${index}`, authorKind: 'user', authorName: 'you', text: `t${index}`, at: index });
    }
    const entries = readRoomEntries(root, RUN);
    expect(entries).toHaveLength(ROOM_MAX_ENTRIES);
    expect(entries.at(-1).messageId).toBe(`m${ROOM_MAX_ENTRIES + 4}`);
    expect(readRoomEntries(root, RUN, { limit: 3 }).map((entry) => entry.text)).toEqual(['t502', 't503', 't504']);
  });

  test('malformed entries are rejected before anything is written', () => {
    const root = makeRoot();
    for (const bad of [
      { messageId: '', authorKind: 'user', authorName: 'you', text: 'hi' },
      { messageId: 'm1', authorKind: 'robot', authorName: 'you', text: 'hi' },
      { messageId: 'm1', authorKind: 'user', authorName: 'you', text: '   ' },
      { messageId: 'm1', authorKind: 'user', authorName: '', text: 'hi' },
    ]) {
      expect(() => appendRoomEntry(root, RUN, bad)).toThrow(
        expect.objectContaining({ code: ROOM_ERROR_CODES.invalid }),
      );
    }
    expect(readRoomEntries(root, RUN)).toEqual([]);
  });

  test('a corrupt room file reads as empty instead of failing the run', () => {    const root = makeRoot();
    const file = path.join(root, 'teams', 'runtime', RUN, 'room.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(readRoomEntries(root, RUN)).toEqual([]);
    appendRoomEntry(root, RUN, { messageId: 'm1', authorKind: 'user', authorName: 'you', text: 'hi', at: 1 });
    expect(readRoomEntries(root, RUN)).toHaveLength(1);
  });

  test('the roster comes from the run state, lead first', () => {
    const root = makeRoot();
    const file = path.join(root, 'teams', 'runtime', RUN, 'state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      leadSessionId: 'ses_lead',
      members: [
        { name: 'architect', sessionId: 'ses_arch', status: 'running' },
        { name: 'no-session', status: 'idle' },
      ],
    }));
    expect(readRunParticipants(root, RUN)).toEqual([
      { name: 'team-lead', sessionId: 'ses_lead', status: 'running' },
      { name: 'architect', sessionId: 'ses_arch', status: 'running' },
    ]);
    expect(readRunParticipants(root, 'missing-run')).toBeNull();
  });

  test('a session outside the run cannot post, a participant can', () => {
    const root = makeRoot();
    const file = path.join(root, 'teams', 'runtime', RUN, 'state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ leadSessionId: 'ses_lead', members: [{ name: 'architect', sessionId: 'ses_arch' }] }));
    expect(() => appendRoomEntryForRun(root, RUN, {
      messageId: 'm1', authorKind: 'agent', authorName: 'architect', sessionId: 'ses_stranger', text: 'hi', at: 1,
    })).toThrow(expect.objectContaining({ code: ROOM_ERROR_CODES.notParticipant }));
    expect(readRoomEntries(root, RUN)).toEqual([]);
    const posted = appendRoomEntryForRun(root, RUN, {
      messageId: 'm1', authorKind: 'agent', authorName: 'architect', sessionId: 'ses_arch', text: 'hi', at: 1,
    });
    expect(posted.duplicate).toBe(false);
    expect(readRoomEntries(root, RUN)).toHaveLength(1);
  });

  test('names the run that owns a session, and nothing for a stranger', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-owner-'));
    const runDir = path.join(root, 'teams', 'runtime', 'run-owner');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify({
      status: 'active',
      leadSessionId: 'ses_lead',
      members: [{ name: 'architect', sessionId: 'ses_child', status: 'running' }],
    }), 'utf8');
    expect(findRunBySession(root, 'ses_child')).toBe('run-owner');
    expect(findRunBySession(root, 'ses_lead')).toBe('run-owner');
    expect(findRunBySession(root, 'ses_stranger')).toBeNull();
    expect(findRunBySession(root, '')).toBeNull();
  });
});
