import { describe, expect, test } from 'bun:test';
import { classifyStreamPayload } from './event-pipeline';
import { EMPTY_WORKSPACE_STATE, applyWorkspaceEvent } from './workspace-state';
import type { State } from './types';

const RUN = '11111111-1111-4111-8111-111111111111';

const entry = (messageId: string, text: string, at: number) => ({
  messageId,
  authorKind: 'agent' as const,
  authorName: 'member',
  sessionId: 'ses_arch',
  text,
  at,
});

const draft = (): State => ({ workspace: EMPTY_WORKSPACE_STATE } as unknown as State);

const translated = (payload: unknown) => {
  const classified = classifyStreamPayload(payload, '/repo');
  if (classified.kind !== 'events') throw new Error(`expected events, got ${classified.kind}`);
  return classified.events.map((row) => row.event);
};

describe('room event path', () => {
  test('a wire room line reaches the store slice', () => {
    const events = translated({
      type: 'alcode:workspace.room.updated',
      properties: { teamRunId: RUN, entry: entry('m1', 'the baseline is wrong', 10) },
    });
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('workspace.room.updated');

    const state = draft();
    expect(applyWorkspaceEvent(state, events[0])).toBe(true);
    expect(Object.values(state.workspace.room)).toHaveLength(1);
    const [row] = Object.values(state.workspace.room);
    expect(row.teamRunId).toBe(RUN);
    expect(row.messageId).toBe('m1');
    expect(row.text).toBe('the baseline is wrong');
  });

  test('the same line twice is one row, and a second line appends', () => {
    const first = translated({
      type: 'alcode:workspace.room.updated',
      properties: { teamRunId: RUN, entry: entry('m1', 'one', 10) },
    })[0];
    const second = translated({
      type: 'alcode:workspace.room.updated',
      properties: { teamRunId: RUN, entry: entry('m2', 'two', 20) },
    })[0];

    const state = draft();
    expect(applyWorkspaceEvent(state, first)).toBe(true);
    expect(applyWorkspaceEvent(state, first)).toBe(false);
    expect(applyWorkspaceEvent(state, second)).toBe(true);
    expect(Object.keys(state.workspace.room)).toHaveLength(2);
  });

  test('a malformed line is dropped, never crashing the stream', () => {
    const classified = classifyStreamPayload(
      { type: 'alcode:workspace.room.updated', properties: { teamRunId: RUN, entry: { text: 'no id' } } },
      '/repo',
    );
    expect(classified.kind === 'events' && classified.events.every((row) => row.event.type !== 'workspace.room.updated')).toBe(true);
  });
});
