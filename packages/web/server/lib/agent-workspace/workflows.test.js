import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  WorkspaceWorkflowError,
  createWorkspaceWorkflowRegistry,
} from './workflows.js';

const NOW = 1_800_000_000_000;
const IMPLEMENTER = { id: 'def_impl', agentName: 'coder', lifecycle: 'active' };
const REVIEWER = { id: 'def_review', agentName: 'reviewer', lifecycle: 'active' };

function fakeAgentLibrary(fixtures) {
  const byId = new Map();
  const byName = new Map();
  for (const fixture of fixtures) {
    byId.set(fixture.id, fixture);
    byName.set(fixture.agentName, fixture);
  }
  return {
    getDefinition(idOrName) {
      const definition = byId.get(idOrName) ?? byName.get(idOrName);
      if (definition === undefined) {
        const error = new Error(`definition not found: ${idOrName}`);
        error.code = 'definition_not_found';
        throw error;
      }
      return definition;
    },
  };
}

const stage = (id, overrides = {}) => ({
  id,
  name: id,
  dependsOn: [],
  agentDefinitionId: IMPLEMENTER.id,
  inputs: [],
  outputs: [],
  acceptance: [],
  ...overrides,
});

function workflowInput(overrides = {}) {
  return {
    name: 'delivery',
    displayName: 'Delivery',
    stages: [
      stage('plan', {
        name: 'Plan',
        agentDefinitionId: IMPLEMENTER.id,
        inputs: ['goal'],
        outputs: ['plan'],
        acceptance: ['plan accepted'],
      }),
      stage('review', {
        name: 'Review',
        dependsOn: ['plan'],
        agentDefinitionId: REVIEWER.id,
        approvalRequired: true,
        qualityGate: { requiredEvidence: ['review'], requireIndependentReview: true },
        inputs: ['plan'],
        outputs: ['review'],
        acceptance: ['review complete'],
      }),
    ],
    maxFanOut: 4,
    ...overrides,
  };
}

const failureCode = async (promise) => {
  try {
    await promise;
    throw new Error('expected a WorkspaceWorkflowError');
  } catch (error) {
    expect(error).toBeInstanceOf(WorkspaceWorkflowError);
    return error.code;
  }
};

let root;
let registry;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-workflows-'));
  registry = createWorkspaceWorkflowRegistry({
    dataDir: root,
    agentLibrary: fakeAgentLibrary([IMPLEMENTER, REVIEWER]),
    now: () => NOW,
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspace workflow registry', () => {
  it('materializes the expected task graph, dependencies and immutable snapshot references', async () => {
    const workflow = await registry.createWorkflow(workflowInput());

    expect(workflow).toMatchObject({
      name: 'delivery',
      displayName: 'Delivery',
      definitionVersion: 1,
      lifecycle: 'active',
      maxFanOut: 4,
    });
    expect(workflow.id).toMatch(/^workflow_/);
    expect(workflow.currentSnapshotId).toMatch(/^snap_/);
    expect(workflow.currentSnapshotHash).toMatch(/^[a-f0-9]{64}$/);

    const materialized = await registry.materializeWorkflow(workflow.id);
    expect(materialized.order).toEqual(['plan', 'review']);
    expect(materialized.stages.map((entry) => entry.id)).toEqual(['plan', 'review']);
    expect(materialized.stages[0]).toMatchObject({
      blocks: ['review'],
      agentDefinitionId: IMPLEMENTER.id,
      agentName: IMPLEMENTER.agentName,
    });
    expect(materialized.stages[1]).toMatchObject({
      dependsOn: ['plan'],
      approvalRequired: true,
      qualityGate: { requiredEvidence: ['review'], requireIndependentReview: true },
    });
    expect(materialized.tasks[0]).toMatchObject({
      id: 'plan',
      subject: 'Plan',
      blocks: ['review'],
      blockedBy: [],
    });
    expect(materialized.tasks[1].blockedBy).toEqual(['plan']);
    expect(materialized.tasks[1].metadata).toMatchObject({
      taskKey: 'review',
      workflowId: workflow.id,
      workflowVersion: 1,
      workflowSnapshotId: workflow.currentSnapshotId,
      workflowSnapshotHash: workflow.currentSnapshotHash,
      stageId: 'review',
      stageName: 'Review',
      stageIndex: 1,
      agentDefinitionId: REVIEWER.id,
      agentName: REVIEWER.agentName,
      approvalRequired: true,
      qualityGate: { requiredEvidence: ['review'], requireIndependentReview: true },
    });
  });

  it('edits into a new version and resolves a run to the exact old version', async () => {
    const first = await registry.createWorkflow(workflowInput());
    const second = await registry.updateWorkflow(first.id, {
      displayName: 'Delivery v2',
      stages: [
        stage('plan', { name: 'Plan v2' }),
        stage('review', {
          name: 'Review',
          dependsOn: ['plan'],
          agentDefinitionId: REVIEWER.id,
          approvalRequired: true,
        }),
      ],
    });

    expect(second.definitionVersion).toBe(2);
    expect(second.currentSnapshotId).not.toBe(first.currentSnapshotId);

    const oldRun = await registry.resolveRunWorkflow({
      workflowId: first.id,
      definitionVersion: 1,
    });
    const currentRun = await registry.resolveRunWorkflow({ workflowId: first.id });
    expect(oldRun.workflow.definitionVersion).toBe(1);
    expect(oldRun.workflow.displayName).toBe('Delivery');
    expect(oldRun.snapshot.snapshotId).toBe(first.currentSnapshotId);
    expect(oldRun.tasks[0].subject).toBe('Plan');
    expect(currentRun.workflow.definitionVersion).toBe(2);
    expect(currentRun.tasks[0].subject).toBe('Plan v2');

    const snapshot = await registry.getWorkflowSnapshot(first.id, first.currentSnapshotId);
    expect(snapshot.content.displayName).toBe('Delivery');
    expect(snapshot.content.definitionVersion).toBe(1);
    expect((await registry.listWorkflowSnapshots(first.id)).map((entry) => entry.content.definitionVersion))
      .toEqual([1, 2]);
  });

  it('saves an old run snapshot as an editable template', async () => {
    const first = await registry.createWorkflow(workflowInput());
    await registry.updateWorkflow(first.id, { displayName: 'Delivery v2' });

    const template = await registry.saveSnapshotAsTemplate(
      first.id,
      first.currentSnapshotId,
      { name: 'delivery-from-run', displayName: 'Delivery from run' },
    );
    expect(template).toMatchObject({
      name: 'delivery-from-run',
      displayName: 'Delivery from run',
      definitionVersion: 1,
      lifecycle: 'active',
    });
    expect(template.stages.map((entry) => entry.name)).toEqual(['Plan', 'Review']);

    const edited = await registry.updateWorkflow(template.id, {
      stages: [stage('plan', { name: 'Plan from run' })],
    });
    expect(edited.definitionVersion).toBe(2);
    expect((await registry.getWorkflow(first.id)).stages.map((entry) => entry.name)).toEqual(['Plan', 'Review']);
  });

  it('refuses a cycle, an unknown dependency, a duplicate stage id and a missing route', async () => {
    const cycle = workflowInput({
      stages: [
        stage('a', { dependsOn: ['b'] }),
        stage('b', { dependsOn: ['a'] }),
      ],
    });
    expect(await failureCode(registry.createWorkflow(cycle))).toBe('invalid_workflow_definition');

    const unknown = workflowInput({
      stages: [stage('a', { dependsOn: ['missing'] })],
    });
    expect(await failureCode(registry.createWorkflow(unknown))).toBe('invalid_workflow_definition');

    const duplicate = workflowInput({
      stages: [stage('a'), stage('a')],
    });
    expect(await failureCode(registry.createWorkflow(duplicate))).toBe('invalid_workflow_definition');

    const unrouted = workflowInput({
      stages: [{ id: 'a', name: 'A', dependsOn: [], inputs: [], outputs: [], acceptance: [] }],
    });
    expect(await failureCode(registry.createWorkflow(unrouted))).toBe('invalid_workflow_input');

    expect(await registry.listWorkflows()).toEqual([]);
    expect(fs.existsSync(registry.indexPath)).toBe(false);
  });

  it('refuses fan-out over the cap before writing any workflow', async () => {
    const input = workflowInput({
      stages: [stage('a'), stage('b', { dependsOn: ['a'] }), stage('c', { dependsOn: ['b'] })],
      maxFanOut: 2,
    });

    expect(await failureCode(registry.createWorkflow(input))).toBe('workflow_fanout_exceeded');
    expect(await registry.listWorkflows()).toEqual([]);
    expect(fs.existsSync(registry.indexPath)).toBe(false);
  });

  it('refuses an unknown or inactive agent definition', async () => {
    const missing = workflowInput({
      stages: [stage('a', { agentDefinitionId: 'def_missing' })],
    });
    expect(await failureCode(registry.createWorkflow(missing))).toBe('agent_definition_not_found');

    const inactiveRoot = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-workflows-inactive-'));
    try {
      const inactiveRegistry = createWorkspaceWorkflowRegistry({
        dataDir: inactiveRoot,
        agentLibrary: fakeAgentLibrary([
          { id: 'def_disabled', agentName: 'disabled', lifecycle: 'disabled' },
        ]),
        now: () => NOW,
      });
      const inactive = workflowInput({
        stages: [stage('a', { agentDefinitionId: 'def_disabled' })],
      });
      expect(await failureCode(inactiveRegistry.createWorkflow(inactive))).toBe('agent_definition_not_active');
    } finally {
      await rm(inactiveRoot, { recursive: true, force: true });
    }
  });

  it('archives a workflow, refuses changes and still resolves its old active version', async () => {
    const first = await registry.createWorkflow(workflowInput());
    const archived = await registry.archiveWorkflow(first.id);

    expect(archived.lifecycle).toBe('archived');
    expect(archived.definitionVersion).toBe(2);
    expect(await failureCode(registry.updateWorkflow(first.id, { displayName: 'Nope' }))).toBe('workflow_archived');
    expect(await failureCode(registry.resolveRunWorkflow({ workflowId: first.id }))).toBe('workflow_archived');

    const oldRun = await registry.resolveRunWorkflow({ workflowId: first.id, definitionVersion: 1 });
    expect(oldRun.snapshot.snapshotId).toBe(first.currentSnapshotId);
    expect(oldRun.workflow.lifecycle).toBe('active');
  });

  it('clones a workflow under a new name and keeps the source unchanged', async () => {
    const original = await registry.createWorkflow(workflowInput());
    const clone = await registry.cloneWorkflow(original.id, {
      name: 'delivery-copy',
      displayName: 'Delivery Copy',
    });

    expect(clone.id).not.toBe(original.id);
    expect(clone.name).toBe('delivery-copy');
    expect(clone.displayName).toBe('Delivery Copy');
    expect(clone.definitionVersion).toBe(1);
    expect(clone.stages).toEqual(original.stages);
    expect((await registry.getWorkflow(original.id)).name).toBe('delivery');
  });
});
