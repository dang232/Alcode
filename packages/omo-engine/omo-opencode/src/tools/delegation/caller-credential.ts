/**
 * caller-credential.ts — mints the short-lived, caller-bound credential the
 * plugin presents to the capability API.
 *
 * The claims come from `OmoAuthenticatedCaller` (the host's second execute
 * argument), never from tool arguments: a model can choose an operation, but
 * it cannot choose the session it is. The HMAC uses the capability secret the
 * host already published, so the host can verify integrity without a second
 * key-exchange.
 *
 * Format (shared with `packages/web/server/lib/capability-api/credentials.js`):
 * `cap1.<base64url(claims)>.<base64url(hmac-sha256(secret, "cap1."+payload))>`.
 */

import { createHmac } from "node:crypto"

import type { OmoAuthenticatedCaller } from "./host-capabilities.ts"

const CALLER_CREDENTIAL_PREFIX = "cap1"
const CALLER_CREDENTIAL_TTL_MS = 120_000

export type CapabilityOperation =
  | "session.create"
  | "session.start"
  | "session.read"
  | "session.monitor"
  | "task.start"
  | "task.read"

interface CallerCredentialClaims {
  readonly v: 1
  readonly sub: string
  readonly ops: readonly CapabilityOperation[]
  readonly iat: number
  readonly exp: number
  readonly dir?: string
  readonly wt?: string
  readonly run?: string
  readonly par?: string
}

interface CallerCredentialClaimsDraft {
  v: 1
  sub: string
  ops: CapabilityOperation[]
  iat: number
  exp: number
  dir?: string
  wt?: string
  run?: string
  par?: string
}

interface CallerCredentialInput {
  readonly secret: string
  readonly caller: OmoAuthenticatedCaller
  readonly operation: CapabilityOperation
  readonly issuedAt?: number
  readonly expiresAt?: number
  readonly runID?: string
  readonly parentSessionID?: string
}

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

export const signCallerCredential = ({
  secret,
  caller,
  operation,
  issuedAt = Date.now(),
  expiresAt = issuedAt + CALLER_CREDENTIAL_TTL_MS,
  runID,
  parentSessionID,
}: CallerCredentialInput): string => {
  const key = nonEmpty(secret)
  const sessionID = nonEmpty(caller.sessionID)
  if (key === undefined) throw new Error("a capability secret is required to sign a caller credential")
  if (sessionID === undefined) throw new Error("an authenticated caller session is required to sign a credential")

  const directory = nonEmpty(caller.directory)
  const worktree = nonEmpty(caller.worktree)
  if (directory === undefined && worktree === undefined) throw new Error("an authenticated caller workspace is required to sign a credential")
  const run = nonEmpty(runID)
  const parent = nonEmpty(parentSessionID)
  const claims: CallerCredentialClaimsDraft = {
    v: 1,
    sub: sessionID,
    ops: [operation],
    iat: issuedAt,
    exp: expiresAt,
  }
  if (directory !== undefined) claims.dir = directory
  if (worktree !== undefined) claims.wt = worktree
  if (run !== undefined) claims.run = run
  if (parent !== undefined) claims.par = parent
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")
  const signature = createHmac("sha256", key).update(`${CALLER_CREDENTIAL_PREFIX}.${payload}`).digest("base64url")
  return `${CALLER_CREDENTIAL_PREFIX}.${payload}.${signature}`
}
