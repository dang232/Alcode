# Agent Workspace architecture

## Shape

One deterministic Workspace Controller drives one existing `team-core` team run
over real native OpenCode child sessions. There is no second agent runtime,
task engine, prompt store, mailbox, MCP stack or event hub.

```
goal
  → controller.start (workspace sidecar, baseline, snapshots, task graph)
  → native team adapter (team-core runtime)
  → canonical session factory (sessions.js)
  → OpenCode session.create + agent/model read-back
  → task admission/claims → child sessions
  → integration candidate → quality gate → approvals
  → run-view + workspace events
```

## Owning modules

| Area | Owner |
| --- | --- |
| Controller, sidecar orchestration, Auto selection | `packages/web/server/lib/agent-workspace/controller.js` |
| Canonical child-session factory | `packages/web/server/lib/agent-workspace/sessions.js` |
| Shared tool/MCP environment (host side) | `packages/web/server/lib/agent-workspace/tool-environment.js`; `packages/web/server/lib/opencode/mcp.js` |
| One tool policy and registry | `packages/omo-engine/omo-opencode/src/shared/agent-tool-policy.ts`; `packages/omo-engine/omo-opencode/src/plugin/tool-registry.ts` |
| Team runtime, mailbox, tasklist, state | `packages/omo-engine/team-core/` |
| Native team adapter | `packages/omo-engine/omo-opencode/src/team/` |
| Contracts and wire schemas | `packages/web/server/lib/agent-workspace/contracts.js`; UI mirror `packages/ui/src/lib/agentWorkspaceContracts.ts` |
| Agent Library and snapshots | `packages/web/server/lib/agent-workspace/library.js`, `snapshots.js`, `routes.js` |
| AI HR, Factory, lifecycle | `ai-hr.js`, `factory.js`, `lifecycle.js`, `lifecycle-routes.js` |
| Team/workflow registries and packs | `teams.js`, `workflows.js`, `*-pack.js` |
| Artifacts and isolation | `artifacts.js`, `isolation.js` |
| Supervision, accounting, gate, approvals | `supervisor.js`, `usage.js`, `quality-gate.js`, `approvals.js` |
| Events and run view | `events.js`, `run-view.js`; `packages/web/server/lib/event-stream/`; `packages/ui/src/sync/workspace-state.ts`; `packages/ui/src/components/workspace/` |
| Composer and Manage UI | `packages/ui/src/components/chat/composer/workspace/`; `packages/ui/src/components/sections/manage/` |

## Persistence

The run keeps team-core authoritative member, session and status data in
`<stateDir>/teams/runtime/<teamRunId>/state.json`, tasks in the same run's
`tasks/` directory, and messages in `inboxes/<member>/`.

A strict versioned sidecar at `.../workspace.json` owns product metadata: goal,
team/workflow/agent-snapshot references, selection reason, artifact/evidence
refs, baseline and integration-candidate ids, caps and approvals. It rejects
`members` and `messages` keys and advances by one revision under a lock.

Immutable records live beside it:

- `snapshots/agents/<snapshotId>.json`
- `baselines/<baselineId>.json`
- `integration/<candidateId>.json`

Each record is a versioned envelope with a SHA-256 content hash. The same id and
content is idempotent; different content under the same id is a conflict; a
corrupt object fails visibly.

The anchor session carries only
`metadata.alcode.workspaceRun = { teamRunId, status, updatedAt }`. Run bodies
never enter session metadata, and forks clear the pointer.

## Contracts and snapshots

`AgentDefinition` is the current library view keyed by `agentName`; it does not
duplicate the prompt or model, which stay in the existing OpenCode agent config.
`AgentDefinitionSnapshot` is the immutable execution view: instructions, model
and fallback provenance, parameters, skills/knowledge versions, output
contract, tags/domains and precedence.

A run or instance references a snapshot by id **and** content hash. Editing a
definition writes a new version and snapshot; it never mutates an old one. The
library keeps global version history, while a run gets its own per-run
`agent_snapshot` record for recovery.

Team and workflow definitions are versioned the same way. A run pins the exact
team/workflow versions and snapshot ids it started with.

## Canonical session creation

`createWorkspaceSession` is the only Workspace child-creation seam. It accepts
agent, model, parameters/variant, definition snapshot, run/task context, parent
identity and workspace/worktree directory. It creates through the server's
directory-scoped client, reads the session back, and fails
`agent_not_applied`, `model_not_applied` or `parent_attribution_mismatch` before
any prompt. A worktree child resolves its parent in the anchor or fails
`worktree_parent_unresolved` before create. With a prompt, it reads the
assistant message to verify the actual per-turn model, including an explicit
fallback.

The native team adapter requires a `createAndStartMember` starter backed by this
factory; it never calls `session.create` itself.

## Shared environment

One engine registry supplies the tool set. `agent-tool-policy.ts` refuses any
definition that carries a per-agent tool/MCP policy field, and the registry
applies only documented platform-wide dispatch rules. `tool-environment.js`
resolves one MCP set from the Workspace directory and gives a worktree child the
same set; a location-only extra server fails `workspace_mcp_set_diverged`.

Credential isolation is host-side. The capability token and URL are removed from
the plugin environment before tools or MCP subprocesses run; the agent-tool
credential is session-bound (`agt1`) and also scrubbed from the environment.
`scripts/qa/agent-workspace-mcp-token-probe.mjs` proves the real process chain:
the child loads the generated plugin, then the MCP stand-in sees neither
`OMO_CAPABILITY_TOKEN`/`OMO_CAPABILITY_URL` nor the agent-tool token/URL.
Removing a tool or MCP server is never the fix for a credential leak.

## Orchestration

`controller.start` validates the request, derives one deterministic run id,
creates the sidecar and runtime state, creates the Team Lead through the
factory, validates the plan, persists the whole task graph, declares the
baseline and prepares one sandbox per task owner, then calls the native team
adapter. Admission uses team-core's claimability, per-owner, free-slot and
write-scope rules plus the existing atomic claim lock.

A dependent task waits. Independent tasks run under `maxParallelMembers`; the
cap leaves the remaining tasks queued, not failed. A failed owner is reassigned
with an attempt history up to the retry cap.

`controller.integrate(runId)` applies worker deltas in a declared order to one
canonical candidate. A conflict retains the worker sandbox, blocks the
candidate, and creates a follow-up task on the same tasklist.

## Quality gate and approvals

`quality-gate.js` loads the canonical integration candidate by id, requires it
to be the run's current candidate, recomputes its content revision, delegates
command evidence to the existing engine completion gate, requires host-captured
evidence for every acceptance criterion and required-evidence label, requires an
independent gate-reviewer pass on the same revision, verifies artifact hashes,
and recomputes finance criteria.

A stale revision, missing or malformed evidence, worker-only evidence, an
executor self-review, a reviewer reject/timeout/crash or an unintegrated
candidate fails closed. Blocking findings create one idempotent follow-up task
per `(candidateId, code, criterion)`.

`approvals.js` binds a consequential action (`push`, `merge`, `deploy`, `send`,
`pay`, `trade`, `destructive-data-change`) to its target and the candidate
revision. It reuses the host-owned verification approval authority and store,
records the decision with a MAC, expires after 30 minutes, and refuses an agent
or the requesting session as approver. There is no workspace executor for these
actions in this revision; the gate is the only sanctioned path.

## Accounting and events

`usage.js` derives one run snapshot from the authoritative state, sidecar caps,
task retry history, AI HR audit, Factory records and OpenCode session records.
It sums every child and evaluator, excludes the anchor, marks unpriced usage,
and enforces per-run/per-agent caps. The Usage page and route read the same
snapshot.

`events.js` builds every `alcode:workspace.<kind>.updated` payload (`run`,
`task`, `agent`, `actor`, `watcher`, `baseline`, `integration`, `artifact`,
`check`, `approval`). The existing event stream carries them; the UI merges them
into directory-scoped rows. `run-view.js` publishes the same run graph snapshot
the Activity/DAG pane reads. No UI derives controller children from the
chat-only DAG model.

## Known wiring limits

- The production start route `POST /api/agent-workspace/runs` is not mounted.
- The run-view and usage routes mount only when the coordinator supplies
  `getWorkspaceRunViewService` / `getWorkspaceUsageService`.
- There is no artifact HTTP route; the artifact store is a service consumed by
  the run view and pack gates.
- There is no consequential-action executor; only the approval gate exists.
- Cross-process controller/supervisor control is not serialized; one server
  process is the supported control boundary.

See `../../../.omo/evidence/agent-workspace/task-41/audit/architecture-audit.md`
for the checklist and evidence links.
