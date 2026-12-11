# Agent Workspace server primitives

## Ownership

This folder owns the server-side Agent Workspace contracts and the Agent Library:

- `contracts.js` — zod wire contracts for `AgentDefinition`, immutable
  `AgentDefinitionSnapshot`, instances, teams, workflows, runs, tasks,
  messages, artifacts, evidence, approvals, baselines and integration
  candidates. The UI mirror is `packages/ui/src/lib/agentWorkspaceContracts.ts`.
- `snapshots.js` — the append-only snapshot file store. One file is one
  `AgentDefinitionSnapshot`; the task-8 schema is the persisted shape.
- `workspace-agents.js` — the workspace's own agent roster. Each built-in pack
  role becomes a first-class Agent Library definition with the prompt for its
  region of work (`workspace-<pack>-<role>`), created once and never
  overwritten. No catalog agent is bound to a workspace run or to a ULW run;
  the roster is the set a person edits manually or the AI HR lifecycle
  extends, and `ensureWorkspaceAgents` is the only provisioning path.
- `library.js` — the current-definition index and lifecycle/version operations
  (create, edit, duplicate, override a built-in, disable/enable/archive,
  rollback, delete). It owns the version transition; the prompt and model stay
  in the existing OpenCode agent config.
- `routes.js` — the authenticated `/api/agent-library` surface over that store:
  list/search, create, adopt, edit, override, duplicate, disable/enable/archive,
  rollback, snapshot history/read and explicit version selection. It also
  mounts the narrow `/api/agent-hr` discovery and session routes when the AI HR
  service is injected. It owns request projection and HTTP status mapping only;
  it never writes a prompt or adds an auth check of its own.
- `ai-hr.js` (task 23) — the deterministic AI HR capability search and the
  visible AI HR session seam. `search`/`discover` read the library through
  `listDefinitionsReadOnly`/`getSnapshotReadOnly` and its immutable snapshots,
  then return exactly one `reuse`/`add-instance`/`gap` decision with reasons;
  they never call the seeding or mutation paths and never create a lock file.
  `openSession` resolves the built-in `ai-hr`
  definition and creates it through the task-10 factory and task-11 shared
  environment. The module owns no store, no index and no second session path.
- `factory.js` (task 24) — the deterministic Agent Factory evaluator. It
  validates a proposed definition and its immutable snapshot, checks the
  library for a duplicate through the task-23 discovery path, records the
  explicit model/fallback policy, creates one bounded session through the
  task-10 factory in a unique temp profile, runs a deterministic fixture corpus
  against the output contract, and stores an evaluation record under
  `<dataDir>/agent-factory/evaluations/`. It never saves a candidate, writes the
  library or snapshot store, prompts by default, or constructs a model client.
- `lifecycle.js` (task 25) — the AI HR create/save/reuse/instantiate lifecycle.
  It composes task-23 discovery, the task-24 Factory evaluation, task-9 library
  versioning and the task-10 canonical session factory. It owns the append-only
  lifecycle audit ledger under
  `<dataDir>/agent-workspace/lifecycle/audit/` (one immutable JSON record per
  event, ids/hashes/status only), the per-run/window creation caps, usage and
  failure feedback, and improve/rollback/retire. It creates no second
  definition, prompt, snapshot or search store: every definition write goes
  through `library.js`, and a save only happens after a passing evaluation.
- `lifecycle-routes.js` (task 25) — the authenticated
  `/api/agent-hr/lifecycle` surface over that service: create/reuse, instantiate,
  observe, improve, rollback, retire, usage feedback, caps and audit reads. It
  shares the Agent Library `/api` auth boundary, adds no auth check, and only
  maps named errors to HTTP statuses.
- `teams.js` (task 21) — the versioned workspace team registry. A team record
  lists ordered member instances, each pinned to an agent definition snapshot
  id/hash, plus the lead selection, workflow reference, execution mode, caps and
  quality policy. It materializes a team through `TeamSpecSchema` and the
  workspace eligibility policy; it owns no team runtime and creates no session.
  `installBuiltinTeam` is the only path that writes a `builtin` record: it is
  idempotent and never replaces a user record with the same name.
- `teams-routes.js` (task 21) — the authenticated `/api/agent-workspace/teams`
  surface over that registry: create/edit/clone/archive, current and historical
  snapshots, materialize and run-plan. It is registered after the same `/api`
  auth middleware as the Agent Library and adds no auth check of its own.
- `workflows.js` (task 22) — the versioned workspace workflow registry. A
  workflow lists stable stage ids, dependency edges, routing hints, acceptance
  criteria, an optional quality gate and a run-level fan-out cap. It
  materializes the stages through the team-core graph validator into the same
  task-node shape the controller writes; it owns no executor, task store or
  session. `installBuiltinWorkflow` is the only path that writes a `builtin`
  record: it is idempotent and appends a version only when the stage graph
  changes.
- `workflows-routes.js` (task 22) — the authenticated
  `/api/agent-workspace/workflows` surface over that registry: create/edit/
  clone/archive, current and historical snapshots, materialize, save a run's
  immutable snapshot as a new template and exact-version run-plan. It shares
  the Agent Library auth boundary and adds no auth check.
- `software-pack.js` (task 26) — the built-in Software pack data: role
  definitions over existing catalog agents, the `plan -> implement ->
  integrate -> verify -> review -> deliver` workflow, and the versioned team
  that pins those roles. It installs through `installBuiltinWorkflow` and
  `installBuiltinTeam`; it owns no executor, spawn path or second agent
  registry.
- `marketing-pack.js` (task 27) — the built-in Marketing pack data: strategist,
  copywriter, designer/content producer and reviewer roles over existing
  catalog agents, the `discover -> draft -> review -> approve -> deliver`
  workflow, and the versioned team that pins those roles. Its stage outputs are
  the marketing deliverable set (market brief, source inventory, competitor
  matrix, audience, positioning, campaign plan, content calendar, creative
  brief, SEO plan, budget assumptions, KPIs, copy draft, review summary,
  approval record and delivery package). It installs through
  `installBuiltinWorkflow` and `installBuiltinTeam`; it owns no executor, spawn
  path, content store or publishing client.
- `marketing-delivery.js` (task 27) — the deterministic Marketing delivery
  gate and package assembler. It reads the task-16 artifact store, requires
  every declared input version, enforces exactly one `VERDICT: APPROVE` final
  line in the review summary and an explicit `STATUS: APPROVED` + `APPROVED BY:`
  approval record, checks the source inventory and estimate labels, then
  appends one `deliver/delivery-package.md` version and reports
  `published: false`. It never posts, publishes, sends, uploads or schedules
  content and holds no credential.
- `research-pack.js` (task 29) — the built-in Research pack data: researcher,
  source-auditor, synthesizer and reviewer roles over existing catalog agents,
  the `collect -> assess -> synthesize -> review` workflow, and the versioned
  team that pins those roles. Its stage outputs are the source inventory,
  claim-to-source map, source-quality assessment, research report and review
  summary. It installs through `installBuiltinWorkflow` and `installBuiltinTeam`;
  it owns no executor, spawn path, content store or search client.
- `research-gate.js` (task 29) — the deterministic Research evidence gate. It
  reads the task-16 artifact store, requires every declared input version,
  resolves every cited source id and URL against the source inventory, requires
  a source for every fact, a type and confidence for every claim, one quality
  note per source, separate Facts/Estimates report sections, an explicit
  low-confidence marker and exactly one final `VERDICT: APPROVE` line. It
  appends `review/research-gate.md` only when every check passes and writes
  nothing on rejection. It never fetches a URL.
- `finance-pack.js` (task 28) — the built-in Finance pack data: financial
  analyst, modeler, FP&A/cashflow analyst, risk analyst and reviewer roles over
  existing catalog agents, the `validate -> analyse -> model -> verify ->
  review` workflow, and the versioned team that pins those roles. It installs
  through `installBuiltinWorkflow` and `installBuiltinTeam`; it owns no
  executor, spawn path, artifact store or calculation engine.
- `finance-calc.js` (task 28) — the deterministic finance calculator. It
  parses CSV/JSON source data, evaluates a documented formula subset without
  `eval`, computes totals, ratios, variance/budget comparisons, cashflow
  forecasts, scenarios, sensitivity and reconciliation checks, and renders the
  evidence report. It reads no filesystem and has no network path.
- `finance-gate.js` (task 28) — the deterministic Finance verification gate. It
  reads the latest task-16 artifact versions, recomputes the model through
  `finance-calc.js`, rejects a missing or mismatched declared output, a wrong
  basis label, a failed reconciliation or malformed input, then appends one
  `verify/validation-report.json` version with `calculation` provenance. A
  review version, when present, must carry exactly one approving final verdict;
  an absent review is recorded as pending so the verify stage can run before
  the reviewer, and a later gate run binds the verdict. `evaluateFinanceRun` is
  the read-only recomputation over the same code; `validateFinanceRun` is the
  writer over it. It performs no payment, trade, transfer or other external
  action.
- `quality-gate.js` (task 36) — the workspace completion decision. It loads the
  canonical task-15 integration candidate by id from the task-7 record store,
  delegates the check evidence to the existing engine completion gate, and adds
  the bindings the engine cannot know: per-criterion host-captured evidence, an
  independent `omo-native-gate-reviewer` result on the same candidate revision,
  artifact content hashes, deterministic Finance recomputation and follow-up
  tasks on the existing team-core tasklist. It owns no approval record and no
  second evidence store.
- `business-ops-pack.js` (task 30) — the built-in Business Operations pack
  data: process-mapper, analyst and implementation-planner roles over existing
  catalog agents (`prometheus`, `oracle`, `hephaestus`) beside the `atlas`
  lead, the `map-current -> propose -> assess -> plan` workflow, and the
  versioned serial team that pins those roles. Its stage outputs are the
  current-state map, assumptions, proposed-state map, impact estimate,
  validation steps and implementation note. It installs through
  `installBuiltinWorkflow` and `installBuiltinTeam`; it owns no executor, spawn
  path, content store or process engine.
- `business-ops-delivery.js` (task 30) — the deterministic Business Operations
  delivery/review gate. It reads the task-16 artifact store, requires every
  declared input version, requires the current-state map, proposed-state map,
  assumption register, method line, validation steps and implementation note,
  then separates `MEASURED:` claims with a named data source from labeled
  `ESTIMATE:` claims. A numeric impact claim without either label, a measured
  claim without data or an empty plan writes no review. A passing gate appends
  `review/business-ops-review.md` and changes no production process, system or
  budget.
- `revision.js` — content-sensitive workspace and artifact revisions. It stays
  a web-side mirror of the engine owner (`senpi-task/src/verification/`)
  because the web server must not depend on the engine package at runtime.
- `artifacts.js` — the immutable, run-scoped non-code artifact store. Version
  metadata is an `Artifact` from `contracts.js`; bytes are content-addressed
  under `<dataDir>/agent-workspace/artifacts/<teamRunId>/blobs/<sha256>`.
  `write`/`read`/`list`/`restore`/`readRef` take ids and bytes, never a
  filesystem path. The run record owns only the `{id, contentHash}` reference
  produced by `toArtifactWorkspaceRef`.
- `isolation.js` — the declared baseline, per-worker sandbox and canonical
  integration candidate for code workers. It captures the starting checkout
  with `captureBaseline`, clones it per writing worker through isolation-core
  (or uses a detached Git worktree for an explicit clean baseline), persists
  the baseline and candidate as task-7 records, applies worker deltas in a
  declared order, and turns a rejected patch into a retained checkout plus a
  follow-up task on the existing team-core tasklist. It owns no isolation,
  worktree, merge, task or scheduler engine.
- `sessions.js` (task 10) and `tool-environment.js` (task 11) own the canonical
  child-session factory and the shared tool/MCP environment respectively; their
  headers are the source of truth for those boundaries.
- `events.js` — the one builder for `alcode:workspace.*` event payloads. The
  controller, the Watcher, the baseline and integration seams all use it; no
  module constructs an ad hoc workspace event shape. The type prefix lives in
  `../event-stream/protocol.js` beside the other synthetic stream names.
- `controller.js` (tasks 12 and 31) owns the planning phase of one goal and
  hands the resulting run to the native team adapter. It owns request/plan
  validation, the deterministic goal/run key, Auto team selection, the Team
  Lead session, the task-7 sidecar (including the selection reason), whole-graph
  persistence on the team-core tasklist, the admission loop, actor events and
  the total team-core-to-workspace status projection. Auto reads the built-in
  team records and the Agent Library; it never spawns every built-in agent and
  never falls back to a solo run. Before any
  specialist spawns it declares the baseline and prepares one sandbox per task
  owner through `isolation.js`; `controller.integrate(runId)` is the canonical
  integration hook. It does not own sessions, the tasklist storage, the mailbox,
  runtime state or the event hub. It reports the team adapter's named
  `messagingGaps` so a member started without the member extension is visible to
  the caller.
- `supervisor.js` (task 18) is the deterministic Watcher. It observes the live
  session channel and the authoritative task files, calls the existing
  `resumeAllTeams`/session-liveness/pending-delivery primitives, and owns only
  pause, cancellation intent/settlement and the stuck/dead-work policy. It
  never creates a session and never calls a model.
- `usage.js` (task 38) is the run-scoped accounting and cap service. It reads
  the authoritative `state.json` members/lead, `workspace.json` caps, the
  tasklist's retry sessions and the AI HR audit/Factory evaluator sessions,
  then sums the OpenCode session records (`tokens`, `cost`) for every child.
  It never bills the anchor session, never prices a model itself and keeps no
  counter store. `snapshot`/`listRuns` publish the same record the Usage page
  reads; `enforce` hands a visible reason to the injected stop seam; and
  `canContinue` is the retry/admission gate that refuses work past the budget.
- `usage-routes.js` (task 38) is the authenticated
  `/api/agent-workspace/usage` surface over that service. It returns the same
  snapshot the workspace run record uses, maps named errors to statuses and
  adds no auth check. The route is mounted only when the coordinator supplies
  `getWorkspaceUsageService`, because that coordinator owns the controller's
  `stateDir`.
- `approvals.js` (task 37) is the gate for workspace actions that leave the
  machine or change production: `push`, `merge`, `deploy`, `send`, `pay`,
  `trade` and `destructive-data-change`. It binds one approval to the action,
  the target and the canonical task-15 integrated-candidate revision, records
  the user's decision through the existing host-owned approval authority and
  store, and treats the decision as expired after 30 minutes. It owns no
  approval storage and no queue: the `senpi-task/src/verification` authority,
  MAC, fingerprint and record files stay the authority, and the run sidecar's
  `approvals` rows stay the projection the completed workspace UI renders.
  `request` never approves, `authorize` never executes, and
  `runConsequentialWorkspaceAction` calls its executor only after a current
  user approval for that exact action, target and revision.
- `approvals-routes.js` (task 37) is the authenticated
  `/api/agent-workspace/runs/:teamRunId/approvals/{request,decision}` surface.
  The approver is the host-verified UI subject, never a request body; the
  authority root comes from host configuration; the team-core config is
  resolved from the request's project through the engine's own
  `loadOmoConfig` + `resolveStateDir` path. The route is mounted only when the
  host auth guard, verified-subject reader and existing UI broadcaster are
  present, so an unwired deployment cannot record a decision or skip the
  approval event.

Team messaging itself is owned by `omo-opencode/src/team/messaging.ts` over
`team-core/src/team-mailbox/`. That adapter owns run-membership checks, the
payload cap, logical `messageId` dedupe, judge/reviewer isolation, history and
the host-injection delivery path; this folder only passes the run boundary and
the named gaps through.

The OpenCode agent config remains owned by `../opencode/agents.js`
(`getAgentConfig`, `createAgent`, `updateAgent`, `deleteAgent`). The library
never writes prompt text itself: it calls those writers, then reads the
effective config back before snapshotting it.

Task-7's team-core workspace store owns per-run immutable records
(`snapshots/agents/<id>.json` under a `teamRunId`). The library store owns the
global version history under `<dataDir>/agent-library/`. A run binds a
definition by `snapshotId` + `contentHash`; `toAgentSnapshotRecordContent`
returns the exact record body for task-7 storage, so the two stores share one
snapshot shape and one hash algorithm.

## Invariants

1. The library index at `<dataDir>/agent-library/index.json` stores only the
   current `AgentDefinition` per `agentName` (plus container version and
   timestamps). It never stores instructions, model or parameters — those are
   read from the existing agent config. A JSON `{file:...}` prompt reference
   is resolved and frozen into the snapshot; `refreshDefinition` compares the
   resolved instruction text, so editing the referenced file also creates a
   new version. A missing index is a first run; invalid JSON or an invalid
   record fails with `corrupt_library_index`, never an empty library.
   `listDefinitionsReadOnly` is the observation path: it does not seed built-ins
   or take the index lock, so a discovery search cannot create or rewrite the
   registry. A missing index there is an empty library.
2. Snapshot files are immutable. A snapshot id with identical content is
   idempotent; the same id with different content is a conflict; a corrupt file
   fails with `corrupt_agent_snapshot` instead of being skipped. Snapshots are
   never deleted, so a historical run can resolve its snapshot after a current
   edit, disable, archive or delete and after restart.
3. Every definition version transition (create, edit, duplicate, override,
   lifecycle change, rollback, or an adopted external config change) writes a
   new snapshot id and content hash, then moves `definitionVersion` forward by
   exactly one. Rollback writes a new version whose content matches the old
   snapshot; it never rewrites the old snapshot.
4. Built-in records are read-only. Editing, disabling or deleting one is
   rejected with `builtin_read_only`. A user-level `.md` for a built-in name
   wins through `getAgentConfig`; `refreshDefinition`/`initialize` adopts it as
   a mutable personal definition at a new version. `overrideDefinition` is the
   explicit library path that creates that user-level override.
5. The library index write and the definition read-modify-write run under the
   repository's `withSourceControlFileLock`; files are replaced through
   `writeFileAtomic`. Snapshot writes use a separate snapshot-store lock.
6. A definition with no pinned model snapshots the built-in model chain head
   (`provider-fallback`, full chain recorded) or the configured system default
   (`system-default`). If neither exists, the operation fails with
   `agent_model_unresolved`; it never invents a model binding.
7. Lifecycle transitions are `draft -> active|disabled|archived`,
   `active -> disabled|archived`, `disabled -> active|archived`; archived is
   terminal. Creating a draft materializes the config with `disabled: true`
   until it is activated.
8. `controller.js` derives one run id from `anchorSessionId + goal key`. A
   duplicate start reads that run and returns it; it never creates a second
   run, sidecar or Lead session. The sidecar is created while the team-core
   status is `creating` (workspace status `planning`), before any specialist
   exists, and the same `creating` run is passed to `createTeam`.
9. The Team Lead is a real native session created through `sessions.js`, and
   every specialist is created through the adapter's `createAndStartMember`
   starter backed by the same factory. `controller.js` contains no direct
   `session.create`, and the factory client is wrapped by
   `createSharedEnvironmentSessionClient` so a worktree child receives the
   Workspace MCP set before creation. Before any specialist spawns, the
   controller resolves each pinned definition through the Agent Library and
   writes the unique task-7 `agent_snapshot` records for the run, so supervisor
   resume restores the same immutable snapshots instead of a record no
   production path wrote.
10. Workspace run status is a total projection of `RUNTIME_STATUSES` and
    workspace actor status is a total projection of the team-core member
    statuses. An unknown status throws; the controller never invents a
    team-core state or a second transition table.
11. The planner graph is validated before the runtime state/sidecar exists and
    persisted as one tasklist write before any specialist is dispatched. A
    duplicate planner id, unknown dependency, cycle or over-cap graph is
    rejected by `validateTaskGraph`; `createTaskGraph` repeats the validation
    under the tasklist lock and rolls back its own writes on failure. Stable
    planner ids live in `metadata.taskKey`; task files keep the numeric id the
    existing path guard and claim locks require. `blocks`/`blockedBy` carry the
    numeric ids and `metadata.blockedByKeys`/`blocksKeys` keep the planner view.
12. Admission uses team-core `selectReadyTasks` (claimability, one task per
    owner, free `maxParallelMembers` slots, non-intersecting write scopes) and
    then the existing atomic claim lock. The claim writes `metadata.attempt`,
    `metadata.childSessionId` and an `assignmentHistory` claim entry in the same
    task-file update. A failed attempt is reassigned to `pending` with a new
    owner, an incremented attempt and the old owner/session/reason retained in
    `assignmentHistory`; reload reads both graph and attempts from the same
    task files.
13. Artifact versions are append-only. A version file is never replaced; two
    outputs with the same `(taskId, filename)` get consecutive version numbers
    under the run lock, and a version id derives from run/task/filename/version
    plus content hash. `restore` appends a new version with the old bytes; it
    never rewrites or repoints an existing version. A task can only append to
    its own `(taskId, filename)` namespace, and restoring another task's id is
    refused with `artifact_task_mismatch`.
14. The artifact filename is display metadata, never a path. Absolute names,
    drive letters, path separators, `.`/`..` and control characters are refused
    with `invalid_artifact_path`; callers supply bytes, and the store derives
    every storage path from a validated run id, version id or content hash.
15. Artifact metadata must parse with `ArtifactSchema` and match its file
    identity. Invalid JSON/schema/identity fails with
    `corrupt_artifact_metadata`; a missing or hash-mismatched blob fails with
    `artifact_content_missing`/`corrupt_artifact_content`. Missing is not empty:
    a listing never silently skips an unreadable version.
16. The run record stores only `{id, kind: 'artifact', contentHash}` for an
    artifact (`toArtifactWorkspaceRef`, accepted by task-7 `WorkspaceRefSchema`).
    `readRef` resolves that id and refuses a hash mismatch, so bytes never enter
    `workspace.json` or session metadata.
17. The parallel cap is the resolved adapter bound `maxParallelMembers`, shared
    by member spawning and task admission. The controller persists that decision
    in the sidecar caps (`maxMembers` and `maxParallelMembers`) and derives
    `running`/`queued`/`blocked`/`completed` task states from the authoritative
    tasklist on every read; it never stores a second task-status copy. A task is
    `running` while claimed/in progress, `blocked` only by an unmet dependency,
    and `queued` when claimable but waiting for a cap/owner/scope slot. A cap hit
    leaves the remainder queued, never failed, and the spawner rejects a
    non-positive cap before starting any member.
18. The team adapter supplies `OMO_TEAM_MEMBER`, `OMO_TEAM_MEMBER_TASK_ID` and
    `OMO_TEAM_CONFIG` on every member start request. A starter that cannot
    apply per-session environment returns no `memberExtensionApplied`, and the
    adapter records a `member_extension_not_applied` gap for that member. The
    gap is a separate field, not a silent downgrade and not folded into
    `warnings`.
19. `routes.js` is mounted after the existing `/api` auth middleware and adds
    no second check. It maps library error codes to statuses: missing records
    404, read-only/version/name conflicts 409, invalid definitions 422, and
    storage corruption or unknown failures a generic 500/503. Response bodies
    carry the definition (id, snapshot id/hash, lifecycle, scope, creation
    metadata) plus `isBuiltIn`/`readOnly`; they never carry a stack trace.
    Snapshot history and rollback return exact snapshot ids and content hashes,
    and selecting a version is an append-only rollback, never a repoint.
20. The Watcher drives the one recovery engine: one `resumeAllTeams` call per
    sweep or resume, and no session creation anywhere in `supervisor.js`. A
    restart reads the persisted run and control journal; it never spawns a
    replacement member. Duplicate member names or a reused session id fail the
    run before admission (`duplicate_workspace_member` /
    `duplicate_workspace_session`).
21. Pause is durable and gates new claims, not liveness recovery: `pause`
    writes `paused:true` before returning; `admit` refuses while paused even
    from a new supervisor instance; `resume` recovers and restores while still
    paused, then clears the flag before one admission pass. A direct
    `controller.admit` call is the low-level frontier; workspace callers go
    through the supervisor gate.
22. Cancellation is intent -> effects -> settlement. The journal records
    `cancelling` before any child is stopped; each owned member session and the
    Team Lead session is stopped (note-first when a parent exists, direct
    interrupt when the note target is gone); only then does the runtime reach
    `deleted` and the journal record `cancelled`/`settled`. A partial failure
    stays `cancelling` for a retry; a settled cancellation is a no-op on the
    second call. Member worktrees are never removed, so unmerged work is
    retained.
23. A dead worker is marked `errored` by the existing resume path. Its
    claimed/in-progress task is reassigned with an incremented attempt while
    `attempt - 1 < caps.maxRetries` (default 2); past that the task file gets
    `metadata.supervision.outcome = "failed"` and the run reports the failed
    task. A live owner with a task heartbeat older than `stuckAfterMs` is
    marked stuck in the journal/event, never killed.
24. Corrupt runtime state, sidecar or supervision journal fails visibly: the
    sweep reports a typed per-run error and a failed Watcher event while other
    runs continue; `pause`/`resume`/`cancel`/`admit` throw the typed error
    instead of reading as empty or proceeding.
25. `isolation.js` declares exactly one baseline per run before any worker.
    `snapshot-current-work` (the only automatic mode) includes HEAD, staged and
    unstaged tracked content, and every untracked non-ignored file; ignored
    files and embedded repository contents are excluded, and non-submodule
    nested repositories are captured separately. `clean-repository` requires
    `confirmCleanRepository: true` and always returns a warning naming the
    uncommitted work it excludes. A non-Git checkout is refused.
26. Every writing worker gets its own sandbox from that same baseline, and the
    prepared path is persisted in both `RuntimeStateMember.worktreePath` and the
    run's isolation manifest. A sandbox whose captured tree differs from the
    declared baseline is removed and the preparation fails with
    `workspace_baseline_drift`; workers never share a mutable checkout and never
    read each other's changes. The user checkout is never a worker directory.
27. Integration applies worker deltas in the caller's declared order to one
    canonical candidate root, computes `workspaceRevision` on that root, and
    records the candidate through task-7's immutable record store. A rejected
    patch marks the worker `conflict`, blocks the candidate, retains the worker
    sandbox, and creates one follow-up task on the same team-core tasklist with
    the conflicting paths and the candidate id. Later independent patches are
    still attempted; no worker change is silently dropped.
28. Cancellation retains every sandbox and delegates stopping owned child
    sessions to the caller's `stopOwnedChildren` seam. Cleanup removes only
    entries this run created after they were integrated and only after checking
    the isolation owner marker (clone) or the exact Git worktree registration;
    conflicting, retained, failed, foreign and unrelated entries are left in
    place. The candidate checkout stays until a caller asks to clean it after a
    `ready` candidate.
29. AI HR discovery is a total, deterministic decision over the active library:
    one `reuse`, `add-instance` or `gap` with a reason. Candidates are ranked by
    tags, domains, skills, role/description text and the output contract, with
    a stable name/id tie-break; the same definitions and snapshots produce the
    same scored result. Observation reads use `getSnapshotReadOnly`, which does
    not take or create the snapshot write lock. The built-in `ai-hr` identity
    is excluded from ordinary specialist candidates unless the caller
    explicitly includes it. An `add-instance` decision names the capable
    definition and never proposes a new one.
30. A proposal is checked against the whole library before a gap is returned.
    An existing agent name is rejected with `agent_name_exists`; a capability
    score at or above the near-duplicate threshold is rejected with
    `near_duplicate` and the matched definition. A rejected duplicate does not
    produce a `gap` record. Evidence that cannot be read is a per-definition
    warning, not a silently ranked empty snapshot, and definitely not a write.
31. The workspace team registry stores one current entry per team id/name plus
    append-only team snapshots under
    `<dataDir>/agent-workspace/teams/snapshots/<teamId>/`; a version file is
    never rewritten. Every create/edit/clone/archive advances
    `definitionVersion` by one and writes a new snapshot. The index and the
    snapshot files are written under the registry lock with atomic replaces;
    corrupt JSON/schema/hash/identity fails the read instead of returning empty.
32. A team member binds an agent definition by id, snapshot id and content
    hash. Saving without an explicit snapshot binds the definition's current
    snapshot; saving with one accepts any historical snapshot of that same
    definition. Materialization re-reads the pinned snapshot and refuses a
    missing, mismatched or non-active workspace definition. Two member
    instances may share one definition as long as their instance keys differ;
    member order is preserved.
33. Workspace eligibility is `validateWorkspaceSpec`, not the legacy
    `validateSpec`: any definition the registry resolves is a valid member, and
    the legacy `AGENT_ELIGIBILITY_REGISTRY` hard rejects are not consulted. The
    legacy loader/validator are unchanged. The team member count is capped by
    `caps.maxMembers` (default 8), and a configured cap above the legacy 8 is
    refused by name; a team over its configured cap is refused before any run
    input reaches the controller.
34. `resolveRunTeam` reserves the selected lead member for the visible Team Lead
    session and returns the remaining members in order as the run's specialists;
    `bounds.maxMembers` is the configured total minus the lead, so the lead is
    counted against the team cap. `executionMode: "serial"` resolves to a
    parallel cap of 1. The run sidecar records the selected `teamSnapshotId`,
    the workflow id and the unique `agentSnapshotIds`, so a later team edit does
    not change an existing run.
35. The controller's team start path resolves a team and then reuses the same
    planning/persistence/admission flow: the Team Lead and every specialist are
    created only by `sessions.js`/the adapter starter, the one native team
    runtime is called, and no team-registry module calls `session.create`.
    A team snapshot selection is validated before the lead is created, so an
    archived, over-cap or otherwise unavailable team creates no session.
36. `controller.start` declares the baseline and prepares every task owner's
    sandbox before the first specialist spawn, then rebuilds the team spec with
    each `worktreePath` and persists the baseline id in the task metadata and
    sidecar. A Git run whose isolation cannot be prepared fails before spawn with
    `phase: "isolation"`; a non-Git workspace keeps the pre-isolation behavior.
    `controller.integrate(runId)` delegates the one canonical candidate to the
    same service. Clone creation is serialized per source repository and private
    Git metadata is written once into a unique directory, so concurrent workers
    cannot interleave `git worktree add`/detach/prune or contend on
    `.git-private/config`.

37. The workflow registry stores one current entry per workflow id/name plus
    append-only snapshots under
    `<dataDir>/agent-workspace/workflows/snapshots/<workflowId>/`; a version file
    is never rewritten. Every create/edit/clone/archive advances
    `definitionVersion` by one. Duplicate stage ids, unknown dependencies,
    dependency cycles, a stage without `agentDefinitionId`/`agentRole` and a
    stage count over `maxFanOut` are refused before a snapshot or task is
    written. A named `agentDefinitionId` must resolve to an active library
    definition when the registry is created or updated.
38. `materializeWorkflow`/`resolveRunWorkflow` validate the stage graph through
    the team-core `validateTaskGraph` contract; they return task nodes, not
    tasks. The registry never writes a task, starts a session or creates a run.
    `resolveRunWorkflow` pins the exact `definitionVersion` (or snapshot id)
    selected by the run, and an archived current workflow does not hide an
    older active snapshot from an existing run. `saveSnapshotAsTemplate` reads
    an immutable snapshot and creates a new version-1 workflow from it, so a
    successful run's exact graph can be edited without rewriting its history.
39. The controller resolves the selected workflow before creating the Team Lead.
    It maps each stage's routing hint to exactly one team member, rejects an
    unmatched or ambiguous route, materializes the stages through the existing
    `createTeamTaskGraph` call, and records the workflow id, version, snapshot
    id/hash and stage id in each task's `metadata.workflow`. The sidecar
    `definitions` records the same workflow version and snapshot id/hash; task
    status stays authoritative in the team-core tasklist.
40. The Agent Factory is read-only over the Agent Library and snapshot store.
    It loads definitions and snapshots through the task-23 read-only discovery
    path; a duplicate name or near-duplicate capability is rejected before any
    sandbox or session exists. It never calls `createDefinition`, `createAgent`,
    `updateAgent`, `deleteAgent` or the snapshot write path.
41. Evaluation input is a proposed definition plus a fixture corpus. The
    definition must pin an explicit provider/model; a missing or invalid model
    is a draft finding and never falls back to a system default. A supplied
    snapshot must parse as `AgentDefinitionSnapshot` (content hash included) and
    match the proposed definition, otherwise no session is created. The
    scorecard key is `{agentId, version, model, sourceRevision}`.
42. Each evaluation gets one unique temp profile with its own HOME/XDG/
    `OPENCODE_CONFIG_DIR` and a candidate-only `.opencode/agents` file. The
    canonical session factory creates the one bounded session there. Deadline,
    turn and token caps stop the run; the default fixture runner returns the
    fixture's declared output and makes no provider call. Cleanup removes only
    a directory whose owner marker matches the evaluation. Evaluation records
    live under `<dataDir>/agent-factory/evaluations/`, separate from the
    library; a failed record is a draft with `saved: false`.
43. A creation first runs AI HR discovery. `reuse`/`add-instance` returns the
    active definition and creates no evaluation or save; `gap` is the only path
    that reserves a creation slot. A duplicate name or near-duplicate proposal
    is therefore a reuse, never a second definition.
44. Creation caps are reserved atomically under the audit lock before the AI HR
    session, Factory evaluation or library save. The per-run cap is keyed by the
    resolved run id (request `runId`, else the parent session id) and the window
    cap is a sliding window over started creations. A denial writes
    `creation_denied` and creates no session or definition. Every started
    creation counts even when its evaluation later fails, because the Factory
    session may already have spent cost.
45. Every accepted creation has a `creation_started` audit record before the HR
    session/evaluation and exactly one terminal record
    (`creation_saved|creation_draft|creation_failed|creation_reused`). Audit
    records carry ids, hashes, status, reason and messages only — never
    instructions or copied definitions. The audit log is not an agent store and
    discovery never reads it.
46. A creation is saved only when the Factory record is `pass`/`eligible` and
    the library's new snapshot matches the evaluated execution contract
    (instructions, model, parameters, output contract, tags, domains, skills,
    knowledge, precedence and version 1). A mismatch, or a pass that only used a
    fallback model, stays a draft and writes nothing to the library. A saved
    creation is active in the personal library by default; project scope needs
    the request's project layer. Organization publishing is refused without an
    administrator-controlled path.
47. The visible AI HR session is created through `ai-hr.openSession` after the
    cap reservation and before Factory evaluation/save; create and manage
    routes require a parent session. Instantiation creates the specialist
    through `sessions.js` with the exact snapshot id/hash and the snapshot's
    resolved model, and records `instantiated` with the run and session ids. A
    later edit cannot change an old instantiation's recorded snapshot because
    library snapshots are append-only.
48. Observe derives usage/failure counts from the audit log and evaluations from
    the Factory scorecard store; it stores no counters. Improve and rollback
    write new library versions through the library and audit the transition;
    retire disables or archives. No lifecycle path pushes, merges, publishes or
    approves an external action; `approvals.js` (task 37) is the only gate that
    can authorize one, and it never performs the action itself.
49. Built-in pack installation is append-only and idempotent. An unchanged pack
    returns the existing version without writing anything; a changed pack
    appends `definitionVersion + 1` and a new immutable snapshot. Installation
    never overwrites a user team/workflow with the same id or name, and all
    built-in records stay read-only (`team_builtin_read_only`,
    `workflow_builtin_read_only`).
50. The Software pack's role definitions reuse existing built-in agent
    identities; it does not add prompts to the native catalog. The tester and
    reviewer use ordinary specialist identities (`sisyphus-junior`,
    `hephaestus`) because the team runtime rejects the gate-only
    `omo-native-*` trio as members. The two implementers share the `sisyphus` definition but have
    distinct member keys and roles, so the controller prepares one isolated
    worktree per instance. The verify stage requires `test`, `build`,
    `typecheck` and `lint` evidence; the review stage requires an independent
    review; the deliver stage requires explicit approval.
51. The Marketing pack's four specialist roles reuse existing catalog agent
    identities (`prometheus`, `sisyphus-junior`, `multimodal-looker`, `momus`)
    beside the `atlas` lead. Research, SEO and analyst duties live inside those
    role prompts; no marketing-only agent catalogue, model binding or tool
    allowlist is created. Its workflow is serial and every stage depends on the
    previous one, so review cannot start before the draft and delivery cannot
    start before approval.
52. Marketing artifacts stay in the task-16 store under the run's
    `teamRunId`; the pack declares filenames and stage outputs only. The
    delivery gate requires the latest version of every declared input, exactly
    one final review verdict line, one approval status line naming the
    approver, a source inventory containing at least one URL and a
    budget-assumptions artifact containing a visible estimate/assumption
    marker. Any missing, rejected, pending or malformed input writes no
    delivery package. Two runs with the same team write into their own UUID
    namespaces and never share artifact bytes or metadata.
53. Marketing delivery is explicit and offline. The gate appends
    `delivery-package.md` with `published: false` and an `EXTERNAL PUBLISH:
    none` receipt; it has no HTTP client, publishing credential, recipient list
    or scheduling path. Publishing remains a separate explicit human action
    outside the workspace run.
54. The Finance pack's five specialist roles reuse existing catalog agent
    identities (`prometheus`, `sisyphus`, `sisyphus-junior`, `metis`, `momus`)
    beside the `atlas` lead. No finance-only agent catalogue, model binding or
    tool allowlist is created. Its workflow is serial and every stage depends
    on the previous one.
55. Finance arithmetic is owned by `finance-calc.js`. Agents may interpret,
    explain and author a model, but the gate recomputes every formula from the
    declared source lines and assumptions. A declared output, basis label or
    reconciliation result that disagrees with the recomputation fails; a
    `validation: pass` claim without that recomputation is never accepted.
56. The finance formula subset is closed: numeric literals, line/formula/
    assumption references, `+ - * / ^`, parentheses, and `SUM`, `AVG`, `MIN`,
    `MAX`, `ABS`, `ROUND`. There is no `eval`, no cell-reference parser and no
    spreadsheet dependency. Unsupported syntax, unknown references, unknown
    functions and division by zero are named failures.
57. Finance artifacts stay in the task-16 store under the run's `teamRunId`.
    The gate requires the latest version of every upstream calculation input
    (source data, assumptions, analysis, model, forecast) and writes
    `verify/validation-report.json` with source references, formulas,
    assumptions, outputs, validation, actual/estimate/forecast labels, model
    version and `calculation` provenance. If a review version exists it must
    carry exactly one approving final verdict; an absent review is recorded as
    pending so the verify stage can precede the reviewer, and a later gate run
    binds the verdict. Every source line carries a basis; a forecast or
    estimate labeled actual fails the gate. No finance path places a trade,
    moves money or sends an instruction to a financial institution.
58. The Research pack's researcher, source-auditor, synthesizer and reviewer
    roles reuse existing catalog agent identities (`sisyphus-junior`,
    `hephaestus`, `sisyphus`, `momus`) beside the `atlas` lead. No
    research-only agent catalogue, model binding or tool allowlist is created.
    Its workflow is serial and every stage depends on the previous one, so
    assessment cannot start before collection and review cannot start before
    synthesis.
59. Research evidence lives in the task-16 store under the run's `teamRunId`.
    `research-gate.js` resolves every cited source id and URL against the
    source inventory without fetching it, requires a source for every fact, a
    `FACT`/`ESTIMATE` type and confidence for every claim, one quality note per
    source, separate report `Facts`/`Estimates` sections and an explicit
    low-confidence marker. Any missing, unsupported, fabricated, unlabeled or
    misclassified input writes no gate receipt; a passing gate appends
    `review/research-gate.md` with `GATE: PASS`.
60. The Business Operations pack's process-mapper, analyst and
    implementation-planner roles reuse existing catalog agent identities
    (`prometheus`, `oracle`, `hephaestus`) beside the `atlas` lead. No
    operations-only agent catalogue, model binding or tool allowlist is
    created. Its workflow is serial and every stage depends on the previous
    one, so assessment cannot start before the proposal and the plan cannot
    start before the assessment.
61. Business Operations evidence lives in the task-16 store under the run's
    `teamRunId`. `business-ops-delivery.js` requires the latest version of the
    current-state map, assumptions, proposed-state map, impact estimate,
    validation steps and implementation note. The impact estimate needs a
    non-empty `METHOD:` line; every numeric impact claim must be a `MEASURED:`
    claim with a named source or a labeled `ESTIMATE:` claim. An unlabeled
    claim, an unsupported measured claim or an empty map/plan writes no review;
    a passing gate appends `review/business-ops-review.md` with the measured
    and estimated claims separated.
62. Auto selection is the default when a start request names neither a team nor
    a lead. An explicit `team` selection always wins, even when the caller also
    sends `auto: true`. `auto: false` without a team or lead is rejected by
    request validation, and an Auto decision that cannot be made is a named
    `workspace_auto_selection_failed` error carrying the specific
    `auto_selection_*` code; it never starts a solo or planner-only run.
63. Goal classification is deterministic: strong pack signals weigh 3 and weak
    signals 1, multiword signals match the normalized goal text, and scoring is
    stable across runs. One qualified pack is used whole so its workflow still
    materializes. Two or more qualified packs produce one mixed team whose
    members come only from the qualified packs and only from roles whose hints
    match the goal; one leader leads, one shared reviewer is kept, and the
    selection is capped at seven specialists. A weak-only tie across packs is
    `auto_selection_ambiguous`, not a best guess.
64. A goal with no qualified pack goes to AI HR discovery. A `reuse` or
    `add-instance` result becomes one specialist beside the `atlas` lead; a
    `gap` is `auto_selection_gap`. Auto never creates an agent inline: creation
    stays the task-25 lifecycle with a visible AI HR session, evaluation and
    caps. A specialist created by that lifecycle is found by the next Auto
    selection through the same library.
65. The chosen team, its leader, its members, the pack/source, the matched
    signals and a non-empty reason are persisted in the task-7 sidecar
    (`selection`) before any specialist is dispatched. A duplicate start returns
    the existing run and its persisted selection; Auto is reassessed only for a
    new run/plan key, never on a read.
66. The sidecar selection is a strict contract: `mode`, `source`, `reason`,
    `teamId`, `leader`, `members`, `selectedAt` and the optional pack/snapshot
    fields are validated, and an empty reason is rejected. It is product
    metadata beside the goal, not a second member or session store.
67. A run's cap snapshot is persisted, never looked up live: the sidecar caps
    chosen at start win, then the `RuntimeState.bounds` written by
    `createRuntimeState`. `usage.persistRunCaps` is the start-time seam that
    merges new bounds into that same state for team runs; it must receive the
    start-time values, not live settings. Lowering a default cap changes the
    next run only; an existing run keeps the limits it started with. An omitted
    cap is unlimited.
68. Usage sums the lead, every member session, every retry's child session in
    `metadata.assignmentHistory`, and every AI HR/evaluator session reachable
    through the run's lifecycle audit and Factory record. The anchor session is
    excluded even when it has its own counters, so the reported total is the
    sum of the run's child sessions.
69. A session with tokens and no reported cost is `unpriced`: it contributes
    its tokens to `unpricedTokens`, never to a zero-dollar bill. Run cost is the
    sum of reported costs and `costStatus` is `partial`/`unavailable` when any
    usage lacks a price; the cap reason says the cost cap is a lower bound.
70. `enforce` is idempotent per process and calls `onCapExceeded` once with the
    first violation as the visible reason; it never cancels silently. The
    caller owns the stop action (pause/event) through the existing
    supervisor/event surfaces. `canContinue` refuses a retry/admission past a
    token/cost/turn/tool/retry/time/worktree cap, so work is never retried past
    the budget.
71. A missing session, unreadable message history or corrupt task metadata is
    reported as a warning/partial count, never as zero usage and never by
    dropping the rest of the run's sessions.
72. `quality-gate.js` reads the integration candidate through
    `loadWorkspaceRecord(teamRunId, 'integration_candidate', id, config)`. A
    caller-shaped candidate object is never authority. A missing, foreign or
    non-`ready` record fails as `verification_provenance_unknown`; the gate
    also recomputes `workspaceRevision(candidate.worktreePath)` and refuses a
    record whose tree no longer matches its recorded revision.
73. A pass requires every acceptance criterion and every workflow
    `requiredEvidence` label to have a host-captured `passed` record on the
    candidate revision, the existing completion gate to verify its approved
    checks, the gate reviewer to pass on a different instance, every artifact
    reference to match its content hash, and every finance criterion to
    recompute deterministically. `unverified` from the engine gate is blocked
    here because a workspace pass is only claimed with evidence.
74. Only `verified` may complete a workspace task or run. Reviewer reject is
    `verification_failed`; timeout, crash, cancellation and a missing review
    are `verification_evidence_missing`; worker- or agent-authored evidence is
    `verification_evidence_malformed`; an executor reviewing its own work is
    refused; a candidate or evidence revision change is
    `verification_stale`.
75. Blocking findings create one `quality-gate-finding` task per
    `(candidateId, code, criterion)` on the existing team-core tasklist. A
    repeated evaluation of the same finding returns the same task id instead of
    adding another. Follow-up creation never turns a blocked verdict into a
    pass.
76. `evaluateFinanceRun` recomputes and writes nothing; `validateFinanceRun`
    calls it and appends the report only after it passes. Both share one
    calculation path, so a read-only quality-gate check and a finance run
    cannot disagree.
77. Workspace UI updates are `alcode:workspace.<kind>.updated` events built only
    by `events.js`. Every kind copies the workspace directory into
    `properties.directory`, because the SSE writer forwards the payload without
    the WS frame directory. The controller emits run, agent, actor, task-state
    and baseline rows at start; the Watcher emits watcher/actor rows; integrate
    emits the integration candidate. A row is complete and keyed by its stable
    id, so a replayed event after reconnect replaces it instead of duplicating.
78. The consequential action vocabulary is closed and belongs to
    `approvals.js`: `push`, `merge`, `deploy`, `send`, `pay`, `trade` and
    `destructive-data-change`. Any other action is refused with
    `action_not_consequential`; nothing in this folder executes an action
    outside `runConsequentialWorkspaceAction`, and that helper calls its
    executor only after `authorizeWorkspaceAction` returns an approved record.
79. One approval binds exactly one action, one target, one canonical
    integrated-candidate revision and one TTL. The fingerprint is derived from
    those fields through the existing `approvalFingerprint`, and the record is
    re-validated on every read. Editing the candidate tree without a new
    integration fails `candidate_stale`; a re-integrated candidate has a new
    revision and no approval, so it fails `approval_required`. An unknown,
    non-`ready`, foreign or hash-mismatched candidate is refused, never
    discovered into an approval.
80. Only a host-verified user principal records a decision. The service refuses
    a principal of any other kind (`agent_cannot_approve`) and refuses a deciding
    session that is the requesting session. The HTTP route builds the principal
    from `resolveRequestAlcoreSub` and ignores body fields such as
    `approvedBy`, `principal` or `revision`; a caller cannot name its approver,
    its revision or the authority location.
81. Expiry is signed into the record as `approvedAt + timeoutMs`; there is no
    mutable "valid" flag. A pending request past its window is recorded as a
    `system:expiry` rejection before a new request replaces the row. An expired
    approval or an expired pending request leaves the action unexecuted.
82. The approval authority stays fail-closed. An unreadable authority is
    `approval_authority_unavailable`, and the existing store's missing-key,
    malformed-record, foreign-workspace and bad-MAC diagnostics refuse every
    action instead of decaying into "no approval was needed". No permission
    mode, auto-accept setting or model-supplied value is consulted anywhere in
    this gate.
83. A request, decision or expiry writes one sidecar approval row and emits one
    `alcode:workspace.approval.updated` event built by
    `buildWorkspaceApprovalEvent`. There is no second queue, event type or
    approval store. The run-view projection adds `teamRunId` to each sidecar
    row so the existing UI schema and the event carry one row shape.

## Decisions

### Why native members use host injection instead of per-session env

OpenCode child sessions execute inside the server process, so process
environment is shared and `OMO_TEAM_*` cannot be scoped to one member. The
spawn path still supplies the contract for a starter that can apply it (the
senpi-task process lane), while the native lane reports the named gap and
delivers the same durable mailbox records through the SDK prompt queue
(`delivery: steer|queue`). A second mailbox or per-member message store would
duplicate the team-core transport, so the unread file remains the only queue.

### Why the index references the config instead of copying it

`AgentDefinition` carries only library metadata; `agentName` joins the
existing `AgentEntity`. The alternative — a second prompt/model store in the
index — would immediately drift from what OpenCode actually runs. The immutable
snapshot exists precisely to freeze the execution view for a run, so the
current view stays a joined reference.

### Why the library snapshot store is global while task-7 records are per run

A run's task-7 `agent_snapshot` record binds the snapshot to one `teamRunId`.
The version history must outlive any one run, so library snapshots live under
the data dir and are addressed by definition/snapshot id. `snapshots.js` emits
the task-7 record body from the same `AgentDefinitionSnapshot`, so task 10/12
can persist the per-run copy without translating or re-hashing it.

### Why rollback creates a new version instead of repointing at the old one

Repointing would make `definitionVersion` non-monotonic and make the current
record ambiguous about when it changed. A new version with the old content keeps
history append-only; the old snapshot and hash remain exactly what an earlier
run recorded.

### Why deleting archives and keeps the record

Historical runs and the library UI must still resolve the definition after its
config is gone. The record remains, the config is removed through
`deleteAgent`, and all snapshots stay readable. When the deleted config was an
override, the record follows the layer that becomes effective again (the
catalog built-in or a user file) instead of shadowing it with an archived
entry. A consumer treats `archived` plus a missing config source as unresolved.

### Why the route layer maps library codes instead of re-checking rules

Built-in/read-only, lifecycle and scope rules belong to `library.js`, which runs
them under its index lock. Re-implementing those checks in `routes.js` would let
the HTTP surface and direct callers disagree. The route layer therefore only
translates the store's named codes, and a status is never inferred from an
error message.

### Why organization scope is adopted rather than materialized here

The contract has an `organization` scope, and `adoptDefinition` can register an
existing config under it when an organization publishing path supplies one.
This checkout has no organization config layer, so the library never creates an
`organization` config of its own; relabeling a freshly written user file as
organization-owned would misstate its provenance and bypass admin controls.

### Why the model chain is recorded in full

A snapshot must reconstruct the run's actual model decision, not just display
its head. The fallback entries therefore include every provider/model in the
built-in chain, with the head as the concrete `model` binding and the chain as
`fallback.entries`.

### Why the controller derives the run id from the goal key

The alternative — a separate goal-key index — would be a second store beside
team-core. Deriving a UUID-shaped id with SHA-256 is deterministic across
restarts, so a duplicate start can load `state.json` and `workspace.json`
directly; the anchor's `metadata.alcode.workspaceRun` pointer remains the
one-run-per-anchor view.

### Why the controller seeds the runtime state before calling `createTeam`

The sidecar and tasklist need the real `teamRunId`, and the sidecar must exist
before the first specialist spawns. `createRuntimeState` therefore accepts an
explicit id, and `createTeam` accepts that already-`creating` run instead of
creating a second one. The adapter still owns member spawning, rollback and
the `creating -> active|failed` transitions; the controller uses
`transitionRuntimeState` only for its own planning-phase failure.

### Why stable planner ids live in metadata instead of task filenames

The existing team-core task path is `<tasks>/<decimal-id>.json`, and the path
guard plus claim lock enforce decimal ids. Reusing that store means the
planner's stable id lives in `metadata.taskKey` beside the numeric id and
`blocks`/`blockedBy` keep the numeric references the claim loop already
understands. The alternative — a second id-addressed task file or graph store —
would duplicate the tasklist and its locks for no scheduling benefit.

### Why there is no senpi DAG adapter in this workflow

Task 13 needs validated ordering, persisted edges and an atomic claim frontier,
all of which the team-core tasklist already provides. A senpi DAG would add a
second graph journal and scheduler without a measured workflow that needs it, so
`packages/omo-engine/senpi-task/src/dag/graph.ts` stays unused here; the
controller imports only the tasklist graph/admission primitives.

### Why workflow definitions materialize instead of executing

A workflow stage is a declarative task, not a runtime. The registry validates
the stage graph and returns the same `TaskGraphNode` shape the controller already
writes; execution, claiming, retries and status transitions remain the
team-core tasklist and the existing admission loop. A separate workflow
executor would own a second task store and a second scheduler, and an edit to a
running workflow would have no immutable snapshot to resume against. The
workflow snapshot freezes the definition for the run; the tasklist remains the
only place task status lives.

### Why the run sidecar records the workflow version as well as its snapshot

A snapshot id alone can reconstruct the version, but the run record is read by
tools that must answer "which workflow version executed?" without opening a
registry file. Recording the version, snapshot id and snapshot hash together in
`workspace.json` keeps that answer self-contained while the snapshot remains
the immutable source; the hash makes a swapped or corrupted snapshot visible on
read.

### Why artifact bytes are content-addressed while versions are metadata

A version is a metadata record; its bytes are one blob named by SHA-256. Two
versions with identical content (including a restore) share one blob, and
writing the blob can use an exclusive hard link so an existing blob is never
replaced. Copying bytes per version would double storage and make a crash
between two copies a possible source of divergent bytes for the same hash. The
metadata file stays small and readable, and the content hash is verified on
every read instead of trusted from the record.

### Why restore appends instead of repointing at the old version

Repointing would make version order non-monotonic and would hide the restore
from a consumer that already recorded the latest version. Appending a new
version keeps history append-only: an old run's reference stays valid, a
restore is observable as a new version, and `restore` never needs a destination
path. The rejected alternative was a mutable "current artifact" pointer, which
would reintroduce the overwrite the store exists to prevent.

### Why there is no artifact route or tab here yet

This checkout has no production workspace artifact surface: the capability API
has no artifact route, `FileAttachment` is a chat attachment picker and
`FilesView` previews ordinary files, not run artifacts. The store is therefore
the route-free service the workspace UI tasks will mount behind the `/api` auth
boundary. Inventing a route or tab now would create a second, unreviewed
surface with no consumer; `toArtifactWorkspaceRef` is the seam a future run
record/controller uses to publish the id/hash reference.

### Why the planner is injected

The Lead is a native session, but turning its answer into a validated plan is
planner policy, not session plumbing. `planner({goal, lead, runKey,
teamRunId})` is the seam task 13/39 can back with a real model call; tests
supply a deterministic fake and assert that no specialist is spawned for an
invalid plan. This keeps prompt/response parsing out of the controller while
the Lead still owns a real history.

### Why dirty runs clone while clean runs use Git worktrees

A snapshot-current-work baseline contains uncommitted content that Git cannot
put in a worktree at HEAD, so isolation-core's clone is the only primitive that
reproduces it. A clean-repository baseline has no such content, and a detached
worktree gives exactly HEAD without copying the tree. The rejected alternative
was to run `reset`/`clean` inside a clone for clean mode: it mutates a tree
whose contents are also the user's only copy and makes the clean contract depend
on a destructive step. Team-core's worktree manager also rejects the absolute
and deep state paths this run needs on Windows, so `isolation.js` issues the same
`git worktree add --detach` primitive and keeps the ownership rules in one place.

### Why a conflict creates a task instead of dropping the patch

An integration conflict means a worker's change cannot be represented in the
candidate yet, not that the change is invalid. Deleting the worker sandbox or
marking the task complete would lose work and hide the failure. The candidate is
`blocked`, the worker checkout is retained, and the follow-up task carries the
paths, baseline id and candidate id so the existing tasklist and admission loop
own the retry; no second queue or conflict store exists.

### Why queued task state is derived, not persisted

The task files already carry the authoritative lifecycle, and `selectReadyTasks`
is the one admission contract. Persisting a second `queued`/`running`/`blocked`
field would let the sidecar disagree with the tasklist after a claim, reassign or
restart. The controller therefore projects those states from the task files,
persists only the resolved cap decision in `workspace.json`, and publishes the
projection through its result and `alcode:workspace.task.updated`. The rejected
alternative was a controller-owned queue table; it would be a second scheduler
and a second status store.

### Why the supervision journal is separate from `workspace.json`

`workspace.json` is product metadata and is removed with its runtime directory
when a terminal run is cleaned up. Pause and cancellation intent must outlive
that directory (a crash can land between the `deleting`/`deleted` transition and
cleanup), and a settled cancellation must make a second cancel a no-op. The
journal under `<team base dir>/supervision/<teamRunId>.json` stores only that
control state and a settlement receipt; members, sessions, tasks and status
stay in `state.json`, the tasklist and the sidecar. Putting control state in
`workspace.json` would make it disappear exactly when settlement must still be
provable.

### Why cancel stops sessions but does not delete worktrees

Task 15's contract retains unmerged work for the user or a retention policy, so
removing a member worktree on cancel would destroy work the run never
integrated. Cancellation stops the live sessions and records the retained paths
in the settlement receipt; worktree cleanup stays a separate, explicit policy
action. The existing resume path that cleans worktrees is not used for a
workspace cancel.

### Why the workspace team registry pins agent snapshots instead of joining the current config

A team version must reconstruct the members a run actually used after the
Agent Library is edited. The team record therefore stores each member's
definition id, snapshot id and content hash and materializes from that snapshot,
not from the current definition. Re-reading the current definition would make an
old team silently change under a saved run. The pinned snapshot remains readable
because library snapshots are append-only.

### Why workspace eligibility is a separate validator from legacy team-mode

Legacy team-mode deliberately hard-rejects read-only harness roles because its
mailbox needs every member to write inbox files. A workspace agent is a native
session with its own tool policy, so the legacy roster is not the right
vocabulary. `validateWorkspaceSpec` keeps the shared structural checks (unique
names, lead match, prompt hygiene, member cap) and asks the team registry whether
each definition exists; `validateSpec` keeps `AGENT_ELIGIBILITY_REGISTRY` and the
hyperplan composition exactly as they were.

### Why the lead is not spawned as a TeamSpec member

The existing controller creates the visible Team Lead first (its session is the
parent for the planner and every specialist), and the native adapter spawns only
the specialists. The team record still names the lead as one of its members so
Team Builder has a single ordered roster and one cap. `resolveRunTeam` removes
that member from the specialist list and the controller uses it for the lead
session, avoiding a duplicate session while keeping the run bounded by the same
team cap.

### Why the team cap counts the lead and specialists together

The team record is the user's team, not an adapter implementation detail. A
team with `maxMembers: 4` can therefore have one lead and three specialists;
`resolveRunTeam` passes `maxMembers - 1` to the adapter, whose own bound counts
spawned specialists. This keeps one user-visible number, refuses a team over its
cap before the lead is created, and never raises the legacy team-core member
limit of 8.

### Why there is no Team Builder page here yet

Task 20 is the Agent Library UI and this checkout has no team-builder page to
extend. The task-21 surface is therefore the authenticated team API plus the
controller's team start path; the Manage team UI can consume the same endpoints
without a second registry or runtime. Inventing a parallel page now would create
an unreviewed second surface.

### Why the Watcher calls `resumeAllTeams` instead of a per-run switch

The team-core resume module already owns the status dispatch (`creating`
staleness, active liveness/orphaning, deleting cleanup, terminal cleanup). A
per-run switch in the supervisor would be a second recovery engine that drifts
from that table. `resume(teamRunId)` therefore runs the shared engine once and
then reconciles only the requested run's workspace records, tasks and
admission; a sweep does the same for every active run.

### Why AI HR lives beside the Agent Library instead of a new index

AI HR needs tags, domains, role text, skills and output contracts that the
library already owns, and its snapshots already carry the frozen skills and
output contract. A dedicated search index would duplicate those fields, add a
second thing to keep fresh, and tempt discovery into writing. The service
therefore runs deterministic ranking over `listDefinitionsReadOnly` plus the
snapshot store. In-memory ranking is cheap at the library sizes this product
supports; measurements, not speculation, would justify a persistent index
later.

### Why AI HR is web-owned static native identity

The engine's built-in registry is a generic OMO catalogue; AI HR is an Agent
Workspace actor whose lifetime and discovery policy belong to the workspace.
It still ships through the same static `OMO_NATIVE_AGENT_CONFIG` path, is a
real `Builtin` library record and a real native session, so it is visible and
inspectable exactly like an engine built-in. Adding it to the engine schema
would make the workspace's actor policy an engine concern without changing
what the factory or UI needs.

### Why opening an AI HR session does not prompt by default

Visibility requires a real session, not a model turn. Opening the session
through the canonical factory produces the inspectable identity, model and
history, while the caller (Team Lead or the later AI HR lifecycle) decides
whether a prompt is warranted. Auto-prompting during discovery would spend
tokens for every search and make discovery's deterministic contract depend on
a model call.

### Why the lifecycle audit is a ledger beside the library, not a second agent store

The library owns definitions and snapshots; the lifecycle ledger stores only
ids, hashes, status and reasons so caps and usage stay durable across restarts.
Storing events in the library index would mix mutable definitions with
append-only history, while a separate agent record would duplicate the
definition and drift. Discovery never reads the ledger, so it cannot become a
second search store.

### Why the creation cap is reserved before evaluation

Cost and side effects start at the Factory session. Counting after a save would
let failed or draft attempts bypass the cap while still spending a session;
reserving first makes the cap a real cost ceiling. A duplicate/reuse decision
happens before the reservation because it creates nothing.

### Why a passing evaluation is re-checked against the saved snapshot

The Factory evaluates a candidate snapshot in a temporary profile, then the
library writes its own immutable snapshot from the saved config. The lifecycle
refuses to save when execution fields differ, or when the pass only used a
fallback model, so the saved version cannot silently diverge from the evidence.

### Why organization publishing is refused

The library has no organization config writer; only `adoptDefinition` can
register an existing organization layer. Relabeling a freshly written personal
file as organization-owned would bypass admin controls, so the lifecycle
answers `organization_publish_requires_admin` and leaves publishing to the
administrator path.

### Why the evaluation harness does not save while the lifecycle does

The Factory stays a read-only evaluator: a malformed or failing evaluation must
not leave a transient definition, and a duplicate check must happen before any
write. The lifecycle owns the save decision because it also owns discovery,
caps, audit and the visible AI HR session. Letting the Factory save after a pass
would couple evaluation to lifecycle policy and make the duplicate check happen
after the write.

### Why the evaluation sandbox is a profile plus the canonical factory

Writing the candidate into the user's library and deleting it after the run
would make a failed evaluation transiently active and could leave a dangling
config on a crash. A temp project profile lets the same engine discover the
candidate; the evaluator passes that profile to the injected directory-scoped
client. It constructs no second engine, store or model client, and a caller
that needs process-level isolation supplies the client bound to this profile.

### Why the default fixture runner does not call a model

Evaluation must be deterministic and free, so the default runner evaluates the
fixture's declared output. A live runner is injected by the caller and receives
the created session, the sandbox and the deadline; the evaluator itself never
selects a provider or spends tokens. This keeps the harness testable without a
paid call; a live runner remains an explicit injection for the live suite.

### Why scorecards are a separate ledger

A failed evaluation must stay a draft, and the library is append-only. The
scorecard lives under `agent-factory/evaluations/` so the lifecycle can read
the evidence without minting a definition or a second agent store. The record
carries the full proposed definition and pinned snapshot, so saving remains an
explicit lifecycle step after a pass.

### Why pause is enforced by the supervisor admission seam

Pause has no team-core runtime status: `shutdown_requested` is a real shutdown
state with its own transition table and cleanup, not a reversible pause. The
supervisor therefore persists pause in the control journal and exposes
`admit`, which is the workspace scheduling entrypoint; `controller.admit`
remains the low-level frontier claim. A per-run eligibility set also keeps a
dead or finished member from claiming a retried task.

### Why the Software pack maps roles to existing catalog agents

A domain pack is data over the same runtime, not a second agent catalogue. New
`architect` or `implementer` prompts would duplicate the built-in identities,
create a second source of truth for models and tools, and bypass the library's
immutable snapshot versioning. The pack therefore binds roles to existing
catalog entries and puts only role-specific responsibility text in the team
member prompt, which TeamSpec already carries to the child session. The tester
and reviewer cannot use the final-gate `omo-native-*` trio as team members:
the native runtime rejects gate-only roles before a session is created. They
use ordinary specialist identities on separate instances; the later quality
gate can still dispatch the gate-only agents over the finished candidate.

### Why the built-in pack installs on first team/workflow access

The registries are created lazily per server request, but their index and
snapshots are global. Installing at module load would need a data directory and
an initialized library before either exists; installing per request would race
and repeatedly rewrite the same records. A single memoized install promise in
the feature-routes runtime installs the built-in packs once against the global
library, retries after a failure, and lets both registries return the same
pinned snapshot. A failed install surfaces as the
request error rather than a silently missing built-in pack.

### Why Marketing delivery is a gate over the artifact store and not a publishing integration

Publishing is an external side effect with credentials and recipient policy
that this task does not own. The workspace already has one immutable artifact
store, so the Marketing pack declares its deliverables and the delivery module
re-reads those exact versions. A second content store would duplicate bytes and
hashes; an automatic publisher would turn a pack install into external egress.
The gate instead appends a receipt and returns `published: false`, leaving any
post/send/upload to a separate explicit human action.

### Why Marketing research, SEO and analysis are role duties instead of extra agents

The pack's contract is four specialist roles plus the lead. Adding separate
researcher, SEO and analyst identities would duplicate catalog prompts and
model bindings without giving each one a distinct runtime contract. The
strategist owns discovery and the literal source inventory, the copywriter owns
campaign and SEO planning, the designer/content producer owns the delivery
package, and the reviewer owns independent claim checking. This keeps the team
inside the existing member cap and one agent registry.

### Why Research citations are checked against the inventory instead of fetched

The gate must reject a fabricated citation deterministically and offline. A
network reachability check would make the result depend on third-party uptime,
credentials and the test environment, and would turn a pack test into external
egress. The inventory is the run's declared source set, so a source id or URL
that is absent from it is fabricated by definition; the gate compares ids and
URLs structurally and records the source, retrieval date and confidence in its
receipt. Reachability remains a reviewer finding, not a gate precondition.

### Why Research keeps a claim map separate from the report

A prose report cannot be checked for unsupported claims without a stable
identifier for every claim. The claim map is that identifier layer: each claim
has one type, one confidence and explicit source ids, while the report is the
comparison narrative that must place the same ids under Facts or Estimates.
This lets the gate distinguish a fact from an estimate and reject a
misclassified claim without parsing arbitrary prose or trusting the
synthesizer's self-report.

### Why Finance numbers are recomputed by deterministic code

A finance deliverable is only trustworthy when an independent path reproduces
its numbers. Letting an agent calculate and then self-report `validation: pass`
would make the review gate depend on the same model that produced the error.
The pack therefore keeps source data, assumptions, formulas and declared
outputs in ordinary artifacts; `finance-gate.js` re-reads those exact versions
and `finance-calc.js` recomputes them. The only accepted evidence is the
recomputed value and a named mismatch when it differs, so LLM-only arithmetic
cannot pass.

### Why the finance formula subset is small instead of a spreadsheet parser

The repository has no XLSX/formula engine dependency, and adding one silently
would change the dependency and trust boundary. A closed subset covers the
income-statement, budget, forecast, scenario and reconciliation cases this pack
owns, can be tested exhaustively, and has no `eval` or dynamic code path. Full
XLSX formula parsing remains a separate explicit dependency/approval decision,
not a claim made by this pack.

### Why Finance roles map to existing catalog agents

The Finance pack is data over the same team runtime. New `modeler` or
`reviewer` prompts would duplicate catalog identities and create a second
source of truth for models and tools. The pack binds the five responsibilities
to existing identities and puts only role-specific finance instructions in the
team member prompt, which TeamSpec already carries. The `fpa-cashflow` role owns
the verify stage but does not replace the deterministic gate: it records and
explains the gate result, it does not produce it.

### Why Business Operations separates measured data from estimates in the artifact syntax

The gate must reject an unsupported impact claim without judging prose. A
`METHOD:` line, `MEASURED:` claims with a named source and `ESTIMATE:` claims
with a method are a small machine-readable contract the analyst can follow and
the gate can verify deterministically. The rejected alternative was to trust a
reviewer's reading of free text, which would make the same artifact pass or
fail depending on the model and would let a projected benefit be presented as
measured. A claim that carries a numeric impact but neither label is therefore
a named failure, not a warning.

### Why Auto selection scores goal signals instead of asking a model

Team choice must be explainable and testable before it spends money or spawns
an agent. The classifier therefore uses fixed pack and role vocabularies, a
stable score and a fixed tie-break; the same goal and registry produce the same
team and the short reason is persisted. The rejected alternative was a model
classifier, which would make every start a paid call, make the same goal choose
different teams, and leave no deterministic acceptance case for an irrelevant
agent or an ambiguous goal.

### Why a single pack keeps its workflow while a mixed team uses the planner

A pack workflow routes each stage to a pack role. Subsetting one pack would
break those routes, so a single-match goal uses the installed pack exactly as
an explicit team selection does. Roles from different packs do not share a
workflow, so a mixed team keeps only the selected members and the existing
planner produces the tasks; the controller rejects a planner task owned by an
agent Auto did not select. The rejected alternatives were inventing a synthetic
cross-pack workflow (a second workflow engine) or letting the planner choose the
members (which would reintroduce irrelevant agents).

### Why the sidecar stores the selection reason

A run's team must be explainable after the goal text, team records or library
have changed. The task-7 sidecar is already the one product record for the run,
so `selection` lives there beside the goal and immutable refs; reads return the
persisted choice and a duplicate start never reclassifies. The rejected
alternative was a separate selection log, which would add a second store and
could disagree with the run it describes.

### Why an Auto gap stops instead of creating an agent inline

Creating a specialist is AI HR work: a visible native session, discovery,
evaluation, caps, an audit record and a saved definition. Hiding that inside
start would spend an evaluation, create an agent without the user seeing AI HR,
and bypass the per-run/window caps. Auto therefore reuses a saved or newly
created library specialist and turns a gap into a named, visible error. The
caller opens AI HR, completes the lifecycle, and the next Auto selection finds
the specialist.

### Why conversational input is rejected before scoring instead of selecting a team

The composer is a run launcher, not chat: without a gate every greeting
became a team-selection attempt, burned an AI HR search, and died as a gap.
The gate (`intent.js`) matches only whole inputs that normalize to known
small-talk or smoke-test patterns, so `hi, build me an api` still takes the
strict path. A conversational goal returns a named 422 with guidance, never
touches the registry, library or AI HR, and never creates a session — the
pack thresholds stay untouched and no unrelated team is silently assigned.

### Why the run model is a bind-time override instead of a library rewrite

Workspace agents are provisioned once and reused untouched, so a pack roster
pinned an unavailable catalog model keeps killing runs even after the person
sets a workspace default model. Re-provisioning on every start would break
the never-overwrite roster promise. The controller therefore applies the
request model (or the workspace default) to the lead and member bindings of
that run only; snapshots, definitions and other runs are unchanged, and the
request snapshot records which model the run used.

### Why the run view falls back to the controller's state root

The run view route stayed absent because its service was coordinator-owned
and the coordinator never supplied it, so every run view 404'd while the run
itself was live. The state root owner is the feature-routes module that also
builds the controller, so the route now falls back to a view service on that
same root and keeps honoring a coordinator-supplied service if one ever
arrives. No guessed roots: a missing run still 404s as before.

### Why goal shapes adapt the stage list instead of one fixed workflow

The software pack materializes its whole 7-stage delivery workflow for every
auto-matched goal, so an analysis goal paid for isolated worktrees, two
implementers and an integration stage it never used. `shape.js` +
`shape-stages.js` keep the pack as the source of roles and resolve the shape
(analyze / small / full / secops) into a member subset plus a planner-shaped
plan; `full` and every ambiguous or unmatched goal fall through to the
untouched default. The classifier is deterministic whole-input matching with
a reason per verdict, the same family as the conversational gate, so a wrong
shape is always explainable and never a silent downgrade. Selection, models
and sidecar contracts are unchanged; the shaped reason is appended to the
selection record.

### Why shaped runs keep the engine gates instead of a new guard

The engine-side ordinary-completion gate and
`evaluateWorkspaceQualityGate` (stale-tree blocking, evidence freshness,
independent review, follow-up tasks) already apply to every workspace run
through the team adapter's task path, and the shaped tasks carry the same
gate duties in their acceptance criteria (a failed check blocks review and
delivery, REQUEST_CHANGES blocks delivery, push/merge only after explicit
user approval). Building a second per-stage gate in the controller would
duplicate the engine's decision and drift from it; the full per-stage bridge
(controller, adapter, capture binding, approval authority) stays scoped
follow-up work until a stage-level capture binding is designed.

### Why the lead gets a prior-runs brief instead of fresh amnesia

Runs are isolated by design — one run per anchor, fresh sessions, no history
import — but the person's history showed four anonymous 'analize repo' runs
where each new lead opened knowing nothing about what the last one found. The
controller now reads the run sidecars on its own state root and appends a
bounded prior-runs block (same project directory only, newest first, the
started run excluded, unreadable sidecars counted as warnings) to the lead
prompt. It stays deterministic — no model call, no memory store, the same
sidecar the run view reads — and a failed read never blocks a start; the run
just opens without the brief.

### Why the Business Operations review is a gate over the artifact store

The pack already writes every map, assumption, estimate and plan as an
immutable task-16 artifact version. Re-reading those exact versions gives the
review one source of truth and lets it cite artifact ids and hashes. A second
process-document store or a mutable "current plan" pointer would duplicate the
content and let the review disagree with the artifacts it claims to inspect.
The gate appends only a review receipt; the plan remains the user's to approve
and no production process is changed.

### Why the quality gate reads the candidate record instead of accepting one

The approval question is whether the deliverable that was integrated is the one
being judged. A candidate object handed in by the caller proves only that the
caller can write that shape. Loading the task-7 record by id proves the
canonical integration step wrote it, and re-reading `workspaceRevision` proves
the tree still matches the record. The rejected alternative was a caller-supplied
candidate plus a revision string, which would let a worker checkout or an edited
clone present itself as integrated.

### Why criterion evidence sits beside the engine gate

The engine gate owns command evidence: which checks ran, against which tree,
with a host receipt. A workspace task also has acceptance criteria that may not
map one-to-one to a command. The gate therefore requires both: the engine's
execution records and a host-captured record for each criterion and required
evidence label. Collapsing criteria into free-text check names would make a
missing criterion look like a passing check; a second evidence store would
split the trust boundary. The rejected alternative was to treat a reviewer's
prose as criterion evidence, which is the self-report the gate exists to refuse.

### Why finance is recomputed read-only in the gate

The finance gate already owns the closed formula subset and the deterministic
comparison. The quality gate must not trust a `validation: pass` artifact or an
agent's arithmetic, but it also must not append a second report just to check
one. Splitting `evaluateFinanceRun` from `validateFinanceRun` gives the gate the
same recomputation without a write, and keeps one engine and one report owner.
The rejected alternative was to re-read the declared outputs and compare them to
each other, which would accept arithmetic the agent chose.

### Why usage is derived from session records instead of a counter file

The OpenCode session record already carries the priced cumulative `tokens` and
`cost` for the actual resolved model, and team-core already names every run
session and retry. A workspace counter file would have to be updated on every
turn, would double-count a resumed retry, and could disagree with the session a
user opens. The service therefore recomputes from the owners on each read;
durable facts stay in `state.json`, the tasklist and the AI HR ledgers. The
rejected alternative was an in-memory or JSON budget store, which is a second
source of truth for the same spend.

### Why the cap snapshot lives in the sidecar plus runtime bounds

The sidecar is written once at start and carries the user's requested caps; the
team-core `bounds` are written by `createRuntimeState` and carry defaults and
per-agent limits. Reading both persisted records and never the live settings is
what makes a cap change apply to the next run only. The rejected alternative
was to resolve caps from current configuration on every read, which would
silently tighten or loosen a run that is already spending money.

### Why the anchor session is excluded from the run total

The anchor is the user's conversation that started the run, not a member of it.
Its own `tokens`/`cost` cover unrelated chat, and the Team Lead is a separate
child session. Summing the anchor would double-count the user's history and
hide an uncounted worker. The rejected alternative was to treat the anchor as
the lead, which the controller's canonical factory explicitly does not do.

## Run view and run-graph publication

`run-view.js` owns the read model behind `GET
/api/agent-workspace/runs/:teamRunId/view`: runtime state, the sidecar, the
team-core tasklist, the baseline/integration records, the Watcher journal and
the optional artifact/evidence readers. It returns the same document to the run
surface and publishes it as `.omo/dag-runs/<anchorSessionId>.snapshot.json`
through `mutateRunSnapshot`. The Activity/DAG pane therefore reads one
snapshot, not a second graph projection.

It never derives a controller child from `buildDagRunModel`: a child with an
agent and no task tool part keeps its team-core status and is never reported as
completed. A task node carries the child session id when known, its task id,
the owner, `workspace_status` and `depends_on` edges; `tasks.tasks` carries the
same rows for the existing attribution/repair readers. The additive
`workspace` slice carries tasks with acceptance criteria, agents with the
actual model and session, actors (Team Lead, AI HR, Watcher), baseline,
integration candidate, artifacts with calculation provenance, checks and
approvals.

A missing artifact/evidence reader is returned as `no_artifact_store` /
`no_evidence_store` (or an `*_unreadable` code), never as an empty successful
list. A missing anchor session still serves the view but publishes nothing and
reports `no_anchor_session`. The route refuses a missing project directory
with `run_view_directory_required` instead of writing under a guessed root.

### Why publication happens on the read model's single pass

The projection already loads every authoritative slice a snapshot needs. A
separate publisher would either re-read the same state or lag the surface. The
read publishes through the one mutation protocol (lock, validation, atomic
rename) and returns its receipt, so a refusal is visible instead of silent.
The rejected alternative was a controller-side publisher that would need the
anchor session id and every artifact/evidence reader threaded through the
controller, duplicating the read model.

### Why consequential actions reuse the verification approval authority

The task already has one host-owned approval authority outside every workspace,
one MAC discipline, one fail-closed read and one record format. A workspace
action approval is the same question — "did the user authorize exactly this?" —
so it reuses that authority, `approveCandidate`/`rejectCandidate`/
`readApprovals` and `approvalFingerprint`. The action id takes the check-id
slot, the target and revision take the command slots and the approved TTL takes
the timeout slot, which is what makes every approved fact MAC-signed and
re-readable. A second approval store would have needed its own authority,
rotation and audit semantics while the existing one still guarded the checks.

### Why the approval binds to the integrated candidate, not a worker checkout

An approval that named only "push" could authorize a different tree later. The
gate therefore requires the task-15 canonical candidate record, checks it is the
run's current candidate and hashes to itself, and recomputes
`workspaceRevision(candidate.worktreePath)` before binding. A worker checkout is
not addressable through the record store at all, and a candidate edited outside
integration fails `candidate_stale` instead of being approved under its old
revision. The rejected alternative was to bind to the artifact hashes, which
cannot describe a code candidate's diff.

### Why the deciding principal comes only from host auth

A workspace action is requested by an agent whose transcript the model controls,
so a request payload is never evidence of the approver. The route builds
`{ kind: 'user', sub }` solely from `resolveRequestAlcoreSub`, and the service
refuses every other kind, which makes self-approval structural instead of a UI
rule. The rejected alternative was to carry a requester/approver id in the
request body, which a child could forge.

### Why expiry is signed into the record instead of a status update

`approvedAt` and `timeoutMs` are already inside the MAC, so `approvedAt +
timeoutMs` is an expiry an editor cannot move. A mutable `expiresAt` field or a
background reaper would be a second state machine that a crash could skip. An
expired pending request is recorded as a `system:expiry` rejection so the missed
decision is auditable rather than silently replaced.

### Why the pending request is a sidecar row and not a queue

The completed Phase 6 workspace UI already renders sidecar approval rows with
pending/approved/rejected states and subscribes to
`alcode:workspace.approval.updated`. Writing the same row plus the existing
event reuses that surface, so a user sees the request where the run's other
approvals live and no separate queue, badge or poller is introduced. The
decision endpoint is authenticated by the existing `/api` boundary, so an
agent's own session cannot answer it.
