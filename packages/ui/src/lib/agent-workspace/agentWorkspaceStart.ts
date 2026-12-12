// Typed client for the Agent Workspace start contract.
//
// The workspace controller owns the real start (`createWorkspaceController`
// and its `start()` method in
// `packages/web/server/lib/agent-workspace/controller.js`). No HTTP route for
// it exists yet, so this client is the single seam the composer uses: when the
// route lands it must create (or accept) the anchor session inside the same
// request and call `controller.start` with the body below. The UI never creates
// a session on its own before Start, and it never sends a chat message as a
// fallback.
//
// An unavailable route is reported as `AgentWorkspaceRequestError` with
// `status: 404`; the composer turns that into the "not available" toast.

import { z } from 'zod';

import { runtimeFetch, type RuntimeFetchOptions } from '@/lib/runtime-fetch';

export interface AgentWorkspaceTeamOption {
  id: string;
  name: string;
  displayName?: string;
}

export interface AgentWorkspaceStartInput {
  directory: string;
  goal: string;
  /** Null means Auto: the controller selects and persists the team. */
  teamId: string | null;
  /** Optional run-bind `provider/model` override; null/empty means the workspace default. */
  model?: string | null;
  /** Retry idempotency key; the same value across retries reuses the anchor. */
  intentId?: string;
}

export interface AgentWorkspaceStartResult {
  teamRunId: string;
  anchorSessionId?: string;
  status?: string;
}

export type AgentWorkspaceRequest = (input: string, init?: RuntimeFetchOptions) => Promise<Response>;

export class AgentWorkspaceRequestError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: Record<string, unknown> | null;
  readonly issues: AgentWorkspaceIssue[];

  constructor(
    message: string,
    status: number,
    code: string | null,
    details: Record<string, unknown> | null = null,
    issues: AgentWorkspaceIssue[] = [],
  ) {
    super(message);
    this.name = 'AgentWorkspaceRequestError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.issues = issues;
  }
}

export interface AgentWorkspaceIssue {
  path: Array<string | number>;
  message: string;
}

const ErrorPayloadSchema = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  issues: z.array(z.object({
    path: z.array(z.union([z.string(), z.number()])).optional(),
    message: z.string(),
  }).passthrough()).optional(),
});

const TeamOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  displayName: z.string().optional(),
}).passthrough();

const TeamListSchema = z.object({
  teams: z.array(TeamOptionSchema),
}).passthrough();

const StartResultSchema = z.object({
  teamRunId: z.string().min(1),
  anchorSessionId: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
}).passthrough();

const withDirectory = (path: string, directory: string): string => {
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}directory=${encodeURIComponent(directory)}`;
};

const requestHeaders = (directory: string, json: boolean): Headers => {
  const headers = new Headers();
  if (json) headers.set('Content-Type', 'application/json');
  headers.set('x-opencode-directory', directory);
  return headers;
};

const readErrorMessage = async (response: Response): Promise<{
  message: string;
  code: string | null;
  details: Record<string, unknown> | null;
  issues: AgentWorkspaceIssue[];
}> => {
  const parsed = ErrorPayloadSchema.safeParse(await response.json().catch(() => null));
  if (parsed.success) {
    const issues = (parsed.data.issues ?? []).map((issue) => ({
      path: issue.path ?? [],
      message: issue.message,
    }));
    const issueText = issues
      .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
      .join('; ');
    const base = parsed.data.error ?? `Agent Workspace request failed (${response.status})`;
    return {
      message: issueText ? `${base} - ${issueText}` : base,
      code: parsed.data.code ?? null,
      details: parsed.data.details ?? null,
      issues,
    };
  }
  return {
    message: `Agent Workspace request failed (${response.status})`,
    code: null,
    details: null,
    issues: [],
  };
};

export interface StartAgentWorkspaceRunOptions {
  request?: AgentWorkspaceRequest;
}

interface StartRequestBody {
  directory: string;
  goal: { objective: string };
  auto: boolean;
  team?: { teamId: string };
  model?: string;
  /** Retry idempotency: stable across retries of the same draft so the server
   * reuses the anchor the first attempt created. Transport metadata only. */
  intentId?: string;
}

const buildStartRequestBody = (input: AgentWorkspaceStartInput): StartRequestBody => {
  const body: StartRequestBody = {
    directory: input.directory,
    goal: { objective: input.goal.trim() },
    auto: input.teamId === null,
  };
  if (input.teamId !== null) body.team = { teamId: input.teamId };
  const model = input.model?.trim();
  if (model) body.model = model;
  const intentId = input.intentId?.trim();
  if (intentId) body.intentId = intentId;
  return body;
};

export const startAgentWorkspaceRun = async (
  input: AgentWorkspaceStartInput,
  { request = runtimeFetch }: StartAgentWorkspaceRunOptions = {},
): Promise<AgentWorkspaceStartResult> => {
  const body = buildStartRequestBody(input);
  const response = await request(withDirectory('/api/agent-workspace/runs', input.directory), {
    method: 'POST',
    headers: requestHeaders(input.directory, true),
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  if (!response.ok) {
    const { message, code, details, issues } = await readErrorMessage(response);
    throw new AgentWorkspaceRequestError(message, response.status, code, details, issues);
  }
  const payload = StartResultSchema.safeParse(await response.json().catch(() => null));
  if (!payload.success) {
    throw new AgentWorkspaceRequestError('The workspace start response is invalid', response.status, 'invalid_response');
  }
  return payload.data;
};

export interface ListAgentWorkspaceTeamsOptions {
  request?: AgentWorkspaceRequest;
}

export const listAgentWorkspaceTeams = async (
  directory: string,
  { request = runtimeFetch }: ListAgentWorkspaceTeamsOptions = {},
): Promise<AgentWorkspaceTeamOption[]> => {
  const response = await request(withDirectory('/api/agent-workspace/teams', directory), {
    method: 'GET',
    headers: requestHeaders(directory, false),
    cache: 'no-store',
  });
  if (!response.ok) {
    const { message, code, details, issues } = await readErrorMessage(response);
    throw new AgentWorkspaceRequestError(message, response.status, code, details, issues);
  }
  const payload = TeamListSchema.safeParse(await response.json().catch(() => null));
  if (!payload.success) {
    throw new AgentWorkspaceRequestError('The agent workspace team list is invalid', response.status, 'invalid_response');
  }
  return payload.data.teams.map((team) => {
    const option: AgentWorkspaceTeamOption = { id: team.id, name: team.name };
    if (team.displayName !== undefined) option.displayName = team.displayName;
    return option;
  });
};
