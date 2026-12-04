// Typed client for the workspace team registry.
//
// The server (`packages/web/server/lib/agent-workspace/teams-routes.js`) owns
// version transitions, member resolution and immutable snapshots. This client
// only sends the request and parses the record the route answers, so the
// Manage → Teams page reads and writes the same contract the controller uses.

import { z } from 'zod';

import {
  createAgentWorkspaceHttp,
  type AgentWorkspaceRequest,
} from './agentWorkspaceHttp';

const IdSchema = z.string().min(1);
const HashSchema = z.string().min(1);

const ModelBindingSchema = z.object({
  providerID: z.string().min(1),
  modelID: z.string().min(1),
  variant: z.string().optional(),
}).passthrough();

const WorkspaceCapsSchema = z.object({
  maxMembers: z.number().optional(),
  maxParallelMembers: z.number().optional(),
  maxMessagesPerRun: z.number().optional(),
  maxWallClockMinutes: z.number().optional(),
  maxMemberTurns: z.number().optional(),
  maxTokens: z.number().optional(),
  maxCostUsd: z.number().optional(),
  maxTasks: z.number().optional(),
  maxRetries: z.number().optional(),
}).passthrough();

const TeamMemberSchema = z.object({
  key: z.string().min(1),
  agentDefinitionId: IdSchema,
  agentName: z.string().min(1),
  definitionSnapshotId: IdSchema,
  definitionSnapshotHash: HashSchema,
  role: z.string().optional(),
  modelOverride: ModelBindingSchema.optional(),
  prompt: z.string().optional(),
}).passthrough();

const WorkflowRefSchema = z.object({
  definitionId: IdSchema,
  definitionVersion: z.number().int().positive(),
}).passthrough();

const WorkspaceTeamSchema = z.object({
  version: z.literal(1),
  id: IdSchema,
  name: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().optional(),
  definitionVersion: z.number().int().positive(),
  scope: z.enum(['builtin', 'organization', 'personal', 'project']),
  lifecycle: z.enum(['draft', 'active', 'disabled', 'archived']),
  lead: z.object({ memberKey: z.string().min(1), agentDefinitionId: IdSchema }).passthrough(),
  members: z.array(TeamMemberSchema),
  executionMode: z.enum(['parallel', 'serial']),
  workflow: WorkflowRefSchema,
  caps: WorkspaceCapsSchema,
  qualityPolicy: z.object({
    requireIndependentReview: z.boolean(),
    requiredEvidence: z.array(z.string()),
  }).passthrough().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  currentSnapshotId: IdSchema,
  currentSnapshotHash: HashSchema,
}).passthrough();

const WorkspaceTeamSnapshotSummarySchema = z.object({
  snapshotId: IdSchema,
  snapshotHash: HashSchema,
  capturedAt: z.number(),
  definitionVersion: z.number().int().positive(),
  name: z.string().min(1),
  lifecycle: z.enum(['draft', 'active', 'disabled', 'archived']),
}).passthrough();

const TeamListSchema = z.object({ teams: z.array(WorkspaceTeamSchema) }).passthrough();
const TeamSchema = z.object({ team: WorkspaceTeamSchema }).passthrough();
const SnapshotListSchema = z.object({
  team: WorkspaceTeamSchema,
  snapshots: z.array(WorkspaceTeamSnapshotSummarySchema),
}).passthrough();

export type WorkspaceTeam = z.infer<typeof WorkspaceTeamSchema>;
export type WorkspaceTeamSnapshotSummary = z.infer<typeof WorkspaceTeamSnapshotSummarySchema>;
type WorkspaceCaps = z.infer<typeof WorkspaceCapsSchema>;

export interface WorkspaceTeamMemberInput {
  key: string;
  agentDefinitionId: string;
  role?: string;
  modelOverride?: { providerID: string; modelID: string; variant?: string };
}

export interface WorkspaceTeamCreateInput {
  name: string;
  displayName: string;
  description?: string;
  scope: 'personal' | 'project';
  leadMemberKey: string;
  members: WorkspaceTeamMemberInput[];
  workflow: { definitionId: string; definitionVersion: number };
  executionMode: 'parallel' | 'serial';
  caps?: WorkspaceCaps;
}

export interface WorkspaceTeamUpdateInput {
  displayName?: string;
  description?: string;
  leadMemberKey?: string;
  members?: WorkspaceTeamMemberInput[];
  workflow?: { definitionId: string; definitionVersion: number };
  executionMode?: 'parallel' | 'serial';
  caps?: WorkspaceCaps;
}

interface WorkspaceTeamRequestOptions {
  directory?: string | null;
}

export interface WorkspaceTeamClient {
  list(options?: WorkspaceTeamRequestOptions): Promise<WorkspaceTeam[]>;
  get(idOrName: string, options?: WorkspaceTeamRequestOptions): Promise<WorkspaceTeam>;
  create(input: WorkspaceTeamCreateInput, options?: WorkspaceTeamRequestOptions): Promise<WorkspaceTeam>;
  update(idOrName: string, input: WorkspaceTeamUpdateInput, options?: WorkspaceTeamRequestOptions): Promise<WorkspaceTeam>;
  clone(idOrName: string, input: { name?: string; displayName?: string; scope: 'personal' | 'project' }, options?: WorkspaceTeamRequestOptions): Promise<WorkspaceTeam>;
  archive(idOrName: string, options?: WorkspaceTeamRequestOptions): Promise<WorkspaceTeam>;
  snapshots(idOrName: string, options?: WorkspaceTeamRequestOptions): Promise<{ team: WorkspaceTeam; snapshots: WorkspaceTeamSnapshotSummary[] }>;
}

interface CreateWorkspaceTeamClientOptions {
  request?: AgentWorkspaceRequest;
}

export const createWorkspaceTeamClient = ({
  request,
}: CreateWorkspaceTeamClientOptions = {}): WorkspaceTeamClient => {
  const http = createAgentWorkspaceHttp({ request, label: 'Workspace team' });
  const base = '/api/agent-workspace/teams';
  const path = (idOrName: string): string => `${base}/${encodeURIComponent(idOrName)}`;

  return {
    list: async (options) => {
      const payload = await http.get(base, TeamListSchema, options);
      return payload.teams;
    },
    get: async (idOrName, options) => {
      const payload = await http.get(path(idOrName), TeamSchema, options);
      return payload.team;
    },
    create: async (input, options) => {
      const payload = await http.send(base, 'POST', JSON.stringify(input), TeamSchema, options);
      return payload.team;
    },
    update: async (idOrName, input, options) => {
      const payload = await http.send(path(idOrName), 'PATCH', JSON.stringify(input), TeamSchema, options);
      return payload.team;
    },
    clone: async (idOrName, input, options) => {
      const payload = await http.send(`${path(idOrName)}/clone`, 'POST', JSON.stringify(input), TeamSchema, options);
      return payload.team;
    },
    archive: async (idOrName, options) => {
      const payload = await http.send(`${path(idOrName)}/archive`, 'POST', '{}', TeamSchema, options);
      return payload.team;
    },
    snapshots: (idOrName, options) => http.get(`${path(idOrName)}/snapshots`, SnapshotListSchema, options),
  };
};

export const workspaceTeamClient = createWorkspaceTeamClient();
