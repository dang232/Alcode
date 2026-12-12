import { expect, test } from 'bun:test';
import {
  AgentLibraryRequestError,
  createAgentLibraryClient,
} from './agentLibrary';
import type { RuntimeFetchOptions } from './runtime-fetch';

interface RecordedRequest {
  url: string;
  init: RuntimeFetchOptions | undefined;
}

const recordRequest = (respond: (url: string) => Response) => {
  const calls: RecordedRequest[] = [];
  const client = createAgentLibraryClient({
    request: async (url, init) => {
      calls.push({ url, init });
      return respond(url);
    },
  });
  return { calls, client };
};

test('list requests carry the settings directory in the URL and header', async () => {
  const { calls, client } = recordRequest(() => Response.json({ definitions: [] }));
  await client.listDefinitions({ directory: '/work/project' });

  expect(calls[0]?.url).toBe('/api/agent-library/definitions?directory=%2Fwork%2Fproject');
  expect(new Headers(calls[0]?.init?.headers).get('x-opencode-directory')).toBe('/work/project');
});

test('override posts the joined agent config', async () => {
  const { calls, client } = recordRequest(() => Response.json({
    definition: { id: 'def_a', agentName: 'a' },
  }));
  await client.overrideDefinition('def_a', { system: 'Do the work', model: 'anthropic/claude' });

  expect(calls[0]?.url).toBe('/api/agent-library/definitions/def_a/override');
  expect(calls[0]?.init?.method).toBe('POST');
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    config: { system: 'Do the work', model: 'anthropic/claude' },
  });
});

test('rollback selects one exact snapshot', async () => {
  const { calls, client } = recordRequest(() => Response.json({
    definition: { id: 'def_a' },
    restoredFrom: { snapshotId: 'snap_old', contentHash: 'a'.repeat(64) },
  }));
  await client.rollback('def_a', 'snap_old');

  expect(calls[0]?.url).toBe('/api/agent-library/definitions/def_a/rollback');
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ snapshotId: 'snap_old' });
});

test('a failed response keeps the status and the server error code', async () => {
  const { client } = recordRequest(() => new Response(
    JSON.stringify({ error: 'built-in agent is read-only', code: 'builtin_read_only' }),
    { status: 409, headers: { 'Content-Type': 'application/json' } },
  ));

  try {
    await client.updateDefinition('def_a', { displayName: 'Renamed' });
    throw new Error('expected the update to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(AgentLibraryRequestError);
    if (!(error instanceof AgentLibraryRequestError)) return;
    expect(error.status).toBe(409);
    expect(error.code).toBe('builtin_read_only');
    expect(error.message).toBe('built-in agent is read-only');
  }
});

test('an unparsable error body still yields a typed error', async () => {
  const { client } = recordRequest(() => new Response('not json', { status: 503 }));

  try {
    await client.listDefinitions();
    throw new Error('expected the list to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(AgentLibraryRequestError);
    if (!(error instanceof AgentLibraryRequestError)) return;
    expect(error.status).toBe(503);
    expect(error.code).toBeNull();
    expect(error.message).toContain('503');
  }
});
