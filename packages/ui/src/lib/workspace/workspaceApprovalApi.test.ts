import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import type { WorkspaceRunViewApproval } from './workspaceRunView';
import { decideWorkspaceApproval } from './workspaceApprovalApi';

const RUN = '11111111-1111-4111-8111-111111111111';

const approval = (): WorkspaceRunViewApproval => ({
  id: 'approval-1',
  teamRunId: RUN,
  action: 'push',
  status: 'pending',
  requestedAt: 1_799_999_900_000,
  target: 'origin/main',
  candidateId: 'candidate-1',
  revision: 'a'.repeat(64),
  fingerprint: 'b'.repeat(64),
  requestedBy: 'agent instance coder session ses_coder',
  expiresAt: 1_800_000_100_000,
});

const decidedRow = (status: 'approved' | 'rejected'): WorkspaceRunViewApproval => ({
  ...approval(),
  status,
  decidedAt: 1_800_000_000_000,
  decidedBy: 'alcode:user-1',
});

type DecisionResponseBody = {
  ok: boolean;
  status?: 'approved' | 'rejected';
  row?: WorkspaceRunViewApproval;
  code?: string;
  error?: string;
};

const jsonResponse = (body: DecisionResponseBody, status: number): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

describe('workspace approval decision client', () => {
  let dom: Window;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    dom = new Window({ url: 'http://localhost/' });
    Object.assign(globalThis, {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      localStorage: dom.localStorage,
      HTMLElement: dom.HTMLElement,
    });
    originalFetch = globalThis.fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await dom.happyDOM.close();
  });

  test('sends only the binding and the decision, never an approver', async () => {
    let capturedUrl = '';
    let capturedBody = '';
    globalThis.fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? '');
      return jsonResponse({ ok: true, status: 'approved', row: decidedRow('approved') }, 200);
    };

    const outcome = await decideWorkspaceApproval({
      teamRunId: RUN,
      directory: '/repo',
      approval: approval(),
      decision: 'approve',
    });

    expect(outcome).toEqual({ ok: true, row: decidedRow('approved') });
    expect(capturedUrl).toContain(`/api/agent-workspace/runs/${RUN}/approvals/decision`);
    expect(capturedUrl).toContain('directory=%2Frepo');
    expect(JSON.parse(capturedBody)).toEqual({
      action: 'push',
      target: 'origin/main',
      integrationCandidateId: 'candidate-1',
      decision: 'approve',
      displayedFingerprint: 'b'.repeat(64),
    });
    expect(capturedBody).not.toContain('approvedBy');
    expect(capturedBody).not.toContain('principal');
  });

  test('returns the named refusal from the server', async () => {
    globalThis.fetch = async () => jsonResponse({
      ok: false,
      code: 'agent_cannot_approve',
      error: 'only a verified host user principal can record a workspace approval decision',
    }, 403);

    const outcome = await decideWorkspaceApproval({
      teamRunId: RUN,
      directory: '/repo',
      approval: approval(),
      decision: 'approve',
    });

    expect(outcome).toEqual({
      ok: false,
      code: 'agent_cannot_approve',
      error: 'only a verified host user principal can record a workspace approval decision',
    });
  });

  test('does not call the server for a row without a binding', async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      throw new Error('the client must not send an undecidable row');
    };
    const unbound: WorkspaceRunViewApproval = { ...approval() };
    delete unbound.target;
    delete unbound.candidateId;

    const outcome = await decideWorkspaceApproval({
      teamRunId: RUN,
      directory: '/repo',
      approval: unbound,
      decision: 'reject',
    });

    expect(outcome).toMatchObject({ ok: false, code: 'approval_binding_missing' });
    expect(called).toBe(false);
  });
});
