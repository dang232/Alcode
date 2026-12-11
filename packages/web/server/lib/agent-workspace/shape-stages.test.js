import { describe, expect, it } from 'vitest';

import { resolveShapePlan } from './shape-stages.js';

const HASH = 'c'.repeat(64);
const definition = (snapshotId) => ({ snapshotId, contentHash: HASH });

const member = (overrides = {}) => ({
  key: 'architect',
  agentName: 'workspace-software-architect',
  model: { providerID: 'test', modelID: 'arch-model' },
  definition: definition('snap_arch'),
  role: 'architect',
  ...overrides,
});

const teamRun = (members) => ({
  team: { id: 'team-software', name: 'software' },
  lead: {
    key: 'team-lead',
    agentName: 'workspace-ulw-lead',
    model: { providerID: 'test', modelID: 'lead-model' },
    definition: definition('snap_lead'),
  },
  members,
  models: {},
  agentNames: [],
  sidecarDefinitions: {},
});

const softwareMembers = () => ([
  member(),
  member({ key: 'implementer-api', agentName: 'workspace-software-implementer-api', role: 'implementer-api' }),
  member({ key: 'implementer-ui', agentName: 'workspace-software-implementer-ui', role: 'implementer-ui' }),
  member({ key: 'tester', agentName: 'workspace-software-tester', role: 'tester' }),
  member({ key: 'reviewer', agentName: 'workspace-software-reviewer' }),
]);

describe('resolveShapePlan', () => {
  it('builds linked analyze tasks for an analysis goal', () => {
    const result = resolveShapePlan({
      teamRun: teamRun(softwareMembers()),
      goal: { objective: 'Analyze the repository structure and report the modules' },
    });

    expect(result).not.toBeNull();
    expect(result.shape.kind).toBe('analyze');
    expect(result.teamRun.members.map((entry) => entry.key)).toEqual(['architect', 'reviewer']);
    expect(result.teamRun.workflow).toBeUndefined();
    expect(result.rawPlan.classification.strategy).toBe('shape:analyze');
    expect(result.rawPlan.tasks.map((task) => task.key)).toEqual(['recon', 'totalize', 'review-brief']);
    expect(result.rawPlan.tasks[0].blocks).toEqual(['totalize']);
    expect(result.rawPlan.tasks[1].blockedBy).toEqual(['recon']);
    expect(result.rawPlan.tasks[2].blockedBy).toEqual(['totalize']);
  });

  it('appends the secops duty to the review stage for defensive goals', () => {
    const result = resolveShapePlan({
      teamRun: teamRun(softwareMembers()),
      goal: { objective: 'Audit the login flow for SQL injection vulnerabilities' },
    });

    expect(result.shape.kind).toBe('secops');
    const review = result.rawPlan.tasks.find((task) => task.key === 'review-brief');
    expect(review.acceptanceCriteria).toContain('threats, affected surfaces and severity are named explicitly');
  });

  it('carries variant models, parameters and prompts into the raw plan', () => {
    const members = [
      member({ model: { providerID: 'test', modelID: 'arch-model', variant: 'high' }, parameters: { temperature: 0 }, prompt: 'Be terse.' }),
      member({ key: 'reviewer', agentName: 'workspace-software-reviewer', role: 'qa-review' }),
    ];
    const result = resolveShapePlan({
      teamRun: teamRun(members),
      goal: { objective: 'Analyze the repository structure' },
    });

    expect(result.teamRun.models.architect).toEqual({ providerID: 'test', modelID: 'arch-model', variant: 'high' });
    const planned = result.rawPlan.team.members.find((entry) => entry.name === 'architect');
    expect(planned.model).toEqual({ providerID: 'test', modelID: 'arch-model', variant: 'high' });
    expect(planned.parameters).toEqual({ temperature: 0 });
    expect(planned.prompt).toBe('Be terse.');
    expect(result.rawPlan.team.members.find((entry) => entry.name === 'reviewer').role).toBe('qa-review');
  });

  it('returns null outside the shaped path', () => {
    const full = teamRun(softwareMembers());
    expect(resolveShapePlan({ teamRun: { ...full, team: { id: 'x', name: 'marketing' } }, goal: { objective: 'Analyze the repo' } })).toBeNull();
    expect(resolveShapePlan({ teamRun: { ...full, members: 'nope' }, goal: { objective: 'Analyze the repo' } })).toBeNull();
    expect(resolveShapePlan({ teamRun: full, goal: {} })).toBeNull();
    expect(resolveShapePlan({ teamRun: full, goal: { objective: '   ' } })).toBeNull();
    expect(resolveShapePlan({ teamRun: full, goal: { objective: 'Build a REST API with integration tests' } })).toBeNull();
    expect(resolveShapePlan({ teamRun: full, goal: { objective: 'Fix the typo in the frontend service' } })).toBeNull();
    expect(resolveShapePlan({
      teamRun: teamRun(softwareMembers().filter((entry) => entry.key !== 'reviewer')),
      goal: { objective: 'Analyze the repository structure' },
    })).toBeNull();
  });
});
