/**
 * credentials.js — the capability credential format and its verifier.
 *
 * Two credential shapes reach the capability surface:
 *
 * - A scoped credential (`cap1.<payload>.<signature>`) is minted by the host
 *   runtime for one caller and one operation. The payload carries the caller
 *   session and directory from `OmoToolContext`, never from model arguments,
 *   plus the operation, issue time and expiry. The HMAC binds it to the
 *   configured secret, so a model-authored body cannot mint or alter identity.
 * - The legacy configured secret, compared in constant time. It authenticates
 *   the host-wide delegation surface but carries no caller identity, so it can
 *   only authorize the session it explicitly names.
 *
 * The secret never leaves this module: it is an HMAC key and a comparison
 * operand, never part of an identity record, an error or a log line.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { asNonEmptyString, isPlainObject } from '../shared/guards.js';

export const CAPABILITY_CREDENTIAL_PREFIX = 'cap1';
const CAPABILITY_CREDENTIAL_VERSION = 1;
export const CAPABILITY_CREDENTIAL_MAX_TTL_MS = 10 * 60 * 1000;
const CAPABILITY_CREDENTIAL_CLOCK_SKEW_MS = 60 * 1000;

const MAX_CREDENTIAL_LENGTH = 8192;

/** The operation vocabulary a scoped credential may declare. */
export const CAPABILITY_OPERATIONS = Object.freeze({
  sessionCreate: 'session.create',
  sessionStart: 'session.start',
  sessionRead: 'session.read',
  sessionMonitor: 'session.monitor',
  taskStart: 'task.start',
  taskRead: 'task.read',
});

const KNOWN_OPERATIONS = new Set(Object.values(CAPABILITY_OPERATIONS));

const digestOf = (value) => createHash('sha256').update(value, 'utf8').digest();

/** Constant-time whether two secrets match, independent of their lengths. */
export const secretsMatch = (presented, configured) => {
  const left = asNonEmptyString(presented);
  const right = asNonEmptyString(configured);
  if (!left || !right) return false;
  return timingSafeEqual(digestOf(left), digestOf(right));
};

const signatureOf = (secret, payload) =>
  createHmac('sha256', secret).update(`${CAPABILITY_CREDENTIAL_PREFIX}.${payload}`).digest();

const isTimestamp = (value) => Number.isSafeInteger(value) && value > 0;

/**
 * Mint a scoped credential. `callerSessionID` and `directory` must come from
 * the host's authenticated caller context; `operations` is the exhaustive list
 * of operations this credential may perform.
 */
export const signCapabilityCredential = ({
  secret,
  callerSessionID,
  operations,
  directory,
  worktree,
  runID,
  parentSessionID,
  issuedAt = Date.now(),
  expiresAt = issuedAt + 120_000,
} = {}) => {
  const key = asNonEmptyString(secret);
  const caller = asNonEmptyString(callerSessionID);
  if (!key || !caller) throw new Error('a capability credential needs a secret and a caller session');
  if (!asNonEmptyString(directory) && !asNonEmptyString(worktree)) throw new Error('a capability credential needs a workspace');
  if (!Array.isArray(operations) || operations.length === 0) throw new Error('a capability credential needs at least one operation');
  if (operations.some((operation) => !KNOWN_OPERATIONS.has(operation))) throw new Error('a capability credential named an unknown operation');
  if (!isTimestamp(issuedAt) || !isTimestamp(expiresAt) || expiresAt <= issuedAt) throw new Error('a capability credential needs a bounded lifetime');
  if (expiresAt - issuedAt > CAPABILITY_CREDENTIAL_MAX_TTL_MS) throw new Error('a capability credential lifetime is too long');

  const normalizedParent = asNonEmptyString(parentSessionID);
  const normalizedDirectory = asNonEmptyString(directory);
  const normalizedWorktree = asNonEmptyString(worktree);
  const normalizedRun = asNonEmptyString(runID);
  const claims = {
    v: CAPABILITY_CREDENTIAL_VERSION,
    sub: caller,
    ops: [...operations],
    iat: issuedAt,
    exp: expiresAt,
  };
  if (normalizedParent !== null) claims.par = normalizedParent;
  if (normalizedDirectory !== null) claims.dir = normalizedDirectory;
  if (normalizedWorktree !== null) claims.wt = normalizedWorktree;
  if (normalizedRun !== null) claims.run = normalizedRun;
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${CAPABILITY_CREDENTIAL_PREFIX}.${payload}.${signatureOf(key, payload).toString('base64url')}`;
};

/**
 * Verify a scoped credential and turn its claims into the host-derived
 * identity record. Returns null for anything malformed, mis-signed, expired,
 * future-issued, over-long or outside the known operation vocabulary.
 */
export const verifyCapabilityCredential = ({ credential, secret, now = Date.now() } = {}) => {
  const key = asNonEmptyString(secret);
  const token = asNonEmptyString(credential);
  if (!key || !token || token.length > MAX_CREDENTIAL_LENGTH) return null;

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== CAPABILITY_CREDENTIAL_PREFIX) return null;
  const payload = parts[1];
  const signature = parts[2];

  const expected = signatureOf(key, payload);
  const presented = Buffer.from(signature, 'base64url');
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(claims) || claims.v !== CAPABILITY_CREDENTIAL_VERSION) return null;

  const caller = asNonEmptyString(claims.sub);
  const operations = Array.isArray(claims.ops) ? claims.ops : null;
  if (!caller || operations === null || operations.length === 0) return null;
  if (operations.some((operation) => !KNOWN_OPERATIONS.has(operation))) return null;
  if (!isTimestamp(claims.iat) || !isTimestamp(claims.exp)) return null;
  if (claims.exp <= now) return null;
  if (claims.iat > now + CAPABILITY_CREDENTIAL_CLOCK_SKEW_MS) return null;
  if (claims.exp - claims.iat > CAPABILITY_CREDENTIAL_MAX_TTL_MS) return null;

  const directory = asNonEmptyString(claims.dir);
  const worktree = asNonEmptyString(claims.wt);
  if (directory === null && worktree === null) return null;
  return Object.freeze({
    kind: 'scoped',
    credentialID: asNonEmptyString(claims.jti),
    callerSessionID: caller,
    parentSessionID: asNonEmptyString(claims.par),
    directory,
    worktree,
    workspaceID: worktree ?? directory,
    runID: asNonEmptyString(claims.run),
    issuedAt: claims.iat,
    expiresAt: claims.exp,
    lifecycle: 'scoped',
    operations: Object.freeze([...operations]),
  });
};
