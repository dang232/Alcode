import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { ROOM_ERROR_CODES, ROOM_MAX_ENTRIES, appendRoomEntry, readRoomEntries } from './room-store.js';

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

  test('a corrupt room file reads as empty instead of failing the run', () => {
    const root = makeRoot();
    const file = path.join(root, 'teams', 'runtime', RUN, 'room.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(readRoomEntries(root, RUN)).toEqual([]);
    appendRoomEntry(root, RUN, { messageId: 'm1', authorKind: 'user', authorName: 'you', text: 'hi', at: 1 });
    expect(readRoomEntries(root, RUN)).toHaveLength(1);
  });
});
