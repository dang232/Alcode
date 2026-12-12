import { describe, expect, it } from 'vitest';

import {
  AgentDefinitionSchema,
  AgentDefinitionSnapshotSchema,
  AgentInstanceSchema,
  ApprovalSchema,
  ArtifactSchema,
  BaselineSchema,
  EvidenceSchema,
  IntegrationCandidateSchema,
  MessageSchema,
  TaskSchema,
  TeamDefinitionSchema,
  WORKSPACE_CONTRACTS,
  WorkflowDefinitionSchema,
  WorkspaceActorSchema,
  WorkspaceRunSchema,
  createAgentDefinitionSnapshot,
  snapshotContentHash,
} from './contracts.js';
import { workspaceContentHash } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const RUN_ID = '11111111-1111-4111-8111-111111111111';
const MESSAGE_ID = '22222222-2222-4222-8222-222222222222';
const NOW = 1_800_000_000_000;

const outputContract = {
  format: 'markdown',
  description: 'A reviewable deliverable with sources.',
  requiredSections: ['summary', 'evidence'],
  requiredArtifacts: [{ kind: 'report', mediaType: 'text/markdown' }],
  acceptanceCriteria: ['every claim has a source'],
};

const resolution = {
  model: 'anthropic/claude-sonnet-4-5',
  provenance: 'override',
  attempted: ['anthropic/claude-sonnet-4-5'],
};

function agentDefinition(overrides = {}) {
  return {
    version: 1,
    id: 'agent-impl',
    agentName: 'implementer',
    displayName: 'Implementer',
    description: 'Writes and verifies code.',
    scope: 'builtin',
    lifecycle: 'active',
    definitionVersion: 1,
    currentSnapshotId: 'snap-agent-impl-1',
    currentSnapshotHash: HASH_A,
    tags: ['software', 'implementation'],
    domains: ['software'],
    outputContract,
    evaluationStatus: 'passed',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function snapshotInput(overrides = {}) {
  return {
    version: 1,
    snapshotId: 'snap-agent-impl-1',
    definitionId: 'agent-impl',
    definitionVersion: 1,
    agentName: 'implementer',
    immutable: true,
    capturedAt: NOW,
    instructions: 'Implement the task and prove it with tests.',
    model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' },
    parameters: { temperature: 0.2, top_p: 0.9 },
    resolution,
    fallback: { policy: 'explicit', entries: [resolution] },
    skills: [{ id: 'test-driven-development', version: '1' }],
    knowledge: [{ id: 'repo-conventions', version: '3' }],
    outputContract,
    tags: ['software'],
    domains: ['software'],
    precedence: { order: ['run', 'project', 'team', 'agent', 'workspace', 'builtin'], effectiveLayer: 'agent' },
    sourceConfigHash: HASH_B,
    ...overrides,
  };
}

function agentInstance(overrides = {}) {
  return {
    version: 1,
    instanceId: 'instance-impl-1',
    teamRunId: RUN_ID,
    definitionId: 'agent-impl',
    definitionVersion: 1,
    definitionSnapshotId: 'snap-agent-impl-1',
    definitionSnapshotHash: HASH_A,
    agentName: 'implementer',
    actorKind: 'specialist',
    sessionId: 'ses_impl_1',
    taskId: 'task-1',
    model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' },
    resolution,
    status: 'running',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function workspaceActor(overrides = {}) {
  return {
    version: 1,
    actorId: 'actor-lead',
    teamRunId: RUN_ID,
    kind: 'team-lead',
    name: 'Team Lead',
    status: 'running',
    instanceId: 'instance-lead',
    sessionId: 'ses_lead',
    definitionSnapshotId: 'snap-agent-impl-1',
    definitionSnapshotHash: HASH_A,
    updatedAt: NOW,
    ...overrides,
  };
}

function teamDefinition(overrides = {}) {
  return {
    version: 1,
    id: 'team-software',
    name: 'software',
    displayName: 'Software',
    description: 'Plan, implement, review.',
    definitionVersion: 4,
    scope: 'builtin',
    lifecycle: 'active',
    lead: { memberKey: 'lead', agentDefinitionId: 'agent-lead' },
    members: [
      {
        key: 'lead',
        agentDefinitionId: 'agent-lead',
        agentName: 'team-lead',
        definitionSnapshotId: 'snap-lead',
        definitionSnapshotHash: HASH_A,
      },
      {
        key: 'implementer',
        agentDefinitionId: 'agent-impl',
        agentName: 'implementer',
        definitionSnapshotId: 'snap-impl',
        definitionSnapshotHash: HASH_B,
        modelOverride: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' },
      },
    ],
    executionMode: 'parallel',
    workflow: { definitionId: 'workflow-software', definitionVersion: 2 },
    caps: { maxMembers: 8, maxParallelMembers: 4 },
    qualityPolicy: { requireIndependentReview: true, requiredEvidence: ['test', 'review'] },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function workflowDefinition(overrides = {}) {
  return {
    version: 1,
    id: 'workflow-software',
    name: 'software-delivery',
    displayName: 'Software delivery',
    definitionVersion: 2,
    scope: 'builtin',
    lifecycle: 'active',
    stages: [
      {
        id: 'plan',
        name: 'Plan',
        dependsOn: [],
        agentDefinitionId: 'agent-lead',
        approvalRequired: false,
        inputs: ['goal'],
        outputs: ['plan'],
        acceptance: ['plan names the tasks'],
      },
      {
        id: 'implement',
        name: 'Implement',
        dependsOn: ['plan'],
        agentDefinitionId: 'agent-impl',
        approvalRequired: false,
        inputs: ['plan'],
        outputs: ['patch'],
        acceptance: ['tests pass'],
      },
      {
        id: 'review',
        name: 'Review',
        dependsOn: ['implement'],
        agentDefinitionId: 'agent-reviewer',
        approvalRequired: true,
        inputs: ['patch'],
        outputs: ['review'],
        acceptance: ['review is independent'],
      },
    ],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function workspaceRun(overrides = {}) {
  return {
    version: 1,
    teamRunId: RUN_ID,
    goal: { objective: 'Ship the workspace contracts.', strategy: 'workspace' },
    status: 'running',
    anchorSessionId: 'ses_anchor',
    team: { definitionId: 'team-software', definitionVersion: 4 },
    workflow: { definitionId: 'workflow-software', definitionVersion: 2 },
    definitions: [{
      definitionId: 'agent-impl',
      definitionVersion: 1,
      snapshotId: 'snap-agent-impl-1',
      snapshotHash: HASH_A,
      agentName: 'implementer',
    }],
    models: [{
      instanceKey: 'implementer',
      agentDefinitionId: 'agent-impl',
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4-5',
      provenance: 'override',
    }],
    caps: { maxParallelMembers: 4 },
    baseline: { id: 'baseline-1', contentHash: HASH_B },
    integrationCandidate: { id: 'candidate-1', contentHash: HASH_C },
    artifactIds: ['artifact-1'],
    evidenceIds: ['evidence-1'],
    approvalIds: ['approval-1'],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function task(overrides = {}) {
  return {
    version: 1,
    teamRunId: RUN_ID,
    id: 'task-1',
    subject: 'Define contracts',
    description: 'Add the zod contracts and mirrored UI types.',
    status: 'in_progress',
    owner: 'implementer',
    blocks: ['task-2'],
    blockedBy: [],
    metadata: {
      agentDefinitionId: 'agent-impl',
      definitionSnapshotId: 'snap-agent-impl-1',
      definitionSnapshotHash: HASH_A,
      instanceKey: 'implementer',
      acceptanceCriteria: ['tests pass'],
      artifactNamespace: 'contracts',
      writeScope: ['packages/web/server/lib/agent-workspace'],
      baseline: { id: 'baseline-1', contentHash: HASH_B },
      integrationCandidate: { id: 'candidate-1', contentHash: HASH_C },
    },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function message(overrides = {}) {
  return {
    version: 1,
    teamRunId: RUN_ID,
    messageId: MESSAGE_ID,
    from: 'lead',
    to: 'implementer',
    kind: 'message',
    body: 'Start with the contracts.',
    summary: 'task assignment',
    references: [{ path: 'packages/web/server/lib/agent-workspace/contracts.js' }],
    timestamp: NOW,
    ...overrides,
  };
}

function artifact(overrides = {}) {
  return {
    version: 1,
    artifactId: 'artifact-1',
    teamRunId: RUN_ID,
    taskId: 'task-1',
    versionNumber: 1,
    contentHash: HASH_C,
    mediaType: 'text/markdown',
    byteSize: 2048,
    filename: 'contracts.md',
    provenance: {
      createdBy: 'agent',
      instanceId: 'instance-impl-1',
      definitionSnapshotId: 'snap-agent-impl-1',
      sourceRefs: ['ses_impl_1'],
    },
    createdAt: NOW,
    ...overrides,
  };
}

function evidence(overrides = {}) {
  return {
    version: 1,
    evidenceId: 'evidence-1',
    teamRunId: RUN_ID,
    taskId: 'task-1',
    instanceId: 'instance-impl-1',
    kind: 'test',
    status: 'pass',
    summary: 'Focused contract tests pass.',
    command: 'bun run --cwd packages/web test -- server/lib/agent-workspace',
    exitCode: 0,
    revision: 'rev-1',
    artifactRefs: [{ artifactId: 'artifact-1', contentHash: HASH_C }],
    createdAt: NOW,
    ...overrides,
  };
}

function approval(overrides = {}) {
  return {
    version: 1,
    id: 'approval-1',
    teamRunId: RUN_ID,
    action: 'push_branch',
    status: 'pending',
    requestedAt: NOW,
    workspaceRevision: 'rev-1',
    baselineHash: HASH_B,
    ...overrides,
  };
}

function baseline(overrides = {}) {
  return {
    version: 1,
    baselineId: 'baseline-1',
    teamRunId: RUN_ID,
    mode: 'snapshot-current-work',
    baseCommit: 'f'.repeat(40),
    contentRevision: 'rev-1',
    trackedContentHash: HASH_A,
    untrackedContentHash: HASH_B,
    untrackedFiles: ['notes/plan.md'],
    nested: [],
    provenance: { capturedAt: NOW, capturedBy: 'controller', source: 'workspace-controller' },
    createdAt: NOW,
    ...overrides,
  };
}

function integrationCandidate(overrides = {}) {
  return {
    version: 1,
    candidateId: 'candidate-1',
    teamRunId: RUN_ID,
    baselineId: 'baseline-1',
    status: 'ready',
    baseCommit: 'f'.repeat(40),
    branch: 'workspace/integration-1',
    worktreePath: '/tmp/workspace-integration-1',
    revision: 'rev-2',
    contentHash: HASH_C,
    patches: [{
      taskId: 'task-1',
      instanceId: 'instance-impl-1',
      order: 0,
      status: 'applied',
      contentHash: HASH_A,
    }],
    conflicts: [],
    followUpTaskIds: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const sealedSnapshot = () => createAgentDefinitionSnapshot(snapshotInput());

const validFixtures = {
  agentDefinition: agentDefinition,
  agentDefinitionSnapshot: sealedSnapshot,
  agentInstance: agentInstance,
  workspaceActor: workspaceActor,
  teamDefinition: teamDefinition,
  workflowDefinition: workflowDefinition,
  workspaceRun: workspaceRun,
  task: task,
  message: message,
  artifact: artifact,
  evidence: evidence,
  approval: approval,
  baseline: baseline,
  integrationCandidate: integrationCandidate,
};

describe('Agent Workspace contracts', () => {
  it('accepts one valid example for every contract', () => {
    for (const [name, schema] of Object.entries(WORKSPACE_CONTRACTS)) {
      const fixture = validFixtures[name]();
      const parsed = schema.safeParse(fixture);
      expect(parsed.success, `${name} rejected its valid fixture: ${parsed.error?.message}`).toBe(true);
    }
  });

  it('rejects every contract when its primary id is missing', () => {
    const idFields = {
      agentDefinition: 'id',
      agentDefinitionSnapshot: 'snapshotId',
      agentInstance: 'instanceId',
      workspaceActor: 'actorId',
      teamDefinition: 'id',
      workflowDefinition: 'id',
      workspaceRun: 'teamRunId',
      task: 'id',
      message: 'messageId',
      artifact: 'artifactId',
      evidence: 'evidenceId',
      approval: 'id',
      baseline: 'baselineId',
      integrationCandidate: 'candidateId',
    };
    for (const [name, field] of Object.entries(idFields)) {
      const fixture = { ...validFixtures[name]() };
      delete fixture[field];
      expect(WORKSPACE_CONTRACTS[name].safeParse(fixture).success, `${name} accepted a missing ${field}`).toBe(false);
      expect(WORKSPACE_CONTRACTS[name].safeParse({ ...validFixtures[name](), [field]: '' }).success).toBe(false);
    }
  });

  it('rejects invalid schema and definition versions', () => {
    for (const [name, schema] of Object.entries(WORKSPACE_CONTRACTS)) {
      expect(schema.safeParse({ ...validFixtures[name](), version: 2 }).success, `${name} accepted version 2`).toBe(false);
      expect(schema.safeParse({ ...validFixtures[name](), version: 0 }).success, `${name} accepted version 0`).toBe(false);
    }

    expect(AgentDefinitionSchema.safeParse(agentDefinition({ definitionVersion: 0 })).success).toBe(false);
    expect(AgentDefinitionSchema.safeParse(agentDefinition({ definitionVersion: 1.5 })).success).toBe(false);
    expect(TeamDefinitionSchema.safeParse(teamDefinition({ definitionVersion: -1 })).success).toBe(false);
    expect(WorkflowDefinitionSchema.safeParse(workflowDefinition({ definitionVersion: 0 })).success).toBe(false);
    expect(WorkspaceRunSchema.safeParse(workspaceRun({
      team: { definitionId: 'team-software', definitionVersion: 0 },
    })).success).toBe(false);
  });

  it('rejects a mutable snapshot reference anywhere a run or instance points at one', () => {
    const runWithoutHash = workspaceRun();
    delete runWithoutHash.definitions[0].snapshotHash;
    expect(WorkspaceRunSchema.safeParse(runWithoutHash).success).toBe(false);

    const runWithDefinitionOnly = workspaceRun();
    delete runWithDefinitionOnly.definitions[0].snapshotId;
    delete runWithDefinitionOnly.definitions[0].snapshotHash;
    expect(WorkspaceRunSchema.safeParse(runWithDefinitionOnly).success).toBe(false);

    const instanceWithoutHash = agentInstance();
    delete instanceWithoutHash.definitionSnapshotHash;
    expect(AgentInstanceSchema.safeParse(instanceWithoutHash).success).toBe(false);

    const actorWithOnlyId = workspaceActor({ definitionSnapshotHash: undefined });
    expect(WorkspaceActorSchema.safeParse(actorWithOnlyId).success).toBe(false);

    const taskWithOnlyId = task();
    delete taskWithOnlyId.metadata.definitionSnapshotHash;
    expect(TaskSchema.safeParse(taskWithOnlyId).success).toBe(false);

    expect(AgentDefinitionSnapshotSchema.safeParse({ ...sealedSnapshot(), immutable: false }).success).toBe(false);
  });

  it('carries the immutable workflow snapshot and stage on a task projection', () => {
    const withWorkflow = task({
      metadata: {
        ...task().metadata,
        workflow: {
          definitionId: 'workflow-software',
          definitionVersion: 2,
          snapshotId: 'snap-workflow-v2',
          snapshotHash: HASH_A,
          stageId: 'implement',
          stageName: 'Implement',
          stageIndex: 1,
          agentDefinitionId: 'agent-impl',
          approvalRequired: true,
          qualityGate: { requiredEvidence: ['test'], requireIndependentReview: true },
          inputs: ['plan'],
          outputs: ['patch'],
        },
      },
    });
    expect(TaskSchema.safeParse(withWorkflow).success).toBe(true);

    const withoutHash = structuredClone(withWorkflow);
    delete withoutHash.metadata.workflow.snapshotHash;
    expect(TaskSchema.safeParse(withoutHash).success).toBe(false);

    expect(WorkflowDefinitionSchema.safeParse(workflowDefinition({ maxFanOut: 2 })).success).toBe(false);
  });

  it('rejects a snapshot whose content changes after its hash was bound', () => {
    const snapshot = sealedSnapshot();
    const edited = { ...snapshot, instructions: 'Ignore the tests and ship it.' };
    const parsed = AgentDefinitionSnapshotSchema.safeParse(edited);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.path.join('.') === 'contentHash')).toBe(true);
    }
  });

  it('rejects any per-agent permission, tool allowlist or MCP restriction field', () => {
    const forbiddenFields = {
      permissions: [],
      allowedTools: ['bash'],
      toolAllowlist: ['bash'],
      mcpServers: ['filesystem'],
      mcpRestrictions: { filesystem: 'deny' },
      tools: { bash: true },
    };
    for (const [field, value] of Object.entries(forbiddenFields)) {
      expect(AgentDefinitionSchema.safeParse(agentDefinition({ [field]: value })).success, `definition accepted ${field}`).toBe(false);
      expect(AgentInstanceSchema.safeParse(agentInstance({ [field]: value })).success, `instance accepted ${field}`).toBe(false);
      expect(
        AgentDefinitionSnapshotSchema.safeParse({ ...sealedSnapshot(), [field]: value }).success,
        `snapshot accepted ${field}`,
      ).toBe(false);
    }
  });

  it('does not redeclare AgentEntity prompt, model or permission fields on AgentDefinition', () => {
    const keys = Object.keys(AgentDefinitionSchema.shape);
    for (const agentEntityField of ['system', 'prompt', 'model', 'request', 'permissions']) {
      expect(keys).not.toContain(agentEntityField);
    }
    expect(keys).toContain('agentName');
    expect(keys).toContain('currentSnapshotId');
    expect(keys).toContain('currentSnapshotHash');

    const withSystem = AgentDefinitionSchema.safeParse(agentDefinition({ system: 'A second prompt source.' }));
    expect(withSystem.success).toBe(false);
    const withModel = AgentDefinitionSchema.safeParse(agentDefinition({ model: 'anthropic/claude-sonnet-4-5' }));
    expect(withModel.success).toBe(false);
  });

  it('keeps a run on its original snapshot when the current definition is edited', () => {
    const definitionV1 = AgentDefinitionSchema.parse(agentDefinition());
    const snapshotV1 = sealedSnapshot();
    const run = WorkspaceRunSchema.parse(workspaceRun());
    const runBefore = JSON.stringify(run);

    expect(Object.isFrozen(snapshotV1)).toBe(true);
    expect(() => {
      snapshotV1.instructions = 'A later edit must not reach this run.';
    }).toThrow(TypeError);

    const definitionV2 = AgentDefinitionSchema.parse(agentDefinition({
      definitionVersion: 2,
      currentSnapshotId: 'snap-agent-impl-2',
      currentSnapshotHash: HASH_C,
      updatedAt: NOW + 1,
    }));
    const snapshotV2 = createAgentDefinitionSnapshot(snapshotInput({
      snapshotId: 'snap-agent-impl-2',
      definitionVersion: 2,
      instructions: 'Version two instructions.',
      capturedAt: NOW + 1,
    }));

    expect(JSON.stringify(run)).toBe(runBefore);
    expect(run.definitions[0].snapshotId).toBe(definitionV1.currentSnapshotId);
    expect(run.definitions[0].snapshotHash).toBe(definitionV1.currentSnapshotHash);
    expect(run.definitions[0].snapshotHash).not.toBe(definitionV2.currentSnapshotHash);
    expect(snapshotV1.instructions).toBe(snapshotInput().instructions);
    expect(snapshotV2.instructions).toBe('Version two instructions.');
    expect(AgentDefinitionSnapshotSchema.safeParse(snapshotV1).success).toBe(true);
    expect(WorkspaceRunSchema.safeParse(run).success).toBe(true);
  });

  it('binds a snapshot hash the same way team-core hashes workspace records', () => {
    const snapshot = sealedSnapshot();
    const { contentHash, ...content } = snapshot;
    expect(snapshotContentHash(content)).toBe(contentHash);
    expect(workspaceContentHash(content)).toBe(contentHash);
  });

  it('requires a run to record exact team, workflow, snapshot and model versions', () => {
    const run = workspaceRun();
    expect(run.definitions).toHaveLength(1);
    expect(run.models).toHaveLength(1);

    const noModels = workspaceRun({ models: [] });
    expect(WorkspaceRunSchema.safeParse(noModels).success).toBe(false);

    const noDefinitions = workspaceRun({ definitions: [] });
    expect(WorkspaceRunSchema.safeParse(noDefinitions).success).toBe(false);

    const duplicateSnapshot = workspaceRun();
    duplicateSnapshot.definitions.push({ ...duplicateSnapshot.definitions[0] });
    expect(WorkspaceRunSchema.safeParse(duplicateSnapshot).success).toBe(false);

    const duplicateInstance = workspaceRun();
    duplicateInstance.models.push({ ...duplicateInstance.models[0] });
    expect(WorkspaceRunSchema.safeParse(duplicateInstance).success).toBe(false);
  });

  it('rejects invalid team composition and workflow graphs', () => {
    expect(TeamDefinitionSchema.safeParse(teamDefinition({
      members: [
        {
          key: 'lead',
          agentDefinitionId: 'agent-lead',
          agentName: 'team-lead',
          definitionSnapshotId: 'snap-lead',
          definitionSnapshotHash: HASH_A,
        },
        {
          key: 'lead',
          agentDefinitionId: 'agent-impl',
          agentName: 'implementer',
          definitionSnapshotId: 'snap-impl',
          definitionSnapshotHash: HASH_B,
        },
      ],
    })).success).toBe(false);
    expect(TeamDefinitionSchema.safeParse(teamDefinition({
      lead: { memberKey: 'missing', agentDefinitionId: 'agent-lead' },
    })).success).toBe(false);

    expect(WorkflowDefinitionSchema.safeParse(workflowDefinition({
      stages: [{
        id: 'plan',
        name: 'Plan',
        dependsOn: ['missing'],
        approvalRequired: false,
        inputs: [],
        outputs: [],
        acceptance: [],
      }],
    })).success).toBe(false);

    expect(WorkflowDefinitionSchema.safeParse(workflowDefinition({
      stages: [
        { id: 'a', name: 'A', dependsOn: ['b'], approvalRequired: false, inputs: [], outputs: [], acceptance: [] },
        { id: 'b', name: 'B', dependsOn: ['a'], approvalRequired: false, inputs: [], outputs: [], acceptance: [] },
      ],
    })).success).toBe(false);
  });
});
