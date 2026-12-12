// Shared UI types for the Agent Workspace wire contracts.
//
// These are type-only mirrors of the *parsed* server schemas in
// `packages/web/server/lib/agent-workspace/contracts.js`. The server owns zod
// validation; the UI never re-validates or re-derives a contract. Keep both
// files in lockstep when a wire shape changes.
//
// `AgentDefinition` is the current library record and joins the existing agent
// config by `agentName` — instructions/model/parameters stay in AgentEntity.
// Only `AgentDefinitionSnapshot` freezes those execution fields, and every
// instance/run points at a snapshot by id + content hash. No contract carries a
// per-agent permission, tool allowlist or MCP restriction: tools are shared by
// the Workspace environment.

export type AgentDefinitionScope = 'builtin' | 'organization' | 'personal' | 'project';

export type DefinitionLifecycle = 'draft' | 'active' | 'disabled' | 'archived';

export type ModelResolutionProvenance =
  | 'override'
  | 'category-default'
  | 'provider-fallback'
  | 'system-default';

export interface ModelBinding {
  providerID: string;
  modelID: string;
  variant?: string;
}

export interface ModelParameters {
  temperature?: number;
  top_p?: number;
  maxTokens?: number;
  reasoning?: string;
  reasoningEffort?: string;
  thinking?: {
    type: 'enabled' | 'disabled';
    budgetTokens?: number;
  };
}

export interface ModelResolution {
  model: string;
  provenance: ModelResolutionProvenance;
  variant?: string;
  attempted?: string[];
  reason?: string;
}

export interface ModelFallback {
  policy: 'none' | 'explicit';
  entries: ModelResolution[];
}

export interface SkillRef {
  id: string;
  version: string;
  source?: string;
}

export interface KnowledgeRef {
  id: string;
  version: string;
  source?: string;
}

export interface OutputContractArtifact {
  kind: string;
  mediaType?: string;
  minCount: number;
}

export interface OutputContract {
  format: 'markdown' | 'text' | 'json' | 'files' | 'structured';
  description?: string;
  requiredSections: string[];
  requiredArtifacts: OutputContractArtifact[];
  acceptanceCriteria: string[];
}

export type PrecedenceLayer = 'run' | 'project' | 'team' | 'agent' | 'workspace' | 'builtin';

export interface Precedence {
  order: PrecedenceLayer[];
  effectiveLayer: PrecedenceLayer;
}

export interface WorkspaceCaps {
  maxMembers?: number;
  maxParallelMembers?: number;
  maxMessagesPerRun?: number;
  maxWallClockMinutes?: number;
  maxMemberTurns?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  maxTasks?: number;
  maxRetries?: number;
}

export interface AgentDefinition {
  version: 1;
  id: string;
  /** Joins the existing AgentEntity config; the current prompt/model live there. */
  agentName: string;
  displayName: string;
  description?: string;
  scope: AgentDefinitionScope;
  lifecycle: DefinitionLifecycle;
  definitionVersion: number;
  currentSnapshotId: string;
  currentSnapshotHash: string;
  tags: string[];
  domains: string[];
  outputContract: OutputContract;
  evaluationStatus: 'unrated' | 'pending' | 'passed' | 'failed';
  createdAt: number;
  updatedAt: number;
}

export interface AgentDefinitionSnapshot {
  version: 1;
  snapshotId: string;
  definitionId: string;
  definitionVersion: number;
  agentName: string;
  immutable: true;
  capturedAt: number;
  instructions: string;
  model: ModelBinding;
  parameters: ModelParameters;
  resolution: ModelResolution;
  fallback: ModelFallback;
  skills: SkillRef[];
  knowledge: KnowledgeRef[];
  outputContract: OutputContract;
  tags: string[];
  domains: string[];
  precedence: Precedence;
  sourceConfigHash: string;
  contentHash: string;
}

export type AgentActorKind = 'team-lead' | 'ai-hr' | 'specialist' | 'qa-review';

export interface AgentInstance {
  version: 1;
  instanceId: string;
  teamRunId: string;
  definitionId: string;
  definitionVersion: number;
  definitionSnapshotId: string;
  definitionSnapshotHash: string;
  agentName: string;
  actorKind: AgentActorKind;
  sessionId?: string;
  taskId?: string;
  model: ModelBinding;
  resolution: ModelResolution;
  status: 'pending' | 'running' | 'idle' | 'completed' | 'failed' | 'cancelled';
  worktreePath?: string;
  createdAt: number;
  updatedAt: number;
}

export type WorkspaceActorKind =
  | AgentActorKind
  | 'controller'
  | 'factory'
  | 'watcher';

export interface WorkspaceActor {
  version: 1;
  actorId: string;
  teamRunId: string;
  kind: WorkspaceActorKind;
  name: string;
  status: 'idle' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
  instanceId?: string;
  sessionId?: string;
  definitionSnapshotId?: string;
  definitionSnapshotHash?: string;
  updatedAt: number;
}

export interface TeamMember {
  key: string;
  agentDefinitionId: string;
  role?: string;
  modelOverride?: ModelBinding;
}

export interface TeamDefinitionQualityPolicy {
  requireIndependentReview: boolean;
  requiredEvidence: string[];
}

export interface TeamDefinition {
  version: 1;
  id: string;
  name: string;
  displayName: string;
  description?: string;
  definitionVersion: number;
  scope: AgentDefinitionScope;
  lifecycle: DefinitionLifecycle;
  lead: {
    memberKey: string;
    agentDefinitionId: string;
  };
  members: TeamMember[];
  workflow: {
    definitionId: string;
    definitionVersion: number;
  };
  caps: WorkspaceCaps;
  qualityPolicy?: TeamDefinitionQualityPolicy;
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowQualityGate {
  requiredEvidence: string[];
  requireIndependentReview: boolean;
}

export interface WorkflowStage {
  id: string;
  name: string;
  description?: string;
  dependsOn: string[];
  agentDefinitionId?: string;
  agentRole?: string;
  approvalRequired: boolean;
  qualityGate?: WorkflowQualityGate;
  inputs: string[];
  outputs: string[];
  acceptance: string[];
  retries?: number;
  timeoutSeconds?: number;
}

export interface WorkflowDefinition {
  version: 1;
  id: string;
  name: string;
  displayName: string;
  description?: string;
  definitionVersion: number;
  scope: AgentDefinitionScope;
  lifecycle: DefinitionLifecycle;
  stages: WorkflowStage[];
  maxFanOut: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceRunDefinitionRef {
  definitionId: string;
  definitionVersion: number;
  snapshotId: string;
  snapshotHash: string;
  agentName: string;
}

export interface WorkspaceRunModel {
  instanceKey: string;
  agentDefinitionId: string;
  providerID: string;
  modelID: string;
  variant?: string;
  provenance: ModelResolutionProvenance;
  attempted?: string[];
}

export interface WorkspaceRun {
  version: 1;
  teamRunId: string;
  goal: {
    id?: string;
    objective: string;
    strategy: 'workspace';
  };
  status: 'planning' | 'running' | 'paused' | 'blocked' | 'completed' | 'failed' | 'cancelled';
  anchorSessionId?: string;
  team: {
    definitionId: string;
    definitionVersion: number;
  };
  workflow: {
    definitionId: string;
    definitionVersion: number;
  };
  definitions: WorkspaceRunDefinitionRef[];
  models: WorkspaceRunModel[];
  caps: WorkspaceCaps;
  baseline?: {
    id: string;
    contentHash: string;
  };
  integrationCandidate?: {
    id: string;
    contentHash: string;
  };
  artifactIds: string[];
  evidenceIds: string[];
  approvalIds: string[];
  createdAt: number;
  updatedAt: number;
}

export type TaskStatus = 'pending' | 'claimed' | 'in_progress' | 'completed' | 'deleted';

export interface TaskWorkspaceMetadata {
  agentDefinitionId?: string;
  definitionSnapshotId?: string;
  definitionSnapshotHash?: string;
  instanceKey?: string;
  acceptanceCriteria: string[];
  artifactNamespace?: string;
  writeScope: string[];
  baseline?: {
    id: string;
    contentHash: string;
  };
  integrationCandidate?: {
    id: string;
    contentHash: string;
  };
}

export interface Task {
  version: 1;
  teamRunId: string;
  id: string;
  subject: string;
  description: string;
  activeForm?: string;
  status: TaskStatus;
  owner?: string;
  blocks: string[];
  blockedBy: string[];
  metadata: TaskWorkspaceMetadata;
  createdAt: number;
  updatedAt: number;
  claimedAt?: number;
}

export type MessageKind =
  | 'message'
  | 'shutdown_request'
  | 'shutdown_approved'
  | 'shutdown_rejected'
  | 'announcement';

export interface MessageReference {
  path: string;
  description?: string;
}

export interface Message {
  version: 1;
  teamRunId: string;
  messageId: string;
  from: string;
  to: string;
  kind: MessageKind;
  body: string;
  summary?: string;
  references?: MessageReference[];
  timestamp: number;
  correlationId?: string;
  color?: string;
}

export interface ArtifactCalculation {
  inputsHash: string;
  formula: string;
  label: 'actual' | 'estimate' | 'forecast';
  validated: boolean;
}

export interface ArtifactProvenance {
  createdBy: 'agent' | 'user' | 'system';
  instanceId?: string;
  definitionSnapshotId?: string;
  sourceRefs: string[];
  calculation?: ArtifactCalculation;
}

export interface Artifact {
  version: 1;
  artifactId: string;
  teamRunId: string;
  taskId: string;
  versionNumber: number;
  contentHash: string;
  mediaType: string;
  byteSize: number;
  filename: string;
  provenance: ArtifactProvenance;
  createdAt: number;
}

export interface EvidenceArtifactRef {
  artifactId: string;
  contentHash: string;
}

export interface Evidence {
  version: 1;
  evidenceId: string;
  teamRunId: string;
  taskId?: string;
  instanceId?: string;
  kind: 'test' | 'build' | 'typecheck' | 'lint' | 'review' | 'finance' | 'artifact' | 'gate' | 'manual';
  status: 'pending' | 'pass' | 'fail' | 'blocked';
  summary: string;
  command?: string;
  exitCode?: number;
  revision?: string;
  artifactRefs: EvidenceArtifactRef[];
  createdAt: number;
}

export interface Approval {
  version: 1;
  id: string;
  teamRunId: string;
  action: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: number;
  decidedAt?: number;
  decidedBy?: string;
  reason?: string;
  workspaceRevision?: string;
  baselineHash?: string;
}

export interface NestedBaseline {
  relativePath: string;
  baseCommit: string;
  contentRevision: string;
  trackedContentHash: string;
  untrackedContentHash: string;
}

export interface Baseline {
  version: 1;
  baselineId: string;
  teamRunId: string;
  mode: 'snapshot-current-work' | 'clean-repository';
  baseCommit: string;
  contentRevision: string;
  trackedContentHash: string;
  untrackedContentHash: string;
  untrackedFiles: string[];
  nested: NestedBaseline[];
  provenance: {
    capturedAt: number;
    capturedBy: 'controller' | 'system' | 'user';
    source: string;
  };
  createdAt: number;
}

export interface IntegrationPatch {
  taskId: string;
  instanceId: string;
  order: number;
  status: 'pending' | 'applied' | 'conflict' | 'skipped';
  contentHash?: string;
}

export interface IntegrationConflict {
  taskId: string;
  paths: string[];
  followUpTaskId?: string;
}

export interface IntegrationCandidate {
  version: 1;
  candidateId: string;
  teamRunId: string;
  baselineId: string;
  status: 'pending' | 'integrating' | 'ready' | 'blocked' | 'failed';
  baseCommit: string;
  branch: string;
  worktreePath: string;
  revision: string;
  contentHash: string;
  patches: IntegrationPatch[];
  conflicts: IntegrationConflict[];
  followUpTaskIds: string[];
  createdAt: number;
  updatedAt: number;
}
