/**
 * tool-environment.js — the host side of the Workspace shared environment.
 *
 * The engine owns the one tool registry; this module owns the one MCP set for
 * a Workspace and the seam that gives a worktree child the same set as its
 * anchor. MCP composition is not duplicated here: every read goes through the
 * existing `mcp.js` resolver.
 *
 * Credential isolation stays host-side. Nothing here copies a token, and a
 * resolved server entry is passed to OpenCode as configuration only.
 */

import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import { resolveWorkspaceMcpConfigs } from '../opencode/mcp.js';

export const WORKSPACE_ENVIRONMENT_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_environment_request',
  mcpUnavailable: 'workspace_mcp_unavailable',
  mcpSetDiverged: 'workspace_mcp_set_diverged',
  mcpSetIncomplete: 'workspace_mcp_set_incomplete',
});

export class WorkspaceEnvironmentError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'WorkspaceEnvironmentError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

const invalid = (message) => new WorkspaceEnvironmentError(WORKSPACE_ENVIRONMENT_ERROR_CODES.invalidRequest, message);

/** Callable detection for plain and async functions without a runtime typeof. */
const isFunctionValue = (value) => Object.prototype.toString.call(value).endsWith('Function]');

const readMcpConfigs = (value) => {
  if (Array.isArray(value)) return value;
  if (!isPlainObject(value)) return [];
  if (Array.isArray(value.data)) return value.data;
  if (Array.isArray(value.servers)) return value.servers;
  return [];
};

const serverNames = (value) => {
  const names = [];
  for (const entry of readMcpConfigs(value)) {
    if (isPlainObject(entry)) {
      const name = asNonEmptyString(entry.name);
      if (name !== null && !names.includes(name)) names.push(name);
    }
  }
  return names.sort();
};

/** One server's OpenCode configuration, without Alcode's ownership metadata. */
const serverConfig = (entry) => {
  const { name: _name, scope: _scope, sectionKey: _sectionKey, legacy: _legacy, ...config } = entry;
  return Object.freeze(config);
};

/**
 * Resolve the Workspace MCP set once. `worktreeDirectory` is accepted only so
 * the answer can be attributed to the child; it is never read as an MCP source.
 */
export const resolveWorkspaceMcpEnvironment = (input) => {
  if (!isPlainObject(input)) throw invalid('a workspace environment request is required');
  const workspaceDirectory = asNonEmptyString(input.workspaceDirectory);
  if (workspaceDirectory === null) throw invalid('workspaceDirectory is required');
  const worktreeDirectory = asNonEmptyString(input.worktreeDirectory);
  const readConfigs = input.readConfigs ?? resolveWorkspaceMcpConfigs;
  if (!isFunctionValue(readConfigs)) {
    throw invalid('readConfigs must be a function when supplied');
  }

  const servers = readConfigs(workspaceDirectory);
  if (!Array.isArray(servers)) throw invalid('the MCP resolver must return an array');
  const mcpServers = servers.map((entry) => {
    if (!isPlainObject(entry)) throw invalid('every MCP resolver entry must be an object');
    const name = asNonEmptyString(entry.name);
    if (name === null) throw invalid('every MCP resolver entry needs a name');
    return Object.freeze({ name, config: serverConfig(entry) });
  });
  return Object.freeze({
    workspaceDirectory,
    worktreeDirectory,
    mcpServers: Object.freeze(mcpServers),
    mcpServerNames: Object.freeze(mcpServers.map((entry) => entry.name).sort()),
  });
};

/**
 * Make one OpenCode location carry exactly the Workspace MCP set.
 *
 * The client is already directory-scoped by its creator (`createOpenCodeClient({
 * directory })`), so its list/add operations target the child location. A
 * missing Workspace server is added; an extra location-only server fails closed
 * instead of being deleted from a user's config. A final read proves the set
 * before the caller creates a session.
 */
export const ensureWorkspaceMcpSetAtLocation = async (input) => {
  if (!isPlainObject(input)) throw invalid('a location environment request is required');
  const client = input.client;
  if (!isPlainObject(client)) throw invalid('an OpenCode client is required');
  const mcp = client.mcp;
  if (!isPlainObject(mcp)) {
    throw new WorkspaceEnvironmentError(WORKSPACE_ENVIRONMENT_ERROR_CODES.mcpUnavailable, 'the OpenCode client exposes no MCP surface', {});
  }
  if (!isFunctionValue(mcp.list) || !isFunctionValue(mcp.add)) {
    throw new WorkspaceEnvironmentError(WORKSPACE_ENVIRONMENT_ERROR_CODES.mcpUnavailable, 'the OpenCode client needs mcp.list and mcp.add', {});
  }

  const environment = resolveWorkspaceMcpEnvironment({
    workspaceDirectory: input.workspaceDirectory,
    worktreeDirectory: input.worktreeDirectory,
    readConfigs: input.readConfigs,
  });
  const expected = environment.mcpServerNames;
  const before = serverNames(await mcp.list());
  const extra = before.filter((name) => !expected.includes(name));
  if (extra.length > 0) {
    throw new WorkspaceEnvironmentError(
      WORKSPACE_ENVIRONMENT_ERROR_CODES.mcpSetDiverged,
      `the child location has MCP servers outside the Workspace set: ${extra.join(', ')}`,
      { extraServerNames: Object.freeze(extra), workspaceDirectory: environment.workspaceDirectory },
    );
  }

  const added = [];
  for (const entry of environment.mcpServers) {
    if (before.includes(entry.name)) continue;
    await mcp.add({ server: entry.name, config: entry.config });
    added.push(entry.name);
  }

  const after = serverNames(await mcp.list());
  const missing = expected.filter((name) => !after.includes(name));
  if (missing.length > 0) {
    throw new WorkspaceEnvironmentError(
      WORKSPACE_ENVIRONMENT_ERROR_CODES.mcpSetIncomplete,
      `the child location is missing Workspace MCP servers: ${missing.join(', ')}`,
      { missingServerNames: Object.freeze(missing), workspaceDirectory: environment.workspaceDirectory },
    );
  }

  return Object.freeze({
    mcpServerNames: Object.freeze([...after].sort()),
    added: Object.freeze(added.sort()),
    workspaceDirectory: environment.workspaceDirectory,
    worktreeDirectory: environment.worktreeDirectory,
  });
};

/**
 * Wrap the canonical factory's directory-scoped client factory so every
 * non-workspace directory first receives the Workspace MCP set. The factory
 * keeps owning creation and read-back; this only prepares the location.
 */
export const createSharedEnvironmentSessionClient = (input) => {
  if (!isPlainObject(input)) throw invalid('a session client request is required');
  const openCodeSessionClient = input.openCodeSessionClient;
  if (!isFunctionValue(openCodeSessionClient)) {
    throw invalid('openCodeSessionClient must be a function');
  }
  const workspaceDirectory = asNonEmptyString(input.workspaceDirectory);
  if (workspaceDirectory === null) throw invalid('workspaceDirectory is required');

  return async (request) => {
    const directory = isPlainObject(request) ? asNonEmptyString(request.directory) : null;
    const client = await openCodeSessionClient(request);
    if (directory !== null && directory !== workspaceDirectory) {
      await ensureWorkspaceMcpSetAtLocation({
        client,
        workspaceDirectory,
        worktreeDirectory: directory,
        readConfigs: input.readConfigs,
      });
    }
    return client;
  };
};
