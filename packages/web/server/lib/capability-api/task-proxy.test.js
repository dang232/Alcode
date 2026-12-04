import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createTaskHostProxy } from './task-proxy.js';
import { CAPABILITY_MOUNT_PATH, registerCapabilityRoutes } from './index.js';

const TOKEN = 'configured-secret';
const BODY = { description: 'audit', prompt: 'do it', parentSessionID: 'ses_parent_1', directory: '/workspace' };

/**
 * The upstream is a `fetchImpl`, not a listening server: the proxy contract is
 * request/response shaping, and a second real socket per test only added
 * teardown races to the Vitest worker.
 */
const stubHost = (handler) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
    const { status = 200, payload } = handler();
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        if (payload === undefined) throw new Error('not json');
        return payload;
      },
    };
  };
  return { url: 'http://task-host.invalid', calls, fetchImpl };
};

const jsonHost = (payload) => stubHost(() => ({ payload }));
const failingHost = (status) => stubHost(() => ({ status }));

const existingSessionClient = async () => ({ session: { get: async ({ sessionID }) => ({ id: sessionID }) } });

const listeningApp = async (taskStarter) => {
  const app = express();
  registerCapabilityRoutes(app, { token: TOKEN, createClient: existingSessionClient, taskStarter, boundParent: 'ses_parent_1' });
  return app;
};

const postTask = async (base) => {
  const response = await request(base)
    .post(`${CAPABILITY_MOUNT_PATH}/task`)
    .set('authorization', `Bearer ${TOKEN}`)
    .send(BODY);
  return Object.assign(response, { json: async () => response.body });
};

describe('task host proxy', () => {
  it('forwards the authenticated parent verbatim and returns the host task', async () => {
    const host = jsonHost({ taskID: 'task_host_1', state: 'accepted' });
    const starter = createTaskHostProxy({ url: host.url, token: 'host-secret', fetchImpl: host.fetchImpl });
    expect(await starter(BODY)).toEqual({ taskID: 'task_host_1', state: 'accepted' });
    expect(host.calls[0].url).toBe('http://task-host.invalid/capability/task');
    expect(host.calls[0].authorization).toBe('Bearer host-secret');
    expect(host.calls[0].body.parentSessionID).toBe('ses_parent_1');
  });

  it('refuses an unconfigured host', async () => {
    await expect(createTaskHostProxy({})(BODY)).rejects.toThrow(/TASK_MANAGER_UNAVAILABLE/);
  });

  it('refuses when the host is unreachable', async () => {
    const starter = createTaskHostProxy({ url: 'http://127.0.0.1:1', token: 't' });
    await expect(starter(BODY)).rejects.toThrow(/TASK_MANAGER_UNAVAILABLE/);
  });

  it('refuses a host error status and a body without a task id', async () => {
    // A host that answers with its own error code is reported as such: the caller must be able to tell a refusal from
    // an outage. A 200 body that carries no task id is still an unavailable manager.
    const failing = failingHost(500);
    await expect(createTaskHostProxy({ url: failing.url, token: 't', fetchImpl: failing.fetchImpl })(BODY)).rejects.toThrow(/TASK_HOST_500/);
    const empty = jsonHost({ state: 'accepted' });
    await expect(createTaskHostProxy({ url: empty.url, token: 't', fetchImpl: empty.fetchImpl })(BODY)).rejects.toThrow(/TASK_MANAGER_UNAVAILABLE/);
  });

  it('returns the host task through the real express route', async () => {
    const host = jsonHost({ taskID: 'task_host_2', state: 'running' });
    const base = await listeningApp(createTaskHostProxy({ url: host.url, token: 'host-secret', fetchImpl: host.fetchImpl }));
    const response = await postTask(base);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ taskID: 'task_host_2', state: 'running' });
    expect(host.calls[0].body.parentSessionID).toBe('ses_parent_1');
  });

  it('answers the exact 503 body when the host is down', async () => {
    const base = await listeningApp(createTaskHostProxy({ url: 'http://127.0.0.1:1', token: 't' }));
    const response = await postTask(base);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'TASK_MANAGER_UNAVAILABLE',
      reason: 'no-manager',
      message: 'This server process hosts no canonical senpi-task manager, so no task was started.',
    });
  });
});
describe('host-bound parent', () => {
  it('uses the supervisor session as the parent and keeps the caller id out of it', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => { seen.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ taskID: 'task_1', state: 'accepted' }) }; };
    const starter = createTaskHostProxy({ url: 'http://127.0.0.1:1', token: 'host-secret', parentSessionID: 'ses_host_root', fetchImpl });
    await starter({ description: 'd', prompt: 'p', parentSessionID: 'ses_caller_unknown' });
    expect(seen[0].parentSessionID).toBe('ses_host_root');
  });

  it('keeps the caller parent when the supervisor bound none', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => { seen.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ taskID: 'task_1', state: 'accepted' }) }; };
    const starter = createTaskHostProxy({ url: 'http://127.0.0.1:1', token: 'host-secret', fetchImpl });
    await starter({ description: 'd', prompt: 'p', parentSessionID: 'ses_caller' });
    expect(seen[0].parentSessionID).toBe('ses_caller');
  });
});

