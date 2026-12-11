import { useContext } from 'react';
import type { Agent } from '@/lib/opencode/model';
import type { Theme } from '@/types/theme';
import { ThemeSystemContext } from '@/contexts/theme-system-context';
import { useConfigStore } from '@/stores/useConfigStore';
import { filterVisibleAgents } from '@/stores/useAgentsStore';
import { createAgentColorResolver, type AgentColor } from '@/lib/agentColors';

// Message footers share one allocation with the composer. Immutable theme and
// roster identities invalidate it; weak keys release obsolete snapshots.
const resolvers = new WeakMap<Theme, WeakMap<Agent[], ReturnType<typeof createAgentColorResolver>>>();

// A surface rendered outside the theme provider (an isolated test, a guest
// panel) still names agents; these theme variables resolve in every shell, and
// keeping the hash stable means an agent keeps one colour per render tree.
const FALLBACK_COLORS = [
  'var(--syntax-keyword)',
  'var(--syntax-type)',
  'var(--syntax-function)',
  'var(--syntax-number)',
  'var(--syntax-string)',
  'var(--syntax-operator)',
];

const fallbackColor = (name: string | undefined): AgentColor => {
  if (!name) return { color: 'var(--status-success)' };
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) hash = (Math.imul(hash, 31) + name.charCodeAt(index)) | 0;
  return { color: FALLBACK_COLORS[(hash >>> 0) % FALLBACK_COLORS.length] };
};

export function useAgentColors() {
  const themeSystem = useContext(ThemeSystemContext);
  const agents = useConfigStore((state) => state.agents);
  if (!themeSystem) return fallbackColor;
  return resolveAgentColors(themeSystem.currentTheme, agents, filterVisibleAgents(agents));
}

/**
 * Colours for every configured agent, including a run's own `workspace-*`
 * lanes. The composer hides those lanes, but a room line that mentions one
 * must still show its owner's colour instead of a hash fallback.
 */
export function useAllAgentColors() {
  const themeSystem = useContext(ThemeSystemContext);
  const agents = useConfigStore((state) => state.agents);
  if (!themeSystem) return fallbackColor;
  return resolveAgentColors(themeSystem.currentTheme, agents, agents);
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
