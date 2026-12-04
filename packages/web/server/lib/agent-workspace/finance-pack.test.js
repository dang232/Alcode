import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TeamSpecSchema } from '../../../../omo-engine/team-core/src/types.ts';
import { AgentDefinitionSchema, createAgentDefinitionSnapshot } from './contracts.js';
import { createArtifactStore } from './artifacts.js';
import {
  FINANCE_ASSUMPTIONS_FILENAME,
  FINANCE_MODEL_FILENAME,
  FINANCE_REVIEW_FILENAME,
  FINANCE_SOURCE_FILENAME,
  FINANCE_VALIDATION_FILENAME,
  FINANCE_VALIDATION_TASK_ID,
  FinanceGateError,
  validateFinanceRun,
} from './finance-gate.js';
import {
  FINANCE_DELIVERABLES,
  FINANCE_REQUIRED_EVIDENCE,
  FINANCE_REQUIRED_INPUTS,
  FINANCE_ROLE_DEFINITIONS,
  FINANCE_TEAM_DISPLAY_NAME,
  FINANCE_TEAM_NAME,
  FINANCE_WORKFLOW_DISPLAY_NAME,
  FINANCE_WORKFLOW_NAME,
  FinancePackError,
  buildFinanceWorkflowInput,
  buildFinanceWorkflowStages,
  installFinancePack,
} from './finance-pack.js';
import { createAgentLibrary } from './library.js';
import { createWorkspaceTeamRegistry } from './teams.js';
import { createWorkspaceWorkflowRegistry } from './workflows.js';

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
  effectiveLayer: 'builtin',
};

function agentFixture({ id, agentName }) {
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
    domains: ['finance'],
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
    domains: ['finance'],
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

const ATLAS = agentFixture({ id: 'def_atlas', agentName: 'atlas' });
const PROMETHEUS = agentFixture({ id: 'def_prometheus', agentName: 'prometheus' });
const SISYPHUS = agentFixture({ id: 'def_sisyphus', agentName: 'sisyphus' });
const SISYPHUS_JUNIOR = agentFixture({ id: 'def_sisyphus_junior', agentName: 'sisyphus-junior' });
const METIS = agentFixture({ id: 'def_metis', agentName: 'metis' });
const MOMUS = agentFixture({ id: 'def_momus', agentName: 'momus' });
const ALL_AGENTS = [ATLAS, PROMETHEUS, SISYPHUS, SISYPHUS_JUNIOR, METIS, MOMUS];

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
  root = await mkdtemp(path.join(tmpdir(), 'alcode-finance-pack-'));
  library = fakeAgentLibrary(ALL_AGENTS);
  teamRegistry = createWorkspaceTeamRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
  workflowRegistry = createWorkspaceWorkflowRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('Finance pack installation', () => {
  it('installs a built-in team and workflow with immutable version snapshots', async () => {
    expect(FINANCE_TEAM_NAME).toBe('finance');
    expect(FINANCE_TEAM_DISPLAY_NAME).toBe('Finance');
    expect(FINANCE_WORKFLOW_NAME).toBe('finance-analysis');
    expect(FINANCE_WORKFLOW_DISPLAY_NAME).toBe('Finance analysis');
    expect(FINANCE_ROLE_DEFINITIONS.map((role) => role.key)).toEqual([
      'team-lead',
      'financial-analyst',
      'modeler',
      'fpa-cashflow',
      'risk',
      'reviewer',
    ]);
    expect(buildFinanceWorkflowStages().map((stage) => stage.id)).toEqual([
      'validate',
      'analyse',
      'model',
      'verify',
      'review',
    ]);
    expect(FINANCE_DELIVERABLES.map((deliverable) => deliverable.filename)).toEqual([
      'source-data.json',
      'assumptions.json',
      'analysis.md',
      'financial-model.json',
      'forecast.json',
      'validation-report.json',
      'review-summary.md',
    ]);

    const { team, workflow } = await installFinancePack({
      agentLibrary: library,
      teamRegistry,
      workflowRegistry,
    });

    expect(team).toMatchObject({
      name: 'finance',
      displayName: 'Finance',
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      executionMode: 'serial',
      lead: { memberKey: 'team-lead' },
      workflow: { definitionId: workflow.id, definitionVersion: workflow.definitionVersion },
    });
    expect(team.members.map((member) => member.key)).toEqual([
      'team-lead',
      'financial-analyst',
      'modeler',
      'fpa-cashflow',
      'risk',
      'reviewer',
    ]);
    expect(team.members.map((member) => member.agentName)).toEqual([
      'atlas',
      'prometheus',
      'sisyphus',
      'sisyphus-junior',
      'metis',
      'momus',
    ]);
    expect(team.qualityPolicy).toEqual({
      requireIndependentReview: true,
      requiredEvidence: [...FINANCE_REQUIRED_EVIDENCE],
    });

    expect(workflow).toMatchObject({
      name: 'finance-analysis',
      displayName: 'Finance analysis',
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      maxFanOut: 8,
    });
    expect(workflow.currentSnapshotId).toMatch(/^snap_/);
    expect(workflow.currentSnapshotHash).toMatch(/^[a-f0-9]{64}$/);

    const teamSnapshots = await teamRegistry.listTeamSnapshots(team.id);
    expect(teamSnapshots).toHaveLength(1);
    expect(teamSnapshots[0].content.scope).toBe('builtin');

    const workflowSnapshots = await workflowRegistry.listWorkflowSnapshots(workflow.id);
    expect(workflowSnapshots).toHaveLength(1);
    expect(workflowSnapshots[0].content.stages.map((stage) => stage.id)).toEqual([
      'validate',
      'analyse',
      'model',
      'verify',
      'review',
    ]);
  });

  it('materializes a valid TeamSpec and the serial validate/analyse/model/verify/review graph', async () => {
    await installFinancePack({ agentLibrary: library, teamRegistry, workflowRegistry });

    const teamRun = await teamRegistry.materializeTeam('finance');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
    expect(teamRun.spec.name).toBe('finance');
    expect(teamRun.spec.leadAgentId).toBe('team-lead');
    expect(teamRun.spec.members.map((member) => member.name)).toEqual([
      'team-lead',
      'financial-analyst',
      'modeler',
      'fpa-cashflow',
      'risk',
      'reviewer',
    ]);
    expect(teamRun.spec.members.map((member) => member.subagent_type)).toEqual([
      'atlas',
      'prometheus',
      'sisyphus',
      'sisyphus-junior',
      'metis',
      'momus',
    ]);
    expect(teamRun.members.map((member) => member.key)).toEqual([
      'financial-analyst',
      'modeler',
      'fpa-cashflow',
      'risk',
      'reviewer',
    ]);
    expect(teamRun.bounds).toEqual({ maxMembers: 5, maxParallelMembers: 1, maxWallClockMinutes: 90 });

    const workflowRun = await workflowRegistry.materializeWorkflow('finance-analysis');
    expect(workflowRun.order).toEqual(['validate', 'analyse', 'model', 'verify', 'review']);
    const stages = new Map(workflowRun.stages.map((stage) => [stage.id, stage]));
    expect(stages.get('validate')).toMatchObject({
      agentRole: 'financial-analyst',
      dependsOn: [],
      blocks: ['analyse'],
      outputs: ['source-data.json', 'assumptions.json'],
      qualityGate: { requiredEvidence: ['sources'], requireIndependentReview: false },
    });
    expect(stages.get('analyse')).toMatchObject({
      agentRole: 'risk',
      dependsOn: ['validate'],
      blocks: ['model'],
      outputs: ['analysis.md'],
    });
    expect(stages.get('model')).toMatchObject({
      agentRole: 'modeler',
      dependsOn: ['analyse'],
      blocks: ['verify'],
      outputs: ['financial-model.json', 'forecast.json'],
      qualityGate: { requiredEvidence: ['finance'], requireIndependentReview: false },
    });
    expect(stages.get('verify')).toMatchObject({
      agentRole: 'fpa-cashflow',
      dependsOn: ['model'],
      blocks: ['review'],
      outputs: ['validation-report.json'],
      qualityGate: { requiredEvidence: ['finance'], requireIndependentReview: true },
    });
    expect(stages.get('review')).toMatchObject({
      agentRole: 'reviewer',
      dependsOn: ['verify'],
      outputs: ['review-summary.md'],
      qualityGate: { requiredEvidence: ['finance', 'review'], requireIndependentReview: true },
      approvalRequired: false,
    });
  });

  it('is idempotent, read-only and cloneable', async () => {
    const first = await installFinancePack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const second = await installFinancePack({ agentLibrary: library, teamRegistry, workflowRegistry });

    expect(second.team.definitionVersion).toBe(first.team.definitionVersion);
    expect(second.team.currentSnapshotId).toBe(first.team.currentSnapshotId);
    expect(second.workflow.currentSnapshotId).toBe(first.workflow.currentSnapshotId);

    expect(await failureCode(teamRegistry.updateTeam('finance', { displayName: 'Changed' })))
      .toBe('team_builtin_read_only');
    expect(await failureCode(workflowRegistry.updateWorkflow('finance-analysis', { displayName: 'Changed' })))
      .toBe('workflow_builtin_read_only');
    expect(await failureCode(workflowRegistry.archiveWorkflow('finance-analysis')))
      .toBe('workflow_builtin_read_only');

    const teamClone = await teamRegistry.cloneTeam('finance', { name: 'finance-copy' });
    expect(teamClone.scope).toBe('personal');
    expect(teamClone.members.map((member) => member.key)).toEqual(first.team.members.map((member) => member.key));
    const workflowClone = await workflowRegistry.cloneWorkflow('finance-analysis', { name: 'finance-analysis-copy' });
    expect(workflowClone.scope).toBe('personal');
    expect(workflowClone.stages).toEqual(first.workflow.stages);
  });

  it('refuses to overwrite a user record and writes nothing when a built-in agent is missing', async () => {
    const userTeam = await teamRegistry.createTeam({
      name: 'finance',
      displayName: 'My finance team',
      leadMemberKey: 'lead',
      members: [
        { key: 'lead', agentDefinitionId: ATLAS.definition.id },
        { key: 'analyst', agentDefinitionId: PROMETHEUS.definition.id },
      ],
      workflow: { definitionId: 'workflow-user', definitionVersion: 1 },
    });
    expect(await failureCode(installFinancePack({ agentLibrary: library, teamRegistry, workflowRegistry })))
      .toBe('team_exists');
    expect((await teamRegistry.getTeam(userTeam.id)).scope).toBe('personal');

    const missingRoot = await mkdtemp(path.join(tmpdir(), 'alcode-finance-pack-missing-'));
    try {
      const missingLibrary = fakeAgentLibrary([ATLAS, PROMETHEUS, SISYPHUS]);
      const missingTeams = createWorkspaceTeamRegistry({
        dataDir: missingRoot,
        agentLibrary: missingLibrary,
        now: () => NOW,
      });
      const missingWorkflows = createWorkspaceWorkflowRegistry({
        dataDir: missingRoot,
        agentLibrary: missingLibrary,
        now: () => NOW,
      });

      const missing = await installFinancePack({
        agentLibrary: missingLibrary,
        teamRegistry: missingTeams,
        workflowRegistry: missingWorkflows,
      }).catch((error) => error);
      expect(missing).toBeInstanceOf(FinancePackError);
      expect(missing.code).toBe('finance_pack_agent_missing');
      expect(existsSync(missingWorkflows.indexPath)).toBe(false);
      expect(existsSync(missingTeams.indexPath)).toBe(false);
    } finally {
      await rm(missingRoot, { recursive: true, force: true });
    }
  });

  it('publishes the workflow graph independent of a pinned definition version', async () => {
    const input = buildFinanceWorkflowInput();
    expect(input.stages.every((stage) => stage.agentDefinitionId === undefined)).toBe(true);
    expect(input.stages.every((stage) => stage.agentRole !== undefined)).toBe(true);
  });

  it('installs over the real Agent Library built-in definitions', async () => {
    const realRoot = path.join(root, 'real-library');
    const agentLibrary = createAgentLibrary({
      dataDir: realRoot,
      builtinAgentNames: ['atlas', 'prometheus', 'sisyphus', 'sisyphus-junior', 'metis', 'momus'],
      resolveDefaultModel: () => 'test/default',
      agentConfig: {
        getAgentConfig: (agentName) => ({
          source: 'catalog',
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

    const installed = await installFinancePack({
      agentLibrary,
      teamRegistry: realTeams,
      workflowRegistry: realWorkflows,
    });
    expect(installed.team.scope).toBe('builtin');
    expect(installed.team.members.map((member) => member.agentName)).toEqual([
      'atlas',
      'prometheus',
      'sisyphus',
      'sisyphus-junior',
      'metis',
      'momus',
    ]);

    const definitions = await agentLibrary.listDefinitions();
    expect(definitions).toHaveLength(6);
    expect(definitions.every((definition) => definition.scope === 'builtin')).toBe(true);
    const teamRun = await realTeams.materializeTeam('finance');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
  });
});

// ============== deterministic artifact gate ==============

const RUN_IDS = Object.freeze({
  happy: '11111111-1111-4111-8111-111111111111',
  repeated: '22222222-2222-4222-8222-222222222222',
});

function sourceData() {
  return {
    version: 'finance-source/1',
    currency: 'USD',
    periods: ['FY2025', 'FY2026'],
    sources: [{ id: 'erp', kind: 'json', reference: 'ledger:erp/FY2025-FY2026' }],
    lines: [
      { id: 'revenue', label: 'Revenue', basis: 'actual', values: [1000, 1200], sourceIds: ['erp'] },
      { id: 'cogs', label: 'Cost of goods sold', basis: 'actual', values: [600, 720], sourceIds: ['erp'] },
      { id: 'opex', label: 'Operating expenses', basis: 'actual', values: [250, 300], sourceIds: ['erp'] },
      { id: 'tax', label: 'Income tax', basis: 'actual', values: [45, 54], sourceIds: ['erp'] },
    ],
  };
}

function assumptionData() {
  return {
    version: 'finance-assumptions/1',
    assumptions: [
      {
        id: 'growth_rate',
        label: 'Revenue growth',
        value: 0.1,
        basis: 'estimate',
        sourceRef: 'management-plan:FY2027',
      },
    ],
  };
}

function modelData() {
  return {
    version: 'finance-model/1',
    currency: 'USD',
    periods: ['FY2025', 'FY2026'],
    formulas: [
      { id: 'gross_profit', label: 'Gross profit', formula: 'revenue - cogs', basis: 'actual' },
      { id: 'operating_income', label: 'Operating income', formula: 'gross_profit - opex', basis: 'actual' },
      { id: 'net_income', label: 'Net income', formula: 'operating_income - tax', basis: 'actual' },
      { id: 'gross_margin', label: 'Gross margin', formula: 'gross_profit / revenue', basis: 'actual' },
      { id: 'forecast_revenue', label: 'Forecast revenue', formula: 'revenue * (1 + growth_rate)', basis: 'forecast' },
    ],
    declaredOutputs: [
      { id: 'gross_profit', values: [400, 480], basis: 'actual' },
      { id: 'operating_income', values: [150, 180], basis: 'actual' },
      { id: 'net_income', values: [105, 126], basis: 'actual' },
      { id: 'gross_margin', values: [0.4, 0.4], basis: 'actual' },
      { id: 'forecast_revenue', values: [1100, 1320], basis: 'forecast' },
    ],
  };
}

function defaultContent(taskId, filename) {
  if (filename === FINANCE_SOURCE_FILENAME) return JSON.stringify(sourceData(), null, 2);
  if (filename === FINANCE_ASSUMPTIONS_FILENAME) return JSON.stringify(assumptionData(), null, 2);
  if (filename === FINANCE_MODEL_FILENAME) return JSON.stringify(modelData(), null, 2);
  if (filename === FINANCE_REVIEW_FILENAME) {
    return '# Finance review\n\nSources, formulas, assumptions, outputs, validation and labels inspected.\n\nVERDICT: APPROVE\n';
  }
  if (filename === 'forecast.json') {
    return JSON.stringify({ basis: 'forecast', note: 'Forecast cashflow; not an actual result.' }, null, 2);
  }
  return `# ${taskId}/${filename}\n\nDeterministic finance analysis.\n`;
}

async function seedFinanceArtifacts(artifactStore, teamRunId, { overrides = {}, omit = [] } = {}) {
  const written = new Map();
  const omitted = new Set(omit);
  const gateInputs = FINANCE_DELIVERABLES.filter((deliverable) => (
    deliverable.filename !== FINANCE_VALIDATION_FILENAME
  ));
  for (const deliverable of gateInputs) {
    const key = `${deliverable.taskId}/${deliverable.filename}`;
    if (omitted.has(key)) continue;
    const content = overrides[key] ?? defaultContent(deliverable.taskId, deliverable.filename);
    const artifact = await artifactStore.write({
      teamRunId,
      taskId: deliverable.taskId,
      filename: deliverable.filename,
      content,
      mediaType: deliverable.filename.endsWith('.json') ? 'application/json' : 'text/markdown',
    });
    written.set(key, artifact);
  }
  return written;
}

async function gateFailure(promise) {
  try {
    await promise();
    throw new Error('expected a finance gate error');
  } catch (error) {
    if (!(error instanceof FinanceGateError)) throw error;
    return error;
  }
}

let artifactStore;

beforeEach(async () => {
  artifactStore = createArtifactStore({ dataDir: path.join(root, 'artifacts'), now: () => NOW });
});

describe('Finance validation gate', () => {
  it('requires every input, recomputes the numbers and appends one evidence report', async () => {
    const written = await seedFinanceArtifacts(artifactStore, RUN_IDS.happy);

    const validation = await validateFinanceRun({
      teamRunId: RUN_IDS.happy,
      artifactStore,
      now: () => NOW,
    });

    expect(validation.validated).toBe(true);
    expect(validation.label).toBe('forecast');
    expect(validation.inputsHash).toMatch(/^[a-f0-9]{64}$/);
    expect(validation.artifact).toMatchObject({
      teamRunId: RUN_IDS.happy,
      taskId: FINANCE_VALIDATION_TASK_ID,
      filename: FINANCE_VALIDATION_FILENAME,
      versionNumber: 1,
    });
    expect(validation.artifact.provenance.calculation).toMatchObject({
      label: 'forecast',
      validated: true,
      inputsHash: validation.inputsHash,
    });
    expect(validation.artifact.provenance.calculation.formula).toContain('finance-calc/1');
    expect(validation.artifact.provenance.createdBy).toBe('system');
    expect(validation.artifact.provenance.sourceRefs).toHaveLength(FINANCE_REQUIRED_INPUTS.length + 1);
    expect(validation.artifact.provenance.sourceRefs).toContain(
      `artifact:${written.get(`model/${FINANCE_MODEL_FILENAME}`).artifactId}@${written.get(`model/${FINANCE_MODEL_FILENAME}`).contentHash}`,
    );

    const stored = await artifactStore.read({
      teamRunId: RUN_IDS.happy,
      artifactId: validation.artifact.artifactId,
    });
    const report = JSON.parse(Buffer.from(stored.content).toString('utf8'));
    expect(report.version).toBe('finance-model/1');
    expect(report.engine).toBe('finance-calc/1');
    expect(report.label).toBe('forecast');
    expect(report.sources[0]).toMatchObject({ id: 'erp', reference: 'ledger:erp/FY2025-FY2026' });
    expect(report.formulas.map((formula) => formula.id)).toEqual([
      'gross_profit',
      'operating_income',
      'net_income',
      'gross_margin',
      'forecast_revenue',
    ]);
    expect(report.formulas.find((formula) => formula.id === 'gross_profit')).toMatchObject({
      formula: 'revenue - cogs',
      basis: 'actual',
    });
    expect(report.assumptions[0]).toMatchObject({ id: 'growth_rate', basis: 'estimate', value: 0.1 });
    expect(report.outputs.find((output) => output.id === 'net_income')).toMatchObject({
      values: [105, 126],
      total: 231,
      basis: 'actual',
    });
    expect(report.validation).toMatchObject({ ok: true, result: 'PASS', declaredOutputs: 'matched' });
    expect(report.actualVsEstimate.basis).toBe('forecast');
    expect(report.actualVsEstimate.note).toContain('not actual results');
    expect(report.provenance.inputsHash).toBe(validation.inputsHash);
    expect(report.provenance.artifactVersions).toHaveLength(FINANCE_REQUIRED_INPUTS.length + 1);
    expect(report.provenance.generatedAt).toBe(new Date(NOW).toISOString());
    expect(report.review.verdict).toBe('APPROVE');

    const repeated = await validateFinanceRun({
      teamRunId: RUN_IDS.happy,
      artifactStore,
      now: () => NOW,
    });
    expect(repeated.artifact.versionNumber).toBe(2);
    expect(repeated.artifact.contentHash).toBe(validation.artifact.contentHash);
  });

  it('records a pending review at verify time, then binds an approving review to a new version', async () => {
    const runId = randomUUID();
    await seedFinanceArtifacts(artifactStore, runId, {
      omit: [`review/${FINANCE_REVIEW_FILENAME}`],
    });

    const pending = await validateFinanceRun({ teamRunId: runId, artifactStore, now: () => NOW });
    expect(pending.validated).toBe(true);
    expect(pending.review).toEqual({ verdict: null, artifactId: null, contentHash: null });
    const pendingRead = await artifactStore.read({ teamRunId: runId, artifactId: pending.artifact.artifactId });
    const pendingReport = JSON.parse(Buffer.from(pendingRead.content).toString('utf8'));
    expect(pendingReport.validation.review).toBe('pending');
    expect(pendingReport.review).toBeNull();

    const review = await artifactStore.write({
      teamRunId: runId,
      taskId: 'review',
      filename: FINANCE_REVIEW_FILENAME,
      content: '# Finance review\n\nNumbers match the deterministic result.\n\nVERDICT: APPROVE\n',
      mediaType: 'text/markdown',
    });
    const bound = await validateFinanceRun({ teamRunId: runId, artifactStore, now: () => NOW });
    expect(bound.artifact.versionNumber).toBe(2);
    expect(bound.review.verdict).toBe('APPROVE');
    expect(bound.review.contentHash).toBe(review.contentHash);
    const boundRead = await artifactStore.read({ teamRunId: runId, artifactId: bound.artifact.artifactId });
    const boundReport = JSON.parse(Buffer.from(boundRead.content).toString('utf8'));
    expect(boundReport.validation.review).toBe('approved');
    expect(boundReport.review).toMatchObject({ verdict: 'APPROVE', contentHash: review.contentHash });
  });

  it('blocks on a missing input instead of validating a partial run', async () => {
    await seedFinanceArtifacts(artifactStore, RUN_IDS.repeated, {
      omit: [`model/${FINANCE_MODEL_FILENAME}`],
    });
    const error = await gateFailure(() => validateFinanceRun({
      teamRunId: RUN_IDS.repeated,
      artifactStore,
    }));

    expect(error.code).toBe('finance_gate_blocked');
    expect(error.details.missing).toContain(`model/${FINANCE_MODEL_FILENAME}`);
    expect(await artifactStore.list({ teamRunId: RUN_IDS.repeated, taskId: FINANCE_VALIDATION_TASK_ID })).toHaveLength(0);
  });

  it('detects a declared output that disagrees with the deterministic recomputation', async () => {
    const runId = randomUUID();
    const tampered = modelData();
    tampered.declaredOutputs = tampered.declaredOutputs.map((output) => (
      output.id === 'gross_profit' ? { ...output, values: [500, 480] } : output
    ));
    await seedFinanceArtifacts(artifactStore, runId, {
      overrides: { [`model/${FINANCE_MODEL_FILENAME}`]: JSON.stringify(tampered, null, 2) },
    });

    const error = await gateFailure(() => validateFinanceRun({ teamRunId: runId, artifactStore }));
    expect(error.code).toBe('finance_gate_failed');
    expect(error.details.cause).toBe('finance_validation_failed');
    expect(error.details.issues[0]).toMatchObject({
      code: 'finance_output_mismatch',
      id: 'gross_profit',
      period: 'FY2025',
      declared: 500,
      computed: 400,
    });
    expect(await artifactStore.list({ teamRunId: runId, taskId: FINANCE_VALIDATION_TASK_ID })).toHaveLength(0);
  });

  it('refuses a forecast labeled as an actual and a structurally inconsistent source', async () => {
    const labelledRun = randomUUID();
    const mislabelled = modelData();
    mislabelled.declaredOutputs = mislabelled.declaredOutputs.map((output) => (
      output.id === 'forecast_revenue' ? { ...output, basis: 'actual' } : output
    ));
    await seedFinanceArtifacts(artifactStore, labelledRun, {
      overrides: { [`model/${FINANCE_MODEL_FILENAME}`]: JSON.stringify(mislabelled, null, 2) },
    });
    const labelError = await gateFailure(() => validateFinanceRun({ teamRunId: labelledRun, artifactStore }));
    expect(labelError.code).toBe('finance_gate_failed');
    expect(labelError.details.issues[0]).toMatchObject({
      code: 'finance_basis_mismatch',
      id: 'forecast_revenue',
      declaredBasis: 'actual',
      computedBasis: 'forecast',
    });

    const inconsistentRun = randomUUID();
    const inconsistent = sourceData();
    inconsistent.lines = inconsistent.lines.map((line) => (
      line.id === 'revenue' ? { ...line, values: [1000] } : line
    ));
    await seedFinanceArtifacts(artifactStore, inconsistentRun, {
      overrides: { [`validate/${FINANCE_SOURCE_FILENAME}`]: JSON.stringify(inconsistent, null, 2) },
    });
    const sourceError = await gateFailure(() => validateFinanceRun({ teamRunId: inconsistentRun, artifactStore }));
    expect(sourceError.code).toBe('finance_gate_failed');
    expect(sourceError.details.cause).toBe('finance_line_inconsistent');
    expect(sourceError.details).toMatchObject({ id: 'revenue', valueCount: 1, periodCount: 2 });
  });

  it('blocks a rejected, missing or malformed review and malformed JSON', async () => {
    const rejectedRun = randomUUID();
    await seedFinanceArtifacts(artifactStore, rejectedRun, {
      overrides: {
        [`review/${FINANCE_REVIEW_FILENAME}`]: '# Finance review\n\nOne formula is unsupported.\n\nVERDICT: REQUEST_CHANGES\n',
      },
    });
    const rejected = await gateFailure(() => validateFinanceRun({ teamRunId: rejectedRun, artifactStore }));
    expect(rejected.code).toBe('finance_review_blocked');
    expect(rejected.details).toEqual({ verdict: 'REQUEST_CHANGES' });

    const noVerdictRun = randomUUID();
    await seedFinanceArtifacts(artifactStore, noVerdictRun, {
      overrides: { [`review/${FINANCE_REVIEW_FILENAME}`]: '# Finance review\n\nNo verdict recorded.\n' },
    });
    const noVerdict = await gateFailure(() => validateFinanceRun({ teamRunId: noVerdictRun, artifactStore }));
    expect(noVerdict.code).toBe('finance_review_invalid');

    const badJsonRun = randomUUID();
    await seedFinanceArtifacts(artifactStore, badJsonRun, {
      overrides: { [`model/${FINANCE_MODEL_FILENAME}`]: '{ not json' },
    });
    const badJson = await gateFailure(() => validateFinanceRun({ teamRunId: badJsonRun, artifactStore }));
    expect(badJson.code).toBe('finance_gate_invalid_json');
    expect(badJson.details.filename).toBe(FINANCE_MODEL_FILENAME);
  });

  it('keeps two team instances in isolated artifact namespaces', async () => {
    const runA = randomUUID();
    const runB = randomUUID();
    await seedFinanceArtifacts(artifactStore, runA);
    await seedFinanceArtifacts(artifactStore, runB);

    const validationA = await validateFinanceRun({ teamRunId: runA, artifactStore });
    const validationB = await validateFinanceRun({ teamRunId: runB, artifactStore });
    expect(validationA.teamRunId).toBe(runA);
    expect(validationB.teamRunId).toBe(runB);
    expect(artifactStore.paths.run(runA)).not.toBe(artifactStore.paths.run(runB));
    expect(validationA.artifact.contentHash).not.toBe(validationB.artifact.contentHash);
    expect(validationA.sourceRefs).not.toEqual(validationB.sourceRefs);
  });
});
