// Typed client for the workspace workflow registry.
//
// The server (`packages/web/server/lib/agent-workspace/workflows-routes.js`)
// owns stage-graph validation, fan-out limits and immutable snapshots. This
// client parses the record it answers so the Manage → Workflows page edits the
// same declarative graph the controller resolves before a run.

import { z } from 'zod';

import { createAgentWorkspaceHttp, type AgentWorkspaceRequest } from './agentWorkspaceHttp';

const IdSchema = z.string().min(1);
const HashSchema = z.string().min(1);

const QualityGateSchema = z.object({
  requiredEvidence: z.array(z.string()),
  requireIndependentReview: z.boolean(),
}).passthrough();

const WorkflowStageSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  dependsOn: z.array(z.string()),
  agentDefinitionId: IdSchema.optional(),
  agentRole: z.string().optional(),
  approvalRequired: z.boolean(),
  qualityGate: QualityGateSchema.optional(),
  inputs: z.array(z.string()),
  outputs: z.array(z.string()),
  acceptance: z.array(z.string()),
  retries: z.number().int().nonnegative().optional(),
  timeoutSeconds: z.number().int().positive().optional(),
}).passthrough();

const WorkspaceWorkflowSchema = z.object({
  version: z.literal(1),
  id: IdSchema,
  name: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().optional(),
  definitionVersion: z.number().int().positive(),
  scope: z.enum(['builtin', 'organization', 'personal', 'project']),
  lifecycle: z.enum(['draft', 'active', 'disabled', 'archived']),
  stages: z.array(WorkflowStageSchema),
  maxFanOut: z.number().int().positive(),
  createdAt: z.number(),
  updatedAt: z.number(),
  currentSnapshotId: IdSchema,
  currentSnapshotHash: HashSchema,
}).passthrough();

const WorkspaceWorkflowSnapshotSummarySchema = z.object({
  snapshotId: IdSchema,
  snapshotHash: HashSchema,
  capturedAt: z.number(),
  definitionVersion: z.number().int().positive(),
  name: z.string().min(1),
  lifecycle: z.enum(['draft', 'active', 'disabled', 'archived']),
}).passthrough();

const WorkflowListSchema = z.object({ workflows: z.array(WorkspaceWorkflowSchema) }).passthrough();
const WorkflowSchema = z.object({ workflow: WorkspaceWorkflowSchema }).passthrough();
const SnapshotListSchema = z.object({
  workflow: WorkspaceWorkflowSchema,
  snapshots: z.array(WorkspaceWorkflowSnapshotSummarySchema),
}).passthrough();

export type WorkspaceWorkflow = z.infer<typeof WorkspaceWorkflowSchema>;
export type WorkspaceWorkflowSnapshotSummary = z.infer<typeof WorkspaceWorkflowSnapshotSummarySchema>;

export interface WorkspaceWorkflowStageInput {
  id: string;
  name: string;
  description?: string;
  dependsOn: string[];
  agentDefinitionId?: string;
  agentRole?: string;
  approvalRequired: boolean;
  inputs: string[];
  outputs: string[];
  acceptance: string[];
}

export interface WorkspaceWorkflowCreateInput {
  name: string;
  displayName: string;
  description?: string;
  scope: 'personal' | 'project';
  stages: WorkspaceWorkflowStageInput[];
  maxFanOut?: number;
}

export interface WorkspaceWorkflowUpdateInput {
  displayName?: string;
  description?: string;
  stages?: WorkspaceWorkflowStageInput[];
  maxFanOut?: number;
}

interface WorkspaceWorkflowRequestOptions {
  directory?: string | null;
}

export interface WorkspaceWorkflowClient {
  list(options?: WorkspaceWorkflowRequestOptions): Promise<WorkspaceWorkflow[]>;
  get(idOrName: string, options?: WorkspaceWorkflowRequestOptions): Promise<WorkspaceWorkflow>;
  create(input: WorkspaceWorkflowCreateInput, options?: WorkspaceWorkflowRequestOptions): Promise<WorkspaceWorkflow>;
  update(idOrName: string, input: WorkspaceWorkflowUpdateInput, options?: WorkspaceWorkflowRequestOptions): Promise<WorkspaceWorkflow>;
  clone(idOrName: string, input: { name?: string; displayName?: string; scope: 'personal' | 'project' }, options?: WorkspaceWorkflowRequestOptions): Promise<WorkspaceWorkflow>;
  archive(idOrName: string, options?: WorkspaceWorkflowRequestOptions): Promise<WorkspaceWorkflow>;
  snapshots(idOrName: string, options?: WorkspaceWorkflowRequestOptions): Promise<{ workflow: WorkspaceWorkflow; snapshots: WorkspaceWorkflowSnapshotSummary[] }>;
}

interface CreateWorkspaceWorkflowClientOptions {
  request?: AgentWorkspaceRequest;
}

export const createWorkspaceWorkflowClient = ({
  request,
}: CreateWorkspaceWorkflowClientOptions = {}): WorkspaceWorkflowClient => {
  const http = createAgentWorkspaceHttp({ request, label: 'Workspace workflow' });
  const base = '/api/agent-workspace/workflows';
  const path = (idOrName: string): string => `${base}/${encodeURIComponent(idOrName)}`;

  return {
    list: async (options) => {
      const payload = await http.get(base, WorkflowListSchema, options);
      return payload.workflows;
    },
    get: async (idOrName, options) => {
      const payload = await http.get(path(idOrName), WorkflowSchema, options);
      return payload.workflow;
    },
    create: async (input, options) => {
      const payload = await http.send(base, 'POST', JSON.stringify(input), WorkflowSchema, options);
      return payload.workflow;
    },
    update: async (idOrName, input, options) => {
      const payload = await http.send(path(idOrName), 'PATCH', JSON.stringify(input), WorkflowSchema, options);
      return payload.workflow;
    },
    clone: async (idOrName, input, options) => {
      const payload = await http.send(`${path(idOrName)}/clone`, 'POST', JSON.stringify(input), WorkflowSchema, options);
      return payload.workflow;
    },
    archive: async (idOrName, options) => {
      const payload = await http.send(`${path(idOrName)}/archive`, 'POST', '{}', WorkflowSchema, options);
      return payload.workflow;
    },
    snapshots: (idOrName, options) => http.get(`${path(idOrName)}/snapshots`, SnapshotListSchema, options),
  };
};

export const workspaceWorkflowClient = createWorkspaceWorkflowClient();
