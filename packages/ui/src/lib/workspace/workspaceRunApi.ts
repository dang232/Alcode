/**
 * Client for the Agent Workspace run view read model.
 *
 * `GET /api/agent-workspace/runs/:teamRunId/view` both projects the run and
 * publishes its run-graph snapshot. A 404 is the route not being mounted on
 * this server (the same residual as the start route), not "no run": the caller
 * distinguishes it so it can show live event data with a named gap instead of
 * pretending the run is empty.
 */

import { z } from 'zod';

import type { JsonValue } from '@alcode/sdk';

import { runtimeFetch } from '@/lib/runtime-fetch';
import { parseWorkspaceRunView, type WorkspaceRunViewDoc } from './workspaceRunView';

const errorSchema = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
}).passthrough();

export class WorkspaceRunViewUnavailableError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.name = 'WorkspaceRunViewUnavailableError';
    this.status = status;
    this.code = code;
  }
}

export type WorkspaceRunViewLoadResult =
  | { kind: 'loaded'; view: WorkspaceRunViewDoc }
  | { kind: 'unavailable'; reason: string };

const directoryOf = (directory: string): string => directory.trim();

export const fetchWorkspaceRunView = async (
  teamRunId: string,
  directory: string,
  anchorSessionId: string | null,
  options: { signal?: AbortSignal } = {},
): Promise<WorkspaceRunViewDoc> => {
  const dir = directoryOf(directory);
  if (dir.length === 0) {
    throw new WorkspaceRunViewUnavailableError('Run view needs a project directory', 422, 'run_view_directory_required');
  }
  const query = anchorSessionId !== null && anchorSessionId.length > 0
    ? { directory: dir, anchorSessionId }
    : { directory: dir };
  const response = await runtimeFetch(
    `/api/agent-workspace/runs/${encodeURIComponent(teamRunId)}/view`,
    { query, directory: dir, cache: 'no-store', signal: options.signal },
  );
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const parsed = errorSchema.safeParse(payload);
    throw new WorkspaceRunViewUnavailableError(
      parsed.success ? parsed.data.error ?? `Run view failed (${response.status})` : `Run view failed (${response.status})`,
      response.status,
      parsed.success ? parsed.data.code ?? null : null,
    );
  }
  const payload: JsonValue = await response.json().catch(() => null);
  const view = payload === null ? null : parseWorkspaceRunView(payload);
  if (view === null) {
    throw new WorkspaceRunViewUnavailableError('The run view response was malformed', response.status, 'invalid_response');
  }
  return view;
};
