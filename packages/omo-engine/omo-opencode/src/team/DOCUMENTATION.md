# Native team adapter

## Ownership

This folder adapts the harness-neutral `team-core` run, mailbox, tasklist and
state store to native OpenCode child sessions. `runtime.ts` owns team
create/rollback/resume; `spawn-members.ts` owns one member start request;
`messaging.ts` owns run-scoped sender/recipient checks over the existing
team-core mailbox; `member-extension.ts` owns the member environment contract.

It owns no session creation, mailbox store, task store or scheduler. Those stay
with the Workspace canonical session factory, `team-core` and the controller.

## Invariants

1. `createAndStartMember` is required. The adapter never calls
   `session.create`; the starter is the Workspace factory, which reads the
   created session back and fails before prompting when the requested
   agent/model was not applied. A worktree member passes both its anchor and
   worktree directory.
2. A member start reports `member_extension_not_applied` when the starter
   cannot apply `OMO_TEAM_MEMBER`, `OMO_TEAM_MEMBER_TASK_ID` and
   `OMO_TEAM_CONFIG` per session. The gap is a named field, never a silent
   downgrade; delivery then uses the SDK prompt queue (`delivery: steer|queue`)
   while the durable team-core mailbox records stay authoritative.
3. Messaging checks both sender and recipient against this run's roster, refuses
   an explicit foreign run id, enforces the 32 KiB body cap before writing,
   treats a repeated `messageId` as idempotent, and filters caller-declared
   isolated members such as a judge or reviewer.
4. There is no second transport, mailbox, message store or event hub. The
   adapter writes and reads the team-core inbox and processed ledger.

## Decisions

### Why native members use host injection

Native OpenCode children share one server process environment, so
`OMO_TEAM_*` cannot be scoped to one member. The host therefore delivers the
same durable message through the SDK prompt queue and reports the missing
extension as a named gap. Rejected: claiming the extension was applied, or
starting a second mailbox for native members.

### Why the starter is a required dependency

The team adapter used to create and prompt its own child. That bypassed the
factory's applied-agent/model read-back and worktree authorization, and it made
a second session-creation path. Requiring `createAndStartMember` makes a
missing seam fail closed instead of silently creating an unverified child.
Rejected: an optional starter that falls back to `session.create`.

### Why membership lives in this adapter, not the mailbox

The mailbox is harness-neutral and can serve non-workspace teams. Run
membership, payload policy and judge isolation are native-team rules layered on
top, so they stay here while the mailbox remains the one durable transport.
Rejected: adding Workspace-only fields to the mailbox schema.
