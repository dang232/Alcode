# Agent Workspace UI primitives

## Ownership

- `WorkspaceStatusStrip.tsx` renders the status labels of Agent Workspace run,
  task, actor, baseline, integration, artifact, check and approval rows.
- `packages/ui/src/lib/workspace/workspaceLabels.ts` owns the enum-to-typed-key
  map those labels use. The live run view (task 33) composes both; this folder
  owns presentation only, not the sync store or the run state.

## Invariants

1. Every label goes through `useI18n()` and a key in
   `messages/agent-workspace.i18n.ts`. A new workspace status without a key
   fails `tsc` at the map that consumes it.
2. The strip wraps (`flex-wrap`) and every badge can shrink (`min-w-0`,
   `max-w-full`); no fixed pixel width is allowed. A long Arabic or German
   label must wrap or truncate inside a 360-390px viewport, not push the page
   horizontally.
3. Direction comes from the document/provider (`I18nProvider` sets `dir`), and
   badge text uses logical `text-start` rather than left/right classes, so the
   same markup mirrors correctly in Arabic and Hebrew.

## Ownership (run surface)

- `WorkspaceRunView.tsx` renders the active run with the seven tabs Chat,
  Tasks, Agents, Artifacts, Changes, Checks and Activity. It reads the server
  read model once, merges the live `workspace.*` store rows over it, and mounts
  the existing `ActivityPanel` and `WorkStatusSubagentsSection` when an anchor
  session exists.
- `packages/ui/src/lib/workspace/workspaceRunView.ts` owns parsing the server
  document, the live merge, bounded list windows and the timeline projection.
  It never calls `buildDagRunModel`.
- `packages/web/server/lib/agent-workspace/run-view.js` owns the authoritative
  projection and publishes `.omo/dag-runs/<anchorSessionId>.snapshot.json`
  through `mutateRunSnapshot`; the Activity/DAG pane reads that same file.

## Invariants (run surface)

1. A controller-spawned child with an agent but no task tool part keeps its
   team-core status. The run surface never derives completion from the chat
   transcript, because that child has no task part to find.
2. Every list is windowed (`WORKSPACE_RUN_ROW_LIMIT`, then "show more"); a run
   with thousands of tasks builds a bounded number of rows on first render.
3. A failed read route degrades to a live-event document with a visible
   "full run details are unavailable" banner. It never renders as an empty,
   successful run.
4. Live rows are upserted by stable id and an older row never rolls a newer one
   back; a missing live slice never erases the document slice.

## Decisions

### Why a status family map instead of inline conditionals

The workspace view renders the same state in several places (run header,
activity timeline, agent card, checks). Keeping one `satisfies
Record<Enum, I18nKey>` map per family makes a missing translation a type error
and prevents two surfaces from naming one state differently. The rejected
alternative was per-component ternaries, which drifted and could not be
checked for key parity as one contract.

### Why the strip owns no data fetching

The sync store already receives `alcode:workspace.*` events over the existing
event stream and exposes rows through `useWorkspaceRun` and friends. The strip
takes items as props so it stays a pure presentation primitive; giving it a
subscription or a fetch would create a second path to the same state.

### Why the run surface reads a server projection instead of deriving from chat

The controller creates child sessions that have no task tool part. The
chat-derived DAG model treats that absence as a finished child, and it cannot
see task dependencies, baseline records, artifact provenance or gate evidence.
The run surface therefore reads one server projection built from team-core
runtime state, the sidecar, the tasklist and the owning stores. The rejected
alternative was to compose every tab from `buildDagRunModel`, which would
mislabel controller children and invent task graphs the run does not have.

### Why the projection publishes the DAG snapshot itself

The Activity/DAG pane already reads `.omo/dag-runs/<sessionId>.snapshot.json`.
Writing the workspace projection through `mutateRunSnapshot` from the same read
that serves the run surface keeps both panes on one document; a second graph
projection in the UI would drift from the pane and from the repair/attribution
enrichment the read route already applies. The rejected alternative was a
second workspace-only graph model inside this component.
