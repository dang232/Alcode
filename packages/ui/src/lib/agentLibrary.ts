// Typed client for the Agent Library HTTP surface.
//
// The server (`packages/web/server/lib/agent-workspace/routes.js`) owns every
// rule: read-only built-ins, lifecycle transitions, snapshot immutability and
// status codes. This client only sends the request and turns a failed response
// into an `AgentLibraryRequestError` that keeps the status and the server's
// error code, so the UI can explain the outcome without guessing. It never
// reads a prompt from a second store: the current instructions/model come from
// `GET /api/config/agents/:name/config` through `useAgentsStore.fetchAgentEntity`.

import { z } from 'zod';
import type {
  AgentDefinition,
  AgentDefinitionSnapshot,
  ModelBinding,
} from '@/lib/agentWorkspaceContracts';
import type { AgentEntity } from '@/stores/useAgentsStore';
import { runtimeFetch, type RuntimeFetchOptions } from '@/lib/runtime-fetch';

/** A library record plus the derived read-only flags the route adds. */
export interface AgentLibraryDefinition extends AgentDefinition {
  isBuiltIn: boolean;
  readOnly: boolean;
}

/** History entry; it carries no instructions until the snapshot is opened. */
export interface AgentLibrarySnapshotSummary {
  snapshotId: string;
  definitionId: string;
  definitionVersion: number;
  contentHash: string;
  capturedAt: number;
  model: ModelBinding;
  tags: string[];
  domains: string[];
  sourceConfigHash: string;
}

export interface AgentLibrarySnapshotList {
  definition: AgentLibraryDefinition;
  snapshots: AgentLibrarySnapshotSummary[];
}

export interface AgentLibrarySnapshotDetail {
  definition: AgentLibraryDefinition;
  snapshot: AgentDefinitionSnapshot;
}

export interface AgentLibraryRollbackResult {
  definition: AgentLibraryDefinition;
  restoredFrom: { snapshotId: string; contentHash: string } | null;
}

/** Fields the route accepts on `PATCH /definitions/:idOrName`. */
export interface AgentLibraryDefinitionUpdate {
  displayName?: string;
  description?: string;
  tags?: string[];
  domains?: string[];
}

export interface AgentLibraryDuplicateInput {
  agentName?: string;
  displayName?: string;
  scope?: 'personal' | 'project';
}

export type AgentLibraryLifecycleAction = 'disable' | 'enable' | 'archive';

export interface AgentLibraryRequestOptions {
  /** The project whose library is addressed; omitted means the ambient one. */
  directory?: string | null;
}

type RuntimeRequest = (input: string, init?: RuntimeFetchOptions) => Promise<Response>;

export interface CreateAgentLibraryClientOptions {
  request?: RuntimeRequest;
}

/** A failed library request; `status` and `code` come from the HTTP response. */
export class AgentLibraryRequestError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.name = 'AgentLibraryRequestError';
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

const requestHeaders = (directory: string | null | undefined, json: boolean): Headers => {
  const headers = new Headers();
  if (json) headers.set('Content-Type', 'application/json');
  if (directory) headers.set('x-opencode-directory', directory);
  return headers;
};

const readErrorMessage = async (response: Response): Promise<{ message: string; code: string | null }> => {
  const parsed = ErrorPayloadSchema.safeParse(await response.json().catch(() => null));
  if (parsed.success) {
    return {
      message: parsed.data.error ?? `Agent library request failed (${response.status})`,
      code: parsed.data.code ?? null,
    };
  }
  return { message: `Agent library request failed (${response.status})`, code: null };
};

export interface AgentLibraryClient {
  listDefinitions(options?: AgentLibraryRequestOptions): Promise<AgentLibraryDefinition[]>;
  listSnapshots(definitionId: string, options?: AgentLibraryRequestOptions): Promise<AgentLibrarySnapshotList>;
  getSnapshot(
    definitionId: string,
    snapshotId: string,
    options?: AgentLibraryRequestOptions,
  ): Promise<AgentLibrarySnapshotDetail>;
  updateDefinition(
    definitionId: string,
    update: AgentLibraryDefinitionUpdate,
    options?: AgentLibraryRequestOptions,
  ): Promise<AgentLibraryDefinition>;
  duplicateDefinition(
    definitionId: string,
    input: AgentLibraryDuplicateInput,
    options?: AgentLibraryRequestOptions,
  ): Promise<AgentLibraryDefinition>;
  overrideDefinition(
    definitionId: string,
    config: AgentEntity,
    options?: AgentLibraryRequestOptions,
  ): Promise<AgentLibraryDefinition>;
  setLifecycle(
    definitionId: string,
    action: AgentLibraryLifecycleAction,
    options?: AgentLibraryRequestOptions,
  ): Promise<AgentLibraryDefinition>;
  rollback(
    definitionId: string,
    snapshotId: string,
    options?: AgentLibraryRequestOptions,
  ): Promise<AgentLibraryRollbackResult>;
}

export const createAgentLibraryClient = ({
  request = runtimeFetch,
}: CreateAgentLibraryClientOptions = {}): AgentLibraryClient => {
  const send = async <T>(
    path: string,
    init: RequestInit,
    options: AgentLibraryRequestOptions | undefined,
  ): Promise<T> => {
    const directory = options?.directory ?? null;
    const response = await request(withDirectory(path, directory), {
      ...init,
      headers: requestHeaders(directory, init.body !== undefined),
      cache: 'no-store',
    });
    if (!response.ok) {
      const { message, code } = await readErrorMessage(response);
      throw new AgentLibraryRequestError(message, response.status, code);
    }
    // SAFETY: every path here is Alcode's own agent-library route. The server
    // validates each payload against the workspace contracts before answering,
    // so the response already has the type mirrored in agentWorkspaceContracts.
    return (await response.json()) as T;
  };

  return {
    listDefinitions: async (options) => {
      const payload = await send<{ definitions: AgentLibraryDefinition[] }>(
        '/api/agent-library/definitions',
        { method: 'GET' },
        options,
      );
      return payload.definitions;
    },

    listSnapshots: (definitionId, options) => send<AgentLibrarySnapshotList>(
      `/api/agent-library/definitions/${encodeURIComponent(definitionId)}/snapshots`,
      { method: 'GET' },
      options,
    ),

    getSnapshot: (definitionId, snapshotId, options) => send<AgentLibrarySnapshotDetail>(
      `/api/agent-library/definitions/${encodeURIComponent(definitionId)}/snapshots/${encodeURIComponent(snapshotId)}`,
      { method: 'GET' },
      options,
    ),

    updateDefinition: async (definitionId, update, options) => {
      const payload = await send<{ definition: AgentLibraryDefinition }>(
        `/api/agent-library/definitions/${encodeURIComponent(definitionId)}`,
        { method: 'PATCH', body: JSON.stringify(update) },
        options,
      );
      return payload.definition;
    },

    duplicateDefinition: async (definitionId, input, options) => {
      const payload = await send<{ definition: AgentLibraryDefinition }>(
        `/api/agent-library/definitions/${encodeURIComponent(definitionId)}/duplicate`,
        { method: 'POST', body: JSON.stringify(input) },
        options,
      );
      return payload.definition;
    },

    overrideDefinition: async (definitionId, config, options) => {
      const payload = await send<{ definition: AgentLibraryDefinition }>(
        `/api/agent-library/definitions/${encodeURIComponent(definitionId)}/override`,
        { method: 'POST', body: JSON.stringify({ config }) },
        options,
      );
      return payload.definition;
    },

    setLifecycle: async (definitionId, action, options) => {
      const payload = await send<{ definition: AgentLibraryDefinition }>(
        `/api/agent-library/definitions/${encodeURIComponent(definitionId)}/${action}`,
        { method: 'POST' },
        options,
      );
      return payload.definition;
    },

    rollback: (definitionId, snapshotId, options) => send<AgentLibraryRollbackResult>(
      `/api/agent-library/definitions/${encodeURIComponent(definitionId)}/rollback`,
      { method: 'POST', body: JSON.stringify({ snapshotId }) },
      options,
    ),
  };
}

/** Client used by the Settings surface; tests inject their own through the panel prop. */
export const agentLibraryClient = createAgentLibraryClient();
