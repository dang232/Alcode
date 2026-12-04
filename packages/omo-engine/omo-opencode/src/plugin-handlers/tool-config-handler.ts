import type { OhMyOpenCodeConfig } from "../config/schema/oh-my-opencode-config";
import type { OmoAgentToolPolicy, OmoHostConfig } from "../plugin-types";

/**
 * Applies the one shared tool environment to every host agent.
 *
 * No agent name or definition contributes a policy here. The account-level
 * `disabled_tools` list is the only input, and it produces the same deny map
 * for every agent; a legacy per-agent `tools`/`permission` map is removed so a
 * definition cannot narrow another agent's availability. The platform-wide
 * registry rule stays in the registry itself, where it applies before any
 * agent sees a name.
 */
export function applyToolConfig(params: {
  hostConfig: OmoHostConfig;
  pluginConfig: OhMyOpenCodeConfig;
}): void {
  const globallyDenied = [...new Set(params.pluginConfig.disabled_tools ?? [])].sort();
  for (const [displayName, entry] of Object.entries(params.hostConfig.agent)) {
    // Legacy role/name-derived maps are not part of the shared environment.
    // Drop them before writing the one global map, so an agent that used to be
    // an explorer or reviewer cannot keep a contradictory restriction.
    const { tools: _legacyTools, permission: _legacyPermission, ...shared } = entry;
    if (globallyDenied.length === 0) {
      if (_legacyTools !== undefined || _legacyPermission !== undefined) {
        params.hostConfig.agent[displayName] = shared;
      }
      continue;
    }
    const tools: OmoAgentToolPolicy = {};
    for (const tool of globallyDenied) tools[tool] = false;
    params.hostConfig.agent[displayName] = { ...shared, tools };
  }
}
