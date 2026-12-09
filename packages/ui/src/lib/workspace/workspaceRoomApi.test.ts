import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as runtimeFetchModule from '@/lib/runtime-fetch';
import { fetchWorkspaceRoom, postWorkspaceRoomEntry } from './workspaceRoomApi';

const RUN = '11111111-1111-4111-8111-111111111111';

describe('workspace room api', () => {
  let spy: ReturnType<typeof spyOn> | null = null;
  afterEach(() => {
    spy?.mockRestore();
    spy = null;
  });

  test('a post sends the entry and returns the stored row', async () => {
    const entry = { messageId: 'm1', authorKind: 'user' as const, authorName: 'you', text: 'hi', at: 1 };
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    spy = spyOn(runtimeFetchModule, 'runtimeFetch').mockImplementation((async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ entry, duplicate: false }), { status: 201 });
    }) as never);
    const result = await postWorkspaceRoomEntry({ teamRunId: RUN, entry });
    expect(result).toEqual({ entry, duplicate: false });
    expect(calls[0].url).toBe(`/api/agent-workspace/runs/${RUN}/room`);
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual(entry);
  });

  test('a rejected post answers null instead of throwing into the composer', async () => {
    spy = spyOn(runtimeFetchModule, 'runtimeFetch').mockImplementation((async () =>
      new Response(JSON.stringify({ error: 'bad', code: 'workspace_room_invalid_entry' }), { status: 400 })) as never);
    const result = await postWorkspaceRoomEntry({
      teamRunId: RUN,
      entry: { messageId: 'm1', authorKind: 'user', authorName: 'you', text: ' ', at: 1 },
    });
    expect(result).toBeNull();
  });

  test('the read applies the newest-N limit and tolerates an absent deck', async () => {
    const urls: string[] = [];
    spy = spyOn(runtimeFetchModule, 'runtimeFetch').mockImplementation((async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }) as never);
    expect(await fetchWorkspaceRoom({ teamRunId: RUN, limit: 25 })).toEqual([]);
    expect(urls[0]).toBe(`/api/agent-workspace/runs/${RUN}/room?limit=25`);
    spy.mockRestore();
    spy = spyOn(runtimeFetchModule, 'runtimeFetch').mockImplementation((async () =>
      new Response('not json', { status: 404 })) as never);
    expect(await fetchWorkspaceRoom({ teamRunId: RUN })).toEqual([]);
  });
});
