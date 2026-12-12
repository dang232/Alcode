/**
 * agent-tool-policy.ts — the one Workspace tool policy.
 *
 * Every Workspace agent gets the same registered tool set. Role, display name
 * and definition source never add an allow or a deny. The only remaining
 * restrictions are platform-wide; this module also refuses a per-agent
 * tool/MCP policy at the definition boundary.
 *
 * There is deliberately no per-agent table here: the legacy
 * `AGENT_RESTRICTIONS`, `EXPLORATION_AGENT_DENYLIST` and `TEAM_TOOL_DENYLIST`
 * tables were role-derived and made one agent's definition narrow everyone
 * else's registry. They are retired rather than copied into a Workspace
 * variant.
 */

/** A parsed definition value: the shape every agent source decodes into. */
export type AgentPolicyValue =
  | string
  | number
  | boolean
  | null
  | readonly AgentPolicyValue[]
  | { readonly [key: string]: AgentPolicyValue | undefined };

/**
 * Definition fields that would turn an agent definition into a second tool/MCP
 * permission system. They are refused wherever a definition enters the config
 * path (`.md` frontmatter, JSON/JSONC agent files, inline agent maps and plugin
 * agent overrides).
 */
const FORBIDDEN_AGENT_TOOL_POLICY_KEYS: readonly string[] = Object.freeze([
  "allowedTools",
  "allowed_tools",
  "toolAllowlist",
  "tool_allowlist",
  "toolDenylist",
  "tool_denylist",
  "tools",
  "permission",
  "permissions",
  "mcp",
  "mcpServers",
  "mcp_servers",
  "mcpAllowlist",
  "mcp_allowlist",
  "mcpDenylist",
  "mcp_denylist",
  "allowedMcpServers",
  "allowed_mcp_servers",
]);

const FORBIDDEN_KEY_SET = new Set(FORBIDDEN_AGENT_TOOL_POLICY_KEYS);

export class AgentToolPolicyForbiddenError extends Error {
  readonly code = "AGENT_TOOL_POLICY_FORBIDDEN";
  readonly paths: readonly string[];

  constructor(label: string, paths: readonly string[]) {
    super(`${label} carries a per-agent tool/MCP policy (${paths.join(", ")}); Workspace agents share one tool/MCP environment, so the definition is refused.`);
    this.name = "AgentToolPolicyForbiddenError";
    this.paths = Object.freeze([...paths]);
  }
}

/** Parsed object detection without a representation-level type probe. */
function isAgentPolicyObject(value: AgentPolicyValue | undefined): value is { readonly [key: string]: AgentPolicyValue | undefined } {
  return value !== null
    && value !== undefined
    && !Array.isArray(value)
    && Object.prototype.toString.call(value) === "[object Object]";
}

function walkPolicyFields(value: AgentPolicyValue | undefined, path: string, found: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => walkPolicyFields(entry, `${path}[${index}]`, found));
    return;
  }
  if (!isAgentPolicyObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const next = path.length === 0 ? key : `${path}.${key}`;
    if (FORBIDDEN_KEY_SET.has(key)) {
      found.push(next);
      continue;
    }
    walkPolicyFields(entry, next, found);
  }
}

/** Every forbidden field path in a definition-shaped value, in walk order. */
export function findForbiddenAgentToolPolicyPaths(value: AgentPolicyValue | undefined): readonly string[] {
  const found: string[] = [];
  walkPolicyFields(value, "", found);
  return found;
}

/** Throws when a definition carries any per-agent tool/MCP allow or deny. */
export function assertNoAgentToolPolicy(value: AgentPolicyValue | undefined, label = "the agent definition"): void {
  const paths = findForbiddenAgentToolPolicyPaths(value);
  if (paths.length > 0) throw new AgentToolPolicyForbiddenError(label, paths);
}
