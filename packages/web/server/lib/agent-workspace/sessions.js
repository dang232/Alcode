/**
 * sessions.js — the only child-session seam for the Agent Workspace.
 *
 * A workspace child is a real OpenCode session, not an invented record. This
 * module owns the fundamentals every caller needs and no controller should
 * repeat: the create itself, the read-back that proves the engine applied the
 * requested agent/model, the optional first prompt, and the assistant-message
 * read-back that proves the per-turn model (including a declared fallback).
 *
 * Identity and policy stay outside: the caller authenticates and authorizes
 * before it reaches here, and this module never widens that decision. It takes
 * a directory-scoped `openCodeSessionClient` (the server's, or a fake in tests)
 * so no second session store, event bus or prompt model exists.
 */

import { asNonEmptyString, isPlainObject } from '../shared/guards.js';

export const WORKSPACE_SESSION_ERROR_CODES = Object.freeze({
  invalidRequest: 'invalid_session_request',
  invalidDefinitionSnapshot: 'invalid_definition_snapshot',
  worktreeParentUnresolved: 'worktree_parent_unresolved',
  sessionCreateFailed: 'session_create_failed',
  sessionReadbackFailed: 'session_readback_failed',
  parentAttributionMismatch: 'parent_attribution_mismatch',
  agentNotApplied: 'agent_not_applied',
  modelNotApplied: 'model_not_applied',
  promptFailed: 'prompt_failed',
});

export class WorkspaceSessionError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'WorkspaceSessionError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

const invalid = (message) => new WorkspaceSessionError(WORKSPACE_SESSION_ERROR_CODES.invalidRequest, message);

const frozenContext = (value, label) => {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw invalid(`${label} must be an object when supplied`);
  return Object.freeze({ ...value });
};

const isFunctionValue = (value) => value instanceof Function;

/** `{providerID, id|modelID, variant?}` — the v2 session model shape, kept verbatim. */
const normalizeModel = (value) => {
  if (!isPlainObject(value)) return null;
  const providerID = asNonEmptyString(value.providerID);
  const id = asNonEmptyString(value.id) ?? asNonEmptyString(value.modelID);
  if (!providerID || !id) return null;
  const model = { providerID, id };
  const variant = asNonEmptyString(value.variant);
  if (variant !== null) model.variant = variant;
  return Object.freeze(model);
};

const modelOf = (value, label) => {
  if (value === undefined || value === null) return null;
  const model = normalizeModel(value);
  if (model === null) throw invalid(`${label} must name a providerID and an id/modelID`);
  return model;
};

/** A run may only reference a snapshot that carries both its id and its hash. */
const definitionOf = (value) => {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw invalid('definition must be a snapshot object');
  const id = asNonEmptyString(value.snapshotId)
    ?? asNonEmptyString(value.id)
    ?? asNonEmptyString(value.definitionSnapshotId);
  const hash = asNonEmptyString(value.contentHash)
    ?? asNonEmptyString(value.hash)
    ?? asNonEmptyString(value.definitionSnapshotHash);
  if (!id || !hash) {
    throw new WorkspaceSessionError(
      WORKSPACE_SESSION_ERROR_CODES.invalidDefinitionSnapshot,
      'a definition snapshot needs an id and a content hash',
      { id, hash },
    );
  }
  const content = isPlainObject(value.content) ? Object.freeze({ ...value.content }) : null;
  const snapshot = { id, hash };
  if (content !== null) snapshot.content = content;
  return Object.freeze(snapshot);
};

const sameModel = (expected, actual) => {
  if (expected === null || actual === null) return expected === actual;
  if (expected.providerID !== actual.providerID || expected.id !== actual.id) return false;
  // A requested variant is a request; when it is omitted the engine may choose one.
  return expected.variant === undefined || expected.variant === actual.variant;
};

const modelMatches = (requested, fallback, actual) =>
  (requested !== null && sameModel(requested, actual))
  || (fallback !== null && sameModel(fallback, actual));

const listOfMessages = (response) => {
  if (Array.isArray(response)) return response;
  if (Array.isArray(response?.data)) return response.data;
  if (Array.isArray(response?.items)) return response.items;
  if (Array.isArray(response?.messages)) return response.messages;
  return [];
};

/** Newest assistant message that carries model evidence, in v2 or v1 shape. */
const newestAssistant = (messages) => {
  let newest = null;
  for (const message of messages) {
    const role = message?.type ?? message?.info?.role ?? message?.role;
    if (role !== 'assistant') continue;
    const model = normalizeModel(message?.model)
      ?? (message?.info === undefined ? null : normalizeModel({
        providerID: message.info.providerID,
        id: message.info.modelID,
        variant: message.info.variant,
      }));
    if (model === null) continue;
    const created = Number(message?.time?.created ?? message?.info?.time?.created ?? 0);
    if (newest === null || created >= newest.created) {
      newest = {
        created,
        messageID: asNonEmptyString(message?.id) ?? asNonEmptyString(message?.info?.id),
        agent: asNonEmptyString(message?.agent) ?? asNonEmptyString(message?.info?.agent),
        model,
        text: asNonEmptyString(message?.text),
      };
    }
  }
  return newest;
};

const defaultReadTurn = async ({ client, sessionID }) => {
  if (!isFunctionValue(client?.message?.list)) return null;
  const response = await client.message.list({ sessionID, limit: 20, order: 'desc' });
  return newestAssistant(listOfMessages(response));
};

const defaultDispatch = async ({ client, sessionID, text }) => client.session.prompt({ sessionID, text });

/** The single direct create in this module, shared by child and anchor. */
const createSessionRecord = async ({ client, input, directory, label }) => {
  try {
    return await client.session.create(input);
  } catch (error) {
    throw new WorkspaceSessionError(
      WORKSPACE_SESSION_ERROR_CODES.sessionCreateFailed,
      `the engine rejected the ${label}: ${error instanceof Error ? error.message : String(error)}`,
      { directory },
    );
  }
};

/**
 * Create one workspace child and prove what the engine actually applied.
 *
 * `openCodeSessionClient({ directory })` is the server's directory-scoped
 * OpenCode client; a fake with the same shape is the test seam.
 */
export const createWorkspaceSession = async (input) => {
  if (!isPlainObject(input)) throw invalid('a workspace session request is required');
  const openCodeSessionClient = input.openCodeSessionClient;
  if (!isFunctionValue(openCodeSessionClient)) throw invalid('openCodeSessionClient is required');

  const workspaceDirectory = asNonEmptyString(input.workspaceDirectory);
  if (!workspaceDirectory) throw invalid('workspaceDirectory is required');
  const worktreeDirectory = asNonEmptyString(input.worktreeDirectory);
  const targetDirectory = worktreeDirectory ?? workspaceDirectory;

  const parentSessionID = asNonEmptyString(input.parent?.sessionID)
    ?? asNonEmptyString(input.parent?.id)
    ?? asNonEmptyString(input.parentSessionID);
  if (!parentSessionID) throw invalid('the parent session identity is required');
  const agent = asNonEmptyString(input.agent);
  if (input.agent !== undefined && agent === null) throw invalid('agent must be a non-empty string when supplied');
  const variant = asNonEmptyString(input.variant);
  const withVariant = (model) => (model === null || variant === null || model.variant !== undefined
    ? model
    : Object.freeze({ ...model, variant }));
  // Variant is part of the model selection; keep one representation.
  const requestedModel = withVariant(modelOf(input.model, 'model'));
  const fallbackModel = modelOf(input.fallbackModel ?? input.fallback?.model, 'fallbackModel');
  const parameters = frozenContext(input.parameters, 'parameters');
  const definition = definitionOf(input.definition ?? input.definitionSnapshot);
  const run = frozenContext(input.run, 'run');
  const task = frozenContext(input.task, 'task');
  const title = asNonEmptyString(input.title) ?? `workspace: ${agent ?? 'agent'}`;
  const prompt = input.prompt === undefined || input.prompt === null ? null : asNonEmptyString(input.prompt);
  if (input.prompt !== undefined && input.prompt !== null && prompt === null) {
    throw invalid('prompt must be a non-empty string when supplied');
  }

  // A worktree child is created in the worktree but its parent lives in the
  // anchor. Resolve the parent before create: an unresolved parent must not
  // silently produce a session in the user's tree or in an unrelated folder.
  if (worktreeDirectory !== null) {
    let parent = null;
    try {
      const anchorClient = await openCodeSessionClient({ directory: workspaceDirectory });
      parent = await anchorClient.session.get({ sessionID: parentSessionID });
    } catch {
      parent = null;
    }
    if (!parent || asNonEmptyString(parent.id) !== parentSessionID) {
      throw new WorkspaceSessionError(
        WORKSPACE_SESSION_ERROR_CODES.worktreeParentUnresolved,
        `the worktree child's parent ${parentSessionID} could not be resolved in ${workspaceDirectory}`,
        { parentSessionID, workspaceDirectory, worktreeDirectory },
      );
    }
  }

  const client = await openCodeSessionClient({ directory: targetDirectory });
  if (!isFunctionValue(client?.session?.create)) throw invalid('the session client exposes no create operation');

  const createInput = { location: { directory: targetDirectory }, parentID: parentSessionID, title };
  if (agent !== null) createInput.agent = agent;
  if (requestedModel !== null) createInput.model = requestedModel;

  const created = await createSessionRecord({
    client,
    input: createInput,
    directory: targetDirectory,
    label: 'session request',
  });
  const sessionID = asNonEmptyString(created?.id);
  if (!sessionID) {
    throw new WorkspaceSessionError(
      WORKSPACE_SESSION_ERROR_CODES.sessionCreateFailed,
      'the engine returned no session identity',
      { parentSessionID, directory: targetDirectory },
    );
  }

  // Creation is intent; the session record is evidence. Read it back before a
  // prompt exists and refuse a definition the engine did not apply.
  let applied;
  try {
    applied = await client.session.get({ sessionID });
  } catch {
    applied = null;
  }
  if (!applied) {
    throw new WorkspaceSessionError(
      WORKSPACE_SESSION_ERROR_CODES.sessionReadbackFailed,
      `session ${sessionID} was created but its applied agent and model could not be read back`,
      { sessionID },
    );
  }
  const appliedParent = asNonEmptyString(applied.parentID);
  if (appliedParent !== null && appliedParent !== parentSessionID) {
    throw new WorkspaceSessionError(
      WORKSPACE_SESSION_ERROR_CODES.parentAttributionMismatch,
      `the engine created ${sessionID} under ${appliedParent}, not ${parentSessionID}`,
      { sessionID, parentSessionID, appliedParent },
    );
  }
  const appliedAgent = asNonEmptyString(applied.agent);
  if (agent !== null && appliedAgent !== agent) {
    throw new WorkspaceSessionError(
      WORKSPACE_SESSION_ERROR_CODES.agentNotApplied,
      `the engine did not apply agent ${agent}`,
      { sessionID, requestedAgent: agent, appliedAgent },
    );
  }
  const appliedModel = normalizeModel(applied.model);
  let fallbackUsed = false;
  if (requestedModel !== null && !modelMatches(requestedModel, fallbackModel, appliedModel)) {
    if (fallbackModel !== null && sameModel(fallbackModel, appliedModel)) {
      fallbackUsed = true;
    } else {
      throw new WorkspaceSessionError(
        WORKSPACE_SESSION_ERROR_CODES.modelNotApplied,
        'the engine did not apply the requested model',
        { sessionID, requestedModel, fallbackModel, appliedModel },
      );
    }
  }

  // The session record proves the selection. Only a dispatched turn can prove
  // the actual per-turn model, so read the assistant message after the prompt.
  let turn = null;
  if (prompt !== null) {
    const dispatch = isFunctionValue(input.dispatch) ? input.dispatch : defaultDispatch;
    let dispatched;
    try {
      dispatched = await dispatch({ client, sessionID, text: prompt });
    } catch (error) {
      throw new WorkspaceSessionError(
        WORKSPACE_SESSION_ERROR_CODES.promptFailed,
        `the first prompt could not be sent: ${error instanceof Error ? error.message : String(error)}`,
        { sessionID },
      );
    }
    if (isPlainObject(dispatched) && dispatched.error !== undefined && dispatched.error !== null) {
      throw new WorkspaceSessionError(
        WORKSPACE_SESSION_ERROR_CODES.promptFailed,
        'the engine refused the first prompt',
        { sessionID },
      );
    }
    const readTurn = isFunctionValue(input.readTurn) ? input.readTurn : defaultReadTurn;
    let observed;
    try {
      observed = await readTurn({ client, sessionID });
    } catch {
      observed = null;
    }
    if (observed !== null && observed !== undefined) {
      const observedAgent = asNonEmptyString(observed.agent);
      const observedModel = normalizeModel(observed.model);
      if (observedModel === null) {
        throw new WorkspaceSessionError(
          WORKSPACE_SESSION_ERROR_CODES.modelNotApplied,
          'the assistant turn exposed no model evidence',
          { sessionID, phase: 'turn' },
        );
      }
      if (agent !== null && observedAgent !== null && observedAgent !== agent) {
        throw new WorkspaceSessionError(
          WORKSPACE_SESSION_ERROR_CODES.agentNotApplied,
          `the assistant turn ran as ${observedAgent}, not ${agent}`,
          { sessionID, phase: 'turn', requestedAgent: agent, appliedAgent: observedAgent },
        );
      }
      if (requestedModel !== null && !modelMatches(requestedModel, fallbackModel, observedModel)) {
        throw new WorkspaceSessionError(
          WORKSPACE_SESSION_ERROR_CODES.modelNotApplied,
          'the assistant turn ran on a model the request did not declare',
          { sessionID, phase: 'turn', requestedModel, fallbackModel, appliedModel: observedModel },
        );
      }
      fallbackUsed = fallbackUsed || (fallbackModel !== null && sameModel(fallbackModel, observedModel));
      turn = Object.freeze({
        verified: true,
        messageID: asNonEmptyString(observed.messageID),
        agent: observedAgent,
        model: observedModel,
      });
    } else {
      turn = Object.freeze({ verified: false, messageID: null, agent: null, model: null });
    }
  }

  return Object.freeze({
    sessionID,
    parentID: parentSessionID,
    title,
    directory: targetDirectory,
    workspaceDirectory,
    worktreeDirectory: worktreeDirectory ?? null,
    worktree: worktreeDirectory !== null,
    selectionAgent: appliedAgent,
    selectionModel: appliedModel,
    requestedModel,
    fallbackModel,
    actualAgent: turn?.verified === true ? turn.agent : null,
    actualModel: turn?.verified === true ? turn.model : null,
    fallbackUsed,
    turn,
    definition,
    run,
    task,
    parameters,
  });
};

/**
 * Create the run's root (anchor) session through the same seam as a child.
 *
 * An anchor has no parent: the controller attaches the Team Lead to it and
 * records the run anchor in its metadata. Keeping the create and read-back
 * here means the start route never calls `session.create` directly.
 */
export const createWorkspaceAnchorSession = async (input) => {
  if (!isPlainObject(input)) throw invalid('a workspace anchor request is required');
  const openCodeSessionClient = input.openCodeSessionClient;
  if (!isFunctionValue(openCodeSessionClient)) throw invalid('openCodeSessionClient is required');
  const workspaceDirectory = asNonEmptyString(input.workspaceDirectory);
  if (!workspaceDirectory) throw invalid('workspaceDirectory is required');
  const title = asNonEmptyString(input.title) ?? 'workspace run';

  let client;
  try {
    client = await openCodeSessionClient({ directory: workspaceDirectory });
  } catch (error) {
    throw new WorkspaceSessionError(
      WORKSPACE_SESSION_ERROR_CODES.sessionCreateFailed,
      `the engine client could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
      { directory: workspaceDirectory },
    );
  }
  if (!isFunctionValue(client?.session?.create)) throw invalid('the session client exposes no create operation');

  const created = await createSessionRecord({
    client,
    input: { location: { directory: workspaceDirectory }, title },
    directory: workspaceDirectory,
    label: 'anchor session',
  });
  const sessionID = asNonEmptyString(created?.id);
  if (!sessionID) {
    throw new WorkspaceSessionError(
      WORKSPACE_SESSION_ERROR_CODES.sessionCreateFailed,
      'the engine returned no anchor session identity',
      { directory: workspaceDirectory },
    );
  }

  let applied;
  try {
    applied = await client.session.get({ sessionID });
  } catch {
    applied = null;
  }
  if (!applied) {
    throw new WorkspaceSessionError(
      WORKSPACE_SESSION_ERROR_CODES.sessionReadbackFailed,
      `anchor session ${sessionID} was created but could not be read back`,
      { sessionID },
    );
  }

  return Object.freeze({
    sessionID,
    title,
    directory: workspaceDirectory,
    agent: asNonEmptyString(applied.agent),
    model: normalizeModel(applied.model),
  });
};

/**
 * Adapt the native team adapter's member request onto the factory. The adapter
 * may only receive this starter; it never sees the session client.
 */
export const createWorkspaceMemberStarter = (input) => {
  if (!isPlainObject(input)) throw invalid('a workspace member starter request is required');
  const openCodeSessionClient = input.openCodeSessionClient;
  if (!isFunctionValue(openCodeSessionClient)) throw invalid('openCodeSessionClient is required');

  return async (request) => {
    if (!isPlainObject(request)) throw invalid('a team member start request is required');
    const sessionInput = {
      openCodeSessionClient,
      workspaceDirectory: request.directory,
      parent: { sessionID: request.parentSessionId },
      title: request.title,
      run: { teamRunId: request.teamRunId },
      task: { taskID: request.memberName },
    };
    if (request.worktreeDirectory !== undefined) sessionInput.worktreeDirectory = request.worktreeDirectory;
    if (request.agent !== undefined) sessionInput.agent = request.agent;
    if (request.model !== undefined) sessionInput.model = request.model;
    if (request.prompt !== undefined) sessionInput.prompt = request.prompt;
    const created = await createWorkspaceSession(sessionInput);
    return { sessionId: created.sessionID };
  };
};
