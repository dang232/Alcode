// Workspace workflow registry: versioned workflow records over team-core.
//
// A workflow is a declarative task graph: stages with stable ids, dependency
// edges, routing hints, acceptance criteria, an optional quality gate and a
// run-level fan-out cap. The current record and every historical version live
// under `<dataDir>/agent-workspace/workflows/`; versions are written once and
// never rewritten.
//
// Materialization is not a second workflow engine. Stage nodes are validated
// with the team-core `validateTaskGraph` primitives and returned as the same
// `TaskGraphNode` shape the controller already writes through
// `createTeamTaskGraph`. The registry never writes tasks, starts a session or
// creates a run: the controller owns task persistence and the run sidecar.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { validateTaskGraph } from '../../../../omo-engine/team-core/src/team-tasklist/graph.ts';
import { writeFileAtomic } from '../opencode/atomic-write.js';
import { withSourceControlFileLock } from '../source-control/file-lock.js';
import { isRecord, isString } from '../shared/guards.js';
import {
  WorkflowDefinitionSchema,
  WorkflowStageSchema,
  snapshotContentHash,
} from './contracts.js';

const REGISTRY_VERSION = 1;
const WORKFLOWS_DIR_NAME = path.join('agent-workspace', 'workflows');
const INDEX_FILE_NAME = 'index.json';
const SNAPSHOTS_DIR_NAME = 'snapshots';
const DEFAULT_MAX_FAN_OUT = 16;

const IdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const ContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const TimestampSchema = z.number().int().positive();
const NonEmptyStringSchema = z.string().trim().min(1);
const WorkflowNameSchema = z.string().min(1).max(64).regex(/^[a-z0-9-]+$/);

const CreateWorkflowInputSchema = z.object({
  name: WorkflowNameSchema,
  displayName: NonEmptyStringSchema,
  description: z.string().optional(),
  scope: z.enum(['personal', 'project', 'organization']).default('personal'),
  stages: z.array(WorkflowStageSchema).min(1),
  maxFanOut: z.number().int().positive().optional(),
}).strict();

const InstallBuiltinWorkflowInputSchema = z.object({
  name: WorkflowNameSchema,
  displayName: NonEmptyStringSchema,
  description: z.string().optional(),
  stages: z.array(WorkflowStageSchema).min(1),
  maxFanOut: z.number().int().positive().optional(),
}).strict();

const UpdateWorkflowInputSchema = z.object({
  displayName: NonEmptyStringSchema.optional(),
  description: z.string().optional(),
  scope: z.enum(['personal', 'project', 'organization']).optional(),
  stages: z.array(WorkflowStageSchema).min(1).optional(),
  maxFanOut: z.number().int().positive().optional(),
}).strict();

const CloneWorkflowInputSchema = z.object({
  name: WorkflowNameSchema.optional(),
  displayName: NonEmptyStringSchema.optional(),
  scope: z.enum(['personal', 'project']).default('personal'),
}).strict();

const SaveTemplateInputSchema = z.object({
  name: WorkflowNameSchema.optional(),
  displayName: NonEmptyStringSchema.optional(),
  scope: z.enum(['personal', 'project']).default('personal'),
}).strict();

const RunWorkflowSelectionSchema = z.object({
  workflowId: IdSchema,
  definitionVersion: z.number().int().positive().optional(),
  snapshotId: IdSchema.optional(),
}).strict();

const WorkflowSnapshotSchema = z.object({
  version: z.literal(REGISTRY_VERSION),
  snapshotId: IdSchema,
  snapshotHash: ContentHashSchema,
  capturedAt: TimestampSchema,
  content: WorkflowDefinitionSchema,
}).strict().superRefine((snapshot, ctx) => {
  if (snapshotContentHash(snapshot.content) !== snapshot.snapshotHash) {
    ctx.addIssue({ code: 'custom', message: 'snapshotHash does not match the workflow content', path: ['snapshotHash'] });
  }
});

const WorkflowIndexEntrySchema = z.object({
  snapshotId: IdSchema,
  snapshotHash: ContentHashSchema,
  definition: WorkflowDefinitionSchema,
}).strict();

const WorkflowIndexSchema = z.object({
  version: z.literal(REGISTRY_VERSION),
  updatedAt: TimestampSchema,
  workflows: z.array(WorkflowIndexEntrySchema),
}).strict().superRefine((index, ctx) => {
  const ids = new Set();
  const names = new Set();
  for (const [position, entry] of index.workflows.entries()) {
    if (ids.has(entry.definition.id)) {
      ctx.addIssue({ code: 'custom', message: `duplicate workflow id: ${entry.definition.id}`, path: ['workflows', position, 'definition', 'id'] });
    }
    if (names.has(entry.definition.name)) {
      ctx.addIssue({ code: 'custom', message: `duplicate workflow name: ${entry.definition.name}`, path: ['workflows', position, 'definition', 'name'] });
    }
    if (snapshotContentHash(entry.definition) !== entry.snapshotHash) {
      ctx.addIssue({ code: 'custom', message: 'entry snapshotHash does not match the workflow content', path: ['workflows', position, 'snapshotHash'] });
    }
    ids.add(entry.definition.id);
    names.add(entry.definition.name);
  }
});

export class WorkspaceWorkflowError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'WorkspaceWorkflowError';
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
    throw new WorkspaceWorkflowError(
      `${label} input is invalid: ${parsed.error.message}`,
      'invalid_workflow_input',
    );
  }
  return parsed.data;
}

function parseJson(text, label, code) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new WorkspaceWorkflowError(
      `${label} is not valid JSON: ${errorMessage(error)}`,
      code,
    );
  }
}

function workflowIdForName(name) {
  return `workflow_${createHash('sha256').update(name).digest('hex').slice(0, 24)}`;
}

function snapshotIdFactory() {
  return `snap_${randomUUID()}`;
}

function workflowView(entry) {
  return {
    ...entry.definition,
    currentSnapshotId: entry.snapshotId,
    currentSnapshotHash: entry.snapshotHash,
  };
}

function assertFanOut(stages, maxFanOut) {
  if (stages.length > maxFanOut) {
    throw new WorkspaceWorkflowError(
      `workflow declares ${stages.length} stages, over its maxFanOut ${maxFanOut}`,
      'workflow_fanout_exceeded',
      { stageCount: stages.length, maxFanOut },
    );
  }
}

function buildDefinition(input) {
  const candidate = {
    version: REGISTRY_VERSION,
    id: input.id,
    name: input.name,
    displayName: input.displayName,
    definitionVersion: input.definitionVersion,
    scope: input.scope,
    lifecycle: input.lifecycle,
    stages: input.stages,
    maxFanOut: input.maxFanOut,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
  if (input.description !== undefined) candidate.description = input.description;

  const parsed = WorkflowDefinitionSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new WorkspaceWorkflowError(
      `workflow definition is invalid: ${parsed.error.message}`,
      'invalid_workflow_definition',
    );
  }
  return parsed.data;
}

function comparableDefinition(definition) {
  const { definitionVersion, updatedAt, ...content } = definition;
  return content;
}

function buildStageNodes(definition, snapshot, agentNames) {
  const blocksByStage = new Map(definition.stages.map((stage) => [stage.id, []]));
  for (const stage of definition.stages) {
    for (const dependency of stage.dependsOn) {
      const blocked = blocksByStage.get(dependency);
      if (blocked !== undefined) blocked.push(stage.id);
    }
  }

  return definition.stages.map((stage, index) => {
    const metadata = {
      taskKey: stage.id,
      workflowId: definition.id,
      workflowVersion: definition.definitionVersion,
      workflowSnapshotId: snapshot.snapshotId,
      workflowSnapshotHash: snapshot.snapshotHash,
      stageId: stage.id,
      stageName: stage.name,
      stageIndex: index,
      approvalRequired: stage.approvalRequired,
      inputs: [...stage.inputs],
      outputs: [...stage.outputs],
      acceptanceCriteria: [...stage.acceptance],
    };
    if (stage.agentDefinitionId !== undefined) {
      metadata.agentDefinitionId = stage.agentDefinitionId;
      const agentName = agentNames.get(stage.agentDefinitionId);
      if (agentName !== undefined) metadata.agentName = agentName;
    }
    if (stage.agentRole !== undefined) metadata.agentRole = stage.agentRole;
    if (stage.qualityGate !== undefined) metadata.qualityGate = stage.qualityGate;
    if (stage.retries !== undefined) metadata.retries = stage.retries;
    if (stage.timeoutSeconds !== undefined) metadata.timeoutSeconds = stage.timeoutSeconds;

    const node = {
      id: stage.id,
      subject: stage.name,
      description: stage.description ?? `Workflow stage '${stage.name}'`,
      blocks: [...(blocksByStage.get(stage.id) ?? [])],
      blockedBy: [...stage.dependsOn],
      metadata,
    };
    return node;
  });
}

function materializeEntry(entry, agentNames) {
  const definition = entry.definition;
  assertFanOut(definition.stages, definition.maxFanOut);

  let validated;
  try {
    validated = validateTaskGraph(
      buildStageNodes(definition, entry, agentNames),
      { maxTasks: definition.maxFanOut },
    );
  } catch (error) {
    throw new WorkspaceWorkflowError(
      `workflow '${definition.name}' is not a valid task graph: ${errorMessage(error)}`,
      'invalid_workflow_definition',
      { cause: error },
    );
  }

  const stageById = new Map(definition.stages.map((stage, index) => [stage.id, { stage, index }]));
  const nodeById = new Map(validated.nodes.map((node) => [node.id, node]));
  const stages = validated.order.map((orderedNode) => {
    const id = orderedNode.id;
    const stageEntry = stageById.get(id);
    const node = nodeById.get(id);
    if (stageEntry === undefined || node === undefined) {
      throw new WorkspaceWorkflowError(
        `workflow '${definition.name}' lost stage '${id}' during materialization`,
        'invalid_workflow_definition',
      );
    }
    const stage = stageEntry.stage;
    const view = {
      id: stage.id,
      name: stage.name,
      index: stageEntry.index,
      dependsOn: [...stage.dependsOn],
      blocks: [...node.blocks],
      approvalRequired: stage.approvalRequired,
      inputs: [...stage.inputs],
      outputs: [...stage.outputs],
      acceptance: [...stage.acceptance],
    };
    if (stage.description !== undefined) view.description = stage.description;
    if (stage.agentDefinitionId !== undefined) view.agentDefinitionId = stage.agentDefinitionId;
    if (stage.agentRole !== undefined) view.agentRole = stage.agentRole;
    const agentName = stage.agentDefinitionId === undefined
      ? undefined
      : agentNames.get(stage.agentDefinitionId);
    if (agentName !== undefined) view.agentName = agentName;
    if (stage.qualityGate !== undefined) view.qualityGate = stage.qualityGate;
    if (stage.retries !== undefined) view.retries = stage.retries;
    if (stage.timeoutSeconds !== undefined) view.timeoutSeconds = stage.timeoutSeconds;
    return view;
  });

  return {
    workflow: workflowView(entry),
    snapshot: {
      snapshotId: entry.snapshotId,
      snapshotHash: entry.snapshotHash,
    },
    maxFanOut: definition.maxFanOut,
    stages,
    tasks: validated.nodes,
    order: validated.order.map((node) => node.id),
  };
}

/**
 * @param {object} options
 * @param {string} options.dataDir Alcode data directory.
 * @param {object} options.agentLibrary the Agent Library (or a test double)
 *   exposing `getDefinition`.
 * @param {() => number} [options.now]
 * @param {() => string} [options.createSnapshotId]
 */
export function createWorkspaceWorkflowRegistry({
  dataDir,
  agentLibrary,
  now = Date.now,
  createSnapshotId = snapshotIdFactory,
} = {}) {
  if (dataDir === undefined || dataDir === null || dataDir === '') {
    throw new Error('workspace workflow registry requires a data directory');
  }
  if (!isRecord(agentLibrary) || !(agentLibrary.getDefinition instanceof Function)) {
    throw new Error('workspace workflow registry requires an agent library with getDefinition');
  }

  const rootDir = path.join(dataDir, WORKFLOWS_DIR_NAME);
  const indexPath = path.join(rootDir, INDEX_FILE_NAME);
  const lockPath = `${indexPath}.lock`;
  const snapshotsRoot = path.join(rootDir, SNAPSHOTS_DIR_NAME);

  const withIndexLock = async (operation) => {
    try {
      return await withSourceControlFileLock(lockPath, operation);
    } catch (error) {
      if (error instanceof WorkspaceWorkflowError) throw error;
      if (error instanceof Error && 'code' in error && isString(error.code) && error.code.startsWith('SOURCE_CONTROL_LOCK_')) {
        throw new WorkspaceWorkflowError(
          'workspace workflow registry is busy; retry in a moment',
          'workflow_locked',
          { cause: error },
        );
      }
      throw error;
    }
  };

  const snapshotPath = (workflowId, snapshotId) => {
    if (!IdSchema.safeParse(workflowId).success) throw new WorkspaceWorkflowError('invalid workflow id', 'invalid_workflow_input');
    if (!IdSchema.safeParse(snapshotId).success) throw new WorkspaceWorkflowError('invalid workflow snapshot id', 'invalid_workflow_input');
    return path.join(snapshotsRoot, workflowId, `${snapshotId}.json`);
  };

  const loadIndexUnlocked = async () => {
    let content;
    try {
      content = await fs.promises.readFile(indexPath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) return { version: REGISTRY_VERSION, updatedAt: now(), workflows: [] };
      throw new WorkspaceWorkflowError(
        `workspace workflow index is unreadable: ${errorMessage(error)}`,
        'corrupt_workflow_index',
        { cause: error },
      );
    }

    const parsed = WorkflowIndexSchema.safeParse(parseJson(content, 'workspace workflow index', 'corrupt_workflow_index'));
    if (!parsed.success) {
      throw new WorkspaceWorkflowError(
        `workspace workflow index does not match its contract: ${parsed.error.message}`,
        'corrupt_workflow_index',
      );
    }
    return parsed.data;
  };

  const saveIndexUnlocked = async (index) => {
    const parsed = WorkflowIndexSchema.safeParse({
      ...index,
      version: REGISTRY_VERSION,
    });
    if (!parsed.success) {
      throw new WorkspaceWorkflowError(
        `workspace workflow index is invalid: ${parsed.error.message}`,
        'invalid_workflow_index',
      );
    }
    await fs.promises.mkdir(path.dirname(indexPath), { recursive: true, mode: 0o700 });
    writeFileAtomic(indexPath, `${JSON.stringify(parsed.data, null, 2)}\n`);
  };

  const readSnapshotUnlocked = async (workflowId, snapshotId) => {
    const filePath = snapshotPath(workflowId, snapshotId);
    let content;
    try {
      content = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) {
        throw new WorkspaceWorkflowError(
          `workflow snapshot ${workflowId}/${snapshotId} was not found`,
          'workflow_snapshot_not_found',
        );
      }
      throw error;
    }

    const parsed = WorkflowSnapshotSchema.safeParse(parseJson(content, 'workflow snapshot', 'corrupt_workflow_snapshot'));
    if (!parsed.success) {
      throw new WorkspaceWorkflowError(
        `workflow snapshot ${workflowId}/${snapshotId} does not match its contract: ${parsed.error.message}`,
        'corrupt_workflow_snapshot',
      );
    }
    if (parsed.data.snapshotId !== snapshotId || parsed.data.content.id !== workflowId) {
      throw new WorkspaceWorkflowError(
        `workflow snapshot ${workflowId}/${snapshotId} does not match its file identity`,
        'corrupt_workflow_snapshot',
      );
    }
    return parsed.data;
  };

  const writeSnapshotUnlocked = async (definition) => {
    const snapshotId = createSnapshotId();
    const snapshotHash = snapshotContentHash(definition);
    const snapshot = WorkflowSnapshotSchema.parse({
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
      const parsedExisting = WorkflowSnapshotSchema.safeParse(parseJson(existingContent, 'workflow snapshot', 'corrupt_workflow_snapshot'));
      if (!parsedExisting.success) {
        throw new WorkspaceWorkflowError(
          `workflow snapshot ${definition.id}/${snapshotId} does not match its contract: ${parsedExisting.error.message}`,
          'corrupt_workflow_snapshot',
        );
      }
      if (parsedExisting.data.snapshotHash === snapshot.snapshotHash) return parsedExisting.data;
      throw new WorkspaceWorkflowError(
        `workflow snapshot ${definition.id}/${snapshotId} already exists with different content`,
        'workflow_snapshot_conflict',
      );
    }

    await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileAtomic(filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
    return snapshot;
  };

  const listSnapshotsUnlocked = async (workflowId) => {
    const directory = path.join(snapshotsRoot, workflowId);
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
      snapshots.push(await readSnapshotUnlocked(workflowId, entry.name.slice(0, -'.json'.length)));
    }
    snapshots.sort((left, right) => (
      left.content.definitionVersion - right.content.definitionVersion || left.capturedAt - right.capturedAt
    ));
    return snapshots;
  };

  const findEntry = (index, idOrName) => {
    const entry = index.workflows.find((candidate) => (
      candidate.definition.id === idOrName || candidate.definition.name === idOrName
    ));
    if (entry === undefined) {
      throw new WorkspaceWorkflowError(`workflow not found: ${idOrName}`, 'workflow_not_found');
    }
    return entry;
  };

  const assertMutable = (entry) => {
    if (entry.definition.scope === 'builtin') {
      throw new WorkspaceWorkflowError(
        `built-in workflow ${entry.definition.name} is read-only; clone it instead`,
        'workflow_builtin_read_only',
      );
    }
    if (entry.definition.lifecycle === 'archived') {
      throw new WorkspaceWorkflowError(
        `archived workflow ${entry.definition.name} cannot change`,
        'workflow_archived',
      );
    }
  };

  const replaceEntry = (index, entry) => {
    const position = index.workflows.findIndex((candidate) => candidate.definition.id === entry.definition.id);
    if (position === -1) index.workflows.push(entry);
    else index.workflows[position] = entry;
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
        throw new WorkspaceWorkflowError(
          `agent definition not found: ${idOrName}`,
          'agent_definition_not_found',
          { cause: error },
        );
      }
      throw error;
    }
    if (!isRecord(definition)) {
      throw new WorkspaceWorkflowError(
        `agent definition ${idOrName} is not a record`,
        'agent_definition_not_found',
      );
    }
    return definition;
  };

  const stageAgentNames = async (stages) => {
    const names = new Map();
    for (const stage of stages) {
      if (stage.agentDefinitionId === undefined) continue;
      if (names.has(stage.agentDefinitionId)) continue;
      const definition = await libraryDefinition(stage.agentDefinitionId);
      if (definition.lifecycle !== 'active') {
        throw new WorkspaceWorkflowError(
          `agent definition ${definition.agentName} is ${definition.lifecycle}, not active`,
          'agent_definition_not_active',
        );
      }
      names.set(stage.agentDefinitionId, definition.agentName);
    }
    return names;
  };

  const listWorkflows = async () => withIndexLock(async () => {
    const index = await loadIndexUnlocked();
    return [...index.workflows]
      .sort((left, right) => left.definition.name.localeCompare(right.definition.name))
      .map(workflowView);
  });

  const getWorkflow = async (idOrName) => withIndexLock(async () => (
    workflowView(findEntry(await loadIndexUnlocked(), idOrName))
  ));

  const createWorkflow = async (input) => {
    const parsed = parseInput(CreateWorkflowInputSchema, input, 'create workflow');
    const maxFanOut = parsed.maxFanOut ?? DEFAULT_MAX_FAN_OUT;
    assertFanOut(parsed.stages, maxFanOut);
    await stageAgentNames(parsed.stages);
    const id = workflowIdForName(parsed.name);

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      if (index.workflows.some((entry) => entry.definition.id === id || entry.definition.name === parsed.name)) {
        throw new WorkspaceWorkflowError(`workflow already exists: ${parsed.name}`, 'workflow_exists');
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
        stages: parsed.stages,
        maxFanOut,
        createdAt: updatedAt,
        updatedAt,
      });
      return workflowView(await writeEntryUnlocked(index, definition));
    });
  };

  // Built-in pack installation is the only path that writes `scope: "builtin"`.
  // It is idempotent: an unchanged pack returns the existing version, while a
  // changed pack appends a new version and snapshot like any other transition.
  // A user record with the same id/name is never overwritten.
  const installBuiltinWorkflow = async (input) => {
    const parsed = parseInput(InstallBuiltinWorkflowInputSchema, input, 'install built-in workflow');
    const maxFanOut = parsed.maxFanOut ?? DEFAULT_MAX_FAN_OUT;
    assertFanOut(parsed.stages, maxFanOut);
    await stageAgentNames(parsed.stages);
    const id = workflowIdForName(parsed.name);

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const existing = index.workflows.find((entry) => (
        entry.definition.id === id || entry.definition.name === parsed.name
      ));
      if (existing !== undefined && existing.definition.scope !== 'builtin') {
        throw new WorkspaceWorkflowError(`workflow already exists: ${parsed.name}`, 'workflow_exists');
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
        stages: parsed.stages,
        maxFanOut,
        createdAt: existing?.definition.createdAt ?? updatedAt,
        updatedAt,
      });
      if (
        existing !== undefined
        && snapshotContentHash(comparableDefinition(definition))
          === snapshotContentHash(comparableDefinition(existing.definition))
      ) {
        return workflowView(existing);
      }
      return workflowView(await writeEntryUnlocked(index, definition));
    });
  };

  const updateWorkflow = async (idOrName, input) => {
    const parsed = parseInput(UpdateWorkflowInputSchema, input, 'update workflow');
    if (parsed.stages !== undefined) await stageAgentNames(parsed.stages);

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const current = findEntry(index, idOrName);
      assertMutable(current);
      const stages = parsed.stages ?? current.definition.stages;
      const maxFanOut = parsed.maxFanOut ?? current.definition.maxFanOut;
      assertFanOut(stages, maxFanOut);
      const updatedAt = now();
      const definition = buildDefinition({
        id: current.definition.id,
        name: current.definition.name,
        displayName: parsed.displayName ?? current.definition.displayName,
        description: parsed.description ?? current.definition.description,
        definitionVersion: current.definition.definitionVersion + 1,
        scope: parsed.scope ?? current.definition.scope,
        lifecycle: current.definition.lifecycle,
        stages,
        maxFanOut,
        createdAt: current.definition.createdAt,
        updatedAt,
      });
      return workflowView(await writeEntryUnlocked(index, definition));
    });
  };

  const cloneWorkflow = async (idOrName, input = {}) => {
    const parsed = parseInput(CloneWorkflowInputSchema, input, 'clone workflow');

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const source = findEntry(index, idOrName);
      await stageAgentNames(source.definition.stages);
      const baseName = parsed.name ?? `${source.definition.name}-copy`;
      let name = baseName;
      let suffix = 2;
      while (index.workflows.some((entry) => entry.definition.name === name)) {
        name = `${baseName}-${suffix}`;
        suffix += 1;
      }
      const updatedAt = now();
      const definition = buildDefinition({
        id: workflowIdForName(name),
        name,
        displayName: parsed.displayName ?? `${source.definition.displayName} copy`,
        description: source.definition.description,
        definitionVersion: 1,
        scope: parsed.scope,
        lifecycle: 'active',
        stages: source.definition.stages,
        maxFanOut: source.definition.maxFanOut,
        createdAt: updatedAt,
        updatedAt,
      });
      return workflowView(await writeEntryUnlocked(index, definition));
    });
  };

  const archiveWorkflow = async (idOrName) => withIndexLock(async () => {
    const index = await loadIndexUnlocked();
    const current = findEntry(index, idOrName);
    if (current.definition.scope === 'builtin') {
      throw new WorkspaceWorkflowError(
        `built-in workflow ${current.definition.name} is read-only; clone it instead`,
        'workflow_builtin_read_only',
      );
    }
    if (current.definition.lifecycle === 'archived') return workflowView(current);

    const updatedAt = now();
    const definition = buildDefinition({
      id: current.definition.id,
      name: current.definition.name,
      displayName: current.definition.displayName,
      description: current.definition.description,
      definitionVersion: current.definition.definitionVersion + 1,
      scope: current.definition.scope,
      lifecycle: 'archived',
      stages: current.definition.stages,
      maxFanOut: current.definition.maxFanOut,
      createdAt: current.definition.createdAt,
      updatedAt,
    });
    return workflowView(await writeEntryUnlocked(index, definition));
  });

  const saveSnapshotAsTemplate = async (idOrName, snapshotId, input = {}) => {
    const parsed = parseInput(SaveTemplateInputSchema, input, 'save workflow template');

    return withIndexLock(async () => {
      const index = await loadIndexUnlocked();
      const current = findEntry(index, idOrName);
      const snapshot = await readSnapshotUnlocked(current.definition.id, snapshotId);
      await stageAgentNames(snapshot.content.stages);
      const baseName = parsed.name ?? `${snapshot.content.name}-from-v${snapshot.content.definitionVersion}`;
      let name = baseName;
      let suffix = 2;
      while (index.workflows.some((entry) => entry.definition.name === name)) {
        name = `${baseName}-${suffix}`;
        suffix += 1;
      }
      const updatedAt = now();
      const definition = buildDefinition({
        id: workflowIdForName(name),
        name,
        displayName: parsed.displayName ?? `${snapshot.content.displayName} v${snapshot.content.definitionVersion}`,
        description: snapshot.content.description,
        definitionVersion: 1,
        scope: parsed.scope,
        lifecycle: 'active',
        stages: snapshot.content.stages,
        maxFanOut: snapshot.content.maxFanOut,
        createdAt: updatedAt,
        updatedAt,
      });
      return workflowView(await writeEntryUnlocked(index, definition));
    });
  };

  const materializeWorkflow = async (idOrName, snapshotId) => withIndexLock(async () => {
    const current = findEntry(await loadIndexUnlocked(), idOrName);
    let entry = current;
    if (snapshotId !== undefined) {
      const snapshot = await readSnapshotUnlocked(current.definition.id, snapshotId);
      entry = {
        snapshotId: snapshot.snapshotId,
        snapshotHash: snapshot.snapshotHash,
        definition: snapshot.content,
      };
    }
    const agentNames = await stageAgentNames(entry.definition.stages);
    return materializeEntry(entry, agentNames);
  });

  const resolveRunWorkflow = async (selection) => {
    const parsed = parseInput(RunWorkflowSelectionSchema, selection, 'workflow run selection');
    return withIndexLock(async () => {
      const current = findEntry(await loadIndexUnlocked(), parsed.workflowId);
      let entry = current;

      if (parsed.snapshotId !== undefined) {
        const snapshot = await readSnapshotUnlocked(current.definition.id, parsed.snapshotId);
        if (
          parsed.definitionVersion !== undefined
          && snapshot.content.definitionVersion !== parsed.definitionVersion
        ) {
          throw new WorkspaceWorkflowError(
            `workflow snapshot ${parsed.snapshotId} is version ${snapshot.content.definitionVersion}, not ${parsed.definitionVersion}`,
            'workflow_snapshot_mismatch',
          );
        }
        entry = {
          snapshotId: snapshot.snapshotId,
          snapshotHash: snapshot.snapshotHash,
          definition: snapshot.content,
        };
      } else if (
        parsed.definitionVersion !== undefined
        && parsed.definitionVersion !== current.definition.definitionVersion
      ) {
        const snapshots = await listSnapshotsUnlocked(current.definition.id);
        const snapshot = snapshots.find((candidate) => (
          candidate.content.definitionVersion === parsed.definitionVersion
        ));
        if (snapshot === undefined) {
          throw new WorkspaceWorkflowError(
            `workflow ${current.definition.name} has no version ${parsed.definitionVersion}`,
            'workflow_snapshot_not_found',
          );
        }
        entry = {
          snapshotId: snapshot.snapshotId,
          snapshotHash: snapshot.snapshotHash,
          definition: snapshot.content,
        };
      }

      if (entry.definition.lifecycle !== 'active') {
        throw new WorkspaceWorkflowError(
          `workflow '${entry.definition.name}' is ${entry.definition.lifecycle}, not active`,
          'workflow_archived',
        );
      }
      const agentNames = await stageAgentNames(entry.definition.stages);
      return materializeEntry(entry, agentNames);
    });
  };

  const listWorkflowSnapshots = async (idOrName) => withIndexLock(async () => {
    const entry = findEntry(await loadIndexUnlocked(), idOrName);
    return listSnapshotsUnlocked(entry.definition.id);
  });

  const getWorkflowSnapshot = async (idOrName, snapshotId) => withIndexLock(async () => {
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
    listWorkflows,
    getWorkflow,
    createWorkflow,
    installBuiltinWorkflow,
    updateWorkflow,
    cloneWorkflow,
    saveSnapshotAsTemplate,
    archiveWorkflow,
    materializeWorkflow,
    resolveRunWorkflow,
    listWorkflowSnapshots,
    getWorkflowSnapshot,
    workflowIdForName,
  });
}
