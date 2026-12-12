import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-conversational-intent-'));
process.env.OPENCODE_CONFIG_DIR = path.join(root, 'opencode');
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
delete process.env.OPENCODE_CONFIG;

const {
  AUTO_SELECTION_ERROR_CODES,
  WORKSPACE_CONTROLLER_ERROR_CODES,
  createWorkspaceController,
  selectWorkspaceTeam,
} = await import('./controller.js');

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.OPENCODE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
});

const NOW = 1_800_000_000_000;

const explodingDeps = (calls) => ({
  teamRegistry: {
    resolveRunTeam: async () => {
      calls.registry += 1;
      throw new Error('the team registry must not be touched for conversational input');
    },
  },
  agentLibrary: {
    listDefinitions: async () => {
      calls.library += 1;
      throw new Error('the agent library must not be touched for conversational input');
    },
  },
  aiHr: {
    search: async () => {
      calls.aiHr += 1;
      return { decision: 'gap', reason: 'missing_coverage' };
    },
  },
});

function fakeEngine() {
  const records = new Map();
  const creates = [];
  let counter = 0;

  const openCodeSessionClient = async ({ directory }) => ({
    session: {
      create: async (input) => {
        counter += 1;
        const id = `ses_${counter}`;
        creates.push({ id, input, directory });
        records.set(id, {
          id,
          parentID: input.parentID,
          agent: input.agent,
          model: input.model,
          metadata: {},
          history: [],
        });
        return { id };
      },
      get: async ({ sessionID }) => {
        const record = records.get(sessionID);
        if (record === undefined) throw new Error(`session ${sessionID} not found`);
        return record;
      },
      prompt: async () => ({ data: {} }),
      update: async ({ sessionID, metadata }) => {
        const record = records.get(sessionID);
        record.metadata = metadata;
        return record;
      },
      interrupt: async () => ({ interrupted: true }),
    },
    message: {
      list: async ({ sessionID }) => ({ data: records.get(sessionID)?.history ?? [] }),
    },
  });

  return { openCodeSessionClient, hostClient: {}, creates, records };
}

describe('conversational intent routing', () => {
  it.each(['hi', 'hello', 'how are you?', 'smoke test'])(
    'rejects %j before touching packs, the library or AI HR',
    async (objective) => {
      const calls = { registry: 0, library: 0, aiHr: 0 };
      const failure = await selectWorkspaceTeam({
        goal: { objective },
        ...explodingDeps(calls),
        now: () => NOW,
      }).then(
        () => { throw new Error('conversational input must not select a team'); },
        (error) => error,
      );
      expect(failure.code).toBe(AUTO_SELECTION_ERROR_CODES.conversational);
      expect(calls).toEqual({ registry: 0, library: 0, aiHr: 0 });
    },
  );

  it('keeps business goals on the strict selection path', async () => {
    const calls = { registry: 0, library: 0, aiHr: 0 };
    const failure = await selectWorkspaceTeam({
      goal: { objective: 'hi, build me an api' },
      ...explodingDeps(calls),
      now: () => NOW,
    }).then(
      () => { throw new Error('a business goal must still select or fail strictly'); },
      (error) => error,
    );
    expect(failure.code).toBe(AUTO_SELECTION_ERROR_CODES.packUnavailable);
    expect(calls.registry).toBe(1);
    expect(calls.aiHr).toBe(0);
  });

  it('answers conversational input without creating a session', async () => {
    const directory = fs.mkdtempSync(path.join(root, 'case-'));
    const projectDirectory = path.join(directory, 'project');
    fs.mkdirSync(projectDirectory, { recursive: true });
    const calls = { registry: 0, planner: 0, aiHr: 0 };
    const fake = fakeEngine();
    fake.records.set('ses_anchor', {
      id: 'ses_anchor',
      agent: 'anchor',
      model: { providerID: 'test', id: 'anchor-model' },
      metadata: {},
      history: [],
    });
    const controller = createWorkspaceController({
      stateDir: path.join(root, 'conversational-state'),
      workspaceDirectory: projectDirectory,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner: async () => {
        calls.planner += 1;
        throw new Error('the planner must not run for conversational input');
      },
      agentLibrary: explodingDeps(calls).agentLibrary,
      aiHr: explodingDeps(calls).aiHr,
      teamRegistry: {
        resolveRunTeam: async () => {
          calls.registry += 1;
          throw new Error('no pack may be resolved for conversational input');
        },
      },
      ports: { isKnownAgent: () => false, isCategoryResolvable: () => false },
      isolation: false,
      now: () => NOW,
      bounds: { maxMembers: 8, maxParallelMembers: 4, maxWallClockMinutes: 60 },
    });

    await expect(controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'smoke-goal',
      goal: { objective: 'hi' },
    })).rejects.toMatchObject({
      code: WORKSPACE_CONTROLLER_ERROR_CODES.conversationalInput,
      details: { selectionCode: AUTO_SELECTION_ERROR_CODES.conversational },
    });
    expect(fake.creates).toHaveLength(0);
    expect(calls).toEqual({ registry: 0, planner: 0, aiHr: 0 });
  });
});
