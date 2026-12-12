import { describe, expect, it } from 'vitest';

import {
  ULW_LEAD_AGENT,
  ULW_LEAD_ROLE,
  ensureWorkspaceAgents,
  workspaceAgentName,
} from './workspace-agents.js';

const fakeLibrary = (existing = []) => {
  const created = [];
  return {
    created,
    listDefinitions: async () => existing.map((agentName) => ({ agentName })),
    createDefinition: async (input) => {
      created.push(input);
      return { id: `def_${input.agentName}`, agentName: input.agentName };
    },
  };
};

const role = (overrides = {}) => ({
  key: 'architect',
  agentName: workspaceAgentName('software', 'architect'),
  catalogAgent: 'atlas',
  title: 'Architect',
  prompt: 'You are the architect for the Software workspace run.',
  ...overrides,
});

describe('workspace agent roster', () => {
  it('names every role after the pack and the role, safely', () => {
    expect(workspaceAgentName('software', 'team-lead')).toBe('workspace-software-team-lead');
    expect(workspaceAgentName('Business Ops', 'process mapper')).toBe('workspace-business-ops-process-mapper');
  });

  it('creates one agent per role with the role prompt and an inherited model', async () => {
    const agentLibrary = fakeLibrary();
    const result = await ensureWorkspaceAgents({
      agentLibrary,
      pack: 'software',
      packDisplayName: 'Software',
      roles: [role(), role({ key: 'reviewer', agentName: workspaceAgentName('software', 'reviewer'), catalogAgent: 'hephaestus' })],
    });

    expect(result.created).toEqual(['workspace-software-architect', 'workspace-software-reviewer']);
    expect(agentLibrary.created).toHaveLength(2);
    expect(agentLibrary.created[0].agentName).toBe('workspace-software-architect');
    expect(agentLibrary.created[0].config.system).toContain('You are the architect for the Software workspace run.');
    expect(agentLibrary.created[0].config.system).toContain('room.post');
    expect(agentLibrary.created[0].config.system).toContain('read, glob and grep');
    expect(agentLibrary.created[0].config.mode).toBe('all');
    expect(typeof agentLibrary.created[0].config.model).toBe('string');
    expect(agentLibrary.created[0].config.model).toContain('/');
    expect(agentLibrary.created[0].displayName).toContain('Architect');
  });

  it('never overwrites an existing agent definition', async () => {
    const agentName = workspaceAgentName('software', 'architect');
    const agentLibrary = fakeLibrary([agentName]);
    const result = await ensureWorkspaceAgents({
      agentLibrary,
      pack: 'software',
      roles: [role({ agentName })],
    });

    expect(result.created).toEqual([]);
    expect(result.reused).toEqual([agentName]);
    expect(agentLibrary.created).toEqual([]);
  });

  it('adds the room rule to an untouched definition and leaves an edited one alone', async () => {
    const untouched = {
      agentName: workspaceAgentName('software', 'architect'),
      definitionVersion: 1,
      createdAt: 10,
      updatedAt: 10,
    };
    const edited = {
      agentName: workspaceAgentName('software', 'reviewer'),
      definitionVersion: 3,
      createdAt: 10,
      updatedAt: 40,
    };
    const records = new Map([[untouched.agentName, untouched], [edited.agentName, edited]]);
    const updates = [];
    const agentLibrary = {
      listDefinitions: async () => [untouched, edited],
      createDefinition: async () => {},
      getDefinition: async (name) => records.get(name) ?? null,
      updateDefinition: async (name, input) => { updates.push({ name, input }); },
    };
    const result = await ensureWorkspaceAgents({
      agentLibrary,
      pack: 'software',
      roles: [role(), role({ key: 'reviewer', agentName: workspaceAgentName('software', 'reviewer') })],
    });

    expect(updates.map((update) => update.name)).toEqual([workspaceAgentName('software', 'architect')]);
    expect(updates[0].input.config.system).toContain('room.post');
    expect(result.updated).toEqual([workspaceAgentName('software', 'architect')]);
  });

  it('prefers an explicit workspace default model over the inherited chain', async () => {
    const agentLibrary = fakeLibrary();
    await ensureWorkspaceAgents({
      agentLibrary,
      pack: 'software',
      roles: [role()],
      defaultModel: 'acme/workspace-model',
    });

    expect(agentLibrary.created[0].config.model).toBe('acme/workspace-model');
  });

  it('provisions the ULW run lead as its own agent', async () => {
    const agentLibrary = fakeLibrary();
    await ensureWorkspaceAgents({
      agentLibrary,
      pack: 'ulw',
      packDisplayName: 'ULW',
      roles: [ULW_LEAD_ROLE],
    });

    expect(ULW_LEAD_AGENT).toBe('workspace-ulw-lead');
    expect(agentLibrary.created[0].agentName).toBe(ULW_LEAD_AGENT);
    expect(agentLibrary.created[0].config.system).toContain('lead of one ULW run');
    expect(agentLibrary.created[0].config.system.toLowerCase()).toContain('do not inherit');
  });

  it('falls back to the catalog chain so a first run needs no settings', async () => {
    const agentLibrary = fakeLibrary();
    await ensureWorkspaceAgents({
      agentLibrary,
      pack: 'software',
      roles: [role({ catalogAgent: 'unknown-agent' })],
    });

    const model = agentLibrary.created[0].config.model;
    expect(typeof model).toBe('string');
    expect(model).toContain('/');
  });
});
