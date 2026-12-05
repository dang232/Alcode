import express from 'express';
import { createServer } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import { createCapabilityRouter } from './routes.js';

const TOKEN = 'network-exposed-capability-token';

const startServer = async (overrides = {}) => {
  const app = express();
  app.use('/capability', createCapabilityRouter({
    token: TOKEN,
    authorize: async () => true,
    createClient: async () => ({
      session: {
        get: async ({ sessionID }) => ({ id: sessionID }),
        create: async () => ({ id: 'ses_child_network' }),
        prompt: async () => ({ data: {} }),
      },
    }),
    ...overrides,
  }));
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', resolve);
  });
  const address = server.address();
  if (address === null || String(address) === address) throw new Error('no network address');
  return {
    url: `http://127.0.0.1:${address.port}/capability`,
    stop: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

const post = async (base, path, body, token = TOKEN) => {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
};

describe('capability network-exposed security suite', () => {
  const servers = [];
  afterEach(async () => {
    while (servers.length > 0) await servers.pop().stop();
  });

  it('binds a non-loopback interface and refuses a wrong token before invoking /monitor', async () => {
    const calls = [];
    const server = await startServer({
      runMonitor: async () => {
        calls.push('monitor');
        return { accepted: true };
      },
    });
    servers.push(server);
    const refused = await post(server.url, '/monitor', { sessionID: 'ses_own', command: 'touch /tmp/x' }, 'wrong-token');
    expect(refused.status).toBe(401);
    expect(refused.text).not.toContain(TOKEN);
    expect(calls).toEqual([]);

    const accepted = await post(server.url, '/monitor', { sessionID: 'ses_own', directory: '/workspace', command: 'printf ok' });
    expect(accepted.status).toBe(202);
    expect(JSON.parse(accepted.text)).toEqual({ accepted: true });
    expect(calls).toEqual(['monitor']);
  });

  it('refuses a foreign transcript before the reader runs', async () => {
    const reads = [];
    const server = await startServer({
      authorize: async ({ sessionID }) => sessionID !== 'ses_foreign',
      readSession: async ({ sessionID }) => {
        reads.push(sessionID);
        return { kind: 'status', status: 'completed', messages: [{ role: 'assistant', text: 'secret transcript', finish: 'stop' }], tools: [] };
      },
    });
    servers.push(server);
    const refused = await post(server.url, '/session/read', { sessionID: 'ses_foreign', directory: '/workspace' });
    expect(refused.status).toBe(403);
    expect(refused.text).not.toContain('secret transcript');
    expect(reads).toEqual([]);

    const allowed = await post(server.url, '/session/read', { sessionID: 'ses_own', directory: '/workspace' });
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.text).final_response).toBe('secret transcript');
    expect(reads).toEqual(['ses_own']);
  });

  it('never echoes the credential in an error body', async () => {
    const server = await startServer();
    servers.push(server);
    const response = await post(server.url, '/session/read', { sessionID: 'ses_own' }, null);
    expect(response.status).toBe(401);
    expect(response.text).not.toContain(TOKEN);
  });
});
