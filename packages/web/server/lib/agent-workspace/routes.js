// Authenticated HTTP surface for the Agent Library.
//
// The store and version transition live in `library.js`; this module only
// resolves the request's project layer, projects the definition plus its
// derived read-only flags, and maps library errors to HTTP statuses. It adds no
// auth check: these routes are registered after the existing `/api` auth
// middleware, the same boundary every other Alcode management route uses.
//
// `AgentLibraryError` codes are the contract. Unknown failures answer a generic
// 500 so a stack trace or a filesystem path never reaches the client.

import express from 'express';

const parseJsonBody = express.json({ limit: '10mb' });

const STATUS_BY_CODE = {
  definition_not_found: 404,
  agent_config_not_found: 404,
  snapshot_not_found: 404,
  builtin_read_only: 409,
  builtin_requires_override: 409,
  definition_exists: 409,
  snapshot_conflict: 409,
  rollback_to_current: 409,
  definition_archived: 409,
  invalid_lifecycle_transition: 409,
  invalid_agent_library_input: 422,
  invalid_agent_name: 422,
  invalid_agent_config: 422,
  invalid_agent_parameters: 422,
  invalid_agent_model: 422,
  invalid_default_model: 422,
  invalid_agent_definition: 422,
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
  invalid_agent_hr_request: 422,
  empty_capability_request: 422,
  ai_hr_unavailable: 503,
  invalid_session_request: 422,
  invalid_definition_snapshot: 409,
  worktree_parent_unresolved: 409,
  session_create_failed: 502,
  session_readback_failed: 502,
  parent_attribution_mismatch: 502,
  agent_not_applied: 502,
  model_not_applied: 502,
  prompt_failed: 502,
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
  error instanceof Error ? error.message : 'Agent library request failed'
);

const respondWithError = (res, error) => {
  const code = errorCode(error);
  const status = code ? (STATUS_BY_CODE[code] ?? 500) : 500;
  if (status >= 500) {
    const message = errorMessage(error);
    console.error(`[agent-library] ${code ?? 'unexpected_error'}: ${message}`);
  }
  const payload = { error: status >= 500 ? 'Agent library request failed' : errorMessage(error) };
  if (code) payload.code = code;
  return res.status(status).json(payload);
};

const definitionView = (definition) => ({
  ...definition,
  isBuiltIn: definition.scope === 'builtin',
  readOnly: definition.scope === 'builtin',
});

const snapshotSummary = (snapshot) => ({
  snapshotId: snapshot.snapshotId,
  definitionId: snapshot.definitionId,
  definitionVersion: snapshot.definitionVersion,
  contentHash: snapshot.contentHash,
  capturedAt: snapshot.capturedAt,
  model: snapshot.model,
  tags: snapshot.tags,
  domains: snapshot.domains,
  sourceConfigHash: snapshot.sourceConfigHash,
});

const queryValues = (value) => {
  const raw = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
  return raw
    .flatMap((entry) => String(entry).split(','))
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
};

const queryText = (value) => {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === undefined || raw === null ? '' : String(raw).trim().toLowerCase();
};

const definitionHaystack = (definition, includeOutputContract) => {
  const parts = [
    definition.agentName,
    definition.displayName,
    definition.description,
    definition.evaluationStatus,
    ...definition.tags,
    ...definition.domains,
  ];
  if (includeOutputContract) {
    parts.push(
      definition.outputContract.format,
      definition.outputContract.description,
      ...definition.outputContract.requiredSections,
      ...definition.outputContract.acceptanceCriteria,
      ...definition.outputContract.requiredArtifacts.map((artifact) => artifact.kind),
    );
  }
  return parts.filter((part) => part !== undefined && part !== null && part !== '').join(' ').toLowerCase();
};

const filterDefinitions = (definitions, query) => {
  const terms = queryText(query.q ?? query.search);
  const tags = queryValues(query.tag);
  const domains = queryValues(query.domain);
  const roles = queryValues(query.role);
  const outputs = queryValues(query.output);
  const lifecycle = queryText(query.lifecycle);
  const scope = queryText(query.scope);

  return definitions.filter((definition) => {
    if (tags.some((tag) => !definition.tags.includes(tag))) return false;
    if (domains.some((domain) => !definition.domains.includes(domain))) return false;
    if (lifecycle && definition.lifecycle !== lifecycle) return false;
    if (scope && definition.scope !== scope) return false;

    // `role` is capability vocabulary, not a persisted field. It searches the
    // same library metadata AI HR uses for discovery (task 23).
    if (roles.length > 0) {
      const haystack = definitionHaystack(definition, false);
      if (roles.some((role) => !haystack.includes(role))) return false;
    }
    if (outputs.length > 0) {
      const haystack = definitionHaystack(definition, true);
      if (outputs.some((output) => !haystack.includes(output))) return false;
    }
    if (terms) {
      const haystack = definitionHaystack(definition, true);
      if (!haystack.includes(terms)) return false;
    }
    return true;
  });
};

export const registerAgentLibraryRoutes = (app, dependencies) => {
  const { resolveOptionalProjectDirectory, getLibrary, getAiHr } = dependencies;

  const withLibrary = (handler) => async (req, res) => {
    try {
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error) return res.status(400).json({ error });
      return await handler(req, res, getLibrary(directory ?? null));
    } catch (caught) {
      return respondWithError(res, caught);
    }
  };

  const withAiHr = (handler) => async (req, res) => {
    try {
      const { directory, error } = await resolveOptionalProjectDirectory(req);
      if (error) return res.status(400).json({ error });
      return await handler(req, res, getAiHr(directory ?? null));
    } catch (caught) {
      return respondWithError(res, caught);
    }
  };

  const rollback = async (library, idOrName, snapshotId) => {
    const current = await library.getDefinition(idOrName);
    const history = await library.listSnapshots(current.id);
    const target = snapshotId
      ? history.find((snapshot) => snapshot.snapshotId === snapshotId)
      : history.filter((snapshot) => snapshot.snapshotId !== current.currentSnapshotId).at(-1);
    const next = await library.rollbackDefinition(
      idOrName,
      snapshotId ? { snapshotId } : {},
    );
    return {
      definition: definitionView(next),
      restoredFrom: target
        ? { snapshotId: target.snapshotId, contentHash: target.contentHash }
        : null,
    };
  };

  app.get('/api/agent-library/definitions', withLibrary(async (req, res, library) => {
    const definitions = await library.listDefinitions();
    res.json({
      definitions: filterDefinitions(definitions, req.query ?? {}).map(definitionView),
    });
  }));

  app.post('/api/agent-library/definitions', parseJsonBody, withLibrary(async (req, res, library) => {
    const definition = await library.createDefinition(req.body);
    res.status(201).json({ definition: definitionView(definition) });
  }));

  // Adopting registers an existing config layer (including the optional
  // organization scope) without materializing a new prompt.
  app.post('/api/agent-library/definitions/adopt', parseJsonBody, withLibrary(async (req, res, library) => {
    const definition = await library.adoptDefinition(req.body);
    res.json({ definition: definitionView(definition) });
  }));

  app.get('/api/agent-library/definitions/:idOrName', withLibrary(async (req, res, library) => {
    const definition = await library.getDefinition(req.params.idOrName);
    res.json({ definition: definitionView(definition) });
  }));

  app.patch('/api/agent-library/definitions/:idOrName', parseJsonBody, withLibrary(async (req, res, library) => {
    const definition = await library.updateDefinition(req.params.idOrName, req.body);
    res.json({ definition: definitionView(definition) });
  }));

  app.post('/api/agent-library/definitions/:idOrName/override', parseJsonBody, withLibrary(async (req, res, library) => {
    const definition = await library.overrideDefinition(req.params.idOrName, req.body);
    res.status(201).json({ definition: definitionView(definition) });
  }));

  app.post('/api/agent-library/definitions/:idOrName/duplicate', parseJsonBody, withLibrary(async (req, res, library) => {
    const definition = await library.duplicateDefinition(req.params.idOrName, req.body);
    res.status(201).json({ definition: definitionView(definition) });
  }));

  app.post('/api/agent-library/definitions/:idOrName/disable', withLibrary(async (req, res, library) => {
    const definition = await library.disableDefinition(req.params.idOrName);
    res.json({ definition: definitionView(definition) });
  }));

  app.post('/api/agent-library/definitions/:idOrName/enable', withLibrary(async (req, res, library) => {
    const definition = await library.enableDefinition(req.params.idOrName);
    res.json({ definition: definitionView(definition) });
  }));

  app.post('/api/agent-library/definitions/:idOrName/archive', withLibrary(async (req, res, library) => {
    const definition = await library.archiveDefinition(req.params.idOrName);
    res.json({ definition: definitionView(definition) });
  }));

  app.post('/api/agent-library/definitions/:idOrName/rollback', parseJsonBody, withLibrary(async (req, res, library) => {
    const requestedSnapshotId = req.body?.snapshotId;
    const hasSnapshotId = requestedSnapshotId !== undefined && requestedSnapshotId !== null;
    res.json(await rollback(library, req.params.idOrName, hasSnapshotId ? requestedSnapshotId : undefined));
  }));

  app.get('/api/agent-library/definitions/:idOrName/snapshots', withLibrary(async (req, res, library) => {
    const definition = await library.getDefinition(req.params.idOrName);
    const snapshots = await library.listSnapshots(definition.id);
    res.json({
      definition: definitionView(definition),
      snapshots: snapshots.map(snapshotSummary),
    });
  }));

  app.get('/api/agent-library/definitions/:idOrName/snapshots/:snapshotId', withLibrary(async (req, res, library) => {
    const definition = await library.getDefinition(req.params.idOrName);
    const snapshot = await library.getSnapshot(definition.id, req.params.snapshotId);
    res.json({ definition: definitionView(definition), snapshot });
  }));

  // Selecting a version is an explicit rollback to that exact snapshot. The
  // old snapshot id/hash are returned in `restoredFrom`; the new current
  // version stays append-only, matching `library.rollbackDefinition`.
  app.post('/api/agent-library/definitions/:idOrName/snapshots/:snapshotId/select', withLibrary(async (req, res, library) => {
    res.json(await rollback(library, req.params.idOrName, req.params.snapshotId));
  }));

  // AI HR discovery and its visible session. The service is injected so this
  // module stays a thin authenticated projection: it never writes the library
  // and never constructs a session itself. When a deployment does not provide
  // the service, the routes stay absent rather than exposing a half-wired API.
  if (getAiHr instanceof Function) {
    app.post('/api/agent-hr/discovery', parseJsonBody, withAiHr(async (req, res, aiHr) => {
      res.json(await aiHr.search(req.body));
    }));

    app.post('/api/agent-hr/sessions', parseJsonBody, withAiHr(async (req, res, aiHr) => {
      res.status(201).json(await aiHr.openSession(req.body));
    }));
  }
};
