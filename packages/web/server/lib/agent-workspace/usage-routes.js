// Authenticated HTTP surface for run-scoped workspace usage.
//
// The accounting and cap verdict live in `usage.js`; this module only maps the
// named errors to statuses and returns the same snapshot the workspace run
// record uses, so the Usage page and the workspace surface cannot disagree.
// It adds no auth check: register it after the existing `/api` auth middleware,
// beside the Agent Library and workspace team routes.

const STATUS_BY_CODE = {
  invalid_workspace_usage_request: 422,
  workspace_usage_run_not_found: 404,
  workspace_usage_run_corrupt: 500,
};

const errorCode = (error) => {
  if (!(error instanceof Error)) return null;
  return error.code ? String(error.code) : null;
};

const errorMessage = (error) => (
  error instanceof Error ? error.message : 'Workspace usage request failed'
);

const respondWithError = (res, error) => {
  const code = errorCode(error);
  const status = code ? (STATUS_BY_CODE[code] ?? 500) : 500;
  if (status >= 500) console.error(`[workspace-usage] ${code ?? 'unexpected_error'}: ${errorMessage(error)}`);
  const payload = { error: status >= 500 ? 'Workspace usage request failed' : errorMessage(error) };
  if (code) payload.code = code;
  return res.status(status).json(payload);
};

export const registerWorkspaceUsageRoutes = (app, dependencies) => {
  const { getUsageService } = dependencies;
  if (!(getUsageService instanceof Function)) {
    throw new TypeError('registerWorkspaceUsageRoutes requires getUsageService');
  }

  const withService = (handler) => async (req, res) => {
    try {
      return await handler(req, res, getUsageService(req));
    } catch (error) {
      return respondWithError(res, error);
    }
  };

  app.get('/api/agent-workspace/usage', withService(async (req, res, service) => {
    const rawLimit = Array.isArray(req.query?.limit) ? req.query.limit[0] : req.query?.limit;
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
      const error = new Error('limit must be a positive integer');
      error.code = 'invalid_workspace_usage_request';
      throw error;
    }
    res.json(await service.listRuns(limit === undefined ? {} : { limit }));
  }));

  app.get('/api/agent-workspace/usage/:teamRunId', withService(async (req, res, service) => {
    res.json(await service.snapshot(req.params.teamRunId));
  }));
};
