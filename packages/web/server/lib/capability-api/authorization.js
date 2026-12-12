/**
 * authorization.js — who may call the capability routes, and as whom.
 *
 * Authentication and authorization are separate:
 *
 * - `createCapabilityAuthenticator` validates the presented credential before
 *   any route runs. A scoped `cap1` credential becomes a host-derived identity
 *   record (caller session, parent, workspace/run, expiry, lifecycle,
 *   operations); the legacy configured secret becomes a configured-lifetime
 *   record with no caller identity.
 * - `createCapabilityAuthorizer` checks one operation against that record. A
 *   scoped credential may only perform the operations it declares, in the
 *   workspace the host authenticated, against the session graph the caller
 *   actually owns. The legacy shared secret is accepted only when the host
 *   bound the process to a parent; it never trusts a body or session id.
 *
 * Ownership is per operation, not "a valid token may name any session":
 *
 * | operation       | scoped rule                                            |
 * | --------------- | ------------------------------------------------------ |
 * | session.create  | parent is the caller; parent exists; run matches        |
 * | session.start   | own session, own child, or the caller's bound parent    |
 * | session.read    | own session or own child; parent needs explicit allow   |
 * | session.monitor | own session only                                        |
 * | task.start/read | recipient is the caller or the caller's bound parent    |
 *
 * A worktree child must still resolve its parent in the anchor workspace; when
 * it cannot, the decision names `worktree_parent_unresolved` so the route can
 * refuse with that code instead of silently creating in the user's tree.
 *
 * The token itself is never part of an identity record, an error or a log.
 */

import { asNonEmptyString, isPlainObject } from '../shared/guards.js';

import {
  CAPABILITY_CREDENTIAL_PREFIX,
  CAPABILITY_OPERATIONS,
  secretsMatch,
  verifyCapabilityCredential,
} from './credentials.js';

const ALLOWED = Object.freeze({ allowed: true });

const denied = (code) => Object.freeze({ allowed: false, code });

const boundParentOf = (boundParent) => {
  if (!(boundParent instanceof Function)) return asNonEmptyString(boundParent);
  try {
    return asNonEmptyString(boundParent());
  } catch {
    return null;
  }
};

const normalizeDirectory = (value) => {
  const text = asNonEmptyString(value);
  if (!text) return null;
  const normalized = text.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(normalized) ? `${normalized[0].toLowerCase()}${normalized.slice(1)}` : normalized;
};

/**
 * The workspace a credential proves. A worktree credential names both the
 * anchor and the worktree, and both are legitimate request directories; an
 * identity without either has no workspace claim to contradict.
 */
const workspaceMatches = (identity, directory) => {
  const requested = normalizeDirectory(directory);
  if (requested === null) return true;
  const claimed = [identity.directory, identity.worktree]
    .map(normalizeDirectory)
    .filter((value) => value !== null);
  if (claimed.length === 0) return true;
  return claimed.includes(requested);
};

/**
 * The run a session belongs to, when the host recorded one. Task 7 adds
 * `metadata.alcode.workspaceRun`; task 3 reads it tolerantly so a missing run
 * record falls back to the parent/child relation instead of allowing a
 * different run just because its metadata is not written yet.
 */
const runIDOf = (record) => {
  const metadata = isPlainObject(record?.metadata) ? record.metadata : null;
  const alcode = isPlainObject(metadata?.alcode) ? metadata.alcode : null;
  const workspaceRun = isPlainObject(alcode?.workspaceRun) ? alcode.workspaceRun : null;
  return asNonEmptyString(workspaceRun?.teamRunId);
};

/** Distinct directories to try for a lookup: the request first, then the credential's workspace. */
const lookupDirectories = (identity, primary) => {
  const directories = [];
  const seen = new Set();
  for (const value of [primary, identity.directory, identity.worktree]) {
    const normalized = normalizeDirectory(value);
    if (normalized === null || seen.has(normalized)) continue;
    seen.add(normalized);
    directories.push(asNonEmptyString(value));
  }
  return directories;
};

/**
 * Resolve one session record through the engine, trying the request directory
 * and then the credential's anchor. A worktree child can live outside the
 * anchor, while its parent usually lives inside it. An engine failure is a
 * denial, not a pass; it is named once so a wiring failure is not silent.
 */
const lookupSession = async ({ createClient, sessionID, directories }) => {
  if (!(createClient instanceof Function)) return null;
  let failure;
  const attempts = directories.length === 0 ? [undefined] : directories;
  for (const directory of attempts) {
    try {
      const found = await (await createClient({ directory })).session.get({ sessionID });
      if (asNonEmptyString(found?.id) === sessionID) return found;
    } catch (error) {
      failure = error;
    }
  }
  if (failure !== undefined) {
    console.warn('[capability] session authorization lookup failed', {
      sessionID,
      error: failure instanceof Error ? failure.message : String(failure),
    });
  }
  return null;
};

const scopedDecision = async ({
  identity,
  operation,
  parentID,
  sessionID,
  directory,
  createClient,
  boundParent,
  allowParentRead,
}) => {
  const caller = asNonEmptyString(identity.callerSessionID);
  if (caller === null) return denied('FOREIGN_SESSION');
  if (!workspaceMatches(identity, directory)) return denied('WORKSPACE_MISMATCH');

  const requestedDirectory = asNonEmptyString(directory);
  const anchor = asNonEmptyString(identity.directory) ?? asNonEmptyString(identity.worktree);
  const worktree = asNonEmptyString(identity.worktree);
  const inWorktree = worktree !== null && normalizeDirectory(requestedDirectory) === normalizeDirectory(worktree);
  const bound = asNonEmptyString(identity.parentSessionID) ?? boundParentOf(boundParent);
  const lookup = (target, primary) =>
    lookupSession({
      createClient,
      sessionID: target,
      directories: lookupDirectories(identity, inWorktree ? anchor : primary),
    });

  if (operation === CAPABILITY_OPERATIONS.sessionCreate) {
    // The caller may only add a child to itself. A parent or sibling would be
    // a new member of the caller's parent's tree, which this credential does
    // not own. The existence lookup also proves the parent is reachable from
    // the claimed workspace, including the anchor for a worktree child.
    if (asNonEmptyString(parentID) !== caller) return denied('FOREIGN_PARENT');
    const parent = await lookup(caller, inWorktree ? anchor : requestedDirectory);
    if (parent === null) return denied(inWorktree ? 'worktree_parent_unresolved' : 'FOREIGN_PARENT');
    const parentRun = runIDOf(parent);
    if (identity.runID !== null && parentRun !== null && parentRun !== identity.runID) return denied('RUN_MISMATCH');
    return ALLOWED;
  }

  if (operation === CAPABILITY_OPERATIONS.sessionMonitor) {
    // The watch posts its match back into the watched session, so it is a
    // write to that session, not a read: only the caller's own session.
    return asNonEmptyString(sessionID) === caller ? ALLOWED : denied('FOREIGN_SESSION');
  }

  if (operation === CAPABILITY_OPERATIONS.sessionStart || operation === CAPABILITY_OPERATIONS.sessionRead) {
    const target = asNonEmptyString(sessionID);
    if (target === null) return denied('FOREIGN_SESSION');
    if (target === caller) return ALLOWED;
    if (bound !== null && target === bound) {
      // Prompting the bound parent is normal delegation. Reading its full
      // transcript is not: a child does not inherit the parent's context.
      if (operation === CAPABILITY_OPERATIONS.sessionRead && allowParentRead !== true) {
        return denied('PARENT_TRANSCRIPT_FORBIDDEN');
      }
      return ALLOWED;
    }
    const record = await lookup(target, requestedDirectory);
    if (record === null) return denied('FOREIGN_SESSION');
    const targetRun = runIDOf(record);
    if (identity.runID !== null && targetRun !== null && targetRun !== identity.runID) {
      return denied('RUN_MISMATCH');
    }
    const targetParent = asNonEmptyString(record.parentID);
    if (targetParent !== null && targetParent === caller) return ALLOWED;
    if (bound !== null && targetParent === bound) return denied('SIBLING_SESSION');
    return denied('FOREIGN_SESSION');
  }

  if (operation === CAPABILITY_OPERATIONS.taskStart || operation === CAPABILITY_OPERATIONS.taskRead) {
    // A task's recipient owns its output. The caller may address itself (the
    // plugin's normal path) or the task host this server bound. A parent claim
    // from the credential is not a task host.
    const recipient = asNonEmptyString(parentID);
    if (recipient === null) return denied('FOREIGN_PARENT');
    if (recipient === caller) return ALLOWED;
    const host = boundParentOf(boundParent);
    if (host !== null && recipient === host) return ALLOWED;
    return denied('FOREIGN_PARENT');
  }

  return denied('OPERATION_NOT_ALLOWED');
};

const sharedSecretDecision = async ({ parentID, sessionID, boundParent }) => {
  // A bare shared bearer carries no caller identity. It is only accepted
  // when the host itself bound this process to a parent/run; a body or
  // session id chosen by the caller can never stand in for that binding.
  const bound = boundParentOf(boundParent);
  if (bound === null) return denied('UNBOUND_SHARED_SECRET');
  const namedParent = asNonEmptyString(parentID);
  const namedSession = asNonEmptyString(sessionID);
  if (namedParent === null && namedSession === null) return denied('FOREIGN_SESSION');
  if (namedParent !== null && namedParent !== bound) return denied('FOREIGN_PARENT');
  if (namedSession !== null && namedSession !== bound) return denied('FOREIGN_SESSION');
  return ALLOWED;
};

const sharedSecretIdentity = (boundParent) => Object.freeze({
  kind: 'shared-secret',
  credentialID: null,
  callerSessionID: null,
  parentSessionID: boundParentOf(boundParent),
  directory: null,
  worktree: null,
  workspaceID: null,
  runID: null,
  issuedAt: null,
  expiresAt: null,
  lifecycle: 'configured',
  operations: null,
});

/**
 * Validate the presented credential and return the identity it proves. A
 * resolver lets a supervised host that becomes ready after boot mint its own
 * secret; a string stays the operator-configured case.
 */
export const createCapabilityAuthenticator = ({ token, boundParent, now = Date.now } = {}) => {
  const configuredOf = token instanceof Function ? token : () => token;
  return async (presented) => {
    let configured;
    try {
      configured = asNonEmptyString(configuredOf());
    } catch {
      configured = null;
    }
    if (!configured) return { ok: false, reason: 'not-configured' };
    const candidate = asNonEmptyString(presented);
    if (!candidate) return { ok: false, reason: 'missing' };

    if (candidate.startsWith(`${CAPABILITY_CREDENTIAL_PREFIX}.`)) {
      const identity = verifyCapabilityCredential({ credential: candidate, secret: configured, now: now() });
      return identity === null ? { ok: false, reason: 'invalid-credential' } : { ok: true, identity };
    }
    if (!secretsMatch(candidate, configured)) return { ok: false, reason: 'invalid-credential' };
    return { ok: true, identity: sharedSecretIdentity(boundParent) };
  };
};

/** Attach the route's operation to the identity record without mutating it. */
export const identityForOperation = (identity, operation) => {
  if (identity === undefined || identity === null) return identity;
  return Object.freeze({ ...identity, operation });
};

const expired = (identity, nowMs) => identity.expiresAt !== null && identity.expiresAt <= nowMs;

const operationAllowed = (identity, operation) => {
  if (identity.operations === null) return true;
  return identity.operations.includes(operation);
};

export const createCapabilityAuthorizer = ({
  token,
  createClient,
  boundParent,
  now = Date.now,
  allowParentRead = false,
} = {}) => {
  const authenticate = createCapabilityAuthenticator({ token, boundParent, now });
  if (!(token instanceof Function) && !asNonEmptyString(token)) {
    const deny = async () => false;
    deny.detailed = async () => denied('UNAUTHORIZED');
    return deny;
  }

  const detailed = async ({ token: presented, identity: suppliedIdentity, operation, parentID, sessionID, directory } = {}) => {
    let identity = suppliedIdentity;
    if (identity === undefined || identity === null) {
      const authenticated = await authenticate(presented);
      if (!authenticated.ok) return denied('UNAUTHORIZED');
      identity = authenticated.identity;
    }
    if (expired(identity, now())) return denied('EXPIRED');
    if (!operationAllowed(identity, operation)) return denied('OPERATION_NOT_ALLOWED');

    if (identity.kind === 'scoped') {
      if (!identity.operations.includes(operation)) return denied('OPERATION_NOT_ALLOWED');
      return scopedDecision({
        identity,
        operation,
        parentID,
        sessionID,
        directory,
        createClient,
        boundParent,
        allowParentRead,
      });
    }

    return sharedSecretDecision({ parentID, sessionID, directory, createClient, boundParent });
  };

  // The boolean contract stays for existing callers; routes read the named
  // reason through `detailed` when they need to answer with a specific code.
  const authorize = async (input) => (await detailed(input)).allowed === true;
  authorize.detailed = detailed;
  return authorize;
};
