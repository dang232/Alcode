import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  WORKSPACE_SESSION_ERROR_CODES,
  WorkspaceSessionError,
  createWorkspaceAnchorSession,
  createWorkspaceMemberStarter,
  createWorkspaceSession,
} from './sessions.js';

const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const SONNET = { providerID: 'anthropic', id: 'claude-sonnet-4-5' };
const OPUS = { providerID: 'anthropic', id: 'claude-opus-4-5' };
const FALLBACK = { providerID: 'alcore', id: 'al-fallback-1' };

function fakeClient(options = {}) {
  const childRecords = new Map();
  const histories = new Map();
  const calls = [];
  let counter = 0;
  const parentRecord = options.parentRecord ?? {
    id: 'ses_parent_1',
    agent: 'parent-agent',
    model: SONNET,
  };

  const openCodeSessionClient = async ({ directory }) => ({
    session: {
      get: async ({ sessionID }) => {
        calls.push({ op: 'get', sessionID, directory });
        if (sessionID === parentRecord?.id) {
          if (options.parentUnresolved === true) throw new Error('parent is gone');
          return parentRecord;
        }
        const record = childRecords.get(sessionID);
        if (record === undefined) throw new Error('session not found');
        return record;
      },
      create: async (input) => {
        calls.push({ op: 'create', input, directory });
        counter += 1;
        const id = `ses_child_${counter}`;
        const agent = options.applyAgent === undefined ? input.agent : options.applyAgent;
        const model = options.applyModel === undefined ? input.model : options.applyModel;
        childRecords.set(id, { id, parentID: input.parentID, agent, model });
        histories.set(id, []);
        return { id };
      },
      prompt: async ({ sessionID, text }) => {
        calls.push({ op: 'prompt', sessionID, text, directory });
        if (options.refusePrompt === true) return { error: 'refused' };
        const record = childRecords.get(sessionID);
        histories.get(sessionID).push(
          { id: `msg_user_${counter}`, type: 'user', text },
          {
            id: `msg_assistant_${counter}`,
            type: 'assistant',
            agent: options.turnAgent === undefined ? record.agent : options.turnAgent,
            model: options.turnModel === undefined ? record.model : options.turnModel,
            text: `answer:${text}`,
            finish: 'stop',
            time: { created: 1 },
          },
        );
        return { data: {} };
      },
    },
    message: {
      list: async ({ sessionID }) => {
        calls.push({ op: 'messages', sessionID, directory });
        if (options.messagesUnavailable === true) throw new Error('history is not ready');
        return { data: histories.get(sessionID) ?? [] };
      },
    },
  });

  return { openCodeSessionClient, calls, histories, childRecords };
}

const baseRequest = (client, overrides = {}) => ({
  openCodeSessionClient: client.openCodeSessionClient,
  workspaceDirectory: 'I:\\work\\repo',
  parent: { sessionID: 'ses_parent_1' },
  title: 'workspace child',
  ...overrides,
});

const failureCode = async (promise) => {
  try {
    await promise;
    throw new Error('expected a WorkspaceSessionError');
  } catch (error) {
    expect(error).toBeInstanceOf(WorkspaceSessionError);
    return error.code;
  }
};

describe('createWorkspaceSession', () => {
  it('gives two distinct agent definitions distinct native sessions and histories', async () => {
    const client = fakeClient();

    const coder = await createWorkspaceSession(baseRequest(client, {
      agent: 'coder',
      model: SONNET,
      definition: { id: 'def-coder', hash: HASH_A, content: { instructions: 'write code' } },
      prompt: 'implement the task',
    }));
    const reviewer = await createWorkspaceSession(baseRequest(client, {
      agent: 'reviewer',
      model: OPUS,
      definition: { id: 'def-reviewer', hash: HASH_B, content: { instructions: 'review the task' } },
      prompt: 'review the change',
    }));

    expect(coder.sessionID).not.toBe(reviewer.sessionID);
    expect(coder.selectionAgent).toBe('coder');
    expect(coder.selectionModel).toEqual(SONNET);
    expect(reviewer.selectionAgent).toBe('reviewer');
    expect(reviewer.selectionModel).toEqual(OPUS);
    expect(coder.definition.id).toBe('def-coder');
    expect(reviewer.definition.id).toBe('def-reviewer');
    expect(coder.definition.content).toEqual({ instructions: 'write code' });

    // Each child owns its own history; neither turn leaks into the other.
    expect(client.histories.get(coder.sessionID)).toHaveLength(2);
    expect(client.histories.get(reviewer.sessionID)).toHaveLength(2);
    expect(client.histories.get(coder.sessionID)[1].text).toBe('answer:implement the task');
    expect(client.histories.get(reviewer.sessionID)[1].text).toBe('answer:review the change');
    expect(coder.actualAgent).toBe('coder');
    expect(reviewer.actualAgent).toBe('reviewer');
  });

  it('reads the applied agent and selection model back from the session record', async () => {
    const client = fakeClient();
    const created = await createWorkspaceSession(baseRequest(client, { agent: 'coder', model: SONNET }));

    expect(created.sessionID).toBe('ses_child_1');
    expect(created.parentID).toBe('ses_parent_1');
    expect(created.selectionAgent).toBe('coder');
    expect(created.selectionModel).toEqual(SONNET);
    expect(created.turn).toBeNull();
    expect(created.actualModel).toBeNull();
    expect(client.calls.filter((call) => call.op === 'create')).toHaveLength(1);
    expect(client.calls.filter((call) => call.op === 'get')).toHaveLength(1);
  });

  it('applies a workspace-owned agent and reads it back', async () => {
    const client = fakeClient();
    const created = await createWorkspaceSession(baseRequest(client, { agent: 'workspace-software-architect', model: SONNET }));

    expect(created.selectionAgent).toBe('workspace-software-architect');
    const createdCall = client.calls.find((call) => call.op === 'create');
    expect(createdCall?.input?.agent).toBe('workspace-software-architect');
  });

  it('reports an explicit fallback as the actual per-turn model', async () => {
    const client = fakeClient({ applyModel: FALLBACK, turnModel: FALLBACK });
    const created = await createWorkspaceSession(baseRequest(client, {
      agent: 'coder',
      model: SONNET,
      fallbackModel: FALLBACK,
      prompt: 'implement the task',
    }));

    expect(created.requestedModel).toEqual(SONNET);
    expect(created.selectionModel).toEqual(FALLBACK);
    expect(created.actualModel).toEqual(FALLBACK);
    expect(created.fallbackUsed).toBe(true);
    expect(created.turn).toMatchObject({ verified: true, model: FALLBACK });
  });

  it('reports verified:false and no actual model when the assistant message cannot be read', async () => {
    const client = fakeClient({ messagesUnavailable: true });
    const created = await createWorkspaceSession(baseRequest(client, {
      agent: 'coder',
      model: SONNET,
      prompt: 'implement the task',
    }));

    expect(created.turn).toEqual({ verified: false, messageID: null, agent: null, model: null });
    expect(created.actualModel).toBeNull();
    expect(created.actualAgent).toBeNull();
  });

  it('creates a worktree child in the worktree after resolving the parent in the anchor', async () => {
    const client = fakeClient();
    const created = await createWorkspaceSession(baseRequest(client, {
      workspaceDirectory: 'I:\\work\\repo',
      worktreeDirectory: 'I:\\work\\repo\\.worktrees\\task-10',
      agent: 'coder',
      model: SONNET,
    }));

    const create = client.calls.find((call) => call.op === 'create');
    expect(create.directory).toBe('I:\\work\\repo\\.worktrees\\task-10');
    expect(create.input.location.directory).toBe('I:\\work\\repo\\.worktrees\\task-10');
    expect(create.input.parentID).toBe('ses_parent_1');
    expect(created.worktree).toBe(true);
    expect(created.worktreeDirectory).toBe('I:\\work\\repo\\.worktrees\\task-10');
    // The parent was read through the anchor, never the worktree.
    const parentRead = client.calls.find((call) => call.op === 'get' && call.sessionID === 'ses_parent_1');
    expect(parentRead.directory).toBe('I:\\work\\repo');
  });

  it('fails worktree_parent_unresolved before create when the anchor cannot resolve the parent', async () => {
    const client = fakeClient({ parentUnresolved: true });
    const code = await failureCode(createWorkspaceSession(baseRequest(client, {
      worktreeDirectory: 'I:\\work\\repo\\.worktrees\\task-10',
      agent: 'coder',
      model: SONNET,
    })));

    expect(code).toBe(WORKSPACE_SESSION_ERROR_CODES.worktreeParentUnresolved);
    expect(client.calls.filter((call) => call.op === 'create')).toHaveLength(0);
    expect(client.calls.filter((call) => call.op === 'prompt')).toHaveLength(0);
  });

  it('refuses a read-back agent mismatch before the prompt is dispatched', async () => {
    const client = fakeClient({ applyAgent: 'explore' });
    const code = await failureCode(createWorkspaceSession(baseRequest(client, {
      agent: 'coder',
      model: SONNET,
      prompt: 'implement the task',
    })));

    expect(code).toBe(WORKSPACE_SESSION_ERROR_CODES.agentNotApplied);
    expect(client.calls.filter((call) => call.op === 'prompt')).toHaveLength(0);
  });

  it('refuses a read-back model mismatch before the prompt is dispatched', async () => {
    const client = fakeClient({ applyModel: { providerID: 'alcore', id: 'surprise' } });
    const code = await failureCode(createWorkspaceSession(baseRequest(client, {
      agent: 'coder',
      model: SONNET,
      prompt: 'implement the task',
    })));

    expect(code).toBe(WORKSPACE_SESSION_ERROR_CODES.modelNotApplied);
    expect(client.calls.filter((call) => call.op === 'prompt')).toHaveLength(0);
  });

  it('refuses an undeclared per-turn model instead of claiming the selection ran', async () => {
    const client = fakeClient({ turnModel: { providerID: 'alcore', id: 'surprise' } });
    const code = await failureCode(createWorkspaceSession(baseRequest(client, {
      agent: 'coder',
      model: SONNET,
      prompt: 'implement the task',
    })));

    expect(code).toBe(WORKSPACE_SESSION_ERROR_CODES.modelNotApplied);
    expect(client.calls.filter((call) => call.op === 'prompt')).toHaveLength(1);
  });

  it('rejects a definition snapshot that cannot identify its exact version', async () => {
    const client = fakeClient();
    const code = await failureCode(createWorkspaceSession(baseRequest(client, {
      agent: 'coder',
      model: SONNET,
      definition: { id: 'def-coder' },
    })));

    expect(code).toBe(WORKSPACE_SESSION_ERROR_CODES.invalidDefinitionSnapshot);
    expect(client.calls.filter((call) => call.op === 'create')).toHaveLength(0);
  });

  it('accepts the task-8 snapshot identity fields without a parallel snapshot contract', async () => {
    const client = fakeClient();
    const created = await createWorkspaceSession(baseRequest(client, {
      agent: 'coder',
      model: SONNET,
      definition: { snapshotId: 'snap-1', contentHash: HASH_A, instructions: 'write code' },
    }));

    expect(created.definition).toEqual({ id: 'snap-1', hash: HASH_A });
  });

  it('adapts the native team member request onto the canonical factory', async () => {
    const client = fakeClient();
    const starter = createWorkspaceMemberStarter({ openCodeSessionClient: client.openCodeSessionClient });
    const started = await starter({
      teamRunId: 'run-1',
      memberName: 'coder',
      title: 'team run-1: coder',
      parentSessionId: 'ses_parent_1',
      directory: 'I:\\work\\repo',
      prompt: 'implement the task',
      agent: 'coder',
      model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' },
    });

    expect(started.sessionId).toBe('ses_child_1');
    const create = client.calls.find((call) => call.op === 'create');
    expect(create.input).toMatchObject({
      parentID: 'ses_parent_1',
      agent: 'coder',
      model: SONNET,
    });
    expect(client.calls.filter((call) => call.op === 'prompt')).toHaveLength(1);
  });
});

describe('createWorkspaceAnchorSession', () => {
  it('creates the root session without a parent through the same factory', async () => {
    const client = fakeClient();

    const anchor = await createWorkspaceAnchorSession({
      openCodeSessionClient: client.openCodeSessionClient,
      workspaceDirectory: 'I:\\work\\repo',
      title: 'workspace: goal',
    });

    expect(anchor.sessionID).toBe('ses_child_1');
    expect(anchor.directory).toBe('I:\\work\\repo');
    // Creation is intent; the factory reads the record back before returning.
    expect(client.calls.some((call) => call.op === 'get' && call.sessionID === 'ses_child_1')).toBe(true);
    const creates = client.calls.filter((call) => call.op === 'create');
    expect(creates).toHaveLength(1);
    expect(creates[0].input.parentID).toBeUndefined();
    expect(creates[0].input).toMatchObject({
      location: { directory: 'I:\\work\\repo' },
      title: 'workspace: goal',
    });
  });
});

describe('the workspace session seam', () => {
  const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');
  const createCalls = (source) => (source.match(/\.session\s*\.\s*create\s*\(/g) ?? []).length;

  it('has exactly one direct create, in the factory', () => {
    const workspaceFiles = readdirSync(path.join(ROOT, 'packages/web/server/lib/agent-workspace'))
      .filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'));
    for (const name of workspaceFiles) {
      const source = read(`packages/web/server/lib/agent-workspace/${name}`);
      expect(createCalls(source)).toBe(name === 'sessions.js' ? 1 : 0);
    }

    const routes = read('packages/web/server/lib/capability-api/routes.js');
    expect(routes).toContain('createWorkspaceSession(');
    expect(createCalls(routes)).toBe(0);
  });

  it('leaves the native team adapter with no direct create of its own', () => {
    const spawnMembers = read('packages/omo-engine/omo-opencode/src/team/spawn-members.ts');
    expect(spawnMembers).toContain('createAndStartMember');
    expect(createCalls(spawnMembers)).toBe(0);
  });
});
