import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { assertNoAgentToolPolicy } from '../../../../omo-engine/omo-opencode/src/shared/agent-tool-policy.ts';
import { resolveSharedToolEnvironment } from '../../../../omo-engine/omo-opencode/src/plugin/tool-registry.ts';

let originalXdg;
let originalOpenCodeConfig;
let root;
let workspace;
let worktree;

const writeServer = (directory, name, url) => {
  const file = path.join(directory, '.opencode', 'opencode.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcp: { servers: { [name]: { type: 'remote', url } } } }, null, 2));
};

const loadEnvironmentModule = async () => {
  vi.resetModules();
  return import('./tool-environment.js');
};

beforeEach(() => {
  originalXdg = process.env.XDG_CONFIG_HOME;
  originalOpenCodeConfig = process.env.OPENCODE_CONFIG;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-workspace-env-'));
  workspace = path.join(root, 'workspace');
  worktree = path.join(root, 'worktrees', 'side-task');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
  delete process.env.OPENCODE_CONFIG;
  writeServer(workspace, 'docs', 'https://docs.example.com/mcp');
});

afterEach(() => {
  if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdg;
  if (originalOpenCodeConfig === undefined) delete process.env.OPENCODE_CONFIG;
  else process.env.OPENCODE_CONFIG = originalOpenCodeConfig;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Workspace shared tool and MCP environment', () => {
  it('resolves one tool and MCP set for a built-in, an AI-HR agent, a Reviewer and a Coder', async () => {
    const { resolveWorkspaceMcpEnvironment } = await loadEnvironmentModule();
    const environment = resolveWorkspaceMcpEnvironment({ workspaceDirectory: workspace });
    expect(environment.mcpServerNames).toEqual(['docs']);

    const roles = ['build', 'ai-hr-specialist', 'reviewer', 'coder'];
    const resolved = roles.map(() => resolveSharedToolEnvironment({ mcpServerNames: environment.mcpServerNames }));
    for (const entry of resolved) expect(entry).toEqual(resolved[0]);
    expect(resolved[0].toolNames).toContain('write');
    expect(resolved[0].toolNames).toContain('task');
    expect(resolved[0].toolNames).toContain('call_omo_agent');
    expect(resolved[0].mcpServerNames).toEqual(['docs']);

    // Adding an agent is not an input to either resolver, so it cannot narrow
    // or widen the shared set.
    expect(resolveSharedToolEnvironment({ mcpServerNames: environment.mcpServerNames })).toEqual(resolved[0]);
  });

  it('does not let a role-shaped denylist remove a tool', () => {
    const environment = resolveSharedToolEnvironment();
    for (const tool of ['write', 'edit', 'task', 'call_omo_agent']) {
      expect(environment.toolNames).toContain(tool);
    }
  });

  it('resolves a worktree child from the workspace and never from the worktree folder', async () => {
    writeServer(worktree, 'wt-only', 'https://wt.example.com/mcp');
    const { resolveWorkspaceMcpEnvironment } = await loadEnvironmentModule();

    const environment = resolveWorkspaceMcpEnvironment({
      workspaceDirectory: workspace,
      worktreeDirectory: worktree,
    });
    expect(environment.workspaceDirectory).toBe(workspace);
    expect(environment.worktreeDirectory).toBe(worktree);
    expect(environment.mcpServerNames).toEqual(['docs']);
  });

  it('adds the Workspace set to a bare child location', async () => {
    const { ensureWorkspaceMcpSetAtLocation } = await loadEnvironmentModule();
    const servers = [];
    const client = {
      mcp: {
        list: async () => ({ data: servers.map((name) => ({ name })) }),
        add: async ({ server }) => { servers.push(server); },
      },
    };

    const result = await ensureWorkspaceMcpSetAtLocation({
      client,
      workspaceDirectory: workspace,
      worktreeDirectory: worktree,
    });
    expect(result.added).toEqual(['docs']);
    expect(result.mcpServerNames).toEqual(['docs']);
  });

  it('fails closed when a child location has an MCP server outside the Workspace set', async () => {
    const { ensureWorkspaceMcpSetAtLocation, WorkspaceEnvironmentError } = await loadEnvironmentModule();
    const client = {
      mcp: {
        list: async () => ({ data: [{ name: 'wt-only' }] }),
        add: async () => { throw new Error('must not add'); },
      },
    };

    await expect(ensureWorkspaceMcpSetAtLocation({
      client,
      workspaceDirectory: workspace,
      worktreeDirectory: worktree,
    })).rejects.toMatchObject({ code: 'workspace_mcp_set_diverged' });
  });

  it('wraps the canonical factory client so a worktree location is prepared first', async () => {
    const { createSharedEnvironmentSessionClient } = await loadEnvironmentModule();
    const calls = [];
    const added = [];
    const client = {
      mcp: {
        list: async () => ({ data: added.map((name) => ({ name })) }),
        add: async ({ server }) => { added.push(server); },
      },
    };
    const wrapped = createSharedEnvironmentSessionClient({
      workspaceDirectory: workspace,
      openCodeSessionClient: async ({ directory }) => {
        calls.push(directory);
        return client;
      },
    });

    await wrapped({ directory: workspace });
    expect(added).toEqual([]);
    await wrapped({ directory: worktree });
    expect(calls).toEqual([workspace, worktree]);
    expect(added).toEqual(['docs']);
  });

  it('refuses a definition that carries a tool/MCP allowlist or deny', () => {
    expect(() => assertNoAgentToolPolicy({ tools: { write: false } }, 'reviewer definition')).toThrow(/per-agent tool\/MCP policy/);
    expect(() => assertNoAgentToolPolicy({ mcpServers: { docs: { type: 'remote', url: 'https://example.invalid' } } }, 'coder definition')).toThrow(/per-agent tool\/MCP policy/);
  });

  it('does not put a capability or tool token into a workspace environment error', async () => {
    const secret = 'cap-secret-that-must-not-appear';
    const toolToken = 'tool-token-that-must-not-appear';
    process.env.OMO_CAPABILITY_TOKEN = secret;
    process.env.ALCODE_AGENT_TOOL_TOKEN = toolToken;
    try {
      const { resolveWorkspaceMcpEnvironment, WorkspaceEnvironmentError } = await loadEnvironmentModule();
      try {
        resolveWorkspaceMcpEnvironment({ workspaceDirectory: '' });
        throw new Error('the resolver accepted an empty workspace');
      } catch (error) {
        expect(error).toBeInstanceOf(WorkspaceEnvironmentError);
        expect(error.message).not.toContain(secret);
        expect(error.message).not.toContain(toolToken);
        expect(JSON.stringify(error.details ?? {})).not.toContain(secret);
      }
    } finally {
      delete process.env.OMO_CAPABILITY_TOKEN;
      delete process.env.ALCODE_AGENT_TOOL_TOKEN;
    }
  });
});
