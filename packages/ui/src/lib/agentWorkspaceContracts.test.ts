import { describe, expect, test } from 'bun:test';

import type {
  AgentActorKind,
  AgentDefinition,
  AgentDefinitionScope,
  AgentDefinitionSnapshot,
  AgentInstance,
  Approval,
  Artifact,
  ArtifactCalculation,
  ArtifactProvenance,
  Baseline,
  DefinitionLifecycle,
  Evidence,
  EvidenceArtifactRef,
  IntegrationCandidate,
  IntegrationConflict,
  IntegrationPatch,
  KnowledgeRef,
  Message,
  MessageKind,
  MessageReference,
  ModelBinding,
  ModelFallback,
  ModelParameters,
  ModelResolution,
  ModelResolutionProvenance,
  NestedBaseline,
  OutputContract,
  OutputContractArtifact,
  Precedence,
  PrecedenceLayer,
  SkillRef,
  Task,
  TaskStatus,
  TaskWorkspaceMetadata,
  TeamDefinition,
  TeamDefinitionQualityPolicy,
  TeamMember,
  WorkflowDefinition,
  WorkflowQualityGate,
  WorkflowStage,
  WorkspaceActor,
  WorkspaceActorKind,
  WorkspaceCaps,
  WorkspaceRun,
  WorkspaceRunDefinitionRef,
  WorkspaceRunModel,
} from './agentWorkspaceContracts';

const HASH = 'a'.repeat(64);
const RUN_ID = '11111111-1111-4111-8111-111111111111';
const NOW = 1_800_000_000_000;

const outputContract = {
  format: 'markdown',
  requiredSections: [],
  requiredArtifacts: [],
  acceptanceCriteria: [],
} satisfies AgentDefinition['outputContract'];

const definition = {
  version: 1,
  id: 'agent-impl',
  agentName: 'implementer',
  displayName: 'Implementer',
  scope: 'builtin',
  lifecycle: 'active',
  definitionVersion: 1,
  currentSnapshotId: 'snap-agent-impl-1',
  currentSnapshotHash: HASH,
  tags: [],
  domains: ['software'],
  outputContract,
  evaluationStatus: 'unrated',
  createdAt: NOW,
  updatedAt: NOW,
} satisfies AgentDefinition;

const snapshot = {
  version: 1,
  snapshotId: 'snap-agent-impl-1',
  definitionId: definition.id,
  definitionVersion: definition.definitionVersion,
  agentName: definition.agentName,
  immutable: true,
  capturedAt: NOW,
  instructions: 'Implement and prove it.',
  model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' },
  parameters: {},
  resolution: { model: 'anthropic/claude-sonnet-4-5', provenance: 'override' },
  fallback: { policy: 'none', entries: [] },
  skills: [],
  knowledge: [],
  outputContract,
  tags: [],
  domains: ['software'],
  precedence: { order: ['agent', 'builtin'], effectiveLayer: 'agent' },
  sourceConfigHash: HASH,
  contentHash: HASH,
} satisfies AgentDefinitionSnapshot;

const instance = {
  version: 1,
  instanceId: 'instance-impl-1',
  teamRunId: RUN_ID,
  definitionId: definition.id,
  definitionVersion: definition.definitionVersion,
  definitionSnapshotId: snapshot.snapshotId,
  definitionSnapshotHash: snapshot.contentHash,
  agentName: definition.agentName,
  actorKind: 'specialist',
  model: snapshot.model,
  resolution: snapshot.resolution,
  status: 'running',
  createdAt: NOW,
  updatedAt: NOW,
} satisfies AgentInstance;

const run = {
  version: 1,
  teamRunId: RUN_ID,
  goal: { objective: 'Ship the contracts.', strategy: 'workspace' },
  status: 'running',
  team: { definitionId: 'team-software', definitionVersion: 1 },
  workflow: { definitionId: 'workflow-software', definitionVersion: 1 },
  definitions: [{
    definitionId: definition.id,
    definitionVersion: definition.definitionVersion,
    snapshotId: snapshot.snapshotId,
    snapshotHash: snapshot.contentHash,
    agentName: definition.agentName,
  }],
  models: [{
    instanceKey: 'implementer',
    agentDefinitionId: definition.id,
    providerID: snapshot.model.providerID,
    modelID: snapshot.model.modelID,
    provenance: 'override',
  }],
  caps: {},
  artifactIds: [],
  evidenceIds: [],
  approvalIds: [],
  createdAt: NOW,
  updatedAt: NOW,
} satisfies WorkspaceRun;

// Compile-time guards. These must stay error-free only while the UI contract
// keeps rejecting a parallel permission model and a mutable snapshot reference.
type ForbiddenDefinitionKey =
  | 'permissions'
  | 'allowedTools'
  | 'toolAllowlist'
  | 'mcpServers'
  | 'system'
  | 'prompt'
  | 'model';
type DefinitionHasNoToolAllowlist = ForbiddenDefinitionKey extends keyof AgentDefinition ? never : true;
const definitionHasNoToolAllowlist: DefinitionHasNoToolAllowlist = true;

const instanceWithoutSnapshotHash: AgentInstance = {
  ...instance,
  // @ts-expect-error AgentInstance requires the immutable snapshot hash.
  definitionSnapshotHash: undefined,
};
const runWithoutSnapshotHash: WorkspaceRun = {
  ...run,
  definitions: [{
    ...run.definitions[0],
    // @ts-expect-error WorkspaceRun references snapshots by id and content hash.
    snapshotHash: undefined,
  }],
};

void definitionHasNoToolAllowlist;
void instanceWithoutSnapshotHash;
void runWithoutSnapshotHash;

// Every mirrored export is referenced here so the mirror cannot rot unnoticed
// and the UI test proves the whole type surface still compiles.
type ContractSurface = {
  agentDefinition: AgentDefinition;
  agentDefinitionScope: AgentDefinitionScope;
  definitionLifecycle: DefinitionLifecycle;
  modelResolutionProvenance: ModelResolutionProvenance;
  modelBinding: ModelBinding;
  modelParameters: ModelParameters;
  modelResolution: ModelResolution;
  modelFallback: ModelFallback;
  skillRef: SkillRef;
  knowledgeRef: KnowledgeRef;
  outputContractArtifact: OutputContractArtifact;
  outputContract: OutputContract;
  precedenceLayer: PrecedenceLayer;
  precedence: Precedence;
  workspaceCaps: WorkspaceCaps;
  agentDefinitionSnapshot: AgentDefinitionSnapshot;
  agentActorKind: AgentActorKind;
  agentInstance: AgentInstance;
  workspaceActorKind: WorkspaceActorKind;
  workspaceActor: WorkspaceActor;
  teamMember: TeamMember;
  teamDefinitionQualityPolicy: TeamDefinitionQualityPolicy;
  teamDefinition: TeamDefinition;
  workflowStage: WorkflowStage;
  workflowQualityGate: WorkflowQualityGate;
  workflowDefinition: WorkflowDefinition;
  workspaceRunDefinitionRef: WorkspaceRunDefinitionRef;
  workspaceRunModel: WorkspaceRunModel;
  workspaceRun: WorkspaceRun;
  taskStatus: TaskStatus;
  taskWorkspaceMetadata: TaskWorkspaceMetadata;
  task: Task;
  messageKind: MessageKind;
  messageReference: MessageReference;
  message: Message;
  artifactCalculation: ArtifactCalculation;
  artifactProvenance: ArtifactProvenance;
  artifact: Artifact;
  evidenceArtifactRef: EvidenceArtifactRef;
  evidence: Evidence;
  approval: Approval;
  nestedBaseline: NestedBaseline;
  baseline: Baseline;
  integrationPatch: IntegrationPatch;
  integrationConflict: IntegrationConflict;
  integrationCandidate: IntegrationCandidate;
};

const contractSurfaceKeys: Array<keyof ContractSurface> = [
  'agentDefinition',
  'agentDefinitionScope',
  'definitionLifecycle',
  'modelResolutionProvenance',
  'modelBinding',
  'modelParameters',
  'modelResolution',
  'modelFallback',
  'skillRef',
  'knowledgeRef',
  'outputContractArtifact',
  'outputContract',
  'precedenceLayer',
  'precedence',
  'workspaceCaps',
  'agentDefinitionSnapshot',
  'agentActorKind',
  'agentInstance',
  'workspaceActorKind',
  'workspaceActor',
  'teamMember',
  'teamDefinitionQualityPolicy',
  'teamDefinition',
  'workflowStage',
  'workflowQualityGate',
  'workflowDefinition',
  'workspaceRunDefinitionRef',
  'workspaceRunModel',
  'workspaceRun',
  'taskStatus',
  'taskWorkspaceMetadata',
  'task',
  'messageKind',
  'messageReference',
  'message',
  'artifactCalculation',
  'artifactProvenance',
  'artifact',
  'evidenceArtifactRef',
  'evidence',
  'approval',
  'nestedBaseline',
  'baseline',
  'integrationPatch',
  'integrationConflict',
  'integrationCandidate',
];

describe('agent workspace UI contracts', () => {
  test('mirror the whole server contract surface', () => {
    expect(contractSurfaceKeys).toHaveLength(46);
  });

  test('mirror the immutable snapshot reference in a run', () => {
    expect(run.definitions[0]).toEqual({
      definitionId: definition.id,
      definitionVersion: 1,
      snapshotId: snapshot.snapshotId,
      snapshotHash: snapshot.contentHash,
      agentName: definition.agentName,
    });
    expect(instance.definitionSnapshotHash).toBe(snapshot.contentHash);
  });
});
