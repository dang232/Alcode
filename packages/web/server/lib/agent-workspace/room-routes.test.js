import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, test } from 'vitest';

import { registerWorkspaceStartRoutes } from './runs-routes.js';

const roots = [];
const makeApp = () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-room-routes-'));
  roots.push(stateDir);
  const prompts = [];
  const broadcasts = [];
  const app = express();
  registerWorkspaceStartRoutes(app, {
    readSettings: async () => ({}),
    resolveWorkspaceDirectory: async () => ({ directory: '/repo' }),
    getController: async () => ({ start: async () => ({}) }),
    createAnchorSession: async () => ({ sessionId: 'ses_1' }),
    stateDir,
    promptSession: async ({ sessionId, text, delivery, directory }) => {
      prompts.push({ sessionId, text, delivery, directory });
    },
    broadcastRoomEntry: (teamRunId, entry) => {
      broadcasts.push({ teamRunId, entry });
    },
  });
  app.locals.prompts = prompts;
  app.locals.broadcasts = broadcasts;
  app.locals.stateDir = stateDir;
  return app;
};

const seedRoster = (stateDir) => {
  const file = path.join(stateDir, 'teams', 'runtime', RUN, 'state.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    leadSessionId: 'ses_lead',
    members: [
      { name: 'architect', sessionId: 'ses_arch', status: 'running' },
      { name: 'tester', sessionId: 'ses_test', status: 'idle' },
    ],
  }));
};

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const RUN = '11111111-1111-4111-8111-111111111111';
const message = (overrides = {}) => ({
  messageId: 'm1',
  authorKind: 'user',
  authorName: 'you',
  text: 'hi team',
  at: 1,
  ...overrides,
});

describe('workspace room routes', () => {
  test('an empty room answers with an empty thread', async () => {
    const response = await request(makeApp()).get(`/api/agent-workspace/runs/${RUN}/room`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ teamRunId: RUN, entries: [] });
  });

  test('a posted message is stored once even when the client retries', async () => {
    const app = makeApp();
    const first = await request(app).post(`/api/agent-workspace/runs/${RUN}/room`).send(message());
    expect(first.status).toBe(201);
    expect(first.body.duplicate).toBe(false);
    const retry = await request(app).post(`/api/agent-workspace/runs/${RUN}/room`).send(message());
    expect(retry.status).toBe(200);
    expect(retry.body.duplicate).toBe(true);
    const read = await request(app).get(`/api/agent-workspace/runs/${RUN}/room`);
    expect(read.body.entries).toHaveLength(1);
  });

  test('an invalid entry is refused and nothing is stored', async () => {
    const app = makeApp();
    const response = await request(app)
      .post(`/api/agent-workspace/runs/${RUN}/room`)
      .send(message({ text: '   ' }));
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('workspace_room_invalid_entry');
    const read = await request(app).get(`/api/agent-workspace/runs/${RUN}/room`);
    expect(read.body.entries).toEqual([]);
  });

  test('a posted line is delivered to every participant, steering the busy ones', async () => {
    const app = makeApp();
    seedRoster(app.locals.stateDir);
    const response = await request(app).post(`/api/agent-workspace/runs/${RUN}/room`).send(message());
    expect(response.status).toBe(201);
    expect(app.locals.prompts.map((row) => [row.sessionId, row.delivery])).toEqual([
      ['ses_lead', 'steer'],
      ['ses_arch', 'steer'],
      ['ses_test', 'queue'],
    ]);
    // The delivery carries the room digest, not a bare echo of the line.
    expect(app.locals.prompts[0].text).toContain('Room transcript:');
    expect(app.locals.prompts[0].text).toContain('[owner] hi team');
    expect(app.locals.prompts[0].text).toContain('action room.post');
    expect(response.body.delivery.map((row) => row.delivered)).toEqual([true, true, true]);
  });

  test('a retried post does not deliver twice', async () => {
    const app = makeApp();
    seedRoster(app.locals.stateDir);
    await request(app).post(`/api/agent-workspace/runs/${RUN}/room`).send(message());
    const first = app.locals.prompts.length;
    const retry = await request(app).post(`/api/agent-workspace/runs/${RUN}/room`).send(message());
    expect(retry.status).toBe(200);
    expect(app.locals.prompts.length).toBe(first);
    expect(app.locals.broadcasts).toHaveLength(1);
  });

  test('a wake carries the run directory only when the post names one', async () => {
    const app = makeApp();
    seedRoster(app.locals.stateDir);
    await request(app)
      .post(`/api/agent-workspace/runs/${RUN}/room`)
      .send({ ...message({ messageId: 'dir-1' }), directory: '/repo' });
    await request(app)
      .post(`/api/agent-workspace/runs/${RUN}/room`)
      .send(message({ messageId: 'dir-2' }));
    expect(app.locals.prompts.filter((row) => row.directory === '/repo')).toHaveLength(3);
    expect(app.locals.prompts.filter((row) => row.directory === undefined)).toHaveLength(3);
  });

  test('a stored line is announced on the global socket exactly once', async () => {
    const app = makeApp();
    seedRoster(app.locals.stateDir);
    await request(app).post(`/api/agent-workspace/runs/${RUN}/room`).send(message());
    expect(app.locals.broadcasts).toEqual([
      { teamRunId: RUN, entry: expect.objectContaining({ messageId: 'm1', text: 'hi team' }) },
    ]);
  });

  test('the limit keeps the newest entries', async () => {
    const app = makeApp();
    for (const index of [1, 2, 3]) {
      await request(app)
        .post(`/api/agent-workspace/runs/${RUN}/room`)
        .send(message({ messageId: `m${index}`, text: `t${index}`, at: index }));
    }
    const read = await request(app).get(`/api/agent-workspace/runs/${RUN}/room?limit=2`);
    expect(read.body.entries.map((entry) => entry.messageId)).toEqual(['m2', 'm3']);
  });

  test('the first panel fetch of an agent line is receipted once', async () => {
    const app = makeApp();
    seedRoster(app.locals.stateDir);
    await request(app)
      .post(`/api/agent-workspace/runs/${RUN}/room`)
      .send(message({ messageId: 'a1', authorKind: 'agent', authorName: 'architect', text: 'found it' }));
    await request(app).get(`/api/agent-workspace/runs/${RUN}/room`);
    await request(app).get(`/api/agent-workspace/runs/${RUN}/room`);
    const lines = fs.readFileSync(path.join(app.locals.stateDir, 'room-read.log'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ teamRunId: RUN, messageId: 'a1', author: 'architect' });
  });

  test('a live frame merged by a panel is acknowledged exactly once', async () => {
    const app = makeApp();
    const first = await request(app)
      .post(`/api/agent-workspace/runs/${RUN}/room/ack`)
      .send({ messageId: 'live-1' });
    const retry = await request(app)
      .post(`/api/agent-workspace/runs/${RUN}/room/ack`)
      .send({ messageId: 'live-1' });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ ok: true, duplicate: false });
    expect(retry.body).toEqual({ ok: true, duplicate: true });
    const lines = fs
      .readFileSync(path.join(app.locals.stateDir, 'room-live.log'), 'utf8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ teamRunId: RUN, messageId: 'live-1' });
    const missing = await request(app)
      .post(`/api/agent-workspace/runs/${RUN}/room/ack`)
      .send({ messageId: '   ' });
    expect(missing.status).toBe(400);
  });
});
