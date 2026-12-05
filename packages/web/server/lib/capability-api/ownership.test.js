/**
 * ownership.test.js — the per-operation ownership matrix for the capability
 * surface.
 *
 * These tests use the real authenticator and authorizer, signed `cap1`
 * credentials, and a session graph with a parent, a sibling, an owned child, a
 * foreign run and a worktree. Every refusal asserts the injected side effect
 * did NOT run; a valid credential is not shell/read permission.
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createCapabilityAuthorizer } from './authorization.js';
import { CAPABILITY_OPERATIONS, signCapabilityCredential } from './credentials.js';
import { createCapabilityRouter } from './routes.js';

const TOKEN = 'ownership-host-secret-2d7c';
const NOW = 1_800_000_000_000;
const ANCHOR = 'I:\\migration\\Alwork';
const WORKTREE = 'I:\\migration\\Alwork\\.worktrees\\task-1';
const OTHER_WORKSPACE = 'I:\\migration\\Other';

const CALLER = 'ses_caller_A';
const BOUND = 'ses_bound_parent';
const SIBLING = 'ses_sibling_A';
const OWN_CHILD = 'ses_own_child_A';
const FOREIGN = 'ses_foreign_B';
const NEW_CHILD = 'ses_new_child_A';
const RUN = 'run_A';
const OTHER_RUN = 'run_B';

const run = (teamRunId) => ({ alcode: { workspaceRun: { teamRunId } } });

const records = {
  [CALLER]: {
    id: CALLER,
    parentID: BOUND,
    agent: 'sisyphus',
    model: { providerID: 'alcore', id: 'al-1-4' },
    metadata: run(RUN),
  },
  [BOUND]: { id: BOUND, metadata: run(RUN) },
  [SIBLING]: { id: SIBLING, parentID: BOUND, metadata: run(RUN) },
  [OWN_CHILD]: { id: OWN_CHILD, parentID: CALLER, metadata: run(RUN) },
  [FOREIGN]: { id: FOREIGN, metadata: run(OTHER_RUN) },
  [NEW_CHILD]: {
    id: NEW_CHILD,
    parentID: CALLER,
    agent: 'sisyphus',
    model: { providerID: 'alcore', id: 'al-1-4' },
    metadata: run(RUN),
  },
};

const credentialFor = ({ operations, ...over }) =>
  signCapabilityCredential({
    secret: TOKEN,
    callerSessionID: CALLER,
    operations,
    directory: ANCHOR,
    issuedAt: NOW - 1_000,
    expiresAt: NOW + 120_000,
    runID: RUN,
    parentSessionID: BOUND,
    ...over,
  });

const start = async (options = {}) => {
  const state = {
    created: 0,
    prompted: 0,
    read: 0,
    watched: 0,
    started: 0,
    output: 0,
    waited: 0,
    calls: [],
    monitor: undefined,
    task: undefined,
  };
  const getRecord = options.getRecord ?? ((sessionID) => records[sessionID]);
  const createClient = async ({ directory }) => ({
    session: {
      get: async ({ sessionID }) => {
        state.calls.push({ op: 'get', sessionID, directory });
        const record = getRecord(sessionID, directory);
        if (record === undefined) throw new Error('session not found');
        return record;
      },
      create: async (input) => {
        state.created += 1;
        state.calls.push({ op: 'create', input, directory });
        return options.created ?? { id: NEW_CHILD };
      },
      prompt: async (input) => {
        state.prompted += 1;
        state.calls.push({ op: 'prompt', input, directory });
        return { data: {} };
      },
    },
  });
  const authorize = createCapabilityAuthorizer({
    token: TOKEN,
    createClient,
    boundParent: () => options.boundParent,
    now: () => NOW,
    allowParentRead: options.allowParentRead,
  });
  const app = express();
  app.use(
    '/capability',
    createCapabilityRouter({
      token: TOKEN,
      now: () => NOW,
      authorize,
      createClient,
      allowedAgents: options.allowedAgents,
      readSession: async () => {
        state.read += 1;
        return { kind: 'status', messages: [{ role: 'assistant', text: 'CHILD-OK', finish: 'stop' }] };
      },
      runMonitor: async (request) => {
        state.watched += 1;
        state.monitor = request;
        return { accepted: true };
      },
      taskStarter: async (request) => {
        state.started += 1;
        state.task = request;
        return { taskID: 'task_1', state: 'running' };
      },
      taskOutput: async (request) => {
        state.output += 1;
        return { taskID: request.taskID, output: { text: 'TASK-OK' } };
      },
      hostState: options.hostState,
      waitReady: options.waitReady,
    }),
  );
  const served = {
    base: app,
    state,
    // In-process: the matrix owns route behavior, not a listening socket. A
    // real server here raced Vitest worker teardown on Windows.
  };
  return served;
};

const post = async (base, path, body, credential) => {
  const response = await request(base)
    .post(`/capability${path}`)
    .set('authorization', `Bearer ${credential}`)
    .send(body);
  return Object.assign(response, { json: async () => response.body });
};

describe('create ownership', () => {
  it('creates its own child and reports the applied agent and model', async () => {
    const { base, state } = await start();
    const response = await post(
      base,
      '/session',
      { parentID: CALLER, title: 'child', directory: ANCHOR },
      credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionCreate] }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sessionID: NEW_CHILD,
      parentID: CALLER,
      agent: 'sisyphus',
      model: { providerID: 'alcore', id: 'al-1-4' },
    });
    expect(state.created).toBe(1);
  });

  it('refuses a parent, a sibling and an unrelated session before create', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionCreate] });
    for (const parentID of [BOUND, SIBLING, FOREIGN]) {
      const response = await post(base, '/session', { parentID, title: 'child', directory: ANCHOR }, credential);
      expect(response.status).toBe(403);
      expect((await response.json()).error).toBe('FORBIDDEN');
    }
    expect(state.created).toBe(0);
  });

  it('refuses a definition outside the allowlist before create', async () => {
    const { base, state } = await start({ allowedAgents: ['explore'] });
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionCreate] });
    const explicit = await post(
      base,
      '/session',
      { parentID: CALLER, title: 'child', directory: ANCHOR, agent: 'sisyphus' },
      credential,
    );
    expect(explicit.status).toBe(403);
    expect((await explicit.json()).error).toBe('AGENT_NOT_ALLOWED');
    // No agent argument: the parent's sisyphus is inherited and must still pass policy.
    const inherited = await post(base, '/session', { parentID: CALLER, title: 'child', directory: ANCHOR }, credential);
    expect(inherited.status).toBe(403);
    expect((await inherited.json()).error).toBe('AGENT_NOT_ALLOWED');
    expect(state.created).toBe(0);
  });

  it('refuses a credential whose run does not match the parent record before create', async () => {
    const { base, state } = await start();
    const response = await post(
      base,
      '/session',
      { parentID: CALLER, title: 'child', directory: ANCHOR },
      credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionCreate], runID: OTHER_RUN }),
    );
    expect(response.status).toBe(403);
    expect((await response.json()).reason).toBe('RUN_MISMATCH');
    expect(state.created).toBe(0);
  });

  it('fails when the engine reports a different agent than the one requested', async () => {
    const { base, state } = await start({
      getRecord: (sessionID) => (sessionID === NEW_CHILD ? { ...records[NEW_CHILD], agent: 'explore' } : records[sessionID]),
    });
    const response = await post(
      base,
      '/session',
      { parentID: CALLER, title: 'child', directory: ANCHOR },
      credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionCreate] }),
    );
    expect(response.status).toBe(502);
    expect((await response.json()).error).toBe('AGENT_NOT_APPLIED');
    expect(state.prompted).toBe(0);
  });

  it('fails when the engine reports a different model than the one requested', async () => {
    const { base } = await start({
      getRecord: (sessionID) =>
        sessionID === NEW_CHILD ? { ...records[NEW_CHILD], model: { providerID: 'alcore', id: 'other' } } : records[sessionID],
    });
    const response = await post(
      base,
      '/session',
      { parentID: CALLER, title: 'child', directory: ANCHOR },
      credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionCreate] }),
    );
    expect(response.status).toBe(502);
    expect((await response.json()).error).toBe('MODEL_NOT_APPLIED');
  });

  it('fails when the applied selection cannot be read back', async () => {
    const { base, state } = await start({
      getRecord: (sessionID) => (sessionID === NEW_CHILD ? undefined : records[sessionID]),
    });
    const response = await post(
      base,
      '/session',
      { parentID: CALLER, title: 'child', directory: ANCHOR },
      credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionCreate] }),
    );
    expect(response.status).toBe(502);
    expect((await response.json()).error).toBe('SESSION_READBACK_FAILED');
    expect(state.created).toBe(1);
    expect(state.prompted).toBe(0);
  });

  it('authorizes a worktree child against the anchor parent and creates in the worktree', async () => {
    // The parent lives in the anchor; a lookup confined to the worktree misses it.
    const { base, state } = await start({
      getRecord: (sessionID, directory) =>
        directory === WORKTREE && sessionID === CALLER ? undefined : records[sessionID],
    });
    const credential = credentialFor({
      operations: [CAPABILITY_OPERATIONS.sessionCreate],
      directory: ANCHOR,
      worktree: WORKTREE,
    });
    const response = await post(base, '/session', { parentID: CALLER, title: 'child', directory: WORKTREE }, credential);
    expect(response.status).toBe(200);
    const created = state.calls.find((call) => call.op === 'create');
    expect(created?.directory).toBe(WORKTREE);
    expect(created?.input.location.directory).toBe(WORKTREE);
  });

  it('fails worktree_parent_unresolved before create when the parent cannot be resolved', async () => {
    const { base, state } = await start({
      getRecord: (sessionID) => (sessionID === CALLER ? undefined : records[sessionID]),
    });
    const credential = credentialFor({
      operations: [CAPABILITY_OPERATIONS.sessionCreate],
      directory: ANCHOR,
      worktree: WORKTREE,
    });
    const response = await post(base, '/session', { parentID: CALLER, title: 'child', directory: WORKTREE }, credential);
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error).toBe('WORKTREE_PARENT_UNRESOLVED');
    expect(body.code).toBe('worktree_parent_unresolved');
    expect(state.created).toBe(0);
  });
});

describe('read ownership', () => {
  it('reads its own session and its own child', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionRead] });
    for (const sessionID of [CALLER, OWN_CHILD]) {
      const response = await post(base, '/session/read', { sessionID }, credential);
      expect(response.status).toBe(200);
      expect((await response.json()).final_response).toBe('CHILD-OK');
    }
    expect(state.read).toBe(2);
  });

  it('refuses the parent transcript, a sibling and a cross-run session without reading', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionRead] });
    const cases = [
      [BOUND, 'PARENT_TRANSCRIPT_FORBIDDEN'],
      [SIBLING, 'SIBLING_SESSION'],
      [FOREIGN, 'RUN_MISMATCH'],
    ];
    for (const [sessionID, reason] of cases) {
      const response = await post(base, '/session/read', { sessionID }, credential);
      expect(response.status).toBe(403);
      expect((await response.json()).reason).toBe(reason);
    }
    expect(state.read).toBe(0);
  });

  it('allows the parent transcript only when the operation explicitly allows it', async () => {
    const { base, state } = await start({ allowParentRead: true });
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionRead] });
    const response = await post(base, '/session/read', { sessionID: BOUND }, credential);
    expect(response.status).toBe(200);
    expect(state.read).toBe(1);
  });
});

describe('prompt ownership', () => {
  it('prompts its own child and the bound parent, but not a sibling or an unrelated session', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionStart] });
    for (const sessionID of [OWN_CHILD, BOUND]) {
      const response = await post(base, '/session/start', { sessionID, prompt: 'go', directory: ANCHOR }, credential);
      expect(response.status).toBe(200);
    }
    expect(state.prompted).toBe(2);
    for (const sessionID of [SIBLING, FOREIGN]) {
      const response = await post(base, '/session/start', { sessionID, prompt: 'go', directory: ANCHOR }, credential);
      expect(response.status).toBe(403);
    }
    expect(state.prompted).toBe(2);
  });
});

describe('monitor ownership and command controls', () => {
  it('watches only its own session and refuses before spawning', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionMonitor] });
    const own = await post(base, '/monitor', { sessionID: CALLER, command: 'echo READY' }, credential);
    expect(own.status).toBe(202);
    expect(state.watched).toBe(1);
    for (const sessionID of [SIBLING, FOREIGN, BOUND]) {
      const response = await post(base, '/monitor', { sessionID, command: 'echo READY' }, credential);
      expect(response.status).toBe(403);
    }
    expect(state.watched).toBe(1);
  });

  it('refuses a directory outside the credential workspace before spawning', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionMonitor] });
    const response = await post(
      base,
      '/monitor',
      { sessionID: CALLER, command: 'echo READY', directory: OTHER_WORKSPACE },
      credential,
    );
    expect(response.status).toBe(403);
    expect(state.watched).toBe(0);
  });

  it('refuses a relative cwd, a NUL command and an invalid filter before spawning', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.sessionMonitor] });
    const relative = await post(base, '/monitor', { sessionID: CALLER, command: 'echo READY', directory: 'relative' }, credential);
    expect(relative.status).toBe(403);
    const nul = await post(base, '/monitor', { sessionID: CALLER, command: 'echo\u0000READY' }, credential);
    expect(nul.status).toBe(400);
    expect((await nul.json()).error).toBe('INVALID_COMMAND');
    const filter = await post(base, '/monitor', { sessionID: CALLER, command: 'echo READY', filter: '(' }, credential);
    expect(filter.status).toBe(400);
    expect(state.watched).toBe(0);
  });

  it('runs a watch in the credential worktree when it names that directory', async () => {
    const { base, state } = await start();
    const credential = credentialFor({
      operations: [CAPABILITY_OPERATIONS.sessionMonitor],
      directory: ANCHOR,
      worktree: WORKTREE,
    });
    const response = await post(base, '/monitor', { sessionID: CALLER, command: 'echo READY', directory: WORKTREE }, credential);
    expect(response.status).toBe(202);
    expect(state.monitor?.directory).toBe(WORKTREE);
  });
});

describe('task ownership', () => {
  it('starts a task under the caller and refuses a foreign parent before waking the host', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.taskStart] });
    const own = await post(
      base,
      '/task',
      { description: 'd', prompt: 'p', parentSessionID: CALLER, directory: ANCHOR },
      credential,
    );
    expect(own.status).toBe(200);
    expect(state.started).toBe(1);
    const foreign = await post(
      base,
      '/task',
      { description: 'd', prompt: 'p', parentSessionID: FOREIGN, directory: ANCHOR },
      credential,
    );
    expect(foreign.status).toBe(403);
    expect(state.started).toBe(1);
    expect(state.waited).toBe(0);
  });

  it('refuses a body-supplied run id that differs from the credential run before waking the host', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.taskStart] });
    const response = await post(
      base,
      '/task',
      { description: 'd', prompt: 'p', parentSessionID: CALLER, directory: ANCHOR, runID: OTHER_RUN },
      credential,
    );
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('RUN_MISMATCH');
    expect(state.started).toBe(0);
    expect(state.waited).toBe(0);
  });

  it('keeps a body-supplied caller id out of the task the host receives', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.taskStart] });
    const response = await post(
      base,
      '/task',
      { description: 'd', prompt: 'p', parentSessionID: CALLER, directory: ANCHOR, callerSessionID: FOREIGN },
      credential,
    );
    expect(response.status).toBe(200);
    expect(state.task?.parentSessionID).toBe(CALLER);
    expect(state.task?.callerSessionID).toBeUndefined();
  });

  it('reads task output only under an owned parent', async () => {
    const { base, state } = await start();
    const credential = credentialFor({ operations: [CAPABILITY_OPERATIONS.taskRead] });
    const own = await post(base, '/task/output', { taskID: 'task_1', parentSessionID: CALLER }, credential);
    expect(own.status).toBe(200);
    expect(state.output).toBe(1);
    const foreign = await post(base, '/task/output', { taskID: 'task_1', parentSessionID: FOREIGN }, credential);
    expect(foreign.status).toBe(403);
    expect(state.output).toBe(1);
  });
});

describe('shared-secret fail-closed', () => {
  it('refuses session reads for the operator secret without a host binding', async () => {
    const { base, state } = await start();
    const existing = await post(base, '/session/read', { sessionID: OWN_CHILD }, TOKEN);
    expect(existing.status).toBe(403);
    expect(state.read).toBe(0);
  });

  it('refuses task starts for the operator secret without a host binding', async () => {
    const { base, state } = await start();
    const response = await post(base, '/task', { description: 'd', prompt: 'p', parentSessionID: OWN_CHILD, directory: ANCHOR }, TOKEN);
    expect(response.status).toBe(403);
    expect(state.started).toBe(0);
  });

  it('keeps the operator secret usable for the host-bound parent only', async () => {
    const { base, state } = await start({ boundParent: OWN_CHILD });
    const read = await post(base, '/session/read', { sessionID: OWN_CHILD }, TOKEN);
    expect(read.status).toBe(200);
    expect(state.read).toBe(1);
    const task = await post(base, '/task', { description: 'd', prompt: 'p', parentSessionID: OWN_CHILD, directory: ANCHOR }, TOKEN);
    expect(task.status).toBe(200);
    expect(state.started).toBe(1);
    const foreign = await post(base, '/session/read', { sessionID: FOREIGN }, TOKEN);
    expect(foreign.status).toBe(403);
    const mixed = await post(base, '/session/read', { parentSessionID: OWN_CHILD, sessionID: FOREIGN }, TOKEN);
    expect(mixed.status).toBe(403);
    expect(state.read).toBe(1);
  });
});
