import { describe, expect, test } from 'bun:test';

import type { Session } from '@/lib/opencode/model';
import { getSessionRunAnchor } from './workspaceRunAnchorMetadata';

const sessionWith = (metadata: unknown): Session =>
  ({ id: 'ses_1', directory: 'C:/projects/demo', metadata }) as unknown as Session;

describe('getSessionRunAnchor', () => {
  test('reads the server anchor envelope', () => {
    const anchor = getSessionRunAnchor(sessionWith({
      alcode: { workspaceRun: { teamRunId: 'run-1', status: 'running', updatedAt: 1234 } },
    }));
    expect(anchor).toEqual({ teamRunId: 'run-1', status: 'running', updatedAt: 1234 });
  });

  test('defaults a malformed status and timestamp but refuses a missing run id', () => {
    expect(getSessionRunAnchor(sessionWith({
      alcode: { workspaceRun: { teamRunId: 'run-1' } },
    }))).toEqual({ teamRunId: 'run-1', status: 'unknown', updatedAt: 0 });

    expect(getSessionRunAnchor(sessionWith({ alcode: { workspaceRun: {} } }))).toBeNull();
  });

  const rejectingMetadata: unknown[] = [
    undefined,
    null,
    'not an object',
    {},
    { alcode: {} },
    { alcode: { workspaceRun: null } },
    { other: { workspaceRun: { teamRunId: 'run-1' } } },
  ];
  for (const metadata of rejectingMetadata) {
    test(`returns null for ${JSON.stringify(metadata) ?? String(metadata)}`, () => {
      expect(getSessionRunAnchor(sessionWith(metadata))).toBeNull();
    });
  }

  test('accepts a session without metadata', () => {
    expect(getSessionRunAnchor({ id: 'ses_1' } as unknown as Session)).toBeNull();
    expect(getSessionRunAnchor(null)).toBeNull();
    expect(getSessionRunAnchor(undefined)).toBeNull();
  });
});
