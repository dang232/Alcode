import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as runtimeFetchModule from '@/lib/runtime-fetch';
import { ackWorkspaceRoomLive, fetchWorkspaceRoom, postWorkspaceRoomEntry } from './workspaceRoomApi';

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

  test('a rejected post throws the server message so the composer can show it', async () => {
    spy = spyOn(runtimeFetchModule, 'runtimeFetch').mockImplementation((async () =>
      new Response(JSON.stringify({ error: 'bad', code: 'workspace_room_invalid_entry' }), { status: 400 })) as never);
    await expect(
      postWorkspaceRoomEntry({
        teamRunId: RUN,
        entry: { messageId: 'm1', authorKind: 'user', authorName: 'you', text: ' ', at: 1 },
      }),
    ).rejects.toThrow('HTTP 400');
  });

  test('a failed read throws instead of reporting an empty room', async () => {
    spy = spyOn(runtimeFetchModule, 'runtimeFetch').mockImplementation((async () =>
      new Response(JSON.stringify({ error: 'nope' }), { status: 500 })) as never);
    await expect(fetchWorkspaceRoom({ teamRunId: RUN })).rejects.toThrow('HTTP 500');
  });

  test('a live frame is acknowledged with its run and message id', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    spy = spyOn(runtimeFetchModule, 'runtimeFetch').mockImplementation((async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 });
    }) as never);
    await ackWorkspaceRoomLive({ teamRunId: RUN, messageId: 'live-1' });
    expect(calls[0].url).toBe(`/api/agent-workspace/runs/${RUN}/room/ack`);
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ messageId: 'live-1' });
  });

  test('the read applies the newest-N limit and reports a missing room as a failure', async () => {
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
    await expect(fetchWorkspaceRoom({ teamRunId: RUN })).rejects.toThrow('HTTP 404');
  });
});
