import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  TeamSpecValidationError,
  validateMemberEligibility,
  validateSpec,
} from '../../../../omo-engine/team-core/src/team-registry/validator.ts';
import {
  AgentDefinitionSchema,
  createAgentDefinitionSnapshot,
} from './contracts.js';
import { createWorkspaceTeamRegistry, WorkspaceTeamError } from './teams.js';

const NOW = 1_800_000_000_000;
const HASH_A = 'a'.repeat(64);
const OUTPUT_CONTRACT = {
  format: 'markdown',
  requiredSections: [],
  requiredArtifacts: [],
  acceptanceCriteria: [],
};
const PRECEDENCE = {
  order: ['run', 'project', 'team', 'agent', 'workspace', 'builtin'],
  effectiveLayer: 'agent',
};

function agentFixture({ id, agentName, model, snapshotId, version = 1, lifecycle = 'active' }) {
  const snapshot = createAgentDefinitionSnapshot({
    version: 1,
    snapshotId,
    definitionId: id,
    definitionVersion: version,
    agentName,
    immutable: true,
    capturedAt: NOW,
    instructions: `${agentName} instructions`,
    model,
    parameters: {},
    resolution: { model: `${model.providerID}/${model.modelID}`, provenance: 'override' },
    fallback: { policy: 'none', entries: [] },
    skills: [],
    knowledge: [],
    outputContract: OUTPUT_CONTRACT,
    tags: [],
    domains: [],
    precedence: PRECEDENCE,
    sourceConfigHash: HASH_A,
  });
  const definition = AgentDefinitionSchema.parse({
    version: 1,
    id,
    agentName,
    displayName: agentName,
    scope: 'personal',
    lifecycle,
    definitionVersion: version,
    currentSnapshotId: snapshot.snapshotId,
    currentSnapshotHash: snapshot.contentHash,
    tags: [],
    domains: [],
    outputContract: OUTPUT_CONTRACT,
    evaluationStatus: 'unrated',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return { definition, snapshot };
}

function fakeAgentLibrary(fixtures) {
  const byId = new Map();
  const byName = new Map();
  const snapshots = new Map();
  for (const fixture of fixtures) {
    byId.set(fixture.definition.id, fixture.definition);
    byName.set(fixture.definition.agentName, fixture.definition);
    snapshots.set(`${fixture.definition.id}/${fixture.snapshot.snapshotId}`, fixture.snapshot);
  }
  const notFound = (code, message) => {
    const error = new Error(message);
    error.code = code;
    throw error;
  };
  return {
    getDefinition(idOrName) {
      const definition = byId.get(idOrName) ?? byName.get(idOrName);
      if (definition === undefined) notFound('definition_not_found', `definition not found: ${idOrName}`);
      return definition;
    },
    getSnapshot(definitionId, snapshotId) {
      const snapshot = snapshots.get(`${definitionId}/${snapshotId}`);
      if (snapshot === undefined) notFound('snapshot_not_found', `snapshot not found: ${definitionId}/${snapshotId}`);
      return snapshot;
    },
  };
}

const LEAD = agentFixture({
  id: 'def_lead',
  agentName: 'director',
  model: { providerID: 'test', modelID: 'lead-model' },
  snapshotId: 'snap_lead_v1',
});
const CODER = agentFixture({
  id: 'def_coder',
  agentName: 'coder',
  model: { providerID: 'test', modelID: 'coder-model' },
  snapshotId: 'snap_coder_v1',
});
const ORACLE = agentFixture({
  id: 'def_oracle',
  agentName: 'oracle',
  model: { providerID: 'test', modelID: 'oracle-model' },
  snapshotId: 'snap_oracle_v1',
});

const member = (key, agentDefinitionId, extra = {}) => ({ key, agentDefinitionId, ...extra });

function teamInput(overrides = {}) {
  return {
    name: 'delivery',
    displayName: 'Delivery',
    leadMemberKey: 'lead',
    members: [
      member('lead', LEAD.definition.id),
      member('coder-1', CODER.definition.id),
      member('coder-2', CODER.definition.id, {
        modelOverride: { providerID: 'override', modelID: 'override-model' },
      }),
      member('oracle', ORACLE.definition.id),
    ],
    workflow: { definitionId: 'workflow-delivery', definitionVersion: 1 },
    executionMode: 'parallel',
    caps: { maxMembers: 4, maxParallelMembers: 2 },
    qualityPolicy: { requireIndependentReview: true, requiredEvidence: ['test', 'review'] },
    ...overrides,
  };
}

const failureCode = async (promise) => {
  try {
    await promise;
    throw new Error('expected a WorkspaceTeamError');
  } catch (error) {
    expect(error).toBeInstanceOf(WorkspaceTeamError);
    return error.code;
  }
};

let root;
let registry;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-teams-'));
  registry = createWorkspaceTeamRegistry({
    dataDir: root,
    agentLibrary: fakeAgentLibrary([LEAD, CODER, ORACLE]),
    now: () => NOW,
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspace team registry', () => {
  it('creates an ordered team pinned to agent definition snapshots', async () => {
    const team = await registry.createTeam(teamInput());

    expect(team).toMatchObject({
      name: 'delivery',
      displayName: 'Delivery',
      definitionVersion: 1,
      lifecycle: 'active',
      executionMode: 'parallel',
      workflow: { definitionId: 'workflow-delivery', definitionVersion: 1 },
      qualityPolicy: { requireIndependentReview: true, requiredEvidence: ['test', 'review'] },
    });
    expect(team.id).toMatch(/^team_/);
    expect(team.currentSnapshotId).toMatch(/^snap_/);
    expect(team.currentSnapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(team.members.map((entry) => entry.key)).toEqual(['lead', 'coder-1', 'coder-2', 'oracle']);
    expect(team.members[1]).toMatchObject({
      agentName: 'coder',
      definitionSnapshotId: CODER.snapshot.snapshotId,
      definitionSnapshotHash: CODER.snapshot.contentHash,
    });
    expect(team.members[2].modelOverride).toEqual({ providerID: 'override', modelID: 'override-model' });
  });

  it('materializes to a valid team-core TeamSpec with a workspace-only eligibility policy', async () => {
    const team = await registry.createTeam(teamInput());
    const materialized = await registry.materializeTeam(team.id);

    expect(materialized.spec.name).toBe('delivery');
    expect(materialized.spec.leadAgentId).toBe('lead');
    expect(materialized.spec.members.map((entry) => entry.name)).toEqual(['lead', 'coder-1', 'coder-2', 'oracle']);
    expect(materialized.spec.members.map((entry) => entry.subagent_type)).toEqual([
      'director',
      'coder',
      'coder',
      'oracle',
    ]);
    expect(materialized.lead).toMatchObject({
      key: 'lead',
      agentName: 'director',
      model: { providerID: 'test', modelID: 'lead-model' },
      definition: { snapshotId: LEAD.snapshot.snapshotId, contentHash: LEAD.snapshot.contentHash },
    });
    expect(materialized.members).toHaveLength(3);
    expect(materialized.members.map((entry) => entry.key)).toEqual(['coder-1', 'coder-2', 'oracle']);
    expect(materialized.members[1].model).toEqual({ providerID: 'override', modelID: 'override-model' });
    expect(materialized.members[2].model).toEqual({ providerID: 'test', modelID: 'oracle-model' });
    expect(materialized.bounds).toEqual({ maxMembers: 3, maxParallelMembers: 2, maxWallClockMinutes: 120 });
    expect(materialized.sidecarDefinitions).toEqual({
      teamId: team.id,
      teamSnapshotId: team.currentSnapshotId,
      workflowId: 'workflow-delivery',
      agentSnapshotIds: [
        LEAD.snapshot.snapshotId,
        CODER.snapshot.snapshotId,
        ORACLE.snapshot.snapshotId,
      ],
    });

    // The legacy roster still refuses the same materialized spec, and the
    // oracle member specifically keeps its hard-reject message.
    expect(() => validateSpec(materialized.spec)).toThrow(TeamSpecValidationError);
    const oracleMember = materialized.spec.members.find((entry) => entry.subagent_type === 'oracle');
    expect(() => validateMemberEligibility(oracleMember)).toThrow("Agent 'oracle' is read-only");
  });

  it('edits into a new version and keeps the old snapshot readable', async () => {
    const first = await registry.createTeam(teamInput());
    const second = await registry.updateTeam(first.id, {
      displayName: 'Delivery v2',
      leadMemberKey: 'coder-1',
      members: [
        member('lead', LEAD.definition.id),
        member('coder-1', CODER.definition.id),
        member('coder-2', CODER.definition.id, {
          modelOverride: { providerID: 'override', modelID: 'override-model' },
        }),
        member('oracle', ORACLE.definition.id),
      ],
    });

    expect(second.definitionVersion).toBe(2);
    expect(second.displayName).toBe('Delivery v2');
    expect(second.lead.memberKey).toBe('coder-1');
    expect(second.currentSnapshotId).not.toBe(first.currentSnapshotId);

    const oldSnapshot = await registry.getTeamSnapshot(first.id, first.currentSnapshotId);
    expect(oldSnapshot.content.definitionVersion).toBe(1);
    expect(oldSnapshot.content.displayName).toBe('Delivery');

    const materialized = await registry.materializeTeam(second.id);
    expect(materialized.lead.key).toBe('coder-1');
    expect(materialized.lead.agentName).toBe('coder');
    expect(materialized.members.map((entry) => entry.key)).toEqual(['lead', 'coder-2', 'oracle']);
  });

  it('clones a team under a new name with the same pinned members', async () => {
    const original = await registry.createTeam(teamInput());
    const clone = await registry.cloneTeam(original.id, { name: 'delivery-copy', displayName: 'Delivery Copy' });

    expect(clone.id).not.toBe(original.id);
    expect(clone.name).toBe('delivery-copy');
    expect(clone.displayName).toBe('Delivery Copy');
    expect(clone.definitionVersion).toBe(1);
    expect(clone.members).toEqual(original.members);
    expect((await registry.getTeam(original.id)).name).toBe('delivery');
  });

  it('archives a team and refuses further edits and new runs', async () => {
    const team = await registry.createTeam(teamInput());
    const archived = await registry.archiveTeam(team.id);

    expect(archived.lifecycle).toBe('archived');
    expect(archived.definitionVersion).toBe(2);
    expect(await failureCode(registry.updateTeam(team.id, { displayName: 'Nope' }))).toBe('team_archived');
    expect(await failureCode(registry.resolveRunTeam({ teamId: team.id }))).toBe('team_archived');
  });

  it('refuses a team over its configured member cap before any run', async () => {
    const team = await registry.createTeam(teamInput({ caps: { maxMembers: 3, maxParallelMembers: 2 } }));

    expect(await failureCode(registry.resolveRunTeam({ teamId: team.id }))).toBe('team_member_cap_exceeded');
  });

  it('never raises the legacy 8-member limit through a configured cap', async () => {
    expect(await failureCode(registry.createTeam(teamInput({
      caps: { maxMembers: 9, maxParallelMembers: 2 },
    })))).toBe('team_cap_exceeds_legacy_limit');
  });

  it('refuses an unknown agent definition and a mismatched pinned snapshot', async () => {
    const missing = teamInput({
      members: [member('lead', 'def_missing')],
    });
    expect(await failureCode(registry.createTeam(missing))).toBe('agent_definition_not_found');

    const team = await registry.createTeam(teamInput());
    const later = await registry.updateTeam(team.id, {
      members: [
        member('lead', LEAD.definition.id, { definitionSnapshotId: 'snap_not_there' }),
        member('coder-1', CODER.definition.id),
      ],
    }).catch((error) => error);
    expect(later).toBeInstanceOf(WorkspaceTeamError);
    expect(later.code).toBe('agent_snapshot_not_found');
  });

  it('pins a run to the exact team version selected', async () => {
    const first = await registry.createTeam(teamInput());
    const second = await registry.updateTeam(first.id, { displayName: 'Delivery v2' });

    const oldRun = await registry.resolveRunTeam({ teamId: first.id, snapshotId: first.currentSnapshotId });
    const currentRun = await registry.resolveRunTeam({ teamId: first.id });

    expect(oldRun.team.definitionVersion).toBe(1);
    expect(oldRun.team.displayName).toBe('Delivery');
    expect(oldRun.sidecarDefinitions.teamSnapshotId).toBe(first.currentSnapshotId);
    expect(currentRun.team.definitionVersion).toBe(2);
    expect(currentRun.sidecarDefinitions.teamSnapshotId).toBe(second.currentSnapshotId);
  });
});
