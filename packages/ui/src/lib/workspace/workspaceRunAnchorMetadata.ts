import type { Session } from '@/lib/opencode/model';

// The workspace run pointer the server writes onto the anchor session under
// session.metadata.alcode.workspaceRun (team-workspace-store/anchor.ts): only
// teamRunId, the runtime status and the write timestamp. Run bodies, members
// and messages stay in the team-core runtime directory, so this pointer is
// all the UI needs to reattach the run surface to a session reopened from
// history.
export interface WorkspaceRunAnchorMetadata {
  teamRunId: string;
  status: string;
  updatedAt: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function getSessionRunAnchor(session: Session | null | undefined): WorkspaceRunAnchorMetadata | null {
  const metadata = (session as { metadata?: unknown } | null | undefined)?.metadata;
  if (!isRecord(metadata)) return null;
  const namespace = metadata.alcode;
  if (!isRecord(namespace)) return null;
  const anchor = namespace.workspaceRun;
  if (!isRecord(anchor)) return null;

  const teamRunId = typeof anchor.teamRunId === 'string' && anchor.teamRunId.length > 0 ? anchor.teamRunId : null;
  if (teamRunId === null) return null;

  const status = typeof anchor.status === 'string' && anchor.status.length > 0 ? anchor.status : 'unknown';
  const updatedAt = typeof anchor.updatedAt === 'number' && Number.isFinite(anchor.updatedAt) ? anchor.updatedAt : 0;
  return { teamRunId, status, updatedAt };
}
