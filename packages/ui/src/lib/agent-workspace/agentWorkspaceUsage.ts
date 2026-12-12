// Typed client for the Agent Workspace usage/cap record.
//
// The server owns the accounting in
// `packages/web/server/lib/agent-workspace/usage.js`; this client only parses
// the same snapshot for the Usage page. A 404 means the server did not mount
// the route yet, and the section renders its unavailable state instead of a
// zeroed report.

import { z } from 'zod';

import { runtimeFetch, type RuntimeFetchOptions } from '@/lib/runtime-fetch';

const TokenTotalsSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  reasoning: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  total: z.number().nonnegative(),
}).strict();

const RunCapsSchema = z.object({
  maxTokens: z.number().optional(),
  maxCostUsd: z.number().optional(),
  maxTurns: z.number().optional(),
  maxToolCalls: z.number().optional(),
  maxRetries: z.number().optional(),
  maxWallClockMinutes: z.number().optional(),
  maxWorktrees: z.number().optional(),
}).strict();

const AgentCapsSchema = z.object({
  maxTokens: z.number().optional(),
  maxCostUsd: z.number().optional(),
  maxTurns: z.number().optional(),
  maxToolCalls: z.number().optional(),
  maxRetries: z.number().optional(),
  maxMinutes: z.number().optional(),
  maxWorktrees: z.number().optional(),
}).strict();

const ModelSchema = z.object({
  providerID: z.string().min(1),
  modelID: z.string().min(1),
  variant: z.string().optional(),
}).strict();

const AgentSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  kind: z.string().min(1),
  sessionIds: z.array(z.string().min(1)),
  sessions: z.number().int().nonnegative(),
  tokens: TokenTotalsSchema,
  costUsd: z.number().nonnegative(),
  costStatus: z.enum(['reported', 'partial', 'unavailable']),
  unpriced: z.boolean(),
  unpricedSessions: z.number().int().nonnegative(),
  unpricedTokens: z.number().nonnegative(),
  turns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  elapsedMs: z.number().nonnegative(),
  worktrees: z.number().int().nonnegative(),
  models: z.array(ModelSchema),
}).strict();

const SessionSchema = z.object({
  sessionID: z.string().min(1),
  agentKey: z.string().min(1),
  agent: z.string().min(1),
  role: z.string().min(1),
  kind: z.string().min(1),
  status: z.enum(['read', 'missing']),
  model: ModelSchema.nullable(),
  tokens: TokenTotalsSchema,
  costUsd: z.number().nonnegative(),
  pricing: z.enum(['reported', 'unpriced', 'unavailable']),
  turns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  startedAt: z.number().nonnegative().nullable(),
  updatedAt: z.number().nonnegative().nullable(),
  elapsedMs: z.number().nonnegative(),
  worktreePath: z.string().nullable(),
  error: z.string().optional(),
}).strict();

const ViolationSchema = z.object({
  scope: z.enum(['run', 'agent']),
  cap: z.enum(['tokens', 'cost', 'turns', 'toolCalls', 'retries', 'time', 'worktrees']),
  limit: z.number().nonnegative(),
  used: z.number().nonnegative(),
  agent: z.string().optional(),
  message: z.string().min(1),
}).strict();

const SnapshotSchema = z.object({
  version: z.literal(1),
  teamRunId: z.string().min(1),
  teamName: z.string().min(1),
  runtimeStatus: z.string().min(1),
  generatedAt: z.number().int().nonnegative(),
  anchorSessionId: z.string().min(1).nullable(),
  caps: z.object({ run: RunCapsSchema, perAgent: AgentCapsSchema }).strict(),
  totals: z.object({
    sessions: z.number().int().nonnegative(),
    agents: z.number().int().nonnegative(),
    missingSessions: z.number().int().nonnegative(),
    tokens: TokenTotalsSchema,
    costUsd: z.number().nonnegative(),
    costStatus: z.enum(['reported', 'partial', 'unavailable']),
    costIsLowerBound: z.boolean(),
    unpricedSessions: z.number().int().nonnegative(),
    unpricedTokens: z.number().nonnegative(),
    turns: z.number().int().nonnegative(),
    failedTurns: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
    retries: z.number().int().nonnegative(),
    taskRetries: z.number().int().nonnegative(),
    elapsedMs: z.number().nonnegative(),
    worktrees: z.number().int().nonnegative(),
  }).strict(),
  status: z.enum(['ok', 'exceeded']),
  reason: z.string().min(1).nullable(),
  violations: z.array(ViolationSchema),
  warnings: z.array(z.string().min(1)),
  agents: z.array(AgentSchema),
  sessions: z.array(SessionSchema),
}).strict();

const ListSchema = z.object({
  runs: z.array(SnapshotSchema),
  errors: z.array(z.object({
    teamRunId: z.string().min(1),
    code: z.string().min(1),
    message: z.string().min(1),
  }).strict()),
}).strict();

const ErrorPayloadSchema = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
});

export type WorkspaceUsageSnapshot = z.infer<typeof SnapshotSchema>;
export type WorkspaceUsageAgent = z.infer<typeof AgentSchema>;
export type WorkspaceUsageList = z.infer<typeof ListSchema>;

export type WorkspaceUsageRequest = (input: string, init?: RuntimeFetchOptions) => Promise<Response>;

export class AgentWorkspaceUsageError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.name = 'AgentWorkspaceUsageError';
    this.status = status;
    this.code = code;
  }
}

const readError = async (response: Response): Promise<{ message: string; code: string | null }> => {
  const parsed = ErrorPayloadSchema.safeParse(await response.json().catch(() => null));
  if (parsed.success) {
    return {
      message: parsed.data.error ?? `Workspace usage request failed (${response.status})`,
      code: parsed.data.code ?? null,
    };
  }
  return { message: `Workspace usage request failed (${response.status})`, code: null };
};

export interface ListWorkspaceUsageOptions {
  request?: WorkspaceUsageRequest;
  limit?: number;
}

export const listWorkspaceUsage = async (
  { request = runtimeFetch, limit }: ListWorkspaceUsageOptions = {},
): Promise<WorkspaceUsageList> => {
  const query = limit === undefined ? '' : `?limit=${encodeURIComponent(String(limit))}`;
  const response = await request(`/api/agent-workspace/usage${query}`, {
    method: 'GET',
    cache: 'no-store',
  });
  if (!response.ok) {
    const { message, code } = await readError(response);
    throw new AgentWorkspaceUsageError(message, response.status, code);
  }
  const payload = ListSchema.safeParse(await response.json().catch(() => null));
  if (!payload.success) {
    throw new AgentWorkspaceUsageError('The workspace usage response is invalid', response.status, 'invalid_response');
  }
  return payload.data;
};

export interface GetWorkspaceUsageOptions {
  request?: WorkspaceUsageRequest;
}

export const getWorkspaceUsage = async (
  teamRunId: string,
  { request = runtimeFetch }: GetWorkspaceUsageOptions = {},
): Promise<WorkspaceUsageSnapshot> => {
  const response = await request(`/api/agent-workspace/usage/${encodeURIComponent(teamRunId)}`, {
    method: 'GET',
    cache: 'no-store',
  });
  if (!response.ok) {
    const { message, code } = await readError(response);
    throw new AgentWorkspaceUsageError(message, response.status, code);
  }
  const payload = SnapshotSchema.safeParse(await response.json().catch(() => null));
  if (!payload.success) {
    throw new AgentWorkspaceUsageError('The workspace usage response is invalid', response.status, 'invalid_response');
  }
  return payload.data;
};
