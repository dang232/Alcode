# capability-api

## Ownership

This module owns the bearer-authenticated delegation surface used by the V2 plugin: credential
verification (`credentials.js`), the identity/authorization decision (`authorization.js`), the
express routes (`routes.js`), the mount point (`index.js`) and the task proxies. It does not own the
engine session/transcript implementation, the task manager, the monitor spawner or the global
approval guards; those are injected by the route assembly in
`packages/web/server/lib/opencode/feature-routes-runtime.js`.

## Invariants

- A credential is verified before the JSON body is parsed and before any injected operation runs.
  An unconfigured router refuses every request; a missing, malformed, expired, future-issued,
  over-long or foreign-signed credential is a 401 with no side effect.
- Identity comes only from the credential. A body may name an operation target (a parent or
  session id), never the caller, run, expiry or operation the credential proves.
- Authorization is per operation, not "a valid token may name any session":
  - `session.create`: the parent must be the caller, exist in the claimed workspace, and (when both
    sides record a run) belong to the caller's run. An explicitly requested or inherited agent must
    pass the host allowlist.
  - `session.start`: the caller's own session, a direct child of the caller, or the caller's bound
    parent.
  - `session.read`: the caller's own session or a direct child. Reading the bound parent's
    transcript needs `allowParentRead: true`; a sibling or another run is refused.
  - `session.monitor`: the caller's own session only.
  - `task.start` / `task.read`: the caller or the server-bound task host, never an arbitrary parent.
- Create reads the child back after creation. A missing read-back, a different applied agent/model,
  or a different parent attribution is a 502 (`SESSION_READBACK_FAILED`, `AGENT_NOT_APPLIED`,
  `MODEL_NOT_APPLIED`, `PARENT_ATTRIBUTION_MISMATCH`); it is never reported as a successful create.
- Create goes through `agent-workspace/sessions.js` (`createWorkspaceSession`), the canonical
  child-session seam. The route still owns authentication, authorization, the allowlist and parent
  inheritance; the factory owns the create and the read-back. No route or controller calls
  `session.create` itself.
- A worktree child is authorized against the anchor workspace as well as the worktree. When the
  parent cannot be resolved from either, the refusal is `403 WORKTREE_PARENT_UNRESOLVED` with
  `code: "worktree_parent_unresolved"` before any create.
- `/monitor` requires a directory (body or credential), runs one command with that cwd, rejects NUL
  and over-long commands, and validates the line filter before the spawner is called.
- The legacy configured secret is fail-closed: it is accepted only when the host bound
  the process to a parent (`boundParent`) and the request names that same parent. A body or
  session id alone is `403` (`UNBOUND_SHARED_SECRET`/`FOREIGN_SESSION`) and never authorizes a
  create, read, monitor or task. A per-child `cap1` credential is the normal path.

## Decisions

### Why a named denial reason alongside a boolean

Existing callers and tests consume `authorize(...) === true/false`. Routes need the reason to answer
`worktree_parent_unresolved` instead of a generic 403. The authorizer keeps returning a boolean and
exposes the detailed decision on `.detailed`; route code prefers the detailed form when present.
Rejected: changing the authorizer to always return a struct, which would break every injected
authorizer and the existing contract for no gain.

### Why the parent transcript is denied by default

A caller that can prompt its parent is normal delegation; a caller that can read the parent's full
transcript inherits context it did not request and did not own. The read operation therefore needs an
explicit `allowParentRead`. Rejected: granting read with prompt, because it makes sibling/parent
impersonation indistinguishable from ordinary delegation.

### Why run membership tolerates missing run metadata

Task 7 writes `metadata.alcode.workspaceRun`; task 3 must enforce run membership without depending on
that record existing. When both the credential and the session record name a run, they must match.
When the session has no run yet, the parent/child relation is the ownership evidence. Rejected:
failing every scoped operation whose target has no run metadata, which would make the Phase 0 surface
unusable before task 7.

### Why create verifies the applied selection

The engine can accept a create and apply a default agent or model. Returning `{sessionID, parentID}`
alone cannot distinguish "requested" from "applied". The route reads the child record before
reporting success and returns the applied values. Rejected: trusting the create input, which is the
P0-2 defect this task closes.

### Why the route delegates creation to the workspace factory

The factory is the one place that knows the create input shape, the parent attribution check and the
agent/model read-back. Keeping that logic in the route made every future workspace caller
reimplement it and drift. The route keeps the policy inputs (credential identity, allowlist, parent
inheritance) and maps the factory's named failures onto the capability response. Rejected: a second
create helper in the controller, which would be the second session path this task forbids.

### Why `/monitor` requires a directory

The monitor spawner uses its `cwd` directly. Falling back to the server's working directory would
turn a stolen monitor credential into a command in an unrelated project. The body or the
credential's workspace must name the directory. Rejected: defaulting to `process.cwd()`.
