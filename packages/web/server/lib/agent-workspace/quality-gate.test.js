import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ensureBaseDirs } from '../../../../omo-engine/team-core/src/team-registry/paths.ts';
import { createRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { TeamSpecSchema } from '../../../../omo-engine/team-core/src/types.ts';
import { loadWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import { createWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { GATE_REVIEWER_AGENT } from '../../../../omo-engine/senpi-task/src/agents/builtin/gate-reviewer.ts';
import { createFileEvidenceStore } from '../../../../omo-engine/senpi-task/src/verification/evidence-store.ts';
import { createOrdinaryVerificationCapture } from '../../../../omo-engine/senpi-task/src/verification/ordinary-capture.ts';
import { createArtifactStore } from './artifacts.js';
import {
  FINANCE_ASSUMPTIONS_FILENAME,
  FINANCE_MODEL_FILENAME,
  FINANCE_REVIEW_FILENAME,
  FINANCE_SOURCE_FILENAME,
  FINANCE_VALIDATION_FILENAME,
} from './finance-gate.js';
import { FINANCE_DELIVERABLES } from './finance-pack.js';
import {
  declareWorkspaceBaseline,
  integrateWorkspaceChanges,
  prepareWorkspaceIsolation,
} from './isolation.js';
import { evaluateWorkspaceQualityGate, QUALITY_GATE_FINDING_KIND } from './quality-gate.js';

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const WORKER = 'coder';
const EXECUTOR_INSTANCE = 'coder';
const REVIEWER_INSTANCE = 'reviewer';
const EPOCH = 1;
const NOW = 1_800_000_000_000;
const TASK_ID = 'workspace-task';
const CRITERION = 'the integrated candidate passes the required check';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Alcode Test',
  GIT_AUTHOR_EMAIL: 'test@alcode.local',
  GIT_COMMITTER_NAME: 'Alcode Test',
  GIT_COMMITTER_EMAIL: 'test@alcode.local',
};

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();
}

function financeSourceData() {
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

function financeAssumptions() {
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

function financeModel(declaredNetIncome = [105, 126]) {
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
      { id: 'net_income', values: declaredNetIncome, basis: 'actual' },
      { id: 'gross_margin', values: [0.4, 0.4], basis: 'actual' },
      { id: 'forecast_revenue', values: [1100, 1320], basis: 'forecast' },
    ],
  };
}

let root;
let repo;
let homeDir;
let config;
let artifactStore;
let evidenceRoot;
let candidate;
let candidateId;
let revision;
let verification;

async function seedRun() {
  const spec = TeamSpecSchema.parse({
    name: 'quality-team',
    leadAgentId: 'lead',
    members: [
      { kind: 'subagent_type', name: 'lead', subagent_type: 'lead' },
      { kind: 'subagent_type', name: WORKER, subagent_type: WORKER },
      { kind: 'subagent_type', name: REVIEWER_INSTANCE, subagent_type: 'reviewer' },
    ],
  });
  await createRuntimeState(spec, 'ses_lead', 'user', config, RUN_ID);
  await createWorkspaceMetadata(RUN_ID, {
    goal: { objective: 'ship a gated candidate', strategy: 'workspace' },
  }, config);
}

async function integrateWorker() {
  await declareWorkspaceBaseline({
    teamRunId: RUN_ID,
    config,
    workspaceDirectory: repo,
  });
  const prepared = await prepareWorkspaceIsolation({
    teamRunId: RUN_ID,
    config,
    workspaceDirectory: repo,
    workers: [{ name: WORKER }],
    homeDir,
    preferred: 'rcopy',
  });
  await mkdir(path.join(prepared.workers[0].worktreePath, 'src'), { recursive: true });
  await writeFile(path.join(prepared.workers[0].worktreePath, 'src', 'feature.txt'), 'feature from the worker\n');
  const integrated = await integrateWorkspaceChanges({
    teamRunId: RUN_ID,
    config,
    homeDir,
    preferred: 'rcopy',
  });
  expect(integrated.status).toBe('ready');
  const record = await loadWorkspaceRecord(RUN_ID, 'integration_candidate', integrated.candidateId, config);
  return { record, revision: integrated.revision, candidateId: integrated.candidateId };
}

async function seedEvidence() {
  const check = {
    checkId: 'workspace-check',
    category: 'unit',
    command: ['node', '-e', 'process.exit(0)'],
    timeoutMs: 20_000,
    criteria: [CRITERION],
  };
  const catalogue = {
    status: 'configured',
    checks: [{
      check,
      provenance: {
        source: 'config',
        location: '.alcode/verification.json#checks.workspace-check',
        reason: 'declared for the quality gate test',
      },
    }],
  };
  const store = createFileEvidenceStore(evidenceRoot);
  const capture = createOrdinaryVerificationCapture({
    store,
    projectDir: candidate.worktreePath,
    currentRevision: () => revision,
  });
  await capture.capture({
    binding: { taskId: TASK_ID, sessionId: 'ses_lead', epoch: EPOCH },
    changedFiles: ['src/feature.txt'],
    available: [check],
    required: [check],
  });
  verification = {
    taskId: TASK_ID,
    catalogue,
    evidenceRoot,
    epoch: EPOCH,
    requirements: [check],
  };
}

async function seedFinance({ netIncome } = {}) {
  const deliverables = FINANCE_DELIVERABLES.filter(
    (deliverable) => deliverable.filename !== FINANCE_VALIDATION_FILENAME,
  );
  for (const deliverable of deliverables) {
    let content;
    if (deliverable.filename === FINANCE_SOURCE_FILENAME) content = JSON.stringify(financeSourceData(), null, 2);
    else if (deliverable.filename === FINANCE_ASSUMPTIONS_FILENAME) content = JSON.stringify(financeAssumptions(), null, 2);
    else if (deliverable.filename === FINANCE_MODEL_FILENAME) content = JSON.stringify(financeModel(netIncome), null, 2);
    else if (deliverable.filename === FINANCE_REVIEW_FILENAME) {
      content = '# Finance review\n\nVERDICT: APPROVE\n';
    } else if (deliverable.filename === 'forecast.json') {
      content = JSON.stringify({ basis: 'forecast', note: 'Forecast cashflow; not an actual.' }, null, 2);
    } else {
      content = `# ${deliverable.taskId}/${deliverable.filename}\n`;
    }
    await artifactStore.write({
      teamRunId: RUN_ID,
      taskId: deliverable.taskId,
      filename: deliverable.filename,
      content,
      mediaType: deliverable.filename.endsWith('.json') ? 'application/json' : 'text/markdown',
    });
  }
}

async function seedArtifact(content) {
  return artifactStore.write({
    teamRunId: RUN_ID,
    taskId: TASK_ID,
    filename: 'report.md',
    content,
    mediaType: 'text/markdown',
  });
}

function evidenceRecord(overrides = {}) {
  return {
    evidenceId: 'evidence-unit',
    kind: 'test',
    labels: ['test'],
    status: 'passed',
    capturedBy: 'host',
    revision,
    criteria: [CRITERION],
    artifactRefs: [],
    ...overrides,
  };
}

function review(overrides = {}) {
  return {
    agentName: GATE_REVIEWER_AGENT.name,
    instanceId: REVIEWER_INSTANCE,
    result: 'pass',
    revision,
    candidateId,
    ...overrides,
  };
}

function gateInput(overrides = {}) {
  return {
    teamRunId: RUN_ID,
    config,
    integrationCandidateId: candidateId,
    verification,
    acceptanceCriteria: [CRITERION],
    evidence: [evidenceRecord()],
    requiredEvidence: ['test'],
    executorInstanceIds: [EXECUTOR_INSTANCE],
    review: review(),
    artifactStore,
    now: () => NOW,
    ...overrides,
  };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-quality-gate-'));
  repo = path.join(root, 'repo');
  homeDir = path.join(root, 'home');
  evidenceRoot = path.join(root, 'state', 'verifications');
  await mkdir(repo, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(path.join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['config', 'core.eol', 'lf']);
  await writeFile(path.join(repo, 'tracked.txt'), 'base\n');
  await writeFile(path.join(repo, 'src', 'shared.txt'), 'line one\nline two\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'initial']);

  config = resolveTeamRuntimeConfig(path.join(root, 'state'), {
    maxMembers: 4,
    maxParallelMembers: 2,
    maxWallClockMinutes: 10,
  }).config;
  await ensureBaseDirs(config.base_dir);
  await seedRun();
  const integrated = await integrateWorker();
  candidate = integrated.record.content;
  candidateId = integrated.candidateId;
  revision = integrated.revision;
  artifactStore = createArtifactStore({ dataDir: path.join(root, 'artifacts'), now: () => NOW });
  await seedEvidence();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspace quality gate', () => {
  it('passes the integrated candidate with fresh evidence and finance checks', async () => {
    await seedFinance();
    const artifact = await seedArtifact('report body\n');

    const result = await evaluateWorkspaceQualityGate(gateInput({
      requiredEvidence: ['test', 'finance'],
      evidence: [evidenceRecord({ artifactRefs: [{ artifactId: artifact.artifactId, contentHash: artifact.contentHash }] })],
      artifactStore,
    }));

    expect(result.verdict).toEqual({ verification: 'verified' });
    expect(result.candidateId).toBe(candidateId);
    expect(result.revision).toBe(revision);
    expect(result.criteria).toEqual([{ criterion: CRITERION, coveredBy: ['evidence-unit'] }]);
    expect(result.finance).toMatchObject({ label: 'forecast', checks: expect.any(Number) });
  });

  it('fails when the integrated candidate changes after the evidence was captured', async () => {
    await writeFile(path.join(candidate.worktreePath, 'src', 'feature.txt'), 'edited after the evidence\n');

    const result = await evaluateWorkspaceQualityGate(gateInput());

    expect(result.verdict.verification).toBe('blocked');
    expect(result.verdict.code).toBe('verification_stale');
    expect(result.verdict.reason).toContain('tree is');
  });

  it('fails closed on missing, timed-out and crashed evidence', async () => {
    const missing = await evaluateWorkspaceQualityGate(gateInput({ evidence: [] }));
    expect(missing.verdict).toMatchObject({
      verification: 'blocked',
      code: 'verification_evidence_missing',
    });

    for (const status of ['timed_out', 'crashed']) {
      const blocked = await evaluateWorkspaceQualityGate(gateInput({
        evidence: [evidenceRecord({ status })],
      }));
      expect(blocked.verdict).toMatchObject({
        verification: 'blocked',
        code: 'verification_failed',
      });
    }
  });

  it('rejects worker-only evidence', async () => {
    const result = await evaluateWorkspaceQualityGate(gateInput({
      evidence: [evidenceRecord({ capturedBy: 'worker' })],
    }));

    expect(result.verdict.verification).toBe('blocked');
    expect(result.verdict.code).toBe('verification_evidence_malformed');
    expect(result.verdict.reason).toContain('worker-authored evidence');
  });

  it('fails closed on reviewer reject, timeout and crash', async () => {
    const rejected = await evaluateWorkspaceQualityGate(gateInput({ review: review({ result: 'reject' }) }));
    expect(rejected.verdict).toMatchObject({ verification: 'blocked', code: 'verification_failed' });

    for (const result of ['timeout', 'timed_out', 'crash', 'crashed', 'missing']) {
      const blocked = await evaluateWorkspaceQualityGate(gateInput({ review: review({ result }) }));
      expect(blocked.verdict).toMatchObject({
        verification: 'blocked',
        code: 'verification_evidence_missing',
      });
    }
  });

  it('creates a follow-up task for a blocking finding', async () => {
    const result = await evaluateWorkspaceQualityGate(gateInput({
      requiredEvidence: [],
      evidence: [evidenceRecord({ capturedBy: 'worker' })],
    }));

    expect(result.verdict.verification).toBe('blocked');
    expect(result.followUpTaskIds).toHaveLength(1);
    const tasks = await listTeamTasks({ teamRunId: RUN_ID, config });
    const followUp = tasks.find((task) => task.id === result.followUpTaskIds[0]);
    expect(followUp).toMatchObject({
      status: 'pending',
      metadata: {
        kind: QUALITY_GATE_FINDING_KIND,
        candidateId,
        code: 'verification_evidence_malformed',
        criterion: CRITERION,
      },
    });
  });

  it('returns the same follow-up task when the same finding is evaluated again', async () => {
    const input = gateInput({
      requiredEvidence: [],
      evidence: [evidenceRecord({ capturedBy: 'worker' })],
    });

    const first = await evaluateWorkspaceQualityGate(input);
    const second = await evaluateWorkspaceQualityGate(input);

    expect(first.verdict.verification).toBe('blocked');
    expect(second.verdict).toMatchObject({ verification: 'blocked', code: 'verification_evidence_malformed' });
    expect(second.followUpTaskIds).toEqual(first.followUpTaskIds);
    expect(second.followUpTaskIds).toHaveLength(1);
    const tasks = await listTeamTasks({ teamRunId: RUN_ID, config });
    expect(tasks.filter((task) => task.metadata?.kind === QUALITY_GATE_FINDING_KIND)).toHaveLength(1);
  });

  it('does not accept an executor self-report or an executor review', async () => {
    const agentReport = await evaluateWorkspaceQualityGate(gateInput({
      evidence: [evidenceRecord({ capturedBy: 'agent' })],
    }));
    expect(agentReport.verdict).toMatchObject({
      verification: 'blocked',
      code: 'verification_evidence_malformed',
    });

    const executorReview = await evaluateWorkspaceQualityGate(gateInput({
      review: review({ instanceId: EXECUTOR_INSTANCE }),
    }));
    expect(executorReview.verdict).toMatchObject({
      verification: 'blocked',
      code: 'verification_evidence_malformed',
    });
    expect(executorReview.verdict.reason).toContain('cannot approve its own work');
  });

  it('fails an artifact hash mismatch', async () => {
    const artifact = await seedArtifact('the real body\n');
    const result = await evaluateWorkspaceQualityGate(gateInput({
      artifacts: [{ artifactId: artifact.artifactId, contentHash: sha256('a different body') }],
    }));

    expect(result.verdict.verification).toBe('blocked');
    expect(result.verdict.code).toBe('verification_evidence_malformed');
    expect(result.verdict.reason).toContain('does not match its recorded content hash');
  });

  it('fails a finance calculation mismatch', async () => {
    await seedFinance({ netIncome: [999, 999] });
    const result = await evaluateWorkspaceQualityGate(gateInput({
      requiredEvidence: ['test', 'finance'],
    }));

    expect(result.verdict.verification).toBe('blocked');
    expect(result.verdict.code).toBe('verification_failed');
    expect(result.verdict.reason).toContain('finance_gate_failed');
  });

  it('refuses an unintegrated candidate', async () => {
    const result = await evaluateWorkspaceQualityGate(gateInput({
      integrationCandidateId: 'candidate-from-a-worker-checkout',
    }));

    expect(result.verdict.verification).toBe('blocked');
    expect(result.verdict.code).toBe('verification_provenance_unknown');
    expect(result.verdict.reason).toContain('was written by the canonical integration step');
  });

  it('refuses an older candidate after the run integrates a newer one', async () => {
    const prepared = await prepareWorkspaceIsolation({
      teamRunId: RUN_ID,
      config,
      workspaceDirectory: repo,
      workers: [{ name: WORKER }],
      homeDir,
      preferred: 'rcopy',
    });
    await writeFile(path.join(prepared.workers[0].worktreePath, 'src', 'feature.txt'), 'second integrated change\n');
    const newer = await integrateWorkspaceChanges({
      teamRunId: RUN_ID,
      config,
      homeDir,
      preferred: 'rcopy',
    });
    expect(newer.candidateId).not.toBe(candidateId);

    const result = await evaluateWorkspaceQualityGate(gateInput());

    expect(result.verdict.verification).toBe('blocked');
    expect(result.verdict.code).toBe('verification_provenance_unknown');
    expect(result.verdict.reason).toContain('not the run\'s current canonical candidate');
  });
});
