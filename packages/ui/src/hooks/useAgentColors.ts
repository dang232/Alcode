import type { Agent } from '@/lib/opencode/model';
import type { Theme } from '@/types/theme';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { useConfigStore } from '@/stores/useConfigStore';
import { filterVisibleAgents } from '@/stores/useAgentsStore';
import { createAgentColorResolver } from '@/lib/agentColors';

// Message footers share one allocation with the composer. Immutable theme and
// roster identities invalidate it; weak keys release obsolete snapshots.
const resolvers = new WeakMap<Theme, WeakMap<Agent[], ReturnType<typeof createAgentColorResolver>>>();

export function useAgentColors() {
  const { currentTheme } = useThemeSystem();
  const agents = useConfigStore((state) => state.agents);
  return resolveAgentColors(currentTheme, agents, filterVisibleAgents(agents));
}

/**
 * Colours for every configured agent, including a run's own `workspace-*`
 * lanes. The composer hides those lanes, but a room line that mentions one
 * must still show its owner's colour instead of a hash fallback.
 */
export function useAllAgentColors() {
  const { currentTheme } = useThemeSystem();
  const agents = useConfigStore((state) => state.agents);
  return resolveAgentColors(currentTheme, agents, agents);
}

function resolveAgentColors(
  currentTheme: Theme,
  roster: Agent[],
  visible: Agent[],
): ReturnType<typeof createAgentColorResolver> {
  let byRoster = resolvers.get(currentTheme);
  if (!byRoster) {
    byRoster = new WeakMap();
    resolvers.set(currentTheme, byRoster);
  }
  let resolver = byRoster.get(roster);
  if (!resolver) {
    resolver = createAgentColorResolver(currentTheme, visible);
    byRoster.set(roster, resolver);
  }
  return resolver;
}
