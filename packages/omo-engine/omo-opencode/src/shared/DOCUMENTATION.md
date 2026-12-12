# Shared agent tool policy

## Ownership

`agent-tool-policy.ts` owns the one tool/MCP policy for every Workspace agent.
The registry that consumes it is `../plugin/tool-registry.ts`; the config
writers that enforce its definition boundary are
`../plugin-handlers/agent-config-assembly.ts` and
`../plugin-handlers/agent-config-handler.ts`.

This module owns no tool implementation, MCP server, permission check or
credential. Those stay with the plugin registry, the OpenCode MCP loader and
the host-owned guards.

## Invariants

1. Role, display name, catalog source and definition scope never add, remove or
   narrow a tool or MCP server. One Workspace context resolves one set.
2. A definition cannot carry a second policy. Any `allowedTools`, `tools`,
   `permission(s)`, `mcp`, `mcpServers`, allowlist/denylist or equivalent field
   is refused with `AGENT_TOOL_POLICY_FORBIDDEN` before the definition enters
   the config path.
3. Only documented platform-wide rules survive in the registry: the
   `task_*` family except `task_output`, and `teammate`, remain disabled. They
   are enforced as one global list, not derived from an agent's identity.
4. The legacy `AGENT_RESTRICTIONS`, `EXPLORATION_AGENT_DENYLIST` and
   `TEAM_TOOL_DENYLIST` tables are retired. A new role-derived table would
   reintroduce the instance-wide union bug this policy removes.

## Decisions

### Why there is no per-agent table

The registry is built once for the instance. A per-agent table that unions
every role's denials removes a tool from every agent, so one role can silently
change another role's capabilities. The Workspace contract is that role only
defines responsibility; access is a platform property. Rejected: copying the
legacy role tables into a Workspace-specific variant.

### Why the definition boundary is the enforcement point

A policy field in an agent definition is a model- or user-authored authorization
claim. Refusing the whole definition at parse time keeps the config source of
truth from carrying a second permission system, and it gives the author one
named error instead of a silently ignored field. Rejected: dropping unknown
fields during assembly, which would let a saved definition look narrower than
it is.

### Why global dispatch denials stay

`task_*` except `task_output`, and `teammate`, are cross-cutting dispatch rules
that protect the workspace from recursive task/team creation. They are not role
differences, so they stay in the one registry and apply identically to every
agent. Rejected: removing every denial, which would let a specialist spawn an
unbounded task tree outside the controller's admission and caps.
