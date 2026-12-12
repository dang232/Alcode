// Workspace team registry: versioned team records over team-core.
//
// One team record lists ordered member instances, each pinned to an immutable
// agent definition snapshot id/hash. The current record and every historical
// version live under `<dataDir>/agent-workspace/teams/`; versions are written
// once and never rewritten.
//
// A team materializes to a team-core `TeamSpec` through the shared
// `TeamSpecSchema` and the workspace-scoped eligibility policy. It never calls
// the legacy `validateSpec`, so a definition the legacy team-mode roster
// hard-rejects (for example a read-only agent) is still a valid workspace
// member. The legacy path keeps `AGENT_ELIGIBILITY_REGISTRY` unchanged.
//
// A run is not started here. `resolveRunTeam` returns the Team Lead binding,
// the ordered specialist members, the resolved models and the run bounds; the
// existing workspace controller creates every session through the canonical
// factory and calls the one native team adapter.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import {
  TeamSpecSchema,
} from '../../../../omo-engine/team-core/src/types.ts';
import {
  TeamSpecValidationError,
  validateWorkspaceSpec,
} from '../../../../omo-engine/team-core/src/team-registry/validator.ts';
import { writeFileAtomic } from '../opencode/atomic-write.js';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import { isRecord, isString } from '../shared/guards.js';
import {
  ModelBindingSchema,
  TeamDefinitionQualityPolicySchema,
  TeamDefinitionSchema,
  TeamExecutionModeSchema,
  WorkspaceCapsSchema,
  snapshotContentHash,
} from './contracts.js';

const REGISTRY_VERSION = 1;
const TEAMS_DIR_NAME = path.join('agent-workspace', 'teams');
const INDEX_FILE_NAME = 'index.json';
const SNAPSHOTS_DIR_NAME = 'snapshots';
const LEGACY_MAX_MEMBERS = 8;

const IdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const ContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const TimestampSchema = z.number().int().positive();
const NonEmptyStringSchema = z.string().trim().min(1);
const TeamNameSchema = z.string().min(1).max(64).regex(/^[a-z0-9-]+$/);

const WorkflowRefSchema = z.object({
  definitionId: IdSchema,
  definitionVersion: z.number().int().positive(),
}).strict();

const TeamMemberInputSchema = z.object({
  key: TeamNameSchema,
  agentDefinitionId: IdSchema,
  definitionSnapshotId: IdSchema.optional(),
  role: NonEmptyStringSchema.optional(),
  modelOverride: ModelBindingSchema.optional(),
  prompt: NonEmptyStringSchema.max(8_000).optional(),
}).strict();

const TeamCompositionInputSchema = z.object({
  displayName: NonEmptyStringSchema,
  description: z.string().optional(),
  leadMemberKey: TeamNameSchema,
  members: z.array(TeamMemberInputSchema).min(1).max(LEGACY_MAX_MEMBERS),
  workflow: WorkflowRefSchema,
  executionMode: TeamExecutionModeSchema.default('parallel'),
  caps: WorkspaceCapsSchema.optional(),
  qualityPolicy: TeamDefinitionQualityPolicySchema.optional(),
}).strict();

const CreateTeamInputSchema = TeamCompositionInputSchema.extend({
  name: TeamNameSchema,
  scope: z.enum(['personal', 'project', 'organization']).default('personal'),
}).strict();

const InstallBuiltinTeamInputSchema = z.object({
  name: TeamNameSchema,
  displayName: NonEmptyStringSchema,
  description: z.string().optional(),
  leadMemberKey: TeamNameSchema,
  members: z.array(TeamMemberInputSchema).min(1).max(LEGACY_MAX_MEMBERS),
  workflow: WorkflowRefSchema,
  executionMode: TeamExecutionModeSchema.default('parallel'),
  caps: WorkspaceCapsSchema.optional(),
  qualityPolicy: TeamDefinitionQualityPolicySchema.optional(),
}).strict();

const UpdateTeamInputSchema = z.object({
  displayName: NonEmptyStringSchema.optional(),
  description: z.string().optional(),
  leadMemberKey: TeamNameSchema.optional(),
  members: z.array(TeamMemberInputSchema).min(1).max(LEGACY_MAX_MEMBERS).optional(),
  workflow: WorkflowRefSchema.optional(),
  executionMode: TeamExecutionModeSchema.optional(),
  caps: WorkspaceCapsSchema.optional(),
  qualityPolicy: TeamDefinitionQualityPolicySchema.optional(),
  scope: z.enum(['personal', 'project', 'organization']).optional(),
}).strict();

const CloneTeamInputSchema = z.object({
  name: TeamNameSchema.optional(),
  displayName: NonEmptyStringSchema.optional(),
  scope: z.enum(['personal', 'project']).default('personal'),
}).strict();

const RunTeamSelectionSchema = z.object({
  teamId: IdSchema,
  snapshotId: IdSchema.optional(),
}).strict();

const TeamSnapshotSchema = z.object({
  version: z.literal(REGISTRY_VERSION),
  snapshotId: IdSchema,
  snapshotHash: ContentHashSchema,
  capturedAt: TimestampSchema,
  content: TeamDefinitionSchema,
}).strict().superRefine((snapshot, ctx) => {
  if (snapshotContentHash(snapshot.content) !== snapshot.snapshotHash) {
    ctx.addIssue({ code: 'custom', message: 'snapshotHash does not match the team content', path: ['snapshotHash'] });
  }
});

const TeamIndexEntrySchema = z.object({
  snapshotId: IdSchema,
  snapshotHash: ContentHashSchema,
  definition: TeamDefinitionSchema,
}).strict();

const TeamIndexSchema = z.object({
  version: z.literal(REGISTRY_VERSION),
  updatedAt: TimestampSchema,
  teams: z.array(TeamIndexEntrySchema),
}).strict().superRefine((index, ctx) => {
  const ids = new Set();
  const names = new Set();
  for (const [position, entry] of index.teams.entries()) {
    if (ids.has(entry.definition.id)) {
      ctx.addIssue({ code: 'custom', message: `duplicate team id: ${entry.definition.id}`, path: ['teams', position, 'definition', 'id'] });
    }
    if (names.has(entry.definition.name)) {
      ctx.addIssue({ code: 'custom', message: `duplicate team name: ${entry.definition.name}`, path: ['teams', position, 'definition', 'name'] });
    }
    if (snapshotContentHash(entry.definition) !== entry.snapshotHash) {
      ctx.addIssue({ code: 'custom', message: 'entry snapshotHash does not match the team content', path: ['teams', position, 'snapshotHash'] });
    }
    ids.add(entry.definition.id);
    names.add(entry.definition.name);
  }
});

export class WorkspaceTeamError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'WorkspaceTeamError';
    this.code = code;
    if (details !== undefined && details !== null) this.details = Object.freeze({ ...details });
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isEnoent(error) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function parseInput(schema, input, label) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new WorkspaceTeamError(
      `${label} input is invalid: ${parsed.error.message}`,
      'invalid_team_input',
    );
  }
  return parsed.data;
}

function parseJson(text, label, code) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new WorkspaceTeamError(
      `${label} is not valid JSON: ${errorMessage(error)}`,
      code,
    );
  }
}

function teamIdForName(name) {
  return `team_${createHash('sha256').update(name).digest('hex').slice(0, 24)}`;
}

function snapshotIdFactory() {
  return `snap_${randomUUID()}`;
}

function teamView(entry) {
  return {
    ...entry.definition,
    currentSnapshotId: entry.snapshotId,
    currentSnapshotHash: entry.snapshotHash,
  };
}

function assertCapsWithinLegacyLimit(caps) {
  if (caps === undefined) return;
  const maxMembers = caps.maxMembers;
  const maxParallelMembers = caps.maxParallelMembers;
  if (maxMembers !== undefined && maxMembers > LEGACY_MAX_MEMBERS) {
    throw new WorkspaceTeamError(
      `team maxMembers ${maxMembers} exceeds the legacy team-core member limit of ${LEGACY_MAX_MEMBERS}; the limit is not raised`,
      'team_cap_exceeds_legacy_limit',
    );
  }
  if (maxParallelMembers !== undefined && maxParallelMembers > LEGACY_MAX_MEMBERS) {
    throw new WorkspaceTeamError(
      `team maxParallelMembers ${maxParallelMembers} exceeds the legacy team-core member limit of ${LEGACY_MAX_MEMBERS}; the limit is not raised`,
      'team_cap_exceeds_legacy_limit',
    );
  }
}

function assertComposition(members, leadMemberKey) {
  const keys = new Set();
  for (const member of members) {
    if (keys.has(member.key)) {
      throw new WorkspaceTeamError(`duplicate team member key: ${member.key}`, 'invalid_team_input');
    }
    keys.add(member.key);
  }
  if (!keys.has(leadMemberKey)) {
    throw new WorkspaceTeamError(
      `leadMemberKey '${leadMemberKey}' must name a team member`,
      'invalid_team_input',
    );
  }
}

function buildDefinition(input) {
  const leadMember = input.members.find((member) => member.key === input.leadMemberKey);
  if (leadMember === undefined) {
    throw new WorkspaceTeamError(
      `leadMemberKey '${input.leadMemberKey}' must name a team member`,
      'invalid_team_input',
    );
  }

  const candidate = {
    version: REGISTRY_VERSION,
    id: input.id,
    name: input.name,
    displayName: input.displayName,
    definitionVersion: input.definitionVersion,
    scope: input.scope,
    lifecycle: input.lifecycle,
    lead: {
      memberKey: input.leadMemberKey,
      agentDefinitionId: leadMember.agentDefinitionId,
    },
    members: input.members,
    executionMode: input.executionMode,
    workflow: input.workflow,
    caps: input.caps ?? {},
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
  if (input.description !== undefined) candidate.description = input.description;
  if (input.qualityPolicy !== undefined) candidate.qualityPolicy = input.qualityPolicy;

  const parsed = TeamDefinitionSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new WorkspaceTeamError(
      `team definition is invalid: ${parsed.error.message}`,
      'invalid_team_definition',
    );
  }
  return parsed.data;
}

function comparableDefinition(definition) {
  const { definitionVersion, updatedAt, ...content } = definition;
  return content;
}

/**
 * @param {object} options
 * @param {string} options.dataDir Alcode data directory.
 * @param {object} options.agentLibrary the Agent Library (or a test double)
 *   exposing `getDefinition` and `getSnapshot`.
 * @param {() => number} [options.now]
 * @param {() => string} [options.createSnapshotId]
 */
export function createWorkspaceTeamRegistry({
  dataDir,
  agentLibrary,
  now = Date.now,
  createSnapshotId = snapshotIdFactory,
} = {}) {
  if (dataDir === undefined || dataDir === null || dataDir === '') {
    throw new Error('workspace team registry requires a data directory');
  }
  if (!isRecord(agentLibrary) || !(agentLibrary.getDefinition instanceof Function) || !(agentLibrary.getSnapshot instanceof Function)) {
    throw new Error('workspace team registry requires an agent library with getDefinition and getSnapshot');
  }

  const rootDir = path.join(dataDir, TEAMS_DIR_NAME);
  const indexPath = path.join(rootDir, INDEX_FILE_NAME);
  const lockPath = `${indexPath}.lock`;
  const snapshotsRoot = path.join(rootDir, SNAPSHOTS_DIR_NAME);

  const withIndexLock = async (operation) => {
    try {
      return await withSourceControlFileLock(lockPath, operation);
    } catch (error) {
      if (error instanceof WorkspaceTeamError) throw error;
      if (error instanceof Error && 'code' in error && isString(error.code) && error.code.startsWith('SOURCE_CONTROL_LOCK_')) {
        throw new WorkspaceTeamError(
          'workspace team registry is busy; retry in a moment',
          'team_locked',
          { cause: error },
        );
      }
      throw error;
    }
  };

  const snapshotPath = (teamId, snapshotId) => {
    if (!IdSchema.safeParse(teamId).success) throw new WorkspaceTeamError('invalid team id', 'invalid_team_input');
    if (!IdSchema.safeParse(snapshotId).success) throw new WorkspaceTeamError('invalid team snapshot id', 'invalid_team_input');
    return path.join(snapshotsRoot, teamId, `${snapshotId}.json`);
  };

  const loadIndexUnlocked = async () => {
    let content;
    try {
      content = await fs.promises.readFile(indexPath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) return { version: REGISTRY_VERSION, updatedAt: now(), teams: [] };
      throw new WorkspaceTeamError(
        `workspace team index is unreadable: ${errorMessage(error)}`,
        'corrupt_team_index',
        { cause: error },
      );
    }

    const parsed = TeamIndexSchema.safeParse(parseJson(content, 'workspace team index', 'corrupt_team_index'));
    if (!parsed.success) {
      throw new WorkspaceTeamError(
        `workspace team index does not match its contract: ${parsed.error.message}`,
        'corrupt_team_index',
      );
    }
    return parsed.data;
  };

  const saveIndexUnlocked = async (index) => {
    const parsed = TeamIndexSchema.safeParse({
      ...index,
      version: REGISTRY_VERSION,
    });
    if (!parsed.success) {
      throw new WorkspaceTeamError(
        `workspace team index is invalid: ${parsed.error.message}`,
        'invalid_team_index',
      );
    }
    await fs.promises.mkdir(path.dirname(indexPath), { recursive: true, mode: 0o700 });
    writeFileAtomic(indexPath, `${JSON.stringify(parsed.data, null, 2)}\n`);
  };

  const readSnapshotUnlocked = async (teamId, snapshotId) => {
    const filePath = snapshotPath(teamId, snapshotId);
    let content;
    try {
      content = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) {
        throw new WorkspaceTeamError(
          `team snapshot ${teamId}/${snapshotId} was not found`,
          'team_snapshot_not_found',
        );
      }
      throw error;
    }

    const parsed = TeamSnapshotSchema.safeParse(parseJson(content, 'team snapshot', 'corrupt_team_snapshot'));
    if (!parsed.success) {
      throw new WorkspaceTeamError(
        `team snapshot ${teamId}/${snapshotId} does not match its contract: ${parsed.error.message}`,
        'corrupt_team_snapshot',
      );
    }
    if (parsed.data.snapshotId !== snapshotId || parsed.data.content.id !== teamId) {
      throw new WorkspaceTeamError(
        `team snapshot ${teamId}/${snapshotId} does not match its file identity`,
        'corrupt_team_snapshot',
      );
    }
    return parsed.data;
  };

  const writeSnapshotUnlocked = async (definition) => {
    const snapshotId = createSnapshotId();
    const snapshotHash = snapshotContentHash(definition);
    const snapshot = TeamSnapshotSchema.parse({
      version: REGISTRY_VERSION,
      snapshotId,
      snapshotHash,
      capturedAt: now(),
      content: definition,
    });
    const filePath = snapshotPath(definition.id, snapshotId);

    let existingContent = null;
    try {
      existingContent = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    if (existingContent !== null) {
      const parsedExisting = TeamSnapshotSchema.safeParse(parseJson(existingContent, 'team snapshot', 'corrupt_team_snapshot'));
      if (!parsedExisting.success) {
        throw new WorkspaceTeamError(
          `team snapshot ${definition.id}/${snapshotId} does not match its contract: ${parsedExisting.error.message}`,
          'corrupt_team_snapshot',
        );
      }
      if (parsedExisting.data.snapshotHash === snapshot.snapshotHash) return parsedExisting.data;
      throw new WorkspaceTeamError(
        `team snapshot ${definition.id}/${snapshotId} already exists with different content`,
        'team_snapshot_conflict',
      );
    }

    await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileAtomic(filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
    return snapshot;
  };

  const listSnapshotsUnlocked = async (teamId) => {
    const directory = path.join(snapshotsRoot, teamId);
    let entries;
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }

    const snapshots = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      snapshots.push(await readSnapshotUnlocked(teamId, entry.name.slice(0, -'.json'.length)));
    }
    snapshots.sort((left, right) => (
      left.content.definitionVersion - right.content.definitionVersion || left.capturedAt - right.capturedAt
    ));
    return snapshots;
  };

  const findEntry = (index, idOrName) => {
    const entry = index.teams.find((candidate) => (
      candidate.definition.id === idOrName || candidate.definition.name === idOrName
    ));
    if (entry === undefined) {
      throw new WorkspaceTeamError(`team not found: ${idOrName}`, 'team_not_found');
    }
    return entry;
  };

  const assertMutable = (entry) => {
    if (entry.definition.scope === 'builtin') {
      throw new WorkspaceTeamError(
        `built-in team ${entry.definition.name} is read-only; clone it instead`,
        'team_builtin_read_only',
      );
    }
    if (entry.definition.lifecycle === 'archived') {
      throw new WorkspaceTeamError(
        `archived team ${entry.definition.name} cannot change`,
        'team_archived',
      );
    }
  };

  const replaceEntry = (index, entry) => {
    const position = index.teams.findIndex((candidate) => candidate.definition.id === entry.definition.id);
    if (position === -1) index.teams.push(entry);
    else index.teams[position] = entry;
  };

  const writeEntryUnlocked = async (index, definition) => {
    const snapshot = await writeSnapshotUnlocked(definition);
    const entry = {
      snapshotId: snapshot.snapshotId,
      snapshotHash: snapshot.snapshotHash,
      definition: snapshot.content,
    };
    replaceEntry(index, entry);
    index.updatedAt = now();
    await saveIndexUnlocked(index);
    return entry;
  };

  const libraryDefinition = async (idOrName) => {
    let definition;
    try {
      definition = await agentLibrary.getDefinition(idOrName);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'definition_not_found') {
        throw new WorkspaceTeamError(
          `agent definition not found: ${idOrName}`,
          'agent_definition_not_found',
          { cause: error },
        );
      }
      throw error;
    }
    if (!isRecord(definition)) {
      throw new WorkspaceTeamError(
        `agent definition ${idOrName} is not a record`,
        'agent_definition_not_found',
      );
    }
    return definition;
  };

  const librarySnapshot = async (definitionId, snapshotId) => {
    let snapshot;
    try {
      snapshot = await agentLibrary.getSnapshot(definitionId, snapshotId);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'snapshot_not_found') {
        throw new WorkspaceTeamError(
          `agent snapshot ${definitionId}/${snapshotId} was not found`,
          'agent_snapshot_not_found',
          { cause: error },
        );
      }
      throw error;
    }
    if (!isRecord(snapshot)) {
      throw new WorkspaceTeamError(
        `agent snapshot ${definitionId}/${snapshotId} is not a record`,
        'agent_snapshot_not_found',
      );
    }
    return snapshot;
  };

  const assertAgentDefinitionActive = (definition) => {
    if (definition.lifecycle !== 'active') {
      throw new WorkspaceTeamError(
        `agent definition ${definition.agentName} is ${definition.lifecycle}, not active`,
        'agent_definition_not_active',
      );
    }
  };

  const resolveInputMember = async (input) => {
    const definition = await libraryDefinition(input.agentDefinitionId);
    assertAgentDefinitionActive(definition);
    const snapshotId = input.definitionSnapshotId ?? definition.currentSnapshotId;
    const snapshot = await librarySnapshot(definition.id, snapshotId);
    if (
      snapshot.definitionId !== definition.id
      || snapshot.agentName !== definition.agentName
    ) {
      throw new WorkspaceTeamError(
        `agent snapshot ${definition.id}/${snapshotId} does not belong to ${definition.agentName}`,
        'agent_snapshot_mismatch',
      );
    }

    const member = {
      key: input.key,
      agentDefinitionId: definition.id,
      agentName: definition.agentName,
      definitionSnapshotId: snapshot.snapshotId,
      definitionSnapshotHash: snapshot.contentHash,
    };
    if (input.role !== undefined) member.role = input.role;
    if (input.modelOverride !== undefined) member.modelOverride = input.modelOverride;
    if (input.prompt !== undefined) member.prompt = input.prompt;
    return member;
  };

  const resolveInputMembers = async (inputs) => {
    const members = [];
    for (const input of inputs) members.push(await resolveInputMember(input));
    return members;
  };

  const resolveStoredMember = async (member) => {
    const definition = await libraryDefinition(member.agentDefinitionId);
    assertAgentDefinitionActive(definition);
    if (definition.id !== member.agentDefinitionId) {
      throw new WorkspaceTeamError(
        `team member ${member.key} references definition ${member.agentDefinitionId}, but the library returned ${definition.id}`,
        'agent_snapshot_mismatch',
      );
    }
    if (definition.agentName !== member.agentName) {
      throw new WorkspaceTeamError(
        `team member ${member.key} names agent ${member.agentName}, but definition ${definition.id} is ${definition.agentName}`,
        'agent_snapshot_mismatch',
      );
    }
    const snapshot = await librarySnapshot(definition.id, member.definitionSnapshotId);
    if (
      snapshot.snapshotId !== member.definitionSnapshotId
      || snapshot.definitionId !== definition.id
      || snapshot.agentName !== member.agentName
      || snapshot.contentHash !== member.definitionSnapshotHash
    ) {
      throw new WorkspaceTeamError(
        `team member ${member.key} no longer matches its pinned agent snapshot`,
        'agent_snapshot_mismatch',
      );
    }
    let model;
    try {
      model = ModelBindingSchema.parse(member.modelOverride ?? snapshot.model);
    } catch (error) {
      throw new WorkspaceTeamError(
        `team member ${member.key} has an invalid model binding: ${errorMessage(error)}`,
        'invalid_team_definition',
        { cause: error },
      );
    }
    return { definition, snapshot, model };
  };

  const toRunMember = (member, resolved) => {
    const runModel = {
      providerID: resolved.model.providerID,
      modelID: resolved.model.modelID,
    };
    if (resolved.model.variant !== undefined) runModel.variant = resolved.model.variant;
    const runMember = {
      key: member.key,
      agentDefinitionId: member.agentDefinitionId,
      agentName: member.agentName,
      model: runModel,
      definition: {
        snapshotId: member.definitionSnapshotId,
        contentHash: member.definitionSnapshotHash,
      },
      parameters: resolved.snapshot.parameters,
    };
    if (member.prompt !== undefined) runMember.prompt = member.prompt;
    if (member.role !== undefined) runMember.role = member.role;
    return runMember;
  };

  const materializeEntry = async (entry) => {
    const definition = entry.definition;
    const maxMembers = definition.caps.maxMembers ?? LEGACY_MAX_MEMBERS;
    if (maxMembers > LEGACY_MAX_MEMBERS) {
      throw new WorkspaceTeamError(
        `team maxMembers ${maxMembers} exceeds the legacy team-core member limit of ${LEGACY_MAX_MEMBERS}; the limit is not raised`,
        'team_cap_exceeds_legacy_limit',
      );
    }
    if (definition.members.length > maxMembers) {
      throw new WorkspaceTeamError(
        `team '${definition.name}' declares ${definition.members.length} members, over its configured maxMembers ${maxMembers}`,
        'team_member_cap_exceeded',
        { memberCount: definition.members.length, maxMembers },
      );
    }

    const resolvedByKey = new Map();
    for (const member of definition.members) {
      resolvedByKey.set(member.key, await resolveStoredMember(member));
    }

    const agentNames = new Set([...resolvedByKey.values()].map((resolved) => resolved.definition.agentName));
    const specMembers = definition.members.map((member) => {
      const specMember = {
        kind: 'subagent_type',
        name: member.key,
        subagent_type: member.agentName,
        backendType: 'in-process',
        isActive: true,
      };
      if (member.prompt !== undefined) specMember.prompt = member.prompt;
      return specMember;
    });
    const specInput = {
      version: 1,
      name: definition.name,
      leadAgentId: definition.lead.memberKey,
      members: specMembers,
      createdAt: definition.createdAt,
    };
    if (definition.description !== undefined) specInput.description = definition.description;

    let spec;
    try {
      spec = TeamSpecSchema.parse(specInput);
      validateWorkspaceSpec(spec, {
        isKnownDefinition: (agentName) => agentNames.has(agentName),
        maxMembers,
      });
    } catch (error) {
      if (error instanceof TeamSpecValidationError) {
        const code = error.code === 'TEAM_MEMBER_LIMIT_EXCEEDED'
          ? 'team_member_cap_exceeded'
          : 'invalid_team_definition';
        throw new WorkspaceTeamError(error.message, code, { cause: error });
      }
      throw new WorkspaceTeamError(
        `team '${definition.name}' cannot materialize to a team-core spec: ${errorMessage(error)}`,
        'invalid_team_definition',
        { cause: error },
      );
    }

    const leadMember = definition.members.find((member) => member.key === definition.lead.memberKey);
    const leadResolved = leadMember === undefined ? undefined : resolvedByKey.get(leadMember.key);
    if (leadMember === undefined || leadResolved === undefined) {
      throw new WorkspaceTeamError(
        `team '${definition.name}' has no resolvable lead member`,
        'invalid_team_definition',
      );
    }
    const specialistMembers = definition.members.filter((member) => member.key !== leadMember.key);
    if (specialistMembers.length === 0) {
      throw new WorkspaceTeamError(
        `team '${definition.name}' has only a lead; a workspace run needs at least one specialist`,
        'team_has_no_specialists',
      );
    }

    const members = specialistMembers.map((member) => toRunMember(member, resolvedByKey.get(member.key)));
    const models = {};
    for (const member of members) {
      models[member.key] = { providerID: member.model.providerID, modelID: member.model.modelID };
    }

    const maxWallClockMinutes = definition.caps.maxWallClockMinutes ?? 120;
    const maxParallelMembers = definition.executionMode === 'serial'
      ? 1
      : (definition.caps.maxParallelMembers ?? Math.min(4, members.length));
    if (maxParallelMembers < 1 || maxParallelMembers > LEGACY_MAX_MEMBERS) {
      throw new WorkspaceTeamError(
        `team '${definition.name}' resolves an invalid maxParallelMembers ${maxParallelMembers}`,
        'invalid_team_definition',
      );
    }

    const materialized = {
      team: teamView(entry),
      spec,
      lead: toRunMember(leadMember, leadResolved),
      members,
      models,
      bounds: {
        maxMembers: maxMembers - 1,
        maxParallelMembers,
        maxWallClockMinutes,
      },
      agentNames: [...agentNames],
      sidecarDefinitions: {
        teamId: definition.id,
        teamSnapshotId: entry.snapshotId,
        workflowId: definition.workflow.definitionId,
        agentSnapshotIds: [...new Set(definition.members.map((member) => member.definitionSnapshotId))],
      },
      executionMode: definition.executionMode,
      caps: definition.caps,
      workflow: definition.workflow,
    };
    if (definition.qualityPolicy !== undefined) materialized.qualityPolicy = definition.qualityPolicy;
    return materialized;
  };

  const listTeams = async () => withIndexLock(async () => {
    const index = await loadIndexUnlocked();
    return [...index.teams]
      .sort((left, right) => left.definition.name.localeCompare(right.definition.name))
      .map(teamView);
  });

  const getTeam = async (idOrName) => withIndexLock(async () => (
    teamView(findEntry(await loadIndexUnlocked(), idOrName))
  ));

  const createTeam = async (input) => {
    const parsed = parseInput(CreateTeamInputSchema, input, 'create team');
    assertCapsWithinLegacyLimit(parsed.caps);
    assertComposition(parsed.members, parsed.leadMemberKey);
    const members = await resolveInputMembers(parsed.members);
    const id = teamIdForName(parsed.name);

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      if (index.teams.some((entry) => entry.definition.id === id || entry.definition.name === parsed.name)) {
        throw new WorkspaceTeamError(`team already exists: ${parsed.name}`, 'team_exists');
      }
      const updatedAt = now();
      const definition = buildDefinition({
        id,
        name: parsed.name,
        displayName: parsed.displayName,
        description: parsed.description,
        definitionVersion: 1,
        scope: parsed.scope,
        lifecycle: 'active',
        leadMemberKey: parsed.leadMemberKey,
        members,
        executionMode: parsed.executionMode,
        workflow: parsed.workflow,
        caps: parsed.caps,
        qualityPolicy: parsed.qualityPolicy,
        createdAt: updatedAt,
        updatedAt,
      });
      return teamView(await writeEntryUnlocked(index, definition));
    });
  };

  // Built-in pack installation is the only path that writes `scope: "builtin"`.
  // It is idempotent: an unchanged pack returns the existing version, while a
  // changed pack appends a new version and snapshot like any other transition.
  // A user record with the same id/name is never overwritten.
  const installBuiltinTeam = async (input) => {
    const parsed = parseInput(InstallBuiltinTeamInputSchema, input, 'install built-in team');
    assertCapsWithinLegacyLimit(parsed.caps);
    assertComposition(parsed.members, parsed.leadMemberKey);
    const members = await resolveInputMembers(parsed.members);
    const id = teamIdForName(parsed.name);

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const existing = index.teams.find((entry) => (
        entry.definition.id === id || entry.definition.name === parsed.name
      ));
      if (existing !== undefined && existing.definition.scope !== 'builtin') {
        throw new WorkspaceTeamError(`team already exists: ${parsed.name}`, 'team_exists');
      }
      const updatedAt = now();
      const definition = buildDefinition({
        id,
        name: parsed.name,
        displayName: parsed.displayName,
        description: parsed.description,
        definitionVersion: existing === undefined ? 1 : existing.definition.definitionVersion + 1,
        scope: 'builtin',
        lifecycle: 'active',
        leadMemberKey: parsed.leadMemberKey,
        members,
        executionMode: parsed.executionMode,
        workflow: parsed.workflow,
        caps: parsed.caps,
        qualityPolicy: parsed.qualityPolicy,
        createdAt: existing?.definition.createdAt ?? updatedAt,
        updatedAt,
      });
      if (
        existing !== undefined
        && snapshotContentHash(comparableDefinition(definition))
          === snapshotContentHash(comparableDefinition(existing.definition))
      ) {
        return teamView(existing);
      }
      return teamView(await writeEntryUnlocked(index, definition));
    });
  };

  const updateTeam = async (idOrName, input) => {
    const parsed = parseInput(UpdateTeamInputSchema, input, 'update team');
    if (parsed.caps !== undefined) assertCapsWithinLegacyLimit(parsed.caps);
    const resolvedMembers = parsed.members === undefined ? null : await resolveInputMembers(parsed.members);

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const current = findEntry(index, idOrName);
      assertMutable(current);
      const members = resolvedMembers ?? current.definition.members;
      const leadMemberKey = parsed.leadMemberKey ?? current.definition.lead.memberKey;
      assertComposition(members, leadMemberKey);
      const updatedAt = now();
      const definition = buildDefinition({
        id: current.definition.id,
        name: current.definition.name,
        displayName: parsed.displayName ?? current.definition.displayName,
        description: parsed.description ?? current.definition.description,
        definitionVersion: current.definition.definitionVersion + 1,
        scope: parsed.scope ?? current.definition.scope,
        lifecycle: current.definition.lifecycle,
        leadMemberKey,
        members,
        executionMode: parsed.executionMode ?? current.definition.executionMode,
        workflow: parsed.workflow ?? current.definition.workflow,
        caps: parsed.caps ?? current.definition.caps,
        qualityPolicy: parsed.qualityPolicy ?? current.definition.qualityPolicy,
        createdAt: current.definition.createdAt,
        updatedAt,
      });
      return teamView(await writeEntryUnlocked(index, definition));
    });
  };

  const cloneTeam = async (idOrName, input = {}) => {
    const parsed = parseInput(CloneTeamInputSchema, input, 'clone team');

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const source = findEntry(index, idOrName);
      const baseName = parsed.name ?? `${source.definition.name}-copy`;
      let name = baseName;
      let suffix = 2;
      while (index.teams.some((entry) => entry.definition.name === name)) {
        name = `${baseName}-${suffix}`;
        suffix += 1;
      }
      const updatedAt = now();
      const definition = buildDefinition({
        id: teamIdForName(name),
        name,
        displayName: parsed.displayName ?? `${source.definition.displayName} copy`,
        description: source.definition.description,
        definitionVersion: 1,
        scope: parsed.scope,
        lifecycle: 'active',
        leadMemberKey: source.definition.lead.memberKey,
        members: source.definition.members,
        executionMode: source.definition.executionMode,
        workflow: source.definition.workflow,
        caps: source.definition.caps,
        qualityPolicy: source.definition.qualityPolicy,
        createdAt: updatedAt,
        updatedAt,
      });
      return teamView(await writeEntryUnlocked(index, definition));
    });
  };

  const archiveTeam = async (idOrName) => withIndexLock(async () => {
    const index = await loadIndexUnlocked();
    const current = findEntry(index, idOrName);
    if (current.definition.scope === 'builtin') {
      throw new WorkspaceTeamError(
        `built-in team ${current.definition.name} is read-only; clone it instead`,
        'team_builtin_read_only',
      );
    }
    if (current.definition.lifecycle === 'archived') return teamView(current);

    const updatedAt = now();
    const definition = buildDefinition({
      id: current.definition.id,
      name: current.definition.name,
      displayName: current.definition.displayName,
      description: current.definition.description,
      definitionVersion: current.definition.definitionVersion + 1,
      scope: current.definition.scope,
      lifecycle: 'archived',
      leadMemberKey: current.definition.lead.memberKey,
      members: current.definition.members,
      executionMode: current.definition.executionMode,
      workflow: current.definition.workflow,
      caps: current.definition.caps,
      qualityPolicy: current.definition.qualityPolicy,
      createdAt: current.definition.createdAt,
      updatedAt,
    });
    return teamView(await writeEntryUnlocked(index, definition));
  });

  const materializeTeam = async (idOrName) => withIndexLock(async () => {
    const entry = findEntry(await loadIndexUnlocked(), idOrName);
    return materializeEntry(entry);
  });

  const materializeTeamSnapshot = async (idOrName, snapshotId) => withIndexLock(async () => {
    const current = findEntry(await loadIndexUnlocked(), idOrName);
    const snapshot = await readSnapshotUnlocked(current.definition.id, snapshotId);
    return materializeEntry({
      snapshotId: snapshot.snapshotId,
      snapshotHash: snapshot.snapshotHash,
      definition: snapshot.content,
    });
  });

  const resolveRunTeam = async (selection) => {
    const parsed = parseInput(RunTeamSelectionSchema, selection, 'team run selection');
    return withIndexLock(async () => {
      const current = findEntry(await loadIndexUnlocked(), parsed.teamId);
      if (current.definition.lifecycle !== 'active') {
        throw new WorkspaceTeamError(
          `team '${current.definition.name}' is ${current.definition.lifecycle}, not active`,
          'team_archived',
        );
      }
      if (parsed.snapshotId === undefined) return materializeEntry(current);
      const snapshot = await readSnapshotUnlocked(current.definition.id, parsed.snapshotId);
      if (snapshot.content.lifecycle !== 'active') {
        throw new WorkspaceTeamError(
          `team snapshot '${parsed.snapshotId}' is ${snapshot.content.lifecycle}, not active`,
          'team_archived',
        );
      }
      return materializeEntry({
        snapshotId: snapshot.snapshotId,
        snapshotHash: snapshot.snapshotHash,
        definition: snapshot.content,
      });
    });
  };

  const listTeamSnapshots = async (idOrName) => withIndexLock(async () => {
    const entry = findEntry(await loadIndexUnlocked(), idOrName);
    return listSnapshotsUnlocked(entry.definition.id);
  });

  const getTeamSnapshot = async (idOrName, snapshotId) => withIndexLock(async () => {
    const entry = findEntry(await loadIndexUnlocked(), idOrName);
    return readSnapshotUnlocked(entry.definition.id, snapshotId);
  });

  return Object.freeze({
    dataDir,
    indexPath,
    snapshotPaths: {
      root: snapshotsRoot,
      file: snapshotPath,
    },
    listTeams,
    getTeam,
    createTeam,
    installBuiltinTeam,
    updateTeam,
    cloneTeam,
    archiveTeam,
    materializeTeam,
    materializeTeamSnapshot,
    resolveRunTeam,
    listTeamSnapshots,
    getTeamSnapshot,
    teamIdForName,
  });
}
