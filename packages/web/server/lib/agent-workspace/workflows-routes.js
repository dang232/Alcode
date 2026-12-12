// Authenticated HTTP surface for workspace workflow records.
//
// The workflow store and its version transitions live in `workflows.js`; this
// module only resolves the request's project layer and maps named store errors
// to HTTP statuses. It adds no auth check: these routes are registered after
// the same `/api` auth middleware as the Agent Library and team routes.
import express from 'express';

const parseJsonBody = express.json({ limit: '2mb' });

const STATUS_BY_CODE = {
  workflow_not_found: 404,
  workflow_snapshot_not_found: 404,
  agent_definition_not_found: 404,
  workflow_exists: 409,
  workflow_archived: 409,
  workflow_builtin_read_only: 409,
  workflow_snapshot_conflict: 409,
  agent_definition_not_active: 409,
  invalid_workflow_input: 422,
  invalid_workflow_definition: 422,
  workflow_fanout_exceeded: 422,
  workflow_snapshot_mismatch: 422,
  invalid_workflow_index: 500,
  corrupt_workflow_index: 500,
  corrupt_workflow_snapshot: 500,
  workflow_locked: 503,
};

const errorCode = (error) => {
  if (!(error instanceof Error)) return null;
  return error.code ? String(error.code) : null;
};

const errorMessage = (error) => (
  error instanceof Error ? error.message : 'Workspace workflow request failed'
);

const respondWithError = (res, error) => {
  const code = errorCode(error);
  const status = code ? (STATUS_BY_CODE[code] ?? 500) : 500;
  if (status >= 500) {
    console.error(`[workspace-workflows] ${code ?? 'unexpected_error'}: ${errorMessage(error)}`);
  }
  const payload = { error: status >= 500 ? 'Workspace workflow request failed' : errorMessage(error) };
  if (code) payload.code = code;
  return res.status(status).json(payload);
};

const snapshotSummary = (snapshot) => ({
  snapshotId: snapshot.snapshotId,
  snapshotHash: snapshot.snapshotHash,
  capturedAt: snapshot.capturedAt,
  definitionVersion: snapshot.content.definitionVersion,
  name: snapshot.content.name,
  lifecycle: snapshot.content.lifecycle,
});

export const registerWorkspaceWorkflowRoutes = (app, dependencies) => {
  const { resolveOptionalProjectDirectory, getWorkflowRegistry } = dependencies;

  const withRegistry = (handler) => async (req, res) => {
    try {
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error) return res.status(400).json({ error });
      const registry = await getWorkflowRegistry(directory ?? null);
      return await handler(req, res, registry);
    } catch (caught) {
      return respondWithError(res, caught);
    }
  };

  app.get('/api/agent-workspace/workflows', withRegistry(async (_req, res, registry) => {
    res.json({ workflows: await registry.listWorkflows() });
  }));

  app.post('/api/agent-workspace/workflows', parseJsonBody, withRegistry(async (req, res, registry) => {
    const workflow = await registry.createWorkflow(req.body);
    res.status(201).json({ workflow });
  }));

  app.get('/api/agent-workspace/workflows/:idOrName', withRegistry(async (req, res, registry) => {
    res.json({ workflow: await registry.getWorkflow(req.params.idOrName) });
  }));

  app.patch('/api/agent-workspace/workflows/:idOrName', parseJsonBody, withRegistry(async (req, res, registry) => {
    res.json({ workflow: await registry.updateWorkflow(req.params.idOrName, req.body) });
  }));

  app.post('/api/agent-workspace/workflows/:idOrName/clone', parseJsonBody, withRegistry(async (req, res, registry) => {
    const workflow = await registry.cloneWorkflow(req.params.idOrName, req.body);
    res.status(201).json({ workflow });
  }));

  app.post('/api/agent-workspace/workflows/:idOrName/archive', withRegistry(async (req, res, registry) => {
    res.json({ workflow: await registry.archiveWorkflow(req.params.idOrName) });
  }));

  app.post('/api/agent-workspace/workflows/:idOrName/materialize', parseJsonBody, withRegistry(async (req, res, registry) => {
    const snapshotId = req.body?.snapshotId;
    res.json(await registry.materializeWorkflow(
      req.params.idOrName,
      snapshotId === undefined || snapshotId === null ? undefined : snapshotId,
    ));
  }));

  app.get('/api/agent-workspace/workflows/:idOrName/snapshots', withRegistry(async (req, res, registry) => {
    const workflow = await registry.getWorkflow(req.params.idOrName);
    const snapshots = await registry.listWorkflowSnapshots(req.params.idOrName);
    res.json({ workflow, snapshots: snapshots.map(snapshotSummary) });
  }));

  app.get('/api/agent-workspace/workflows/:idOrName/snapshots/:snapshotId', withRegistry(async (req, res, registry) => {
    const workflow = await registry.getWorkflow(req.params.idOrName);
    const snapshot = await registry.getWorkflowSnapshot(req.params.idOrName, req.params.snapshotId);
    res.json({ workflow, snapshot });
  }));

  app.post('/api/agent-workspace/workflows/:idOrName/snapshots/:snapshotId/materialize', withRegistry(async (req, res, registry) => {
    res.json(await registry.materializeWorkflow(req.params.idOrName, req.params.snapshotId));
  }));

  // Saves the exact immutable snapshot a successful run used as a new editable
  // template; the source workflow history is untouched.
  app.post('/api/agent-workspace/workflows/:idOrName/snapshots/:snapshotId/save-as-template', parseJsonBody, withRegistry(async (req, res, registry) => {
    const workflow = await registry.saveSnapshotAsTemplate(
      req.params.idOrName,
      req.params.snapshotId,
      req.body ?? {},
    );
    res.status(201).json({ workflow });
  }));

  // Resolves the exact workflow version (and its immutable snapshot) a run
  // selected, before any task or session is created.
  app.post('/api/agent-workspace/workflows/:idOrName/run-plan', parseJsonBody, withRegistry(async (req, res, registry) => {
    const selection = { workflowId: req.params.idOrName };
    if (req.body?.snapshotId !== undefined && req.body.snapshotId !== null) selection.snapshotId = req.body.snapshotId;
    if (req.body?.definitionVersion !== undefined && req.body.definitionVersion !== null) {
      selection.definitionVersion = req.body.definitionVersion;
    }
    res.json(await registry.resolveRunWorkflow(selection));
  }));
};
