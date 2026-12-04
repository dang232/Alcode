import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadRuntimeState } from '../../../../omo-engine/team-core/src/team-state-store/store.ts';
import { loadWorkspaceRecord } from '../../../../omo-engine/team-core/src/team-workspace-store/records.ts';
import { loadWorkspaceMetadata } from '../../../../omo-engine/team-core/src/team-workspace-store/store.ts';
import { resolveTeamRuntimeConfig } from '../../../../omo-engine/omo-opencode/src/team/runtime.ts';
import { listTeamTasks } from '../../../../omo-engine/omo-opencode/src/team/tasks.ts';
import { createWorkspaceController } from './controller.js';
import {
  declareWorkspaceBaseline,
  integrateWorkspaceChanges,
  prepareWorkspaceIsolation,
} from './isolation.js';

const HASH = 'a'.repeat(64);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Alcode Test',
  GIT_AUTHOR_EMAIL: 'test@alcode.local',
  GIT_COMMITTER_NAME: 'Alcode Test',
  GIT_COMMITTER_EMAIL: 'test@alcode.local',
};

let root;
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

  const seed = (record) => {
    sessions.set(record.id, {
      id: record.id,
      agent: record.agent,
      model: record.model,
      metadata: record.metadata ?? {},
      history: [],
    });
  };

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
    seed,
    calls,
    sessions,
    creates: () => calls.filter((call) => call.op === 'create'),
  };
}

function plan() {
  return {
    classification: { strategy: 'workspace', summary: 'one isolated coder' },
    team: {
      name: 'goal-team',
      members: [
        {
          name: 'coder',
          agentName: 'coder',
          model: { providerID: 'test', modelID: 'coder-model' },
          definition: { snapshotId: 'snap_coder', contentHash: HASH },
          prompt: 'implement the task in your sandbox',
          role: 'specialist',
        },
      ],
    },
    tasks: [
      {
        key: 'implement',
        subject: 'Implement the goal',
        description: 'Write the code.',
        owner: 'coder',
        acceptanceCriteria: ['tests pass'],
        writeScope: ['src'],
        blocks: [],
        blockedBy: [],
      },
    ],
  };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'alcode-workspace-controller-isolation-'));
  repo = path.join(root, 'repo');
  homeDir = path.join(root, 'home');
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
  await writeFile(path.join(repo, 'untracked-user.txt'), 'user scratch\n');

  fake = fakeOpenCode();
  fake.seed({ id: 'ses_anchor', agent: 'anchor', model: { providerID: 'test', id: 'anchor-model' } });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspace controller isolation wiring', () => {
  it('starts a dirty workspace run from a declared baseline and integrates its worker candidate', async () => {
    const controller = createWorkspaceController({
      stateDir: path.join(root, 'state'),
      workspaceDirectory: repo,
      openCodeSessionClient: fake.openCodeSessionClient,
      teamHostClient: fake.hostClient,
      planner: async () => plan(),
      ports: {
        isKnownAgent: (agent) => agent === 'team-lead' || agent === 'coder',
        isCategoryResolvable: () => false,
      },
      bounds: { maxMembers: 3, maxParallelMembers: 2, maxWallClockMinutes: 10 },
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
      key: 'goal-isolation',
      goal: { id: 'goal-isolation', objective: 'Ship the isolated feature' },
      lead: {
        agentName: 'team-lead',
        model: { providerID: 'test', modelID: 'lead-model' },
        definition: { snapshotId: 'snap_lead', contentHash: HASH },
      },
      caps: { maxTasks: 10 },
    });

    expect(result.warnings).toEqual([]);
    expect(result.baselineId).toMatch(/^baseline-/);
    const coderMember = result.members.find((member) => member.name === 'coder');
    expect(coderMember.worktreePath).toBeTruthy();
    expect(coderMember.worktreePath).not.toBe(repo);

    const coderCreate = fake.creates().find((call) => call.input.agent === 'coder');
    expect(coderCreate.input.location.directory).toBe(coderMember.worktreePath);
    expect(await readFile(path.join(coderMember.worktreePath, 'tracked.txt'), 'utf8')).toBe('base\nuser dirty\n');
    expect(await readFile(path.join(coderMember.worktreePath, 'untracked-user.txt'), 'utf8')).toBe('user scratch\n');

    // The user's checkout still has only the user's own work.
    expect(await readFile(path.join(repo, 'tracked.txt'), 'utf8')).toBe('base\nuser dirty\n');
    expect(await readFile(path.join(repo, 'untracked-user.txt'), 'utf8')).toBe('user scratch\n');

    const config = resolveTeamRuntimeConfig(path.join(root, 'state'), {
      maxMembers: 3,
      maxParallelMembers: 2,
      maxWallClockMinutes: 10,
    }).config;
    const sidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(sidecar.baselineId).toBe(result.baselineId);
    expect(result.sidecar.revision).toBe(sidecar.revision);
    const runtime = await loadRuntimeState(result.teamRunId, config);
    expect(runtime.members.find((member) => member.name === 'coder').worktreePath).toBe(
      coderMember.worktreePath,
    );
    const tasks = await listTeamTasks({ teamRunId: result.teamRunId, config });
    expect(tasks.find((task) => task.owner === 'coder').metadata.baselineId).toBe(result.baselineId);

    // The worker edits its own sandbox; the controller's integration hook turns
    // those edits into the one canonical candidate.
    await writeFile(path.join(coderMember.worktreePath, 'src', 'feature.txt'), 'isolated feature\n');
    const candidate = await controller.integrate(result.teamRunId);
    expect(candidate.status).toBe('ready');
    expect(candidate.baselineId).toBe(result.baselineId);
    expect(candidate.candidateId).toMatch(/^candidate-/);
    expect(await readFile(path.join(candidate.worktreePath, 'src', 'feature.txt'), 'utf8')).toBe(
      'isolated feature\n',
    );
    expect(existsSync(path.join(repo, 'src', 'feature.txt'))).toBe(false);

    const integratedSidecar = await loadWorkspaceMetadata(result.teamRunId, config);
    expect(integratedSidecar.integrationCandidateId).toBe(candidate.candidateId);
    expect(integratedSidecar.revision).toBe(result.sidecar.revision + 1);
    const record = await loadWorkspaceRecord(
      result.teamRunId,
      'integration_candidate',
      candidate.candidateId,
      config,
    );
    expect(record.content.status).toBe('ready');
    expect(record.content.revision).toBe(candidate.revision);
  });
});
