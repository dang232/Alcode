// Authenticated HTTP surface for the AI HR agent lifecycle.
//
// Discovery, evaluation, saving and version transitions stay in their owning
// services (`ai-hr.js`, `factory.js`, `library.js`, `lifecycle.js`). This module
// only resolves the request's project layer, maps named lifecycle/library/
// factory/session errors to HTTP statuses, and returns the service result. It
// adds no auth check: the routes are registered after the existing `/api` auth
// middleware, the same boundary the Agent Library and team/workflow routes use.
import express from 'express';

const parseJsonBody = express.json({ limit: '10mb' });

const STATUS_BY_CODE = {
  definition_not_found: 404,
  agent_config_not_found: 404,
  snapshot_not_found: 404,
  evaluation_record_not_found: 404,
  agent_creation_cap_reached: 429,
  organization_publish_requires_admin: 403,
  agent_definition_not_active: 409,
  definition_archived: 409,
  builtin_read_only: 409,
  invalid_lifecycle_transition: 409,
  rollback_to_current: 409,
  definition_exists: 409,
  snapshot_conflict: 409,
  saved_snapshot_mismatch: 422,
  evaluation_used_fallback: 422,
  invalid_agent_lifecycle_request: 422,
  invalid_agent_hr_request: 422,
  empty_capability_request: 422,
  invalid_agent_factory_request: 422,
  invalid_candidate_definition: 422,
  invalid_agent_definition: 422,
  invalid_agent_library_input: 422,
  invalid_agent_name: 422,
  invalid_agent_config: 422,
  invalid_agent_parameters: 422,
  invalid_agent_model: 422,
  invalid_default_model: 422,
  invalid_agent_override: 422,
  invalid_agent_snapshot: 422,
  invalid_snapshot_id: 422,
  agent_model_unresolved: 422,
  agent_instructions_unresolved: 422,
  prompt_file_unreadable: 422,
  project_directory_required: 422,
  organization_scope_requires_adoption: 422,
  definition_not_builtin: 422,
  scope_mismatch: 422,
  invalid_session_request: 422,
  invalid_definition_snapshot: 409,
  worktree_parent_unresolved: 409,
  session_create_failed: 502,
  session_readback_failed: 502,
  parent_attribution_mismatch: 502,
  agent_not_applied: 502,
  model_not_applied: 502,
  prompt_failed: 502,
  ai_hr_unavailable: 503,
  lifecycle_audit_locked: 503,
  evaluation_record_conflict: 409,
  corrupt_lifecycle_audit: 500,
  corrupt_evaluation_record: 500,
  lifecycle_audit_write_failed: 500,
  lifecycle_audit_conflict: 500,
  lifecycle_evaluation_store_unavailable: 500,
  corrupt_library_index: 500,
  invalid_library_index: 500,
  corrupt_agent_snapshot: 500,
  library_locked: 503,
  snapshot_store_locked: 503,
};

const errorCode = (error) => {
  if (!(error instanceof Error)) return null;
  return error.code ? String(error.code) : null;
};

const errorMessage = (error) => (
  error instanceof Error ? error.message : 'Agent lifecycle request failed'
);

const respondWithError = (res, error) => {
  const code = errorCode(error);
  const status = code ? (STATUS_BY_CODE[code] ?? 500) : 500;
  if (status >= 500) {
    const message = errorMessage(error);
    console.error(`[agent-lifecycle] ${code ?? 'unexpected_error'}: ${message}`);
  }
  const payload = { error: status >= 500 ? 'Agent lifecycle request failed' : errorMessage(error) };
  if (code) payload.code = code;
  return res.status(status).json(payload);
};

const auditQuery = (query) => {
  const source = query ?? {};
  const result = {};
  if (source.definitionId !== undefined) result.definitionId = String(source.definitionId);
  if (source.agentName !== undefined) result.agentName = String(source.agentName);
  if (source.runId !== undefined) result.runId = String(source.runId);
  if (source.event !== undefined) result.event = String(source.event);
  if (source.limit !== undefined) {
    const limit = Number(source.limit);
    if (Number.isFinite(limit)) result.limit = limit;
  }
  return result;
};

export const registerAgentLifecycleRoutes = (app, dependencies) => {
  const { resolveOptionalProjectDirectory, getLifecycle } = dependencies;

  const withLifecycle = (handler) => async (req, res) => {
    try {
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error) return res.status(400).json({ error });
      return await handler(req, res, getLifecycle(directory ?? null));
    } catch (caught) {
      return respondWithError(res, caught);
    }
  };

  app.get('/api/agent-hr/lifecycle/caps', withLifecycle(async (_req, res, lifecycle) => {
    res.json({ caps: lifecycle.caps });
  }));

  app.get('/api/agent-hr/lifecycle/audit', withLifecycle(async (req, res, lifecycle) => {
    res.json(await lifecycle.listAudit(auditQuery(req.query)));
  }));

  // A gap creation returns 201 only when it saved a definition. A draft or a
  // reuse is a successful lifecycle answer, not an error, so it stays 200.
  app.post('/api/agent-hr/lifecycle/creations', parseJsonBody, withLifecycle(async (req, res, lifecycle) => {
    const result = await lifecycle.create(req.body);
    res.status(result.outcome === 'saved' ? 201 : 200).json(result);
  }));

  app.post('/api/agent-hr/lifecycle/definitions/:idOrName/instances', parseJsonBody, withLifecycle(async (req, res, lifecycle) => {
    const result = await lifecycle.instantiate(req.params.idOrName, req.body);
    res.status(201).json(result);
  }));

  app.get('/api/agent-hr/lifecycle/definitions/:idOrName/observation', withLifecycle(async (req, res, lifecycle) => {
    res.json(await lifecycle.observe(req.params.idOrName));
  }));

  app.post('/api/agent-hr/lifecycle/definitions/:idOrName/improvements', parseJsonBody, withLifecycle(async (req, res, lifecycle) => {
    res.status(201).json(await lifecycle.improve(req.params.idOrName, req.body));
  }));

  app.post('/api/agent-hr/lifecycle/definitions/:idOrName/rollback', parseJsonBody, withLifecycle(async (req, res, lifecycle) => {
    res.json(await lifecycle.rollback(req.params.idOrName, req.body));
  }));

  app.post('/api/agent-hr/lifecycle/definitions/:idOrName/retire', parseJsonBody, withLifecycle(async (req, res, lifecycle) => {
    res.json(await lifecycle.retire(req.params.idOrName, req.body));
  }));

  app.post('/api/agent-hr/lifecycle/definitions/:idOrName/usage', parseJsonBody, withLifecycle(async (req, res, lifecycle) => {
    res.json(await lifecycle.recordUsage(req.params.idOrName, req.body));
  }));
};
