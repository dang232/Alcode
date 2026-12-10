/**
 * workspace-agents.js — the Agent Workspace's own agent roster.
 *
 * A workspace run must not inherit the chat's current agent. Every built-in
 * pack role becomes a first-class agent with the prompt for its region of
 * work: the workspace owns the roster, the prompt and the model binding, and
 * no catalog agent (atlas, sisyphus, hephaestus, ...) is attached to a run.
 *
 * Provisioning is idempotent and never overwrites: an agent that already has
 * a library definition is reused as-is, so a user's edit of a workspace agent
 * survives every restart and every pack refresh. Creation goes through the
 * Agent Library, which is the owning writer for the agent config and its
 * immutable snapshot; teams.js resolves members through that snapshot, so a
 * team cannot reference an agent the library does not know.
 *
 * The model binding stays explicit. A new agent has no built-in model chain,
 * so the library would refuse a model-less definition. The pack role's
 * catalog analogue supplies the first model in its chain; an explicit
 * workspace default model wins over it. The identity and the prompt are new;
 * only the model selection is inherited so a first run works on a machine
 * that never configured a workspace default.
 */
import { NATIVE_AGENT_MODEL_CHAINS } from '../agents/omo-native-catalog.bundle.js';
import { WORKSPACE_ROOM_GUIDE } from './room-fanout.js';
import { asNonEmptyString } from '../shared/guards.js';

const WORKSPACE_AGENT_PREFIX = 'workspace';

/** The agent every ULW / mass-ulw run session runs as, instead of the chat's agent. */
export const ULW_LEAD_AGENT = 'workspace-ulw-lead';

/** Role record for the ULW lead, provisioned on demand by the run surface. */
export const ULW_LEAD_ROLE = Object.freeze({
  key: 'ulw-lead',
  agentName: ULW_LEAD_AGENT,
  title: 'ULW run lead',
  catalogAgent: 'atlas',
  prompt: [
    'You are the lead of one ULW run inside Alcode.',
    'Your region of work is the run brief: decompose it into dependency-ordered lanes,',
    'hand each lane to a child with a self-contained instruction and a disjoint write area,',
    'then integrate and verify the combined result against the brief.',
    'Do not inherit or impersonate another agent; this run owns its own plan and evidence.',
    'Report the lanes, what each produced, the verification you ran with its exit codes,',
    'and every residual risk. Never claim a result you did not observe.',
  ].join(' '),
});

class WorkspaceAgentProvisionError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'WorkspaceAgentProvisionError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

/** `workspace-<pack>-<role>`; safe for the agent-name contract (letters, digits, `-`, `.`, `_`). */
export const workspaceAgentName = (pack, roleKey) => {
  const slug = `${pack}-${roleKey}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `${WORKSPACE_AGENT_PREFIX}-${slug}`;
};

/** The model a catalog agent would resolve, as `provider/model`. */
const builtinChainModel = (agentName) => {
  const chain = NATIVE_AGENT_MODEL_CHAINS?.[agentName];
  if (!Array.isArray(chain)) return null;
  for (const entry of chain) {
    const modelID = asNonEmptyString(entry?.model);
    const providers = Array.isArray(entry?.providers) ? entry.providers : [];
    for (const provider of providers) {
      const providerID = asNonEmptyString(provider);
      if (modelID && providerID) return `${providerID}/${modelID}`;
    }
  }
  return null;
};

const modelForRole = (role, defaultModel) => {
  const explicit = asNonEmptyString(role?.model);
  if (explicit !== null) return explicit;
  const workspaceDefault = asNonEmptyString(defaultModel);
  if (workspaceDefault !== null) return workspaceDefault;
  const inherited = builtinChainModel(role?.catalogAgent);
  if (inherited !== null) return inherited;
  return builtinChainModel('atlas');
};

/**
 * Create every pack role's workspace agent once.
 *
 * @param {object} input
 * @param {object} input.agentLibrary Agent Library exposing `listDefinitions` and `createDefinition`.
 * @param {object[]} input.roles Pack roles; each names `agentName`, `key`, `title`, `prompt` and an optional `catalogAgent`/`model`.
 * @param {string} input.pack Pack id used in the agent name and the display label.
 * @param {string} [input.packDisplayName]
 * @param {string} [input.defaultModel] Workspace default model, `provider/model`; wins over the inherited one.
 * @returns {Promise<{created: string[], reused: string[]}>}
 */
export const ensureWorkspaceAgents = async ({
  agentLibrary,
  roles,
  pack,
  packDisplayName,
  defaultModel,
} = {}) => {
  if (agentLibrary === undefined || agentLibrary === null) {
    throw new WorkspaceAgentProvisionError('the workspace agent roster requires the Agent Library', 'workspace_agents_invalid_dependency');
  }
  if (!(agentLibrary.listDefinitions instanceof Function) || !(agentLibrary.createDefinition instanceof Function)) {
    throw new WorkspaceAgentProvisionError('the Agent Library exposes no list/create operation', 'workspace_agents_invalid_dependency');
  }
  if (!Array.isArray(roles) || roles.length === 0) {
    throw new WorkspaceAgentProvisionError('the workspace agent roster requires at least one role', 'workspace_agents_invalid_roles');
  }

  const existing = new Set((await agentLibrary.listDefinitions()).map((definition) => definition.agentName));
  const label = asNonEmptyString(packDisplayName) ?? asNonEmptyString(pack) ?? 'Workspace';
  const created = [];
  const reused = [];
  const updated = [];

  for (const role of roles) {
    const agentName = asNonEmptyString(role?.agentName);
    const rolePrompt = asNonEmptyString(role?.prompt);
    const title = asNonEmptyString(role?.title) ?? agentName;
    if (agentName === null || rolePrompt === null) {
      throw new WorkspaceAgentProvisionError(
        `the ${label} pack has a role without an agent name or prompt`,
        'workspace_agents_invalid_roles',
        { pack, role: role?.key ?? null },
      );
    }
    const prompt = `${rolePrompt} ${WORKSPACE_ROOM_GUIDE}`;
    if (existing.has(agentName)) {
      reused.push(agentName);
      // A definition still at version 1 and untouched since creation is the
      // text this function wrote, not the user's. Rewriting only that case
      // moves the room rule into existing installs without clobbering an edit.
      if (agentLibrary.updateDefinition instanceof Function && agentLibrary.getDefinition instanceof Function) {
        const record = await agentLibrary.getDefinition(agentName);
        const untouched = record !== null
          && record !== undefined
          && record.definitionVersion === 1
          && record.updatedAt === record.createdAt;
        if (untouched) {
          await agentLibrary.updateDefinition(agentName, {
            config: { system: prompt },
            description: `${title} for the ${label} workspace team.`,
          });
          updated.push(agentName);
        }
      }
      continue;
    }
    const model = modelForRole(role, defaultModel);
    if (model === null) {
      throw new WorkspaceAgentProvisionError(
        `workspace agent ${agentName} has no model: set a workspace default model, or give the role an explicit model`,
        'workspace_agent_model_unresolved',
        { pack, agentName },
      );
    }
    await agentLibrary.createDefinition({
      agentName,
      displayName: `${label} · ${title}`,
      description: `${title} for the ${label} workspace team.`,
      config: {
        description: `${title} for the ${label} workspace team.`,
        system: prompt,
        mode: 'all',
        model,
      },
      tags: ['workspace', pack],
      domains: [pack],
    });
    created.push(agentName);
  }

  return { created, reused, updated };
};
