/**
 * Client for the one workspace approval decision route.
 *
 * The request names only facts the user was shown: the action, the target, the integrated candidate
 * and the fingerprint the row was rendered with. The approver is the host-verified UI subject on the
 * connection, never a field here; a request body cannot choose who approved.
 */
import { z } from 'zod';

import type { JsonValue } from '@alcode/sdk';

import { runtimeFetch } from '@/lib/runtime-fetch';
import { approvalSchema, type WorkspaceRunViewApproval } from './workspaceRunView';

export type WorkspaceApprovalDecision = 'approve' | 'reject';

const decisionResponseSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['approved', 'rejected']).optional(),
  row: approvalSchema.optional(),
  code: z.string().optional(),
  error: z.string().optional(),
  reason: z.string().optional(),
}).passthrough();

export type WorkspaceApprovalDecisionOutcome =
  | { ok: true; row: WorkspaceRunViewApproval }
  | { ok: false; code: string; error: string };

/** The decision request body the route accepts. The approver is intentionally absent. */
type WorkspaceApprovalDecisionBody = {
  action: string;
  target: string;
  integrationCandidateId: string;
  decision: WorkspaceApprovalDecision;
  displayedFingerprint?: string;
};

export const decideWorkspaceApproval = async (input: {
  teamRunId: string;
  directory: string;
  approval: WorkspaceRunViewApproval;
  decision: WorkspaceApprovalDecision;
}): Promise<WorkspaceApprovalDecisionOutcome> => {
  const directory = input.directory.trim();
  if (directory.length === 0) {
    return { ok: false, code: 'run_view_directory_required', error: 'A project directory is required to record an approval.' };
  }
  const target = input.approval.target?.trim();
  const candidateId = input.approval.candidateId?.trim();
  if (target === undefined || target.length === 0 || candidateId === undefined || candidateId.length === 0) {
    return {
      ok: false,
      code: 'approval_binding_missing',
      error: 'This approval row has no action binding, so it cannot be decided from here.',
    };
  }
  const body: WorkspaceApprovalDecisionBody = {
    action: input.approval.action,
    target,
    integrationCandidateId: candidateId,
    decision: input.decision,
  };
  if (input.approval.fingerprint !== undefined) body.displayedFingerprint = input.approval.fingerprint;

  const response = await runtimeFetch(
    `/api/agent-workspace/runs/${encodeURIComponent(input.teamRunId)}/approvals/decision`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      query: { directory },
      directory,
      body: JSON.stringify(body),
    },
  );
  const payload: JsonValue = await response.json().catch(() => null);
  const parsed = decisionResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return { ok: false, code: 'invalid_response', error: 'The approval decision response was malformed.' };
  }
  if (response.ok && parsed.data.ok === true && parsed.data.row !== undefined) {
    return { ok: true, row: parsed.data.row };
  }
  return {
    ok: false,
    code: parsed.data.code ?? `http_${response.status}`,
    error: parsed.data.error ?? parsed.data.reason ?? `The approval decision failed (${response.status}).`,
  };
};
