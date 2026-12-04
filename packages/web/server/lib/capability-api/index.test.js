import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { CAPABILITY_OPERATIONS, signCapabilityCredential } from './credentials.js';
import { registerCapabilityRoutes } from './index.js';

/**
 * SuperTest drives the express app in-process. The capability tests do not own
 * the network transport, and a real `listen`/`fetch` pair here leaves the
 * request and response sockets racing the worker teardown: a refusal happens
 * before `express.json` reads the body, so the request stream and the unread
 * response stream can outlive the test and take the Vitest worker down with
 * them. The in-process harness removes that lifecycle entirely.
 */
const appWith = (options) => {
  const app = express();
  const mounted = registerCapabilityRoutes(app, options);
  return { app, mounted };
};

const post = (app, path) => request(app).post(path);

describe('capability surface mounting', () => {
  it('mounts with a token resolver and answers 401 instead of 404 without a bearer', async () => {
    const { app, mounted } = appWith({
      token: () => 'resolved-token',
      createClient: async () => ({ session: { get: async () => ({ data: { id: 'ses_parent_1' } }) } }),
      taskStarter: async () => ({ taskID: 'st_1', state: 'accepted' }),
    });

    const response = await post(app, '/capability/task').send({
      description: 'd',
      prompt: 'p',
      parentSessionID: 'ses_parent_1',
    });

    expect(mounted).toBe(true);
    expect(response.status).toBe(401);
    expect(response.text).not.toContain('resolved-token');
  });

  it('does not mount at all without a token, which is what made every route answer 404', async () => {
    const { app, mounted } = appWith({ createClient: async () => ({}) });

    const response = await post(app, '/capability/task').send({});

    expect(mounted).toBe(false);
    expect(response.status).toBe(404);
  });

  it('accepts a caller-bound scoped credential through the composition boundary', async () => {
    const calls = [];
    const { app, mounted } = appWith({
      token: () => 'resolved-token',
      createClient: async ({ directory }) => ({
        session: {
          get: async ({ sessionID }) => ({ id: sessionID }),
          create: async (input) => {
            calls.push({ input, directory });
            return { id: 'ses_child_scoped' };
          },
        },
      }),
    });

    const credential = signCapabilityCredential({
      secret: 'resolved-token',
      callerSessionID: 'ses_parent_1',
      operations: [CAPABILITY_OPERATIONS.sessionCreate],
      directory: '/workspace',
    });
    const response = await post(app, '/capability/session')
      .set('authorization', `Bearer ${credential}`)
      .send({ parentID: 'ses_parent_1', title: 'child', directory: '/workspace' });

    expect(mounted).toBe(true);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ sessionID: 'ses_child_scoped', parentID: 'ses_parent_1' });
    expect(calls).toHaveLength(1);
  });
});

describe('allowlist at the composition boundary', () => {
  it('enforces the allowlist through registerCapabilityRoutes, not only the router', async () => {
    const { app, mounted } = appWith({
      token: () => 'resolved-token',
      allowedAgents: ['explore'],
      createClient: async () => ({ session: { get: async () => ({ data: { id: 'ses_parent_1' } }) } }),
      taskStarter: async () => ({ taskID: 'st_1', state: 'accepted' }),
    });

    const response = await post(app, '/capability/task')
      .set('authorization', 'Bearer resolved-token')
      .send({ description: 'd', prompt: 'p', parentSessionID: 'ses_parent_1', agent: 'sisyphus' });

    expect(mounted).toBe(true);
    expect(response.status).toBe(403);
    expect(response.body.error).toBe('AGENT_NOT_ALLOWED');
  });

  it('refuses every named agent when the set list is empty', async () => {
    const started = [];
    const { app, mounted } = appWith({
      token: () => 'resolved-token',
      allowedAgents: [],
      createClient: async () => ({ session: { get: async () => ({ data: { id: 'ses_parent_1' } }) } }),
      taskStarter: async () => {
        started.push('task');
        return { taskID: 'st_1', state: 'accepted' };
      },
    });

    for (const agent of ['explore', 'librarian']) {
      const response = await post(app, '/capability/task')
        .set('authorization', 'Bearer resolved-token')
        .send({ description: 'd', prompt: 'p', parentSessionID: 'ses_parent_1', agent });

      expect(response.status).toBe(403);
      expect(response.body.error).toBe('AGENT_NOT_ALLOWED');
    }
    expect(mounted).toBe(true);
    expect(started).toEqual([]);
  });
});
