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
  RESEARCH_DELIVERABLES,
  RESEARCH_REQUIRED_EVIDENCE,
  RESEARCH_REQUIRED_INPUTS,
  RESEARCH_ROLE_DEFINITIONS,
  RESEARCH_TEAM_DISPLAY_NAME,
  RESEARCH_TEAM_NAME,
  RESEARCH_WORKFLOW_DISPLAY_NAME,
  RESEARCH_WORKFLOW_NAME,
  buildResearchWorkflowInput,
  buildResearchWorkflowStages,
  installResearchPack,
} from './research-pack.js';
import {
  RESEARCH_GATE_FILENAME,
  RESEARCH_REVIEW_FILENAME,
  ResearchGateError,
  evaluateResearchEvidence,
  runResearchReviewGate,
} from './research-gate.js';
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

function agentFixture({ id, agentName, domain = 'research' }) {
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
const SISYPHUS_JUNIOR = agentFixture({ id: 'def_sisyphus_junior', agentName: 'sisyphus-junior' });
const HEPHAESTUS = agentFixture({ id: 'def_hephaestus', agentName: 'hephaestus', domain: 'software' });
const SISYPHUS = agentFixture({ id: 'def_sisyphus', agentName: 'sisyphus', domain: 'software' });
const MOMUS = agentFixture({ id: 'def_momus', agentName: 'momus' });
const ALL_AGENTS = [ATLAS, SISYPHUS_JUNIOR, HEPHAESTUS, SISYPHUS, MOMUS];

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
  root = await mkdtemp(path.join(tmpdir(), 'alcode-research-pack-'));
  library = fakeAgentLibrary(ALL_AGENTS);
  teamRegistry = createWorkspaceTeamRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
  workflowRegistry = createWorkspaceWorkflowRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('Research pack installation', () => {
  it('installs a built-in team and workflow with immutable version snapshots', async () => {
    expect(RESEARCH_TEAM_NAME).toBe('research');
    expect(RESEARCH_TEAM_DISPLAY_NAME).toBe('Research');
    expect(RESEARCH_WORKFLOW_NAME).toBe('research-delivery');
    expect(RESEARCH_WORKFLOW_DISPLAY_NAME).toBe('Research delivery');
    expect(RESEARCH_ROLE_DEFINITIONS.map((role) => role.key)).toEqual([
      'team-lead',
      'researcher',
      'source-auditor',
      'synthesizer',
      'reviewer',
    ]);
    expect(buildResearchWorkflowStages().map((stage) => stage.id)).toEqual([
      'collect',
      'assess',
      'synthesize',
      'review',
    ]);

    const { team, workflow } = await installResearchPack({
      agentLibrary: library,
      teamRegistry,
      workflowRegistry,
    });

    expect(team).toMatchObject({
      name: 'research',
      displayName: 'Research',
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      executionMode: 'serial',
      lead: { memberKey: 'team-lead' },
      workflow: { definitionId: workflow.id, definitionVersion: workflow.definitionVersion },
    });
    expect(team.members.map((member) => member.key)).toEqual([
      'team-lead',
      'researcher',
      'source-auditor',
      'synthesizer',
      'reviewer',
    ]);
    expect(team.members.map((member) => member.agentName)).toEqual(RESEARCH_ROLE_DEFINITIONS.map((role) => role.agentName));
    expect(team.qualityPolicy).toEqual({
      requireIndependentReview: true,
      requiredEvidence: [...RESEARCH_REQUIRED_EVIDENCE],
    });

    expect(workflow).toMatchObject({
      name: 'research-delivery',
      displayName: 'Research delivery',
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      maxFanOut: 6,
    });
    expect(workflow.currentSnapshotId).toMatch(/^snap_/);
    expect(workflow.currentSnapshotHash).toMatch(/^[a-f0-9]{64}$/);

    const teamSnapshots = await teamRegistry.listTeamSnapshots(team.id);
    expect(teamSnapshots).toHaveLength(1);
    expect(teamSnapshots[0]).toMatchObject({
      snapshotId: team.currentSnapshotId,
      snapshotHash: team.currentSnapshotHash,
    });

    const workflowSnapshots = await workflowRegistry.listWorkflowSnapshots(workflow.id);
    expect(workflowSnapshots).toHaveLength(1);
    expect(workflowSnapshots[0].content.stages.map((stage) => stage.id)).toEqual([
      'collect',
      'assess',
      'synthesize',
      'review',
    ]);
    expect(buildResearchWorkflowInput().stages.map((stage) => stage.outputs)).toEqual([
      ['source-inventory.md', 'claim-map.md'],
      ['source-quality.md'],
      ['research-report.md'],
      [RESEARCH_REVIEW_FILENAME, RESEARCH_GATE_FILENAME],
    ]);
    expect(RESEARCH_DELIVERABLES.map((item) => item.filename)).toEqual([
      'source-inventory.md',
      'claim-map.md',
      'source-quality.md',
      'research-report.md',
      RESEARCH_REVIEW_FILENAME,
    ]);
  });

  it('materializes a valid TeamSpec and the serial collect/assess/synthesize/review graph', async () => {
    const installed = await installResearchPack({
      agentLibrary: library,
      teamRegistry,
      workflowRegistry,
    });

    const teamRun = await teamRegistry.materializeTeam('research');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
    expect(teamRun.spec.name).toBe('research');
    expect(teamRun.spec.leadAgentId).toBe('team-lead');
    expect(teamRun.spec.members.map((member) => member.name)).toEqual([
      'team-lead',
      'researcher',
      'source-auditor',
      'synthesizer',
      'reviewer',
    ]);
    expect(teamRun.spec.members.map((member) => member.subagent_type)).toEqual(RESEARCH_ROLE_DEFINITIONS.map((role) => role.agentName));
    expect(teamRun.members.map((member) => member.key)).toEqual([
      'researcher',
      'source-auditor',
      'synthesizer',
      'reviewer',
    ]);
    expect(teamRun.bounds).toEqual({ maxMembers: 4, maxParallelMembers: 1, maxWallClockMinutes: 90 });

    const workflowRun = await workflowRegistry.materializeWorkflow('research-delivery');
    expect(workflowRun.workflow.currentSnapshotId).toBe(installed.workflow.currentSnapshotId);
    expect(workflowRun.order).toEqual(['collect', 'assess', 'synthesize', 'review']);
    const stages = new Map(workflowRun.stages.map((stage) => [stage.id, stage]));
    expect(stages.get('collect')).toMatchObject({
      agentRole: 'researcher',
      dependsOn: [],
      blocks: ['assess'],
      outputs: ['source-inventory.md', 'claim-map.md'],
      qualityGate: { requiredEvidence: ['sources', 'claim-map'], requireIndependentReview: false },
    });
    expect(stages.get('assess')).toMatchObject({
      agentRole: 'source-auditor',
      dependsOn: ['collect'],
      blocks: ['synthesize'],
      outputs: ['source-quality.md'],
    });
    expect(stages.get('synthesize')).toMatchObject({
      agentRole: 'synthesizer',
      dependsOn: ['assess'],
      blocks: ['review'],
      outputs: ['research-report.md'],
      qualityGate: {
        requiredEvidence: ['sources', 'claim-map', 'source-quality', 'fact-estimate-labels'],
        requireIndependentReview: false,
      },
    });
    expect(stages.get('review')).toMatchObject({
      agentRole: 'reviewer',
      dependsOn: ['synthesize'],
      outputs: [RESEARCH_REVIEW_FILENAME, RESEARCH_GATE_FILENAME],
      qualityGate: {
        requiredEvidence: [...RESEARCH_REQUIRED_EVIDENCE],
        requireIndependentReview: true,
      },
    });
  });

  it('is idempotent, read-only and cloneable', async () => {
    const first = await installResearchPack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const second = await installResearchPack({ agentLibrary: library, teamRegistry, workflowRegistry });

    expect(second.team.definitionVersion).toBe(first.team.definitionVersion);
    expect(second.team.currentSnapshotId).toBe(first.team.currentSnapshotId);
    expect(second.workflow.currentSnapshotId).toBe(first.workflow.currentSnapshotId);

    expect(await failureCode(teamRegistry.updateTeam('research', { displayName: 'Changed' })))
      .toBe('team_builtin_read_only');
    expect(await failureCode(workflowRegistry.updateWorkflow('research-delivery', { displayName: 'Changed' })))
      .toBe('workflow_builtin_read_only');
    expect(await failureCode(workflowRegistry.archiveWorkflow('research-delivery')))
      .toBe('workflow_builtin_read_only');

    const teamClone = await teamRegistry.cloneTeam('research', { name: 'research-copy' });
    expect(teamClone.scope).toBe('personal');
    expect(teamClone.members.map((member) => member.key)).toEqual(first.team.members.map((member) => member.key));
    const workflowClone = await workflowRegistry.cloneWorkflow('research-delivery', {
      name: 'research-delivery-copy',
    });
    expect(workflowClone.scope).toBe('personal');
    expect(workflowClone.stages).toEqual(first.workflow.stages);
  });

  it('refuses to overwrite a same-named user team or workflow', async () => {
    const userTeam = await teamRegistry.createTeam({
      name: 'research',
      displayName: 'My research team',
      leadMemberKey: 'lead',
      members: [
        { key: 'lead', agentDefinitionId: ATLAS.definition.id },
        { key: 'reader', agentDefinitionId: SISYPHUS_JUNIOR.definition.id },
      ],
      workflow: { definitionId: 'workflow-user', definitionVersion: 1 },
    });
    expect(await failureCode(installResearchPack({ agentLibrary: library, teamRegistry, workflowRegistry })))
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
      name: 'research-delivery',
      displayName: 'My research workflow',
      stages: [{
        id: 'collect',
        name: 'Collect',
        dependsOn: [],
        agentRole: 'researcher',
        inputs: ['goal'],
        outputs: ['brief.md'],
        acceptance: ['a brief exists'],
      }],
    });
    expect(await failureCode(installResearchPack({
      agentLibrary: library,
      teamRegistry: collisionTeams,
      workflowRegistry: collisionWorkflows,
    }))).toBe('workflow_exists');
    expect(await failureCode(collisionTeams.getTeam('research'))).toBe('team_not_found');
  });

  it('provisions every role agent when the library has none', async () => {
    const emptyRoot = await mkdtemp(path.join(tmpdir(), 'alcode-research-pack-empty-'));
    try {
      const emptyLibrary = fakeAgentLibrary([]);
      const emptyTeams = createWorkspaceTeamRegistry({ dataDir: emptyRoot, agentLibrary: emptyLibrary, now: () => NOW });
      const emptyWorkflows = createWorkspaceWorkflowRegistry({ dataDir: emptyRoot, agentLibrary: emptyLibrary, now: () => NOW });
      const installed = await installResearchPack({
        agentLibrary: emptyLibrary,
        teamRegistry: emptyTeams,
        workflowRegistry: emptyWorkflows,
      });
      expect(installed.team.members.map((member) => member.agentName))
        .toEqual(RESEARCH_ROLE_DEFINITIONS.map((role) => role.agentName));
      const definitions = await emptyLibrary.listDefinitions();
      expect(definitions.map((definition) => definition.agentName).sort())
        .toEqual(RESEARCH_ROLE_DEFINITIONS.map((role) => role.agentName).sort());
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  });

  it('installs over the real Agent Library built-in definitions', async () => {
    const realRoot = path.join(root, 'real-library');
    const agentLibrary = createAgentLibrary({
      dataDir: realRoot,
      builtinAgentNames: ['atlas', 'sisyphus-junior', 'hephaestus', 'sisyphus', 'momus'],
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

    const installed = await installResearchPack({
      agentLibrary,
      teamRegistry: realTeams,
      workflowRegistry: realWorkflows,
    });
    expect(installed.team.scope).toBe('builtin');
    expect(installed.team.members.map((member) => member.agentName)).toEqual(RESEARCH_ROLE_DEFINITIONS.map((role) => role.agentName));

    const definitions = await agentLibrary.listDefinitions();
    expect(definitions).toHaveLength(5 + RESEARCH_ROLE_DEFINITIONS.length);
    const workspaceDefinitions = definitions.filter((definition) => definition.scope !== 'builtin');
    expect(workspaceDefinitions.map((definition) => definition.agentName).sort())
      .toEqual(RESEARCH_ROLE_DEFINITIONS.map((role) => role.agentName).sort());
    expect(workspaceDefinitions.every((definition) => definition.lifecycle === 'active')).toBe(true);
    const teamRun = await realTeams.materializeTeam('research');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
  });
});

// ============== deterministic evidence gate ==============

function defaultArtifactContent(taskId, filename) {
  if (filename === 'source-inventory.md') {
    return [
      '# Source inventory',
      '',
      '- SOURCE: S1 | TITLE: Product comparison 2026 | URL: https://example.com/comparison | RETRIEVED: 2026-12-01',
      '- SOURCE: S2 | TITLE: Vendor pricing page | URL: https://example.org/pricing | RETRIEVED: 2026-12-02',
      '',
    ].join('\n');
  }
  if (filename === 'claim-map.md') {
    return [
      '# Claim map',
      '',
      '- CLAIM: C1 | STATEMENT: Product A leads on integration breadth. | TYPE: FACT | SOURCES: S1, S2 | CONFIDENCE: high',
      '- CLAIM: C2 | STATEMENT: Product B will double adoption in 2027. | TYPE: ESTIMATE | SOURCES: S1 | CONFIDENCE: low',
      '',
    ].join('\n');
  }
  if (filename === 'source-quality.md') {
    return [
      '# Source quality assessment',
      '',
      '- SOURCE: S1 | QUALITY: high | NOTES: Independent comparison with a stated method.',
      '- SOURCE: S2 | QUALITY: medium | NOTES: Vendor page, biased but current.',
      '',
    ].join('\n');
  }
  if (filename === 'research-report.md') {
    return [
      '# Research report',
      '',
      '## Facts',
      '',
      '- C1: Product A leads on integration breadth. [S1] [S2]',
      '',
      '## Estimates',
      '',
      '- C2: Product B will double adoption in 2027. (estimate, low confidence) [S1]',
      '',
    ].join('\n');
  }
  if (filename === RESEARCH_REVIEW_FILENAME) {
    return [
      '# Review summary',
      '',
      'All claims are mapped, every fact has a source and the only estimate is labeled.',
      '',
      'VERDICT: APPROVE',
      '',
    ].join('\n');
  }
  return `# ${taskId}/${filename}\n`;
}

async function seedResearchArtifacts(artifactStore, teamRunId, { overrides = {}, omit = [] } = {}) {
  const written = new Map();
  const omitted = new Set(omit);
  for (const deliverable of RESEARCH_REQUIRED_INPUTS) {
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

async function gateFailure(promise) {
  try {
    await promise();
    throw new Error('expected a research gate error');
  } catch (error) {
    if (!(error instanceof ResearchGateError)) throw error;
    return error;
  }
}

function findingCodes(evaluation) {
  return evaluation.findings.map((item) => item.code);
}

let artifactStore;

beforeEach(async () => {
  artifactStore = createArtifactStore({ dataDir: path.join(root, 'artifacts'), now: () => NOW });
});

describe('Research evidence gate', () => {
  it('certifies an evidence-backed comparison with sources, dates, claim map, quality notes and report', async () => {
    const written = await seedResearchArtifacts(artifactStore, RUN_A);

    const gate = await runResearchReviewGate({ teamRunId: RUN_A, artifactStore });

    expect(gate.passed).toBe(true);
    expect(gate.verdict).toBe('APPROVE');
    expect(gate.counts).toEqual({
      sources: 2,
      claims: 2,
      facts: 1,
      estimates: 1,
      lowConfidence: 1,
    });
    expect(gate.findings).toEqual([]);
    expect(gate.artifact).toMatchObject({
      teamRunId: RUN_A,
      taskId: 'review',
      filename: RESEARCH_GATE_FILENAME,
      versionNumber: 1,
    });
    expect(gate.artifact.provenance.createdBy).toBe('system');
    expect(gate.artifact.provenance.sourceRefs).toHaveLength(RESEARCH_REQUIRED_INPUTS.length);
    expect(gate.artifact.provenance.sourceRefs).toContain(
      `artifact:${written.get(`review/${RESEARCH_REVIEW_FILENAME}`).artifactId}@${written.get(`review/${RESEARCH_REVIEW_FILENAME}`).contentHash}`,
    );

    const stored = await artifactStore.read({ teamRunId: RUN_A, artifactId: gate.artifact.artifactId });
    const gateText = Buffer.from(stored.content).toString('utf8');
    expect(gateText).toContain('GATE: PASS');
    expect(gateText).toContain('- Sources: 2');
    expect(gateText).toContain('- Facts: 1');
    expect(gateText).toContain('- Estimates: 1');
    expect(gateText).toContain('- Low-confidence claims: 1');
    expect(gateText).toContain('Every fact has an inventory source');
    expect(gateText).toContain('Verdict: APPROVE');

    const repeated = await runResearchReviewGate({ teamRunId: RUN_A, artifactStore });
    expect(repeated.artifact.versionNumber).toBe(2);
    expect(repeated.artifact.artifactId).not.toBe(gate.artifact.artifactId);
    expect(repeated.artifact.contentHash).toBe(gate.artifact.contentHash);
  });

  it('flags an unsupported fact and rejects it at the gate', async () => {
    await seedResearchArtifacts(artifactStore, RUN_A, {
      overrides: {
        'collect/claim-map.md': [
          '# Claim map',
          '',
          '- CLAIM: C1 | STATEMENT: Product A leads on integration breadth. | TYPE: FACT | SOURCES: none | CONFIDENCE: high',
          '- CLAIM: C2 | STATEMENT: Product B will double adoption in 2027. | TYPE: ESTIMATE | SOURCES: S1 | CONFIDENCE: low',
          '',
        ].join('\n'),
      },
    });

    const rejected = await gateFailure(() => runResearchReviewGate({ teamRunId: RUN_A, artifactStore }));
    expect(rejected.code).toBe('research_gate_rejected');
    expect(findingCodes(rejected.details)).toContain('research_claim_unsupported');
    expect(rejected.details.findings[0]).toMatchObject({ severity: 'blocking' });
    expect(await artifactStore.list({ teamRunId: RUN_A, taskId: 'review' })).toHaveLength(1);
  });

  it('rejects a fabricated source id and a fabricated report URL without any network call', async () => {
    await seedResearchArtifacts(artifactStore, RUN_A, {
      overrides: {
        'collect/claim-map.md': [
          '# Claim map',
          '',
          '- CLAIM: C1 | STATEMENT: Product A leads on integration breadth. | TYPE: FACT | SOURCES: S9 | CONFIDENCE: high',
          '- CLAIM: C2 | STATEMENT: Product B will double adoption in 2027. | TYPE: ESTIMATE | SOURCES: S1 | CONFIDENCE: low',
          '',
        ].join('\n'),
      },
    });
    const fabricatedId = await gateFailure(() => runResearchReviewGate({ teamRunId: RUN_A, artifactStore }));
    expect(fabricatedId.code).toBe('research_gate_rejected');
    expect(findingCodes(fabricatedId.details)).toContain('research_fabricated_citation');
    expect(fabricatedId.details.findings.find((item) => item.sourceId === 'S9')).toBeDefined();

    const urlRun = '33333333-3333-4333-8333-333333333333';
    await seedResearchArtifacts(artifactStore, urlRun, {
      overrides: {
        'synthesize/research-report.md': [
          '# Research report',
          '',
          '## Facts',
          '',
          '- C1: Product A leads on integration breadth. [S1] https://fabricated.example/data',
          '',
          '## Estimates',
          '',
          '- C2: Product B will double adoption in 2027. (estimate, low confidence) [S1]',
          '',
        ].join('\n'),
      },
    });
    const fabricatedUrl = await gateFailure(() => runResearchReviewGate({ teamRunId: urlRun, artifactStore }));
    expect(fabricatedUrl.code).toBe('research_gate_rejected');
    expect(findingCodes(fabricatedUrl.details)).toContain('research_fabricated_citation');
  });

  it('distinguishes facts from estimates and rejects a misclassified claim or unmarked low confidence', async () => {
    const evaluation = evaluateResearchEvidence({
      sourceInventory: defaultArtifactContent('collect', 'source-inventory.md'),
      claimMap: defaultArtifactContent('collect', 'claim-map.md'),
      sourceQuality: defaultArtifactContent('assess', 'source-quality.md'),
      report: defaultArtifactContent('synthesize', 'research-report.md'),
      reviewSummary: defaultArtifactContent('review', RESEARCH_REVIEW_FILENAME),
    });
    expect(evaluation.findings).toEqual([]);
    expect(evaluation.counts).toEqual({
      sources: 2,
      claims: 2,
      facts: 1,
      estimates: 1,
      lowConfidence: 1,
    });

    const misclassified = evaluateResearchEvidence({
      sourceInventory: defaultArtifactContent('collect', 'source-inventory.md'),
      claimMap: defaultArtifactContent('collect', 'claim-map.md'),
      sourceQuality: defaultArtifactContent('assess', 'source-quality.md'),
      report: [
        '# Research report',
        '',
        '## Facts',
        '',
        '- C1: Product A leads on integration breadth. [S1]',
        '- C2: Product B will double adoption in 2027. [S1]',
        '',
        '## Estimates',
        '',
        '',
      ].join('\n'),
      reviewSummary: defaultArtifactContent('review', RESEARCH_REVIEW_FILENAME),
    });
    expect(findingCodes(misclassified)).toContain('research_fact_estimate_misclassified');

    const unmarkedLow = evaluateResearchEvidence({
      sourceInventory: defaultArtifactContent('collect', 'source-inventory.md'),
      claimMap: defaultArtifactContent('collect', 'claim-map.md'),
      sourceQuality: defaultArtifactContent('assess', 'source-quality.md'),
      report: [
        '# Research report',
        '',
        '## Facts',
        '',
        '- C1: Product A leads on integration breadth. [S1]',
        '',
        '## Estimates',
        '',
        '- C2: Product B will double adoption in 2027. [S1]',
        '',
      ].join('\n'),
      reviewSummary: defaultArtifactContent('review', RESEARCH_REVIEW_FILENAME),
    });
    expect(findingCodes(unmarkedLow)).toContain('research_low_confidence_unmarked');
  });

  it('rejects a missing retrieval date and a missing source-quality note', async () => {
    const missingDateRun = '44444444-4444-4444-8444-444444444444';
    await seedResearchArtifacts(artifactStore, missingDateRun, {
      overrides: {
        'collect/source-inventory.md': [
          '# Source inventory',
          '',
          '- SOURCE: S1 | TITLE: Product comparison 2026 | URL: https://example.com/comparison | RETRIEVED: 2026-12-01',
          '- SOURCE: S2 | TITLE: Vendor pricing page | URL: https://example.org/pricing | RETRIEVED: unknown',
          '',
        ].join('\n'),
      },
    });
    const missingDate = await gateFailure(() => runResearchReviewGate({
      teamRunId: missingDateRun,
      artifactStore,
    }));
    expect(missingDate.code).toBe('research_gate_rejected');
    expect(findingCodes(missingDate.details)).toContain('research_source_retrieval_date_missing');

    const missingQualityRun = '55555555-5555-4555-8555-555555555555';
    await seedResearchArtifacts(artifactStore, missingQualityRun, {
      overrides: {
        'assess/source-quality.md': [
          '# Source quality assessment',
          '',
          '- SOURCE: S1 | QUALITY: high | NOTES: Independent comparison with a stated method.',
          '',
        ].join('\n'),
      },
    });
    const missingQuality = await gateFailure(() => runResearchReviewGate({
      teamRunId: missingQualityRun,
      artifactStore,
    }));
    expect(missingQuality.code).toBe('research_gate_rejected');
    expect(findingCodes(missingQuality.details)).toContain('research_source_quality_missing');
  });

  it('rejects a non-approving or malformed review and a missing artifact', async () => {
    const rejectedRun = '66666666-6666-4666-8666-666666666666';
    await seedResearchArtifacts(artifactStore, rejectedRun, {
      overrides: {
        [`review/${RESEARCH_REVIEW_FILENAME}`]: '# Review summary\n\nUnsupported claim in the report.\n\nVERDICT: REQUEST_CHANGES\n',
      },
    });
    const rejected = await gateFailure(() => runResearchReviewGate({ teamRunId: rejectedRun, artifactStore }));
    expect(rejected.code).toBe('research_gate_rejected');
    expect(findingCodes(rejected.details)).toContain('research_review_blocked');

    const malformedRun = '77777777-7777-4777-8777-777777777777';
    await seedResearchArtifacts(artifactStore, malformedRun, {
      overrides: {
        [`review/${RESEARCH_REVIEW_FILENAME}`]: '# Review summary\n\nNo verdict was recorded.\n',
      },
    });
    const malformed = await gateFailure(() => runResearchReviewGate({ teamRunId: malformedRun, artifactStore }));
    expect(malformed.code).toBe('research_gate_rejected');
    expect(findingCodes(malformed.details)).toContain('research_review_invalid');

    const missingRun = '88888888-8888-4888-8888-888888888888';
    await seedResearchArtifacts(artifactStore, missingRun, {
      omit: ['synthesize/research-report.md'],
    });
    const missing = await gateFailure(() => runResearchReviewGate({ teamRunId: missingRun, artifactStore }));
    expect(missing.code).toBe('research_delivery_blocked');
    expect(missing.details.missing).toContain('synthesize/research-report.md');
    expect(await artifactStore.list({ teamRunId: missingRun, taskId: 'review' })).toHaveLength(1);
  });

  it('makes no external network call while installing and gating', async () => {
    const originalFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = () => {
      fetched += 1;
      throw new Error('the Research pack must not use the network');
    };
    try {
      const installed = await installResearchPack({ agentLibrary: library, teamRegistry, workflowRegistry });
      expect(installed.team.scope).toBe('builtin');
      await seedResearchArtifacts(artifactStore, RUN_A);
      const gate = await runResearchReviewGate({ teamRunId: RUN_A, artifactStore });
      expect(gate.passed).toBe(true);
      expect(fetched).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('keeps two runs in isolated artifact namespaces', async () => {
    await seedResearchArtifacts(artifactStore, RUN_A, {
      overrides: {
        'collect/source-inventory.md': [
          '# Source inventory',
          '',
          '- SOURCE: S1 | TITLE: Comparison A | URL: https://example.com/a | RETRIEVED: 2026-12-01',
          '',
        ].join('\n'),
        'collect/claim-map.md': [
          '# Claim map',
          '',
          '- CLAIM: C1 | STATEMENT: A leads. | TYPE: FACT | SOURCES: S1 | CONFIDENCE: high',
          '',
        ].join('\n'),
        'assess/source-quality.md': '# Source quality assessment\n\n- SOURCE: S1 | QUALITY: high | NOTES: Direct.\n',
        'synthesize/research-report.md': '# Research report\n\n## Facts\n\n- C1: A leads. [S1]\n\n## Estimates\n\n',
        [`review/${RESEARCH_REVIEW_FILENAME}`]: '# Review summary\n\nVERDICT: APPROVE\n',
      },
    });
    await seedResearchArtifacts(artifactStore, RUN_B, {
      overrides: {
        'collect/source-inventory.md': [
          '# Source inventory',
          '',
          '- SOURCE: S1 | TITLE: Comparison B | URL: https://example.com/b | RETRIEVED: 2026-12-02',
          '',
        ].join('\n'),
        'collect/claim-map.md': [
          '# Claim map',
          '',
          '- CLAIM: C1 | STATEMENT: B leads. | TYPE: FACT | SOURCES: S1 | CONFIDENCE: high',
          '',
        ].join('\n'),
        'assess/source-quality.md': '# Source quality assessment\n\n- SOURCE: S1 | QUALITY: medium | NOTES: Indirect.\n',
        'synthesize/research-report.md': '# Research report\n\n## Facts\n\n- C1: B leads. [S1]\n\n## Estimates\n\n',
        [`review/${RESEARCH_REVIEW_FILENAME}`]: '# Review summary\n\nVERDICT: APPROVE\n',
      },
    });

    const gateA = await runResearchReviewGate({ teamRunId: RUN_A, artifactStore });
    const gateB = await runResearchReviewGate({ teamRunId: RUN_B, artifactStore });
    expect(gateA.teamRunId).toBe(RUN_A);
    expect(gateB.teamRunId).toBe(RUN_B);
    expect(gateA.artifact.teamRunId).toBe(RUN_A);
    expect(gateB.artifact.teamRunId).toBe(RUN_B);
    expect(gateA.artifact.contentHash).not.toBe(gateB.artifact.contentHash);
    expect(artifactStore.paths.run(RUN_A)).not.toBe(artifactStore.paths.run(RUN_B));

    const listA = await artifactStore.list({ teamRunId: RUN_A });
    const listB = await artifactStore.list({ teamRunId: RUN_B });
    expect(listA.every((artifact) => artifact.teamRunId === RUN_A)).toBe(true);
    expect(listB.every((artifact) => artifact.teamRunId === RUN_B)).toBe(true);

    const storedA = await artifactStore.read({ teamRunId: RUN_A, artifactId: gateA.artifact.artifactId });
    const textA = Buffer.from(storedA.content).toString('utf8');
    expect(textA).toContain('https://example.com/a');
    expect(textA).not.toContain('https://example.com/b');
  });
});

// ============== comparison goal through the controller ==============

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

describe('Research pack through the workspace controller', () => {
  beforeEach(async () => {
    runRoot = await mkdtemp(path.join(tmpdir(), 'alcode-research-pack-run-'));
    workspaceDirectory = path.join(runRoot, 'workspace');
    await mkdir(workspaceDirectory, { recursive: true });
  });

  afterEach(async () => {
    await rm(runRoot, { recursive: true, force: true });
  });

  it('starts a comparison goal, materializes the serial graph and keeps two runs isolated', async () => {
    const stateDir = path.join(runRoot, 'state');
    const runLibrary = fakeAgentLibrary(ALL_AGENTS);
    const teams = createWorkspaceTeamRegistry({ dataDir: stateDir, agentLibrary: runLibrary, now: () => NOW });
    const workflows = createWorkspaceWorkflowRegistry({ dataDir: stateDir, agentLibrary: runLibrary, now: () => NOW });
    const installed = await installResearchPack({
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
      key: 'goal-research-a',
      goal: {
        id: 'goal-research-a',
        objective: 'Compare the leading products in this category and prepare an evidence-backed report.',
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
    expect([...byKey.keys()]).toEqual(['collect', 'assess', 'synthesize', 'review']);
    expect(byKey.get('collect').owner).toBe('researcher');
    expect(byKey.get('assess').owner).toBe('source-auditor');
    expect(byKey.get('synthesize').owner).toBe('synthesizer');
    expect(byKey.get('review').owner).toBe('reviewer');
    expect(byKey.get('assess').blockedBy).toEqual([byKey.get('collect').id]);
    expect(byKey.get('synthesize').blockedBy).toEqual([byKey.get('assess').id]);
    expect(byKey.get('review').blockedBy).toEqual([byKey.get('synthesize').id]);
    expect(byKey.get('collect').metadata.artifactNamespace).toBe(`${resultA.teamRunId}/collect`);

    const projection = projectTaskCapState(tasks, { maxSlots: 1 });
    expect(projection.running.map((entry) => entry.taskKey)).toEqual(['collect']);
    expect(projection.blocked.map((entry) => entry.taskKey))
      .toEqual(expect.arrayContaining(['assess', 'synthesize', 'review']));

    const sidecar = await loadWorkspaceMetadata(resultA.teamRunId, config);
    expect(sidecar.definitions.teamSnapshotId).toBe(installed.team.currentSnapshotId);
    expect(sidecar.definitions.workflowVersion).toBe(installed.workflow.definitionVersion);
    expect(sidecar.definitions.workflowSnapshotId).toBe(installed.workflow.currentSnapshotId);

    const resultB = await controller.start({
      anchorSessionId: 'ses_anchor_b',
      key: 'goal-research-b',
      goal: {
        id: 'goal-research-b',
        objective: 'Compare two alternative vendors and summarize the evidence.',
      },
      team: { teamId: installed.team.id },
      caps: { maxTasks: 10 },
    });
    expect(resultB.teamRunId).not.toBe(resultA.teamRunId);

    const store = createArtifactStore({ dataDir: stateDir, now: () => NOW });
    await seedResearchArtifacts(store, resultA.teamRunId);
    await seedResearchArtifacts(store, resultB.teamRunId, {
      overrides: {
        'collect/source-inventory.md': [
          '# Source inventory',
          '',
          '- SOURCE: S1 | TITLE: Second comparison | URL: https://example.com/second | RETRIEVED: 2026-12-03',
          '',
        ].join('\n'),
        'collect/claim-map.md': [
          '# Claim map',
          '',
          '- CLAIM: C1 | STATEMENT: The second vendor leads. | TYPE: FACT | SOURCES: S1 | CONFIDENCE: high',
          '',
        ].join('\n'),
        'assess/source-quality.md': '# Source quality assessment\n\n- SOURCE: S1 | QUALITY: high | NOTES: Direct.\n',
        'synthesize/research-report.md': '# Research report\n\n## Facts\n\n- C1: The second vendor leads. [S1]\n\n## Estimates\n\n',
        [`review/${RESEARCH_REVIEW_FILENAME}`]: '# Review summary\n\nVERDICT: APPROVE\n',
      },
    });

    const gateA = await runResearchReviewGate({ teamRunId: resultA.teamRunId, artifactStore: store });
    const gateB = await runResearchReviewGate({ teamRunId: resultB.teamRunId, artifactStore: store });
    expect(gateA.passed).toBe(true);
    expect(gateB.passed).toBe(true);
    expect(gateA.artifact.teamRunId).toBe(resultA.teamRunId);
    expect(gateB.artifact.teamRunId).toBe(resultB.teamRunId);
    expect(gateA.artifact.contentHash).not.toBe(gateB.artifact.contentHash);

    const artifactsA = await store.list({ teamRunId: resultA.teamRunId });
    const artifactsB = await store.list({ teamRunId: resultB.teamRunId });
    expect(artifactsA.every((artifact) => artifact.teamRunId === resultA.teamRunId)).toBe(true);
    expect(artifactsB.every((artifact) => artifact.teamRunId === resultB.teamRunId)).toBe(true);
    expect(artifactsA.some((artifact) => artifact.filename === RESEARCH_GATE_FILENAME)).toBe(true);
    expect(artifactsB.some((artifact) => artifact.filename === RESEARCH_GATE_FILENAME)).toBe(true);

    const storedA = await store.read({ teamRunId: resultA.teamRunId, artifactId: gateA.artifact.artifactId });
    const textA = Buffer.from(storedA.content).toString('utf8');
    expect(textA).toContain('https://example.com/comparison');
    expect(textA).not.toContain('https://example.com/second');
  });
});
