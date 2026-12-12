# Agent Workspace security and operations

## Credential and identity fix

The Phase 0 defect was a capability API that trusted any non-empty bearer, left
`/monitor` and `/session/read` outside authorization, and used one shared secret
without a caller identity. The current boundary has four parts.

### 1. Every capability route authenticates before a side effect

`packages/web/server/lib/capability-api/credentials.js` verifies one of two
credential shapes:

- a scoped `cap1.<claims>.<hmac-sha256>` credential minted from host-derived
  claims (`sub`, optional `par`, `dir`/`wt`, optional `run`, `ops`, `iat`,
  `exp`; maximum 10 minutes, default 2);
- the legacy configured shared secret, compared in constant time.

A missing, malformed, mis-signed, expired, future-issued, over-long or
foreign-signed credential is refused before the JSON body is parsed or any
route operation runs. An unconfigured router denies everything.

### 2. Identity is host-derived, never model-supplied

The verified claims become the identity record: caller session, parent, workspace,
worktree, run, expiry, lifecycle and operation list. Body fields may name a
target, never the caller, run or expiry. The route adds the operation before
authorization.

### 3. Ownership is per operation

| Operation | Rule |
| --- | --- |
| `session.create` | parent is the caller, exists in the claimed workspace, and matches the credential run when both name one; the requested/inherited agent must pass the host allowlist; creation goes through the canonical factory and read-back |
| `session.start` | the caller's own session, a direct child, or the bound parent |
| `session.read` | own session or direct child; the bound parent needs `allowParentRead`; sibling/cross-run refused |
| `session.monitor` | the caller's own session only; a directory and valid command are required; NUL/over-long commands and invalid filters are refused before spawn |
| `task.start` / `task.read` | the caller or the server-bound task host; a body-supplied caller/run is stripped |

A worktree child is authorized against the anchor and the worktree. If the
parent resolves in neither, creation fails `worktree_parent_unresolved` before
any session exists.

### 4. The agent-tool callback is caller-bound

The first Phase 8 suite proved a real MCP-like subprocess inherited
`ALCODE_AGENT_TOOL_TOKEN`, and the host accepted it for a foreign session. The
fix in `packages/web/server/lib/agent-tool/runtime.js`:

- the plugin reads the URL/token at module load, stores them in a
  `globalThis` slot for reloads, and deletes both environment keys before tools
  or MCP run;
- every call carries `agt1.<claims>.<hmac-sha256>` with
  `{v:1, sub: sessionID, iat, exp}`; the host verifies the HMAC in constant
  time, the lifetime, and the `sub` claim;
- a missing/expired/mis-signed credential is 401; a body session that differs
  from the proven session is 403 `CALLER_SESSION_MISMATCH` before `execute`;
- the executor receives the proven session and cannot be overridden by body
  fields.

No per-agent tool allowlist or MCP deny was added, and no other guard changed.

## Security invariants

1. The capability and agent-tool secrets never appear in logs, transcripts,
   errors or MCP child environments.
2. A valid credential is not arbitrary shell permission; the existing command
   controls and cwd rules still apply.
3. One approval binds one action, one target and one integrated-candidate
   revision; changing the candidate requires a new approval.
4. Only a host-verified user can decide; agent/system/requesting-session
   approval is refused. Expired or denied approval leaves the action
   unexecuted.
5. The approval authority fails closed on a missing key, malformed record,
   foreign workspace or bad MAC.
6. Shared tool/MCP parity is a capability rule, not a security exception:
   credential isolation is host-side and never removes a tool or MCP server.

## Operating notes

- The capability route lives outside `/api`; the shipped container binds it
  publicly. Keep `ALCODE_CAPABILITY_TOKEN` set to a generated/operator value and
  treat the route as a network boundary. The network suite runs a real
  `0.0.0.0` listener in a child process.
- Approval records default to `~/.alcode/verification-approvals`;
  `ALCODE_APPROVAL_AUTHORITY_DIR` overrides the root. The key is created by the
  first approving writer, never by a read.
- The agent-tool secret is stored in the OpenCode plugin process memory. Code
  executing inside that process is trusted; MCP subprocesses and agent children
  are not and no longer receive it.
- A workspace run's state lives under the team-core state directory. Use the
  supervisor's pause/cancel to stop owned work; never reset or clean the user's
  checkout, and never delete retained worktrees to "tidy" a cancelled run.
- Corrupt state, a corrupt sidecar, a corrupt snapshot or a broken artifact
  hash fails visibly with a typed error. Do not replace it with an empty read.

## Verification commands

Run from the repository root:

```sh
bun scripts/qa/agent-workspace-regression.mjs
bun scripts/qa/agent-workspace-acceptance.mjs
```

The regression orchestrator runs 13 layers: credential/identity, agent-tool
caller binding and MCP extractability, shared tool/MCP parity, snapshots,
isolation/recovery, finance known answers, concurrent claims/caps, gate and
approval, messaging membership, solo/legacy-double regression, UI/i18n and a
large-run performance budget. The acceptance harness runs 25 isolated
scenarios, including R2-1..R2-21, with its own temp root, loopback port,
credential, simulated provider and cleanup.

## Residual risks

1. **Shared bearer in plugin memory.** The scoped credential is signed with a
   host-wide secret held in the plugin process, not issued per child by the
   host. A compromised process can mint credentials for its own lifetime.
2. **Configured token at the OS level.** A same-user process able to read
   `/proc/<pid>/environ` can read an operator-set
   `ALCODE_CAPABILITY_TOKEN`. The default path generates a per-process token.
3. **Same-user approval authority.** Host and children run as the same OS user.
   A child with unrestricted `bash` can read or replace the authority key.
   Closing this needs OS-level isolation (separate user/container), not a code
   check.
4. **Agent-tool memory copy.** The agent-tool secret lives in the plugin process
   and its `globalThis` reload slot. It is no longer in the environment, but a
   compromise inside the OpenCode process itself is in trust.
5. **Non-Git workspaces are not isolated.** The controller keeps the earlier
   behavior when no checkout exists; the workspace does not claim per-worker
   isolation there.
6. **No paid model quality proof.** The acceptance harness uses a simulated
   deterministic engine. It proves orchestration, storage, gates and evidence
   wiring, not a provider's output quality or cost.
7. **Unpriced usage.** A session with tokens and no reported cost is marked
   `unpriced`; the run cost is a lower bound, not a zero bill.
8. **XLSX formulas are unsupported.** The Finance pack accepts CSV/JSON and the
   closed formula subset. Full spreadsheet formula parsing needs a dependency
   and approval decision.
9. **Production route wiring.** The start route is not mounted; the run-view and
   usage routes are conditional; there is no artifact HTTP route. An operator
   must not treat the composer entry as a working start path.
10. **No consequential-action executor.** The approval gate is implemented and
    tested, but no push/merge/deploy/send/pay/trade action calls it yet.
11. **Cross-process control.** Controller start and supervisor pause/cancel are
    serialized within one server process; two server processes acting on one
    run are not.

These residuals are also listed in
`../../../.omo/evidence/agent-workspace/task-41/README.md` with their evidence and
scope.
