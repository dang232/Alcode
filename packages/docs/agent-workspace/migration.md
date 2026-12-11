# Agent Workspace migration and compatibility

## Solo goals

Solo is still the default. A goal that names no strategy, or carries a
malformed value, reads as `solo`. Solo statuses, the goal audit, the objective
file, fork behavior and stale-write guards are unchanged.

The Phase 0 regression covers goal creation, the goal runtime, the message
queue, scheduled tasks and fork inheritance (121 tests in
`.omo/evidence/agent-workspace/task-40/raw/11-regression.solo-legacy-double-1.log`).
The acceptance harness also runs a solo scenario.

## The legacy `double` name

- `strategy: "double"` is accepted as an alias and normalized to `workspace`.
- There is no `/double` command or run mode in `packages/ui`.
- This checkout has no server or CLI `double` path to preserve. Nothing is
  invented as a compatibility surface.
- A fork does not inherit a live workspace or legacy double run pointer
  (`workspaceRun` / `doubleRun` are cleared by the fork patch).

If a future server/CLI double path appears, it must either keep its own
specialized behavior or resolve to this workspace alias; it must not create a
second runtime.

## Data compatibility

The workspace is additive over the existing `team-core` layout.

| Data | Compatibility |
| --- | --- |
| Existing goals and solo sessions | Unchanged; `strategy` is recorded on new goals and missing/malformed values read as solo |
| Existing agent configs and user `.md` overrides | Still the current source of truth; the library references them and freezes execution fields into immutable snapshots |
| Agent Library index | Missing index is a first run; corrupt JSON/shape fails with `corrupt_library_index`, never an empty library |
| Snapshots | Append-only; an old run keeps its snapshot id/hash after an edit, disable, archive, delete or restart |
| `workspace.json` | New strict, versioned sidecar for workspace runs; older team runs have no sidecar and are not converted |
| Caps | New accounting caps are optional; state written before them parses unchanged; omitted means unlimited |
| Approval rows | New binding fields are optional; rows written before task 37 parse and render read-only without a decision control |
| Artifacts | Immutable versions under the run namespace; no existing file or chat attachment is migrated |
| Baselines/integration | New immutable records per workspace run; pre-workspace runs have none |
| Anchor pointer | Only workspace runs gain `metadata.alcode.workspaceRun`; run bodies stay out of session metadata |
| Forks | Never inherit a live run pointer, baseline or integration candidate |
| Non-Git workspaces | Keep the earlier non-isolated behavior; no baseline or sandbox is claimed |

There is no database, no destructive rewrite and no repository-wide file
conversion. A rollback to a build without these features leaves the user's
checkout and existing agent configs intact; the new records are additive files
under the data/state directories.

## User work and cancellation

- The user's checkout is never reset, cleaned or used as a worker directory.
- Dirty checkouts default to Snapshot-current-work; Clean-repository-baseline is
  explicit and warns about excluded uncommitted work.
- Cancelling a run stops owned sessions but retains unmerged worktrees and
  changes. Cleanup removes only integrated, owned entries after an ownership
  check.
- A conflict creates a follow-up task instead of dropping a patch.

## Operational rollout

1. Keep the start route unmounted until the coordinator supplies the controller,
   run-view and usage services. The composer's unavailable state is the honest
   behavior before that.
2. Set a capability token for any network-exposed server and keep the approval
   authority root outside workspaces.
3. Do not lower caps mid-run expecting an immediate stop; caps are snapshotted
   at start. Pause through the supervisor for a live stop.
4. Publish push/merge/deploy only through the approval gate once an executor
   exists. "Ready to push" is not pushed.
5. Do not claim live model quality from the deterministic acceptance harness.

## Old-task disposition

The old plan's tasks 1-27 are mapped in the execution-plan audit:

- capability auth/ownership/negative suite → tasks 2-4;
- agent/model create, native role sessions → task 10;
- queued goal namespace → task 6;
- protocol/revision → tasks 5 and 38;
- durable double run store and state machine → replaced by `team-core` +
  `workspace.json` (tasks 7/12);
- plan/debate, peer mailbox, recovery → existing team-core tasklist, mailbox and
  supervisor (tasks 13, 17, 18);
- caps/accounting → task 38;
- judge/settlement → tasks 36-37;
- settings/prompt round-trip, role defaults, UI/i18n → tasks 19-20, 26-35;
- `/double` and panel → replaced by the workspace composer/view (tasks 32-33);
- live harness and docs → tasks 39-41.

The complete table, including the old IS/GAP rows, is in
`../../../.omo/evidence/agent-workspace/task-41/audit/execution-plan-audit.md`.

## Known migration gaps

- The production start route is not mounted, so there is no user-facing path to
  create a workspace run in this checkout.
- The run-view and usage routes are conditional on host wiring.
- There is no artifact HTTP route.
- AI HR lifecycle create/manage actions need a parent session and a Settings
  project.
- Full XLSX formula support is not present.
- No paid provider call was made; live model behavior is unproven.
