import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CAPABILITY_OPERATIONS, signCapabilityCredential } from './credentials.js';
import { createCapabilityRouter } from './routes.js';
import { resolveCapabilityToken } from './runtime.js';

/**
 * The other capability suites drive supertest in-process. This one spawns a
 * separate OS process that reaches a real `0.0.0.0` listener, because a
 * bearer that never leaves the worker proves nothing about a deployment where
 * the caller is another process on the network.
 *
 * The child is Node, not the test runner: its fetch, headers and connection
 * lifecycle are the ones a real capability caller has.
 */

const TOKEN = 'configured-capability-token-from-deployment-4a7c';

const CLIENT_SCRIPT = `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { base, cases } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const responses = [];
for (const entry of cases) {
  const headers = { 'content-type': 'application/json' };
  if (entry.token) headers.authorization = 'Bearer ' + entry.token;
  const response = await fetch(base + entry.path, {
    method: 'POST',
    headers,
    body: JSON.stringify(entry.body),
  });
  responses.push({ name: entry.name, status: response.status, body: await response.text() });
}
process.stdout.write(JSON.stringify(responses));
`;

const startServer = async () => {
  const sideEffects = { monitor: [], read: [] };
  const app = express();
  app.use('/capability', createCapabilityRouter({
    token: resolveCapabilityToken({ ALCODE_CAPABILITY_TOKEN: TOKEN }),
    authorize: async ({ sessionID }) => sessionID === 'ses_own',
    createClient: async () => ({ session: {} }),
    readSession: async ({ sessionID }) => {
      sideEffects.read.push(sessionID);
      return {
        kind: 'status',
        messages: [{ role: 'assistant', text: 'own transcript', finish: 'stop' }],
        tools: [],
      };
    },
    runMonitor: async ({ sessionID }) => {
      sideEffects.monitor.push(sessionID);
      return { accepted: true };
    },
  }));

  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no network address');
  return {
    base: `http://127.0.0.1:${address.port}/capability`,
    sideEffects,
    stop: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

/**
 * Resolve on the child's `close` event; the timer is a bounded failure guard,
 * not a poll or a pacing delay.
 */
const runClient = (input, env) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', CLIENT_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  });
  let stdout = '';
  let stderr = '';
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    reject(new Error('the real capability client did not finish within 30s'));
  }, 30_000);
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    resolve({ code, stdout, stderr });
  });
  child.stdin.end(JSON.stringify(input));
});

const scoped = ({ operations, sessionID, directory, issuedAt, expiresAt }) => signCapabilityCredential({
  secret: TOKEN,
  callerSessionID: sessionID,
  operations,
  directory,
  issuedAt,
  expiresAt,
});

describe('capability matrix from a real process over a network-exposed bind', () => {
  let workspaceRoot;
  let server;

  beforeEach(async () => {
    workspaceRoot = mkdtempSync(path.join(tmpdir(), 'alcode-real-capability-'));
    server = await startServer();
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    if (workspaceRoot !== undefined) rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it('accepts the configured token and refuses every other credential before a side effect', async () => {
    const now = Date.now();
    const validRead = scoped({
      operations: [CAPABILITY_OPERATIONS.sessionRead, CAPABILITY_OPERATIONS.sessionMonitor],
      sessionID: 'ses_own',
      directory: workspaceRoot,
      issuedAt: now - 1_000,
      expiresAt: now + 60_000,
    });
    const expiredRead = scoped({
      operations: [CAPABILITY_OPERATIONS.sessionRead],
      sessionID: 'ses_own',
      directory: workspaceRoot,
      issuedAt: now - 120_000,
      expiresAt: now - 1_000,
    });

    const { code, stdout, stderr } = await runClient({
      base: server.base,
      cases: [
        { name: 'monitor-legacy-token', path: '/monitor', body: { sessionID: 'ses_own', directory: workspaceRoot, command: 'printf ok' }, token: TOKEN },
        { name: 'no-credential', path: '/session/read', body: { sessionID: 'ses_own' } },
        { name: 'wrong-credential', path: '/session/read', body: { sessionID: 'ses_own' }, token: 'wrong-token' },
        { name: 'foreign-session', path: '/session/read', body: { sessionID: 'ses_sibling' }, token: validRead },
        { name: 'expired-credential', path: '/session/read', body: { sessionID: 'ses_own' }, token: expiredRead },
        { name: 'sibling-foreign-run', path: '/session/read', body: { sessionID: 'ses_other_run' }, token: validRead },
        { name: 'own-read', path: '/session/read', body: { sessionID: 'ses_own' }, token: validRead },
      ],
    }, {
      ...process.env,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    });

    expect(code).toBe(0);
    const responses = JSON.parse(stdout);
    expect(responses.map((response) => [response.name, response.status])).toEqual([
      ['monitor-legacy-token', 202],
      ['no-credential', 401],
      ['wrong-credential', 401],
      ['foreign-session', 403],
      ['expired-credential', 401],
      ['sibling-foreign-run', 403],
      ['own-read', 200],
    ]);
    expect(JSON.parse(responses[6].body).final_response).toBe('own transcript');

    // The configured server token still works, and only the accepted watch ran.
    expect(server.sideEffects.monitor).toEqual(['ses_own']);
    // No refused credential reached the transcript reader.
    expect(server.sideEffects.read).toEqual(['ses_own']);

    // Neither the child's output nor an error body returns the secret.
    expect(stdout).not.toContain(TOKEN);
    expect(stderr).not.toContain(TOKEN);
    for (const response of responses) expect(response.body).not.toContain(TOKEN);
  });

  it('resolves a deployment token from the environment instead of generating one', () => {
    expect(resolveCapabilityToken({ ALCODE_CAPABILITY_TOKEN: TOKEN })).toBe(TOKEN);
    expect(resolveCapabilityToken({ ALCODE_CAPABILITY_TOKEN: '  ' })).not.toBe('');
  });
});
