/**
 * routes.js — the bearer-authenticated delegation capability surface.
 *
 * The V2 plugin consumes exactly these three endpoints (see
 * .omo/evidence/phase3/r1-5-engine-capability-injection/endpoint-contract.md).
 * The router owns authentication, parent scoping, argument validation and
 * response shaping; it never invents a session or a task, and it never puts the
 * bearer token in a response body or an error message.
 */

import express from 'express';

import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import { createWorkspaceSession, WORKSPACE_SESSION_ERROR_CODES } from '../agent-workspace/sessions.js';
import { createCapabilityAuthenticator, identityForOperation } from './authorization.js';
import { CAPABILITY_OPERATIONS } from './credentials.js';

const OUTCOMES = new Set(['accepted', 'refused', 'unknown']);
const STATES = new Set(['accepted', 'running', 'completed', 'failed', 'cancelled', 'unknown']);

const NO_MANAGER_BODY = {
  error: 'TASK_MANAGER_UNAVAILABLE',
  reason: 'no-manager',
  message: 'This server process hosts no canonical senpi-task manager, so no task was started.',
};

const bearerOf = (header) => {
  const value = asNonEmptyString(header);
  if (!value) return null;
  const parts = value.split(/\s+/).filter((part) => part.length > 0);
  if (parts.length !== 2) return null;
  if (parts[0].toLowerCase() !== 'bearer') return null;
  return asNonEmptyString(parts[1]);
};

const bodyOf = (request) => (isPlainObject(request.body) ? request.body : {});

const fail = (response, status, error, message) => response.status(status).json({ error, message });

const authorizeDecision = async (authorize, input) => {
  if (authorize === undefined) return { permitted: false };
  try {
    // An injected authorizer may still answer a plain boolean; the owning
    // authorizer also exposes the named reason so a refusal can say why.
    const decision = await (authorize.detailed ?? authorize)(input);
    if (decision === true) return { permitted: true };
    if (isPlainObject(decision)) {
      const result = { permitted: decision.allowed === true };
      const code = asNonEmptyString(decision.code);
      if (code !== null) result.code = code;
      return result;
    }
    return { permitted: false };
  } catch {
    return { permitted: false };
  }
};

const forbid = (response, decision, message) => {
  if (decision.code === 'worktree_parent_unresolved') {
    response.status(403).json({
      error: 'WORKTREE_PARENT_UNRESOLVED',
      code: 'worktree_parent_unresolved',
      message: 'The child parent could not be resolved from the worktree or its anchor workspace.',
    });
    return;
  }
  const refusal = { error: 'FORBIDDEN', message };
  if (decision.code !== undefined) refusal.reason = decision.code;
  response.status(403).json(refusal);
};

const agentAllowed = (allowedAgents, agent) => {
  if (agent === undefined) return true;
  if (allowedAgents === undefined) return true;
  return allowedAgents.includes(agent);
};

/** Map the canonical factory's named failure onto the capability surface. */
const failWorkspaceSession = (response, error) => {
  const details = isPlainObject(error?.details) ? error.details : {};
  switch (error?.code) {
    case WORKSPACE_SESSION_ERROR_CODES.worktreeParentUnresolved:
      response.status(403).json({
        error: 'WORKTREE_PARENT_UNRESOLVED',
        code: 'worktree_parent_unresolved',
        message: 'The child parent could not be resolved from the worktree or its anchor workspace.',
      });
      return;
    case WORKSPACE_SESSION_ERROR_CODES.sessionReadbackFailed:
      fail(response, 502, 'SESSION_READBACK_FAILED', 'The child session was created but its applied agent and model could not be read back.');
      return;
    case WORKSPACE_SESSION_ERROR_CODES.parentAttributionMismatch:
      fail(response, 502, 'PARENT_ATTRIBUTION_MISMATCH', `The engine created the child under ${details.appliedParent}, not ${details.parentSessionID}.`);
      return;
    case WORKSPACE_SESSION_ERROR_CODES.agentNotApplied:
      fail(response, 502, 'AGENT_NOT_APPLIED', `The engine did not apply ${details.requestedAgent}.`);
      return;
    case WORKSPACE_SESSION_ERROR_CODES.modelNotApplied:
      fail(response, 502, 'MODEL_NOT_APPLIED', 'The engine did not apply the requested model.');
      return;
    default:
      fail(response, 502, 'SESSION_CREATE_FAILED', 'The engine rejected the session request.');
  }
};

const MAX_COMMAND_LENGTH = 8192;

/** One watch runs one shell command; NUL and oversized payloads are not commands. */
const commandProblem = (command) => {
  if (command.includes('\u0000')) return 'the command contains a NUL character';
  if (command.length > MAX_COMMAND_LENGTH) return 'the command is too long';
  return null;
};

export const createCapabilityRouter = ({ token, now, createClient, taskStarter, taskOutput, readSession, runMonitor, authorize, allowedAgents, boundParent, hostState, ensureHostLive, resolveDefaultModel, waitReady } = {}) => {
  // The supervisor's bound session is the only parent the host can actually run a task under.
  const boundParentOf = () => (typeof boundParent === 'function' ? boundParent() : boundParent);
  const router = express.Router();
  // One authenticator per router: a credential is validated here, before any
  // route body is read and before any injected operation can run. `token` is
  // required; an unconfigured router refuses every request instead of trusting
  // bearer presence.
  const authenticate = createCapabilityAuthenticator({ token, boundParent, now });

  router.use(async (request, response, next) => {
    const presented = bearerOf(request.get('authorization'));
    if (!presented) {
      fail(response, 401, 'UNAUTHORIZED', 'A bearer token is required.');
      return;
    }
    const authenticated = await authenticate(presented);
    if (!authenticated.ok) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      fail(response, 401, 'UNAUTHORIZED', 'A valid capability credential is required.');
      return;
    }
    request.capabilityToken = presented;
    request.capabilityIdentity = authenticated.identity;
    next();
  });

  // Parse a body only after the credential is proven.
  router.use(express.json({ limit: '1mb' }));

  // The identity record is built only from the validated credential. Body
  // fields may name an operation target (a parent or session id) but never the
  // caller, run, expiry or operation the credential proves.
  const operationIdentity = (request, operation) => identityForOperation(request.capabilityIdentity, operation);

  const authorizeOperation = async (request, { operation, parentID, sessionID, directory }) => {
    const identity = operationIdentity(request, operation);
    request.capabilityOperationIdentity = identity;
    return authorizeDecision(authorize, { token: request.capabilityToken, identity, operation, parentID, sessionID, directory });
  };

  router.post('/session', async (request, response) => {
    const body = bodyOf(request);
    const parentID = asNonEmptyString(body.parentID);
    const title = asNonEmptyString(body.title);
    const directory = asNonEmptyString(body.directory);
    if (!parentID || !title || !directory) {
      fail(response, 400, 'INVALID_ARGUMENT', 'parentID, title and directory are required strings.');
      return;
    }
    const requestedAgent = body.agent === undefined ? undefined : asNonEmptyString(body.agent);
    if (body.agent !== undefined && requestedAgent === null) {
      fail(response, 400, 'INVALID_ARGUMENT', 'agent must be a non-empty string when supplied.');
      return;
    }
    // A definition is a policy decision before it is a create argument: a
    // caller may not spawn an agent this host did not allow, explicitly or by
    // inheritance from the parent.
    if (!agentAllowed(allowedAgents, requestedAgent)) {
      fail(response, 403, 'AGENT_NOT_ALLOWED', `${requestedAgent} is not in this host's allowlist.`);
      return;
    }
    const decision = await authorizeOperation(request, {
      operation: CAPABILITY_OPERATIONS.sessionCreate,
      parentID,
      directory,
    });
    if (!decision.permitted) {
      forbid(response, decision, 'This token may not create a child under that parent session.');
      return;
    }
    if (createClient === undefined) {
      fail(response, 503, 'SESSION_CAPABILITY_UNAVAILABLE', 'This server exposes no session client.');
      return;
    }
    // A worktree child is created in the worktree but its parent lives in the
    // anchor workspace. Read inheritance through the anchor so a worktree
    // create does not silently drop the parent's agent and model.
    const identity = request.capabilityIdentity;
    const anchor = identity?.kind === 'scoped'
      ? (asNonEmptyString(identity.directory) ?? asNonEmptyString(identity.worktree))
      : null;
    const inWorktree = anchor !== null && anchor !== directory;
    // The child must run in the parent's environment, not the engine's default (which lands it in plan mode with
    // the default tool catalog). The parent record is authority: copy its agent and model onto the create, and
    // never invent one when the parent cannot be read.
    let inheritedAgent = requestedAgent ?? undefined;
    let inheritedModel = isPlainObject(body.model) ? body.model : undefined;
    if (inheritedAgent === undefined || inheritedModel === undefined) {
      try {
        const parentClient = await createClient({ directory: inWorktree ? anchor : directory });
        const parent = await parentClient.session.get({ sessionID: parentID });
        if (inheritedAgent === undefined) inheritedAgent = asNonEmptyString(parent?.agent) ?? undefined;
        if (inheritedModel === undefined && isPlainObject(parent?.model)) inheritedModel = parent.model;
      } catch {
        inheritedAgent = inheritedAgent ?? undefined;
        inheritedModel = inheritedModel ?? undefined;
      }
    }
    if (!agentAllowed(allowedAgents, inheritedAgent)) {
      fail(response, 403, 'AGENT_NOT_ALLOWED', `${inheritedAgent} is not in this host's allowlist.`);
      return;
    }
    // The workspace session factory is the only child-creation seam: it
    // creates, reads the session record back and refuses a definition the
    // engine did not apply before any prompt can be dispatched.
    const sessionInput = {
      openCodeSessionClient: createClient,
      workspaceDirectory: inWorktree ? anchor : directory,
      parent: { sessionID: parentID },
      title,
    };
    if (inWorktree) sessionInput.worktreeDirectory = directory;
    if (inheritedAgent !== undefined) sessionInput.agent = inheritedAgent;
    if (inheritedModel !== undefined) sessionInput.model = inheritedModel;
    let created;
    try {
      created = await createWorkspaceSession(sessionInput);
    } catch (error) {
      failWorkspaceSession(response, error);
      return;
    }
    const createdSession = { sessionID: created.sessionID, parentID: created.parentID };
    if (created.selectionAgent !== null) createdSession.agent = created.selectionAgent;
    if (created.selectionModel !== null) createdSession.model = created.selectionModel;
    response.status(200).json(createdSession);
  });

  // One watch, one wake: the caller names a command (and an optional line filter) and the server posts the matching
  // line back into the session. This exists so an agent never has to poll with sleeps.
  router.post('/monitor', async (request, response) => {
    const body = bodyOf(request);
    const sessionID = asNonEmptyString(body.sessionID);
    const command = asNonEmptyString(body.command);
    if (!sessionID || !command) {
      fail(response, 400, 'INVALID_ARGUMENT', 'sessionID and command are required strings.');
      return;
    }
    // The command runs only after the credential proves the caller may watch
    // this session. A scoped credential also supplies the workspace when the
    // body omits it, so the spawn cannot fall back to the server's cwd.
    const directory = asNonEmptyString(body.directory)
      ?? asNonEmptyString(request.capabilityIdentity?.directory)
      ?? asNonEmptyString(request.capabilityIdentity?.worktree)
      ?? undefined;
    if (directory === undefined) {
      fail(response, 400, 'INVALID_ARGUMENT', 'directory is required so the command cannot run in the server cwd.');
      return;
    }
    const problem = commandProblem(command);
    if (problem !== null) {
      fail(response, 400, 'INVALID_COMMAND', problem);
      return;
    }
    const filter = asNonEmptyString(body.filter) ?? undefined;
    if (filter !== undefined) {
      try {
        new RegExp(filter);
      } catch {
        fail(response, 400, 'INVALID_ARGUMENT', 'filter must be a valid regular expression.');
        return;
      }
    }
    const decision = await authorizeOperation(request, {
      operation: CAPABILITY_OPERATIONS.sessionMonitor,
      sessionID,
      directory,
    });
    if (!decision.permitted) {
      forbid(response, decision, 'This token may not watch that session.');
      return;
    }
    if (runMonitor === undefined) {
      fail(response, 503, 'MONITOR_UNAVAILABLE', 'This server exposes no monitor runner.');
      return;
    }
    try {
      const accepted = await runMonitor({
        sessionID,
        command,
        filter,
        timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
        directory,
        identity: request.capabilityOperationIdentity,
      });
      response.status(202).json({ accepted: accepted?.accepted === true });
    } catch (error) {
      fail(response, 502, 'MONITOR_FAILED', asNonEmptyString(error?.message) ?? 'the monitor could not start');
    }
  });

  // A delegated child is a normal session, so the parent reads it the same way the UI reads any session: through
  // the authenticated engine call. `readSession` is injected because only the route assembly owns the base URL and
  // auth headers; this router never builds an engine URL of its own.
  router.post('/session/read', async (request, response) => {
    const body = bodyOf(request);
    const sessionID = asNonEmptyString(body.sessionID) ?? asNonEmptyString(body.sessionId);
    if (!sessionID) {
      fail(response, 400, 'INVALID_ARGUMENT', 'sessionID is required.');
      return;
    }
    const directory = asNonEmptyString(body.directory)
      ?? asNonEmptyString(request.capabilityIdentity?.directory)
      ?? asNonEmptyString(request.capabilityIdentity?.worktree)
      ?? undefined;
    // The credential must prove this caller may read a session before any
    // transcript or tool output is fetched. That proof is per operation: the
    // caller's own session and its own children are readable, a sibling or an
    // unrelated run is not, and the parent transcript needs an explicit allow.
    const decision = await authorizeOperation(request, {
      operation: CAPABILITY_OPERATIONS.sessionRead,
      sessionID,
      directory,
    });
    if (!decision.permitted) {
      forbid(response, decision, 'This token may not read that session.');
      return;
    }
    if (readSession === undefined) {
      fail(response, 503, 'SESSION_CAPABILITY_UNAVAILABLE', 'This server exposes no session reader.');
      return;
    }
    try {
      const read = await readSession({ sessionID, directory, identity: request.capabilityOperationIdentity });
      if (read.kind === 'missing') {
        response.status(200).json({ kind: 'missing', sessionID, reason: read.reason ?? 'No such session.' });
        return;
      }
      const messages = Array.isArray(read.messages) ? read.messages : [];
      const assistant = messages.filter(
        (message) => message.role === 'assistant' && typeof message.text === 'string' && message.text.trim().length > 0,
      );
      // A child narrates while it works; only a turn finished with "stop" carries its answer. Prefer the last
      // stop, fall back to the last text so an engine that omits the marker still answers something.
      const terminal = assistant.filter((message) => message.finish === 'stop');
      const finalResponse = (terminal.at(-1) ?? assistant.at(-1))?.text.trim();
      const tools = Array.isArray(read.tools) ? read.tools : [];
      const readResult = {
        kind: 'status',
        sessionID,
        status: read.status ?? (finalResponse === undefined ? 'running' : 'completed'),
        messages,
        tools,
      };
      if (finalResponse !== undefined) readResult.final_response = finalResponse;
      response.status(200).json(readResult);
    } catch (error) {
      fail(response, 502, 'SESSION_READ_FAILED', asNonEmptyString(error?.message) ?? 'the engine refused the read');
    }
  });

  router.post('/session/start', async (request, response) => {
    const body = bodyOf(request);
    const sessionID = asNonEmptyString(body.sessionID);
    const prompt = asNonEmptyString(body.prompt);
    const directory = asNonEmptyString(body.directory);
    const agent = body.agent === undefined ? undefined : asNonEmptyString(body.agent);
    if (!sessionID || !prompt || !directory || agent === null) {
      fail(response, 400, 'INVALID_ARGUMENT', 'sessionID, prompt and directory are required strings.');
      return;
    }
    if (!agentAllowed(allowedAgents, agent)) {
      fail(response, 403, 'AGENT_NOT_ALLOWED', `${agent} is not in this host's allowlist.`);
      return;
    }
    const decision = await authorizeOperation(request, {
      operation: CAPABILITY_OPERATIONS.sessionStart,
      sessionID,
      directory,
    });
    if (!decision.permitted) {
      forbid(response, decision, 'This token may not start that session.');
      return;
    }
    if (createClient === undefined) {
      fail(response, 503, 'SESSION_CAPABILITY_UNAVAILABLE', 'This server exposes no session client.');
      return;
    }
    const client = await createClient({ directory });
    // The 2.x client takes the message itself: `{ path, body, query }` is the raw generated shape and throws
    // here, and a thrown dispatch reads as `unknown` - which is how call_omo_agent lost every prompt after the
    // session was created. Repo precedent: alcode-sessions/routes.js session.prompt({ sessionID, text }).
    try {
      const sent = await client.session.prompt({ sessionID, text: prompt });
      if (sent?.error !== undefined && sent?.error !== null) {
        response.status(200).json({ outcome: 'refused' });
        return;
      }
      response.status(200).json({ outcome: 'accepted' });
    } catch {
      // A thrown dispatch cannot prove the prompt never reached the engine.
      response.status(200).json({ outcome: 'unknown' });
    }
  });

  router.post('/task', async (request, response) => {
    const body = bodyOf(request);
    const description = asNonEmptyString(body.description);
    const prompt = asNonEmptyString(body.prompt);
    // A scoped credential can be checked for operation, workspace and recipient
    // without the engine. Do it before any host lifecycle work, so a credential
    // for another operation, workspace or parent cannot wake or relaunch the
    // task host. The legacy shared secret keeps the existing wait-first path:
    // while the host starts, its session lookup would refuse a caller that is
    // not at fault.
    if (request.capabilityIdentity?.kind === 'scoped') {
      const claimedRunID = asNonEmptyString(body.runID) ?? asNonEmptyString(body.runId);
      if (claimedRunID !== null && claimedRunID !== request.capabilityIdentity.runID) {
        fail(response, 403, 'RUN_MISMATCH', 'The task run id must come from the host, not the request.');
        return;
      }
      const earlyDirectory = asNonEmptyString(body.directory) ?? undefined;
      const earlyParentID = asNonEmptyString(body.parentSessionID) ?? boundParentOf() ?? undefined;
      const early = await authorizeOperation(request, {
        operation: CAPABILITY_OPERATIONS.taskStart,
        parentID: earlyParentID,
        directory: earlyDirectory,
      });
      if (!early.permitted) {
        forbid(response, early, 'This credential may not start a task in that workspace or under that parent.');
        return;
      }
    }
    // The host this gateway owns is the gateway's to wait for. A plugin caller cannot interpret a bare 503, so a
    // transient (starting, rebinding, listener lost) is absorbed here instead of being returned as a refusal.
    const deferralStartedAt = Date.now();
    let deferred = typeof waitReady === 'function' ? await waitReady() : undefined;
    if (deferred === false) {
      console.warn('[capability] task deferred', { reason: 'host-not-ready', lifecycle: asNonEmptyString(hostState?.()) ?? null, waitedMs: Date.now() - deferralStartedAt });
      response.status(503).json({ error: 'TASK_MANAGER_UNAVAILABLE', reason: 'host-starting', message: 'The task host did not become ready in time.' });
      return;
    }
    deferred = undefined;
    // Read the binding once, before anything can fall back to the caller's id: a relaunched host binds its session a
    // moment after it reports ready, and authorizing with the caller's stale id refuses a caller that is not at fault.
    const boundParentID = asNonEmptyString(boundParentOf());
    const lifecycleNow = typeof hostState === 'function' ? asNonEmptyString(hostState()) : undefined;
    if (lifecycleNow === 'ready' && typeof boundParent === 'function' && boundParentID == null) {
      response.status(503).json({ error: 'TASK_MANAGER_UNAVAILABLE', reason: 'host-rebinding', message: 'The task host is binding its session; retry once it is ready.' });
      return;
    }
    const parentSessionID = boundParentID ?? asNonEmptyString(body.parentSessionID);
    if (!description || !prompt || !parentSessionID) {
      fail(response, 400, 'INVALID_ARGUMENT', 'description, prompt and parentSessionID are required strings.');
      return;
    }
    const directory = asNonEmptyString(body.directory) ?? undefined;
    // The resolved recipient is either the trusted bound host or the body's
    // parent. A scoped caller may only address itself or that bound host.
    if (request.capabilityIdentity?.kind === 'scoped') {
      const caller = asNonEmptyString(request.capabilityIdentity.callerSessionID);
      const bound = boundParentOf();
      if (parentSessionID !== caller && (bound === null || parentSessionID !== bound)) {
        fail(response, 403, 'FORBIDDEN', 'This token may not start a task under that parent session.');
        return;
      }
    }
    const requestedAgent = body.agent === undefined ? undefined : asNonEmptyString(body.agent) ?? undefined
    if (!agentAllowed(allowedAgents, requestedAgent)) {
      fail(response, 403, 'AGENT_NOT_ALLOWED', `${requestedAgent} is not in this host's allowlist.`)
      return
    }
    // While the host is starting there is no parent to bind, and answering 403 would report a refusal that never
    // happened. That case is a retryable 503 that names itself.
    const lifecycle = typeof hostState === 'function' ? asNonEmptyString(hostState()) : undefined;
    // These two only apply when no waiter is wired: with one, the host was just proven serveable above.
    if (typeof waitReady !== 'function' && (lifecycle === 'starting' || lifecycle === 'stopping')) {
      response.status(503).json({ error: 'TASK_MANAGER_UNAVAILABLE', reason: 'host-starting', message: `The task host is ${lifecycle}; retry once it is ready.` });
      return;
    }
    if (typeof waitReady !== 'function' && typeof ensureHostLive === 'function' && lifecycle != null && lifecycle !== 'ready') {
      response.status(503).json({ error: 'TASK_MANAGER_UNAVAILABLE', reason: 'host-unreachable', message: `The task host is ${lifecycle}; it did not start.` });
      return;
    }
    // A host can be "ready" and still have lost its listener. Ask it to prove itself (and relaunch once) before the task
    // is handed over, because otherwise the caller gets "unreachable: fetch failed" with no way back.
    const live = typeof ensureHostLive === 'function' ? await ensureHostLive() : undefined;
    if (live === false) {
      response.status(503).json({ error: 'TASK_MANAGER_UNAVAILABLE', reason: 'host-unreachable', message: 'The task host stopped answering and could not be restarted.' });
      return;
    }
    const startDecision = await authorizeOperation(request, {
      operation: CAPABILITY_OPERATIONS.taskStart,
      parentID: parentSessionID,
      directory,
    });
    if (!startDecision.permitted) {
      // The caller only sees a bare 403 (the plugin discards the body), so the server records WHICH check refused.
      // No secret is printed: only whether a token was presented and which parent was resolved.
      console.warn('[capability] refused task start', {
        tokenPresented: asNonEmptyString(request.capabilityToken) != null,
        resolvedParent: parentSessionID,
        boundParent: asNonEmptyString(boundParentOf()) ?? null,
      });
      forbid(response, startDecision, 'This token may not start a task under that parent session.');
      return;
    }
    if (taskStarter === undefined) {
      response.status(503).json(NO_MANAGER_BODY);
      return;
    }
    try {
      // A host refuses a task that names no target at all ("requires a category, subagent_type, or model"). A caller
      // that omits every one of them means "the product's default", so the gateway supplies the configured model.
      const targeted = ['category', 'subagent_type', 'model'].some((key) => asNonEmptyString(body[key]) != null);
      const fallbackModel = targeted ? undefined : await resolveDefaultModel?.();
      // Identity fields are host-derived. Never forward a body-supplied caller
      // or run id to the task host.
      const forwardable = { ...body, parentSessionID };
      delete forwardable.callerSessionID;
      delete forwardable.identity;
      delete forwardable.runID;
      delete forwardable.runId;
      const started = await taskStarter(
        fallbackModel === undefined ? forwardable : { ...forwardable, model: fallbackModel },
      );
      const taskID = asNonEmptyString(started?.taskID);
      const state = asNonEmptyString(started?.state);
      if (!taskID || !state || !STATES.has(state)) {
        fail(response, 502, 'TASK_MANAGER_UNAVAILABLE', 'The task manager returned no usable task.');
        return;
      }
      response.status(200).json({ taskID, state });
    } catch (error) {
      // A refusal that carries the host's own code is reported as such; only an absent or unreachable manager is 503.
      const code = typeof error?.code === 'string' ? error.code : undefined
      const message = typeof error?.message === 'string' ? error.message : undefined
      console.warn('[capability] task start failed', { code, message })
      if (code !== undefined && code !== 'TASK_MANAGER_UNAVAILABLE' && message !== undefined) {
        fail(response, 502, code, message)
        return
      }
      response.status(503).json(NO_MANAGER_BODY);
    }
  });

  router.post('/task/output', async (request, response) => {
    const body = bodyOf(request);
    const taskID = asNonEmptyString(body.taskID) ?? asNonEmptyString(body.task_id);
    const boundParentID = asNonEmptyString(boundParentOf());
    const parentSessionID = boundParentID ?? asNonEmptyString(body.parentSessionID);
    if (!taskID || !parentSessionID) {
      fail(response, 400, 'INVALID_ARGUMENT', 'taskID and parentSessionID are required strings.');
      return;
    }
    const readDecision = await authorizeOperation(request, {
      operation: CAPABILITY_OPERATIONS.taskRead,
      parentID: parentSessionID,
    });
    if (!readDecision.permitted) {
      forbid(response, readDecision, 'This token may not read a task under that parent session.');
      return;
    }
    if (taskOutput === undefined) {
      response.status(503).json(NO_MANAGER_BODY);
      return;
    }
    try {
      const output = await taskOutput({ taskID, parentSessionID });
      response.status(200).json(output);
    } catch (error) {
      const code = asNonEmptyString(error?.code);
      if (code === 'TASK_MANAGER_UNAVAILABLE') {
        response.status(503).json(NO_MANAGER_BODY);
        return;
      }
      if (code === 'INVALID_ARGUMENT') {
        fail(response, 400, 'INVALID_ARGUMENT', asNonEmptyString(error?.message) ?? 'taskID is required.');
        return;
      }
      fail(response, 502, code ?? 'TASK_OUTPUT_REFUSED', asNonEmptyString(error?.message) ?? 'the task host refused the read');
    }
  });

  return router;
};

const capabilityOutcomes = Object.freeze([...OUTCOMES]);
