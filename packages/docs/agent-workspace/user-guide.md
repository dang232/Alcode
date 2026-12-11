# Agent Workspace user guide

Agent Workspace lets you give Alcode an outcome instead of a prompt recipe.
Alcode assembles a team of real agent sessions, runs their tasks in dependency
order, keeps each writer's work separate, checks the result against evidence,
and stops before any action that leaves the machine or changes production.

This guide describes the capability that exists in this repository revision.
See [README.md](./README.md#availability-in-this-repository-revision) for the
current start-route limitation.

## Start from a goal

The composer has an Agent Workspace entry. It opens a goal box in the normal
composer, keeps advanced choices collapsed, and leaves the team selector on
**Auto** by default. Auto picks one built-in pack or a mixed team from the goal
text and records why. You can override it with a specific team.

Starting a run creates one anchor session and one workspace record. The record
tracks the goal, the team and workflow versions, the resolved agent snapshots,
the baseline, the integration candidate, artifacts, checks and approvals.

In this checkout the production start route is not mounted: pressing Start
returns the translated unavailable state. The controller and the isolated
acceptance harness exercise the real run path; see
[README.md](./README.md#availability-in-this-repository-revision).

## The five built-in packs

Each pack is a versioned team plus a workflow over existing Alcode agents. A
pack does not add a second agent runtime, prompt store or task engine.

| Pack | Use it for | Workflow | Main outputs |
| --- | --- | --- | --- |
| **Software** | Building or changing software | plan → implement → integrate → verify → review → deliver | architecture note, code changes in isolated worktrees, tests/build/type/lint evidence, review summary, delivery summary |
| **Marketing** | Market research, positioning and launch planning | discover → draft → review → approve → deliver | market brief, source inventory, competitor matrix, audience, positioning, campaign plan, content calendar, creative brief, SEO plan, budget assumptions, KPIs, copy draft, approval record, delivery package |
| **Finance** | Financial analysis, budgeting and forecasting | validate → analyse → model → verify → review | source data, assumptions, analysis, model, forecast, deterministic validation report, review summary |
| **Research** | Evidence-backed comparisons and reports | collect → assess → synthesize → review | source inventory with retrieval dates, claim-to-source map, source-quality notes, report, gate receipt |
| **Business Operations** | Process redesign and operating plans | map current → propose → assess → plan | current-state map, assumptions, proposed-state map, impact estimate, validation steps, implementation note |

A mixed goal uses only the roles whose hints match it. A single qualified pack
keeps its whole team so its workflow still has an owner for every stage.

## Who does what

- **Team Lead** — a real native session. It reads the goal, plans with the
  Controller and reports progress.
- **Workspace Controller** — deterministic server code. It owns run state,
  dispatch, persistence and settlement. It does not reason like an agent.
- **AI HR** — a real native session when it creates or manages agents. It finds
  an existing specialist first, proposes one only for a real gap, and shows its
  work.
- **Agent Factory** — deterministic code that validates, evaluates, versions
  and saves a proposed definition. It never invents registry files.
- **Watcher** — deterministic supervision. It watches liveness, stuck work,
  failures, caps and recovery, and appears as a visible system actor.
- **QA / Reviewer** — real native sessions that inspect the delivered work and
  its evidence.
- **Release Gatekeeper** — deterministic code that decides whether the
  integrated candidate may pass. It cannot approve from an agent's self-report.

## AI HR

When a goal needs a capability the library does not have, AI HR:

1. searches built-in, personal and project definitions by capability, domain,
   role, skills and output contract;
2. reuses an existing specialist or adds another instance when one fits;
3. proposes a new definition only for a genuine gap;
4. validates it, checks its model, binds the shared environment, and runs a
   bounded evaluation;
5. saves a passing definition to your personal library by default, or keeps a
   failed one as a visible draft;
6. instantiates it through the same session factory as every other agent.

A later similar goal finds and reuses the saved definition instead of creating
a duplicate. Organization publishing is refused without an administrator path.

## One shared tool and MCP environment

Every workspace agent gets the same registered tools and the same connected MCP
servers for the same workspace context. A role, display name or definition
source cannot add an allowlist, remove a tool, or change the MCP set.

Two platform-wide dispatch rules still apply to everyone: the `task_*` family
except `task_output`, and `teammate`. They protect the workspace from recursive
task/team creation. Global permission rules, command controls and approval
prompts remain the only action boundary.

## Baseline and integration

Before any writer starts, the run detects the checkout.

- **Snapshot-current-work** is the default when the checkout is dirty. It
  includes tracked modifications and untracked non-ignored files, in addition
  to HEAD.
- **Clean-repository-baseline** is explicit and always warns that uncommitted
  work is excluded.

Each writing worker gets its own sandbox from that one baseline. Workers never
share one mutable checkout. Their changes integrate in a declared order into
one canonical integration candidate, which gets its own content-sensitive
revision.

A conflicting patch retains the worker's sandbox, blocks the candidate, and
creates a follow-up task with the conflicting paths. Cancellation stops the
owned sessions but keeps unmerged work. The user's checkout is never reset or
cleaned. A non-Git workspace keeps the earlier non-isolated behavior.

## Finance you can check

Agents interpret, explain and author a financial model; deterministic code
checks the numbers. The finance gate reads the source data, assumptions and
model, recomputes every supported formula, and compares the declared outputs
and basis labels.

Supported input is CSV or JSON. The formula subset is numeric literals,
line/formula/assumption references, `+ - * / ^`, parentheses, and `SUM`, `AVG`,
`MIN`, `MAX`, `ABS`, `ROUND`. There is no `eval`, cell-reference parser or
spreadsheet dependency. Full XLSX formula parsing needs a separate dependency
and approval decision.

Every financial artifact carries source references, formulas, assumptions,
outputs, validation results, actual/estimate/forecast labels, and version
provenance. A forecast labelled as actual fails the gate.

## Approvals

Actions that leave the machine or change production stop for a person:
`push`, `merge`, `deploy`, `send`, `pay`, `trade` and
`destructive-data-change`.

An approval binds one action, one target and the canonical integration
candidate's content revision. Changing the candidate invalidates the approval.
A pending request expires after 30 minutes. Only a host-verified user can
approve or reject; an agent, a system principal, or the requesting session
cannot approve its own action.

The approval gate is the only sanctioned path for a future action executor. This
revision has no push/merge/deploy/send/pay/trade executor to call it.

## Caps and accounting

A run can cap tokens, cost, turns, tool calls, retries, minutes and worktrees,
per run and per agent. Every child session counts, including retries, AI HR
sessions and evaluator sessions. The anchor session is not the run budget.

A session with tokens and no reported cost is marked **unpriced**, not billed as
zero. Exhaustion stops the run with a visible reason; a retry or admission past
the budget is refused. Lowering a default affects the next run, not one already
running.

## Watching a run

The active run view has seven tabs: **Chat**, **Tasks**, **Agents**,
**Artifacts**, **Changes**, **Checks** and **Activity**.

- Chat holds the goal, questions and delivery summary.
- Tasks shows dependencies, owner, status, retries and blockers.
- Agents shows the real sessions, actor kind, definition snapshot and model;
  clicking one opens its session.
- Artifacts shows immutable versions and finance calculation provenance.
- Changes shows the declared baseline, integration candidate and diffs.
- Checks shows evidence, gate results and deterministic calculations.
- Activity shows the event timeline, approvals and Watcher events.

Updates arrive on the existing event stream. There is no per-agent polling and
no second event hub. The Activity/DAG pane reads the same run snapshot as the
workspace view.

Manage pages cover Workspace settings, Teams, Agent Library, AI HR, Workflows,
Tools & MCP, Actors & Watcher and Workspace usage. Workspace settings are saved
once in profile settings (`preferences.json`), never in a run sidecar; a run
keeps the caps and snapshot it started with. The existing agent editor and MCP
page remain the single editing surfaces.

## Solo behavior and `double`

Solo goals are the default and keep their existing statuses, audit, objective
file, fork behavior and stale-write guards. A missing or malformed strategy
reads as solo.

The legacy `double` strategy name aliases the workspace strategy. There is no
`/double` command or run mode in `packages/ui`, and this checkout has no server
or CLI `double` path to preserve. A fork does not inherit a live workspace-run
pointer.

For the full compatibility statement, see [migration.md](./migration.md).
