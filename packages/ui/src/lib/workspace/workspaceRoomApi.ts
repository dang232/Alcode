import { runtimeFetch } from '@/lib/runtime-fetch';

export interface WorkspaceRoomEntry {
  messageId: string;
  authorKind: 'user' | 'agent';
  authorName: string;
  text: string;
  at: number;
  sessionId?: string;
  targetName?: string;
}

export interface WorkspaceRoomPostResult {
  entry: WorkspaceRoomEntry;
  duplicate: boolean;
}

const roomUrl = (teamRunId: string, query = ''): string =>
  `/api/agent-workspace/runs/${encodeURIComponent(teamRunId)}/room${query}`;

export const fetchWorkspaceRoom = async (input: {
  teamRunId: string;
  limit?: number;
}): Promise<WorkspaceRoomEntry[]> => {
  const query = typeof input.limit === 'number' && input.limit > 0 ? `?limit=${Math.floor(input.limit)}` : '';
  const response = await runtimeFetch(roomUrl(input.teamRunId, query), { method: 'GET' });
  if (!response.ok) return [];
  const body = (await response.json()) as { entries?: WorkspaceRoomEntry[] };
  return Array.isArray(body.entries) ? body.entries : [];
};

export const postWorkspaceRoomEntry = async (input: {
  teamRunId: string;
  entry: WorkspaceRoomEntry;
}): Promise<WorkspaceRoomPostResult | null> => {
  const response = await runtimeFetch(roomUrl(input.teamRunId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input.entry),
  });
  if (!response.ok) return null;
  const body = (await response.json()) as WorkspaceRoomPostResult;
  return body && body.entry ? body : null;
};
