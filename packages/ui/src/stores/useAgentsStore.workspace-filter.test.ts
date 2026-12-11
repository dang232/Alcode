import { describe, expect, test } from 'bun:test';

import { filterVisibleAgents, isWorkspaceLaneAgent } from './useAgentsStore';
import type { Agent } from '@/lib/opencode/model';

const agent = (name: string, extra: Partial<Agent> = {}) => ({ name, mode: 'all', ...extra }) as Agent;

describe('visible agents', () => {
  test('a run lane never reaches the chat agent picker', () => {
    const agents = [
      agent('atlas', { mode: 'primary' }),
      agent('workspace-software-architect'),
      agent('workspace-business-ops-team-lead'),
    ];
    expect(filterVisibleAgents(agents).map((entry) => entry.name)).toEqual(['atlas']);
    expect(isWorkspaceLaneAgent(agents[1])).toBe(true);
    expect(isWorkspaceLaneAgent(agents[0])).toBe(false);
  });

  test('hidden agents stay hidden beside the lane rule', () => {
    const agents = [agent('title', { hidden: true }), agent('workspace-software-reviewer'), agent('hephaestus')];
    expect(filterVisibleAgents(agents).map((entry) => entry.name)).toEqual(['hephaestus']);
  });
});
