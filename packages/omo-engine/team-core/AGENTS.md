# team-core — Team-Mode Domain Primitives (Core)

**Generated:** 2026-06-16 (updated 2026-12-03)

## OVERVIEW

Harness-neutral domain primitives for team-mode: registry, mailbox, tasklist, state store, workspace metadata, worktree, and tmux layout. Consumed by the OpenCode adapter at [omo-opencode team runtime](../omo-opencode/src/team/runtime.ts) (gated on `team_mode.enabled`). Package: `@oh-my-opencode/team-core`.

## DOMAIN PRIMITIVES

| Area | Files | Purpose |
|------|-------|---------|
| **Registry** | `team-registry/paths.ts`, `loader.ts`, `validator.ts`, `team-spec-input-normalizer.ts` | Discover/load `config.json` from `~/.omo/teams/{name}/` and `<project>/.omo/teams/{name}/`. Validate member eligibility, hyperplan composition, and path traversal guards. |
| **Mailbox** | `team-mailbox/send.ts`, `inbox.ts`, `poll.ts`, `ack.ts`, `reservation.ts` | Async member messaging with payload caps, broadcast gating, unread polling, delivery reservations, and pending-delivery recovery. |
| **Tasklist** | `team-tasklist/store.ts`, `list.ts`, `get.ts`, `claim.ts`, `update.ts`, `dependencies.ts`, `graph.ts`, `admission.ts`, `task-metadata.ts` | Shared task CRUD with atomic claiming, dependency tracking, status transitions, whole-graph validation/persistence, admission selection, cap projection, reassignment audit and failed-disposition annotation. |
| **State Store** | `team-state-store/store.ts`, `locks.ts`, `resume.ts`, `runtime-cleanup.ts`, `session-liveness.ts` | Durable runtime `state.json` with atomic file locks, allowed status transitions, resume/recovery, and stale-run cleanup. |
| **Workspace Store** | `team-workspace-store/store.ts`, `records.ts`, `anchor.ts`, `schemas.ts` | Versioned `workspace.json` product metadata over the same run directory, immutable agent snapshot/baseline/integration records, and the anchor-session pointer. No second run store. |
| **Worktree** | `team-worktree/manager.ts`, `cleanup.ts` | Per-member git worktree creation, validation, and orphan removal. |
| **Tmux Layout** | `team-layout-tmux/layout.ts`, `resolve-caller-tmux-session.ts`, `rebalance-team-window.ts`, `sweep-stale-team-sessions.ts` | Optional tmux focus + grid pane layout, stale session sweep, and pane cleanup. |

## STORAGE

With the standalone team-core default base directory, team specs live under `~/.omo/teams/{name}/config.json` (user) and `<project>/.omo/teams/{name}/config.json` (project), runtime state, mailbox inboxes, and tasks under `~/.omo/runtime/{teamRunId}/`, and worktrees under `~/.omo/worktrees/{teamRunId}/{member}/` (`src/team-registry/paths.ts`). Senpi overrides this base directory as described below.

## On-disk layout (consumed by omo-desktop)

For senpi-task projects, `resolveStateDir(config)` defaults to `<agent dir>/projects/<folder>-<path hash>/senpi-task` (or a project's pre-existing `.omo/senpi-task`), unless `task.state_dir` is configured (`packages/senpi-task/src/store/state-dir.ts`). The senpi team storage base is `<stateDir>/teams` (`packages/senpi-task/src/team/storage.ts`, `teamStorageBaseDir`). The runtime state file is therefore `<stateDir>/teams/runtime/<teamRunId>/state.json`, or concretely `<agent dir>/projects/<folder>-<path hash>/senpi-task/teams/runtime/<teamRunId>/state.json` by default (`src/team-registry/paths.ts`, `getRuntimeStateDir`; `src/team-state-store/store.ts`, `getStatePath`).

Senpi-task child records live at `<stateDir>/tasks/<task_id>.json` (`packages/senpi-task/src/store/record-store.ts`). Each `st_*.json` file is a `TaskRecord` (`packages/senpi-task/src/state/types.ts`): identity fields include `task_id`, `parent_session_id`, `root_session_id`, and optional `child_session_id` (the spawned child's own session id, written from the spawn handle at launch and kept across reattach/resume rewrites). External readers join a grandchild session (`parent_session_id`) back to its parent task via `child_session_id`. The field is optional so records written before it was persisted still parse.

The JSON follows `RuntimeStateSchema` in `src/types.ts`: `version: 1`, UUID `teamRunId`, `teamName`, `specSource`, epoch-ms `createdAt`, `status`, optional `leadSessionId`, optional `tmuxLayout`, `members`, `shutdownRequests`, and `bounds`. The optional accounting caps round-trip in `bounds` (`maxTokensPerRun`, `maxCostUsdPerRun`, `maxTurnsPerRun`, `maxToolCallsPerRun`, `maxRetriesPerRun`, `maxWorktreesPerRun` and their per-agent equivalents). An omitted cap is unlimited, so state written before caps existed still parses; the workspace usage service reads only the persisted snapshot, never live settings. Each member has `name`, optional `sessionId`, `agentType: "leader" | "general-purpose"`, optional `subagent_type`, optional `category`, optional `model`, `status`, optional `worktreePath`, and runtime injection fields. `model` uses `providerID` and `modelID` (plus optional variant/reasoning parameters), not the task record's resolved-model naming. The external-reader member projection is `members[{name, sessionId, agentType, subagent_type, category, model, status, worktreePath}]`; absent optional routing/model metadata must remain absent rather than be inferred.

Workspace product metadata lives beside the runtime state at `<stateDir>/teams/runtime/<teamRunId>/workspace.json` (`WorkspaceMetadataSchema` in `src/team-workspace-store/schemas.ts`; `createWorkspaceMetadata`, `loadWorkspaceMetadata`, `updateWorkspaceMetadata` in `store.ts`). It owns the goal, team/workflow/agent-snapshot references, the Auto/explicit team-selection reason, artifact and evidence refs, baseline and integration-candidate ids, caps and approvals. The workflow reference carries `workflowId`, optional `workflowVersion`, and the paired `workflowSnapshotId`/`workflowSnapshotHash`; the pair is rejected when only one side is present. The persisted caps include the resolved `maxMembers` and `maxParallelMembers` decision alongside the product caps; task states are never copied here. Members, sessions, messages and status stay authoritative in `state.json`, the tasklist and inboxes; the sidecar schema is strict and rejects a `members` or `messages` key. Reads fail with `WorkspaceMetadataError` when the sidecar is missing or corrupt instead of returning empty metadata. Updates run under `workspace.lock` in the same runtime directory and require the revision to advance by exactly one while `teamRunId`, `version` and `createdAt` stay fixed. `workspace.json` is created once and never overwritten silently.

Immutable records are files in the same run directory: `snapshots/agents/<snapshotId>.json`, `baselines/<baselineId>.json` and `integration/<candidateId>.json`. Each is a versioned envelope (`WorkspaceRecordSchema`) with `kind`, `teamRunId`, `id`, `createdAt`, a SHA-256 `contentHash` over canonical JSON, and the record `content`. The id defaults to the content hash. Writing the same id and content is idempotent; writing different content under an existing id throws `WorkspaceRecordConflictError`; a corrupt file, a mismatched identity or a broken content hash throws `WorkspaceRecordError`.

The anchor session carries only `metadata.alcode.workspaceRun = { teamRunId, status, updatedAt }` (`buildWorkspaceRunAnchor`, `readWorkspaceRunAnchor`, `workspaceRunAnchorPatch` in `anchor.ts`). The status is the team-core runtime status; run bodies never live in session metadata, and forks clear the pointer.

The tasklist directory is `<stateDir>/teams/runtime/<teamRunId>/tasks` (`src/team-registry/paths.ts`, `getTasksDir`; `src/team-tasklist/store.ts`). Each task file is `<stateDir>/teams/runtime/<teamRunId>/tasks/<id>.json`, with a decimal tasklist id distinct from senpi's `st_*` ids (`src/team-registry/paths.ts`, `getTaskFilePath`; `src/team-tasklist/store.ts`). `listTasks` (`src/team-tasklist/list.ts`) parses non-hidden JSON files as `TaskSchema` (`src/types.ts`): `version: 1`, `id`, `subject`, `description`, optional `activeForm`, `status`, optional `owner`, `blocks`, `blockedBy`, optional `metadata`, epoch-ms `createdAt` and `updatedAt`, and optional `claimedAt`. Missing dependency arrays default to empty.

The workspace graph is an extension of that same tasklist, never a second store or scheduler. `validateTaskGraph`/`createTaskGraph` (`src/team-tasklist/graph.ts`) parse stable planner ids, merge `blocks` and `blockedBy` into one edge set, reject duplicate ids, unknown dependencies, cycles and a task-count cap, then persist every task under the tasklist lock before dispatch. Stable planner ids live in `metadata.taskKey`; the file id stays decimal because the existing path guard and claim lock require it, and `blocks`/`blockedBy` store the decimal ids. `metadata.blockedByKeys`/`blocksKeys` keep the planner view; `loadTaskGraph` re-checks the persisted edges. `selectReadyTasks` (`src/team-tasklist/admission.ts`) admits only pending, claimable tasks with one task per owner, free run slots and non-intersecting write scopes. `projectTaskCapState` derives running/queued/blocked/completed task states and the available slot count from the same files without writing; the run cap is the resolved `maxParallelMembers`, so a full cap leaves the ready frontier queued instead of failing it. `buildTaskClaimMetadata` records the attempt, child session and claim audit in the same atomic claim write; `reassignTask` returns an errored task to `pending` for a new owner, advances the attempt and keeps the old owner/session/reason in `metadata.assignmentHistory`; `annotateTask` merges supervision metadata under the same claim lock without changing lifecycle status, so a lost owner past its retry policy can be recorded as failed.

A member mailbox inbox is `<stateDir>/teams/runtime/<teamRunId>/inboxes/<memberName>` (`src/team-registry/paths.ts`, `getInboxDir`; `packages/senpi-task/src/team/storage.ts`, `resolveTeamMemberInboxDir`). Unread files are `<messageId>.json` (`src/team-mailbox/send.ts`); `listUnreadMessages` reads non-hidden JSON files and sorts by timestamp (`src/team-mailbox/inbox.ts`). Each file follows `MessageSchema` (`src/types.ts`): `version: 1`, UUID `messageId`, `from`, `to`, `kind`, `body`, optional `summary`, optional `references`, positive epoch-ms `timestamp`, optional UUID `correlationId`, and optional `color`. During delivery the same directory holds `.delivering-<messageId>.json`; acknowledged history is under `processed/<messageId>.json` (`src/team-mailbox/reservation.ts`, `src/team-mailbox/ack.ts`). These are not unread messages; external history readers should deduplicate by `messageId`.

## NOTES

- **98 TypeScript files** across the 7 primitives plus shared top-level modules (`types.ts`, `config.ts`, `logger.ts`, `member-parser.ts`, `session-client.ts`, `shell-quote.ts`, `tolerant-fsync.ts`, `resolve-caller-team-lead.ts`).
- **Zod schemas** in `types.ts` define `TeamSpec`, `Member`, `Message`, `Task`, `RuntimeState`, and `AGENT_ELIGIBILITY_REGISTRY`; workspace sidecar, immutable record and anchor schemas live in `team-workspace-store/schemas.ts`.
- **Eligible agents** are sisyphus, atlas, sisyphus-junior, and hephaestus (conditional). Hard-reject agents are blocked at parse time. `validateWorkspaceSpec` is the separate workspace policy: it keeps the shared structural checks but delegates membership to the workspace registry and never consults `AGENT_ELIGIBILITY_REGISTRY`; the legacy `validateSpec` is unchanged.
- **Atomic writes** via `team-state-store/locks.ts`: temp file + rename, with file-based locking for task claims and state transitions.
- Parent: [`packages/AGENTS.md`](../AGENTS.md).

## QA

```sh
bun run typecheck        # tsgo --noEmit -p tsconfig.json
bun test src/*.test.ts src/**/*.test.ts
```

`team-layout-tmux/live-tmux-smoke.test.ts` is opt-in via `OMO_LIVE_TMUX=1` (it fakes `TMUX`/`TMUX_PANE` itself); the rest run filesystem-backed against temp dirs.
