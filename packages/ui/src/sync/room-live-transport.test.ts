import { describe, expect, test } from 'bun:test';

import { classifyStreamPayload } from './event-pipeline';

const frame = {
  type: 'alcode:workspace.room.updated',
  properties: {
    teamRunId: 'run-1',
    entry: { messageId: 'm1', authorKind: 'agent', authorName: 'architect', text: 'found it', at: 1 },
  },
};

describe('room frame transport', () => {
  test('a socket frame carries the run directory into the sync event', () => {
    const classified = classifyStreamPayload(frame, 'I:/df_test');
    expect(classified.kind).toBe('events');
    if (classified.kind !== 'events') throw new Error('expected events');
    expect(classified.events).toHaveLength(1);
    expect(classified.events[0].directory).toBe('I:/df_test');
    expect(classified.events[0].event).toMatchObject({
      type: 'workspace.room.updated',
      properties: { teamRunId: 'run-1' },
    });
  });

  test('the same frame with no directory is not mislabelled as a project store', () => {
    const classified = classifyStreamPayload(frame, undefined);
    if (classified.kind !== 'events') throw new Error('expected events');
    expect(classified.events[0].directory).toBe('global');
  });

  test('a malformed frame yields no events instead of throwing', () => {
    expect(classifyStreamPayload({ type: 'alcode:workspace.room.updated', properties: {} }, 'I:/df_test'))
      .toEqual({ kind: 'events', events: [] });
  });
});
