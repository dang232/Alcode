/**
 * Authenticated HTTP surface for consequential workspace approvals.
 *
 * Two endpoints, no queue:
 * - `POST .../approvals/request` asks about one action/target/integrated candidate. It records a
 *   pending row the existing workspace approval display already renders and returns.
 * - `POST .../approvals/decision` records the verified user's approve/reject decision through the
 *   shared host approval store.
 *
 * The approver is never read from the body. `req.body` may name the action, target, decision and a
 * displayed fingerprint (a staleness check); the principal comes from the host's verified UI
 * subject, and the authority directory comes from host configuration. A caller cannot name who
 * approved, which revision was approved, or where the record lives.
 *
 * These routes add no auth check of their own: they are registered behind the existing `/api` auth
 * middleware and also take the host's `requireAuth` guard. Without a verified subject the request is
 * refused rather than recorded under a guessed approver.
 */
import express from 'express';

import { loadOmoConfig } from '../../../../omo-engine/omo-config-core/src/index.ts';
import { resolveStateDir } from '../../../../omo-engine/senpi-task/src/store/state-dir.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { asNonEmptyString, isPlainObject } from '../shared/guards.js';
import {
  WORKSPACE_APPROVAL_ERROR_CODES,
  decideWorkspaceApproval,
  requestWorkspaceApproval,
} from './approvals.js';

const parseJsonBody = express.json({ limit: '64kb' });

const STATUS_BY_CODE = Object.freeze({
  [WORKSPACE_APPROVAL_ERROR_CODES.invalidRequest]: 400,
  [WORKSPACE_APPROVAL_ERROR_CODES.notConsequential]: 422,
  [WORKSPACE_APPROVAL_ERROR_CODES.candidateUnknown]: 404,
  [WORKSPACE_APPROVAL_ERROR_CODES.candidateInvalid]: 422,
  [WORKSPACE_APPROVAL_ERROR_CODES.candidateUnavailable]: 409,
  [WORKSPACE_APPROVAL_ERROR_CODES.candidateStale]: 409,
  [WORKSPACE_APPROVAL_ERROR_CODES.candidateUnreadable]: 422,
  [WORKSPACE_APPROVAL_ERROR_CODES.runUnavailable]: 404,
  [WORKSPACE_APPROVAL_ERROR_CODES.authorityUnavailable]: 503,
  [WORKSPACE_APPROVAL_ERROR_CODES.approvalNotRequested]: 409,
  [WORKSPACE_APPROVAL_ERROR_CODES.approvalRequired]: 409,
  [WORKSPACE_APPROVAL_ERROR_CODES.approvalRejected]: 403,
  [WORKSPACE_APPROVAL_ERROR_CODES.approvalRevoked]: 403,
  [WORKSPACE_APPROVAL_ERROR_CODES.approvalExpired]: 403,
  [WORKSPACE_APPROVAL_ERROR_CODES.fingerprintMismatch]: 409,
  [WORKSPACE_APPROVAL_ERROR_CODES.agentCannotApprove]: 403,
  [WORKSPACE_APPROVAL_ERROR_CODES.approvalDenied]: 403,
});

const RUNS_PREFIX = '/api/agent-workspace/runs';

/**
 * Resolve the team-core config for the request's project exactly the way the engine resolves its
 * state directory, so a project that configures `task.state_dir` is read where the run lives.
 */
const projectConfigOf = (directory) => {
  const configured = loadOmoConfig({ cwd: directory }).config.task?.state_dir;
  const stateDir = resolveStateDir(
    configured === undefined
      ? { project_dir: directory }
      : { project_dir: directory, task: { state_dir: configured } },
  );
  return resolveTeamRuntimeConfig(stateDir).config;
};

const respond = (res, outcome) => {
  if (outcome.ok === true) {
    res.status(outcome.status === 'approval_required' ? 202 : 200).json(outcome);
    return;
  }
  const status = STATUS_BY_CODE[outcome.code] ?? 500;
  if (status >= 500) {
    console.error(`[workspace-approval] ${outcome.code}: ${outcome.reason}`);
    res.status(status).json({ ok: false, code: outcome.code, error: 'Workspace approval request failed' });
    return;
  }
  res.status(status).json({ ok: false, code: outcome.code, error: outcome.reason, ...outcome });
};

const bindingInput = (req, body, directory, config, extra) => ({
  teamRunId: req.params.teamRunId,
  config,
  action: body.action,
  target: body.target,
  integrationCandidateId: body.integrationCandidateId,
  directory,
  ...extra,
});

/**
 * Registers the two routes only when the host supplies its auth guard and verified-subject reader.
 * An unauthenticated deployment therefore has no approval decision surface at all.
 */
export const registerWorkspaceApprovalRoutes = (app, deps) => {
  const guard = deps.requireAuth;
  if (!(guard instanceof Function)) return;
  if (!(deps.resolveRequestAlcoreSub instanceof Function)) return;
  const configOf = deps.configOf instanceof Function ? deps.configOf : projectConfigOf;

  const withBinding = (handler) => async (req, res) => {
    let directory = null;
    try {
      const resolved = await deps.resolveOptionalProjectDirectory?.(req);
      directory = asNonEmptyString(resolved?.directory);
      if (directory === null) {
        res.status(400).json({
          ok: false,
          code: 'directory_required',
          error: asNonEmptyString(resolved?.error) ?? 'a project directory is required for a workspace approval',
        });
        return;
      }
      const config = await configOf(directory);
      const body = isPlainObject(req.body) ? req.body : {};
      await handler(req, res, body, directory, config);
    } catch (error) {
      console.error(`[workspace-approval] unexpected: ${error instanceof Error ? error.message : String(error)}`);
      res.status(500).json({ ok: false, code: 'workspace_approval_failed', error: 'Workspace approval request failed' });
    }
  };

  const principalOf = async (req) => {
    const sub = asNonEmptyString(await deps.resolveRequestAlcoreSub(req));
    // The principal is built here from the host's verified subject. The body cannot supply one.
    return sub === null ? null : { kind: 'user', sub };
  };

  app.post(`${RUNS_PREFIX}/:teamRunId/approvals/request`, guard, parseJsonBody, withBinding(async (req, res, body, directory, config) => {
    const principal = await principalOf(req);
    if (principal === null) {
      res.status(401).json({ ok: false, code: WORKSPACE_APPROVAL_ERROR_CODES.approvalDenied, error: 'no verified host principal was presented' });
      return;
    }
    const outcome = await requestWorkspaceApproval(bindingInput(req, body, directory, config, {
      requestedBy: principal,
      emitEvent: deps.emitEvent,
      authorityRoot: deps.authorityRoot,
      now: deps.now,
    }));
    respond(res, outcome);
  }));

  app.post(`${RUNS_PREFIX}/:teamRunId/approvals/decision`, guard, parseJsonBody, withBinding(async (req, res, body, directory, config) => {
    const principal = await principalOf(req);
    if (principal === null) {
      res.status(401).json({ ok: false, code: WORKSPACE_APPROVAL_ERROR_CODES.approvalDenied, error: 'no verified host principal was presented' });
      return;
    }
    const outcome = await decideWorkspaceApproval(bindingInput(req, body, directory, config, {
      principal,
      decision: body.decision,
      displayedFingerprint: body.displayedFingerprint,
      reason: body.reason,
      requestedBySessionId: body.requestedBySessionId,
      emitEvent: deps.emitEvent,
      authorityRoot: deps.authorityRoot,
      now: deps.now,
    }));
    respond(res, outcome);
  }));
};
