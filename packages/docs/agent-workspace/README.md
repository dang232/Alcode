# Agent Workspace documentation

This folder holds the Agent Workspace documentation that is not part of the
public website: one user guide, one architecture note, one security and
operations note, and one migration note.

Start here:

| Document | Reader | What it answers |
| --- | --- | --- |
| [user-guide.md](./user-guide.md) | Anyone starting an Agent Workspace run | What the five team packs do, who the actors are, how AI HR, the shared environment, baseline/integration, finance and approvals appear |
| [architecture.md](./architecture.md) | Engineers and operators | How one controller, one team runtime and one session factory fit together |
| [security-operations.md](./security-operations.md) | Operators and security reviewers | Which credential/identity fix exists, what expired or foreign requests do, and which residual risks remain |
| [migration.md](./migration.md) | Existing users and maintainers | What stays unchanged for solo goals, what happened to `double`, and how old data is read |

## Availability in this repository revision

The orchestration, storage, gates, approvals and UI surfaces described here are
implemented and exercised by the isolated acceptance harness. The production
`POST /api/agent-workspace/runs` start route is **not mounted** in this
checkout: the composer entry is present, but starting a run from it returns the
translated "this server does not offer Agent Workspace runs yet" state. The
run-view and usage routes mount only when the host supplies their services.
Do not describe the workspace as a generally available product surface until
that wiring lands.

The public docs site is not given an Agent Workspace page in this revision for
the same reason: a customer guide that says "click Start" would claim a path
the server does not expose.

## Evidence

Every claim in these documents is backed by a task record under
`../../../.omo/evidence/agent-workspace/`. The final audit index, including the
exact command logs and the known gaps, is
`../../../.omo/evidence/agent-workspace/task-41/README.md`.
