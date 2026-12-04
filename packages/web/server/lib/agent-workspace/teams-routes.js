// Authenticated HTTP surface for workspace team records.
//
// The team store and its version transitions live in `teams.js`; this module
// only resolves the request's project layer and maps named store errors to HTTP
// statuses. It adds no auth check: these routes are registered after the same
// `/api` auth middleware as the Agent Library routes.
import express from 'express';

const parseJsonBody = express.json({ limit: '2mb' });

const STATUS_BY_CODE = {
  team_not_found: 404,
  team_snapshot_not_found: 404,
  agent_definition_not_found: 404,
  agent_snapshot_not_found: 404,
  team_exists: 409,
  team_archived: 409,
  team_builtin_read_only: 409,
  team_snapshot_conflict: 409,
  agent_definition_not_active: 409,
  invalid_team_input: 422,
  invalid_team_definition: 422,
  invalid_team_index: 500,
  team_cap_exceeds_legacy_limit: 422,
  team_member_cap_exceeded: 422,
  team_has_no_specialists: 422,
  agent_snapshot_mismatch: 422,
  corrupt_team_index: 500,
  corrupt_team_snapshot: 500,
  team_locked: 503,
};

const errorCode = (error) => {
  if (!(error instanceof Error)) return null;
  return error.code ? String(error.code) : null;
};

const errorMessage = (error) => (
  error instanceof Error ? error.message : 'Workspace team request failed'
);

const respondWithError = (res, error) => {
  const code = errorCode(error);
  const status = code ? (STATUS_BY_CODE[code] ?? 500) : 500;
  if (status >= 500) {
    console.error(`[workspace-teams] ${code ?? 'unexpected_error'}: ${errorMessage(error)}`);
  }
  const payload = { error: status >= 500 ? 'Workspace team request failed' : errorMessage(error) };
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

export const registerWorkspaceTeamRoutes = (app, dependencies) => {
  const { resolveOptionalProjectDirectory, getTeamRegistry } = dependencies;

  const withRegistry = (handler) => async (req, res) => {
    try {
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error) return res.status(400).json({ error });
      const registry = await getTeamRegistry(directory ?? null);
      return await handler(req, res, registry);
    } catch (caught) {
      return respondWithError(res, caught);
    }
  };

  app.get('/api/agent-workspace/teams', withRegistry(async (_req, res, registry) => {
    res.json({ teams: await registry.listTeams() });
  }));

  app.post('/api/agent-workspace/teams', parseJsonBody, withRegistry(async (req, res, registry) => {
    const team = await registry.createTeam(req.body);
    res.status(201).json({ team });
  }));

  app.get('/api/agent-workspace/teams/:idOrName', withRegistry(async (req, res, registry) => {
    res.json({ team: await registry.getTeam(req.params.idOrName) });
  }));

  app.patch('/api/agent-workspace/teams/:idOrName', parseJsonBody, withRegistry(async (req, res, registry) => {
    res.json({ team: await registry.updateTeam(req.params.idOrName, req.body) });
  }));

  app.post('/api/agent-workspace/teams/:idOrName/clone', parseJsonBody, withRegistry(async (req, res, registry) => {
    const team = await registry.cloneTeam(req.params.idOrName, req.body);
    res.status(201).json({ team });
  }));

  app.post('/api/agent-workspace/teams/:idOrName/archive', withRegistry(async (req, res, registry) => {
    res.json({ team: await registry.archiveTeam(req.params.idOrName) });
  }));

  app.post('/api/agent-workspace/teams/:idOrName/materialize', withRegistry(async (req, res, registry) => {
    res.json(await registry.materializeTeam(req.params.idOrName));
  }));

  app.get('/api/agent-workspace/teams/:idOrName/snapshots', withRegistry(async (req, res, registry) => {
    const team = await registry.getTeam(req.params.idOrName);
    const snapshots = await registry.listTeamSnapshots(req.params.idOrName);
    res.json({ team, snapshots: snapshots.map(snapshotSummary) });
  }));

  app.get('/api/agent-workspace/teams/:idOrName/snapshots/:snapshotId', withRegistry(async (req, res, registry) => {
    const team = await registry.getTeam(req.params.idOrName);
    const snapshot = await registry.getTeamSnapshot(req.params.idOrName, req.params.snapshotId);
    res.json({ team, snapshot });
  }));

  app.post('/api/agent-workspace/teams/:idOrName/snapshots/:snapshotId/materialize', withRegistry(async (req, res, registry) => {
    res.json(await registry.materializeTeamSnapshot(req.params.idOrName, req.params.snapshotId));
  }));

  // Resolves the exact run plan (lead, ordered specialists, models, bounds)
  // before any spawn. The workspace controller consumes the same method.
  app.post('/api/agent-workspace/teams/:idOrName/run-plan', parseJsonBody, withRegistry(async (req, res, registry) => {
    const snapshotId = req.body?.snapshotId;
    const selection = { teamId: req.params.idOrName };
    if (snapshotId !== undefined && snapshotId !== null) selection.snapshotId = snapshotId;
    res.json(await registry.resolveRunTeam(selection));
  }));
};
