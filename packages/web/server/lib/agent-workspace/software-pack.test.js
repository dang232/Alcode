import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { projectTaskCapState } from '../../../../omo-engine/team-core/src/team-tasklist/admission.ts';
import { TeamSpecSchema } from '../../../../omo-engine/team-core/src/types.ts';
import { loadRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import {
  AgentDefinitionSchema,
  createAgentDefinitionSnapshot,
} from './contracts.js';
import {
  declareWorkspaceBaseline,
  integrateWorkspaceChanges,
  prepareWorkspaceIsolation,
} from './isolation.js';
import { createWorkspaceController } from './controller.js';
import { createAgentLibrary } from './library.js';
import {
  SOFTWARE_REQUIRED_EVIDENCE,
  SOFTWARE_ROLE_DEFINITIONS,
  SOFTWARE_TEAM_DISPLAY_NAME,
  SOFTWARE_TEAM_NAME,
  SOFTWARE_WORKFLOW_DISPLAY_NAME,
  SOFTWARE_WORKFLOW_NAME,
  buildSoftwareWorkflowInput,
  buildSoftwareWorkflowStages,
  installSoftwarePack,
} from './software-pack.js';
import { createWorkspaceTeamRegistry } from './teams.js';
import { createWorkspaceWorkflowRegistry } from './workflows.js';

const NOW = 1_800_000_000_000;
const HASH_A = 'a'.repeat(64);
const OUTPUT_CONTRACT = {
  format: 'markdown',
  requiredSections: [],
  requiredArtifacts: [],
  acceptanceCriteria: [],
};
const PRECEDENCE = {
  order: ['run', 'project', 'team', 'agent', 'workspace', 'builtin'],
  effectiveLayer: 'builtin',
};

function agentFixture({ id, agentName }) {
  const model = { providerID: 'test', modelID: `${agentName}-model` };
  const snapshot = createAgentDefinitionSnapshot({
    version: 1,
    snapshotId: `snap_${id}_v1`,
    definitionId: id,
    definitionVersion: 1,
    agentName,
    immutable: true,
    capturedAt: NOW,
    instructions: `${agentName} instructions`,
    model,
    parameters: {},
    resolution: { model: `${model.providerID}/${model.modelID}`, provenance: 'override' },
    fallback: { policy: 'none', entries: [] },
    skills: [],
    knowledge: [],
    outputContract: OUTPUT_CONTRACT,
    tags: ['builtin'],
    domains: ['software'],
    precedence: PRECEDENCE,
    sourceConfigHash: HASH_A,
  });
  const definition = AgentDefinitionSchema.parse({
    version: 1,
    id,
    agentName,
    displayName: agentName,
    scope: 'builtin',
    lifecycle: 'active',
    definitionVersion: 1,
    currentSnapshotId: snapshot.snapshotId,
    currentSnapshotHash: snapshot.contentHash,
    tags: ['builtin'],
    domains: ['software'],
    outputContract: OUTPUT_CONTRACT,
    evaluationStatus: 'unrated',
    createdAt: NOW,
    updatedAt: NOW,
  });
  return { definition, snapshot };
}

function fakeAgentLibrary(fixtures) {
  const byId = new Map();
  const byName = new Map();
  const snapshots = new Map();
  for (const fixture of fixtures) {
    byId.set(fixture.definition.id, fixture.definition);
    byName.set(fixture.definition.agentName, fixture.definition);
    snapshots.set(`${fixture.definition.id}/${fixture.snapshot.snapshotId}`, fixture.snapshot);
  }
  const notFound = (code, message) => {
    const error = new Error(message);
    error.code = code;
    throw error;
  };
  return {
    listDefinitions() {
      return [...byName.values()];
    },
    createDefinition(input) {
      const fixture = agentFixture({ id: `def_${input.agentName}`, agentName: input.agentName });
      byId.set(fixture.definition.id, fixture.definition);
      byName.set(fixture.definition.agentName, fixture.definition);
      snapshots.set(`${fixture.definition.id}/${fixture.snapshot.snapshotId}`, fixture.snapshot);
      return fixture.definition;
    },
    getDefinition(idOrName) {
      const definition = byId.get(idOrName) ?? byName.get(idOrName);
      if (definition === undefined) notFound('definition_not_found', `definition not found: ${idOrName}`);
      return definition;
    },
    getSnapshot(definitionId, snapshotId) {
      const snapshot = snapshots.get(`${definitionId}/${snapshotId}`);
      if (snapshot === undefined) notFound('snapshot_not_found', `snapshot not found: ${definitionId}/${snapshotId}`);
      return snapshot;
    },
  };
}

const ATLAS = agentFixture({ id: 'def_atlas', agentName: 'atlas' });
const SISYPHUS = agentFixture({ id: 'def_sisyphus', agentName: 'sisyphus' });
const SISYPHUS_JUNIOR = agentFixture({ id: 'def_sisyphus_junior', agentName: 'sisyphus-junior' });
const HEPHAESTUS = agentFixture({ id: 'def_hephaestus', agentName: 'hephaestus' });
const ALL_AGENTS = [ATLAS, SISYPHUS, SISYPHUS_JUNIOR, HEPHAESTUS];

const failureCode = async (promise) => {
  try {
    await promise;
    throw new Error('expected a workspace error');
  } catch (error) {
    return error.code;
  }
};

let root;
let library;
let teamRegistry;
let workflowRegistry;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-software-pack-'));
  library = fakeAgentLibrary(ALL_AGENTS);
  teamRegistry = createWorkspaceTeamRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
  workflowRegistry = createWorkspaceWorkflowRegistry({ dataDir: root, agentLibrary: library, now: () => NOW });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('Software pack installation', () => {
  it('installs a built-in team and workflow with immutable version snapshots', async () => {
    expect(SOFTWARE_TEAM_NAME).toBe('software');
    expect(SOFTWARE_TEAM_DISPLAY_NAME).toBe('Software');
    expect(SOFTWARE_WORKFLOW_NAME).toBe('software-delivery');
    expect(SOFTWARE_WORKFLOW_DISPLAY_NAME).toBe('Software delivery');
    expect(SOFTWARE_ROLE_DEFINITIONS.map((role) => role.key)).toEqual([
      'team-lead',
      'architect',
      'implementer-api',
      'implementer-ui',
      'tester',
      'reviewer',
    ]);
    expect(buildSoftwareWorkflowStages().map((stage) => stage.id)).toEqual([
      'plan',
      'implement-api',
      'implement-ui',
      'integrate',
      'verify',
      'review',
      'deliver',
    ]);

    const { team, workflow } = await installSoftwarePack({ agentLibrary: library, teamRegistry, workflowRegistry });

    expect(team).toMatchObject({
      name: 'software',
      displayName: 'Software',
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      lead: { memberKey: 'team-lead' },
      workflow: { definitionId: workflow.id, definitionVersion: workflow.definitionVersion },
    });
    expect(team.members.map((member) => member.key)).toEqual([
      'team-lead',
      'architect',
      'implementer-api',
      'implementer-ui',
      'tester',
      'reviewer',
    ]);
    expect(team.members.map((member) => member.agentName)).toEqual(SOFTWARE_ROLE_DEFINITIONS.map((role) => role.agentName));
    expect(team.members[2].agentDefinitionId).not.toBe(team.members[3].agentDefinitionId);
    expect(team.members[2].agentName).not.toBe(team.members[3].agentName);
    expect(team.members[2].key).not.toBe(team.members[3].key);
    expect(team.qualityPolicy).toEqual({
      requireIndependentReview: true,
      requiredEvidence: [...SOFTWARE_REQUIRED_EVIDENCE],
    });

    expect(workflow).toMatchObject({
      name: 'software-delivery',
      displayName: 'Software delivery',
      scope: 'builtin',
      lifecycle: 'active',
      definitionVersion: 1,
      maxFanOut: 8,
    });
    expect(workflow.currentSnapshotId).toMatch(/^snap_/);
    expect(workflow.currentSnapshotHash).toMatch(/^[a-f0-9]{64}$/);

    const teamSnapshots = await teamRegistry.listTeamSnapshots(team.id);
    expect(teamSnapshots).toHaveLength(1);
    expect(teamSnapshots[0]).toMatchObject({
      snapshotId: team.currentSnapshotId,
      snapshotHash: team.currentSnapshotHash,
    });
    expect(teamSnapshots[0].content.definitionVersion).toBe(1);
    expect(teamSnapshots[0].content.scope).toBe('builtin');

    const workflowSnapshots = await workflowRegistry.listWorkflowSnapshots(workflow.id);
    expect(workflowSnapshots).toHaveLength(1);
    expect(workflowSnapshots[0].content.stages.map((stage) => stage.id)).toEqual([
      'plan',
      'implement-api',
      'implement-ui',
      'integrate',
      'verify',
      'review',
      'deliver',
    ]);
  });

  it('materializes a valid TeamSpec and the parallel implement/dependent stages', async () => {
    await installSoftwarePack({ agentLibrary: library, teamRegistry, workflowRegistry });

    const teamRun = await teamRegistry.materializeTeam('software');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
    expect(teamRun.spec.name).toBe('software');
    expect(teamRun.spec.leadAgentId).toBe('team-lead');
    expect(teamRun.spec.members.map((member) => member.name)).toEqual([
      'team-lead',
      'architect',
      'implementer-api',
      'implementer-ui',
      'tester',
      'reviewer',
    ]);
    expect(teamRun.spec.members.map((member) => member.subagent_type)).toEqual(SOFTWARE_ROLE_DEFINITIONS.map((role) => role.agentName));
    expect(teamRun.lead).toMatchObject({ key: 'team-lead', agentName: SOFTWARE_ROLE_DEFINITIONS[0].agentName });
    expect(teamRun.members.map((member) => member.key)).toEqual([
      'architect',
      'implementer-api',
      'implementer-ui',
      'tester',
      'reviewer',
    ]);
    expect(teamRun.bounds).toEqual({ maxMembers: 5, maxParallelMembers: 4, maxWallClockMinutes: 120 });

    const workflowRun = await workflowRegistry.materializeWorkflow('software-delivery');
    expect(workflowRun.order).toEqual([
      'plan',
      'implement-api',
      'implement-ui',
      'integrate',
      'verify',
      'review',
      'deliver',
    ]);
    const stages = new Map(workflowRun.stages.map((stage) => [stage.id, stage]));
    expect(stages.get('plan')).toMatchObject({
      agentRole: 'architect',
      outputs: ['architecture-note.md', 'plan.md'],
      dependsOn: [],
      blocks: ['implement-api', 'implement-ui'],
    });
    expect(stages.get('implement-api')).toMatchObject({
      agentRole: 'implementer-api',
      dependsOn: ['plan'],
      blocks: ['integrate'],
    });
    expect(stages.get('implement-ui')).toMatchObject({
      agentRole: 'implementer-ui',
      dependsOn: ['plan'],
      blocks: ['integrate'],
    });
    expect(stages.get('integrate')).toMatchObject({
      dependsOn: ['implement-api', 'implement-ui'],
      outputs: ['branch', 'patch', 'integration-report.md'],
      blocks: ['verify'],
    });
    expect(stages.get('verify')).toMatchObject({
      agentRole: 'tester',
      dependsOn: ['integrate'],
      qualityGate: {
        requiredEvidence: ['test', 'build', 'typecheck', 'lint'],
        requireIndependentReview: true,
      },
    });
    expect(stages.get('review')).toMatchObject({
      agentRole: 'reviewer',
      dependsOn: ['verify'],
      qualityGate: { requiredEvidence: ['review'], requireIndependentReview: true },
      outputs: ['review-summary.md'],
    });
    expect(stages.get('deliver')).toMatchObject({
      agentRole: 'architect',
      dependsOn: ['review'],
      approvalRequired: true,
      outputs: ['delivery-summary.md'],
    });

    // Two implementers share one definition but are distinct instances, so the
    // controller prepares one isolated worktree per member key.
    const implementerKeys = teamRun.members
      .filter((member) => member.role?.startsWith('implementer-'))
      .map((member) => member.key);
    expect(implementerKeys).toEqual(['implementer-api', 'implementer-ui']);
  });

  it('is idempotent, read-only and cloneable', async () => {
    const first = await installSoftwarePack({ agentLibrary: library, teamRegistry, workflowRegistry });
    const second = await installSoftwarePack({ agentLibrary: library, teamRegistry, workflowRegistry });

    expect(second.team.definitionVersion).toBe(first.team.definitionVersion);
    expect(second.team.currentSnapshotId).toBe(first.team.currentSnapshotId);
    expect(second.workflow.currentSnapshotId).toBe(first.workflow.currentSnapshotId);

    expect(await failureCode(teamRegistry.updateTeam('software', { displayName: 'Changed' })))
      .toBe('team_builtin_read_only');
    expect(await failureCode(workflowRegistry.updateWorkflow('software-delivery', { displayName: 'Changed' })))
      .toBe('workflow_builtin_read_only');
    expect(await failureCode(workflowRegistry.archiveWorkflow('software-delivery')))
      .toBe('workflow_builtin_read_only');

    const teamClone = await teamRegistry.cloneTeam('software', { name: 'software-copy' });
    expect(teamClone.scope).toBe('personal');
    expect(teamClone.members.map((member) => member.key)).toEqual(first.team.members.map((member) => member.key));
    const workflowClone = await workflowRegistry.cloneWorkflow('software-delivery', { name: 'software-delivery-copy' });
    expect(workflowClone.scope).toBe('personal');
    expect(workflowClone.stages).toEqual(first.workflow.stages);
  });

  it('refuses to overwrite a user record and provisions the role agents the library lacks', async () => {
    const userTeam = await teamRegistry.createTeam({
      name: 'software',
      displayName: 'My software team',
      leadMemberKey: 'lead',
      members: [
        { key: 'lead', agentDefinitionId: ATLAS.definition.id },
        { key: 'coder', agentDefinitionId: SISYPHUS.definition.id },
      ],
      workflow: { definitionId: 'workflow-user', definitionVersion: 1 },
    });
    expect(await failureCode(installSoftwarePack({ agentLibrary: library, teamRegistry, workflowRegistry })))
      .toBe('team_exists');
    expect((await teamRegistry.getTeam(userTeam.id)).scope).toBe('personal');

    const missingRoot = await mkdtemp(path.join(tmpdir(), 'alcode-software-pack-missing-'));
    try {
      const missingLibrary = fakeAgentLibrary([]);
      const missingTeams = createWorkspaceTeamRegistry({
        dataDir: missingRoot,
        agentLibrary: missingLibrary,
        now: () => NOW,
      });
      const missingWorkflows = createWorkspaceWorkflowRegistry({
        dataDir: missingRoot,
        agentLibrary: missingLibrary,
        now: () => NOW,
      });

      const installed = await installSoftwarePack({
        agentLibrary: missingLibrary,
        teamRegistry: missingTeams,
        workflowRegistry: missingWorkflows,
      });
      expect(installed.team.members.map((member) => member.agentName))
        .toEqual(SOFTWARE_ROLE_DEFINITIONS.map((role) => role.agentName));
      const definitions = await missingLibrary.listDefinitions();
      expect(definitions.map((definition) => definition.agentName).sort())
        .toEqual(SOFTWARE_ROLE_DEFINITIONS.map((role) => role.agentName).sort());
    } finally {
      await rm(missingRoot, { recursive: true, force: true });
    }
  });

  it('publishes the workflow graph independent of a pinned definition version', async () => {
    const input = buildSoftwareWorkflowInput();
    expect(input.stages.every((stage) => stage.agentDefinitionId === undefined)).toBe(true);
    expect(input.stages.every((stage) => stage.agentRole !== undefined)).toBe(true);
  });

  it('installs over the real Agent Library built-in definitions', async () => {
    const realRoot = path.join(root, 'real-library');
    const agentLibrary = createAgentLibrary({
      dataDir: realRoot,
      builtinAgentNames: ['atlas', 'sisyphus', 'sisyphus-junior', 'hephaestus'],
      resolveDefaultModel: () => 'test/default',
      agentConfig: {
        getAgentConfig: (agentName) => ({
          source: agentName.startsWith('workspace-') ? 'md' : 'catalog',
          config: { description: `${agentName} built-in`, prompt: `${agentName} instructions` },
        }),
        createAgent: () => undefined,
        updateAgent: () => undefined,
        deleteAgent: () => undefined,
      },
      now: () => NOW,
    });
    const realTeams = createWorkspaceTeamRegistry({ dataDir: realRoot, agentLibrary, now: () => NOW });
    const realWorkflows = createWorkspaceWorkflowRegistry({ dataDir: realRoot, agentLibrary, now: () => NOW });

    const installed = await installSoftwarePack({
      agentLibrary,
      teamRegistry: realTeams,
      workflowRegistry: realWorkflows,
    });
    expect(installed.team.scope).toBe('builtin');
    expect(installed.team.members.map((member) => member.agentName)).toEqual(SOFTWARE_ROLE_DEFINITIONS.map((role) => role.agentName));

    const definitions = await agentLibrary.listDefinitions();
    expect(definitions).toHaveLength(4 + SOFTWARE_ROLE_DEFINITIONS.length);
    const workspaceDefinitions = definitions.filter((definition) => definition.scope !== 'builtin');
    expect(workspaceDefinitions.map((definition) => definition.agentName).sort())
      .toEqual(SOFTWARE_ROLE_DEFINITIONS.map((role) => role.agentName).sort());
    expect(workspaceDefinitions.every((definition) => definition.lifecycle === 'active')).toBe(true);
    const teamRun = await realTeams.materializeTeam('software');
    expect(TeamSpecSchema.safeParse(teamRun.spec).success).toBe(true);
  });
});

// ============== controller acceptance: isolation, gates, delivery ==============

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Alcode Test',
  GIT_AUTHOR_EMAIL: 'test@alcode.local',
  GIT_COMMITTER_NAME: 'Alcode Test',
  GIT_COMMITTER_EMAIL: 'test@alcode.local',
};

let runRoot;
let repo;
let homeDir;
let fake;

function git(args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: GIT_ENV }).trim();
}

function fakeOpenCode() {
  const sessions = new Map();
  const calls = [];
  let counter = 0;

  const openCodeSessionClient = async ({ directory }) => ({
    session: {
      get: async ({ sessionID }) => {
        calls.push({ op: 'get', sessionID, directory });
        const record = sessions.get(sessionID);
        if (record === undefined) throw new Error(`session ${sessionID} not found`);
        return record;
      },
      create: async (input) => {
        calls.push({ op: 'create', input, directory });
        counter += 1;
        const id = `ses_child_${counter}`;
        sessions.set(id, {
          id,
          parentID: input.parentID,
          agent: input.agent,
          model: input.model,
          directory,
          metadata: {},
          history: [],
        });
        return { id };
      },
      prompt: async ({ sessionID, text }) => {
        calls.push({ op: 'prompt', sessionID, text, directory });
        const record = sessions.get(sessionID);
        record.history.push(
          { id: `msg_user_${sessionID}`, type: 'user', text },
          {
            id: `msg_assistant_${sessionID}`,
            type: 'assistant',
            agent: record.agent,
            model: record.model,
            text: `answer:${text}`,
            finish: 'stop',
            time: { created: 1 },
          },
        );
        return { data: {} };
      },
      update: async ({ sessionID, metadata }) => {
        calls.push({ op: 'update', sessionID, metadata, directory });
        const record = sessions.get(sessionID);
        record.metadata = metadata;
        return record;
      },
      interrupt: async () => ({ interrupted: true }),
    },
    message: {
      list: async ({ sessionID }) => ({ data: sessions.get(sessionID)?.history ?? [] }),
    },
    mcp: {
      list: async () => ({ data: [] }),
      add: async () => undefined,
    },
  });

  const hostClient = {
    session: {
      synthetic: async () => ({}),
      interrupt: async () => ({ interrupted: true }),
    },
  };

  return {
    openCodeSessionClient,
    hostClient,
    calls,
    sessions,
    seed(record) {
      sessions.set(record.id, {
        id: record.id,
        agent: record.agent,
        model: record.model,
        metadata: record.metadata ?? {},
        history: [],
      });
    },
    creates: () => calls.filter((call) => call.op === 'create'),
  };
}

describe('Software pack through the workspace controller', () => {
  beforeEach(async () => {
    runRoot = await mkdtemp(path.join(tmpdir(), 'alcode-software-pack-run-'));
    repo = path.join(runRoot, 'repo');
    homeDir = path.join(runRoot, 'home');
    await mkdir(repo, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    git(['init', '-q', '-b', 'main']);
    git(['config', 'core.autocrlf', 'false']);
    git(['config', 'core.eol', 'lf']);
    await writeFile(path.join(repo, 'tracked.txt'), 'base\n');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await writeFile(path.join(repo, 'src', 'shared.txt'), 'committed\n');
    git(['add', '.']);
    git(['commit', '-qm', 'initial']);
    await writeFile(path.join(repo, 'tracked.txt'), 'base\nuser dirty\n');

    fake = fakeOpenCode();
    fake.seed({ id: 'ses_anchor', agent: 'anchor', model: { providerID: 'test', id: 'anchor-model' } });
  });

  afterEach(async () => {
    await rm(runRoot, { recursive: true, force: true });
  });

  it('runs plan, two isolated implementers, integration, gates and delivery snapshots', async () => {
    const runLibrary = fakeAgentLibrary(ALL_AGENTS);
    const stateDir = path.join(runRoot, 'state');
    const teams = createWorkspaceTeamRegistry({ dataDir: stateDir, agentLibrary: runLibrary, now: () => NOW });
    const workflows = createWorkspaceWorkflowRegistry({ dataDir: stateDir, agentLibrary: runLibrary, now: () => NOW });
    const installed = await installSoftwarePack({
      agentLibrary: runLibrary,
      teamRegistry: teams,
      workflowRegistry: workflows,
    });

    const controller = createWorkspaceController({
      stateDir,
      workspaceDirectory: repo,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner: async () => { throw new Error('the team run must not call the planner'); },
      ports: {
        // A team run must use the workspace team registry, not the legacy roster.
        isKnownAgent: () => false,
        isCategoryResolvable: () => false,
      },
      teamRegistry: teams,
      workflowRegistry: workflows,
      bounds: { maxMembers: 8, maxParallelMembers: 4, maxWallClockMinutes: 120 },
      readWorkspaceMcpConfigs: () => [],
      isolation: {
        declareWorkspaceBaseline,
        prepareWorkspaceIsolation: (input) => prepareWorkspaceIsolation({
          ...input,
          homeDir,
          preferred: 'rcopy',
        }),
        integrateWorkspaceChanges: (input) => integrateWorkspaceChanges({
          ...input,
          homeDir,
          preferred: 'rcopy',
        }),
      },
    });

    const result = await controller.start({
      anchorSessionId: 'ses_anchor',
      key: 'goal-software',
      goal: {
        id: 'goal-software',
        objective: 'Build a full-stack task management app with Angular, Spring Boot and PostgreSQL.',
      },
      team: { teamId: installed.team.id },
      caps: { maxTasks: 10 },
    });

    expect(result.status).toBe('running');
    expect(result.baselineId).toMatch(/^baseline-/);
    expect(fake.creates()).toHaveLength(6);

    const implementers = ['implementer-api', 'implementer-ui'].map((name) => {
      const member = result.members.find((candidate) => candidate.name === name);
      expect(member?.worktreePath).toBeTruthy();
      expect(member.worktreePath).not.toBe(repo);
      return member;
    });
    expect(implementers[0].worktreePath).not.toBe(implementers[1].worktreePath);

    const config = resolveTeamRuntimeConfig(stateDir, {
      maxMembers: 8,
      maxParallelMembers: 4,
      maxWallClockMinutes: 120,
    }).config;
    const runtime = await loadRuntimeState(result.teamRunId, config);
    const runtimeImplementers = runtime.members
      .filter((member) => member.name.startsWith('implementer-'))
      .map((member) => member.worktreePath);
    expect(runtimeImplementers).toHaveLength(2);
    expect(new Set(runtimeImplementers).size).toBe(2);

    const tasks = await listTeamTasks({ teamRunId: result.teamRunId, config });
    const byKey = new Map(tasks.map((task) => [task.metadata.taskKey, task]));
    expect(byKey.get('implement-api').owner).toBe('implementer-api');
    expect(byKey.get('implement-ui').owner).toBe('implementer-ui');
    expect(byKey.get('implement-api').blockedBy).toEqual([byKey.get('plan').id]);
    expect(byKey.get('implement-ui').blockedBy).toEqual([byKey.get('plan').id]);
    expect(byKey.get('integrate').blockedBy.sort()).toEqual([
      byKey.get('implement-api').id,
      byKey.get('implement-ui').id,
    ].sort());
    expect(byKey.get('verify').blockedBy).toEqual([byKey.get('integrate').id]);
    expect(byKey.get('review').blockedBy).toEqual([byKey.get('verify').id]);
    expect(byKey.get('deliver').blockedBy).toEqual([byKey.get('review').id]);

    // A pending/failed verify cannot let review or delivery become ready.
    const projection = projectTaskCapState(tasks, { maxSlots: 4 });
    const blockedKeys = projection.blocked.map((entry) => entry.taskKey);
    expect(blockedKeys).toEqual(expect.arrayContaining(['verify', 'review', 'deliver']));
    expect(projection.running.map((entry) => entry.taskKey)).toEqual(['plan']);

    const sidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(sidecar.definitions.teamSnapshotId).toBe(installed.team.currentSnapshotId);
    expect(sidecar.definitions.workflowVersion).toBe(installed.workflow.definitionVersion);
    expect(sidecar.definitions.workflowSnapshotId).toBe(installed.workflow.currentSnapshotId);
    expect(sidecar.definitions.workflowSnapshotHash).toBe(installed.workflow.currentSnapshotHash);

    // Each implementer edits only its own sandbox; integration produces one
    // candidate from both patches and leaves the user checkout untouched.
    await writeFile(path.join(implementers[0].worktreePath, 'src', 'api.txt'), 'api slice\n');
    await writeFile(path.join(implementers[1].worktreePath, 'src', 'ui.txt'), 'ui slice\n');
    const candidate = await controller.integrate(result.teamRunId);
    expect(candidate.status).toBe('ready');
    expect(await readFile(path.join(candidate.worktreePath, 'src', 'api.txt'), 'utf8')).toBe('api slice\n');
    expect(await readFile(path.join(candidate.worktreePath, 'src', 'ui.txt'), 'utf8')).toBe('ui slice\n');
    expect(existsSync(path.join(repo, 'src', 'api.txt'))).toBe(false);
    expect(existsSync(path.join(repo, 'src', 'ui.txt'))).toBe(false);

    const integratedSidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(integratedSidecar.integrationCandidateId).toBe(candidate.candidateId);
  });
});
