// Agent Library: the current definition record plus immutable version history.
//
// The current definition is a library record in
// `<dataDir>/agent-library/index.json`. It references the existing OpenCode
// agent config by `agentName`; the prompt/model/parameters stay in the `.md`
// or `opencode.json` layer that OpenCode reads. Every mutation that changes the
// definition (create, edit, duplicate, lifecycle change, rollback, or a
// detected external override) writes a new `AgentDefinitionSnapshot` under
// `<dataDir>/agent-library/snapshots/<definitionId>/` and moves the record's
// `definitionVersion` forward. Snapshots are append-only; a historical run can
// still read its snapshot after the current definition is edited or deleted.
//
// The library reuses the owning writer (`createAgent`/`updateAgent`/
// `deleteAgent`) instead of materializing prompts itself. A built-in record is
// read-only: changing it requires an explicit override that writes the
// user-level `.md` through `updateAgent` and turns the record into a personal
// definition (or duplicating it under a new name). A user-level `.md` that
// already exists for a built-in name wins through `getAgentConfig` and is
// adopted by `refresh`/`initialize`.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import {
  createAgent,
  deleteAgent,
  getAgentConfig,
  updateAgent,
} from '../opencode/agents.js';
import { formatModelSelection, parseModelSelection } from '../opencode/config-v2.js';
import { isPromptFileReference, resolvePromptFilePath } from '../opencode/shared.js';
import { writeFileAtomic } from '../opencode/atomic-write.js';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import { asNonEmptyString, isRecord, isString } from '../shared/guards.js';
import {
  NATIVE_AGENT_MODEL_CHAINS,
  NATIVE_STATIC_AGENT_KEYS,
} from '../agents/omo-native-catalog.bundle.js';
import {
  AgentDefinitionSchema,
  snapshotContentHash,
} from './contracts.js';
import { createAgentSnapshotStore, AgentSnapshotStoreError } from './snapshots.js';

const LIBRARY_VERSION = 1;
const LIBRARY_DIR_NAME = 'agent-library';
const INDEX_FILE_NAME = 'index.json';
const SAFE_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

const LIFECYCLES = ['draft', 'active', 'disabled', 'archived'];
const MUTABLE_SCOPES = ['personal', 'project', 'organization'];
const PRECEDENCE_ORDER = ['run', 'project', 'team', 'agent', 'workspace', 'builtin'];
const DEFAULT_OUTPUT_CONTRACT = {
  format: 'markdown',
  requiredSections: [],
  requiredArtifacts: [],
  acceptanceCriteria: [],
};
const LIFECYCLE_TRANSITIONS = {
  draft: ['active', 'disabled', 'archived'],
  active: ['disabled', 'archived'],
  disabled: ['active', 'archived'],
  archived: [],
};

const NonEmptyStringSchema = z.string().trim().min(1);
const MutableScopeSchema = z.enum(MUTABLE_SCOPES);
const LifecycleSchema = z.enum(LIFECYCLES);
const EvaluationStatusSchema = z.enum(['unrated', 'pending', 'passed', 'failed']);
const ConfigObjectSchema = z.record(z.string(), z.unknown());
const SkillOrKnowledgeSchema = z.array(z.record(z.string(), z.unknown()));

const CreateDefinitionInputSchema = z.object({
  agentName: NonEmptyStringSchema,
  displayName: NonEmptyStringSchema.optional(),
  description: z.string().optional(),
  scope: MutableScopeSchema.default('personal'),
  config: ConfigObjectSchema,
  lifecycle: z.enum(['draft', 'active']).default('active'),
  tags: z.array(NonEmptyStringSchema).optional(),
  domains: z.array(NonEmptyStringSchema).optional(),
  outputContract: ConfigObjectSchema.optional(),
  evaluationStatus: EvaluationStatusSchema.optional(),
  skills: SkillOrKnowledgeSchema.optional(),
  knowledge: SkillOrKnowledgeSchema.optional(),
  precedence: ConfigObjectSchema.optional(),
}).strict();

const UpdateDefinitionInputSchema = z.object({
  config: ConfigObjectSchema.optional(),
  displayName: NonEmptyStringSchema.optional(),
  description: z.string().optional(),
  tags: z.array(NonEmptyStringSchema).optional(),
  domains: z.array(NonEmptyStringSchema).optional(),
  outputContract: ConfigObjectSchema.optional(),
  evaluationStatus: EvaluationStatusSchema.optional(),
  skills: SkillOrKnowledgeSchema.optional(),
  knowledge: SkillOrKnowledgeSchema.optional(),
  precedence: ConfigObjectSchema.optional(),
}).strict();

const DuplicateDefinitionInputSchema = z.object({
  agentName: NonEmptyStringSchema.optional(),
  displayName: NonEmptyStringSchema.optional(),
  scope: z.enum(['personal', 'project']).default('personal'),
}).strict();

const AdoptDefinitionInputSchema = z.object({
  agentName: NonEmptyStringSchema,
  scope: MutableScopeSchema.default('personal'),
  displayName: NonEmptyStringSchema.optional(),
  description: z.string().optional(),
  tags: z.array(NonEmptyStringSchema).optional(),
  domains: z.array(NonEmptyStringSchema).optional(),
  outputContract: ConfigObjectSchema.optional(),
  evaluationStatus: EvaluationStatusSchema.optional(),
  skills: SkillOrKnowledgeSchema.optional(),
  knowledge: SkillOrKnowledgeSchema.optional(),
  precedence: ConfigObjectSchema.optional(),
}).strict();

const OverrideDefinitionInputSchema = z.object({
  config: ConfigObjectSchema,
}).strict();

const RollbackDefinitionInputSchema = z.object({
  snapshotId: NonEmptyStringSchema.optional(),
}).strict();

const AgentParametersSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  maxTokens: z.number().int().positive().optional(),
  reasoning: NonEmptyStringSchema.optional(),
  reasoningEffort: NonEmptyStringSchema.optional(),
  thinking: z.object({
    type: z.enum(['enabled', 'disabled']),
    budgetTokens: z.number().int().positive().optional(),
  }).strict().optional(),
}).strict();

const AgentLibraryIndexSchema = z.object({
  version: z.literal(LIBRARY_VERSION),
  updatedAt: z.number().int().positive(),
  definitions: z.array(AgentDefinitionSchema),
}).strict().superRefine((index, context) => {
  const ids = new Set();
  const names = new Set();
  for (const [position, definition] of index.definitions.entries()) {
    if (ids.has(definition.id)) {
      context.addIssue({ code: 'custom', message: `duplicate definition id: ${definition.id}`, path: ['definitions', position, 'id'] });
    }
    if (names.has(definition.agentName)) {
      context.addIssue({ code: 'custom', message: `duplicate agentName: ${definition.agentName}`, path: ['definitions', position, 'agentName'] });
    }
    if (definition.id !== expectedDefinitionIdForAgentName(definition.agentName)) {
      context.addIssue({ code: 'custom', message: `definition id does not match agentName: ${definition.id}`, path: ['definitions', position, 'id'] });
    }
    ids.add(definition.id);
    names.add(definition.agentName);
  }
});

class AgentLibraryError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.name = 'AgentLibraryError';
    this.code = code;
  }
}

function isEnoent(error) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function parseInput(schema, input, label) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new AgentLibraryError(
      `${label} input is invalid: ${parsed.error.message}`,
      'invalid_agent_library_input',
    );
  }
  return parsed.data;
}

function assertSafeAgentName(agentName) {
  const name = asNonEmptyString(agentName);
  if (
    !name
    || name.length > 200
    || name.includes('\\')
    || name.includes('\0')
    || path.isAbsolute(name)
    || !SAFE_AGENT_NAME.test(name)
    || name.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new AgentLibraryError(`agentName is not safe: ${String(agentName)}`, 'invalid_agent_name');
  }
  return name;
}

function expectedDefinitionIdForAgentName(agentName) {
  return `def_${createHash('sha256').update(agentName).digest('hex').slice(0, 24)}`;
}

export function definitionIdForAgentName(agentName) {
  return expectedDefinitionIdForAgentName(assertSafeAgentName(agentName));
}

function snapshotIdFactory() {
  return `snap_${randomUUID()}`;
}

function scopeForConfig(configInfo, currentScope) {
  if (configInfo.source === 'catalog') {
    return currentScope === 'organization' ? 'organization' : 'builtin';
  }
  if (configInfo.source === 'md' || configInfo.source === 'json') {
    if (configInfo.scope === 'project') return 'project';
    if (currentScope === 'organization') return 'organization';
    return 'personal';
  }
  throw new AgentLibraryError(`agent config source is unsupported: ${String(configInfo.source)}`, 'invalid_agent_config');
}

function precedenceForScope(scope) {
  const effectiveLayer = scope === 'builtin'
    ? 'builtin'
    : scope === 'project'
      ? 'project'
      : scope === 'organization'
        ? 'workspace'
        : 'agent';
  return { order: [...PRECEDENCE_ORDER], effectiveLayer };
}

function parametersFromConfig(config) {
  const request = isRecord(config.request) ? config.request : {};
  const body = isRecord(request.body) ? request.body : {};
  const candidate = {
    temperature: body.temperature,
    top_p: body.top_p,
    maxTokens: body.maxTokens ?? body.max_tokens,
    reasoning: body.reasoning,
    reasoningEffort: body.reasoningEffort,
    thinking: body.thinking,
  };
  const definedCandidate = Object.fromEntries(
    Object.entries(candidate).filter(([, value]) => value !== undefined),
  );
  const parsed = AgentParametersSchema.safeParse(definedCandidate);
  if (!parsed.success) {
    throw new AgentLibraryError(
      `agent request parameters are invalid: ${parsed.error.message}`,
      'invalid_agent_parameters',
    );
  }
  return parsed.data;
}

function modelFromConfig({ agentName, config, resolveDefaultModel, builtinModelChains }) {
  const declared = asNonEmptyString(config.model);
  if (declared) {
    const parsed = parseModelSelection(declared);
    if (!parsed) {
      throw new AgentLibraryError(`agent model is not a provider/model binding: ${declared}`, 'invalid_agent_model');
    }
    const model = formatModelSelection(parsed);
    const resolution = { model, provenance: 'override' };
    if (parsed.variant) resolution.variant = parsed.variant;
    return {
      model: parsed,
      resolution,
      fallback: { policy: 'none', entries: [] },
    };
  }

  const chain = builtinModelChains[agentName];
  if (Array.isArray(chain) && chain.length > 0) {
    const entries = [];
    for (const item of chain) {
      if (!isRecord(item) || !Array.isArray(item.providers)) continue;
      const modelID = asNonEmptyString(item.model);
      if (!modelID) continue;
      const variant = asNonEmptyString(item.variant);
      for (const rawProvider of item.providers) {
        const provider = asNonEmptyString(rawProvider);
        if (!provider) continue;
        const selection = { providerID: provider, modelID };
        if (variant) selection.variant = variant;
        const entry = {
          model: formatModelSelection(selection),
          provenance: 'provider-fallback',
        };
        if (variant) entry.variant = variant;
        entries.push(entry);
      }
    }
    if (entries.length > 0) {
      const head = parseModelSelection(entries[0].model);
      if (!head) throw new AgentLibraryError(`built-in model chain for ${agentName} is malformed`, 'invalid_agent_model');
      const resolution = {
        model: entries[0].model,
        provenance: 'provider-fallback',
        attempted: entries.map((entry) => entry.model),
      };
      if (head.variant) resolution.variant = head.variant;
      return {
        model: head,
        resolution,
        fallback: { policy: 'explicit', entries },
      };
    }
  }

  const defaultModel = asNonEmptyString(resolveDefaultModel?.(agentName));
  if (!defaultModel) {
    throw new AgentLibraryError(
      `agent ${agentName} pins no model and no system default model is available`,
      'agent_model_unresolved',
    );
  }
  const parsedDefault = parseModelSelection(defaultModel);
  if (!parsedDefault) {
    throw new AgentLibraryError(`system default model is not a provider/model binding: ${defaultModel}`, 'invalid_default_model');
  }
  const formattedDefault = formatModelSelection(parsedDefault);
  const resolution = {
    model: formattedDefault,
    provenance: 'system-default',
  };
  if (parsedDefault.variant) resolution.variant = parsedDefault.variant;
  return {
    model: parsedDefault,
    resolution,
    fallback: { policy: 'none', entries: [] },
  };
}

function instructionsFromConfig({ agentName, config, source, resolveInstructions }) {
  const resolved = asNonEmptyString(resolveInstructions?.(agentName, config));
  const candidate = resolved
    ?? asNonEmptyString(config.system)
    ?? asNonEmptyString(config.description);
  if (!candidate) {
    throw new AgentLibraryError(
      `agent ${agentName} has no instruction text to snapshot`,
      'agent_instructions_unresolved',
    );
  }
  if (!resolved && source === 'json' && isPromptFileReference(candidate)) {
    const promptFilePath = resolvePromptFilePath(candidate);
    if (!promptFilePath) {
      throw new AgentLibraryError(
        `agent ${agentName} has an invalid prompt file reference`,
        'prompt_file_unreadable',
      );
    }
    let promptContent;
    try {
      promptContent = fs.readFileSync(promptFilePath, 'utf8');
    } catch (error) {
      throw new AgentLibraryError(
        `agent ${agentName} prompt file cannot be read: ${errorMessage(error)}`,
        'prompt_file_unreadable',
        { cause: error },
      );
    }
    const instructions = asNonEmptyString(promptContent);
    if (!instructions) {
      throw new AgentLibraryError(
        `agent ${agentName} prompt file is empty`,
        'agent_instructions_unresolved',
      );
    }
    return instructions;
  }
  return candidate;
}

function configHashFor(config) {
  try {
    return snapshotContentHash(config);
  } catch (error) {
    throw new AgentLibraryError(
      `agent config cannot be hashed: ${errorMessage(error)}`,
      'invalid_agent_config',
      { cause: error },
    );
  }
}

function buildDefinitionRecord({
  id,
  agentName,
  displayName,
  description,
  scope,
  lifecycle,
  definitionVersion,
  snapshot,
  tags,
  domains,
  outputContract,
  evaluationStatus,
  createdAt,
  updatedAt,
}) {
  try {
    const record = {
      version: LIBRARY_VERSION,
      id,
      agentName,
      displayName,
      scope,
      lifecycle,
      definitionVersion,
      currentSnapshotId: snapshot.snapshotId,
      currentSnapshotHash: snapshot.contentHash,
      tags,
      domains,
      outputContract,
      evaluationStatus,
      createdAt,
      updatedAt,
    };
    if (description !== undefined) record.description = description;
    return AgentDefinitionSchema.parse(record);
  } catch (error) {
    throw new AgentLibraryError(
      `agent definition ${agentName} is invalid: ${errorMessage(error)}`,
      'invalid_agent_definition',
      { cause: error },
    );
  }
}

function sortDefinitions(definitions) {
  return [...definitions].sort((left, right) => left.agentName.localeCompare(right.agentName));
}

function replaceDefinition(index, definition) {
  const position = index.definitions.findIndex((entry) => entry.id === definition.id);
  if (position === -1) index.definitions.push(definition);
  else index.definitions[position] = definition;
}

function findInIndex(index, idOrName) {
  const definition = index.definitions.find((entry) => entry.id === idOrName || entry.agentName === idOrName);
  if (!definition) {
    throw new AgentLibraryError(`agent definition not found: ${idOrName}`, 'definition_not_found');
  }
  return definition;
}

function assertMutable(definition) {
  if (definition.scope === 'builtin') {
    throw new AgentLibraryError(
      `built-in agent ${definition.agentName} is read-only; duplicate it or create an override`,
      'builtin_read_only',
    );
  }
  if (definition.lifecycle === 'archived') {
    throw new AgentLibraryError(
      `archived agent ${definition.agentName} cannot change`,
      'definition_archived',
    );
  }
}

function assertLifecycleTransition(from, to) {
  if (from === to) return;
  const allowed = LIFECYCLE_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new AgentLibraryError(
      `agent lifecycle cannot move from ${from} to ${to}`,
      'invalid_lifecycle_transition',
    );
  }
}

function lifecycleForConfig(currentLifecycle, config) {
  if (currentLifecycle === 'archived' || currentLifecycle === 'draft') return currentLifecycle;
  return config.disabled === true ? 'disabled' : 'active';
}

/**
 * @param {object} options
 * @param {string} options.dataDir Alcode data directory.
 * @param {string|null} [options.projectDirectory] project whose `.opencode` layer is addressed.
 * @param {() => number} [options.now]
 * @param {() => string} [options.createSnapshotId]
 * @param {(agentName: string) => string|undefined} [options.resolveDefaultModel]
 * @param {(agentName: string, config: object) => string|undefined} [options.resolveInstructions]
 * @param {object} [options.agentConfig] the owning agent-config module, injectable for tests.
 * @param {string[]} [options.builtinAgentNames]
 * @param {object} [options.builtinModelChains]
 * @param {object} [options.snapshotStore]
 */
export function createAgentLibrary({
  dataDir,
  projectDirectory = null,
  now = Date.now,
  createSnapshotId = snapshotIdFactory,
  resolveDefaultModel = () => undefined,
  resolveInstructions = () => undefined,
  agentConfig = { createAgent, deleteAgent, getAgentConfig, updateAgent },
  builtinAgentNames = NATIVE_STATIC_AGENT_KEYS,
  builtinModelChains = NATIVE_AGENT_MODEL_CHAINS,
  snapshotStore = null,
} = {}) {
  if (!dataDir) throw new Error('agent library requires a data directory');

  const indexPath = path.join(dataDir, LIBRARY_DIR_NAME, INDEX_FILE_NAME);
  const lockPath = `${indexPath}.lock`;
  const snapshots = snapshotStore ?? createAgentSnapshotStore({ dataDir });

  let initialization = null;
  let initializationResult = null;

  const readConfigInfo = (agentName) => {
    const info = agentConfig.getAgentConfig(agentName, projectDirectory);
    if (!isRecord(info) || !isString(info.source) || !isRecord(info.config)) {
      throw new AgentLibraryError(`agent config lookup failed for ${agentName}`, 'invalid_agent_config');
    }
    if (info.source === 'none') {
      throw new AgentLibraryError(`agent config not found for ${agentName}`, 'agent_config_not_found');
    }
    return info;
  };

  const loadIndexUnlocked = async () => {
    let content;
    try {
      content = await fs.promises.readFile(indexPath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) {
        return { version: LIBRARY_VERSION, updatedAt: now(), definitions: [] };
      }
      throw new AgentLibraryError(
        `agent library index is unreadable: ${errorMessage(error)}`,
        'corrupt_library_index',
        { cause: error },
      );
    }

    let raw;
    try {
      raw = JSON.parse(content);
    } catch (error) {
      throw new AgentLibraryError(
        `agent library index is not valid JSON: ${errorMessage(error)}`,
        'corrupt_library_index',
        { cause: error },
      );
    }
    const parsed = AgentLibraryIndexSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AgentLibraryError(
        `agent library index does not match its contract: ${parsed.error.message}`,
        'corrupt_library_index',
      );
    }
    return parsed.data;
  };

  const saveIndexUnlocked = async (index) => {
    const parsed = AgentLibraryIndexSchema.safeParse({
      ...index,
      version: LIBRARY_VERSION,
      updatedAt: index.updatedAt,
    });
    if (!parsed.success) {
      throw new AgentLibraryError(
        `agent library index is invalid: ${parsed.error.message}`,
        'invalid_library_index',
      );
    }
    const directory = path.dirname(indexPath);
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    writeFileAtomic(indexPath, `${JSON.stringify(parsed.data, null, 2)}\n`);
  };

  const withIndexLock = async (operation) => {
    try {
      return await withSourceControlFileLock(lockPath, operation);
    } catch (error) {
      if (error instanceof AgentLibraryError) throw error;
      if (error instanceof Error && 'code' in error && isString(error.code) && error.code.startsWith('SOURCE_CONTROL_LOCK_')) {
        throw new AgentLibraryError(
          'agent library is busy; retry in a moment',
          'library_locked',
          { cause: error },
        );
      }
      throw error;
    }
  };

  const createSnapshotFor = async ({
    agentName,
    configInfo,
    definitionId,
    definitionVersion,
    metadata,
    previousSnapshot,
  }) => {
    const config = configInfo.config;
    const model = modelFromConfig({
      agentName,
      config,
      resolveDefaultModel,
      builtinModelChains,
    });
    const snapshot = await snapshots.write({
      version: LIBRARY_VERSION,
      snapshotId: createSnapshotId(),
      definitionId,
      definitionVersion,
      agentName,
      immutable: true,
      capturedAt: now(),
      instructions: metadata.instructions ?? instructionsFromConfig({
        agentName,
        config,
        source: configInfo.source,
        resolveInstructions,
      }),
      model: model.model,
      parameters: parametersFromConfig(config),
      resolution: model.resolution,
      fallback: model.fallback,
      skills: metadata.skills ?? previousSnapshot?.skills ?? [],
      knowledge: metadata.knowledge ?? previousSnapshot?.knowledge ?? [],
      outputContract: metadata.outputContract ?? DEFAULT_OUTPUT_CONTRACT,
      tags: metadata.tags ?? [],
      domains: metadata.domains ?? [],
      precedence: metadata.precedence ?? previousSnapshot?.precedence ?? precedenceForScope(metadata.scope),
      sourceConfigHash: configHashFor(config),
    });
    return snapshot;
  };

  const restoreConfig = async (agentName, previousInfo) => {
    try {
      if (previousInfo.source === 'md' || previousInfo.source === 'json') {
        agentConfig.updateAgent(agentName, previousInfo.config, projectDirectory);
      } else {
        agentConfig.deleteAgent(agentName, projectDirectory);
      }
    } catch (error) {
      console.error(`[agent-library] failed to restore ${agentName} after a failed write: ${errorMessage(error)}`);
    }
  };

  const syncEntryUnlocked = async (index, agentName, existing) => {
    const configInfo = readConfigInfo(agentName);
    const scope = scopeForConfig(configInfo, existing?.scope);
    const sourceConfigHash = configHashFor(configInfo.config);
    const instructions = instructionsFromConfig({
      agentName,
      config: configInfo.config,
      source: configInfo.source,
      resolveInstructions,
    });

    let previousSnapshot = null;
    if (existing) {
      if (existing.lifecycle === 'archived') {
        throw new AgentLibraryError(`archived agent ${agentName} cannot sync`, 'definition_archived');
      }
      previousSnapshot = await snapshots.read(existing.id, existing.currentSnapshotId);
      if (
        existing.scope === scope
        && previousSnapshot.sourceConfigHash === sourceConfigHash
        && previousSnapshot.instructions === instructions
      ) {
        return { changed: false, created: false, updated: false, definition: existing };
      }
    }

    const definitionId = existing?.id ?? definitionIdForAgentName(agentName);
    const definitionVersion = existing ? existing.definitionVersion + 1 : 1;
    const tags = existing?.tags ?? (scope === 'builtin' ? ['builtin'] : []);
    const domains = existing?.domains ?? [];
    const outputContract = existing?.outputContract ?? DEFAULT_OUTPUT_CONTRACT;
    const evaluationStatus = existing?.evaluationStatus ?? 'unrated';
    const displayName = existing?.displayName ?? agentName;
    const description = existing?.description ?? asNonEmptyString(configInfo.config.description) ?? undefined;
    const snapshot = await createSnapshotFor({
      agentName,
      configInfo,
      definitionId,
      definitionVersion,
      metadata: {
        scope,
        instructions,
        tags,
        domains,
        outputContract,
        skills: previousSnapshot?.skills,
        knowledge: previousSnapshot?.knowledge,
        precedence: previousSnapshot?.precedence,
      },
      previousSnapshot,
    });
    const definition = buildDefinitionRecord({
      id: definitionId,
      agentName,
      displayName,
      description,
      scope,
      lifecycle: existing ? lifecycleForConfig(existing.lifecycle, configInfo.config) : (configInfo.config.disabled === true ? 'disabled' : 'active'),
      definitionVersion,
      snapshot,
      tags,
      domains,
      outputContract,
      evaluationStatus,
      createdAt: existing?.createdAt ?? now(),
      updatedAt: now(),
    });
    replaceDefinition(index, definition);
    return {
      changed: true,
      created: !existing,
      updated: Boolean(existing),
      definition,
    };
  };

  const seedBuiltins = async () => {
    const summary = { created: 0, updated: 0, skipped: [] };
    if (!Array.isArray(builtinAgentNames) || builtinAgentNames.length === 0) return summary;

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      let changed = false;
      for (const rawName of builtinAgentNames) {
        const agentName = asNonEmptyString(rawName);
        if (!agentName) continue;
        try {
          const existing = index.definitions.find((entry) => entry.agentName === agentName);
          const result = await syncEntryUnlocked(index, agentName, existing);
          if (result.changed) {
            changed = true;
            if (result.created) summary.created += 1;
            else summary.updated += 1;
          }
        } catch (error) {
          if (error instanceof AgentLibraryError && error.code === 'corrupt_library_index') throw error;
          if (error instanceof AgentSnapshotStoreError && (error.code === 'corrupt_agent_snapshot' || error.code === 'snapshot_not_found')) {
            throw error;
          }
          summary.skipped.push({
            agentName,
            code: error instanceof AgentLibraryError ? error.code : 'agent_library_error',
            message: errorMessage(error),
          });
        }
      }
      if (changed) {
        index.updatedAt = now();
        await saveIndexUnlocked(index);
      }
      return summary;
    });
  };

  const ensureInitialized = async () => {
    if (!initialization) {
      initialization = seedBuiltins().then((result) => {
        initializationResult = result;
        return result;
      });
    }
    return initialization;
  };

  const listDefinitions = async () => {
    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      return sortDefinitions(index.definitions);
    });
  };

  // Discovery must observe, never mutate. This read skips built-in seeding and
  // the index lock (writes are atomic renames), so a search can never create or
  // rewrite the registry. A missing index is the only empty answer.
  const listDefinitionsReadOnly = async () => {
    const index = await loadIndexUnlocked();
    return sortDefinitions(index.definitions);
  };

  const getDefinition = async (idOrName) => {
    await ensureInitialized();
    return withIndexLock(async () => findInIndex(await loadIndexUnlocked(), idOrName));
  };

  const createDefinition = async (input) => {
    const parsed = parseInput(CreateDefinitionInputSchema, input, 'create agent definition');
    const agentName = assertSafeAgentName(parsed.agentName);
    if (parsed.scope === 'organization') {
      throw new AgentLibraryError(
        'organization definitions are adopted from an existing agent config, not created here',
        'organization_scope_requires_adoption',
      );
    }
    if (parsed.scope === 'project' && !projectDirectory) {
      throw new AgentLibraryError('project-scoped definitions require a project directory', 'project_directory_required');
    }

    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      if (index.definitions.some((entry) => entry.agentName === agentName)) {
        throw new AgentLibraryError(`agent definition already exists: ${agentName}`, 'definition_exists');
      }

      let configWritten = false;
      try {
        const creationConfig = { ...parsed.config };
        delete creationConfig.disabled;
        if (parsed.lifecycle === 'draft') creationConfig.disabled = true;
        agentConfig.createAgent(
          agentName,
          creationConfig,
          projectDirectory,
          parsed.scope === 'project' ? 'project' : 'user',
        );
        configWritten = true;

        const configInfo = readConfigInfo(agentName);
        const scope = scopeForConfig(configInfo, parsed.scope);
        const definitionId = definitionIdForAgentName(agentName);
        const snapshot = await createSnapshotFor({
          agentName,
          configInfo,
          definitionId,
          definitionVersion: 1,
          metadata: {
            scope,
            displayName: parsed.displayName ?? agentName,
            description: parsed.description ?? asNonEmptyString(configInfo.config.description),
            tags: parsed.tags ?? [],
            domains: parsed.domains ?? [],
            outputContract: parsed.outputContract ?? DEFAULT_OUTPUT_CONTRACT,
            evaluationStatus: parsed.evaluationStatus ?? 'unrated',
            skills: parsed.skills ?? [],
            knowledge: parsed.knowledge ?? [],
            precedence: parsed.precedence ?? precedenceForScope(scope),
          },
          previousSnapshot: null,
        });
        const definition = buildDefinitionRecord({
          id: definitionId,
          agentName,
          displayName: parsed.displayName ?? agentName,
          description: parsed.description ?? asNonEmptyString(configInfo.config.description) ?? undefined,
          scope,
          lifecycle: parsed.lifecycle,
          definitionVersion: 1,
          snapshot,
          tags: parsed.tags ?? [],
          domains: parsed.domains ?? [],
          outputContract: parsed.outputContract ?? DEFAULT_OUTPUT_CONTRACT,
          evaluationStatus: parsed.evaluationStatus ?? 'unrated',
          createdAt: now(),
          updatedAt: now(),
        });
        index.definitions.push(definition);
        index.updatedAt = now();
        await saveIndexUnlocked(index);
        return definition;
      } catch (error) {
        if (configWritten) {
          try {
            agentConfig.deleteAgent(agentName, projectDirectory, parsed.scope === 'project' ? 'project' : 'user');
          } catch (cleanupError) {
            console.error(`[agent-library] failed to remove ${agentName} after a failed create: ${errorMessage(cleanupError)}`);
          }
        }
        throw error;
      }
    });
  };

  const updateDefinition = async (idOrName, input) => {
    const parsed = parseInput(UpdateDefinitionInputSchema, input, 'update agent definition');
    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const current = findInIndex(index, idOrName);
      assertMutable(current);
      const previousInfo = readConfigInfo(current.agentName);
      const previousSnapshot = await snapshots.read(current.id, current.currentSnapshotId);

      let configWritten = false;
      try {
        if (parsed.config !== undefined) {
          const updates = { ...parsed.config };
          delete updates.disabled;
          agentConfig.updateAgent(current.agentName, updates, projectDirectory);
          configWritten = true;
        }
        const configInfo = readConfigInfo(current.agentName);
        const scope = scopeForConfig(configInfo, current.scope);
        const displayName = parsed.displayName ?? current.displayName;
        const description = parsed.description ?? current.description;
        const tags = parsed.tags ?? current.tags;
        const domains = parsed.domains ?? current.domains;
        const outputContract = parsed.outputContract ?? current.outputContract;
        const evaluationStatus = parsed.evaluationStatus ?? current.evaluationStatus;
        const definitionVersion = current.definitionVersion + 1;
        const snapshot = await createSnapshotFor({
          agentName: current.agentName,
          configInfo,
          definitionId: current.id,
          definitionVersion,
          metadata: {
            scope,
            displayName,
            description,
            tags,
            domains,
            outputContract,
            evaluationStatus,
            skills: parsed.skills ?? previousSnapshot.skills,
            knowledge: parsed.knowledge ?? previousSnapshot.knowledge,
            precedence: parsed.precedence ?? previousSnapshot.precedence,
          },
          previousSnapshot,
        });
        const next = buildDefinitionRecord({
          id: current.id,
          agentName: current.agentName,
          displayName,
          description,
          scope,
          lifecycle: current.lifecycle,
          definitionVersion,
          snapshot,
          tags,
          domains,
          outputContract,
          evaluationStatus,
          createdAt: current.createdAt,
          updatedAt: now(),
        });
        replaceDefinition(index, next);
        index.updatedAt = now();
        await saveIndexUnlocked(index);
        return next;
      } catch (error) {
        if (configWritten) await restoreConfig(current.agentName, previousInfo);
        throw error;
      }
    });
  };

  const adoptDefinition = async (input) => {
    const parsed = parseInput(AdoptDefinitionInputSchema, input, 'adopt agent definition');
    const agentName = assertSafeAgentName(parsed.agentName);
    if (parsed.scope === 'project' && !projectDirectory) {
      throw new AgentLibraryError('project-scoped definitions require a project directory', 'project_directory_required');
    }
    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const existing = index.definitions.find((entry) => entry.agentName === agentName) ?? null;
      const configInfo = readConfigInfo(agentName);
      if (configInfo.source === 'catalog') {
        throw new AgentLibraryError(
          `built-in agent ${agentName} cannot be adopted; create an override or duplicate it`,
          'builtin_requires_override',
        );
      }
      if (configInfo.scope === 'project' && parsed.scope === 'personal') {
        throw new AgentLibraryError(
          `project-level config ${agentName} cannot be adopted as personal`,
          'scope_mismatch',
        );
      }
      if (configInfo.scope === 'user' && parsed.scope === 'project') {
        throw new AgentLibraryError(
          `user-level config ${agentName} cannot be adopted as project`,
          'scope_mismatch',
        );
      }
      if (existing?.lifecycle === 'archived') {
        throw new AgentLibraryError(`archived agent ${agentName} cannot be adopted`, 'definition_archived');
      }

      const previousSnapshot = existing ? await snapshots.read(existing.id, existing.currentSnapshotId) : null;
      const sourceConfigHash = configHashFor(configInfo.config);
      const instructions = instructionsFromConfig({
        agentName,
        config: configInfo.config,
        source: configInfo.source,
        resolveInstructions,
      });
      const hasMetadataOverrides = parsed.displayName !== undefined
        || parsed.description !== undefined
        || parsed.tags !== undefined
        || parsed.domains !== undefined
        || parsed.outputContract !== undefined
        || parsed.evaluationStatus !== undefined
        || parsed.skills !== undefined
        || parsed.knowledge !== undefined
        || parsed.precedence !== undefined;
      if (
        existing
        && existing.scope === parsed.scope
        && previousSnapshot.sourceConfigHash === sourceConfigHash
        && previousSnapshot.instructions === instructions
        && !hasMetadataOverrides
      ) {
        return existing;
      }

      const definitionId = existing?.id ?? definitionIdForAgentName(agentName);
      const definitionVersion = existing ? existing.definitionVersion + 1 : 1;
      const displayName = parsed.displayName ?? existing?.displayName ?? agentName;
      const description = parsed.description
        ?? existing?.description
        ?? asNonEmptyString(configInfo.config.description)
        ?? undefined;
      const tags = parsed.tags ?? existing?.tags ?? [];
      const domains = parsed.domains ?? existing?.domains ?? [];
      const outputContract = parsed.outputContract ?? existing?.outputContract ?? DEFAULT_OUTPUT_CONTRACT;
      const evaluationStatus = parsed.evaluationStatus ?? existing?.evaluationStatus ?? 'unrated';
      const snapshot = await createSnapshotFor({
        agentName,
        configInfo,
        definitionId,
        definitionVersion,
        metadata: {
          scope: parsed.scope,
          instructions,
          displayName,
          description,
          tags,
          domains,
          outputContract,
          evaluationStatus,
          skills: parsed.skills ?? previousSnapshot?.skills ?? [],
          knowledge: parsed.knowledge ?? previousSnapshot?.knowledge ?? [],
          precedence: parsed.precedence ?? previousSnapshot?.precedence ?? precedenceForScope(parsed.scope),
        },
        previousSnapshot,
      });
      const definition = buildDefinitionRecord({
        id: definitionId,
        agentName,
        displayName,
        description,
        scope: parsed.scope,
        lifecycle: existing ? lifecycleForConfig(existing.lifecycle, configInfo.config) : (configInfo.config.disabled === true ? 'disabled' : 'active'),
        definitionVersion,
        snapshot,
        tags,
        domains,
        outputContract,
        evaluationStatus,
        createdAt: existing?.createdAt ?? now(),
        updatedAt: now(),
      });
      replaceDefinition(index, definition);
      index.updatedAt = now();
      await saveIndexUnlocked(index);
      return definition;
    });
  };

  const duplicateDefinition = async (idOrName, input) => {
    const parsed = parseInput(DuplicateDefinitionInputSchema, input ?? {}, 'duplicate agent definition');
    if (parsed.scope === 'project' && !projectDirectory) {
      throw new AgentLibraryError('project-scoped definitions require a project directory', 'project_directory_required');
    }
    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const source = findInIndex(index, idOrName);
      const sourceInfo = readConfigInfo(source.agentName);
      const sourceSnapshot = await snapshots.read(source.id, source.currentSnapshotId);
      const baseName = parsed.agentName ?? `${source.agentName}-copy`;
      let agentName = assertSafeAgentName(baseName);
      let suffix = 2;
      while (index.definitions.some((entry) => entry.agentName === agentName)) {
        agentName = assertSafeAgentName(`${baseName}-${suffix}`);
        suffix += 1;
      }

      const scope = parsed.scope;
      const config = {
        ...sourceInfo.config,
        system: sourceSnapshot.instructions,
        model: formatModelSelection(sourceSnapshot.model),
      };
      if (Object.keys(sourceSnapshot.parameters).length > 0) {
        const sourceRequest = isRecord(sourceInfo.config.request) ? sourceInfo.config.request : {};
        config.request = { ...sourceRequest, body: { ...sourceSnapshot.parameters } };
      }
      delete config.disabled;

      let configWritten = false;
      try {
        agentConfig.createAgent(
          agentName,
          config,
          projectDirectory,
          scope === 'project' ? 'project' : 'user',
        );
        configWritten = true;

        const configInfo = readConfigInfo(agentName);
        const effectiveScope = scopeForConfig(configInfo, scope);
        const definitionId = definitionIdForAgentName(agentName);
        const snapshot = await createSnapshotFor({
          agentName,
          configInfo,
          definitionId,
          definitionVersion: 1,
          metadata: {
            scope: effectiveScope,
            displayName: parsed.displayName ?? agentName,
            description: source.description,
            tags: source.tags,
            domains: source.domains,
            outputContract: source.outputContract,
            evaluationStatus: source.evaluationStatus,
            skills: sourceSnapshot.skills,
            knowledge: sourceSnapshot.knowledge,
            precedence: sourceSnapshot.precedence,
          },
          previousSnapshot: null,
        });
        const definition = buildDefinitionRecord({
          id: definitionId,
          agentName,
          displayName: parsed.displayName ?? agentName,
          description: source.description,
          scope: effectiveScope,
          lifecycle: 'active',
          definitionVersion: 1,
          snapshot,
          tags: source.tags,
          domains: source.domains,
          outputContract: source.outputContract,
          evaluationStatus: source.evaluationStatus,
          createdAt: now(),
          updatedAt: now(),
        });
        index.definitions.push(definition);
        index.updatedAt = now();
        await saveIndexUnlocked(index);
        return definition;
      } catch (error) {
        if (configWritten) {
          try {
            agentConfig.deleteAgent(agentName, projectDirectory, scope === 'project' ? 'project' : 'user');
          } catch (cleanupError) {
            console.error(`[agent-library] failed to remove ${agentName} after a failed duplicate: ${errorMessage(cleanupError)}`);
          }
        }
        throw error;
      }
    });
  };

  const setLifecycle = async (idOrName, target) => {
    const lifecycle = parseInput(LifecycleSchema, target, 'agent lifecycle');
    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const current = findInIndex(index, idOrName);
      if (current.scope === 'builtin') {
        throw new AgentLibraryError(
          `built-in agent ${current.agentName} is read-only; create a personal override first`,
          'builtin_read_only',
        );
      }
      if (current.lifecycle === lifecycle) return current;
      assertLifecycleTransition(current.lifecycle, lifecycle);

      const previousInfo = readConfigInfo(current.agentName);
      const previousSnapshot = await snapshots.read(current.id, current.currentSnapshotId);
      let configWritten = false;
      try {
        if (lifecycle === 'disabled' || lifecycle === 'archived') {
          agentConfig.updateAgent(current.agentName, { disabled: true }, projectDirectory);
          configWritten = true;
        } else if (lifecycle === 'active') {
          agentConfig.updateAgent(current.agentName, { disabled: false }, projectDirectory);
          configWritten = true;
        }

        const configInfo = readConfigInfo(current.agentName);
        const scope = scopeForConfig(configInfo, current.scope);
        const definitionVersion = current.definitionVersion + 1;
        const snapshot = await createSnapshotFor({
          agentName: current.agentName,
          configInfo,
          definitionId: current.id,
          definitionVersion,
          metadata: {
            scope,
            displayName: current.displayName,
            description: current.description,
            tags: current.tags,
            domains: current.domains,
            outputContract: current.outputContract,
            evaluationStatus: current.evaluationStatus,
            skills: previousSnapshot.skills,
            knowledge: previousSnapshot.knowledge,
            precedence: previousSnapshot.precedence,
          },
          previousSnapshot,
        });
        const next = buildDefinitionRecord({
          id: current.id,
          agentName: current.agentName,
          displayName: current.displayName,
          description: current.description,
          scope,
          lifecycle,
          definitionVersion,
          snapshot,
          tags: current.tags,
          domains: current.domains,
          outputContract: current.outputContract,
          evaluationStatus: current.evaluationStatus,
          createdAt: current.createdAt,
          updatedAt: now(),
        });
        replaceDefinition(index, next);
        index.updatedAt = now();
        await saveIndexUnlocked(index);
        return next;
      } catch (error) {
        if (configWritten) await restoreConfig(current.agentName, previousInfo);
        throw error;
      }
    });
  };

  const rollbackDefinition = async (idOrName, input = {}) => {
    const parsed = parseInput(RollbackDefinitionInputSchema, input, 'rollback agent definition');
    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const current = findInIndex(index, idOrName);
      assertMutable(current);
      const previousInfo = readConfigInfo(current.agentName);
      const previousSnapshot = await snapshots.read(current.id, current.currentSnapshotId);

      let target;
      if (parsed.snapshotId) {
        target = await snapshots.read(current.id, parsed.snapshotId);
      } else {
        const history = await snapshots.list(current.id);
        target = history.filter((snapshot) => snapshot.snapshotId !== current.currentSnapshotId).at(-1);
      }
      if (!target) {
        throw new AgentLibraryError(`no snapshot to roll back ${current.agentName} to`, 'snapshot_not_found');
      }
      if (target.snapshotId === current.currentSnapshotId) {
        throw new AgentLibraryError('rollback target is already the current definition', 'rollback_to_current');
      }

      const model = formatModelSelection(target.model);
      if (!model) {
        throw new AgentLibraryError(`snapshot ${target.snapshotId} has no usable model`, 'invalid_agent_snapshot');
      }
      const previousRequest = isRecord(previousInfo.config.request) ? previousInfo.config.request : {};
      const request = {};
      if (isRecord(previousRequest.headers)) request.headers = { ...previousRequest.headers };
      if (Object.keys(target.parameters).length > 0) request.body = { ...target.parameters };

      let configWritten = false;
      try {
        agentConfig.updateAgent(current.agentName, {
          system: target.instructions,
          model,
          request: Object.keys(request).length > 0 ? request : null,
        }, projectDirectory);
        configWritten = true;

        const configInfo = readConfigInfo(current.agentName);
        const scope = scopeForConfig(configInfo, current.scope);
        const definitionVersion = current.definitionVersion + 1;
        const snapshot = await createSnapshotFor({
          agentName: current.agentName,
          configInfo,
          definitionId: current.id,
          definitionVersion,
          metadata: {
            scope,
            displayName: current.displayName,
            description: current.description,
            tags: target.tags,
            domains: target.domains,
            outputContract: target.outputContract,
            evaluationStatus: current.evaluationStatus,
            skills: target.skills,
            knowledge: target.knowledge,
            precedence: target.precedence,
          },
          previousSnapshot,
        });
        const next = buildDefinitionRecord({
          id: current.id,
          agentName: current.agentName,
          displayName: current.displayName,
          description: current.description,
          scope,
          lifecycle: current.lifecycle,
          definitionVersion,
          snapshot,
          tags: target.tags,
          domains: target.domains,
          outputContract: target.outputContract,
          evaluationStatus: current.evaluationStatus,
          createdAt: current.createdAt,
          updatedAt: now(),
        });
        replaceDefinition(index, next);
        index.updatedAt = now();
        await saveIndexUnlocked(index);
        return next;
      } catch (error) {
        if (configWritten) await restoreConfig(current.agentName, previousInfo);
        throw error;
      }
    });
  };

  const deleteDefinition = async (idOrName) => {
    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const current = findInIndex(index, idOrName);
      if (current.scope === 'builtin') {
        throw new AgentLibraryError(
          `built-in agent ${current.agentName} cannot be deleted`,
          'builtin_read_only',
        );
      }

      let archived = current;
      if (current.lifecycle !== 'archived') {
        assertLifecycleTransition(current.lifecycle, 'archived');
        const previousInfo = readConfigInfo(current.agentName);
        const previousSnapshot = await snapshots.read(current.id, current.currentSnapshotId);
        let configWritten = false;
        try {
          agentConfig.updateAgent(current.agentName, { disabled: true }, projectDirectory);
          configWritten = true;
          const configInfo = readConfigInfo(current.agentName);
          const scope = scopeForConfig(configInfo, current.scope);
          const definitionVersion = current.definitionVersion + 1;
          const snapshot = await createSnapshotFor({
            agentName: current.agentName,
            configInfo,
            definitionId: current.id,
            definitionVersion,
            metadata: {
              scope,
              displayName: current.displayName,
              description: current.description,
              tags: current.tags,
              domains: current.domains,
              outputContract: current.outputContract,
              evaluationStatus: current.evaluationStatus,
              skills: previousSnapshot.skills,
              knowledge: previousSnapshot.knowledge,
              precedence: previousSnapshot.precedence,
            },
            previousSnapshot,
          });
          archived = buildDefinitionRecord({
            id: current.id,
            agentName: current.agentName,
            displayName: current.displayName,
            description: current.description,
            scope,
            lifecycle: 'archived',
            definitionVersion,
            snapshot,
            tags: current.tags,
            domains: current.domains,
            outputContract: current.outputContract,
            evaluationStatus: current.evaluationStatus,
            createdAt: current.createdAt,
            updatedAt: now(),
          });
          replaceDefinition(index, archived);
          index.updatedAt = now();
          await saveIndexUnlocked(index);
        } catch (error) {
          if (configWritten) await restoreConfig(current.agentName, previousInfo);
          throw error;
        }
      }

      let configExists = true;
      try {
        readConfigInfo(current.agentName);
      } catch (error) {
        if (!(error instanceof AgentLibraryError) || error.code !== 'agent_config_not_found') throw error;
        configExists = false;
      }
      if (configExists) {
        agentConfig.deleteAgent(
          current.agentName,
          projectDirectory,
          current.scope === 'project' ? 'project' : current.scope === 'personal' ? 'user' : undefined,
        );
      }

      // Deleting a user or project override can reveal the layer beneath it
      // (the catalog built-in or a user-level file). The record must follow
      // the effective config instead of shadowing it with an archived entry.
      let remainingInfo = null;
      try {
        remainingInfo = readConfigInfo(current.agentName);
      } catch (error) {
        if (!(error instanceof AgentLibraryError) || error.code !== 'agent_config_not_found') throw error;
      }
      if (remainingInfo) {
        const restored = await syncEntryUnlocked(index, current.agentName, {
          ...archived,
          lifecycle: 'active',
        });
        if (restored.changed) {
          index.updatedAt = now();
          await saveIndexUnlocked(index);
        }
        return restored.definition;
      }

      return archived;
    });
  };

  const overrideDefinition = async (idOrName, input) => {
    const parsed = parseInput(OverrideDefinitionInputSchema, input, 'override built-in agent');
    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const current = findInIndex(index, idOrName);
      if (current.scope !== 'builtin') {
        throw new AgentLibraryError(
          `agent ${current.agentName} is not a built-in definition`,
          'definition_not_builtin',
        );
      }
      const previousInfo = readConfigInfo(current.agentName);
      const previousSnapshot = await snapshots.read(current.id, current.currentSnapshotId);
      let configWritten = false;
      try {
        const updates = { ...parsed.config };
        delete updates.disabled;
        agentConfig.updateAgent(current.agentName, updates, projectDirectory);
        configWritten = true;
        const configInfo = readConfigInfo(current.agentName);
        const scope = scopeForConfig(configInfo, current.scope);
        if (scope === 'builtin') {
          throw new AgentLibraryError(
            `override of ${current.agentName} did not create a config layer`,
            'invalid_agent_override',
          );
        }
        const definitionVersion = current.definitionVersion + 1;
        const snapshot = await createSnapshotFor({
          agentName: current.agentName,
          configInfo,
          definitionId: current.id,
          definitionVersion,
          metadata: {
            scope,
            displayName: current.displayName,
            description: current.description,
            tags: current.tags,
            domains: current.domains,
            outputContract: current.outputContract,
            evaluationStatus: current.evaluationStatus,
            skills: previousSnapshot.skills,
            knowledge: previousSnapshot.knowledge,
            precedence: previousSnapshot.precedence,
          },
          previousSnapshot,
        });
        const next = buildDefinitionRecord({
          id: current.id,
          agentName: current.agentName,
          displayName: current.displayName,
          description: current.description,
          scope,
          lifecycle: current.lifecycle,
          definitionVersion,
          snapshot,
          tags: current.tags,
          domains: current.domains,
          outputContract: current.outputContract,
          evaluationStatus: current.evaluationStatus,
          createdAt: current.createdAt,
          updatedAt: now(),
        });
        replaceDefinition(index, next);
        index.updatedAt = now();
        await saveIndexUnlocked(index);
        return next;
      } catch (error) {
        if (configWritten) await restoreConfig(current.agentName, previousInfo);
        throw error;
      }
    });
  };

  const refreshDefinition = async (idOrName) => {
    await ensureInitialized();
    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const existing = findInIndex(index, idOrName);
      const result = await syncEntryUnlocked(index, existing.agentName, existing);
      if (result.changed) {
        index.updatedAt = now();
        await saveIndexUnlocked(index);
      }
      return result.definition;
    });
  };

  return {
    dataDir,
    indexPath,
    initialize: ensureInitialized,
    initializationResult: () => initializationResult,
    listDefinitions,
    listDefinitionsReadOnly,
    getDefinition,
    getSnapshot: (definitionId, snapshotId) => snapshots.read(definitionId, snapshotId),
    // Discovery reads immutable files without taking the snapshot write lock.
    getSnapshotReadOnly: (definitionId, snapshotId) => (
      snapshots.readReadOnly instanceof Function
        ? snapshots.readReadOnly(definitionId, snapshotId)
        : snapshots.read(definitionId, snapshotId)
    ),
    listSnapshots: (definitionId) => snapshots.list(definitionId),
    createDefinition,
    updateDefinition,
    adoptDefinition,
    duplicateDefinition,
    overrideDefinition,
    rollbackDefinition,
    setLifecycle,
    disableDefinition: (idOrName) => setLifecycle(idOrName, 'disabled'),
    enableDefinition: (idOrName) => setLifecycle(idOrName, 'active'),
    archiveDefinition: (idOrName) => setLifecycle(idOrName, 'archived'),
    deleteDefinition,
    refreshDefinition,
    snapshotPaths: snapshots.paths,
  };
}
