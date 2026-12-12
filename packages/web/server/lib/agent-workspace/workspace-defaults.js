// Workspace-layer defaults applied once, before a run starts.
//
// Precedence is request-over-workspace: a value the caller supplied is never
// replaced. The resolver is pure so the route can persist exactly what it
// resolved without re-reading settings mid-start.
//
// Every workspace preference is resolved once here. Values that the request
// or a selected team already pins stay pinned; the remaining values are
// recorded in the immutable start snapshot so a later settings save cannot
// rewrite a running run.

const WORKSPACE_OUTPUT_FORMATS = new Set(['markdown', 'json', 'files']);

const isPlainObject = (value) => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const positiveNumber = (value) => (
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
);

const positiveInteger = (value) => (
  Number.isInteger(value) && value > 0 ? value : undefined
);

const nonEmptyString = (value) => (
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
);

/**
 * Apply the supported workspaceSettings fields to one start request.
 *
 * @param {object} input
 * @param {object} input.request validated route body (no anchor yet)
 * @param {object|undefined} input.workspaceSettings persisted workspaceSettings
 * @returns {{request: object, applied: string[]}}
 */
export const applyWorkspaceDefaults = ({ request, workspaceSettings } = {}) => {
  if (!isPlainObject(request)) throw new TypeError('a start request object is required');
  const settings = isPlainObject(workspaceSettings) ? workspaceSettings : {};
  const resolved = { ...request };
  let caps = isPlainObject(request.caps) ? { ...request.caps } : undefined;
  const applied = [];

  // An explicit team (or a fully bound lead) is run-layer choice and wins.
  // `auto: true` is the UI's "no team chosen" default, not a team selection,
  // so the workspace defaultTeam still applies there.
  const teamIsOpen = request.team === undefined && request.lead === undefined;
  const defaultTeam = nonEmptyString(settings.defaultTeam);
  if (teamIsOpen && defaultTeam !== undefined) {
    resolved.team = { teamId: defaultTeam };
    applied.push('defaultTeam');
  }

  const applyCap = (field, value) => {
    if (value === undefined) return;
    if (caps !== undefined && caps[field] !== undefined) return;
    if (caps === undefined) {
      caps = { [field]: value };
    } else {
      caps[field] = value;
    }
    resolved.caps = caps;
    applied.push(field);
  };

  // 0 means unlimited in the settings UI; the controller schema requires a
  // positive number, so 0 is "not set", not a cap of zero.
  applyCap('maxTokens', positiveNumber(settings.maxTokens));
  applyCap('maxCostUsd', positiveNumber(settings.maxCostUsd));
  applyCap('maxParallelMembers', positiveInteger(settings.maxParallelMembers));

  if (caps !== undefined && Object.keys(caps).length > 0) resolved.caps = caps;
  else if (caps !== undefined) delete resolved.caps;

  const workspace = {};
  const applyWorkspaceText = (field, value) => {
    const text = nonEmptyString(value);
    if (text === undefined) return;
    workspace[field] = text;
    applied.push(field);
  };
  applyWorkspaceText('defaultModel', settings.defaultModel);
  applyWorkspaceText('defaultVariant', settings.defaultVariant);
  applyWorkspaceText('defaultWorkflow', settings.defaultWorkflow);
  applyWorkspaceText('outputDirectory', settings.outputDirectory);
  if (WORKSPACE_OUTPUT_FORMATS.has(settings.outputFormat)) {
    workspace.outputFormat = settings.outputFormat;
    applied.push('outputFormat');
  }
  if (settings.notifications === true || settings.notifications === false) {
    workspace.notifications = settings.notifications;
    applied.push('notifications');
  }
  if (Array.isArray(settings.mcpServerNames)) {
    const names = [];
    for (const entry of settings.mcpServerNames) {
      const name = nonEmptyString(entry);
      if (name !== undefined && !names.includes(name)) names.push(name);
      if (names.length === 64) break;
    }
    if (names.length > 0) {
      workspace.mcpServerNames = Object.freeze(names);
      applied.push('mcpServerNames');
    }
  }
  if (isPlainObject(settings.modelTiers)) {
    const tiers = {};
    for (const tier of ['simple', 'mid', 'extreme']) {
      const value = nonEmptyString(settings.modelTiers[tier]);
      if (value !== undefined) tiers[tier] = value;
    }
    if (Object.keys(tiers).length > 0) {
      workspace.modelTiers = Object.freeze(tiers);
      applied.push('modelTiers');
    }
  }
  if (Object.keys(workspace).length > 0) resolved.workspace = Object.freeze(workspace);

  return Object.freeze({ request: resolved, applied: Object.freeze(applied) });
};
