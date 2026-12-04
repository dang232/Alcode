// Shared transport for the Agent Workspace management routes.
//
// The team, workflow and AI HR lifecycle routes live behind the same `/api`
// auth boundary. This module owns the one request shape they share: the
// project directory travels as `?directory=` and an `x-opencode-directory`
// header, a failed response keeps the server's status and code, and a
// malformed success is an error rather than a half-read record.

import { z } from 'zod';

import { runtimeFetch, type RuntimeFetchOptions } from '@/lib/runtime-fetch';

export type AgentWorkspaceRequest = (input: string, init?: RuntimeFetchOptions) => Promise<Response>;

export interface AgentWorkspaceHttpOptions {
  request?: AgentWorkspaceRequest;
  directory?: string | null;
  query?: Record<string, string | number | undefined>;
}

export class AgentWorkspaceHttpError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.name = 'AgentWorkspaceHttpError';
    this.status = status;
    this.code = code;
  }
}

const ErrorPayloadSchema = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
});

const withDirectory = (path: string, directory: string | null | undefined): string => {
  if (!directory) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}directory=${encodeURIComponent(directory)}`;
};

const withQuery = (path: string, query: Record<string, string | number | undefined> | undefined): string => {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.set(key, String(value));
  }
  const encoded = params.toString();
  if (!encoded) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${encoded}`;
};

const headersFor = (directory: string | null | undefined, json: boolean): Headers => {
  const headers = new Headers();
  if (json) headers.set('Content-Type', 'application/json');
  if (directory) headers.set('x-opencode-directory', directory);
  return headers;
};

const readError = async (response: Response): Promise<{ message: string; code: string | null }> => {
  const parsed = ErrorPayloadSchema.safeParse(await response.json().catch(() => null));
  if (parsed.success) {
    return {
      message: parsed.data.error ?? `Request failed (${response.status})`,
      code: parsed.data.code ?? null,
    };
  }
  return { message: `Request failed (${response.status})`, code: null };
};

export interface AgentWorkspaceHttp {
  get<T>(path: string, schema: z.ZodType<T>, options?: AgentWorkspaceHttpOptions): Promise<T>;
  send<T>(
    path: string,
    method: 'POST' | 'PATCH',
    jsonBody: string,
    schema: z.ZodType<T>,
    options?: AgentWorkspaceHttpOptions,
  ): Promise<T>;
}

export const createAgentWorkspaceHttp = ({
  request = runtimeFetch,
  label,
}: {
  request?: AgentWorkspaceRequest;
  label: string;
}): AgentWorkspaceHttp => {
  const run = async <T>(
    path: string,
    init: RequestInit,
    schema: z.ZodType<T>,
    options: AgentWorkspaceHttpOptions | undefined,
  ): Promise<T> => {
    const directory = options?.directory ?? null;
    const target = withQuery(withDirectory(path, directory), options?.query);
    const response = await request(target, {
      ...init,
      headers: headersFor(directory, init.body !== undefined),
      cache: 'no-store',
    });
    if (!response.ok) {
      const { message, code } = await readError(response);
      throw new AgentWorkspaceHttpError(message, response.status, code);
    }
    const payload = await response.json().catch(() => null);
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new AgentWorkspaceHttpError(`${label} response is invalid`, response.status, 'invalid_response');
    }
    return parsed.data;
  };

  return {
    get: (path, schema, options) => run(path, { method: 'GET' }, schema, options),
    send: (path, method, jsonBody, schema, options) => run(
      path,
      { method, body: jsonBody },
      schema,
      options,
    ),
  };
};
