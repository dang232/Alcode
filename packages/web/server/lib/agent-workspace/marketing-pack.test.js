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
import { createWorkspaceController } from './controller.js';
import { createAgentLibrary } from './library.js';
import {
  MarketingDeliveryError,
  MARKETING_DELIVERY_FILENAME,
  MARKETING_DELIVERY_TASK_ID,
  assembleMarketingDeliveryPackage,
} from './marketing-delivery.js';
import {
  MARKETING_DELIVERABLES,
  MARKETING_REQUIRED_EVIDENCE,
  MARKETING_REQUIRED_INPUTS,
  MARKETING_ROLE_DEFINITIONS,
  MARKETING_TEAM_DISPLAY_NAME,
  MARKETING_TEAM_NAME,
  MARKETING_WORKFLOW_DISPLAY_NAME,
  MARKETING_WORKFLOW_NAME,
  buildMarketingWorkflowInput,
  buildMarketingWorkflowStages,
  installMarketingPack,
} from './marketing-pack.js';
import { installSoftwarePack } from './software-pack.js';
import { installFinancePack } from './finance-pack.js';
import { installResearchPack } from './research-pack.js';
import { installBusinessOpsPack } from './business-ops-pack.js';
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

function agentFixture({ id, agentName, domain = 'marketing' }) {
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
const SISYPHUS = agentFixture({ id: 'def_sisyphus', agentName: 'sisyphus', domain: 'software' });
const SISYPHUS_JUNIOR = agentFixture({ id: 'def_sisyphus_junior', agentName: 'sisyphus-junior' });
const HEPHAESTUS = agentFixture({ id: 'def_hephaestus', agentName: 'hephaestus', domain: 'software' });
const PROMETHEUS = agentFixture({ id: 'def_prometheus', agentName: 'prometheus' });
const MULTIMODAL_LOOKER = agentFixture({ id: 'def_multimodal_looker', agentName: 'multimodal-looker' });
const MOMUS = agentFixture({ id: 'def_momus', agentName: 'momus' });
const METIS = agentFixture({ id: 'def_metis', agentName: 'metis' });
const ORACLE = agentFixture({ id: 'def_oracle', agentName: 'oracle' });
const ALL_AGENTS = [
  ATLAS,
  SISYPHUS,
  SISYPHUS_JUNIOR,
  HEPHAESTUS,
  PROMETHEUS,
  MULTIMODAL_LOOKER,
  MOMUS,
  METIS,
  ORACLE,
];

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
  root = await mkdtemp(path.join(tmpdir(), 'alcode-marketing-pack-'));
  library = fakeAgentLibrary(ALL_AGENTS);
  teamRegistry = createWorkspaceTeamRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
  workflowRegistry = createWorkspaceWorkflowRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('Marketing pack installation', () => {
  it('installs a built-in team and workflow with immutable version snapshots', async () => {
    expect(MARKETING_TEAM_NAME).toBe('marketing');
    expect(MARKETING_TEAM_DISPLAY_NAME).toBe('Marketing');
    expect(MARKETING_WORKFLOW_NAME).toBe('marketing-delivery');
    expect(MARKETING_WORKFLOW_DISPLAY_NAME).toBe('Marketing delivery');
    expect(MARKETING_ROLE_DEFINITIONS.map((role) => role.key)).toEqual([
      'team-lead',
      'strategist',
      'copywriter',
      'designer-content-producer',
      'reviewer',
    ]);
    expect(buildMarketingWorkflowStages().map((stage) => stage.id)).toEqual([
      'discover',
      'draft',
      'review',
      'approve',
      'deliver',
    ]);

    const { team, workflow } = await installMarketingPack({
      agentLibrary: library,
      teamRegistry,
      workflowRegistry,
    });

    expect(team).toMatchObject({
      name: 'marketing',
      displayName: 'Marketing',
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      executionMode: 'serial',
      lead: { memberKey: 'team-lead' },
      workflow: { definitionId: workflow.id, definitionVersion: workflow.definitionVersion },
    });
    expect(team.members.map((member) => member.key)).toEqual([
      'team-lead',
      'strategist',
      'copywriter',
      'designer-content-producer',
      'reviewer',
    ]);
    expect(team.members.map((member) => member.agentName)).toEqual(MARKETING_ROLE_DEFINITIONS.map((role) => role.agentName));
    expect(team.qualityPolicy).toEqual({
      requireIndependentReview: true,
      requiredEvidence: [...MARKETING_REQUIRED_EVIDENCE],
    });

    expect(workflow).toMatchObject({
      name: 'marketing-delivery',
      displayName: 'Marketing delivery',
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
      'discover',
      'draft',
      'review',
      'approve',
      'deliver',
    ]);
    const deliver = workflowSnapshots[0].content.stages.find((stage) => stage.id === 'deliver');
    expect(deliver.outputs).toEqual([MARKETING_DELIVERY_FILENAME]);
    expect(deliver.acceptance.join(' ')).toMatch(/nothing was published/);
    expect(MARKETING_DELIVERABLES.map((item) => item.filename)).toEqual(expect.arrayContaining([
      'market-brief.md',
      'source-inventory.md',
      'competitor-matrix.md',
      'audience.md',
      'positioning.md',
      'campaign-plan.md',
      'content-calendar.md',
      'creative-brief.md',
      'seo-plan.md',
      'budget-assumptions.md',
      'kpis.md',
    ]));
  });

  it('materializes a valid TeamSpec and the serial discover/draft/review/approve/deliver graph', async () => {
    const installed = await installMarketingPack({
      agentLibrary: library,
      teamRegistry,
      workflowRegistry,
    });

    const teamRun = await teamRegistry.materializeTeam('marketing');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
    expect(teamRun.spec.name).toBe('marketing');
    expect(teamRun.spec.leadAgentId).toBe('team-lead');
    expect(teamRun.spec.members.map((member) => member.name)).toEqual([
      'team-lead',
      'strategist',
      'copywriter',
      'designer-content-producer',
      'reviewer',
    ]);
    expect(teamRun.spec.members.map((member) => member.subagent_type)).toEqual(MARKETING_ROLE_DEFINITIONS.map((role) => role.agentName));
    expect(teamRun.members.map((member) => member.key)).toEqual([
      'strategist',
      'copywriter',
      'designer-content-producer',
      'reviewer',
    ]);
    expect(teamRun.bounds).toEqual({ maxMembers: 4, maxParallelMembers: 1, maxWallClockMinutes: 90 });

    const workflowRun = await workflowRegistry.materializeWorkflow('marketing-delivery');
    expect(workflowRun.workflow.currentSnapshotId).toBe(installed.workflow.currentSnapshotId);
    expect(workflowRun.order).toEqual(['discover', 'draft', 'review', 'approve', 'deliver']);
    const stages = new Map(workflowRun.stages.map((stage) => [stage.id, stage]));
    expect(stages.get('discover')).toMatchObject({
      agentRole: 'strategist',
      dependsOn: [],
      blocks: ['draft'],
      outputs: ['market-brief.md', 'source-inventory.md', 'competitor-matrix.md', 'audience.md', 'positioning.md'],
      qualityGate: { requiredEvidence: ['sources'], requireIndependentReview: false },
    });
    expect(stages.get('draft')).toMatchObject({
      agentRole: 'copywriter',
      dependsOn: ['discover'],
      blocks: ['review'],
      outputs: ['copy-draft.md', 'campaign-plan.md', 'content-calendar.md', 'creative-brief.md', 'seo-plan.md', 'budget-assumptions.md', 'kpis.md'],
    });
    expect(stages.get('review')).toMatchObject({
      agentRole: 'reviewer',
      dependsOn: ['draft'],
      blocks: ['approve'],
      qualityGate: { requiredEvidence: ['sources', 'review'], requireIndependentReview: true },
      outputs: ['review-summary.md'],
    });
    expect(stages.get('approve')).toMatchObject({
      agentRole: 'strategist',
      dependsOn: ['review'],
      blocks: ['deliver'],
      approvalRequired: true,
      outputs: ['approval-record.md'],
    });
    expect(stages.get('deliver')).toMatchObject({
      agentRole: 'designer-content-producer',
      dependsOn: ['approve'],
      approvalRequired: false,
      outputs: ['delivery-package.md'],
      qualityGate: {
        requiredEvidence: ['sources', 'estimate-labels', 'review', 'approval'],
        requireIndependentReview: true,
      },
    });
  });

  it('is idempotent, read-only and cloneable', async () => {
    const first = await installMarketingPack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const second = await installMarketingPack({ agentLibrary: library, teamRegistry, workflowRegistry });

    expect(second.team.definitionVersion).toBe(first.team.definitionVersion);
    expect(second.team.currentSnapshotId).toBe(first.team.currentSnapshotId);
    expect(second.workflow.currentSnapshotId).toBe(first.workflow.currentSnapshotId);

    expect(await failureCode(teamRegistry.updateTeam('marketing', { displayName: 'Changed' })))
      .toBe('team_builtin_read_only');
    expect(await failureCode(workflowRegistry.updateWorkflow('marketing-delivery', { displayName: 'Changed' })))
      .toBe('workflow_builtin_read_only');
    expect(await failureCode(workflowRegistry.archiveWorkflow('marketing-delivery')))
      .toBe('workflow_builtin_read_only');

    const teamClone = await teamRegistry.cloneTeam('marketing', { name: 'marketing-copy' });
    expect(teamClone.scope).toBe('personal');
    expect(teamClone.members.map((member) => member.key)).toEqual(first.team.members.map((member) => member.key));
    const workflowClone = await workflowRegistry.cloneWorkflow('marketing-delivery', { name: 'marketing-delivery-copy' });
    expect(workflowClone.scope).toBe('personal');
    expect(workflowClone.stages).toEqual(first.workflow.stages);
  });

  it('refuses to overwrite a same-named user team or workflow', async () => {
    const userTeam = await teamRegistry.createTeam({
      name: 'marketing',
      displayName: 'My marketing team',
      leadMemberKey: 'lead',
      members: [
        { key: 'lead', agentDefinitionId: ATLAS.definition.id },
        { key: 'writer', agentDefinitionId: SISYPHUS_JUNIOR.definition.id },
      ],
      workflow: { definitionId: 'workflow-user', definitionVersion: 1 },
    });
    expect(await failureCode(installMarketingPack({ agentLibrary: library, teamRegistry, workflowRegistry })))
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
      name: 'marketing-delivery',
      displayName: 'My marketing workflow',
      stages: [{
        id: 'discover',
        name: 'Discover',
        dependsOn: [],
        agentRole: 'strategist',
        inputs: ['goal'],
        outputs: ['brief.md'],
        acceptance: ['a brief exists'],
      }],
    });
    expect(await failureCode(installMarketingPack({
      agentLibrary: library,
      teamRegistry: collisionTeams,
      workflowRegistry: collisionWorkflows,
    }))).toBe('workflow_exists');
    expect(await failureCode(collisionTeams.getTeam('marketing'))).toBe('team_not_found');
  });

  it('provisions every role agent when the library has none', async () => {
    const emptyRoot = await mkdtemp(path.join(tmpdir(), 'alcode-marketing-pack-empty-'));
    try {
      const emptyLibrary = fakeAgentLibrary([]);
      const emptyTeams = createWorkspaceTeamRegistry({ dataDir: emptyRoot, agentLibrary: emptyLibrary, now: () => NOW });
      const emptyWorkflows = createWorkspaceWorkflowRegistry({ dataDir: emptyRoot, agentLibrary: emptyLibrary, now: () => NOW });
      const installed = await installMarketingPack({
        agentLibrary: emptyLibrary,
        teamRegistry: emptyTeams,
        workflowRegistry: emptyWorkflows,
      });
      expect(installed.team.members.map((member) => member.agentName))
        .toEqual(MARKETING_ROLE_DEFINITIONS.map((role) => role.agentName));
      const definitions = await emptyLibrary.listDefinitions();
      expect(definitions.map((definition) => definition.agentName).sort())
        .toEqual(MARKETING_ROLE_DEFINITIONS.map((role) => role.agentName).sort());
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  });

  it('installs beside the Software pack without replacing it', async () => {
    const software = await installSoftwarePack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const marketing = await installMarketingPack({ agentLibrary: library, teamRegistry, workflowRegistry });

    expect(software.team.definitionVersion).toBe(1);
    expect(marketing.team.definitionVersion).toBe(1);
    expect((await teamRegistry.getTeam('software')).currentSnapshotId).toBe(software.team.currentSnapshotId);
    expect((await workflowRegistry.getWorkflow('software-delivery')).currentSnapshotId)
      .toBe(software.workflow.currentSnapshotId);
    expect((await teamRegistry.listTeams()).map((team) => team.name).sort()).toEqual(['marketing', 'software']);
  });

  it('installs every built-in pack together without replacing earlier packs', async () => {
    const software = await installSoftwarePack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const marketing = await installMarketingPack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const finance = await installFinancePack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const research = await installResearchPack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const businessOps = await installBusinessOpsPack({ agentLibrary: library, teamRegistry, workflowRegistry });

    expect((await teamRegistry.listTeams()).map((team) => team.name).sort()).toEqual([
      'business-operations',
      'finance',
      'marketing',
      'research',
      'software',
    ]);
    expect((await workflowRegistry.listWorkflows()).map((workflow) => workflow.name).sort()).toEqual([
      'business-ops',
      'finance-analysis',
      'marketing-delivery',
      'research-delivery',
      'software-delivery',
    ]);
    expect((await teamRegistry.getTeam('software')).currentSnapshotId).toBe(software.team.currentSnapshotId);
    expect((await teamRegistry.getTeam('marketing')).currentSnapshotId).toBe(marketing.team.currentSnapshotId);
    expect((await teamRegistry.getTeam('finance')).currentSnapshotId).toBe(finance.team.currentSnapshotId);
    expect((await teamRegistry.getTeam('research')).currentSnapshotId).toBe(research.team.currentSnapshotId);
    expect((await teamRegistry.getTeam('business-operations')).currentSnapshotId)
      .toBe(businessOps.team.currentSnapshotId);
  });

  it('installs over the real Agent Library built-in definitions', async () => {
    const realRoot = path.join(root, 'real-library');
    const agentLibrary = createAgentLibrary({
      dataDir: realRoot,
      builtinAgentNames: ['atlas', 'prometheus', 'sisyphus-junior', 'multimodal-looker', 'momus'],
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

    const installed = await installMarketingPack({
      agentLibrary,
      teamRegistry: realTeams,
      workflowRegistry: realWorkflows,
    });
    expect(installed.team.scope).toBe('builtin');
    expect(installed.team.members.map((member) => member.agentName)).toEqual(MARKETING_ROLE_DEFINITIONS.map((role) => role.agentName));

    const definitions = await agentLibrary.listDefinitions();
    expect(definitions).toHaveLength(5 + MARKETING_ROLE_DEFINITIONS.length);
    const workspaceDefinitions = definitions.filter((definition) => definition.scope !== 'builtin');
    expect(workspaceDefinitions.map((definition) => definition.agentName).sort())
      .toEqual(MARKETING_ROLE_DEFINITIONS.map((role) => role.agentName).sort());
    expect(workspaceDefinitions.every((definition) => definition.lifecycle === 'active')).toBe(true);
    const teamRun = await realTeams.materializeTeam('marketing');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
  });
});

// ============== delivery artifacts and gates ==============

function defaultArtifactContent(taskId, filename) {
  if (filename === 'source-inventory.md') {
    return '# Source inventory\n\n- [Example market report](https://example.com/market-report), retrieved 2026-12-01.\n';
  }
  if (filename === 'budget-assumptions.md') {
    return '# Budget assumptions\n\n- Estimate: media spend assumes a 3% reach lift.\n- Assumption: production is in-house.\n';
  }
  if (filename === 'review-summary.md') {
    return '# Review summary\n\nAll deliverables inspected. One competitor datapoint is an assumption and is labeled.\n\nVERDICT: APPROVE\n';
  }
  if (filename === 'approval-record.md') {
    return '# Approval\n\nSTATUS: APPROVED\nAPPROVED BY: Dana Reviewer\nAPPROVED AT: 2026-12-03T10:00:00.000Z\n';
  }
  return `# ${filename}\n\nSource: https://example.com/${taskId}/${filename}\n`;
}

async function seedMarketingArtifacts(artifactStore, teamRunId, { overrides = {}, omit = [] } = {}) {
  const written = new Map();
  const omitted = new Set(omit);
  for (const deliverable of MARKETING_REQUIRED_INPUTS) {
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

async function deliveryFailure(promise) {
  try {
    await promise();
    throw new Error('expected a marketing delivery error');
  } catch (error) {
    if (!(error instanceof MarketingDeliveryError)) throw error;
    return error;
  }
}

let artifactStore;

beforeEach(async () => {
  artifactStore = createArtifactStore({ dataDir: path.join(root, 'artifacts'), now: () => NOW });
});

describe('Marketing delivery gate', () => {
  it('requires every versioned input, then appends one delivery package', async () => {
    const written = await seedMarketingArtifacts(artifactStore, RUN_A);

    const delivery = await assembleMarketingDeliveryPackage({ teamRunId: RUN_A, artifactStore });

    expect(delivery.delivered).toBe(true);
    expect(delivery.published).toBe(false);
    expect(delivery.teamRunId).toBe(RUN_A);
    expect(delivery.artifact).toMatchObject({
      teamRunId: RUN_A,
      taskId: MARKETING_DELIVERY_TASK_ID,
      filename: MARKETING_DELIVERY_FILENAME,
      versionNumber: 1,
    });
    expect(delivery.review.verdict).toBe('APPROVE');
    expect(delivery.approval.approvedBy).toBe('Dana Reviewer');
    expect(delivery.sourceUrls).toEqual(['https://example.com/market-report']);

    const stored = await artifactStore.read({ teamRunId: RUN_A, artifactId: delivery.artifact.artifactId });
    const packageText = Buffer.from(stored.content).toString('utf8');
    for (const deliverable of MARKETING_REQUIRED_INPUTS) {
      expect(packageText).toContain(deliverable.filename);
    }
    expect(packageText).toContain('EXTERNAL PUBLISH: none');
    expect(packageText).toContain('VERDICT: APPROVE');
    expect(packageText).toContain('Approved by: Dana Reviewer');
    expect(packageText).toContain('Nothing was published, posted, sent, uploaded or scheduled.');
    expect(packageText).toContain('No external publishing credential was read or used.');
    expect(delivery.artifact.provenance.createdBy).toBe('system');
    expect(delivery.artifact.provenance.sourceRefs).toHaveLength(MARKETING_REQUIRED_INPUTS.length);
    expect(delivery.artifact.provenance.sourceRefs).toContain(
      `artifact:${written.get('review/review-summary.md').artifactId}@${written.get('review/review-summary.md').contentHash}`,
    );

    const repeated = await assembleMarketingDeliveryPackage({ teamRunId: RUN_A, artifactStore });
    expect(repeated.artifact.versionNumber).toBe(2);
    expect(repeated.artifact.artifactId).not.toBe(delivery.artifact.artifactId);
    expect(repeated.artifact.contentHash).toBe(delivery.artifact.contentHash);
  });

  it('versions brief and review artifacts and blocks delivery on a rejected review', async () => {
    const briefV1 = await artifactStore.write({
      teamRunId: RUN_A,
      taskId: 'discover',
      filename: 'market-brief.md',
      content: '# Market brief\n\nFirst draft.\n',
    });
    const briefV2 = await artifactStore.write({
      teamRunId: RUN_A,
      taskId: 'discover',
      filename: 'market-brief.md',
      content: '# Market brief\n\nSecond version with one more source.\n',
    });
    expect(briefV1.versionNumber).toBe(1);
    expect(briefV2.versionNumber).toBe(2);
    expect(briefV2.artifactId).not.toBe(briefV1.artifactId);
    expect(briefV2.contentHash).not.toBe(briefV1.contentHash);

    await seedMarketingArtifacts(artifactStore, RUN_A, {
      omit: ['discover/market-brief.md'],
      overrides: {
        'review/review-summary.md': '# Review summary\n\nUnsupported statistic found in the campaign plan.\n\nVERDICT: REQUEST_CHANGES\n',
        'approve/approval-record.md': '# Approval\n\nSTATUS: PENDING\n',
      },
    });
    const rejected = await deliveryFailure(() => assembleMarketingDeliveryPackage({
      teamRunId: RUN_A,
      artifactStore,
    }));
    expect(rejected.code).toBe('marketing_review_blocked');
    expect(rejected.details).toEqual({ verdict: 'REQUEST_CHANGES' });
    expect(await artifactStore.list({ teamRunId: RUN_A, taskId: 'deliver' })).toHaveLength(0);

    const reviewV2 = await artifactStore.write({
      teamRunId: RUN_A,
      taskId: 'review',
      filename: 'review-summary.md',
      content: '# Review summary\n\nThe unsupported statistic was replaced with a sourced figure.\n\nVERDICT: APPROVE\n',
    });
    const approvalV2 = await artifactStore.write({
      teamRunId: RUN_A,
      taskId: 'approve',
      filename: 'approval-record.md',
      content: '# Approval\n\nSTATUS: APPROVED\nAPPROVED BY: Dana Reviewer\n',
    });
    expect(reviewV2.versionNumber).toBe(2);
    expect(approvalV2.versionNumber).toBe(2);

    const delivery = await assembleMarketingDeliveryPackage({ teamRunId: RUN_A, artifactStore });
    expect(delivery.review.contentHash).toBe(reviewV2.contentHash);
    expect(delivery.approval.contentHash).toBe(approvalV2.contentHash);
    expect(delivery.deliverables.find((item) => item.filename === 'review-summary.md').versionNumber).toBe(2);
    expect(delivery.deliverables.find((item) => item.filename === 'market-brief.md').versionNumber).toBe(2);
  });

  it('blocks delivery for missing artifacts, unapproved approval, missing sources and unlabeled estimates', async () => {
    const missingRun = '33333333-3333-4333-8333-333333333333';
    await seedMarketingArtifacts(artifactStore, missingRun, {
      omit: ['draft/creative-brief.md'],
    });
    const missing = await deliveryFailure(() => assembleMarketingDeliveryPackage({
      teamRunId: missingRun,
      artifactStore,
    }));
    expect(missing.code).toBe('marketing_delivery_blocked');
    expect(missing.details.missing).toContain('draft/creative-brief.md');

    const pendingRun = '44444444-4444-4444-8444-444444444444';
    await seedMarketingArtifacts(artifactStore, pendingRun, {
      overrides: {
        'approve/approval-record.md': '# Approval\n\nSTATUS: PENDING\n',
      },
    });
    const pending = await deliveryFailure(() => assembleMarketingDeliveryPackage({
      teamRunId: pendingRun,
      artifactStore,
    }));
    expect(pending.code).toBe('marketing_approval_blocked');
    expect(pending.details).toEqual({ status: 'PENDING' });

    const rejectedApprovalRun = '55555555-5555-4555-8555-555555555555';
    await seedMarketingArtifacts(artifactStore, rejectedApprovalRun, {
      overrides: {
        'approve/approval-record.md': '# Approval\n\nSTATUS: REJECTED\nAPPROVED BY: Dana Reviewer\n',
      },
    });
    const rejectedApproval = await deliveryFailure(() => assembleMarketingDeliveryPackage({
      teamRunId: rejectedApprovalRun,
      artifactStore,
    }));
    expect(rejectedApproval.code).toBe('marketing_approval_blocked');

    const noSourceRun = '66666666-6666-4666-8666-666666666666';
    await seedMarketingArtifacts(artifactStore, noSourceRun, {
      overrides: {
        'discover/source-inventory.md': '# Source inventory\n\nNo source captured yet.\n',
      },
    });
    const noSource = await deliveryFailure(() => assembleMarketingDeliveryPackage({
      teamRunId: noSourceRun,
      artifactStore,
    }));
    expect(noSource.code).toBe('marketing_sources_missing');

    const noLabelRun = '77777777-7777-4777-8777-777777777777';
    await seedMarketingArtifacts(artifactStore, noLabelRun, {
      overrides: {
        'draft/budget-assumptions.md': '# Budget assumptions\n\nMedia spend is 3000 USD.\n',
      },
    });
    const noLabel = await deliveryFailure(() => assembleMarketingDeliveryPackage({
      teamRunId: noLabelRun,
      artifactStore,
    }));
    expect(noLabel.code).toBe('marketing_estimate_labels_missing');

    const badVerdictRun = '88888888-8888-4888-8888-888888888888';
    await seedMarketingArtifacts(artifactStore, badVerdictRun, {
      overrides: {
        'review/review-summary.md': '# Review summary\n\nNo verdict was recorded.\n',
      },
    });
    const badVerdict = await deliveryFailure(() => assembleMarketingDeliveryPackage({
      teamRunId: badVerdictRun,
      artifactStore,
    }));
    expect(badVerdict.code).toBe('marketing_review_invalid');
  });

  it('keeps two team instances in isolated artifact namespaces', async () => {
    await seedMarketingArtifacts(artifactStore, RUN_A, {
      overrides: {
        'discover/market-brief.md': '# Market brief\n\nInstance A. Source: https://example.com/a\n',
        'discover/source-inventory.md': '# Source inventory\n\n- https://example.com/a, retrieved 2026-12-01\n',
      },
    });
    await seedMarketingArtifacts(artifactStore, RUN_B, {
      overrides: {
        'discover/market-brief.md': '# Market brief\n\nInstance B. Source: https://example.com/b\n',
        'discover/source-inventory.md': '# Source inventory\n\n- https://example.com/b, retrieved 2026-12-02\n',
      },
    });

    const listA = await artifactStore.list({ teamRunId: RUN_A });
    const listB = await artifactStore.list({ teamRunId: RUN_B });
    expect(listA).toHaveLength(MARKETING_REQUIRED_INPUTS.length);
    expect(listB).toHaveLength(MARKETING_REQUIRED_INPUTS.length);
    const briefA = listA.find((item) => item.filename === 'market-brief.md');
    const briefB = listB.find((item) => item.filename === 'market-brief.md');
    expect(briefA.contentHash).not.toBe(briefB.contentHash);
    expect(listA.every((item) => item.teamRunId === RUN_A)).toBe(true);
    expect(listB.every((item) => item.teamRunId === RUN_B)).toBe(true);
    expect(artifactStore.paths.run(RUN_A)).not.toBe(artifactStore.paths.run(RUN_B));

    const deliveryA = await assembleMarketingDeliveryPackage({ teamRunId: RUN_A, artifactStore });
    const deliveryB = await assembleMarketingDeliveryPackage({ teamRunId: RUN_B, artifactStore });
    expect(deliveryA.teamRunId).toBe(RUN_A);
    expect(deliveryB.teamRunId).toBe(RUN_B);
    expect(deliveryA.sourceUrls).toEqual(['https://example.com/a']);
    expect(deliveryB.sourceUrls).toEqual(['https://example.com/b']);
    expect(deliveryA.artifact.contentHash).not.toBe(deliveryB.artifact.contentHash);

    const packageA = await artifactStore.read({
      teamRunId: RUN_A,
      artifactId: deliveryA.artifact.artifactId,
    });
    const packageAText = Buffer.from(packageA.content).toString('utf8');
    expect(packageAText).toContain('https://example.com/a');
    expect(packageAText).not.toContain('https://example.com/b');
  });
});

// ============== full marketing goal through the controller ==============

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

describe('Marketing pack through the workspace controller', () => {
  beforeEach(async () => {
    runRoot = await mkdtemp(path.join(tmpdir(), 'alcode-marketing-pack-run-'));
    workspaceDirectory = path.join(runRoot, 'workspace');
    await mkdir(workspaceDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(runRoot, { recursive: true, force: true });
  });

  it('starts the pack, runs the serial graph and produces approved artifacts for two isolated runs', async () => {
    const stateDir = path.join(runRoot, 'state');
    const runLibrary = fakeAgentLibrary(ALL_AGENTS);
    const teams = createWorkspaceTeamRegistry({ dataDir: stateDir, agentLibrary: runLibrary, now: () => NOW });
    const workflows = createWorkspaceWorkflowRegistry({ dataDir: stateDir, agentLibrary: runLibrary, now: () => NOW });
    const installed = await installMarketingPack({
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
      bounds: { maxMembers: 8, maxParallelMembers: 4, maxWallClockMinutes: 90 },
      readWorkspaceMcpConfigs: () => [],
    });

    const resultA = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'goal-marketing-a',
      goal: {
        id: 'goal-marketing-a',
        objective: 'Research the Vietnamese market and create a three-month launch campaign.',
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
      maxWallClockMinutes: 90,
    }).config;
    const tasks = await listTeamTasks({ teamRunId: resultA.teamRunId, config });
    const byKey = new Map(tasks.map((task) => [task.metadata.taskKey, task]));
    expect([...byKey.keys()]).toEqual(['discover', 'draft', 'review', 'approve', 'deliver']);
    expect(byKey.get('discover').owner).toBe('strategist');
    expect(byKey.get('draft').owner).toBe('copywriter');
    expect(byKey.get('review').owner).toBe('reviewer');
    expect(byKey.get('approve').owner).toBe('strategist');
    expect(byKey.get('deliver').owner).toBe('designer-content-producer');
    expect(byKey.get('draft').blockedBy).toEqual([byKey.get('discover').id]);
    expect(byKey.get('review').blockedBy).toEqual([byKey.get('draft').id]);
    expect(byKey.get('approve').blockedBy).toEqual([byKey.get('review').id]);
    expect(byKey.get('deliver').blockedBy).toEqual([byKey.get('approve').id]);
    expect(byKey.get('approve').metadata.workflow.approvalRequired).toBe(true);
    expect(byKey.get('discover').metadata.artifactNamespace).toBe(`${resultA.teamRunId}/discover`);

    const projection = projectTaskCapState(tasks, { maxSlots: 1 });
    expect(projection.running.map((entry) => entry.taskKey)).toEqual(['discover']);
    expect(projection.blocked.map((entry) => entry.taskKey))
      .toEqual(expect.arrayContaining(['draft', 'review', 'approve', 'deliver']));

    const sidecar = await loadWorkspaceMetadata(resultA.teamRunId, config);
    expect(sidecar.definitions.teamSnapshotId).toBe(installed.team.currentSnapshotId);
    expect(sidecar.definitions.workflowVersion).toBe(installed.workflow.definitionVersion);
    expect(sidecar.definitions.workflowSnapshotId).toBe(installed.workflow.currentSnapshotId);

    const resultB = await controller.start({
      anchorSessionId: 'ses_anchor_b',
      key: 'goal-marketing-b',
      goal: {
        id: 'goal-marketing-b',
        objective: 'Plan a second launch campaign for a different audience.',
      },
      team: { teamId: installed.team.id },
      caps: { maxTasks: 10 },
    });
    expect(resultB.teamRunId).not.toBe(resultA.teamRunId);

    const store = createArtifactStore({ dataDir: stateDir, now: () => NOW });
    await seedMarketingArtifacts(store, resultA.teamRunId, {
      overrides: {
        'discover/source-inventory.md': '# Source inventory\n\n- https://example.com/vietnam-market, retrieved 2026-12-01\n',
        'review/review-summary.md': '# Review summary\n\nAll claims have sources or visible estimate labels.\n\nVERDICT: APPROVE\n',
        'approve/approval-record.md': '# Approval\n\nSTATUS: APPROVED\nAPPROVED BY: Campaign Owner\n',
      },
    });
    await seedMarketingArtifacts(store, resultB.teamRunId, {
      overrides: {
        'discover/source-inventory.md': '# Source inventory\n\n- https://example.com/second-market, retrieved 2026-12-02\n',
      },
    });

    const deliveryA = await assembleMarketingDeliveryPackage({
      teamRunId: resultA.teamRunId,
      artifactStore: store,
    });
    const deliveryB = await assembleMarketingDeliveryPackage({
      teamRunId: resultB.teamRunId,
      artifactStore: store,
    });
    expect(deliveryA.published).toBe(false);
    expect(deliveryB.published).toBe(false);
    expect(deliveryA.sourceUrls).toEqual(['https://example.com/vietnam-market']);
    expect(deliveryB.sourceUrls).toEqual(['https://example.com/second-market']);
    expect(deliveryA.artifact.teamRunId).toBe(resultA.teamRunId);
    expect(deliveryB.artifact.teamRunId).toBe(resultB.teamRunId);

    const artifactsA = await store.list({ teamRunId: resultA.teamRunId });
    const artifactsB = await store.list({ teamRunId: resultB.teamRunId });
    expect(artifactsA.every((artifact) => artifact.teamRunId === resultA.teamRunId)).toBe(true);
    expect(artifactsB.every((artifact) => artifact.teamRunId === resultB.teamRunId)).toBe(true);
    expect(artifactsA.some((artifact) => artifact.filename === MARKETING_DELIVERY_FILENAME)).toBe(true);
    expect(artifactsB.some((artifact) => artifact.filename === MARKETING_DELIVERY_FILENAME)).toBe(true);

    const packageA = await store.read({ teamRunId: resultA.teamRunId, artifactId: deliveryA.artifact.artifactId });
    const packageText = Buffer.from(packageA.content).toString('utf8');
    expect(packageText).toContain('campaign-plan.md');
    expect(packageText).toContain('EXTERNAL PUBLISH: none');
    expect(packageText).toContain('Approved by: Campaign Owner');
  });
});
