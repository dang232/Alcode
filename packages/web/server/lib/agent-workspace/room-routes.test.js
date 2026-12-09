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
  const app = express();
  registerWorkspaceStartRoutes(app, {
    readSettings: async () => ({}),
    resolveWorkspaceDirectory: async () => ({ directory: '/repo' }),
    getController: async () => ({ start: async () => ({}) }),
    createAnchorSession: async () => ({ sessionId: 'ses_1' }),
    stateDir,
  });
  return app;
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
});
