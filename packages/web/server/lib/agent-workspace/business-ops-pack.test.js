import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { projectTaskCapState } from '../../../../omo-engine/team-core/src/team-tasklist/admission.ts';
import { TeamSpecSchema } from '../../../../omo-engine/team-core/src/types.ts';
import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import {
  AgentDefinitionSchema,
  createAgentDefinitionSnapshot,
} from './contracts.js';
import { createArtifactStore } from './artifacts.js';
import {
  BUSINESS_OPS_REVIEW_FILENAME,
  BUSINESS_OPS_REVIEW_TASK_ID,
  BusinessOpsDeliveryError,
  reviewBusinessOpsDelivery,
} from './business-ops-delivery.js';
import {
  BUSINESS_OPS_DELIVERABLES,
  BUSINESS_OPS_REQUIRED_EVIDENCE,
  BUSINESS_OPS_REQUIRED_INPUTS,
  BUSINESS_OPS_ROLE_DEFINITIONS,
  BUSINESS_OPS_TEAM_DISPLAY_NAME,
  BUSINESS_OPS_TEAM_NAME,
  BUSINESS_OPS_WORKFLOW_DISPLAY_NAME,
  BUSINESS_OPS_WORKFLOW_NAME,
  buildBusinessOpsWorkflowInput,
  buildBusinessOpsWorkflowStages,
  installBusinessOpsPack,
} from './business-ops-pack.js';
import { createWorkspaceController } from './controller.js';
import { createAgentLibrary } from './library.js';
import { installSoftwarePack } from './software-pack.js';
import { createWorkspaceTeamRegistry } from './teams.js';
import { createWorkspaceWorkflowRegistry } from './workflows.js';

const NOW = 1_800_000_000_000;
const HASH_A = 'a'.repeat(64);
const RUN_A = '11111111-1111-4111-8111-111111111111';
const RUN_B = '22222222-2222-4222-8222-222222222222';
const OUTPUT_CONTRACT = {
  format: 'markdown',
  requiredSections: [],
  requiredArtifacts: [],
  acceptanceCriteria: [],
};
const PRECEDENCE = {
  order: ['run', 'project', 'team', 'agent', 'workspace', 'builtin'],
  effectiveLayer: 'builtin',
};

function agentFixture({ id, agentName, domain = 'business-operations' }) {
  const model = { providerID: 'test', modelID: `${agentName}-model` };
  const snapshot = createAgentDefinitionSnapshot({
    version: 1,
    snapshotId: `snap_${id}_v1`,
    definitionId: id,
    definitionVersion: 1,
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
    tags: ['builtin'],
    domains: [domain],
    precedence: PRECEDENCE,
    sourceConfigHash: HASH_A,
  });
  const definition = AgentDefinitionSchema.parse({
    version: 1,
    id,
    agentName,
    displayName: agentName,
    scope: 'builtin',
    lifecycle: 'active',
    definitionVersion: 1,
    currentSnapshotId: snapshot.snapshotId,
    currentSnapshotHash: snapshot.contentHash,
    tags: ['builtin'],
    domains: [domain],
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
    listDefinitions() {
      return [...byName.values()];
    },
    createDefinition(input) {
      const fixture = agentFixture({ id: `def_${input.agentName}`, agentName: input.agentName });
      byId.set(fixture.definition.id, fixture.definition);
      byName.set(fixture.definition.agentName, fixture.definition);
      snapshots.set(`${fixture.definition.id}/${fixture.snapshot.snapshotId}`, fixture.snapshot);
      return fixture.definition;
    },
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

const ATLAS = agentFixture({ id: 'def_atlas', agentName: 'atlas' });
const PROMETHEUS = agentFixture({ id: 'def_prometheus', agentName: 'prometheus' });
const ORACLE = agentFixture({ id: 'def_oracle', agentName: 'oracle' });
const HEPHAESTUS = agentFixture({ id: 'def_hephaestus', agentName: 'hephaestus', domain: 'software' });
const SISYPHUS = agentFixture({ id: 'def_sisyphus', agentName: 'sisyphus', domain: 'software' });
const SISYPHUS_JUNIOR = agentFixture({ id: 'def_sisyphus_junior', agentName: 'sisyphus-junior', domain: 'software' });
const ALL_AGENTS = [ATLAS, PROMETHEUS, ORACLE, HEPHAESTUS, SISYPHUS, SISYPHUS_JUNIOR];

const failureCode = async (promise) => {
  try {
    await promise;
    throw new Error('expected a workspace error');
  } catch (error) {
    return error.code;
  }
};

let root;
let library;
let teamRegistry;
let workflowRegistry;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-business-ops-pack-'));
  library = fakeAgentLibrary(ALL_AGENTS);
  teamRegistry = createWorkspaceTeamRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
  workflowRegistry = createWorkspaceWorkflowRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('Business Operations pack installation', () => {
  it('installs a built-in team and workflow with immutable version snapshots', async () => {
    expect(BUSINESS_OPS_TEAM_NAME).toBe('business-operations');
    expect(BUSINESS_OPS_TEAM_DISPLAY_NAME).toBe('Business Operations');
    expect(BUSINESS_OPS_WORKFLOW_NAME).toBe('business-ops');
    expect(BUSINESS_OPS_WORKFLOW_DISPLAY_NAME).toBe('Business operations');
    expect(BUSINESS_OPS_ROLE_DEFINITIONS.map((role) => role.key)).toEqual([
      'team-lead',
      'process-mapper',
      'analyst',
      'implementation-planner',
    ]);
    expect(BUSINESS_OPS_ROLE_DEFINITIONS.map((role) => role.agentName)).toEqual(BUSINESS_OPS_ROLE_DEFINITIONS.map((role) => role.agentName));
    expect(buildBusinessOpsWorkflowStages().map((stage) => stage.id)).toEqual([
      'map-current',
      'propose',
      'assess',
      'plan',
    ]);

    const { team, workflow } = await installBusinessOpsPack({
      agentLibrary: library,
      teamRegistry,
      workflowRegistry,
    });

    expect(team).toMatchObject({
      name: 'business-operations',
      displayName: 'Business Operations',
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      executionMode: 'serial',
      lead: { memberKey: 'team-lead' },
      workflow: { definitionId: workflow.id, definitionVersion: workflow.definitionVersion },
    });
    expect(team.members.map((member) => member.key)).toEqual([
      'team-lead',
      'process-mapper',
      'analyst',
      'implementation-planner',
    ]);
    expect(team.members.map((member) => member.agentName)).toEqual(BUSINESS_OPS_ROLE_DEFINITIONS.map((role) => role.agentName));
    expect(team.qualityPolicy).toEqual({
      requireIndependentReview: false,
      requiredEvidence: [...BUSINESS_OPS_REQUIRED_EVIDENCE],
    });

    expect(workflow).toMatchObject({
      name: 'business-ops',
      displayName: 'Business operations',
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      maxFanOut: 8,
    });
    expect(workflow.currentSnapshotId).toMatch(/^snap_/);
    expect(workflow.currentSnapshotHash).toMatch(/^[a-f0-9]{64}$/);

    const teamSnapshots = await teamRegistry.listTeamSnapshots(team.id);
    expect(teamSnapshots).toHaveLength(1);
    expect(teamSnapshots[0]).toMatchObject({
      snapshotId: team.currentSnapshotId,
      snapshotHash: team.currentSnapshotHash,
    });
    expect(teamSnapshots[0].content.scope).toBe('builtin');

    const workflowSnapshots = await workflowRegistry.listWorkflowSnapshots(workflow.id);
    expect(workflowSnapshots).toHaveLength(1);
    expect(workflowSnapshots[0].content.stages.map((stage) => stage.id)).toEqual([
      'map-current',
      'propose',
      'assess',
      'plan',
    ]);
    const mapCurrent = workflowSnapshots[0].content.stages.find((stage) => stage.id === 'map-current');
    expect(mapCurrent.outputs).toEqual(['current-state-map.md', 'assumptions.md']);
    const plan = workflowSnapshots[0].content.stages.find((stage) => stage.id === 'plan');
    expect(plan.outputs).toEqual(['validation-steps.md', 'implementation-note.md']);
    expect(plan.acceptance.join(' ')).toMatch(/baseline metric/);
    expect(BUSINESS_OPS_DELIVERABLES.map((item) => item.filename)).toEqual([
      'current-state-map.md',
      'assumptions.md',
      'proposed-state-map.md',
      'impact-estimate.md',
      'validation-steps.md',
      'implementation-note.md',
    ]);
    expect(BUSINESS_OPS_REQUIRED_INPUTS).toHaveLength(BUSINESS_OPS_DELIVERABLES.length);
  });

  it('materializes a valid TeamSpec and the serial map-current/propose/assess/plan graph', async () => {
    const installed = await installBusinessOpsPack({
      agentLibrary: library,
      teamRegistry,
      workflowRegistry,
    });

    const teamRun = await teamRegistry.materializeTeam('business-operations');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
    expect(teamRun.spec.name).toBe('business-operations');
    expect(teamRun.spec.leadAgentId).toBe('team-lead');
    expect(teamRun.spec.members.map((member) => member.name)).toEqual([
      'team-lead',
      'process-mapper',
      'analyst',
      'implementation-planner',
    ]);
    expect(teamRun.spec.members.map((member) => member.subagent_type)).toEqual(BUSINESS_OPS_ROLE_DEFINITIONS.map((role) => role.agentName));
    expect(teamRun.members.map((member) => member.key)).toEqual([
      'process-mapper',
      'analyst',
      'implementation-planner',
    ]);
    expect(teamRun.bounds).toEqual({ maxMembers: 3, maxParallelMembers: 1, maxWallClockMinutes: 120 });

    const workflowRun = await workflowRegistry.materializeWorkflow('business-ops');
    expect(workflowRun.workflow.currentSnapshotId).toBe(installed.workflow.currentSnapshotId);
    expect(workflowRun.order).toEqual(['map-current', 'propose', 'assess', 'plan']);
    const stages = new Map(workflowRun.stages.map((stage) => [stage.id, stage]));
    expect(stages.get('map-current')).toMatchObject({
      agentRole: 'process-mapper',
      dependsOn: [],
      blocks: ['propose'],
      outputs: ['current-state-map.md', 'assumptions.md'],
      qualityGate: {
        requiredEvidence: ['current-state', 'assumptions'],
        requireIndependentReview: false,
      },
    });
    expect(stages.get('propose')).toMatchObject({
      agentRole: 'process-mapper',
      dependsOn: ['map-current'],
      blocks: ['assess'],
      outputs: ['proposed-state-map.md'],
    });
    expect(stages.get('assess')).toMatchObject({
      agentRole: 'analyst',
      dependsOn: ['propose'],
      blocks: ['plan'],
      outputs: ['impact-estimate.md'],
      qualityGate: {
        requiredEvidence: ['estimate-labels'],
        requireIndependentReview: false,
      },
    });
    expect(stages.get('plan')).toMatchObject({
      agentRole: 'implementation-planner',
      dependsOn: ['assess'],
      outputs: ['validation-steps.md', 'implementation-note.md'],
      approvalRequired: false,
      qualityGate: {
        requiredEvidence: ['validation', 'implementation', 'estimate-labels'],
        requireIndependentReview: false,
      },
    });
  });

  it('is idempotent, read-only and cloneable', async () => {
    const first = await installBusinessOpsPack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const second = await installBusinessOpsPack({ agentLibrary: library, teamRegistry, workflowRegistry });

    expect(second.team.definitionVersion).toBe(first.team.definitionVersion);
    expect(second.team.currentSnapshotId).toBe(first.team.currentSnapshotId);
    expect(second.workflow.currentSnapshotId).toBe(first.workflow.currentSnapshotId);

    expect(await failureCode(teamRegistry.updateTeam('business-operations', { displayName: 'Changed' })))
      .toBe('team_builtin_read_only');
    expect(await failureCode(workflowRegistry.updateWorkflow('business-ops', { displayName: 'Changed' })))
      .toBe('workflow_builtin_read_only');
    expect(await failureCode(workflowRegistry.archiveWorkflow('business-ops')))
      .toBe('workflow_builtin_read_only');

    const teamClone = await teamRegistry.cloneTeam('business-operations', { name: 'business-operations-copy' });
    expect(teamClone.scope).toBe('personal');
    expect(teamClone.members.map((member) => member.key)).toEqual(first.team.members.map((member) => member.key));
    const workflowClone = await workflowRegistry.cloneWorkflow('business-ops', { name: 'business-ops-copy' });
    expect(workflowClone.scope).toBe('personal');
    expect(workflowClone.stages).toEqual(first.workflow.stages);
  });

  it('refuses to overwrite a same-named user team or workflow', async () => {
    const userTeam = await teamRegistry.createTeam({
      name: 'business-operations',
      displayName: 'My operations team',
      leadMemberKey: 'lead',
      members: [
        { key: 'lead', agentDefinitionId: ATLAS.definition.id },
        { key: 'mapper', agentDefinitionId: PROMETHEUS.definition.id },
      ],
      workflow: { definitionId: 'workflow-user', definitionVersion: 1 },
    });
    expect(await failureCode(installBusinessOpsPack({ agentLibrary: library, teamRegistry, workflowRegistry })))
      .toBe('team_exists');
    expect((await teamRegistry.getTeam(userTeam.id)).scope).toBe('personal');

    const collisionRoot = path.join(root, 'workflow-collision');
    const collisionTeams = createWorkspaceTeamRegistry({
      dataDir: collisionRoot,
      agentLibrary: library,
      now: () => NOW,
    });
    const collisionWorkflows = createWorkspaceWorkflowRegistry({
      dataDir: collisionRoot,
      agentLibrary: library,
      now: () => NOW,
    });
    await collisionWorkflows.createWorkflow({
      name: 'business-ops',
      displayName: 'My operations workflow',
      stages: [{
        id: 'map-current',
        name: 'Map current',
        dependsOn: [],
        agentRole: 'process-mapper',
        inputs: ['goal'],
        outputs: ['current-state-map.md'],
        acceptance: ['a current-state map exists'],
      }],
    });
    expect(await failureCode(installBusinessOpsPack({
      agentLibrary: library,
      teamRegistry: collisionTeams,
      workflowRegistry: collisionWorkflows,
    }))).toBe('workflow_exists');
    expect(await failureCode(collisionTeams.getTeam('business-operations'))).toBe('team_not_found');
  });

  it('provisions every role agent when the library has none', async () => {
    const emptyRoot = await mkdtemp(path.join(tmpdir(), 'alcode-business-ops-pack-empty-'));
    try {
      const emptyLibrary = fakeAgentLibrary([]);
      const emptyTeams = createWorkspaceTeamRegistry({ dataDir: emptyRoot, agentLibrary: emptyLibrary, now: () => NOW });
      const emptyWorkflows = createWorkspaceWorkflowRegistry({ dataDir: emptyRoot, agentLibrary: emptyLibrary, now: () => NOW });
      const installed = await installBusinessOpsPack({
        agentLibrary: emptyLibrary,
        teamRegistry: emptyTeams,
        workflowRegistry: emptyWorkflows,
      });
      expect(installed.team.members.map((member) => member.agentName))
        .toEqual(BUSINESS_OPS_ROLE_DEFINITIONS.map((role) => role.agentName));
      const definitions = await emptyLibrary.listDefinitions();
      expect(definitions.map((definition) => definition.agentName).sort())
        .toEqual(BUSINESS_OPS_ROLE_DEFINITIONS.map((role) => role.agentName).sort());
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  });

  it('installs beside the Software pack without replacing it', async () => {
    const software = await installSoftwarePack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const businessOps = await installBusinessOpsPack({ agentLibrary: library, teamRegistry, workflowRegistry });

    expect(software.team.definitionVersion).toBe(1);
    expect(businessOps.team.definitionVersion).toBe(1);
    expect((await teamRegistry.getTeam('software')).currentSnapshotId).toBe(software.team.currentSnapshotId);
    expect((await workflowRegistry.getWorkflow('software-delivery')).currentSnapshotId)
      .toBe(software.workflow.currentSnapshotId);
    expect((await teamRegistry.listTeams()).map((team) => team.name).sort())
      .toEqual(['business-operations', 'software']);
  });

  it('installs over the real Agent Library built-in definitions', async () => {
    const realRoot = path.join(root, 'real-library');
    const agentLibrary = createAgentLibrary({
      dataDir: realRoot,
      builtinAgentNames: ['atlas', 'prometheus', 'oracle', 'hephaestus'],
      resolveDefaultModel: () => 'test/default',
      agentConfig: {
        getAgentConfig: (agentName) => ({
          source: agentName.startsWith('workspace-') ? 'md' : 'catalog',
          config: { description: `${agentName} built-in`, prompt: `${agentName} instructions` },
        }),
        createAgent: () => undefined,
        updateAgent: () => undefined,
        deleteAgent: () => undefined,
      },
      now: () => NOW,
    });
    const realTeams = createWorkspaceTeamRegistry({ dataDir: realRoot, agentLibrary, now: () => NOW });
    const realWorkflows = createWorkspaceWorkflowRegistry({ dataDir: realRoot, agentLibrary, now: () => NOW });

    const installed = await installBusinessOpsPack({
      agentLibrary,
      teamRegistry: realTeams,
      workflowRegistry: realWorkflows,
    });
    expect(installed.team.scope).toBe('builtin');
    expect(installed.team.members.map((member) => member.agentName)).toEqual(BUSINESS_OPS_ROLE_DEFINITIONS.map((role) => role.agentName));

    const definitions = await agentLibrary.listDefinitions();
    expect(definitions).toHaveLength(4 + BUSINESS_OPS_ROLE_DEFINITIONS.length);
    const workspaceDefinitions = definitions.filter((definition) => definition.scope !== 'builtin');
    expect(workspaceDefinitions.map((definition) => definition.agentName).sort())
      .toEqual(BUSINESS_OPS_ROLE_DEFINITIONS.map((role) => role.agentName).sort());
    expect(workspaceDefinitions.every((definition) => definition.lifecycle === 'active')).toBe(true);
    const teamRun = await realTeams.materializeTeam('business-operations');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
  });
});

// ============== delivery/review artifacts and gate ==============

function defaultArtifactContent(taskId, filename, runLabel = '') {
  const label = runLabel === '' ? '' : ` Instance: ${runLabel}.`;
  if (filename === 'current-state-map.md') {
    return `# Current-state map\n\nCURRENT STATE: Customer handoff runs through sales, legal review, account creation and kickoff.${label}\n\n- Trigger: signed contract.\n- Owners: sales, legal, onboarding.\n- Systems: CRM, contract store, onboarding tracker.\n`;
  }
  if (filename === 'assumptions.md') {
    return '# Assumptions\n\nASSUMPTION: The onboarding tracker contains complete timestamps for the last two quarters.\nASSUMPTION: Legal review effort scales with contract exceptions, not contract count.\n';
  }
  if (filename === 'proposed-state-map.md') {
    return `# Proposed-state map\n\nPROPOSED STATE: A single onboarding queue replaces the sequential handoff.${label}\n\n- Trigger: signed contract.\n- Owners: onboarding coordinator, legal reviewer, account manager.\n- Change: parallel legal review and account setup.\n`;
  }
  if (filename === 'impact-estimate.md') {
    return `# Impact estimate\n\nMETHOD: Compare the current-state cycle time with the proposed parallel path; apply the modeled reduction to the measured baseline.${label}\n\nMEASURED: 14 calendar days from signature to kickoff (source: onboarding tracker export).\nESTIMATE: Reduce signature-to-kickoff time by 30% (method: overlap legal review and account setup; assumption: exception volume stays flat).\n`;
  }
  if (filename === 'validation-steps.md') {
    return '# Validation steps\n\nVALIDATION: Compare the baseline signature-to-kickoff time with the after metric for the next cohort; the owner records the evidence and the decision rule requires a statistically visible reduction before rollout.\n';
  }
  if (filename === 'implementation-note.md') {
    return `# Implementation note\n\nIMPLEMENTATION: Phase 1 creates the shared queue, phase 2 adds parallel legal review, and phase 3 retires the sequential handoff.${label}\n\nOwners, dependencies, risks, rollback and the first measurable checkpoint are named for each phase.\n`;
  }
  return `# ${filename}\n\nContent for ${taskId}/${filename}.${label}\n`;
}

async function seedBusinessOpsArtifacts(artifactStore, teamRunId, { overrides = {}, omit = [] } = {}) {
  const written = new Map();
  const omitted = new Set(omit);
  for (const deliverable of BUSINESS_OPS_REQUIRED_INPUTS) {
    const key = `${deliverable.taskId}/${deliverable.filename}`;
    if (omitted.has(key)) continue;
    const content = overrides[key] ?? defaultArtifactContent(deliverable.taskId, deliverable.filename);
    const artifact = await artifactStore.write({
      teamRunId,
      taskId: deliverable.taskId,
      filename: deliverable.filename,
      content,
      mediaType: 'text/markdown',
    });
    written.set(key, artifact);
  }
  return written;
}

async function reviewFailure(promise) {
  try {
    await promise();
    throw new Error('expected a business-operations review error');
  } catch (error) {
    if (!(error instanceof BusinessOpsDeliveryError)) throw error;
    return error;
  }
}

let artifactStore;

beforeEach(async () => {
  artifactStore = createArtifactStore({ dataDir: path.join(root, 'artifacts'), now: () => NOW });
});

describe('Business Operations delivery/review gate', () => {
  it('requires every versioned input, then appends one review that separates measured data from estimates', async () => {
    const written = await seedBusinessOpsArtifacts(artifactStore, RUN_A);

    const review = await reviewBusinessOpsDelivery({ teamRunId: RUN_A, artifactStore });

    expect(review.reviewed).toBe(true);
    expect(review.passed).toBe(true);
    expect(review.teamRunId).toBe(RUN_A);
    expect(review.artifact).toMatchObject({
      teamRunId: RUN_A,
      taskId: BUSINESS_OPS_REVIEW_TASK_ID,
      filename: BUSINESS_OPS_REVIEW_FILENAME,
      versionNumber: 1,
    });
    expect(review.method).toContain('Compare the current-state cycle time');
    expect(review.measured).toEqual([{
      lineNumber: 5,
      text: '14 calendar days from signature to kickoff (source: onboarding tracker export).',
    }]);
    expect(review.estimates).toEqual([{
      lineNumber: 6,
      text: 'Reduce signature-to-kickoff time by 30% (method: overlap legal review and account setup; assumption: exception volume stays flat).',
    }]);
    expect(review.assumptions).toHaveLength(2);
    expect(review.deliverables).toHaveLength(BUSINESS_OPS_REQUIRED_INPUTS.length);

    const stored = await artifactStore.read({ teamRunId: RUN_A, artifactId: review.artifact.artifactId });
    const reviewText = Buffer.from(stored.content).toString('utf8');
    expect(reviewText).toContain('Review status: PASS');
    expect(reviewText).toContain('## Measured data');
    expect(reviewText).toContain('## Estimates');
    expect(reviewText).toContain('MEASURED');
    expect(reviewText).toContain('source: onboarding tracker export');
    expect(reviewText).toContain('30%');
    expect(reviewText).toContain('changes no production process, system or budget');
    for (const deliverable of BUSINESS_OPS_REQUIRED_INPUTS) {
      expect(reviewText).toContain(deliverable.filename);
    }
    expect(review.artifact.provenance.createdBy).toBe('system');
    expect(review.artifact.provenance.sourceRefs).toHaveLength(BUSINESS_OPS_REQUIRED_INPUTS.length);
    expect(review.artifact.provenance.sourceRefs).toContain(
      `artifact:${written.get('assess/impact-estimate.md').artifactId}@${written.get('assess/impact-estimate.md').contentHash}`,
    );

    const repeated = await reviewBusinessOpsDelivery({ teamRunId: RUN_A, artifactStore });
    expect(repeated.artifact.versionNumber).toBe(2);
    expect(repeated.artifact.artifactId).not.toBe(review.artifact.artifactId);
    expect(repeated.artifact.contentHash).toBe(review.artifact.contentHash);
  });

  it('flags an unlabeled numeric impact claim and writes no review', async () => {
    await seedBusinessOpsArtifacts(artifactStore, RUN_A, {
      overrides: {
        'assess/impact-estimate.md': '# Impact estimate\n\nMETHOD: Apply a modeled 2-day reduction to a measured 14-day baseline.\n\n- Reduce onboarding time by 30%.\n',
      },
    });

    const flagged = await reviewFailure(() => reviewBusinessOpsDelivery({
      teamRunId: RUN_A,
      artifactStore,
    }));
    expect(flagged.code).toBe('business_ops_estimate_unlabeled');
    expect(flagged.details.text).toBe('- Reduce onboarding time by 30%.');
    expect(await artifactStore.list({ teamRunId: RUN_A, taskId: BUSINESS_OPS_REVIEW_TASK_ID })).toHaveLength(0);
  });

  it('blocks a measured claim that names no data source', async () => {
    await seedBusinessOpsArtifacts(artifactStore, RUN_A, {
      overrides: {
        'assess/impact-estimate.md': '# Impact estimate\n\nMETHOD: Compare before and after activation time.\n\nMEASURED: 14 calendar days to activate a customer.\nESTIMATE: 30% reduction (method: modeled overlap).\n',
      },
    });

    const flagged = await reviewFailure(() => reviewBusinessOpsDelivery({
      teamRunId: RUN_A,
      artifactStore,
    }));
    expect(flagged.code).toBe('business_ops_measured_without_source');
    expect(flagged.details.lineNumber).toBe(5);
    expect(await artifactStore.list({ teamRunId: RUN_A, taskId: BUSINESS_OPS_REVIEW_TASK_ID })).toHaveLength(0);
  });

  it('blocks a missing method, missing maps, missing assumptions and missing plans', async () => {
    const missingRun = '33333333-3333-4333-8333-333333333333';
    await seedBusinessOpsArtifacts(artifactStore, missingRun, {
      omit: ['map-current/current-state-map.md'],
    });
    const missing = await reviewFailure(() => reviewBusinessOpsDelivery({
      teamRunId: missingRun,
      artifactStore,
    }));
    expect(missing.code).toBe('business_ops_review_blocked');
    expect(missing.details.missing).toContain('map-current/current-state-map.md');

    const noMethodRun = '44444444-4444-4444-8444-444444444444';
    await seedBusinessOpsArtifacts(artifactStore, noMethodRun, {
      overrides: {
        'assess/impact-estimate.md': '# Impact estimate\n\nMEASURED: 14 days (source: export).\n',
      },
    });
    const noMethod = await reviewFailure(() => reviewBusinessOpsDelivery({
      teamRunId: noMethodRun,
      artifactStore,
    }));
    expect(noMethod.code).toBe('business_ops_impact_method_missing');

    const emptyMapRun = '55555555-5555-4555-8555-555555555555';
    await seedBusinessOpsArtifacts(artifactStore, emptyMapRun, {
      overrides: {
        'map-current/current-state-map.md': '# Current-state map\n',
      },
    });
    const emptyMap = await reviewFailure(() => reviewBusinessOpsDelivery({
      teamRunId: emptyMapRun,
      artifactStore,
    }));
    expect(emptyMap.code).toBe('business_ops_current_state_missing');

    const noAssumptionsRun = '66666666-6666-4666-8666-666666666666';
    await seedBusinessOpsArtifacts(artifactStore, noAssumptionsRun, {
      overrides: {
        'map-current/assumptions.md': '# Assumptions\n\nNone recorded.\n',
      },
    });
    const noAssumptions = await reviewFailure(() => reviewBusinessOpsDelivery({
      teamRunId: noAssumptionsRun,
      artifactStore,
    }));
    expect(noAssumptions.code).toBe('business_ops_assumptions_missing');

    const noValidationRun = '77777777-7777-4777-8777-777777777777';
    await seedBusinessOpsArtifacts(artifactStore, noValidationRun, {
      overrides: {
        'plan/validation-steps.md': '# Validation steps\n\nTBD\n',
      },
    });
    const noValidation = await reviewFailure(() => reviewBusinessOpsDelivery({
      teamRunId: noValidationRun,
      artifactStore,
    }));
    expect(noValidation.code).toBe('business_ops_validation_missing');

    const noImplementationRun = '88888888-8888-4888-8888-888888888888';
    await seedBusinessOpsArtifacts(artifactStore, noImplementationRun, {
      overrides: {
        'plan/implementation-note.md': '# Implementation note\n\nTBD\n',
      },
    });
    const noImplementation = await reviewFailure(() => reviewBusinessOpsDelivery({
      teamRunId: noImplementationRun,
      artifactStore,
    }));
    expect(noImplementation.code).toBe('business_ops_implementation_missing');
  });

  it('keeps two runs in isolated artifact namespaces', async () => {
    await seedBusinessOpsArtifacts(artifactStore, RUN_A, {
      overrides: {
        'map-current/current-state-map.md': '# Current-state map\n\nCURRENT STATE: Instance A onboarding path with manual handoffs. Instance A.\n',
        'assess/impact-estimate.md': '# Impact estimate\n\nMETHOD: Instance A method.\n\nMEASURED: 10 days (source: instance-a-export).\nESTIMATE: 20% reduction (method: instance A model).\n',
      },
    });
    await seedBusinessOpsArtifacts(artifactStore, RUN_B, {
      overrides: {
        'map-current/current-state-map.md': '# Current-state map\n\nCURRENT STATE: Instance B onboarding path with a shared queue. Instance B.\n',
        'assess/impact-estimate.md': '# Impact estimate\n\nMETHOD: Instance B method.\n\nMEASURED: 12 days (source: instance-b-export).\nESTIMATE: 25% reduction (method: instance B model).\n',
      },
    });

    const listA = await artifactStore.list({ teamRunId: RUN_A });
    const listB = await artifactStore.list({ teamRunId: RUN_B });
    expect(listA).toHaveLength(BUSINESS_OPS_REQUIRED_INPUTS.length);
    expect(listB).toHaveLength(BUSINESS_OPS_REQUIRED_INPUTS.length);
    expect(listA.every((item) => item.teamRunId === RUN_A)).toBe(true);
    expect(listB.every((item) => item.teamRunId === RUN_B)).toBe(true);
    expect(artifactStore.paths.run(RUN_A)).not.toBe(artifactStore.paths.run(RUN_B));

    const reviewA = await reviewBusinessOpsDelivery({ teamRunId: RUN_A, artifactStore });
    const reviewB = await reviewBusinessOpsDelivery({ teamRunId: RUN_B, artifactStore });
    expect(reviewA.teamRunId).toBe(RUN_A);
    expect(reviewB.teamRunId).toBe(RUN_B);
    expect(reviewA.measured[0].text).toContain('instance-a-export');
    expect(reviewB.measured[0].text).toContain('instance-b-export');
    expect(reviewA.artifact.contentHash).not.toBe(reviewB.artifact.contentHash);

    const packageA = await artifactStore.read({
      teamRunId: RUN_A,
      artifactId: reviewA.artifact.artifactId,
    });
    const packageText = Buffer.from(packageA.content).toString('utf8');
    expect(packageText).toContain('instance-a-export');
    expect(packageText).not.toContain('instance-b-export');
    expect(packageText).not.toContain('Instance B');
  });
});

// ============== full business-operations goal through the controller ==============

let runRoot;
let workspaceDirectory;

function fakeOpenCode() {
  const sessions = new Map();
  const calls = [];
  let counter = 0;

  const openCodeSessionClient = async ({ directory }) => ({
    session: {
      get: async ({ sessionID }) => {
        calls.push({ op: 'get', sessionID, directory });
        const record = sessions.get(sessionID);
        if (record === undefined) throw new Error(`session ${sessionID} not found`);
        return record;
      },
      create: async (input) => {
        calls.push({ op: 'create', input, directory });
        counter += 1;
        const id = `ses_child_${counter}`;
        sessions.set(id, {
          id,
          parentID: input.parentID,
          agent: input.agent,
          model: input.model,
          directory,
          metadata: {},
          history: [],
        });
        return { id };
      },
      prompt: async ({ sessionID, text }) => {
        calls.push({ op: 'prompt', sessionID, text, directory });
        const record = sessions.get(sessionID);
        record.history.push({
          id: `msg_user_${sessionID}`,
          type: 'user',
          text,
        });
        return { data: {} };
      },
      update: async ({ sessionID, metadata }) => {
        calls.push({ op: 'update', sessionID, metadata, directory });
        const record = sessions.get(sessionID);
        record.metadata = metadata;
        return record;
      },
      interrupt: async () => ({ interrupted: true }),
    },
    message: {
      list: async ({ sessionID }) => ({ data: sessions.get(sessionID)?.history ?? [] }),
    },
    mcp: {
      list: async () => ({ data: [] }),
      add: async () => undefined,
    },
  });

  const hostClient = {
    session: {
      synthetic: async () => ({}),
      interrupt: async () => ({ interrupted: true }),
    },
  };

  return {
    openCodeSessionClient,
    hostClient,
    calls,
    seed(record) {
      sessions.set(record.id, {
        id: record.id,
        agent: record.agent,
        model: record.model,
        metadata: record.metadata ?? {},
        history: [],
      });
    },
    creates: () => calls.filter((call) => call.op === 'create'),
  };
}

describe('Business Operations pack through the workspace controller', () => {
  beforeEach(async () => {
    runRoot = await mkdtemp(path.join(tmpdir(), 'alcode-business-ops-run-'));
    workspaceDirectory = path.join(runRoot, 'workspace');
    await mkdir(workspaceDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(runRoot, { recursive: true, force: true });
  });

  it('starts the pack for a customer-onboarding goal and produces artifacts for two isolated runs', async () => {
    const stateDir = path.join(runRoot, 'state');
    const runLibrary = fakeAgentLibrary(ALL_AGENTS);
    const teams = createWorkspaceTeamRegistry({ dataDir: stateDir, agentLibrary: runLibrary, now: () => NOW });
    const workflows = createWorkspaceWorkflowRegistry({ dataDir: stateDir, agentLibrary: runLibrary, now: () => NOW });
    const installed = await installBusinessOpsPack({
      agentLibrary: runLibrary,
      teamRegistry: teams,
      workflowRegistry: workflows,
    });
    const fake = fakeOpenCode();
    fake.seed({ id: 'ses_anchor', agent: 'anchor', model: { providerID: 'test', id: 'anchor-model' } });
    fake.seed({ id: 'ses_anchor_b', agent: 'anchor', model: { providerID: 'test', id: 'anchor-model' } });

    const controller = createWorkspaceController({
      stateDir,
      workspaceDirectory,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner: async () => { throw new Error('the team run must not call the planner'); },
      ports: {
        isKnownAgent: () => false,
        isCategoryResolvable: () => false,
      },
      teamRegistry: teams,
      workflowRegistry: workflows,
      isolation: false,
      bounds: { maxMembers: 8, maxParallelMembers: 4, maxWallClockMinutes: 120 },
      readWorkspaceMcpConfigs: () => [],
    });

    const resultA = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'goal-business-ops-a',
      goal: {
        id: 'goal-business-ops-a',
        objective: 'Redesign customer onboarding to remove handoff delays without claiming measured impact without data.',
      },
      team: { teamId: installed.team.id },
      caps: { maxTasks: 10 },
    });
    expect(resultA.status).toBe('running');
    expect(resultA.teamRunId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake.creates().length).toBeGreaterThan(0);

    const config = resolveTeamRuntimeConfig(stateDir, {
      maxMembers: 8,
      maxParallelMembers: 4,
      maxWallClockMinutes: 120,
    }).config;
    const tasks = await listTeamTasks({ teamRunId: resultA.teamRunId, config });
    const byKey = new Map(tasks.map((task) => [task.metadata.taskKey, task]));
    expect([...byKey.keys()]).toEqual(['map-current', 'propose', 'assess', 'plan']);
    expect(byKey.get('map-current').owner).toBe('process-mapper');
    expect(byKey.get('propose').owner).toBe('process-mapper');
    expect(byKey.get('assess').owner).toBe('analyst');
    expect(byKey.get('plan').owner).toBe('implementation-planner');
    expect(byKey.get('propose').blockedBy).toEqual([byKey.get('map-current').id]);
    expect(byKey.get('assess').blockedBy).toEqual([byKey.get('propose').id]);
    expect(byKey.get('plan').blockedBy).toEqual([byKey.get('assess').id]);
    expect(byKey.get('plan').metadata.workflow.approvalRequired).toBe(false);
    expect(byKey.get('map-current').metadata.artifactNamespace).toBe(`${resultA.teamRunId}/map-current`);

    const projection = projectTaskCapState(tasks, { maxSlots: 1 });
    expect(projection.running.map((entry) => entry.taskKey)).toEqual(['map-current']);
    expect(projection.blocked.map((entry) => entry.taskKey))
      .toEqual(expect.arrayContaining(['propose', 'assess', 'plan']));

    const sidecar = await loadWorkspaceMetadata(resultA.teamRunId, config);
    expect(sidecar.definitions.teamSnapshotId).toBe(installed.team.currentSnapshotId);
    expect(sidecar.definitions.workflowVersion).toBe(installed.workflow.definitionVersion);
    expect(sidecar.definitions.workflowSnapshotId).toBe(installed.workflow.currentSnapshotId);

    const resultB = await controller.start({
      anchorSessionId: 'ses_anchor_b',
      key: 'goal-business-ops-b',
      goal: {
        id: 'goal-business-ops-b',
        objective: 'Map a different onboarding variant and propose a lower-risk target state.',
      },
      team: { teamId: installed.team.id },
      caps: { maxTasks: 10 },
    });
    expect(resultB.teamRunId).not.toBe(resultA.teamRunId);

    const store = createArtifactStore({ dataDir: stateDir, now: () => NOW });
    await seedBusinessOpsArtifacts(store, resultA.teamRunId, {
      overrides: {
        'map-current/current-state-map.md': '# Current-state map\n\nCURRENT STATE: Customer A onboarding is manual and sequential.\n',
        'assess/impact-estimate.md': '# Impact estimate\n\nMETHOD: Compare run A baseline with the proposed path.\n\nMEASURED: 14 days (source: run-a-export).\nESTIMATE: 30% reduction (method: run A model).\n',
      },
    });
    await seedBusinessOpsArtifacts(store, resultB.teamRunId, {
      overrides: {
        'map-current/current-state-map.md': '# Current-state map\n\nCURRENT STATE: Customer B onboarding uses a shared queue with one exception path.\n',
        'assess/impact-estimate.md': '# Impact estimate\n\nMETHOD: Compare run B baseline with the proposed path.\n\nMEASURED: 11 days (source: run-b-export).\nESTIMATE: 25% reduction (method: run B model).\n',
      },
    });

    const reviewA = await reviewBusinessOpsDelivery({
      teamRunId: resultA.teamRunId,
      artifactStore: store,
    });
    const reviewB = await reviewBusinessOpsDelivery({
      teamRunId: resultB.teamRunId,
      artifactStore: store,
    });
    expect(reviewA.passed).toBe(true);
    expect(reviewB.passed).toBe(true);
    expect(reviewA.measured[0].text).toContain('run-a-export');
    expect(reviewB.measured[0].text).toContain('run-b-export');
    expect(reviewA.artifact.teamRunId).toBe(resultA.teamRunId);
    expect(reviewB.artifact.teamRunId).toBe(resultB.teamRunId);

    const artifactsA = await store.list({ teamRunId: resultA.teamRunId });
    const artifactsB = await store.list({ teamRunId: resultB.teamRunId });
    expect(artifactsA).toHaveLength(BUSINESS_OPS_REQUIRED_INPUTS.length + 1);
    expect(artifactsB).toHaveLength(BUSINESS_OPS_REQUIRED_INPUTS.length + 1);
    expect(artifactsA.every((artifact) => artifact.teamRunId === resultA.teamRunId)).toBe(true);
    expect(artifactsB.every((artifact) => artifact.teamRunId === resultB.teamRunId)).toBe(true);
    expect(artifactsA.some((artifact) => artifact.filename === BUSINESS_OPS_REVIEW_FILENAME)).toBe(true);
    expect(artifactsB.some((artifact) => artifact.filename === BUSINESS_OPS_REVIEW_FILENAME)).toBe(true);

    const packageA = await store.read({
      teamRunId: resultA.teamRunId,
      artifactId: reviewA.artifact.artifactId,
    });
    const packageText = Buffer.from(packageA.content).toString('utf8');
    expect(packageText).toContain('current-state-map.md');
    expect(packageText).toContain('implementation-note.md');
    expect(packageText).toContain('run-a-export');
    expect(packageText).not.toContain('run-b-export');
  });
});
