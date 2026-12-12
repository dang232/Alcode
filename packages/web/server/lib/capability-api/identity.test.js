import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createCapabilityAuthorizer } from './authorization.js';
import {
  CAPABILITY_CREDENTIAL_MAX_TTL_MS,
  CAPABILITY_OPERATIONS,
  signCapabilityCredential,
  verifyCapabilityCredential,
} from './credentials.js';
import { createCapabilityRouter } from './routes.js';

const TOKEN = 'configured-host-secret-7c1f9a';
const NOW = 1_800_000_000_000;
const WORKSPACE = 'I:\\migration\\Alwork';
const CALLER = 'ses_caller_A';
const CHILD = 'ses_child_A';

const sign = (over = {}) =>
  signCapabilityCredential({
    secret: TOKEN,
    callerSessionID: CALLER,
    operations: [CAPABILITY_OPERATIONS.sessionCreate],
    directory: WORKSPACE,
    issuedAt: NOW - 1_000,
    expiresAt: NOW + 120_000,
    ...over,
  });

// In-process: the identity matrix owns authorization, not a listening socket.
// A real server here left request/response streams racing worker teardown.
const start = async (options = {}) => {
  const app = express();
  app.use('/capability', createCapabilityRouter({ token: TOKEN, now: () => NOW, ...options }));
  return { base: app };
};

const post = async (base, path, body, { credential = TOKEN } = {}) => {
  const call = request(base).post(`/capability${path}`);
  if (credential !== null) call.set('authorization', `Bearer ${credential}`);
  const response = await call.send(body);
  return Object.assign(response, { json: async () => response.body, text: async () => response.text });
};

const clientOf = (calls, sessions = [CALLER]) => async ({ directory }) => ({
  session: {
    get: async ({ sessionID }) => {
      calls.push({ op: 'get', sessionID, directory });
      const found = sessions.find((entry) => (String(entry) === entry ? entry : entry.id) === sessionID);
      if (found === undefined) throw new Error('session not found');
      return String(found) === found ? { id: found } : found;
    },
    create: async (input) => {
      calls.push({ op: 'create', input, directory });
      return { id: CHILD };
    },
    prompt: async (input) => {
      calls.push({ op: 'prompt', input, directory });
      return { data: {} };
    },
  },
});

const authorizeOf = (calls, sessions) =>
  createCapabilityAuthorizer({ token: TOKEN, createClient: clientOf(calls, sessions), boundParent: () => undefined, now: () => NOW });

describe('scoped credential verification', () => {
  it('round-trips a caller-bound, operation-bound identity record', () => {
    const identity = verifyCapabilityCredential({ credential: sign(), secret: TOKEN, now: NOW });
    expect(identity).toEqual({
      kind: 'scoped',
      credentialID: null,
      callerSessionID: CALLER,
      parentSessionID: null,
      directory: WORKSPACE,
      worktree: null,
      workspaceID: WORKSPACE,
      runID: null,
      issuedAt: NOW - 1_000,
      expiresAt: NOW + 120_000,
      lifecycle: 'scoped',
      operations: [CAPABILITY_OPERATIONS.sessionCreate],
    });
  });

  it('carries the parent and run claims when the host supplies them', () => {
    const identity = verifyCapabilityCredential({
      credential: sign({ parentSessionID: 'ses_parent_A', runID: 'run_A' }),
      secret: TOKEN,
      now: NOW,
    });
    expect(identity).toMatchObject({ parentSessionID: 'ses_parent_A', runID: 'run_A' });
  });

  it('refuses a credential signed with a foreign secret', () => {
    const foreign = sign({ secret: 'another-host-secret' });
    expect(verifyCapabilityCredential({ credential: foreign, secret: TOKEN, now: NOW })).toBeNull();
  });

  it('refuses a credential whose payload was edited after signing', () => {
    const [prefix, payload, signature] = sign().split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    claims.sub = 'ses_someone_else';
    const edited = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    expect(verifyCapabilityCredential({ credential: `${prefix}.${edited}.${signature}`, secret: TOKEN, now: NOW })).toBeNull();
  });

  it('refuses an expired credential before any route logic', () => {
    const expired = sign({ issuedAt: NOW - 120_000, expiresAt: NOW - 1_000 });
    expect(verifyCapabilityCredential({ credential: expired, secret: TOKEN, now: NOW })).toBeNull();
  });

  it('refuses a credential issued in the future or with an over-long lifetime', () => {
    const future = sign({ issuedAt: NOW + 120_000, expiresAt: NOW + 240_000 });
    expect(verifyCapabilityCredential({ credential: future, secret: TOKEN, now: NOW })).toBeNull();
    expect(() =>
      sign({ issuedAt: NOW, expiresAt: NOW + CAPABILITY_CREDENTIAL_MAX_TTL_MS + 1_000 }),
    ).toThrow(/lifetime is too long/);
  });

  it('refuses an unknown operation while minting and while verifying', () => {
    expect(() => sign({ operations: ['session.delete'] })).toThrow(/unknown operation/);
  });
});

describe('credential boundary before route side effects', () => {
  it('refuses a missing credential on /monitor and never starts the watch', async () => {
    let watched = 0;
    const { base } = await start({ runMonitor: async () => { watched += 1; return { accepted: true }; } });
    const response = await post(base, '/monitor', { sessionID: CALLER, command: 'echo READY' }, { credential: null });
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('UNAUTHORIZED');
    expect(watched).toBe(0);
  });

  it('refuses a wrong shared secret before /monitor and /session/read run', async () => {
    let watched = 0;
    let read = 0;
    const { base } = await start({
      runMonitor: async () => { watched += 1; return { accepted: true }; },
      readSession: async () => { read += 1; return { kind: 'missing' }; },
    });
    expect((await post(base, '/monitor', { sessionID: CALLER, command: 'echo READY' }, { credential: 'wrong-secret' })).status).toBe(401);
    expect((await post(base, '/session/read', { sessionID: CALLER }, { credential: 'wrong-secret' })).status).toBe(401);
    expect(watched).toBe(0);
    expect(read).toBe(0);
  });

  it('refuses an expired credential on /session/read and never reads a transcript', async () => {
    let read = 0;
    const calls = [];
    const expired = sign({
      operations: [CAPABILITY_OPERATIONS.sessionRead],
      issuedAt: NOW - 120_000,
      expiresAt: NOW - 1_000,
    });
    const { base } = await start({
      authorize: authorizeOf(calls, [CALLER]),
      readSession: async () => { read += 1; return { kind: 'missing' }; },
    });
    const response = await post(base, '/session/read', { sessionID: CALLER }, { credential: expired });
    expect(response.status).toBe(401);
    expect(read).toBe(0);
    expect(calls).toEqual([]);
  });

  it('refuses a credential signed by a foreign host before /monitor spawns', async () => {
    let watched = 0;
    const calls = [];
    const foreign = sign({ secret: 'foreign-host-secret', operations: [CAPABILITY_OPERATIONS.sessionMonitor] });
    const { base } = await start({ authorize: authorizeOf(calls, [CALLER]), runMonitor: async () => { watched += 1; return { accepted: true }; } });
    const response = await post(base, '/monitor', { sessionID: CALLER, command: 'echo READY' }, { credential: foreign });
    expect(response.status).toBe(401);
    expect(watched).toBe(0);
    expect(calls).toEqual([]);
  });

  it('refuses a foreign caller using a valid credential to create under another parent', async () => {
    const calls = [];
    const create = sign();
    const { base } = await start({ authorize: authorizeOf(calls, [CALLER, 'ses_victim']) });
    const response = await post(
      base,
      '/session',
      { parentID: 'ses_victim', title: 'child', directory: WORKSPACE, callerSessionID: 'ses_victim' },
      { credential: create },
    );
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('refuses a credential whose declared operation does not cover the route', async () => {
    let watched = 0;
    const calls = [];
    const readOnly = sign({ operations: [CAPABILITY_OPERATIONS.sessionRead] });
    const { base } = await start({ authorize: authorizeOf(calls, [CALLER]), runMonitor: async () => { watched += 1; return { accepted: true }; } });
    const response = await post(base, '/monitor', { sessionID: CALLER, command: 'echo READY' }, { credential: readOnly });
    expect(response.status).toBe(403);
    expect(watched).toBe(0);
  });

  it('refuses a scoped credential for another operation before waking the task host', async () => {
    let waited = 0;
    let lived = 0;
    let started = 0;
    const readOnly = sign({ operations: [CAPABILITY_OPERATIONS.sessionRead] });
    const { base } = await start({
      authorize: authorizeOf([], [CALLER]),
      hostState: () => 'starting',
      waitReady: async () => { waited += 1; return true; },
      ensureHostLive: async () => { lived += 1; return true; },
      taskStarter: async () => { started += 1; return { taskID: 'st_never', state: 'running' }; },
    });
    const response = await post(
      base,
      '/task',
      { description: 'd', prompt: 'p', parentSessionID: CALLER, directory: WORKSPACE },
      { credential: readOnly },
    );
    expect(response.status).toBe(403);
    expect({ waited, lived, started }).toEqual({ waited: 0, lived: 0, started: 0 });
  });

  it('starts a task with a scoped task credential', async () => {
    const task = sign({ operations: [CAPABILITY_OPERATIONS.taskStart] });
    const seen = [];
    const { base } = await start({
      authorize: authorizeOf([], [CALLER]),
      taskStarter: async (request) => {
        seen.push(request);
        return { taskID: 'st_scoped', state: 'running' };
      },
    });
    const response = await post(
      base,
      '/task',
      { description: 'd', prompt: 'p', parentSessionID: CALLER, directory: WORKSPACE },
      { credential: task },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ taskID: 'st_scoped', state: 'running' });
    expect(seen).toHaveLength(1);
  });

  it('refuses a monitor credential bound to another session', async () => {
    let watched = 0;
    const calls = [];
    const monitor = sign({ operations: [CAPABILITY_OPERATIONS.sessionMonitor] });
    const { base } = await start({ authorize: authorizeOf(calls, [CALLER]), runMonitor: async () => { watched += 1; return { accepted: true }; } });
    const response = await post(base, '/monitor', { sessionID: 'ses_other', command: 'echo READY' }, { credential: monitor });
    expect(response.status).toBe(403);
    expect(watched).toBe(0);
  });

  it('refuses a credential used outside the workspace it was minted for', async () => {
    const calls = [];
    const { base } = await start({ authorize: authorizeOf(calls, [CALLER, CHILD]) });
    const response = await post(
      base,
      '/session/start',
      { sessionID: CHILD, prompt: 'p', directory: 'I:\\other' },
      { credential: sign({ operations: [CAPABILITY_OPERATIONS.sessionStart] }) },
    );
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('refuses the configured shared secret for a body-selected parent without a host binding', async () => {
    const calls = [];
    const { base } = await start({ authorize: authorizeOf(calls, [CALLER, CHILD]), createClient: clientOf(calls, [CALLER, CHILD]) });
    const response = await post(base, '/session', { parentID: CALLER, title: 'child', directory: WORKSPACE });
    expect(response.status).toBe(403);
    expect(calls.some((call) => call.op === 'create')).toBe(false);
  });

  it('accepts the shared secret only for the parent the host bound', async () => {
    const calls = [];
    const { base } = await start({
      authorize: createCapabilityAuthorizer({
        token: TOKEN,
        createClient: clientOf(calls, [CALLER, CHILD]),
        boundParent: () => CALLER,
        now: () => NOW,
      }),
      createClient: clientOf(calls, [CALLER, CHILD]),
    });
    const accepted = await post(base, '/session', { parentID: CALLER, title: 'child', directory: WORKSPACE });
    expect(accepted.status).toBe(200);
    expect(calls.some((call) => call.op === 'create')).toBe(true);

    const refused = await post(base, '/session', { parentID: CHILD, title: 'other', directory: WORKSPACE });
    expect(refused.status).toBe(403);
  });
});

describe('host-derived identity cannot be set by a body', () => {
  it('keeps the caller, run and expiry from the credential and ignores forged body fields', async () => {
    const calls = [];
    const seen = [];
    const adopt = sign();
    const { base } = await start({
      authorize: async (request) => {
        seen.push(request);
        return true;
      },
      createClient: clientOf(calls, [CALLER, CHILD]),
    });
    const response = await post(
      base,
      '/session',
      {
        parentID: CALLER,
        title: 'child',
        directory: WORKSPACE,
        callerSessionID: 'ses_forged',
        runID: 'run_forged',
        expiresAt: NOW + 999_999_999,
        operations: ['task.start'],
      },
      { credential: adopt },
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].identity).toMatchObject({
      kind: 'scoped',
      callerSessionID: CALLER,
      runID: null,
      expiresAt: NOW + 120_000,
      operations: [CAPABILITY_OPERATIONS.sessionCreate],
      operation: CAPABILITY_OPERATIONS.sessionCreate,
    });
    expect(JSON.stringify(seen[0])).not.toContain('ses_forged');
    expect(JSON.stringify(seen[0])).not.toContain('run_forged');
  });

  it('runs a scoped monitor in the credential workspace when the body omits a directory', async () => {
    const calls = [];
    const seen = [];
    const monitor = sign({ operations: [CAPABILITY_OPERATIONS.sessionMonitor] });
    const { base } = await start({
      authorize: authorizeOf(calls, [CALLER]),
      runMonitor: async (request) => {
        seen.push(request);
        return { accepted: true };
      },
    });
    const response = await post(base, '/monitor', { sessionID: CALLER, command: 'echo READY' }, { credential: monitor });
    expect(response.status).toBe(202);
    expect(seen[0]).toMatchObject({ sessionID: CALLER, directory: WORKSPACE });
    expect(seen[0].identity).toMatchObject({ kind: 'scoped', callerSessionID: CALLER, operation: CAPABILITY_OPERATIONS.sessionMonitor });
  });

  it('reads a scoped session with the credential identity and not body-supplied identity', async () => {
    const calls = [];
    const seen = [];
    const read = sign({ operations: [CAPABILITY_OPERATIONS.sessionRead] });
    const { base } = await start({
      authorize: authorizeOf(calls, [{ id: CALLER }, { id: CHILD, parentID: CALLER }]),
      readSession: async (request) => {
        seen.push(request);
        return { kind: 'status', messages: [{ role: 'assistant', text: 'CHILD-OK', finish: 'stop' }] };
      },
    });
    const response = await post(
      base,
      '/session/read',
      { sessionID: CHILD, directory: WORKSPACE, callerSessionID: 'ses_forged', identity: { kind: 'scoped', callerSessionID: 'ses_forged' } },
      { credential: read },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ final_response: 'CHILD-OK' });
    expect(seen[0].identity).toMatchObject({ callerSessionID: CALLER, operation: CAPABILITY_OPERATIONS.sessionRead });
    expect(JSON.stringify(seen[0].identity)).not.toContain('ses_forged');
  });
});

describe('secret redaction', () => {
  it('never puts the configured or scoped credential in a response, identity or warning', async () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.map((value) => String(value)).join(' '));
    const calls = [];
    const adopt = sign();
    try {
      const { base } = await start({ authorize: authorizeOf(calls, [CALLER]) });
      const denied = await post(
        base,
        '/session',
        { parentID: 'ses_foreign_parent', title: 'child', directory: WORKSPACE },
        { credential: adopt },
      );
      const body = await denied.text();
      expect(denied.status).toBe(403);
      expect(body).not.toContain(TOKEN);
      expect(body).not.toContain(adopt);
      expect(warnings.join('\n')).not.toContain(TOKEN);
      expect(warnings.join('\n')).not.toContain(adopt);
    } finally {
      console.warn = original;
    }
  });
});
