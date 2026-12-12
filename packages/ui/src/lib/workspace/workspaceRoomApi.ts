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

// A session that belongs to a run has a lead to answer its question; the owner
// is the escalation, not the first responder.
export const fetchRunForSession = async (sessionId: string): Promise<string | null> => {
  const response = await runtimeFetch(`/api/agent-workspace/runs/by-session/${encodeURIComponent(sessionId)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Could not resolve the run for that session (HTTP ${response.status})`);
  const body = (await response.json()) as { teamRunId?: string };
  return typeof body.teamRunId === 'string' && body.teamRunId.length > 0 ? body.teamRunId : null;
};

// A failed request must reach the panel as a failure, never as an empty room or
// a swallowed send: the server's own message is more useful than a status code.
const roomError = async (response: Response, action: 'read' | 'send'): Promise<Error> => {
  let detail = '';
  try {
    const body = (await response.json()) as { error?: string; message?: string };
    detail = body.error ?? body.message ?? '';
  } catch {
    detail = '';
  }
  const fallback = action === 'read' ? 'Could not read the room' : 'Could not send to the room';
  return new Error(`${fallback} (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
};

export const fetchWorkspaceRoom = async (input: {
  teamRunId: string;
  limit?: number;
}): Promise<WorkspaceRoomEntry[]> => {
  const query = typeof input.limit === 'number' && input.limit > 0 ? `?limit=${Math.floor(input.limit)}` : '';
  const response = await runtimeFetch(roomUrl(input.teamRunId, query), { method: 'GET' });
  if (!response.ok) throw await roomError(response, 'read');
  const body = (await response.json()) as { entries?: WorkspaceRoomEntry[] };
  return Array.isArray(body.entries) ? body.entries : [];
};

export const postWorkspaceRoomEntry = async (input: {
  teamRunId: string;
  entry: WorkspaceRoomEntry;
  /** The run's project directory. The server tags the live event with it so the
   *  update lands in that directory's store, not the `global` one. */
  directory?: string;
}): Promise<WorkspaceRoomPostResult> => {
  const response = await runtimeFetch(roomUrl(input.teamRunId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input.directory ? { ...input.entry, directory: input.directory } : input.entry),
  });
  if (!response.ok) throw await roomError(response, 'send');
  const body = (await response.json()) as WorkspaceRoomPostResult;
  if (!body || !body.entry) throw new Error('The room returned no stored entry');
  return body;
};

// A live frame the panel merged from `workspace.room.updated` is acknowledged
// back so the no-reload delivery has an action log written by the app itself.
// Callers treat a failed acknowledgement as diagnostic: the line is on screen.
export const ackWorkspaceRoomLive = async (input: { teamRunId: string; messageId: string }): Promise<void> => {
  const response = await runtimeFetch(roomUrl(input.teamRunId, '/ack'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messageId: input.messageId }),
  });
  if (!response.ok) throw await roomError(response, 'read');
};
