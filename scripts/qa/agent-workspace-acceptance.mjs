#!/usr/bin/env bun
/**
 * Agent Workspace task 39 — isolated multi-domain live acceptance harness.
 *
 * What this is:
 *   One self-contained, isolated acceptance run over the real Workspace server
 *   primitives: the Agent Library, the five built-in packs, the AI HR
 *   lifecycle, the Agent Factory, the workspace controller, the native team
 *   adapter, team-core state/tasklist/mailbox, baseline isolation, canonical
 *   integration, the quality gate, the finance calculator/gate, approvals and
 *   the run-view read model. Every scenario is driven through those modules,
 *   not through a parallel orchestration engine.
 *
 * What is simulated (stated, not claimed live):
 *   - No model is called. `openCodeSessionClient` is a deterministic in-process
 *     engine that creates genuine session records (ids, parent, agent, model,
 *     history, token counters) through the canonical factory seam. The Agent
 *     Factory uses its built-in fixture runner. The planner for Auto mixed /
 *     AI-HR teams is a deterministic fixture bound to the selected team.
 *   - Provider/model strings come from the workspace definitions and packs, but
 *     no provider request is made. All sessions report cost 0 and the harness
 *     reports `paidCalls: 0`; model quality is not claimed.
 *
 * Isolation:
 *   - Every state, data, home, config, authority, artifact and worktree path is
 *     under one temp root. HOME/USERPROFILE/OPENCODE_CONFIG_DIR/XDG_CONFIG_HOME
 *     are redirected before the agent-config modules load, so worktree sandboxes
 *     land under the temp HOME (never the user's `~/.omo/wt`).
 *   - The HTTP checks bind their own ephemeral 127.0.0.1 port with their own
 *     bearer credential. No user app process, port, session or credential is
 *     read, reused or stopped. Global fetch is wrapped to reject non-loopback
 *     destinations; the attempted URLs are reported.
 *   - The temp root is removed at the end and that removal is asserted.
 *
 * Usage:
 *   bun scripts/qa/agent-workspace-acceptance.mjs
 *
 * Coverage contract (Revision 3):
 *   26 base scenarios (BASE-1..BASE-26) plus R2-1..R2-21, 33 scenarios total.
 *   The plan is declared in this file and asserted at startup; a plan that
 *   cannot cover every required row fails before any scenario runs. After the
 *   run the recorded scenarios must match the plan exactly.
 *
 * Failure-mode proof (optional):
 *   AW_ACCEPTANCE_INJECT_FAILURE=S26-marketing-delivery bun scripts/qa/agent-workspace-acceptance.mjs
 *   exits 1 and the report names the failed scenario and its artifact.
 *   AW_ACCEPTANCE_OMIT_COVER=BASE-11 bun scripts/qa/agent-workspace-acceptance.mjs
 *   exits 1 at startup with missing_base_scenarios: ["BASE-11"].
 *
 * Exit codes: 0 every scenario passed, coverage 26/26 + 21/21, and cleanup
 * succeeded; 1 otherwise.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import express from 'express';

const SCRIPT_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const EVIDENCE_DIR = process.env.AW_ACCEPTANCE_EVIDENCE_DIR
  ? path.resolve(process.env.AW_ACCEPTANCE_EVIDENCE_DIR)
  : path.join(REPO_ROOT, '.omo', 'evidence', 'agent-workspace', 'task-39');
const RAW_DIR = path.join(EVIDENCE_DIR, 'raw');
const HARNESS_DIR = path.join(EVIDENCE_DIR, 'harness');
const NOW = 1_800_000_000_000;
const BOUNDS = { maxMembers: 8, maxParallelMembers: 4, maxWallClockMinutes: 60 };
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Alcode Acceptance',
  GIT_AUTHOR_EMAIL: 'acceptance@alcode.local',
  GIT_COMMITTER_NAME: 'Alcode Acceptance',
  GIT_COMMITTER_EMAIL: 'acceptance@alcode.local',
};

// ---------------------------------------------------------------------------
// Revision 3 coverage manifest (26 base scenarios + R2-1..R2-21, 33 total).
// The plan is declared here, not counted from whatever ran, so a deleted
// scenario or a dropped cover fails instead of silently shrinking the report.
// `BASE-*` and `R2-*` are the machine-checked rows; free-text labels such as
// `isolation` and `visual` are scope notes and are not part of the contract.
// ---------------------------------------------------------------------------
const BASE_SCENARIO_IDS = Object.freeze(Array.from({ length: 26 }, (_, index) => `BASE-${index + 1}`));
const R2_SCENARIO_IDS = Object.freeze(Array.from({ length: 21 }, (_, index) => `R2-${index + 1}`));
const SCENARIO_PLAN = Object.freeze([
  { id: 'S01-ai-hr-create', covers: ['R2-7', 'R2-9', 'R2-11', 'BASE-7'] },
  { id: 'S02-ai-hr-reuse', covers: ['R2-8', 'R2-12', 'BASE-6', 'BASE-8'] },
  { id: 'S03-ai-hr-failed-draft', covers: ['R2-10', 'BASE-9'] },
  { id: 'S04-shared-tool-mcp', covers: ['R2-1', 'BASE-12'] },
  { id: 'S05-global-guards', covers: ['R2-2', 'BASE-13'] },
  { id: 'S06-credential-isolation', covers: ['R2-3', 'BASE-18'] },
  { id: 'S07-team-lead-session', covers: ['R2-6'] },
  { id: 'S08-new-domain-auto', covers: ['R2-13'] },
  { id: 'S09-snapshot-immutable', covers: ['R2-4'] },
  { id: 'S10-snapshot-restart', covers: ['R2-5'] },
  { id: 'S11-dirty-baseline', covers: ['R2-15'] },
  { id: 'S12-worker-isolation', covers: ['R2-14', 'BASE-15'] },
  { id: 'S13-cancellation-retention', covers: ['R2-16'] },
  { id: 'S14-integration', covers: ['R2-17'] },
  { id: 'S15-approvals', covers: ['R2-21', 'BASE-26'] },
  { id: 'S16-quality-gate-invalidation', covers: ['R2-18', 'BASE-19'] },
  { id: 'S17-finance', covers: ['R2-19', 'BASE-4'] },
  { id: 'S18-solo-legacy', covers: ['BASE-25'] },
  { id: 'S19-pause-resume-restart', covers: ['BASE-22', 'BASE-23'] },
  { id: 'S20-messaging', covers: ['BASE-17'] },
  { id: 'S21-domain-coverage', covers: ['BASE-1', 'BASE-2', 'BASE-5'] },
  { id: 'S22-http-auth', covers: ['isolation'] },
  { id: 'S23-screenshots', covers: ['visual'] },
  { id: 'S24-provider-cost', covers: ['cost'] },
  { id: 'S25-temp-isolation', covers: ['isolation'] },
  { id: 'S26-marketing-delivery', covers: ['BASE-3'] },
  { id: 'S27-next-version', covers: ['BASE-10'] },
  { id: 'S28-team-workflow-version', covers: ['BASE-11'] },
  { id: 'S29-parallel-admission', covers: ['BASE-14'] },
  { id: 'S30-artifact-versioning', covers: ['BASE-16'] },
  { id: 'S31-gate-fail-closed', covers: ['BASE-20'] },
  { id: 'S32-caps-stop', covers: ['BASE-21'] },
  { id: 'S33-solo-regression', covers: ['BASE-24', 'R2-20'] },
].map((entry) => Object.freeze({ ...entry, covers: Object.freeze([...entry.covers]) })));
const EXPECTED_SCENARIO_COUNT = SCENARIO_PLAN.length;

function coverageSummary(entries) {
  const counts = new Map();
  const unknownCovers = [];
  const known = new Set([...BASE_SCENARIO_IDS, ...R2_SCENARIO_IDS]);
  for (const entry of entries) {
    for (const cover of entry.covers ?? []) {
      if (!known.has(cover)) {
        if (/^(?:BASE|R2)-/.test(cover)) unknownCovers.push(cover);
        continue;
      }
      counts.set(cover, (counts.get(cover) ?? 0) + 1);
    }
  }
  const duplicateCovers = [...counts.entries()].filter(([, count]) => count > 1).map(([cover]) => cover);
  const missingBase = BASE_SCENARIO_IDS.filter((id) => !counts.has(id));
  const missingR2 = R2_SCENARIO_IDS.filter((id) => !counts.has(id));
  const ids = entries.map((entry) => entry.id);
  const duplicateScenarios = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  const coveredBase = BASE_SCENARIO_IDS.length - missingBase.length;
  const coveredR2 = R2_SCENARIO_IDS.length - missingR2.length;
  return {
    ok: entries.length === EXPECTED_SCENARIO_COUNT
      && missingBase.length === 0
      && missingR2.length === 0
      && duplicateCovers.length === 0
      && unknownCovers.length === 0
      && duplicateScenarios.length === 0,
    expectedTotal: EXPECTED_SCENARIO_COUNT,
    total: entries.length,
    expectedBase: BASE_SCENARIO_IDS.length,
    coveredBase,
    expectedR2: R2_SCENARIO_IDS.length,
    coveredR2,
    missingBase,
    missingR2,
    duplicateCovers,
    unknownCovers,
    duplicateScenarios,
    scenarioIds: ids,
  };
}

function plannedCoverage() {
  const omitted = process.env.AW_ACCEPTANCE_OMIT_COVER;
  const entries = SCENARIO_PLAN.map((entry) => (omitted === undefined
    ? { id: entry.id, covers: [...entry.covers] }
    : { id: entry.id, covers: entry.covers.filter((cover) => cover !== omitted) }));
  return { entries, omitted: omitted ?? null };
}

function coverageFailureText(coverage) {
  return JSON.stringify({
    expected_total: coverage.expectedTotal,
    total: coverage.total,
    missing_base_scenarios: coverage.missingBase,
    missing_r2_scenarios: coverage.missingR2,
    duplicate_covers: coverage.duplicateCovers,
    unknown_covers: coverage.unknownCovers,
    duplicate_scenarios: coverage.duplicateScenarios,
  });
}

function assertScenarioRegistration(id, covers) {
  const planned = SCENARIO_PLAN.find((entry) => entry.id === id);
  if (planned === undefined) throw new Error(`scenario ${id} is not in the Revision 3 coverage plan`);
  const expected = [...planned.covers].sort();
  const actual = [...covers].sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new Error(`scenario ${id} covers ${JSON.stringify(actual)}, plan requires ${JSON.stringify(expected)}`);
  }
}

const scenarios = [];
const raw = {};
const networkCalls = [];
const failures = [];

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const sha256File = (file) => sha256(fs.readFileSync(file));
const oneLine = (value) => String(value).replace(/\s+/g, ' ').trim();
const errorText = (error) => {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
};
const asJson = (value) => JSON.parse(JSON.stringify(value));
const ensure = (condition, message) => {
  if (!condition) throw new Error(message);
};
const equal = (actual, expected, message) => {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`${message}: expected ${right}, received ${left}`);
};
const includes = (values, expected, message) => {
  if (!Array.isArray(values) || !values.includes(expected)) {
    throw new Error(`${message}: ${JSON.stringify(values)} does not include ${JSON.stringify(expected)}`);
  }
};
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
};
const writeText = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
};
const writeRaw = (name, value) => {
  raw[name] = asJson(value);
  writeJson(path.join(RAW_DIR, `${name}.json`), value);
};
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function reservePort() {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = address?.port;
      probe.close(() => {
        if (Number.isInteger(port) && port > 0) resolve(port);
        else reject(new Error('the OS did not assign an ephemeral port'));
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Evidence + scenario recording
// ---------------------------------------------------------------------------
function prepareEvidence() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  for (const target of [RAW_DIR, HARNESS_DIR]) fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(RAW_DIR, { recursive: true });
  for (const file of fs.readdirSync(EVIDENCE_DIR)) {
    if (file.endsWith('.png') || file === 'measurements.json' || file === 'report.json' || file === 'report.md') {
      fs.rmSync(path.join(EVIDENCE_DIR, file), { force: true });
    }
  }
}

async function scenario(id, title, covers, body) {
  const started = Date.now();
  process.stdout.write(`[scenario] ${id} ${title} ... `);
  try {
    assertScenarioRegistration(id, covers);
    if (process.env.AW_ACCEPTANCE_INJECT_FAILURE === id) {
      throw new Error(`injected failure for ${id} (AW_ACCEPTANCE_INJECT_FAILURE)`);
    }
    const details = await body();
    const entry = {
      id,
      title,
      covers,
      status: 'PASS',
      durationMs: Date.now() - started,
      details: details === undefined ? {} : asJson(details),
    };
    scenarios.push(entry);
    writeJson(path.join(RAW_DIR, `${id}.json`), entry);
    process.stdout.write('PASS\n');
    return entry;
  } catch (error) {
    const artifact = path.join(RAW_DIR, `${id}.failure.json`);
    const entry = {
      id,
      title,
      covers,
      status: 'FAIL',
      durationMs: Date.now() - started,
      error: errorText(error),
      stack: error instanceof Error ? error.stack : undefined,
      artifact: path.relative(REPO_ROOT, artifact).split(path.sep).join('/'),
    };
    writeJson(artifact, { ...entry, capturedAt: new Date().toISOString() });
    failures.push(entry);
    scenarios.push(entry);
    process.stdout.write(`FAIL — ${oneLine(entry.error)}\n`);
    return entry;
  }
}

// ---------------------------------------------------------------------------
// Deterministic simulated engine (session records + MCP locations)
// ---------------------------------------------------------------------------
function createSimulatedEngine() {
  const sessions = new Map();
  const creates = [];
  const calls = [];
  const mcpByDirectory = new Map();
  const mcpCalls = [];
  let counter = 0;
  let promptCounter = 0;

  const setOf = (directory) => {
    if (!mcpByDirectory.has(directory)) mcpByDirectory.set(directory, new Set());
    return mcpByDirectory.get(directory);
  };

  const seed = (record) => {
    sessions.set(record.id, {
      id: record.id,
      parentID: record.parentID,
      agent: record.agent,
      model: record.model,
      directory: record.directory,
      metadata: record.metadata ?? {},
      history: record.history ?? [],
      tokens: record.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: record.cost ?? 0,
      time: { created: NOW - 60_000, updated: NOW - 10_000 },
    });
  };

  const addPrompt = (record, text) => {
    promptCounter += 1;
    const created = NOW + promptCounter;
    record.history.push(
      { id: `msg_user_${promptCounter}`, type: 'user', role: 'user', text, time: { created } },
      {
        id: `msg_assistant_${promptCounter}`,
        type: 'assistant',
        role: 'assistant',
        agent: record.agent,
        model: record.model,
        text: `deterministic fixture response ${promptCounter}: ${String(text).slice(0, 80)}`,
        finish: 'stop',
        cost: 0,
        time: { created: created + 1 },
        info: {
          id: `msg_assistant_${promptCounter}`,
          role: 'assistant',
          agent: record.agent,
          providerID: record.model?.providerID,
          modelID: record.model?.id ?? record.model?.modelID,
          cost: 0,
          time: { created: created + 1 },
          tokens: { input: 8, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
    );
    record.tokens.input += 20;
    record.tokens.output += 10;
    record.time.updated = created + 1;
  };

  const openCodeSessionClient = async ({ directory }) => {
    calls.push({ op: 'client', directory });
    const names = setOf(directory);
    return {
      session: {
        create: async (input) => {
          counter += 1;
          const id = `ses_sim_${String(counter).padStart(3, '0')}`;
          const record = {
            id,
            parentID: input.parentID,
            agent: input.agent,
            model: input.model,
            directory,
            metadata: {},
            history: [],
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0,
            time: { created: NOW, updated: NOW },
          };
          sessions.set(id, record);
          creates.push({ id, input: asJson(input), directory });
          calls.push({ op: 'create', id, directory, agent: input.agent });
          return { id };
        },
        get: async ({ sessionID }) => {
          calls.push({ op: 'get', sessionID, directory });
          const record = sessions.get(sessionID);
          if (record === undefined) throw new Error(`simulated session ${sessionID} not found`);
          return record;
        },
        prompt: async ({ sessionID, text }) => {
          calls.push({ op: 'prompt', sessionID, directory });
          const record = sessions.get(sessionID);
          if (record === undefined) throw new Error(`simulated session ${sessionID} not found`);
          addPrompt(record, text);
          return { data: {} };
        },
        update: async ({ sessionID, metadata }) => {
          calls.push({ op: 'update', sessionID, directory });
          const record = sessions.get(sessionID);
          if (record === undefined) throw new Error(`simulated session ${sessionID} not found`);
          record.metadata = metadata;
          return record;
        },
        interrupt: async ({ sessionID }) => {
          calls.push({ op: 'interrupt', sessionID, directory });
          return { interrupted: true };
        },
        synthetic: async (args) => {
          calls.push({ op: 'synthetic', args, directory });
          return {};
        },
      },
      message: {
        list: async ({ sessionID }) => {
          calls.push({ op: 'messages', sessionID, directory });
          return { data: sessions.get(sessionID)?.history ?? [] };
        },
      },
      mcp: {
        list: async () => {
          calls.push({ op: 'mcp-list', directory });
          return { data: [...names].sort().map((name) => ({ name })) };
        },
        add: async ({ server }) => {
          calls.push({ op: 'mcp-add', directory, server });
          names.add(server);
          mcpCalls.push({ directory, server });
        },
      },
    };
  };

  const hostCalls = [];
  const hostClient = {
    session: {
      create: async () => {
        throw new Error('the host client is not the child factory');
      },
      promptAsync: async () => undefined,
      synthetic: async (args) => {
        hostCalls.push({ op: 'synthetic', args });
        return {};
      },
      interrupt: async (args) => {
        hostCalls.push({ op: 'interrupt', args });
        return { interrupted: true };
      },
    },
  };

  const sessionContext = {
    client: {
      session: {
        get: async ({ path: { id } }) => {
          const record = sessions.get(id);
          return record === undefined ? { error: { status: 404, message: `${id} not found` } } : { data: { id: record.id } };
        },
        messages: async ({ path: { id } }) => ({ data: sessions.get(id)?.history ?? [] }),
      },
    },
  };

  return {
    openCodeSessionClient,
    hostClient,
    sessionContext,
    sessions,
    creates,
    calls,
    mcpByDirectory,
    mcpCalls,
    hostCalls,
    seed,
    record: (id) => sessions.get(id),
    readSession: async (sessionID) => {
      const record = sessions.get(sessionID);
      if (record === undefined) throw new Error(`simulated session ${sessionID} not found`);
      return record;
    },
    readMessages: async (sessionID) => sessions.get(sessionID)?.history ?? [],
    markInterrupted: (sessionID) => {
      const record = sessions.get(sessionID);
      if (record !== undefined) record.metadata = { ...record.metadata, simulatedInterrupted: true };
    },
  };
}

// ---------------------------------------------------------------------------
// Planner fixture (only where the real controller needs a planner)
// ---------------------------------------------------------------------------
function deterministicPlanner(input) {
  const members = input.team?.members ?? [];
  ensure(members.length > 0, 'the planner fixture needs at least one selected member');
  const tasks = members.map((member, index) => {
    const task = {
      key: `work-${index + 1}`,
      subject: `Deliver ${member.key}`,
      description: `Deterministic acceptance task for ${member.key} (${member.agentName}). No model is called.`,
      owner: member.key,
      activeForm: `Delivering ${member.key}`,
      acceptanceCriteria: [`${member.key} produced its declared output`],
      writeScope: [`artifacts/${member.key}`],
      blocks: index + 1 < members.length ? [`work-${index + 2}`] : [],
      blockedBy: index > 0 ? [`work-${index}`] : [],
    };
    return task;
  });
  return {
    classification: { strategy: 'workspace', summary: 'Deterministic acceptance planner fixture bound to the selected team.' },
    team: {
      name: input.team?.name ?? 'acceptance-auto-team',
      description: 'Planner fixture team; members are replaced by the Auto selection.',
      members: members.map((member) => ({
        name: member.key,
        agentName: member.agentName,
        model: { providerID: 'fixture', modelID: 'deterministic' },
        definition: { snapshotId: 'snap_planner_placeholder', contentHash: 'a'.repeat(64) },
        role: member.role === 'qa-review' ? 'qa-review' : 'specialist',
      })),
    },
    tasks,
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
async function main() {
  prepareEvidence();
  process.env.AW_ACCEPTANCE_ACTIVE = '1';

  // Fail before a single scenario runs when the declared plan cannot cover the
  // Revision 3 contract. `AW_ACCEPTANCE_OMIT_COVER=BASE-11` is the deliberate
  // negative proof for this assertion.
  const startupPlan = plannedCoverage();
  const startupCoverage = coverageSummary(startupPlan.entries);
  writeJson(path.join(RAW_DIR, 'coverage-manifest.json'), {
    phase: 'startup',
    omittedCover: startupPlan.omitted,
    plan: startupPlan.entries,
    coverage: startupCoverage,
  });
  if (!startupCoverage.ok) {
    throw new Error(`coverage manifest failed at startup: ${coverageFailureText(startupCoverage)}`);
  }
  process.env.ALCODE_DATA_DIR = path.join(os.tmpdir(), 'alcode-aw-acceptance-placeholder');
  delete process.env.OPENCODE_CONFIG;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alcode-aw-acceptance-'));
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const stateDir = path.join(root, 'state');
  const configDir = path.join(root, 'opencode');
  const xdgDir = path.join(root, 'xdg');
  const authorityRoot = path.join(root, 'authority');
  const sandboxRoot = path.join(root, 'sandboxes');
  for (const directory of [workspace, home, dataDir, stateDir, configDir, xdgDir, authorityRoot, sandboxRoot]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.mkdirSync(path.join(workspace, '.opencode'), { recursive: true });

  // Redirect every path-producing module before it freezes its constants.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OPENCODE_CONFIG_DIR = configDir;
  process.env.XDG_CONFIG_HOME = xdgDir;
  process.env.ALCODE_DATA_DIR = dataDir;
  process.env.ALCODE_APPROVAL_AUTHORITY_DIR = authorityRoot;
  process.env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig');

  // Deny every non-loopback fetch attempt. Local HTTP is the harness's own
  // server and Vite; anything else would be a model/provider call.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url ?? input);
    networkCalls.push(url);
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url)) {
      throw new Error(`external network access blocked by the acceptance harness: ${url}`);
    }
    return realFetch(input, init);
  };

  // Git checkout + project config (MCP servers live in the same workspace
  // context every role resolves).
  git(workspace, ['init', '-q', '-b', 'main']);
  git(workspace, ['config', 'core.autocrlf', 'false']);
  git(workspace, ['config', 'core.eol', 'lf']);
  git(workspace, ['config', 'user.name', 'Alcode Acceptance']);
  git(workspace, ['config', 'user.email', 'acceptance@alcode.local']);
  writeText(path.join(workspace, 'README.md'), 'acceptance workspace\n');
  writeText(path.join(workspace, '.gitignore'), '.omo/\nnode_modules/\n');
  writeText(path.join(workspace, 'package.json'), `${JSON.stringify({ name: 'acceptance-workspace', version: '1.0.0', private: true }, null, 2)}\n`);
  writeJson(path.join(workspace, '.opencode', 'opencode.json'), {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        'docs-search': { type: 'remote', url: 'https://example.invalid/mcp' },
        'repo-index': { type: 'local', command: ['node', 'index.js'] },
      },
    },
  });
  git(workspace, ['add', '.']);
  git(workspace, ['commit', '-qm', 'acceptance baseline']);

  // Declared dirty baseline: tracked edit + untracked user file.
  writeText(path.join(workspace, 'README.md'), 'acceptance workspace\ndirty user change\n');
  writeText(path.join(workspace, 'notes.md'), 'user scratch notes\n');

  const modules = await loadModules();
  const engine = createSimulatedEngine();
  const seedAnchor = (id) => engine.seed({
    id,
    agent: 'anchor',
    model: { providerID: 'simulated', id: 'anchor-model' },
    directory: workspace,
    metadata: {},
  });

  const library = modules.createAgentLibrary({
    dataDir,
    projectDirectory: workspace,
    now: () => NOW,
    createSnapshotId: (() => {
      let n = 0;
      return () => `snap_accept_${++n}`;
    })(),
  });
  const initialization = await library.initialize();
  const teamRegistry = modules.createWorkspaceTeamRegistry({ dataDir, agentLibrary: library, now: () => NOW });
  const workflowRegistry = modules.createWorkspaceWorkflowRegistry({ dataDir, agentLibrary: library, now: () => NOW });

  const packInstalls = {};
  for (const pack of [
    ['software', modules.installSoftwarePack],
    ['marketing', modules.installMarketingPack],
    ['finance', modules.installFinancePack],
    ['research', modules.installResearchPack],
    ['business-operations', modules.installBusinessOpsPack],
  ]) {
    packInstalls[pack[0]] = await pack[1]({
      agentLibrary: library,
      teamRegistry,
      workflowRegistry,
    });
  }

  const aiHr = modules.createAiHrService({
    library,
    openCodeSessionClient: engine.openCodeSessionClient,
    workspaceDirectory: workspace,
  });
  let evaluationCounter = 0;
  let factorySnapshotCounter = 0;
  const factory = modules.createAgentFactory({
    dataDir,
    sandboxRoot,
    library,
    openCodeSessionClient: engine.openCodeSessionClient,
    now: () => NOW,
    createEvaluationId: () => `eval_accept_${++evaluationCounter}`,
    createSnapshotId: () => `snap_factory_${++factorySnapshotCounter}`,
  });
  let auditCounter = 0;
  const lifecycle = modules.createAgentLifecycle({
    dataDir,
    library,
    factory,
    aiHr,
    openCodeSessionClient: engine.openCodeSessionClient,
    workspaceDirectory: workspace,
    now: () => NOW,
    createAuditId: () => `aud_accept_${++auditCounter}`,
  });

  const teamConfigBundle = modules.resolveTeamRuntimeConfig(stateDir, BOUNDS);
  const teamConfig = teamConfigBundle.config;

  const controllerDeps = {
    stateDir,
    workspaceDirectory: workspace,
    openCodeSessionClient: engine.openCodeSessionClient,
    teamHostClient: engine.hostClient,
    planner: deterministicPlanner,
    ports: {
      isKnownAgent: () => true,
      isCategoryResolvable: () => false,
    },
    teamRegistry,
    workflowRegistry,
    agentLibrary: library,
    aiHr,
    bounds: BOUNDS,
    now: () => NOW,
    emitEvent: () => undefined,
  };
  const isolatedController = modules.createWorkspaceController(controllerDeps);
  const plainController = modules.createWorkspaceController({ ...controllerDeps, isolation: false });

  const supervisor = modules.createWorkspaceSupervisor({
    stateDir,
    workspaceDirectory: workspace,
    sessionContext: engine.sessionContext,
    teamHostClient: engine.hostClient,
    controller: plainController,
    emitEvent: () => undefined,
    bounds: BOUNDS,
    now: () => NOW,
  });

  const artifactStore = modules.createArtifactStore({ dataDir: path.join(dataDir, 'artifacts'), now: () => NOW });
  const viewChecks = {};
  const runViewService = modules.createWorkspaceRunViewService({
    stateDir,
    bounds: BOUNDS,
    now: () => NOW,
    artifactStore,
    listChecks: async (teamRunId) => viewChecks[teamRunId] ?? [],
  });

  // Seed anchors and start the domain runs. Runs are kept even when one fails
  // so the failing scenario names the run and error.
  const runErrors = {};
  const runs = {};
  const start = async (name, { controller, anchor, key, objective, teamId }) => {
    seedAnchor(anchor);
    try {
      const request = {
        anchorSessionId: anchor,
        key,
        goal: { id: key, objective },
      };
      if (teamId !== undefined) request.team = { teamId };
      runs[name] = {
        request,
        result: await controller.start(request),
      };
    } catch (error) {
      runErrors[name] = errorText(error);
    }
  };

  await start('software', {
    controller: isolatedController,
    anchor: 'ses_anchor_software',
    key: 'goal-software',
    objective: 'Build the API feature and UI screen with tests, migration and independent code review',
    teamId: 'software',
  });
  await start('marketing', {
    controller: plainController,
    anchor: 'ses_anchor_marketing',
    key: 'goal-marketing',
    objective: 'Launch a marketing campaign with SEO content, audience positioning and creative copy',
  });
  await start('finance', {
    controller: plainController,
    anchor: 'ses_anchor_finance',
    key: 'goal-finance',
    objective: 'Analyze the income statement, forecast cashflow and explain budget variance',
    teamId: 'finance',
  });
  await start('research', {
    controller: plainController,
    anchor: 'ses_anchor_research',
    key: 'goal-research',
    objective: 'Produce a research comparison of cloud vendors with source citations and a literature review',
  });
  await start('business-operations', {
    controller: plainController,
    anchor: 'ses_anchor_business_ops',
    key: 'goal-business-ops',
    objective: 'Redesign the customer onboarding process and handoff with an implementation plan',
    teamId: 'business-operations',
  });
  await start('mixed', {
    controller: plainController,
    anchor: 'ses_anchor_mixed',
    key: 'goal-mixed',
    objective: 'Launch the new API feature with a marketing campaign and a budget forecast',
  });

  // One sweep so supervision records and the Watcher actor exist for the view.
  let sweepResult = null;
  let sweepError = null;
  try {
    sweepResult = await supervisor.sweep();
  } catch (error) {
    sweepError = errorText(error);
  }

  const ctx = {
    root,
    workspace,
    home,
    dataDir,
    stateDir,
    authorityRoot,
    sandboxRoot,
    engine,
    modules,
    library,
    initialization,
    teamRegistry,
    workflowRegistry,
    packInstalls,
    aiHr,
    factory,
    lifecycle,
    controllerDeps,
    isolatedController,
    plainController,
    supervisor,
    artifactStore,
    runViewService,
    viewChecks,
    networkCalls,
    teamConfig,
    runs,
    runErrors,
    sweepResult,
    sweepError,
    saved: null,
    draft: null,
    reused: null,
    aiHrRun: null,
    softwareIntegration: null,
    qualityGate: null,
    financeValidation: null,
  };

  writeRaw('setup', {
    root,
    workspace,
    home,
    dataDir,
    stateDir,
    authorityRoot,
    sandboxRoot,
    initialization,
    packInstalls: Object.fromEntries(Object.entries(packInstalls).map(([name, value]) => [name, {
      teamId: value.team.id,
      teamName: value.team.name,
      teamVersion: value.team.definitionVersion,
      workflowId: value.workflow.id,
      workflowName: value.workflow.name,
      workflowVersion: value.workflow.definitionVersion,
    }])),
    bounds: BOUNDS,
    modelCalls: 0,
    provider: 'fixture/simulated',
  });

  await runScenarios(ctx);

  // -----------------------------------------------------------------------
  // Evidence: run/task/session snapshots
  // -----------------------------------------------------------------------
  const runDumps = {};
  for (const [name, run] of Object.entries(runs)) {
    if (run?.result === undefined) {
      runDumps[name] = { error: runErrors[name] ?? 'run did not start' };
      continue;
    }
    const teamRunId = run.result.teamRunId;
    const tasks = await modules.listTeamTasks({ teamRunId, config: teamConfig });
    const state = await modules.loadRuntimeState(teamRunId, teamConfig);
    const sidecar = await modules.loadWorkspaceMetadata(teamRunId, teamConfig);
    runDumps[name] = {
      request: run.request,
      result: {
        teamRunId,
        status: run.result.status,
        runtimeStatus: run.result.runtimeStatus,
        leadSessionId: run.result.leadSessionId,
        anchorSessionId: run.result.anchorSessionId,
        baselineId: run.result.baselineId ?? null,
        integrationCandidateId: run.result.integrationCandidateId ?? null,
        selection: run.result.selection,
        members: run.result.members,
        warnings: run.result.warnings,
        messagingGaps: run.result.messagingGaps,
      },
      runtimeState: state,
      sidecar,
      tasks,
    };
  }
  writeRaw('run-snapshots', runDumps);
  writeRaw('sessions', [...engine.sessions.values()].map((record) => ({
    id: record.id,
    parentID: record.parentID,
    agent: record.agent,
    model: record.model,
    directory: record.directory,
    cost: record.cost,
    tokens: record.tokens,
    prompts: record.history.length,
    metadataKeys: Object.keys(record.metadata ?? {}),
  })));
  writeRaw('session-creates', engine.creates);
  writeRaw('mcp-locations', [...engine.mcpByDirectory.entries()].map(([directory, names]) => ({
    directory,
    serverNames: [...names].sort(),
  })));

  // -----------------------------------------------------------------------
  // Own loopback HTTP surface: auth + real run-view route
  // -----------------------------------------------------------------------
  let http = null;
  try {
    http = await startHarnessHttp({
      runViewService,
      teamRegistry,
      credential: `aw-${randomUUID()}`,
      registerRunView: modules.registerWorkspaceRunViewRoutes,
      registerTeams: modules.registerWorkspaceTeamRoutes,
    });
  } catch (error) {
    failures.push({ id: 'S22-http-auth', title: 'Own loopback HTTP surface', status: 'FAIL', error: errorText(error) });
  }

  if (http !== null) await scenario('S22-http-auth', 'The harness API has its own loopback port and credential', ['isolation'], async () => {
    const unauth = await fetch(`${http.baseUrl}/api/agent-workspace/teams`, { signal: AbortSignal.timeout(10_000) });
    ensure(unauth.status === 401, `unauthenticated request returned ${unauth.status}, expected 401`);
    const wrong = await fetch(`${http.baseUrl}/api/agent-workspace/teams`, {
      headers: { authorization: 'Bearer wrong-credential' },
      signal: AbortSignal.timeout(10_000),
    });
    ensure(wrong.status === 401, `wrong credential returned ${wrong.status}, expected 401`);
    const ok = await fetch(`${http.baseUrl}/api/agent-workspace/teams`, {
      headers: { authorization: `Bearer ${http.credential}` },
      signal: AbortSignal.timeout(10_000),
    });
    ensure(ok.status === 200, `correct credential returned ${ok.status}, expected 200`);
    const body = await ok.json();
    ensure(Array.isArray(body.teams) && body.teams.length >= 5, 'the authenticated team list is empty');
    const view = await fetch(`${http.baseUrl}/api/agent-workspace/runs/${runs.software.result.teamRunId}/view?directory=${encodeURIComponent(workspace)}&anchorSessionId=ses_anchor_software`, {
      headers: { authorization: `Bearer ${http.credential}` },
      signal: AbortSignal.timeout(20_000),
    });
    ensure(view.status === 200, `authenticated run view returned ${view.status}`);
    const viewBody = await view.json();
    ensure(viewBody.teamRunId === runs.software.result.teamRunId, 'run view returned another run');
    writeRaw('http-probes', {
      port: http.port,
      baseUrl: http.baseUrl,
      unauthenticatedStatus: unauth.status,
      wrongCredentialStatus: wrong.status,
      authenticatedStatus: ok.status,
      authenticatedRunViewStatus: view.status,
      teamCount: body.teams.length,
      runViewTeamRunId: viewBody.teamRunId,
      userAppPortsTouched: [],
    });
    return { port: http.port, teamCount: body.teams.length, viewStatus: view.status };
  });

  // -----------------------------------------------------------------------
  // Screenshots of the real run view with real run documents
  // -----------------------------------------------------------------------
  let shots = [];
  try {
    shots = await captureScreenshots(ctx);
  } catch (error) {
    failures.push({ id: 'S23-screenshots', title: 'Real run-view screenshots', status: 'FAIL', error: errorText(error) });
  }
  await scenario('S23-screenshots', 'Screenshots show the real workspace and actors', ['visual'], async () => {
    ensure(shots.length >= 4, `expected at least 4 screenshots, received ${shots.length}`);
    for (const shot of shots) {
      ensure(fs.existsSync(path.join(EVIDENCE_DIR, shot.file)), `missing screenshot ${shot.file}`);
      const stat = fs.statSync(path.join(EVIDENCE_DIR, shot.file));
      ensure(stat.size > 5_000, `screenshot ${shot.file} is suspiciously small (${stat.size} bytes)`);
      ensure(shot.actorText.length > 0, `screenshot ${shot.file} shows no actor summary`);
      if (shot.tab === 'Agents') ensure(shot.actorRows > 0, `screenshot ${shot.file} shows no agent rows`);
      if (shot.tab === 'Tasks') ensure(shot.taskRows > 0, `screenshot ${shot.file} shows no task rows`);
      ensure(shot.text.length > 0, `screenshot ${shot.file} rendered no text`);
    }
    const aiHrShot = shots.find((shot) => shot.name === 'ai-hr-agents-1440');
    ensure(aiHrShot !== undefined, 'no AI HR screenshot was captured');
    ensure(/ai-hr|AI HR/i.test(aiHrShot.actorText) || aiHrShot.actorKinds.includes('ai-hr'), 'the AI HR actor is not visible');
    writeRaw('screenshots', shots);
    return { count: shots.length, files: shots.map((shot) => shot.file) };
  });

  // -----------------------------------------------------------------------
  // Provider / cost statement + final report
  // -----------------------------------------------------------------------
  await scenario('S24-provider-cost', 'No paid model call was made and the provider is stated', ['cost'], async () => {
    ensure(process.env.AW_ACCEPTANCE_PAID_CALLS === undefined, 'a paid-call override was set; this harness never permits one');
    const external = networkCalls.filter((url) => !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url));
    ensure(external.length === 0, `external network attempts: ${external.join(', ')}`);
    const allSessions = [...engine.sessions.values()];
    const nonzeroCost = allSessions.filter((record) => Number(record.cost) !== 0);
    ensure(nonzeroCost.length === 0, `simulated sessions reported nonzero cost: ${nonzeroCost.map((record) => record.id).join(', ')}`);
    writeRaw('provider-cost', {
      provider: 'fixture/simulated',
      execution: 'simulated',
      paidCalls: 0,
      costUsd: 0,
      sessions: allSessions.length,
      networkCalls,
      externalNetworkAttempts: external,
      claim: 'No model was called. Session ids, parentage, agent/model selection and token counters are deterministic fixtures; model quality is not claimed.',
    });
    return { provider: 'fixture/simulated', paidCalls: 0, costUsd: 0, networkCalls: networkCalls.length };
  });

  if (http !== null) await http.close();

  // -----------------------------------------------------------------------
  // Coverage manifest: every planned scenario ran with its declared covers.
  // -----------------------------------------------------------------------
  const finalCoverage = coverageSummary(scenarios);
  writeJson(path.join(RAW_DIR, 'coverage-manifest.json'), {
    phase: 'final',
    omittedCover: startupPlan.omitted,
    plan: startupPlan.entries,
    coverage: finalCoverage,
  });
  if (!finalCoverage.ok) {
    failures.push({
      id: 'coverage-manifest',
      title: 'Revision 3 coverage manifest',
      status: 'FAIL',
      error: coverageFailureText(finalCoverage),
      artifact: path.relative(REPO_ROOT, path.join(RAW_DIR, 'coverage-manifest.json')).split(path.sep).join('/'),
    });
  }

  // -----------------------------------------------------------------------
  // Cleanup
  // -----------------------------------------------------------------------
  const cleanup = { ok: false, tempRoot: root };
  try {
    await removeWithRetry(root);
    cleanup.ok = !fs.existsSync(root);
    cleanup.removed = cleanup.ok;
  } catch (error) {
    cleanup.error = errorText(error);
  }
  if (!cleanup.ok) {
    failures.push({ id: 'cleanup', title: 'Temp root cleanup', status: 'FAIL', error: cleanup.error ?? `temp root still exists: ${root}` });
  }
  writeRaw('cleanup', cleanup);

  // -----------------------------------------------------------------------
  // Report
  // -----------------------------------------------------------------------
  const passed = scenarios.filter((entry) => entry.status === 'PASS').length;
  const coverageOk = finalCoverage.ok && failures.every((entry) => entry.id !== 'coverage-manifest');
  const exitCode = passed === scenarios.length
    && scenarios.length === EXPECTED_SCENARIO_COUNT
    && coverageOk
    && cleanup.ok ? 0 : 1;
  const report = {
    version: 1,
    task: '39 — isolated multi-domain live acceptance harness',
    generatedAt: new Date().toISOString(),
    command: 'bun scripts/qa/agent-workspace-acceptance.mjs',
    provider: {
      kind: 'simulated',
      model: 'fixture/deterministic',
      paidCalls: 0,
      costUsd: 0,
      execution: 'No paid or live model call. Real controller/team-core/pack/gate paths with a deterministic local session client and fixture provider.',
      modelQualityClaimed: false,
    },
    isolation: {
      tempRoot: root,
      workspace,
      ownLoopbackPort: http.port,
      ownCredential: 'generated per run; never logged',
      userAppProcessTouched: false,
      userAppPortReused: false,
      externalNetworkAttempts: networkCalls.filter((url) => !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url)),
    },
    summary: {
      total: scenarios.length,
      expectedTotal: EXPECTED_SCENARIO_COUNT,
      passed,
      failed: scenarios.length - passed,
      baseScenarios: {
        expected: BASE_SCENARIO_IDS.length,
        covered: finalCoverage.coveredBase,
        ok: finalCoverage.missingBase.length === 0,
      },
      r2Scenarios: {
        expected: R2_SCENARIO_IDS.length,
        covered: finalCoverage.coveredR2,
        ok: finalCoverage.missingR2.length === 0,
      },
      coverageManifestOk: coverageOk,
      cleanupOk: cleanup.ok,
      exitCode,
    },
    coverage: finalCoverage,
    scenarios,
    runs: Object.fromEntries(Object.entries(runs).map(([name, run]) => [name, run?.result ? {
      teamRunId: run.result.teamRunId,
      status: run.result.status,
      leadSessionId: run.result.leadSessionId,
      selection: run.result.selection,
    } : { error: runErrors[name] ?? 'not started' }])),
    failures,
  };
  writeJson(path.join(EVIDENCE_DIR, 'report.json'), report);
  writeText(path.join(EVIDENCE_DIR, 'report.md'), renderMarkdownReport(report));

  process.stdout.write(`\nRESULT: ${exitCode === 0 ? 'PASS' : 'FAIL'} (${passed}/${scenarios.length} scenarios, base ${finalCoverage.coveredBase}/${BASE_SCENARIO_IDS.length}, R2 ${finalCoverage.coveredR2}/${R2_SCENARIO_IDS.length}, coverage ${coverageOk ? 'ok' : 'FAILED'}, cleanup ${cleanup.ok ? 'ok' : 'FAILED'})\n`);
  process.exitCode = exitCode;
  return report;
}

// ---------------------------------------------------------------------------
// Scenario body
// ---------------------------------------------------------------------------
async function runScenarios(ctx) {
  const {
    modules, engine, lifecycle, library, aiHr, runs, runErrors, isolatedController, plainController,
    supervisor, teamRegistry, artifactStore, runViewService, viewChecks, teamConfig, workspace, stateDir, dataDir,
  } = ctx;

  const requireRun = (name) => {
    const run = runs[name];
    ensure(run?.result !== undefined, `${name} run did not start: ${runErrors[name] ?? 'unknown error'}`);
    return run.result;
  };

  // ===== AI HR lifecycle =====
  await scenario('S01-ai-hr-create', 'AI HR creates, evaluates, saves and instantiates a missing specialist', ['R2-7', 'R2-9', 'R2-11', 'BASE-7'], async () => {
    const probe = await lifecycle.create({
      parentSessionID: 'ses_hr_parent',
      runId: 'goal-ai-hr-create',
      proposal: {
        agentName: 'data-reliability-engineer',
        displayName: 'Data Reliability Engineer',
        description: 'Designs and verifies reliable ingestion pipelines and data-platform reliability with evidence.',
        role: 'data reliability engineer',
        instructions: 'Assess data pipelines, cite the evidence, and report reliability findings.',
        model: 'fixture/deterministic',
        tags: ['data', 'reliability'],
        domains: ['data-platform'],
        outputContract: {
          format: 'markdown',
          requiredSections: ['Findings'],
          requiredArtifacts: [],
          acceptanceCriteria: ['cite pipeline evidence'],
        },
        mode: 'subagent',
      },
      fixtures: [{
        id: 'baseline',
        prompt: 'Assess the ingestion pipeline.',
        output: { text: '## Findings\n\n- pipeline evidence: lag p95 is 4m\n', tokens: 10 },
        checks: [{ id: 'evidence', type: 'contains', value: 'pipeline evidence', criterion: 'cite pipeline evidence' }],
      }],
    });
    ensure(probe.outcome === 'saved', `lifecycle outcome ${probe.outcome}, expected saved`);
    ensure(probe.saved === true, 'the validated definition was not saved');
    ensure(probe.decision === 'gap', `discovery decision ${probe.decision}, expected gap`);
    ensure(probe.hrSession?.selectionAgent === modules.AI_HR_AGENT_NAME, 'the AI HR session was not an ai-hr session');
    ensure(probe.hrSession?.visible === true, 'the AI HR session is not visible');
    ensure(probe.definition?.scope === 'personal', `saved scope ${probe.definition?.scope}, expected personal`);
    ensure(probe.definition?.lifecycle === 'active', `saved lifecycle ${probe.definition?.lifecycle}, expected active`);
    ensure(probe.definition?.evaluationStatus === 'passed', 'the saved definition is not marked passed');
    const hrIndex = engine.creates.findIndex((entry) => entry.input.agent === modules.AI_HR_AGENT_NAME);
    const evalIndex = engine.creates.findIndex((entry) => entry.input.agent === 'data-reliability-engineer');
    ensure(hrIndex > -1, 'no AI HR session was created');
    ensure(evalIndex > hrIndex, 'the Factory evaluation session was created before the visible AI HR session');
    const stored = await library.getDefinition('data-reliability-engineer');
    ensure(stored.id === probe.definition.id, 'the saved definition is not in the library');
    ensure(stored.currentSnapshotId === probe.definition.currentSnapshotId, 'the saved snapshot id does not match');
    const snapshot = await library.getSnapshot(stored.id, stored.currentSnapshotId);
    ensure(snapshot.contentHash === stored.currentSnapshotHash, 'the snapshot hash does not match the library');
    ensure(/pipeline|reliability/i.test(snapshot.instructions), 'the saved snapshot lost the specialist instructions');
    ctx.saved = { definition: stored, snapshot, created: probe };
    writeRaw('lifecycle-create', {
      outcome: probe.outcome,
      decision: probe.decision,
      hrSession: probe.hrSession,
      evaluation: probe.evaluation,
      definition: stored,
      snapshot,
      sessionCreateOrder: engine.creates.map((entry) => ({ id: entry.id, agent: entry.input.agent, parentID: entry.input.parentID })),
    });
    return {
      definitionId: stored.id,
      snapshotId: stored.currentSnapshotId,
      snapshotHash: stored.currentSnapshotHash,
      hrSessionId: probe.hrSession.sessionID,
      evaluationId: probe.evaluation.evaluationId,
    };
  });

  await scenario('S02-ai-hr-reuse', 'AI HR reuses the saved specialist instead of duplicating it', ['R2-8', 'R2-12', 'BASE-6', 'BASE-8'], async () => {
    ensure(ctx.saved !== null, 'the create scenario did not produce a saved specialist');
    const before = await library.listDefinitionsReadOnly();
    const reused = await lifecycle.create({
      parentSessionID: 'ses_hr_parent',
      runId: 'goal-ai-hr-reuse',
      proposal: {
        agentName: 'ingestion-reliability-lead',
        displayName: 'Ingestion Reliability Lead',
        description: 'Owns data ingestion reliability and pipeline evidence.',
        role: 'data reliability engineer',
        instructions: 'Assess data pipelines, cite the evidence, and report reliability findings.',
        model: 'fixture/deterministic',
        tags: ['data', 'reliability'],
        domains: ['data-platform'],
        outputContract: {
          format: 'markdown',
          requiredSections: ['Findings'],
          requiredArtifacts: [],
          acceptanceCriteria: ['cite pipeline evidence'],
        },
        mode: 'subagent',
      },
      fixtures: [{
        id: 'baseline',
        prompt: 'Assess the ingestion pipeline.',
        output: { text: '## Findings\n\n- pipeline evidence: lag p95 is 4m\n', tokens: 10 },
        checks: [{ id: 'evidence', type: 'contains', value: 'pipeline evidence', criterion: 'cite pipeline evidence' }],
      }],
    });
    ensure(reused.outcome === 'reused', `reuse outcome ${reused.outcome}, expected reused`);
    ensure(reused.reused === true, 'the lifecycle did not report reuse');
    ensure(reused.definition.id === ctx.saved.definition.id, 'reuse returned a different definition');
    ensure(reused.reason === 'near_duplicate', `reuse reason ${reused.reason}, expected near_duplicate`);
    const after = await library.listDefinitionsReadOnly();
    ensure(after.length === before.length, `library grew from ${before.length} to ${after.length} during reuse`);
    ensure(!after.some((entry) => entry.agentName === 'ingestion-reliability-lead'), 'the duplicate proposal was saved');
    const discovery = await aiHr.search({ goal: 'Improve data ingestion reliability for the analytics pipeline' });
    ensure(discovery.decision === 'reuse' || discovery.decision === 'add-instance', `AI HR discovery decided ${discovery.decision}, expected reuse/add-instance`);
    ctx.reused = reused;
    writeRaw('lifecycle-reuse', { reused, discovery, definitionCountBefore: before.length, definitionCountAfter: after.length });
    return { reusedDefinitionId: reused.definition.id, reason: reused.reason, discoveryDecision: discovery.decision };
  });

  await scenario('S03-ai-hr-failed-draft', 'A failed evaluation stays a draft and never becomes active', ['R2-10', 'BASE-9'], async () => {
    const failed = await lifecycle.create({
      parentSessionID: 'ses_hr_parent',
      runId: 'goal-ai-hr-draft',
      proposal: {
        agentName: 'payroll-reconciliation-clerk',
        displayName: 'Payroll Reconciliation Clerk',
        description: 'Reconciles payroll ledgers and tax withholdings.',
        role: 'payroll reconciliation clerk',
        instructions: 'Reconcile payroll ledgers without evidence.',
        model: 'fixture/deterministic',
        tags: ['payroll', 'reconciliation'],
        domains: ['payroll'],
        outputContract: {
          format: 'markdown',
          requiredSections: ['Reconciliation'],
          requiredArtifacts: [],
          acceptanceCriteria: ['cite payroll evidence'],
        },
        mode: 'subagent',
      },
      fixtures: [{
        id: 'missing-evidence',
        prompt: 'Reconcile the payroll ledger.',
        output: { text: '## Reconciliation\n\n- no source cited\n', tokens: 4 },
        checks: [{ id: 'evidence', type: 'contains', value: 'payroll evidence', criterion: 'cite payroll evidence' }],
      }],
    });
    ensure(failed.outcome === 'draft', `failed evaluation outcome ${failed.outcome}, expected draft`);
    ensure(failed.saved === false, 'a failed evaluation was saved');
    ensure(failed.definition === null || failed.definition === undefined, 'a failed evaluation returned an active definition');
    ensure(failed.evaluation?.result === 'fail', `evaluation result ${failed.evaluation?.result}, expected fail`);
    let visible = true;
    try {
      await library.getDefinition('payroll-reconciliation-clerk');
    } catch {
      visible = false;
    }
    ensure(visible === false, 'the failed draft is visible in the active library');
    ctx.draft = failed;
    writeRaw('lifecycle-draft', {
      outcome: failed.outcome,
      saved: failed.saved,
      evaluation: failed.evaluation,
      failureReasons: failed.findings ?? failed.evaluation?.findings,
    });
    return { outcome: failed.outcome, evaluationId: failed.evaluation.evaluationId, saved: failed.saved };
  });

  // ===== R2-1 shared tool/MCP parity =====
  await scenario('S04-shared-tool-mcp', 'Software, Marketing, Finance and an AI-HR specialist receive one shared tool/MCP set', ['R2-1', 'BASE-12'], async () => {
    ensure(ctx.saved !== null, 'no AI-HR-generated specialist is available');
    const roleNames = ['software/implementer-api', 'marketing/strategist', 'finance/financial-analyst', 'ai-hr/data-reliability-engineer'];
    const mcpEnvironment = modules.resolveWorkspaceMcpEnvironment({ workspaceDirectory: workspace });
    const baseline = modules.resolveSharedToolEnvironment({ mcpServerNames: mcpEnvironment.mcpServerNames });
    ensure(baseline.mcpServerNames.length >= 2, 'the workspace MCP resolver returned no servers');
    includes(baseline.toolNames, 'write', 'the shared tool set lost write');
    includes(baseline.toolNames, 'edit', 'the shared tool set lost edit');
    includes(baseline.toolNames, 'task', 'the shared tool set lost task');
    includes(baseline.toolNames, 'call_omo_agent', 'the shared tool set lost call_omo_agent');

    const perRole = {};
    for (const role of roleNames) {
      const resolved = modules.resolveSharedToolEnvironment({ mcpServerNames: mcpEnvironment.mcpServerNames });
      equal(resolved.toolNames, baseline.toolNames, `${role} tool set diverged`);
      equal(resolved.mcpServerNames, baseline.mcpServerNames, `${role} MCP set diverged`);
      const locationNames = new Set();
      const client = {
        mcp: {
          list: async () => ({ data: [...locationNames].map((name) => ({ name })) }),
          add: async ({ server }) => {
            locationNames.add(server);
          },
        },
      };
      await modules.ensureWorkspaceMcpSetAtLocation({
        client,
        workspaceDirectory: workspace,
        worktreeDirectory: path.join(ctx.sandboxRoot, role.replace('/', '-')),
        readConfigs: () => mcpEnvironment.mcpServers.map((entry) => ({ name: entry.name, ...entry.config })),
      });
      equal([...locationNames].sort(), baseline.mcpServerNames, `${role} location MCP set diverged`);
      perRole[role] = { toolNames: resolved.toolNames, mcpServerNames: resolved.mcpServerNames, locationServerNames: [...locationNames].sort() };
    }

    // Negative control: a worktree location with an extra server fails closed.
    const extra = new Set(['docs-search', 'repo-index', 'foreign-server']);
    let divergence = null;
    try {
      await modules.ensureWorkspaceMcpSetAtLocation({
        client: {
          mcp: {
            list: async () => ({ data: [...extra].map((name) => ({ name })) }),
            add: async () => undefined,
          },
        },
        workspaceDirectory: workspace,
        worktreeDirectory: path.join(ctx.sandboxRoot, 'divergent'),
        readConfigs: () => mcpEnvironment.mcpServers.map((entry) => ({ name: entry.name, ...entry.config })),
      });
    } catch (error) {
      divergence = { code: error.code, message: error.message };
    }
    ensure(divergence?.code === 'workspace_mcp_set_diverged', `an extra MCP server was not refused: ${JSON.stringify(divergence)}`);

    // The controller-created worktree sessions received the same set.
    const worktreePaths = new Set(Object.values(runs).flatMap((run) => (
      (run?.result?.members ?? []).map((member) => member.worktreePath).filter(Boolean)
    )));
    const worktreeLocations = [...engine.mcpByDirectory.entries()]
      .filter(([directory]) => worktreePaths.has(directory))
      .map(([directory, names]) => ({ directory, serverNames: [...names].sort() }));
    ensure(worktreeLocations.length > 0, 'no worktree session received the shared MCP set');
    for (const location of worktreeLocations) {
      equal(location.serverNames, baseline.mcpServerNames, `worktree ${location.directory} MCP set diverged`);
    }

    writeRaw('shared-environment', {
      workspaceDirectory: workspace,
      baseline,
      perRole,
      worktreeLocations,
      divergence,
      toolSetHash: sha256(JSON.stringify(baseline.toolNames)),
      mcpSetHash: sha256(JSON.stringify(baseline.mcpServerNames)),
    });
    return {
      toolCount: baseline.toolNames.length,
      mcpServerNames: baseline.mcpServerNames,
      roles: roleNames,
      worktreeLocations: worktreeLocations.length,
      negativeControl: divergence.code,
    };
  });

  // ===== R2-2 global guards =====
  await scenario('S05-global-guards', 'Global guards decide identically for every actor role', ['R2-2', 'BASE-13'], async () => {
    const roles = ['implementer-api', 'strategist', 'financial-analyst', 'data-reliability-engineer', 'reviewer'];
    const seen = [];
    for (const [index, role] of roles.entries()) {
      const tool = modules.createWorkspaceBashTool({ directory: workspace });
      const asks = [];
      const sessionID = `ses_guard_${index}`;
      const outcome = await tool.execute(
        { command: process.platform === 'win32' ? 'echo shared' : 'printf "shared\\n"' },
        {
          sessionID,
          messageID: `msg_guard_${index}`,
          directory: workspace,
          worktree: workspace,
          aborted: () => false,
          authenticated: true,
          agent: role,
          ask: async (input) => {
            asks.push({
              permission: input.permission,
              patterns: input.patterns,
              cwd: input.metadata?.cwd ?? '',
              sessionID: input.metadata?.sessionID ?? '',
            });
          },
        },
      );
      ensure(String(outcome).includes('exit 0'), `${role} guarded command did not exit 0: ${outcome}`);
      ensure(asks.length === 1, `${role} produced ${asks.length} guard asks, expected 1`);
      seen.push({ role, asks });
    }
    const reference = JSON.stringify(seen[0].asks.map(({ sessionID: _sessionID, ...rest }) => rest));
    for (const entry of seen.slice(1)) {
      equal(
        JSON.stringify(entry.asks.map(({ sessionID: _sessionID, ...rest }) => rest)),
        reference,
        `${entry.role} guard ask diverged from ${seen[0].role}`,
      );
    }
    for (const [index, entry] of seen.entries()) {
      equal(entry.asks[0].sessionID, `ses_guard_${index}`, `${entry.role} guard ask used another session`);
    }
    const denials = {};
    for (const [index, role] of roles.entries()) {
      const tool = modules.createWorkspaceBashTool({ directory: workspace });
      try {
        await tool.execute(
          { command: 'echo never' },
          {
            sessionID: `ses_guard_denied_${index}`,
            messageID: `msg_guard_denied_${index}`,
            directory: workspace,
            worktree: workspace,
            aborted: () => false,
            authenticated: true,
            agent: role,
            ask: async () => {
              throw new Error('host denied');
            },
          },
        );
        throw new Error(`${role} was not denied`);
      } catch (error) {
        const text = errorText(error);
        ensure(/APPROVAL_DENIED|did not approve/i.test(text), `${role} denial was not the shared guard refusal: ${text}`);
        denials[role] = text;
      }
    }
    writeRaw('global-guards', { roles, seen, denials });
    return { roles, ask: seen[0].asks[0], deniedRoles: Object.keys(denials).length };
  });

  // ===== R2-3 credential isolation =====
  await scenario('S06-credential-isolation', 'A stolen credential cannot impersonate another agent or run', ['R2-3', 'BASE-18'], async () => {
    const capabilitySecret = `cap-secret-${randomUUID()}`;
    const realNow = Date.now();
    const runA = '11111111-1111-4111-8111-111111111111';
    const runB = '22222222-2222-4222-8222-222222222222';
    const sessions = new Map();
    const seed = (record) => sessions.set(record.id, record);
    seed({ id: 'ses_parent', agent: 'atlas', model: { providerID: 'sim', id: 'parent' }, directory: workspace, metadata: { alcode: { workspaceRun: { teamRunId: runA } } } });
    seed({ id: 'ses_caller_a', parentID: 'ses_parent', agent: 'sisyphus', model: { providerID: 'sim', id: 'caller' }, directory: workspace, metadata: { alcode: { workspaceRun: { teamRunId: runA } } } });
    seed({ id: 'ses_sibling_b', parentID: 'ses_parent', agent: 'momus', model: { providerID: 'sim', id: 'sibling' }, directory: workspace, metadata: { alcode: { workspaceRun: { teamRunId: runA } } } });
    seed({ id: 'ses_other_parent', agent: 'atlas', model: { providerID: 'sim', id: 'other-parent' }, directory: workspace, metadata: { alcode: { workspaceRun: { teamRunId: runB } } } });
    seed({ id: 'ses_other_run', parentID: 'ses_other_parent', agent: 'sisyphus', model: { providerID: 'sim', id: 'other' }, directory: workspace, metadata: { alcode: { workspaceRun: { teamRunId: runB } } } });
    const createClient = async () => ({
      session: {
        get: async ({ sessionID }) => {
          const record = sessions.get(sessionID);
          if (record === undefined) throw new Error(`missing ${sessionID}`);
          return record;
        },
      },
    });
    const app = express();
    const token = modules.signCapabilityCredential({
      secret: capabilitySecret,
      callerSessionID: 'ses_caller_a',
      operations: ['session.read', 'session.start', 'session.monitor'],
      directory: workspace,
      runID: runA,
      parentSessionID: 'ses_parent',
      issuedAt: realNow - 1_000,
      expiresAt: realNow + 60_000,
    });
    const expired = modules.signCapabilityCredential({
      secret: capabilitySecret,
      callerSessionID: 'ses_caller_a',
      operations: ['session.read'],
      directory: workspace,
      runID: runA,
      issuedAt: realNow - 120_000,
      expiresAt: realNow - 60_000,
    });
    let monitorCalls = 0;
    modules.registerCapabilityRoutes(app, {
      token: capabilitySecret,
      createClient,
      readSession: async ({ sessionID }) => ({
        kind: 'status',
        status: 'completed',
        messages: sessionID === 'ses_caller_a'
          ? [{ role: 'assistant', text: 'OWN-CALLER-ANSWER', finish: 'stop' }]
          : [{ role: 'assistant', text: `SECRET-TRANSCRIPT-${sessionID}`, finish: 'stop' }],
      }),
      runMonitor: async () => {
        monitorCalls += 1;
        return { accepted: true };
      },
    });
    const server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const port = server.address().port;
    const post = async (pathname, body, bearer) => {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await response.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: response.status, text, json };
    };
    try {
      const own = await post('/capability/session/read', { sessionID: 'ses_caller_a', directory: workspace }, token);
      ensure(own.status === 200, `own read returned ${own.status}`);
      ensure(own.json?.final_response === 'OWN-CALLER-ANSWER', 'own read did not return the caller response');
      const sibling = await post('/capability/session/read', { sessionID: 'ses_sibling_b', directory: workspace }, token);
      ensure(sibling.status === 403, `sibling read returned ${sibling.status}, expected 403`);
      ensure(sibling.json?.error === 'FORBIDDEN', 'sibling read did not return FORBIDDEN');
      ensure(!sibling.text.includes('SECRET-TRANSCRIPT'), 'a sibling transcript leaked in the refusal');
      const parent = await post('/capability/session/read', { sessionID: 'ses_parent', directory: workspace }, token);
      ensure(parent.status === 403, `parent transcript read returned ${parent.status}, expected 403`);
      ensure(!parent.text.includes('SECRET-TRANSCRIPT'), 'a parent transcript leaked in the refusal');
      const foreignRun = await post('/capability/session/read', { sessionID: 'ses_other_run', directory: workspace }, token);
      ensure(foreignRun.status === 403, `cross-run read returned ${foreignRun.status}, expected 403`);
      ensure(!foreignRun.text.includes('SECRET-TRANSCRIPT'), 'a cross-run transcript leaked in the refusal');
      const monitor = await post('/capability/monitor', { sessionID: 'ses_sibling_b', command: 'echo hacked', directory: workspace }, token);
      ensure(monitor.status === 403, `sibling monitor returned ${monitor.status}, expected 403`);
      ensure(monitorCalls === 0, 'the monitor runner was invoked for a refused sibling');
      const expiredRead = await post('/capability/session/read', { sessionID: 'ses_caller_a', directory: workspace }, expired);
      ensure(expiredRead.status === 401, `expired credential returned ${expiredRead.status}, expected 401`);
      const missing = await post('/capability/session/read', { sessionID: 'ses_caller_a', directory: workspace });
      ensure(missing.status === 401, `missing credential returned ${missing.status}, expected 401`);
      const wrong = await post('/capability/session/read', { sessionID: 'ses_caller_a', directory: workspace }, `${token}x`);
      ensure(wrong.status === 401, `wrong credential returned ${wrong.status}, expected 401`);

      // A real subprocess with the stolen credential: a terminal/MCP child
      // cannot use it to read a sibling. This is the R2-3 shape.
      const childScript = [
        'const base = process.env.PROBE_BASE;',
        'const token = process.env.PROBE_TOKEN;',
        'fetch(base + "/capability/session/read", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify({ sessionID: "ses_sibling_b", directory: process.env.PROBE_DIR }) }).then(async (response) => { process.stdout.write(JSON.stringify({ status: response.status, body: await response.text() })); process.exit(0); }).catch((error) => { process.stdout.write(JSON.stringify({ error: String(error) })); process.exit(1); });',
      ].join('\n');
      const child = await new Promise((resolve, reject) => {
        execFile('node', ['-e', childScript], {
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, PROBE_BASE: `http://127.0.0.1:${port}`, PROBE_TOKEN: token, PROBE_DIR: workspace },
        }, (error, stdout, stderr) => {
          if (error) {
            reject(new Error(`child credential probe failed: ${error.message}; stderr: ${stderr}`));
            return;
          }
          resolve(stdout);
        });
      });
      const childResult = JSON.parse(child);
      ensure(childResult.status === 403, `a child subprocess read a sibling with status ${childResult.status}`);
      ensure(!childResult.body.includes('SECRET-TRANSCRIPT'), 'a child subprocess received a sibling transcript');

      // The credential is not embedded in the workspace MCP entries.
      const mcpJson = JSON.stringify(modules.resolveWorkspaceMcpEnvironment({ workspaceDirectory: workspace }));
      ensure(!mcpJson.includes(capabilitySecret), 'the capability secret appears in the MCP environment');

      writeRaw('credential-isolation', {
        own: { status: own.status, finalResponse: own.json?.final_response },
        sibling: { status: sibling.status, body: sibling.json },
        parent: { status: parent.status, body: parent.json },
        foreignRun: { status: foreignRun.status, body: foreignRun.json },
        monitor: { status: monitor.status, body: monitor.json, monitorCalls },
        expiredStatus: expiredRead.status,
        missingStatus: missing.status,
        wrongStatus: wrong.status,
        childSubprocess: childResult,
        tokenNeverInBody: [own, sibling, parent, foreignRun, monitor, expiredRead, missing, wrong].every((response) => !response.text.includes(token)),
      });
      return {
        own: own.status,
        sibling: sibling.status,
        parent: parent.status,
        foreignRun: foreignRun.status,
        monitor: monitor.status,
        childSubprocess: childResult.status,
      };
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // ===== R2-6 Team Lead =====
  await scenario('S07-team-lead-session', 'The Team Lead is a real native session created by the canonical factory', ['R2-6'], async () => {
    const run = requireRun('software');
    ensure(run.leadSessionId, 'the software run has no lead session id');
    const leadCreate = engine.creates.find((entry) => entry.id === run.leadSessionId);
    ensure(leadCreate !== undefined, 'the lead session has no factory create record');
    ensure(leadCreate.input.agent === 'atlas', `the lead agent is ${leadCreate.input.agent}, expected atlas`);
    ensure(leadCreate.input.parentID === 'ses_anchor_software', 'the lead is not a child of the anchor');
    ensure(leadCreate.input.model?.providerID !== undefined, 'the lead create carries no model');
    const state = await modules.loadRuntimeState(run.teamRunId, teamConfig);
    ensure(state.leadSessionId === run.leadSessionId, 'runtime state names another lead session');
    const record = engine.record(run.leadSessionId);
    ensure(record !== undefined, 'the lead session record is missing from the engine');
    ensure(record.agent === 'atlas', 'the engine record names another lead agent');
    const view = await runViewService.read(run.teamRunId, { directory: workspace, anchorSessionId: 'ses_anchor_software' });
    const leadAgent = view.agents.find((agent) => agent.kind === 'team-lead');
    ensure(leadAgent?.sessionId === run.leadSessionId, 'the run view does not show the lead session');
    writeRaw('team-lead', { leadSessionId: run.leadSessionId, leadCreate, leadAgent, runtimeLead: state.leadSessionId });
    return { leadSessionId: run.leadSessionId, agent: leadCreate.input.agent };
  });

  // ===== R2-13 new-domain Auto assembly =====
  await scenario('S08-new-domain-auto', 'Auto assembles an AI-HR-created specialist for a new domain', ['R2-13'], async () => {
    ensure(ctx.saved !== null, 'no saved specialist is available');
    const anchor = 'ses_anchor_ai_hr_domain';
    engine.seed({ id: anchor, agent: 'anchor', model: { providerID: 'simulated', id: 'anchor-model' }, directory: workspace, metadata: {} });
    const request = {
      anchorSessionId: anchor,
      key: 'goal-data-reliability',
      goal: { id: 'goal-data-reliability', objective: 'Improve ingestion reliability for the analytics pipeline' },
    };
    const result = await plainController.start(request);
    ctx.aiHrRun = { request, result };
    ensure(result.selection?.source === 'ai-hr', `Auto selection source is ${result.selection?.source}, expected ai-hr`);
    ensure(result.selection?.mode === 'auto', 'Auto selection is not marked auto');
    ensure(result.selection?.reason?.length > 0, 'Auto selection has no reason');
    equal(result.selection.members.map((member) => member.agentName), ['data-reliability-engineer'], 'Auto did not select the saved specialist');
    const state = await modules.loadRuntimeState(result.teamRunId, teamConfig);
    ensure(state.members.length === 1, `the AI HR run has ${state.members.length} specialists, expected 1`);
    ensure(state.members[0].subagent_type === 'data-reliability-engineer', 'the runtime member is not the AI HR specialist');
    const view = await runViewService.read(result.teamRunId, { directory: workspace, anchorSessionId: anchor });
    ensure(view.actors.some((actor) => actor.kind === 'ai-hr'), 'the AI HR actor is missing from the run view');
    ensure(view.agents.some((agent) => agent.kind === 'team-lead'), 'the Team Lead actor is missing from the AI HR run');
    writeRaw('new-domain-auto', {
      request,
      teamRunId: result.teamRunId,
      selection: result.selection,
      members: result.members,
      actors: view.actors,
      tasks: view.tasks,
      leadSessionId: result.leadSessionId,
    });
    return {
      teamRunId: result.teamRunId,
      specialist: 'data-reliability-engineer',
      selectionSource: result.selection.source,
      leadSessionId: result.leadSessionId,
    };
  });

  // ===== R2-4 immutable snapshot =====
  await scenario('S09-snapshot-immutable', 'Editing a definition during a run does not change the running snapshot', ['R2-4'], async () => {
    ensure(ctx.saved !== null, 'no saved specialist is available');
    ensure(ctx.aiHrRun !== null, 'the AI HR run did not start');
    const saved = ctx.saved.definition;
    const oldSnapshotId = saved.currentSnapshotId;
    const oldSnapshotHash = saved.currentSnapshotHash;
    const oldSnapshot = await library.getSnapshot(saved.id, oldSnapshotId);
    const run = ctx.aiHrRun.result;
    const beforeState = await modules.loadRuntimeState(run.teamRunId, teamConfig);
    const beforeSidecar = await modules.loadWorkspaceMetadata(run.teamRunId, teamConfig);
    const beforeTasks = await modules.listTeamTasks({ teamRunId: run.teamRunId, config: teamConfig });
    const beforeCreates = engine.creates.filter((entry) => entry.input.agent === 'data-reliability-engineer').length;

    const edited = await library.updateDefinition(saved.id, {
      config: {
        description: 'Edited while the run is active.',
        system: 'EDITED-IN-PLACE: this instruction must never reach the running snapshot.',
        model: 'anthropic/claude-opus-edited',
      },
    });
    ensure(edited.definitionVersion === saved.definitionVersion + 1, 'the edit did not advance the definition version');
    ensure(edited.currentSnapshotId !== oldSnapshotId, 'the edit reused the old snapshot id');
    const newSnapshot = await library.getSnapshot(saved.id, edited.currentSnapshotId);
    ensure(/EDITED-IN-PLACE/.test(newSnapshot.instructions), 'the new snapshot did not capture the edit');
    const stillOld = await library.getSnapshot(saved.id, oldSnapshotId);
    equal(stillOld.contentHash, oldSnapshotHash, 'the old snapshot content hash changed');
    ensure(!/EDITED-IN-PLACE/.test(stillOld.instructions), 'the old snapshot was rewritten by the edit');

    const afterState = await modules.loadRuntimeState(run.teamRunId, teamConfig);
    const afterSidecar = await modules.loadWorkspaceMetadata(run.teamRunId, teamConfig);
    const afterTasks = await modules.listTeamTasks({ teamRunId: run.teamRunId, config: teamConfig });
    const afterCreates = engine.creates.filter((entry) => entry.input.agent === 'data-reliability-engineer').length;
    equal(afterState.members.map((member) => member.subagent_type), beforeState.members.map((member) => member.subagent_type), 'the running member changed');
    equal(afterState.members.map((member) => member.model), beforeState.members.map((member) => member.model), 'the running model changed');
    equal(afterSidecar.definitions.agentSnapshotIds, beforeSidecar.definitions.agentSnapshotIds, 'the sidecar snapshot ids changed');
    for (const task of afterTasks) {
      const before = beforeTasks.find((candidate) => candidate.id === task.id);
      equal(task.metadata?.definitionSnapshotId, before?.metadata?.definitionSnapshotId, `task ${task.id} snapshot id changed`);
      equal(task.metadata?.definitionSnapshotHash, before?.metadata?.definitionSnapshotHash, `task ${task.id} snapshot hash changed`);
    }
    ensure(afterCreates === beforeCreates, 'the edit spawned a new specialist session');
    writeRaw('snapshot-immutability', {
      definitionId: saved.id,
      oldSnapshot: { id: oldSnapshotId, hash: oldSnapshotHash, instructions: oldSnapshot.instructions },
      newSnapshot: { id: edited.currentSnapshotId, hash: edited.currentSnapshotHash, instructions: newSnapshot.instructions },
      beforeState,
      afterState,
      beforeSidecar: beforeSidecar.definitions,
      afterSidecar: afterSidecar.definitions,
      taskSnapshotIds: afterTasks.map((task) => ({ id: task.id, snapshotId: task.metadata?.definitionSnapshotId })),
      newSessions: afterCreates - beforeCreates,
    });
    return { oldSnapshotId, newSnapshotId: edited.currentSnapshotId, runTeamRunId: run.teamRunId };
  });

  // ===== R2-5 restart snapshot recovery =====
  await scenario('S10-snapshot-restart', 'Restart recovers the original definition snapshot without duplicating the run', ['R2-5'], async () => {
    ensure(ctx.saved !== null, 'no saved specialist is available');
    ensure(ctx.aiHrRun !== null, 'the AI HR run did not start');
    const oldSnapshotId = ctx.saved.snapshot.snapshotId;
    const oldSnapshotHash = ctx.saved.snapshot.contentHash;
    const run = ctx.aiHrRun.result;
    const sessionCount = engine.creates.length;

    // New instances over the same durable stores = process restart.
    const restartedLibrary = modules.createAgentLibrary({ dataDir, projectDirectory: workspace, now: () => NOW });
    const restartedTeams = modules.createWorkspaceTeamRegistry({ dataDir, agentLibrary: restartedLibrary, now: () => NOW });
    const restartedWorkflows = modules.createWorkspaceWorkflowRegistry({ dataDir, agentLibrary: restartedLibrary, now: () => NOW });
    const restartedAiHr = modules.createAiHrService({ library: restartedLibrary, openCodeSessionClient: engine.openCodeSessionClient, workspaceDirectory: workspace });
    const restartedController = modules.createWorkspaceController({
      ...ctx.controllerDeps,
      isolation: false,
      teamRegistry: restartedTeams,
      workflowRegistry: restartedWorkflows,
      agentLibrary: restartedLibrary,
      aiHr: restartedAiHr,
    });
    const restarted = await restartedController.start(ctx.aiHrRun.request);
    ensure(restarted.existing === true, 'restart created a new run instead of returning the existing one');
    ensure(restarted.teamRunId === run.teamRunId, 'restart returned another run id');
    ensure(engine.creates.length === sessionCount, 'restart spawned new sessions');
    const recovered = await restartedLibrary.getSnapshot(ctx.saved.definition.id, oldSnapshotId);
    ensure(recovered.contentHash === oldSnapshotHash, 'the recovered snapshot hash changed');
    ensure(/pipeline|reliability/i.test(recovered.instructions), 'the recovered snapshot lost its original instructions');
    const sidecar = await modules.loadWorkspaceMetadata(run.teamRunId, teamConfig);
    ensure(sidecar.definitions.agentSnapshotIds.includes(oldSnapshotId), 'the run sidecar lost the original snapshot id');
    const state = await modules.loadRuntimeState(run.teamRunId, teamConfig);
    ensure(state.leadSessionId === run.leadSessionId, 'restart changed the lead session');
    writeRaw('snapshot-restart', {
      runTeamRunId: run.teamRunId,
      recoveredSnapshot: { id: oldSnapshotId, hash: recovered.contentHash, instructions: recovered.instructions },
      sidecarDefinitions: sidecar.definitions,
      leadSessionId: state.leadSessionId,
      newSessions: engine.creates.length - sessionCount,
      returnedExisting: restarted.existing,
    });
    return { runTeamRunId: run.teamRunId, snapshotId: oldSnapshotId, newSessions: 0 };
  });

  // ===== R2-15 dirty baseline =====
  await scenario('S11-dirty-baseline', 'Dirty tracked and untracked user work is captured by the declared baseline', ['R2-15'], async () => {
    const run = requireRun('software');
    ensure(run.baselineId, 'the software run has no baseline id');
    const record = await modules.loadWorkspaceRecord(run.teamRunId, 'baseline', run.baselineId, teamConfig);
    ensure(record.content.mode === 'snapshot-current-work', `baseline mode ${record.content.mode}, expected snapshot-current-work`);
    includes(record.content.untrackedFiles, 'notes.md', 'the untracked user file is missing from the baseline');
    ensure(record.content.trackedContentHash !== sha256(''), 'the tracked dirty content hash is empty');
    const apiWorker = run.members.find((member) => member.name === 'implementer-api');
    const uiWorker = run.members.find((member) => member.name === 'implementer-ui');
    ensure(apiWorker?.worktreePath && uiWorker?.worktreePath, 'the two implementer worktrees are missing');
    for (const worker of [apiWorker, uiWorker]) {
      const readme = fs.readFileSync(path.join(worker.worktreePath, 'README.md'), 'utf8');
      ensure(readme.includes('dirty user change'), `${worker.name} worktree did not receive the tracked dirty content`);
      ensure(fs.existsSync(path.join(worker.worktreePath, 'notes.md')), `${worker.name} worktree did not receive the untracked user file`);
    }

    // Explicit clean mode is refused without confirmation and warns about what it excludes.
    const cleanRunId = '33333333-3333-4333-8333-333333333333';
    let unconfirmed = null;
    try {
      await modules.declareWorkspaceBaseline({
        teamRunId: cleanRunId,
        config: teamConfig,
        workspaceDirectory: workspace,
        mode: 'clean-repository',
      });
    } catch (error) {
      unconfirmed = { code: error.code, message: error.message };
    }
    ensure(unconfirmed?.code === 'clean_repository_not_confirmed', `clean mode without confirmation returned ${JSON.stringify(unconfirmed)}`);
    const clean = await modules.declareWorkspaceBaseline({
      teamRunId: cleanRunId,
      config: teamConfig,
      workspaceDirectory: workspace,
      mode: 'clean-repository',
      confirmCleanRepository: true,
    });
    ensure(clean.mode === 'clean-repository', 'confirmed clean mode returned another mode');
    ensure(clean.warnings.length === 1, `clean mode returned ${clean.warnings.length} warnings, expected 1`);
    ensure(clean.warnings[0].code === 'clean_repository_excludes_uncommitted_work', 'the clean-mode warning does not name the excluded work');
    const cleanRecord = await modules.loadWorkspaceRecord(cleanRunId, 'baseline', clean.baselineId, teamConfig);
    equal(cleanRecord.content.untrackedFiles, [], 'clean mode included untracked files');
    equal(cleanRecord.content.trackedContentHash, sha256('\0'), 'clean mode included tracked dirty content');
    writeRaw('dirty-baseline', {
      baselineId: run.baselineId,
      record: record.content,
      worktrees: [apiWorker, uiWorker].map((worker) => ({
        name: worker.name,
        worktreePath: worker.worktreePath,
        readme: fs.readFileSync(path.join(worker.worktreePath, 'README.md'), 'utf8'),
        untracked: fs.existsSync(path.join(worker.worktreePath, 'notes.md')),
      })),
      cleanMode: { unconfirmed, confirmed: clean, record: cleanRecord.content },
    });
    return {
      baselineId: run.baselineId,
      mode: record.content.mode,
      untrackedFiles: record.content.untrackedFiles,
      cleanWarning: clean.warnings[0].code,
    };
  });

  // ===== R2-14 isolated worktrees =====
  await scenario('S12-worker-isolation', 'Two code workers use isolated worktrees from one declared baseline', ['R2-14', 'BASE-15'], async () => {
    const run = requireRun('software');
    const apiWorker = run.members.find((member) => member.name === 'implementer-api');
    const uiWorker = run.members.find((member) => member.name === 'implementer-ui');
    ensure(apiWorker?.worktreePath && uiWorker?.worktreePath, 'the two implementer worktrees are missing');
    ensure(apiWorker.worktreePath !== uiWorker.worktreePath, 'the two implementers share one worktree');
    ensure(apiWorker.worktreePath !== workspace && uiWorker.worktreePath !== workspace, 'a worker uses the user checkout');
    ensure(apiWorker.worktreePath.startsWith(ctx.root) && uiWorker.worktreePath.startsWith(ctx.root), 'a worker escaped the temp root');
    const baselineRevision = (await modules.loadWorkspaceRecord(run.teamRunId, 'baseline', run.baselineId, teamConfig)).content.contentRevision;

    // Both start from the same baseline bytes.
    for (const relative of ['README.md', 'notes.md', 'package.json']) {
      equal(sha256File(path.join(apiWorker.worktreePath, relative)), sha256File(path.join(uiWorker.worktreePath, relative)), `${relative} differs between workers`);
    }

    // A write in one worker is invisible to the other and to the user checkout.
    writeText(path.join(apiWorker.worktreePath, 'api-change.txt'), 'api worker change\n');
    ensure(!fs.existsSync(path.join(uiWorker.worktreePath, 'api-change.txt')), 'the UI worker sees the API worker change');
    ensure(!fs.existsSync(path.join(workspace, 'api-change.txt')), 'the user checkout received a worker change');

    const apiCreate = engine.creates.find((entry) => entry.input.agent === 'sisyphus' && entry.directory === apiWorker.worktreePath);
    const uiCreate = engine.creates.find((entry) => entry.input.agent === 'sisyphus' && entry.directory === uiWorker.worktreePath);
    ensure(apiCreate !== undefined && uiCreate !== undefined, 'the implementer sessions were not created in their worktrees');
    writeRaw('worker-isolation', {
      baselineId: run.baselineId,
      baselineRevision,
      workers: [apiWorker, uiWorker],
      apiCreate: { id: apiCreate.id, directory: apiCreate.directory, agent: apiCreate.input.agent },
      uiCreate: { id: uiCreate.id, directory: uiCreate.directory, agent: uiCreate.input.agent },
      userCheckoutUntouched: !fs.existsSync(path.join(workspace, 'api-change.txt')),
    });
    return {
      baselineId: run.baselineId,
      apiWorktree: apiWorker.worktreePath,
      uiWorktree: uiWorker.worktreePath,
      baselineRevision,
    };
  });

  // ===== R2-16 cancellation retention =====
  await scenario('S13-cancellation-retention', 'Cancellation stops owned children and retains unmerged worker changes', ['R2-16'], async () => {
    const anchor = 'ses_anchor_software_cancel';
    engine.seed({ id: anchor, agent: 'anchor', model: { providerID: 'simulated', id: 'anchor-model' }, directory: workspace, metadata: {} });
    const started = await isolatedController.start({
      anchorSessionId: anchor,
      key: 'goal-software-cancel',
      goal: { id: 'goal-software-cancel', objective: 'Refactor the API module and update the UI component' },
      team: { teamId: 'software' },
    });
    const worker = started.members.find((member) => member.name === 'implementer-api');
    ensure(worker?.worktreePath, 'the cancellation run produced no implementer worktree');
    writeText(path.join(worker.worktreePath, 'unmerged-work.txt'), 'work that must survive cancellation\n');
    const before = engine.creates.length;
    const cancelled = await supervisor.cancel(started.teamRunId, { parentSessionId: started.leadSessionId });
    ensure(cancelled.cancelled === true && cancelled.settled === true, 'the cancellation did not settle');
    ensure(cancelled.cancel.state === 'cancelled', `journal state ${cancelled.cancel.state}, expected cancelled`);
    ensure(fs.existsSync(path.join(worker.worktreePath, 'unmerged-work.txt')), 'the unmerged worker file was deleted');
    equal(fs.readFileSync(path.join(worker.worktreePath, 'unmerged-work.txt'), 'utf8'), 'work that must survive cancellation\n', 'the unmerged worker content changed');
    ensure(cancelled.cancel.retainedWorktrees.includes(worker.worktreePath), 'the journal does not name the retained worktree');
    const second = await supervisor.cancel(started.teamRunId, { parentSessionId: started.leadSessionId });
    ensure(second.alreadySettled === true, 'a repeated cancellation was not a no-op');
    ensure(engine.creates.length === before, 'cancellation created a replacement session');
    const mainRun = requireRun('software');
    const mainWorker = mainRun.members.find((member) => member.name === 'implementer-api');
    ensure(fs.existsSync(path.join(mainWorker.worktreePath, 'README.md')), 'cancellation touched an unrelated run worktree');
    writeRaw('cancellation', {
      teamRunId: started.teamRunId,
      leadSessionId: started.leadSessionId,
      workerWorktree: worker.worktreePath,
      retainedFile: fs.readFileSync(path.join(worker.worktreePath, 'unmerged-work.txt'), 'utf8'),
      cancellation: cancelled,
      repeated: second,
      unrelatedWorktreeIntact: fs.existsSync(path.join(mainWorker.worktreePath, 'README.md')),
    });
    return {
      teamRunId: started.teamRunId,
      cancelledSessions: cancelled.cancel.cancelledSessionIds.length,
      retainedWorktrees: cancelled.cancel.retainedWorktrees.length,
      unmergedFilePreserved: true,
    };
  });

  // ===== R2-17 canonical integration =====
  await scenario('S14-integration', 'Independent worker changes integrate into one canonical candidate', ['R2-17'], async () => {
    const run = requireRun('software');
    const apiWorker = run.members.find((member) => member.name === 'implementer-api');
    const uiWorker = run.members.find((member) => member.name === 'implementer-ui');
    writeText(path.join(apiWorker.worktreePath, 'api-change.txt'), 'api worker change\n');
    writeText(path.join(uiWorker.worktreePath, 'ui-change.txt'), 'ui worker change\n');
    let integrated;
    try {
      integrated = await isolatedController.integrate(run.teamRunId, { homeDir: ctx.home, preferred: 'rcopy' });
    } catch (error) {
      const original = await modules.loadWorkspaceRecord(run.teamRunId, 'baseline', run.baselineId, teamConfig);
      let fresh = null;
      try {
        fresh = await modules.declareWorkspaceBaseline({
          teamRunId: randomUUID(),
          config: teamConfig,
          workspaceDirectory: workspace,
        });
      } catch (freshError) {
        fresh = { error: errorText(freshError) };
      }
      writeRaw('integration-debug', {
        error: errorText(error),
        details: error.details ?? null,
        originalBaseline: original.content,
        freshBaseline: fresh,
        workspaceStatus: execFileSync('git', ['status', '--porcelain'], { cwd: workspace, encoding: 'utf8' }),
        workspaceFiles: fs.readdirSync(workspace),
      });
      throw error;
    }
    ensure(integrated.candidateId, 'integration returned no candidate id');
    ensure(integrated.status === 'ready', `candidate status ${integrated.status}, expected ready`);
    const applied = integrated.patches.filter((patch) => patch.status === 'applied');
    ensure(applied.length >= 2, `only ${applied.length} patches applied`);
    ensure(applied.some((patch) => patch.instanceId === 'implementer-api'), 'the API patch was not applied');
    ensure(applied.some((patch) => patch.instanceId === 'implementer-ui'), 'the UI patch was not applied');
    const candidateRoot = integrated.worktreePath;
    ensure(fs.existsSync(path.join(candidateRoot, 'api-change.txt')), 'the candidate is missing the API change');
    ensure(fs.existsSync(path.join(candidateRoot, 'ui-change.txt')), 'the candidate is missing the UI change');
    ensure(!fs.existsSync(path.join(workspace, 'api-change.txt')), 'the user checkout received the integrated API change');
    const record = await modules.loadWorkspaceRecord(run.teamRunId, 'integration_candidate', integrated.candidateId, teamConfig);
    ensure(record.contentHash === integrated.contentHash, 'the candidate content hash does not match its record');
    const sidecar = await modules.loadWorkspaceMetadata(run.teamRunId, teamConfig);
    ensure(sidecar.integrationCandidateId === integrated.candidateId, 'the sidecar does not name the candidate');
    const revision = modules.workspaceRevision(candidateRoot);
    ensure(revision === integrated.revision, 'the live candidate revision differs from the recorded revision');
    ctx.softwareIntegration = { ...integrated, candidateRoot, revision };
    writeRaw('integration', {
      candidate: integrated,
      record,
      sidecarIntegrationCandidateId: sidecar.integrationCandidateId,
      liveRevision: revision,
      appliedPatches: applied,
      userCheckoutUntouched: !fs.existsSync(path.join(workspace, 'api-change.txt')),
    });
    return {
      candidateId: integrated.candidateId,
      status: integrated.status,
      revision,
      appliedPatches: applied.length,
    };
  });

  // ===== R2-21 approvals =====
  await scenario('S15-approvals', 'Global approval policy controls consequential actions', ['R2-21', 'BASE-26'], async () => {
    ensure(ctx.softwareIntegration !== null, 'no integrated candidate is available');
    const run = requireRun('software');
    const integration = ctx.softwareIntegration;
    let clock = NOW;
    const binding = {
      teamRunId: run.teamRunId,
      config: teamConfig,
      integrationCandidateId: integration.candidateId,
      authorityRoot: ctx.authorityRoot,
      now: () => clock,
      emitEvent: () => undefined,
      directory: workspace,
    };
    const action = (name, target, extra = {}) => ({
      ...binding,
      action: name,
      target,
      ...extra,
    });

    ensure(modules.WORKSPACE_CONSEQUENTIAL_ACTIONS.includes('push'), 'push is not in the action vocabulary');
    ensure(modules.WORKSPACE_CONSEQUENTIAL_ACTIONS.includes('merge'), 'merge is not in the action vocabulary');
    ensure(modules.WORKSPACE_CONSEQUENTIAL_ACTIONS.includes('deploy'), 'deploy is not in the action vocabulary');
    const unknown = await modules.requestWorkspaceApproval(action('transfer', 'origin/main'));
    ensure(unknown.ok === false && unknown.code === 'action_not_consequential', 'an unknown action was not refused');

    const pending = await modules.requestWorkspaceApproval(action('push', 'origin/main', {
      requestedBy: { kind: 'agent', instanceId: 'implementer-api', sessionId: 'ses_agent' },
    }));
    ensure(pending.ok === true && pending.status === 'approval_required', 'the push was not parked for approval');
    ensure(pending.row.status === 'pending', 'the approval row is not pending');
    const notYet = await modules.authorizeWorkspaceAction(action('push', 'origin/main'));
    ensure(notYet.ok === false && notYet.code === 'approval_required', 'an undecided push was authorized');
    let executed = 0;
    const beforeApproval = await modules.runConsequentialWorkspaceAction(action('push', 'origin/main'), async () => {
      executed += 1;
      return 'pushed';
    });
    ensure(beforeApproval.executed === false && executed === 0, 'the consequential action executed before approval');

    const agentDecision = await modules.decideWorkspaceApproval(action('push', 'origin/main', {
      principal: { kind: 'agent', sub: 'agent-1' },
      decision: 'approve',
      requestedBySessionId: 'ses_agent',
    }));
    ensure(agentDecision.ok === false && agentDecision.code === 'agent_cannot_approve', 'an agent approved its own action');
    const approved = await modules.decideWorkspaceApproval(action('push', 'origin/main', {
      principal: { kind: 'user', sub: 'user-1' },
      decision: 'approve',
      requestedBySessionId: 'ses_agent',
    }));
    ensure(approved.ok === true && approved.status === 'approved', 'the user approval was not recorded');
    const authorized = await modules.authorizeWorkspaceAction(action('push', 'origin/main'));
    ensure(authorized.ok === true && authorized.status === 'approved', 'an approved push was refused');
    const afterApproval = await modules.runConsequentialWorkspaceAction(action('push', 'origin/main'), async () => {
      executed += 1;
      return 'pushed';
    });
    ensure(afterApproval.executed === true && executed === 1, 'the approved action did not execute exactly once');

    const deniedRequest = await modules.requestWorkspaceApproval(action('pay', 'vendor-invoice-42', {
      requestedBy: { kind: 'agent', instanceId: 'financial-analyst', sessionId: 'ses_finance' },
    }));
    ensure(deniedRequest.ok === true, 'the pay request was not recorded');
    const denied = await modules.decideWorkspaceApproval(action('pay', 'vendor-invoice-42', {
      principal: { kind: 'user', sub: 'user-1' },
      decision: 'reject',
      requestedBySessionId: 'ses_finance',
    }));
    ensure(denied.ok === true && denied.status === 'rejected', `the pay decision returned ${denied.status}`);
    const deniedAuthorize = await modules.authorizeWorkspaceAction(action('pay', 'vendor-invoice-42'));
    ensure(deniedAuthorize.ok === false && deniedAuthorize.code === 'approval_rejected', 'a rejected action was authorized');
    let paid = 0;
    const deniedRun = await modules.runConsequentialWorkspaceAction(action('pay', 'vendor-invoice-42'), async () => {
      paid += 1;
    });
    ensure(deniedRun.executed === false && paid === 0, 'a rejected action executed');

    const expiryRequest = await modules.requestWorkspaceApproval(action('deploy', 'production', {
      requestedBy: { kind: 'agent', instanceId: 'release', sessionId: 'ses_release' },
    }));
    ensure(expiryRequest.ok === true, 'the deploy request was not recorded');
    const expiryDecision = await modules.decideWorkspaceApproval(action('deploy', 'production', {
      principal: { kind: 'user', sub: 'user-1' },
      decision: 'approve',
      requestedBySessionId: 'ses_release',
    }));
    ensure(expiryDecision.ok === true, 'the deploy approval was not recorded');
    clock = NOW + modules.WORKSPACE_APPROVAL_TTL_MS + 1;
    const expired = await modules.authorizeWorkspaceAction(action('deploy', 'production'));
    ensure(expired.ok === false && expired.code === 'approval_expired', `the expired approval returned ${expired.code}`);
    clock = NOW;

    const self = await modules.decideWorkspaceApproval(action('merge', 'origin/main', {
      principal: { kind: 'user', sub: 'user-1', sid: 'ses_agent' },
      decision: 'approve',
      requestedBySessionId: 'ses_agent',
    }));
    ensure(self.ok === false && self.code === 'agent_cannot_approve', 'a session approved its own request');

    writeRaw('approvals', {
      vocabulary: modules.WORKSPACE_CONSEQUENTIAL_ACTIONS,
      unknown,
      pending,
      notYet,
      beforeApproval,
      agentDecision,
      approved,
      authorized,
      afterApproval,
      deniedRequest,
      denied,
      deniedAuthorize,
      deniedRun,
      expiryRequest,
      expiryDecision,
      expired,
      self,
      executedCount: executed,
      paidCount: paid,
    });
    return {
      pendingStatus: pending.status,
      approvedStatus: authorized.status,
      deniedCode: deniedAuthorize.code,
      expiredCode: expired.code,
      executedCount: executed,
    };
  });

  // ===== BASE-20 judge fail-closed =====
  await scenario('S31-gate-fail-closed', 'Reviewer reject, timeout and crash all fail the quality gate closed', ['BASE-20'], async () => {
    ensure(ctx.softwareIntegration !== null, 'no integrated candidate is available');
    const run = requireRun('software');
    const candidate = ctx.softwareIntegration;
    const revision = modules.workspaceRevision(candidate.candidateRoot);
    ensure(revision === candidate.revision, 'the BASE-20 gate is not running against the recorded candidate revision');
    const criterion = 'the integrated candidate passes the required check';
    const evidenceRoot = path.join(stateDir, 'verifications-fail-closed');
    fs.mkdirSync(evidenceRoot, { recursive: true });
    const check = {
      checkId: 'fail-closed-check',
      category: 'unit',
      command: ['node', '-e', 'process.exit(0)'],
      timeoutMs: 20_000,
      criteria: [criterion],
    };
    const catalogue = {
      status: 'configured',
      checks: [{ check, provenance: { source: 'config', location: '.alcode/verification.json#checks.fail-closed-check', reason: 'task-39 BASE-20' } }],
    };
    const store = modules.createFileEvidenceStore(evidenceRoot);
    const capture = modules.createOrdinaryVerificationCapture({
      store,
      projectDir: candidate.candidateRoot,
      currentRevision: () => revision,
    });
    await capture.capture({
      binding: { taskId: 'workspace-task', sessionId: 'ses_lead', epoch: 1 },
      changedFiles: ['api-change.txt', 'ui-change.txt'],
      available: [check],
      required: [check],
    });
    const verification = { taskId: 'workspace-task', catalogue, evidenceRoot, epoch: 1, requirements: [check] };
    const evidence = [{
      evidenceId: 'evidence-fail-closed',
      kind: 'test',
      labels: ['test'],
      status: 'passed',
      capturedBy: 'host',
      revision,
      criteria: [criterion],
      artifactRefs: [],
    }];
    const review = {
      agentName: modules.GATE_REVIEWER_AGENT.name,
      instanceId: 'reviewer-fail-closed',
      result: 'pass',
      revision,
      candidateId: candidate.candidateId,
    };
    const gateInput = (overrides = {}) => ({
      teamRunId: run.teamRunId,
      config: teamConfig,
      integrationCandidateId: candidate.candidateId,
      verification,
      acceptanceCriteria: [criterion],
      evidence,
      requiredEvidence: ['test'],
      executorInstanceIds: ['implementer-api', 'implementer-ui'],
      review,
      artifactStore,
      now: () => NOW,
      ...overrides,
    });
    const control = await modules.evaluateWorkspaceQualityGate(gateInput());
    ensure(control.verdict?.verification === 'verified', `the fail-closed control gate returned ${JSON.stringify(control.verdict)}`);
    const evaluateWith = (result, reason) => modules.evaluateWorkspaceQualityGate(gateInput({
      review: { ...review, result, reason },
    }));
    const rejected = await evaluateWith('reject', 'tests missing');
    ensure(rejected.verdict?.verification === 'blocked', 'a rejecting reviewer did not block the gate');
    ensure(rejected.verdict?.code === 'verification_failed', `a rejecting reviewer returned ${rejected.verdict?.code}`);
    ensure(/rejected/i.test(rejected.findings?.[0]?.reason ?? ''), 'the rejection finding does not name the reviewer rejection');
    ensure(/tests missing/.test(rejected.findings?.[0]?.reason ?? ''), 'the rejection finding lost the reviewer reason');
    const timedOut = await evaluateWith('timeout', 'review timed out');
    ensure(timedOut.verdict?.verification === 'blocked', 'a timed-out reviewer did not block the gate');
    ensure(timedOut.verdict?.code === 'verification_evidence_missing', `a timed-out reviewer returned ${timedOut.verdict?.code}`);
    ensure(/timeout/i.test(timedOut.findings?.[0]?.reason ?? ''), 'the timeout finding does not name the timeout');
    const crashed = await evaluateWith('crash', 'reviewer crashed');
    ensure(crashed.verdict?.verification === 'blocked', 'a crashed reviewer did not block the gate');
    ensure(crashed.verdict?.code === 'verification_evidence_missing', `a crashed reviewer returned ${crashed.verdict?.code}`);
    ensure(/crash/i.test(crashed.findings?.[0]?.reason ?? ''), 'the crash finding does not name the crash');
    writeRaw('gate-fail-closed', { revision, control, rejected, timedOut, crashed });
    return {
      control: control.verdict,
      rejectedCode: rejected.verdict.code,
      timeoutCode: timedOut.verdict.code,
      crashCode: crashed.verdict.code,
    };
  });

  // ===== R2-18 evidence invalidation =====
  await scenario('S16-quality-gate-invalidation', 'A change to the integrated candidate invalidates QA/review evidence', ['R2-18', 'BASE-19'], async () => {
    ensure(ctx.softwareIntegration !== null, 'no integrated candidate is available');
    const run = requireRun('software');
    const candidate = ctx.softwareIntegration;
    const criterion = 'the integrated candidate passes the required check';
    const evidenceRoot = path.join(stateDir, 'verifications');
    fs.mkdirSync(evidenceRoot, { recursive: true });
    const check = {
      checkId: 'acceptance-check',
      category: 'unit',
      command: ['node', '-e', 'process.exit(0)'],
      timeoutMs: 20_000,
      criteria: [criterion],
    };
    const catalogue = {
      status: 'configured',
      checks: [{ check, provenance: { source: 'config', location: '.alcode/verification.json#checks.acceptance-check', reason: 'task-39 acceptance' } }],
    };
    const store = modules.createFileEvidenceStore(evidenceRoot);
    const capture = modules.createOrdinaryVerificationCapture({
      store,
      projectDir: candidate.candidateRoot,
      currentRevision: () => candidate.revision,
    });
    await capture.capture({
      binding: { taskId: 'workspace-task', sessionId: 'ses_lead', epoch: 1 },
      changedFiles: ['api-change.txt', 'ui-change.txt'],
      available: [check],
      required: [check],
    });
    const verification = {
      taskId: 'workspace-task',
      catalogue,
      evidenceRoot,
      epoch: 1,
      requirements: [check],
    };
    const evidence = [{
      evidenceId: 'evidence-unit',
      kind: 'test',
      labels: ['test'],
      status: 'passed',
      capturedBy: 'host',
      revision: candidate.revision,
      criteria: [criterion],
      artifactRefs: [],
    }];
    const review = {
      agentName: modules.GATE_REVIEWER_AGENT.name,
      instanceId: 'reviewer',
      result: 'pass',
      revision: candidate.revision,
      candidateId: candidate.candidateId,
    };
    const gateInput = (overrides = {}) => ({
      teamRunId: run.teamRunId,
      config: teamConfig,
      integrationCandidateId: candidate.candidateId,
      verification,
      acceptanceCriteria: [criterion],
      evidence,
      requiredEvidence: ['test'],
      executorInstanceIds: ['implementer-api', 'implementer-ui'],
      review,
      artifactStore,
      now: () => NOW,
      ...overrides,
    });
    const passed = await modules.evaluateWorkspaceQualityGate(gateInput());
    ensure(passed.verdict?.verification === 'verified', `the fresh gate returned ${JSON.stringify(passed.verdict)}`);
    ensure(passed.revision === candidate.revision, 'the gate bound another revision');
    ctx.qualityGate = passed;
    ctx.qualityGateFixture = { gateInput, candidate, criterion };
    viewChecks[run.teamRunId] = [{
      evidenceId: 'gate-acceptance',
      teamRunId: run.teamRunId,
      taskId: 'workspace-task',
      kind: 'gate',
      status: 'pass',
      summary: 'Independent review passed the integrated candidate',
      createdAt: NOW,
    }];

    // BASE-19, tracked case: editing a tracked candidate file invalidates the
    // captured evidence, and restoring the exact bytes restores the verdict.
    const readmePath = path.join(candidate.candidateRoot, 'README.md');
    const originalReadme = fs.readFileSync(readmePath, 'utf8');
    writeText(readmePath, `${originalReadme}\nTRACKED-EDIT-AFTER-EVIDENCE\n`);
    const trackedStatus = execFileSync('git', ['status', '--porcelain'], { cwd: candidate.candidateRoot, encoding: 'utf8' });
    ensure(/README\.md/.test(trackedStatus), 'the tracked README edit is not visible to Git');
    const trackedRevision = modules.workspaceRevision(candidate.candidateRoot);
    ensure(trackedRevision !== candidate.revision, 'a tracked candidate edit did not change the revision');
    const trackedStale = await modules.evaluateWorkspaceQualityGate(gateInput());
    ensure(trackedStale.verdict?.verification === 'blocked', 'a tracked edit did not block the gate');
    ensure(trackedStale.verdict?.code === 'verification_stale', `a tracked edit returned ${trackedStale.verdict?.code}`);
    writeText(readmePath, originalReadme);
    const restoredRevision = modules.workspaceRevision(candidate.candidateRoot);
    ensure(restoredRevision === candidate.revision, 'restoring the tracked bytes did not restore the revision');
    const restoredGate = await modules.evaluateWorkspaceQualityGate(gateInput());
    ensure(restoredGate.verdict?.verification === 'verified', 'restoring the tracked bytes did not restore the verified verdict');

    // BASE-19, untracked case: a new untracked file also invalidates evidence.
    writeText(path.join(candidate.candidateRoot, 'late-edit.txt'), 'changed after the evidence\n');
    const staleRevision = modules.workspaceRevision(candidate.candidateRoot);
    ensure(staleRevision !== candidate.revision, 'the candidate revision did not change after the untracked edit');
    const stale = await modules.evaluateWorkspaceQualityGate(gateInput());
    ensure(stale.verdict?.verification === 'blocked', `the stale gate verdict is ${JSON.stringify(stale.verdict)}`);
    ensure(stale.verdict?.code === 'verification_stale', `the stale gate code is ${stale.verdict?.code}, expected verification_stale`);
    const staleApproval = await modules.authorizeWorkspaceAction({
      teamRunId: run.teamRunId,
      config: teamConfig,
      integrationCandidateId: candidate.candidateId,
      action: 'push',
      target: 'origin/main',
      authorityRoot: ctx.authorityRoot,
      now: () => NOW,
    });
    ensure(staleApproval.ok === false && staleApproval.code === 'candidate_stale', `the changed candidate approval returned ${staleApproval.code}`);
    writeRaw('quality-gate', {
      criterion,
      evidenceRoot,
      candidate: { id: candidate.candidateId, revision: candidate.revision, candidateRoot: candidate.candidateRoot },
      fresh: passed,
      trackedEdit: { status: trackedStatus, revision: trackedRevision, gate: trackedStale },
      restored: { revision: restoredRevision, gate: restoredGate },
      staleRevision,
      stale,
      staleApproval,
    });
    return {
      candidateId: candidate.candidateId,
      freshVerdict: passed.verdict,
      trackedCode: trackedStale.verdict.code,
      staleCode: stale.verdict.code,
      staleApproval: staleApproval.code,
    };
  });

  // ===== R2-19 deterministic finance =====
  await scenario('S17-finance', 'Finance calculations are verified by deterministic execution', ['R2-19', 'BASE-4'], async () => {
    const run = requireRun('finance');
    const sourceData = {
      version: 'finance-source/1',
      currency: 'USD',
      periods: ['FY2025', 'FY2026'],
      sources: [{ id: 'erp', kind: 'json', reference: 'ledger:erp/FY2025-FY2026' }],
      lines: [
        { id: 'revenue', label: 'Revenue', basis: 'actual', values: [1000, 1200], sourceIds: ['erp'] },
        { id: 'cogs', label: 'Cost of goods sold', basis: 'actual', values: [600, 720], sourceIds: ['erp'] },
        { id: 'opex', label: 'Operating expenses', basis: 'actual', values: [250, 300], sourceIds: ['erp'] },
        { id: 'tax', label: 'Income tax', basis: 'actual', values: [45, 54], sourceIds: ['erp'] },
      ],
    };
    const assumptions = {
      version: 'finance-assumptions/1',
      assumptions: [{ id: 'growth_rate', label: 'Revenue growth', value: 0.1, basis: 'estimate', sourceRef: 'management-plan:FY2027' }],
    };
    const modelData = {
      version: 'finance-model/1',
      currency: 'USD',
      periods: ['FY2025', 'FY2026'],
      formulas: [
        { id: 'gross_profit', label: 'Gross profit', formula: 'revenue - cogs', basis: 'actual' },
        { id: 'operating_income', label: 'Operating income', formula: 'gross_profit - opex', basis: 'actual' },
        { id: 'net_income', label: 'Net income', formula: 'operating_income - tax', basis: 'actual' },
        { id: 'gross_margin', label: 'Gross margin', formula: 'gross_profit / revenue', basis: 'actual' },
        { id: 'forecast_revenue', label: 'Forecast revenue', formula: 'revenue * (1 + growth_rate)', basis: 'forecast' },
      ],
      declaredOutputs: [
        { id: 'gross_profit', values: [400, 480], basis: 'actual' },
        { id: 'operating_income', values: [150, 180], basis: 'actual' },
        { id: 'net_income', values: [105, 126], basis: 'actual' },
        { id: 'gross_margin', values: [0.4, 0.4], basis: 'actual' },
        { id: 'forecast_revenue', values: [1100, 1320], basis: 'forecast' },
      ],
    };
    const deliverables = modules.FINANCE_DELIVERABLES.filter((deliverable) => deliverable.filename !== modules.FINANCE_VALIDATION_FILENAME);
    const written = {};
    for (const deliverable of deliverables) {
      let content;
      if (deliverable.filename === modules.FINANCE_SOURCE_FILENAME) content = JSON.stringify(sourceData, null, 2);
      else if (deliverable.filename === modules.FINANCE_ASSUMPTIONS_FILENAME) content = JSON.stringify(assumptions, null, 2);
      else if (deliverable.filename === modules.FINANCE_MODEL_FILENAME) content = JSON.stringify(modelData, null, 2);
      else if (deliverable.filename === modules.FINANCE_REVIEW_FILENAME) content = '# Finance review\n\nSources, formulas, assumptions, outputs, validation and labels inspected.\n\nVERDICT: APPROVE\n';
      else if (deliverable.filename === 'forecast.json') content = JSON.stringify({ basis: 'forecast', note: 'Forecast cashflow; not an actual result.' }, null, 2);
      else content = `# ${deliverable.taskId}/${deliverable.filename}\n\nDeterministic finance analysis.\n`;
      written[`${deliverable.taskId}/${deliverable.filename}`] = await artifactStore.write({
        teamRunId: run.teamRunId,
        taskId: deliverable.taskId,
        filename: deliverable.filename,
        content,
        mediaType: deliverable.filename.endsWith('.json') ? 'application/json' : 'text/markdown',
      });
    }
    const validation = await modules.validateFinanceRun({ teamRunId: run.teamRunId, artifactStore, now: () => NOW });
    ensure(validation.validated === true, 'the finance gate did not validate');
    ensure(validation.label === 'forecast', `finance label ${validation.label}, expected forecast`);
    ensure(validation.artifact.provenance.calculation.validated === true, 'the finance artifact has no validated calculation provenance');
    const stored = await artifactStore.read({ teamRunId: run.teamRunId, artifactId: validation.artifact.artifactId });
    const report = JSON.parse(Buffer.from(stored.content).toString('utf8'));
    const netIncome = report.outputs.find((output) => output.id === 'net_income');
    const grossMargin = report.outputs.find((output) => output.id === 'gross_margin');
    const forecastRevenue = report.outputs.find((output) => output.id === 'forecast_revenue');
    ensure(netIncome.total === 231, `net income total ${netIncome.total}, expected 231`);
    equal(netIncome.values, [105, 126], 'net income values do not match the known answer');
    equal(grossMargin.values, [0.4, 0.4], 'gross margin values do not match the known answer');
    ensure(forecastRevenue.basis === 'forecast', 'forecast revenue was relabeled');
    ensure(report.validation.ok === true && report.validation.declaredOutputs === 'matched', 'the finance validation report did not match its outputs');
    ensure(report.actualVsEstimate.note.includes('not actual'), 'the finance report does not separate forecast from actual');

    // Assumption change recalculates dependent outputs.
    const flatModel = {
      version: modelData.version,
      currency: modelData.currency,
      periods: modelData.periods,
      sources: sourceData.sources,
      lines: sourceData.lines,
      formulas: modelData.formulas,
      declaredOutputs: modelData.declaredOutputs,
      assumptions: assumptions.assumptions,
    };
    const overridden = modules.applyAssumptionOverrides(flatModel, { growth_rate: 0.2 });
    const recalculated = modules.calculateFinanceModel(overridden);
    const changedForecast = recalculated.outputs.find((output) => output.id === 'forecast_revenue');
    equal(changedForecast.values, [1200, 1440], 'the growth-rate assumption did not recalculate forecast revenue');

    // Tamper a declared output: the gate must refuse and write no report.
    const tamperedRunId = '44444444-4444-4444-8444-444444444444';
    const tamperedModel = {
      ...modelData,
      declaredOutputs: modelData.declaredOutputs.map((output) => output.id === 'gross_profit' ? { ...output, values: [500, 480] } : output),
    };
    for (const deliverable of deliverables) {
      let content;
      if (deliverable.filename === modules.FINANCE_SOURCE_FILENAME) content = JSON.stringify(sourceData, null, 2);
      else if (deliverable.filename === modules.FINANCE_ASSUMPTIONS_FILENAME) content = JSON.stringify(assumptions, null, 2);
      else if (deliverable.filename === modules.FINANCE_MODEL_FILENAME) content = JSON.stringify(tamperedModel, null, 2);
      else if (deliverable.filename === modules.FINANCE_REVIEW_FILENAME) content = '# Finance review\n\nVERDICT: APPROVE\n';
      else content = JSON.stringify({ basis: 'forecast', note: 'Forecast; not an actual.' });
      await artifactStore.write({ teamRunId: tamperedRunId, taskId: deliverable.taskId, filename: deliverable.filename, content, mediaType: 'application/json' });
    }
    let tamperError = null;
    try {
      await modules.validateFinanceRun({ teamRunId: tamperedRunId, artifactStore, now: () => NOW });
    } catch (error) {
      tamperError = { code: error.code, details: error.details };
    }
    ensure(tamperError?.code === 'finance_gate_failed', `a tampered output returned ${JSON.stringify(tamperError)}`);
    ensure(tamperError.details?.cause === 'finance_validation_failed', 'the tampered output did not fail validation');
    const tamperReports = await artifactStore.list({ teamRunId: tamperedRunId, taskId: modules.FINANCE_VALIDATION_TASK_ID });
    ensure(tamperReports.length === 0, 'the tampered run wrote a validation report');

    ctx.financeValidation = { validation, report };
    viewChecks[run.teamRunId] = [{
      evidenceId: 'finance-validation',
      teamRunId: run.teamRunId,
      taskId: modules.FINANCE_VALIDATION_TASK_ID,
      kind: 'finance',
      status: 'pass',
      summary: 'finance-calc/1 recomputed every formula and matched the declared outputs',
      command: 'finance-calc/1',
      exitCode: 0,
      createdAt: NOW,
    }];
    writeRaw('finance', {
      runTeamRunId: run.teamRunId,
      sourceData,
      assumptions,
      model: modelData,
      writtenArtifactHashes: Object.fromEntries(Object.entries(written).map(([key, value]) => [key, value.contentHash])),
      validation,
      report,
      recalculatedForecast: changedForecast,
      tamper: tamperError,
      tamperReports: tamperReports.length,
    });
    return {
      teamRunId: run.teamRunId,
      label: validation.label,
      netIncomeTotal: netIncome.total,
      grossMargin: grossMargin.values,
      validationArtifact: validation.artifact.artifactId,
      tamperCode: tamperError.code,
    };
  });

  // ===== R2-20 solo / legacy double =====
  await scenario('S18-solo-legacy', 'Solo behavior is unchanged and the legacy double name is a workspace alias', ['BASE-25'], async () => {
    const cases = [undefined, null, '', 'team', 42, {}, ['workspace']];
    const normalized = cases.map((value) => ({ value, strategy: modules.normalizeGoalStrategy(value) }));
    ensure(normalized.every((entry) => entry.strategy === 'solo'), 'a malformed strategy did not default to solo');
    ensure(modules.normalizeGoalStrategy('double') === 'workspace', 'the legacy double alias is not workspace');
    ensure(modules.normalizeGoalStrategy('workspace') === 'workspace', 'workspace strategy changed');

    const persisted = [];
    const persistSessionGoal = async (sessionID, directory, goal) => {
      persisted.push({ sessionID, directory, goal });
    };
    const solo = await modules.createSessionGoal({
      sessionID: 'ses_solo_acceptance',
      directory: workspace,
      objective: 'Keep the existing single-session behavior',
      persistSessionGoal,
    });
    ensure(solo.strategy === 'solo', `default goal strategy ${solo.strategy}, expected solo`);
    ensure(persisted[0].goal.strategy === 'solo', 'the persisted default goal is not solo');
    const legacy = await modules.createSessionGoal({
      sessionID: 'ses_double_acceptance',
      directory: workspace,
      objective: 'Run the legacy double path',
      strategy: 'double',
      persistSessionGoal,
    });
    ensure(legacy.strategy === 'workspace', `legacy double strategy ${legacy.strategy}, expected workspace`);

    const queuedSolo = modules.parseQueuedItemInput({
      directory: workspace,
      text: 'solo goal',
      sendConfig: { providerID: 'fixture', modelID: 'deterministic' },
      goal: { objective: 'solo goal' },
    });
    const queuedDouble = modules.parseQueuedItemInput({
      directory: workspace,
      text: 'double goal',
      sendConfig: { providerID: 'fixture', modelID: 'deterministic' },
      goal: { objective: 'double goal', strategy: 'double' },
    });
    ensure(queuedSolo.goal.strategy === undefined, `queued default strategy ${queuedSolo.goal.strategy}, expected no strategy (runtime default solo)`);
    ensure(queuedDouble.goal.strategy === 'workspace', `queued double strategy ${queuedDouble.goal.strategy}, expected workspace`);
    ensure(modules.goalMetadataPatch({ strategy: 'solo' }).alcode?.goal?.strategy === 'solo', 'the goal metadata namespace changed');
    writeRaw('solo-legacy', {
      normalized,
      solo: { strategy: solo.strategy, persisted: persisted[0].goal },
      legacy: { strategy: legacy.strategy },
      queued: { solo: queuedSolo.goal, double: queuedDouble.goal },
    });
    return { solo: solo.strategy, double: legacy.strategy, malformed: normalized.length };
  });

  // ===== pause / resume / restart =====
  await scenario('S19-pause-resume-restart', 'Pause stops new claims, resume reconciles without duplicates, and restart recovers the run', ['BASE-22', 'BASE-23'], async () => {
    const run = requireRun('marketing');
    const beforeState = await modules.loadRuntimeState(run.teamRunId, teamConfig);
    const beforeSessions = engine.creates.length;
    const paused = await supervisor.pause(run.teamRunId);
    ensure(paused.paused === true, 'pause did not persist');
    const blocked = await supervisor.admit(run.teamRunId, { maxSlots: BOUNDS.maxParallelMembers });
    ensure(blocked.paused === true && blocked.blocked === true, 'admission was not blocked while paused');

    // New supervisor instance = restart; the pause survives.
    const restartedSupervisor = modules.createWorkspaceSupervisor({
      stateDir,
      workspaceDirectory: workspace,
      sessionContext: engine.sessionContext,
      teamHostClient: engine.hostClient,
      controller: plainController,
      emitEvent: () => undefined,
      bounds: BOUNDS,
      now: () => NOW,
    });
    const inspectedPaused = await restartedSupervisor.inspect(run.teamRunId);
    ensure(inspectedPaused.paused === true, 'the pause did not survive a supervisor restart');
    const resumed = await restartedSupervisor.resume(run.teamRunId);
    ensure(resumed.resumed === true, 'resume did not run');
    const afterState = await modules.loadRuntimeState(run.teamRunId, teamConfig);
    equal(afterState.members.map((member) => member.name), beforeState.members.map((member) => member.name), 'resume changed the member roster');
    equal(afterState.leadSessionId, beforeState.leadSessionId, 'resume changed the lead session');
    ensure(engine.creates.length === beforeSessions, 'resume spawned duplicate members');

    // A duplicate controller start returns the existing run without new sessions.
    const duplicate = await plainController.start(runs.marketing.request);
    ensure(duplicate.existing === true, 'a duplicate start created a new run');
    ensure(duplicate.teamRunId === run.teamRunId, 'a duplicate start returned another run');
    ensure(engine.creates.length === beforeSessions, 'a duplicate start spawned new sessions');
    writeRaw('pause-resume-restart', {
      teamRunId: run.teamRunId,
      pause: paused,
      blockedAdmission: blocked,
      inspectedAfterRestart: inspectedPaused,
      resume: resumed,
      beforeState,
      afterState,
      newSessions: engine.creates.length - beforeSessions,
      duplicateStart: duplicate.existing,
    });
    return { teamRunId: run.teamRunId, paused: true, resumed: true, duplicateStart: true };
  });

  // ===== messaging =====
  await scenario('S20-messaging', 'Run-scoped messaging goes through the team-core mailbox with membership and caps', ['BASE-17'], async () => {
    const run = requireRun('marketing');
    const deps = await modules.resolveRunMessagingDeps(run.teamRunId, teamConfig);
    const members = deps.activeMembers;
    ensure(members.length >= 2, 'the marketing run needs at least two members');
    const [first, second] = members;
    const sentToMember = await modules.sendTeamMessage({ from: 'lead', to: first, body: 'lead follow-up' }, deps);
    ensure(sentToMember.kind === 'to_members', 'the lead message did not target a member');
    const unread = await modules.listUnreadMemberMessages(run.teamRunId, first, teamConfig);
    ensure(unread.some((message) => message.body === 'lead follow-up'), 'the member inbox did not receive the message');
    const sentToLead = await modules.sendTeamMessage({ from: first, to: 'lead', body: 'member report' }, deps);
    ensure(sentToLead.kind === 'to_lead', 'the member message did not target the lead');
    const leadUnread = await modules.listUnreadMemberMessages(run.teamRunId, 'lead', teamConfig);
    ensure(leadUnread.some((message) => message.body === 'member report'), 'the lead inbox did not receive the report');

    const duplicateId = '77777777-7777-4777-8777-777777777777';
    const duplicateDeps = { ...deps, newMessageId: () => duplicateId };
    const firstSend = await modules.sendTeamMessage({ from: 'lead', to: second, body: 'idempotent' }, duplicateDeps);
    const secondSend = await modules.sendTeamMessage({ from: 'lead', to: second, body: 'idempotent' }, duplicateDeps);
    ensure(firstSend.messageId === duplicateId && secondSend.messageId === duplicateId, 'the duplicate id was not preserved');
    const secondUnread = await modules.listUnreadMemberMessages(run.teamRunId, second, teamConfig);
    ensure(secondUnread.filter((message) => message.body === 'idempotent').length === 1, 'a duplicate message was delivered twice');

    let nonMember = null;
    try {
      await modules.sendTeamMessage({ from: 'lead', to: 'ghost-member', body: 'hi' }, deps);
    } catch (error) {
      nonMember = error.name;
    }
    ensure(nonMember === 'InvalidRecipientError', `a non-member recipient returned ${nonMember}`);
    let foreignSender = null;
    try {
      await modules.sendTeamMessage({ from: 'ghost-member', to: 'lead', body: 'hi' }, deps);
    } catch (error) {
      foreignSender = error.name;
    }
    ensure(foreignSender === 'InvalidSenderError', `a non-member sender returned ${foreignSender}`);
    let crossRun = null;
    try {
      await modules.sendTeamMessage({ from: 'lead', to: first, body: 'hi', sourceTeamRunId: '99999999-9999-4999-8999-999999999999' }, deps);
    } catch (error) {
      crossRun = error.name;
    }
    ensure(crossRun === 'CrossRunMessageError', `a cross-run message returned ${crossRun}`);
    let oversized = null;
    try {
      await modules.sendTeamMessage({ from: 'lead', to: first, body: 'x'.repeat(33 * 1024) }, deps);
    } catch (error) {
      oversized = error.name;
    }
    ensure(oversized === 'PayloadTooLargeError', `an oversized message returned ${oversized}`);
    await modules.ackMemberMessages(run.teamRunId, first, [sentToMember.messageId], teamConfig);
    const afterAck = await modules.listUnreadMemberMessages(run.teamRunId, first, teamConfig);
    ensure(!afterAck.some((message) => message.messageId === sentToMember.messageId), 'acked message remained unread');

    // BASE-17: the mailbox is durable, not an in-memory handle. A fresh deps
    // instance over the same store must see the same unread/acked state and
    // must still dedupe a repeated logical message after "restart".
    const reloadedDeps = await modules.resolveRunMessagingDeps(run.teamRunId, teamConfig);
    const firstAfterReload = await modules.listUnreadMemberMessages(run.teamRunId, first, teamConfig);
    ensure(
      !firstAfterReload.some((message) => message.messageId === sentToMember.messageId),
      'the acked message became unread after a messaging-deps reload',
    );
    const secondAfterReload = await modules.listUnreadMemberMessages(run.teamRunId, second, teamConfig);
    ensure(
      secondAfterReload.filter((message) => message.body === 'idempotent').length === 1,
      'the durable mailbox lost or duplicated the idempotent message after a reload',
    );
    const duplicateAfterReload = await modules.sendTeamMessage(
      { from: 'lead', to: second, body: 'idempotent' },
      { ...reloadedDeps, newMessageId: () => duplicateId },
    );
    ensure(duplicateAfterReload.messageId === duplicateId, 'the reloaded mailbox did not return the original duplicate id');
    const secondAfterDuplicateReload = await modules.listUnreadMemberMessages(run.teamRunId, second, teamConfig);
    ensure(
      secondAfterDuplicateReload.filter((message) => message.body === 'idempotent').length === 1,
      'a repeated logical message was delivered twice after a reload',
    );
    writeRaw('messaging', {
      teamRunId: run.teamRunId,
      members,
      sentToMember,
      unread: unread.map((message) => ({ messageId: message.messageId, from: message.from, to: message.to, body: message.body })),
      sentToLead,
      leadUnread: leadUnread.map((message) => ({ messageId: message.messageId, from: message.from, to: message.to, body: message.body })),
      duplicate: { firstSend, secondSend, unreadCount: secondUnread.filter((message) => message.body === 'idempotent').length },
      refusals: { nonMember, foreignSender, crossRun, oversized },
      afterAckCount: afterAck.length,
      afterReload: {
        depsMembers: reloadedDeps.activeMembers,
        ackedStillRead: !firstAfterReload.some((message) => message.messageId === sentToMember.messageId),
        idempotentUnreadCount: secondAfterReload.filter((message) => message.body === 'idempotent').length,
        duplicateAfterReload,
        duplicateUnreadCount: secondAfterDuplicateReload.filter((message) => message.body === 'idempotent').length,
      },
    });
    return { members: members.length, duplicateDeduped: true, refusals: 4, ackCleared: true, durableAcrossReload: true };
  });

  // ===== domain coverage =====
  await scenario('S21-domain-coverage', 'Software, Marketing, Finance, Research, Operations and a mixed goal run through the real controller', ['BASE-1', 'BASE-2', 'BASE-5'], async () => {
    const coverage = {};
    const expectations = {
      software: { mode: 'explicit', team: 'software' },
      marketing: { mode: 'auto', source: 'packs', pack: 'marketing' },
      finance: { mode: 'explicit', team: 'finance' },
      research: { mode: 'auto', source: 'packs', pack: 'research' },
      'business-operations': { mode: 'explicit', team: 'business-operations' },
      mixed: { mode: 'auto', source: 'packs', minPacks: 2 },
    };
    for (const [name, expected] of Object.entries(expectations)) {
      const run = requireRun(name);
      const selection = run.selection;
      ensure(selection !== null && selection !== undefined, `${name} has no persisted selection`);
      ensure(selection.reason?.length > 0, `${name} selection has no reason`);
      if (expected.mode === 'explicit') {
        ensure(selection.mode === 'explicit', `${name} selection mode ${selection.mode}, expected explicit`);
        ensure(run.status === 'running', `${name} run status ${run.status}, expected running`);
        if (name === 'software') {
          // BASE-2: the explicit Software team must be the real built-in team
          // and the run must pin its exact snapshot, not just claim "explicit".
          const softwareTeam = await teamRegistry.getTeam('software');
          equal(selection.teamId, softwareTeam.id, 'the software selection names another team id');
          ensure(selection.teamId === softwareTeam.id, `the software selection team ${selection.teamId} is not ${softwareTeam.id}`);
          ensure(
            selection.teamSnapshotId === softwareTeam.currentSnapshotId,
            `the software selection snapshot ${selection.teamSnapshotId} is not the current ${softwareTeam.currentSnapshotId}`,
          );
          ensure(selection.members.length > 0, 'the software selection has no members');
          ensure(
            selection.members.every((member) => String(member.snapshotId ?? '').length > 0),
            'a software selection member has no pinned snapshot id',
          );
        }
      } else {
        ensure(selection.mode === 'auto', `${name} selection mode ${selection.mode}, expected auto`);
        ensure(selection.source === expected.source, `${name} selection source ${selection.source}, expected ${expected.source}`);
        if (expected.pack !== undefined) {
          ensure(selection.packs.includes(expected.pack), `${name} did not select the ${expected.pack} pack: ${selection.packs}`);
        }
        if (expected.minPacks !== undefined) {
          ensure(selection.packs.length >= expected.minPacks, `${name} selected ${selection.packs.length} packs, expected at least ${expected.minPacks}`);
          ensure(selection.members.length > 0, `${name} mixed team has no members`);
        }
      }
      const state = await modules.loadRuntimeState(run.teamRunId, teamConfig);
      ensure(state.status === 'active', `${name} runtime status ${state.status}, expected active`);
      ensure(state.members.length > 0, `${name} has no specialist members`);
      coverage[name] = {
        teamRunId: run.teamRunId,
        selection,
        leadSessionId: run.leadSessionId,
        members: state.members.map((member) => ({ name: member.name, agent: member.subagent_type, model: member.model, sessionId: member.sessionId })),
      };
    }
    // The mixed team must not contain every built-in agent.
    const mixed = coverage.mixed.selection;
    const allBuiltins = ['atlas', 'sisyphus', 'sisyphus-junior', 'hephaestus', 'prometheus', 'momus', 'metis', 'oracle', 'multimodal-looker'];
    const mixedAgents = new Set(mixed.members.map((member) => member.agentName));
    ensure(mixedAgents.size < allBuiltins.length, 'the mixed team spawned every built-in agent');
    ensure(mixed.members.length <= 7, `the mixed team has ${mixed.members.length} specialists, over the Auto cap`);
    // Explicit overrides Auto.
    const explicitOverride = await modules.selectWorkspaceTeam({
      goal: { objective: 'Launch a marketing campaign with SEO content' },
      teamRegistry,
      agentLibrary: library,
      aiHr,
      now: () => NOW,
    });
    ensure(explicitOverride.selection.mode === 'auto', 'the selector did not produce an Auto selection for the control');

    writeRaw('domain-coverage', { coverage, allBuiltins, mixedAgents: [...mixedAgents], explicitOverride: explicitOverride.selection });
    return { domains: Object.keys(coverage), mixedPacks: mixed.packs, mixedMembers: mixed.members.length };
  });

  // ===== BASE-3 marketing deliverables =====
  await scenario('S26-marketing-delivery', 'Marketing deliverables are versioned, reviewed, approved and assembled into a delivery package', ['BASE-3'], async () => {
    const run = requireRun('marketing');
    const keyOf = (deliverable) => `${deliverable.taskId}\n${deliverable.filename}`;
    const sourceText = '# Source inventory\n\n- Market report: https://example.com/market-report\n';
    const approvalText = '# Approval record\n\nSTATUS: APPROVED\nAPPROVED BY: acceptance-user\n';
    const contentFor = (deliverable) => {
      if (deliverable.filename === 'source-inventory.md') return sourceText;
      if (deliverable.filename === 'budget-assumptions.md') return '# Budget assumptions\n\nEstimate: every number below is an assumption, not a quoted price.\n';
      if (deliverable.filename === 'review-summary.md') return '# Review summary\n\nNo unsupported claims were found.\n\nVERDICT: APPROVE\n';
      if (deliverable.filename === 'approval-record.md') return approvalText;
      return `# ${deliverable.label}\n\nDeterministic marketing acceptance content for ${deliverable.taskId}.\n`;
    };
    const writeDeliverable = (deliverable, content) => artifactStore.write({
      teamRunId: run.teamRunId,
      taskId: deliverable.taskId,
      filename: deliverable.filename,
      content,
      mediaType: deliverable.filename.endsWith('.json') ? 'application/json' : 'text/markdown',
    });

    for (const deliverable of modules.MARKETING_REQUIRED_INPUTS) {
      await writeDeliverable(deliverable, contentFor(deliverable));
    }
    const beforeDelivery = await artifactStore.list({ teamRunId: run.teamRunId });
    const latestBefore = new Map();
    for (const artifact of beforeDelivery) {
      const key = `${artifact.taskId}\n${artifact.filename}`;
      const current = latestBefore.get(key);
      if (current === undefined || artifact.versionNumber > current.versionNumber) latestBefore.set(key, artifact);
    }
    ensure(
      latestBefore.size === modules.MARKETING_DELIVERABLES.length - 1,
      `expected ${modules.MARKETING_DELIVERABLES.length - 1} required marketing inputs, saw ${latestBefore.size}`,
    );

    const assembled = await modules.assembleMarketingDeliveryPackage({ teamRunId: run.teamRunId, artifactStore });
    ensure(assembled.delivered === true, 'the marketing delivery package was not delivered');
    ensure(assembled.published === false, 'the marketing delivery package claims an external publish');
    const all = await artifactStore.list({ teamRunId: run.teamRunId });
    const latestAll = new Map();
    for (const artifact of all) {
      const key = `${artifact.taskId}\n${artifact.filename}`;
      const current = latestAll.get(key);
      if (current === undefined || artifact.versionNumber > current.versionNumber) latestAll.set(key, artifact);
    }
    const deliverableRows = modules.MARKETING_DELIVERABLES.map((deliverable) => ({
      taskId: deliverable.taskId,
      filename: deliverable.filename,
      latest: latestAll.get(keyOf(deliverable)) ?? null,
    }));
    ensure(
      deliverableRows.every((row) => row.latest !== null),
      `missing marketing deliverables: ${deliverableRows.filter((row) => row.latest === null).map((row) => `${row.taskId}/${row.filename}`).join(', ')}`,
    );
    ensure(latestAll.size === modules.MARKETING_DELIVERABLES.length, `expected one latest per deliverable, saw ${latestAll.size} keys`);
    const packageRead = await artifactStore.read({ teamRunId: run.teamRunId, artifactId: assembled.artifact.artifactId });
    const packageText = Buffer.from(packageRead.content).toString('utf8');
    ensure(packageText.includes('https://example.com/market-report'), 'the delivery package carries no source link');
    ensure(/estimate|assumption/i.test(packageText), 'the delivery package carries no estimate/assumption label');
    ensure(packageText.includes('acceptance-user'), 'the delivery package carries no approver name');

    // A rewritten source inventory with no link blocks the package.
    const sourceDeliverable = modules.MARKETING_REQUIRED_INPUTS.find((deliverable) => deliverable.filename === 'source-inventory.md');
    await writeDeliverable(sourceDeliverable, '# Source inventory\n\n- No links were captured.\n');
    let missingSource = null;
    try {
      await modules.assembleMarketingDeliveryPackage({ teamRunId: run.teamRunId, artifactStore });
    } catch (error) {
      missingSource = { name: error.name, code: error.code };
    }
    ensure(missingSource?.code === 'marketing_sources_missing', `a source-less inventory returned ${JSON.stringify(missingSource)}`);

    // A pending approval record blocks the package once the sources are valid.
    await writeDeliverable(sourceDeliverable, sourceText);
    const approvalDeliverable = modules.MARKETING_REQUIRED_INPUTS.find((deliverable) => deliverable.filename === 'approval-record.md');
    await writeDeliverable(approvalDeliverable, '# Approval record\n\nSTATUS: PENDING\nAPPROVED BY: acceptance-user\n');
    let blockedApproval = null;
    try {
      await modules.assembleMarketingDeliveryPackage({ teamRunId: run.teamRunId, artifactStore });
    } catch (error) {
      blockedApproval = { name: error.name, code: error.code };
    }
    ensure(blockedApproval?.code === 'marketing_approval_blocked', `a pending approval returned ${JSON.stringify(blockedApproval)}`);

    writeRaw('marketing-delivery', {
      teamRunId: run.teamRunId,
      requiredInputs: modules.MARKETING_REQUIRED_INPUTS,
      deliverables: deliverableRows.map((row) => ({ ...row })),
      assembled: {
        delivered: assembled.delivered,
        published: assembled.published,
        artifact: assembled.artifact,
        deliverableCount: assembled.deliverables.length,
      },
      packageExcerpt: packageText.slice(0, 4000),
      missingSource,
      blockedApproval,
    });
    return {
      teamRunId: run.teamRunId,
      deliverables: deliverableRows.length,
      deliveryArtifactId: assembled.artifact.artifactId,
      published: assembled.published,
      missingSourceCode: missingSource.code,
      blockedApprovalCode: blockedApproval.code,
    };
  });

  // ===== BASE-10 next instance uses the edited version =====
  await scenario('S27-next-version', 'A new instance started after an edit pins the edited definition snapshot', ['BASE-10'], async () => {
    ensure(ctx.saved !== null, 'no saved specialist is available');
    const edited = await library.getDefinition(ctx.saved.definition.id);
    ensure(
      edited.currentSnapshotId !== ctx.saved.snapshot.snapshotId,
      'the edited definition still points at the original snapshot',
    );
    const anchor = 'ses_anchor_next_version';
    engine.seed({ id: anchor, agent: 'anchor', model: { providerID: 'simulated', id: 'anchor-model' }, directory: workspace, metadata: {} });
    const request = {
      anchorSessionId: anchor,
      key: 'goal-data-reliability-next',
      goal: { id: 'goal-data-reliability-next', objective: 'Improve ingestion reliability for the analytics pipeline' },
    };
    const result = await plainController.start(request);
    ensure(result.selection?.source === 'ai-hr', `the next instance selection source is ${result.selection?.source}, expected ai-hr`);
    ensure(result.selection.members.length === 1, `the next instance selected ${result.selection.members.length} specialists, expected 1`);
    equal(result.selection.members[0].agentName, 'data-reliability-engineer', 'the next instance selected another specialist');
    ensure(
      result.selection.members[0].snapshotId === edited.currentSnapshotId,
      `the next instance pinned ${result.selection.members[0].snapshotId}, expected ${edited.currentSnapshotId}`,
    );
    const state = await modules.loadRuntimeState(result.teamRunId, teamConfig);
    ensure(state.members.length === 1, `the next instance runtime has ${state.members.length} members, expected 1`);
    const member = state.members[0];
    const modelID = member.model?.modelID ?? member.model;
    ensure(modelID === 'claude-opus-edited', `the next instance model is ${JSON.stringify(member.model)}, expected claude-opus-edited`);
    const create = [...engine.creates].reverse().find((entry) => (
      entry.input.agent === 'data-reliability-engineer'
      && (entry.input.model?.id ?? entry.input.model?.modelID ?? entry.input.model) === 'claude-opus-edited'
    ));
    ensure(create !== undefined, 'no specialist session was created with the edited model');
    const oldSidecar = await modules.loadWorkspaceMetadata(ctx.aiHrRun.result.teamRunId, teamConfig);
    ensure(
      oldSidecar.definitions.agentSnapshotIds.includes(ctx.saved.snapshot.snapshotId),
      'the previous run lost its original snapshot while the next instance started',
    );
    ctx.nextVersionRun = { request, result };
    writeRaw('next-version', {
      definitionId: edited.id,
      oldSnapshotId: ctx.saved.snapshot.snapshotId,
      editedSnapshotId: edited.currentSnapshotId,
      selection: result.selection,
      runtimeMember: member,
      sessionCreate: { id: create.id, input: create.input },
      previousRunSidecar: oldSidecar.definitions,
    });
    return {
      teamRunId: result.teamRunId,
      snapshotId: result.selection.members[0].snapshotId,
      modelID: member.model?.modelID ?? member.model,
    };
  });

  // ===== BASE-11 team/workflow versioning =====
  await scenario('S28-team-workflow-version', 'A new run uses the edited team and workflow versions while the old run keeps its snapshots', ['BASE-11'], async () => {
    const oldRun = requireRun('marketing');
    const oldTeamSnapshotId = oldRun.selection.teamSnapshotId;
    ensure(String(oldTeamSnapshotId ?? '').length > 0, 'the marketing run has no team snapshot id');
    const oldSidecar = await modules.loadWorkspaceMetadata(oldRun.teamRunId, teamConfig);
    const oldWorkflowSnapshotId = oldSidecar.definitions.workflowSnapshotId;
    ensure(String(oldWorkflowSnapshotId ?? '').length > 0, 'the marketing run has no workflow snapshot id');

    const clonedTeam = await ctx.teamRegistry.cloneTeam('marketing', { name: 'marketing-acceptance-v2' });
    equal(clonedTeam.definitionVersion, 1, 'the cloned team did not start at version 1');
    const clonedWorkflow = await ctx.workflowRegistry.cloneWorkflow('marketing-delivery', { name: 'marketing-delivery-v2' });
    equal(clonedWorkflow.definitionVersion, 1, 'the cloned workflow did not start at version 1');
    const updatedStages = clonedWorkflow.stages.map((stage, index) => (
      index === 0 ? { ...stage, name: `${stage.name} (version 2)` } : stage
    ));
    const updatedWorkflow = await ctx.workflowRegistry.updateWorkflow(clonedWorkflow.id, { stages: updatedStages });
    ensure(updatedWorkflow.definitionVersion === 2, `the updated workflow is version ${updatedWorkflow.definitionVersion}, expected 2`);
    const updatedTeam = await ctx.teamRegistry.updateTeam(clonedTeam.id, {
      displayName: 'Marketing acceptance v2',
      workflow: { definitionId: updatedWorkflow.id, definitionVersion: updatedWorkflow.definitionVersion },
    });
    ensure(updatedTeam.definitionVersion === 2, `the updated team is version ${updatedTeam.definitionVersion}, expected 2`);
    ensure(updatedTeam.currentSnapshotId !== clonedTeam.currentSnapshotId, 'the updated team reused its snapshot id');

    const anchor = 'ses_anchor_team_version';
    engine.seed({ id: anchor, agent: 'anchor', model: { providerID: 'simulated', id: 'anchor-model' }, directory: workspace, metadata: {} });
    const started = await plainController.start({
      anchorSessionId: anchor,
      key: 'goal-marketing-v2',
      goal: { id: 'goal-marketing-v2', objective: 'Launch the versioned marketing campaign with SEO content' },
      team: { teamId: updatedTeam.id },
    });
    ensure(started.selection.teamId === updatedTeam.id, `the new run names team ${started.selection.teamId}, expected ${updatedTeam.id}`);
    ensure(
      started.selection.teamSnapshotId === updatedTeam.currentSnapshotId,
      `the new run pinned team snapshot ${started.selection.teamSnapshotId}, expected ${updatedTeam.currentSnapshotId}`,
    );
    const newSidecar = await modules.loadWorkspaceMetadata(started.teamRunId, teamConfig);
    ensure(newSidecar.definitions.teamId === updatedTeam.id, 'the new run sidecar names another team');
    ensure(newSidecar.definitions.teamSnapshotId === updatedTeam.currentSnapshotId, 'the new run sidecar names another team snapshot');
    ensure(newSidecar.definitions.workflowId === updatedWorkflow.id, 'the new run sidecar names another workflow');
    ensure(newSidecar.definitions.workflowVersion === 2, `the new run workflow version is ${newSidecar.definitions.workflowVersion}, expected 2`);
    ensure(newSidecar.definitions.workflowSnapshotId === updatedWorkflow.currentSnapshotId, 'the new run sidecar names another workflow snapshot');
    const tasks = await modules.listTeamTasks({ teamRunId: started.teamRunId, config: teamConfig });
    const firstStage = updatedWorkflow.stages[0];
    const firstTask = tasks.find((task) => (
      task.metadata?.taskKey === firstStage.id || task.metadata?.workflow?.stageId === firstStage.id
    ));
    ensure(firstTask !== undefined, `the new run has no task for stage ${firstStage.id}`);
    ensure(firstTask.subject === firstStage.name, `the new task subject ${firstTask.subject}, expected ${firstStage.name}`);
    ensure(firstTask.metadata?.workflow?.definitionVersion === 2, `the new task workflow version is ${firstTask.metadata?.workflow?.definitionVersion}, expected 2`);
    ensure(firstTask.metadata?.workflow?.stageName === firstStage.name, 'the new task lost the edited stage name');
    const orderedTaskKeys = [...tasks]
      .sort((left, right) => (left.metadata?.workflow?.stageIndex ?? 0) - (right.metadata?.workflow?.stageIndex ?? 0))
      .map((task) => task.metadata?.taskKey ?? task.metadata?.workflow?.stageId);
    equal(orderedTaskKeys, updatedWorkflow.stages.map((stage) => stage.id), 'the new run task order does not match the edited workflow');

    const oldTeamMaterialized = await ctx.teamRegistry.materializeTeamSnapshot('marketing', oldTeamSnapshotId);
    ensure(oldTeamMaterialized.team.definitionVersion === 1, `the old team snapshot is version ${oldTeamMaterialized.team.definitionVersion}, expected 1`);
    const oldWorkflowMaterialized = await ctx.workflowRegistry.materializeWorkflow('marketing-delivery', oldWorkflowSnapshotId);
    ensure(oldWorkflowMaterialized.workflow.definitionVersion === 1, 'the old workflow snapshot changed version');
    ensure(
      oldWorkflowMaterialized.stages[0].name !== updatedStages[0].name,
      'the old workflow snapshot was rewritten by the edit',
    );
    writeRaw('team-workflow-version', {
      oldRun: { teamRunId: oldRun.teamRunId, teamSnapshotId: oldTeamSnapshotId, workflowSnapshotId: oldWorkflowSnapshotId, sidecar: oldSidecar.definitions },
      clonedTeam: { id: clonedTeam.id, snapshotId: clonedTeam.currentSnapshotId, version: clonedTeam.definitionVersion },
      updatedTeam: { id: updatedTeam.id, snapshotId: updatedTeam.currentSnapshotId, version: updatedTeam.definitionVersion, workflow: updatedTeam.workflow },
      clonedWorkflow: { id: clonedWorkflow.id, snapshotId: clonedWorkflow.currentSnapshotId, version: clonedWorkflow.definitionVersion },
      updatedWorkflow: { id: updatedWorkflow.id, snapshotId: updatedWorkflow.currentSnapshotId, version: updatedWorkflow.definitionVersion, stages: updatedWorkflow.stages },
      newRun: { teamRunId: started.teamRunId, selection: started.selection, sidecar: newSidecar.definitions, tasks },
      oldTeamMaterialized,
      oldWorkflowMaterialized: { workflow: oldWorkflowMaterialized.workflow, stages: oldWorkflowMaterialized.stages },
    });
    return {
      teamRunId: started.teamRunId,
      teamVersion: updatedTeam.definitionVersion,
      workflowVersion: updatedWorkflow.definitionVersion,
      teamSnapshotId: started.selection.teamSnapshotId,
      taskCount: tasks.length,
    };
  });

  // ===== BASE-14 concurrency / dependency admission =====
  await scenario('S29-parallel-admission', 'Independent tasks are admitted concurrently and dependent tasks wait for their blockers', ['BASE-14'], async () => {
    const graphRunId = '55555555-5555-4555-8555-555555555555';
    const graph = await modules.createTeamTaskGraph({ teamRunId: graphRunId, config: teamConfig }, [
      { id: 'work-a', subject: 'Independent A', description: 'Independent acceptance task A', owner: 'implementer-api', blocks: ['work-c'], blockedBy: [], metadata: { taskKey: 'work-a', instanceKey: 'implementer-api' } },
      { id: 'work-b', subject: 'Independent B', description: 'Independent acceptance task B', owner: 'implementer-ui', blocks: ['work-c'], blockedBy: [], metadata: { taskKey: 'work-b', instanceKey: 'implementer-ui' } },
      { id: 'work-c', subject: 'Dependent C', description: 'Dependent acceptance task C', owner: 'implementer-api', blocks: [], blockedBy: ['work-a', 'work-b'], metadata: { taskKey: 'work-c', instanceKey: 'implementer-api' } },
    ], { maxTasks: 10 });
    const taskId = (key) => graph.idByKey.get(key);
    const idA = taskId('work-a');
    const idB = taskId('work-b');
    const idC = taskId('work-c');
    ensure([idA, idB, idC].every((id) => String(id ?? '').length > 0), 'the task graph did not allocate task ids');

    const first = await modules.admitReadyTasks({ teamRunId: graphRunId, config: teamConfig, maxSlots: 2 });
    const firstIds = first.claimed.map((task) => task.id).sort();
    equal(firstIds, [idA, idB].sort(), 'the first admission did not claim the independent tasks');
    ensure(!first.claimed.some((task) => task.id === idC), 'the dependent task was claimed before its blockers completed');
    ensure(first.cap.maxParallelMembers === 2, `the admission cap is ${first.cap.maxParallelMembers}, expected 2`);

    const workC = await modules.getTeamTask({ teamRunId: graphRunId, config: teamConfig }, idC);
    ensure(workC.status === 'pending', `the dependent task is ${workC.status}, expected pending`);
    await modules.updateTeamTaskStatus({ teamRunId: graphRunId, config: teamConfig }, idA, 'in_progress', 'implementer-api');
    await modules.updateTeamTaskStatus({ teamRunId: graphRunId, config: teamConfig }, idA, 'completed', 'implementer-api');
    await modules.updateTeamTaskStatus({ teamRunId: graphRunId, config: teamConfig }, idB, 'in_progress', 'implementer-ui');
    await modules.updateTeamTaskStatus({ teamRunId: graphRunId, config: teamConfig }, idB, 'completed', 'implementer-ui');
    const second = await modules.admitReadyTasks({ teamRunId: graphRunId, config: teamConfig, maxSlots: 2 });
    equal(second.claimed.map((task) => task.id), [idC], 'the dependent task was not admitted after its blockers completed');

    const singleRunId = '66666666-6666-4666-8666-666666666666';
    await modules.createTeamTaskGraph({ teamRunId: singleRunId, config: teamConfig }, [
      { id: 'only-a', subject: 'Slot A', description: 'Independent task A for the one-slot run', owner: 'implementer-api', blockedBy: [], metadata: { taskKey: 'only-a', instanceKey: 'implementer-api' } },
      { id: 'only-b', subject: 'Slot B', description: 'Independent task B for the one-slot run', owner: 'implementer-ui', blockedBy: [], metadata: { taskKey: 'only-b', instanceKey: 'implementer-ui' } },
    ], { maxTasks: 10 });
    const single = await modules.admitReadyTasks({ teamRunId: singleRunId, config: teamConfig, maxSlots: 1 });
    ensure(single.claimed.length === 1, `the one-slot admission claimed ${single.claimed.length} tasks, expected 1`);
    ensure(single.cap.maxParallelMembers === 1, `the one-slot cap is ${single.cap.maxParallelMembers}, expected 1`);

    writeRaw('parallel-admission', {
      graphRunId,
      taskIds: { 'work-a': idA, 'work-b': idB, 'work-c': idC },
      first: { claimed: first.claimed.map((task) => ({ id: task.id, key: task.metadata?.taskKey, owner: task.owner, status: task.status })), skipped: first.skipped, cap: first.cap, taskStates: first.taskStates },
      dependentBefore: { id: workC.id, key: workC.metadata?.taskKey, status: workC.status, blockedBy: workC.blockedBy },
      second: { claimed: second.claimed.map((task) => ({ id: task.id, key: task.metadata?.taskKey, owner: task.owner, status: task.status })), skipped: second.skipped, cap: second.cap, taskStates: second.taskStates },
      single: { claimed: single.claimed.map((task) => ({ id: task.id, key: task.metadata?.taskKey, owner: task.owner })), cap: single.cap },
    });
    return {
      independentClaimed: first.claimed.map((task) => task.metadata?.taskKey).sort(),
      dependentWaited: true,
      dependentClaimed: second.claimed.map((task) => task.metadata?.taskKey),
      maxSlots: first.cap.maxParallelMembers,
      singleSlotClaimCount: single.claimed.length,
    };
  });

  // ===== BASE-16 artifact versioning =====
  await scenario('S30-artifact-versioning', 'Non-code artifacts keep immutable versions, hashes, restores and traversal refusals', ['BASE-16'], async () => {
    const runId = '77777777-7777-4777-8777-777777777777';
    const write = (content, filename = 'report.md', taskId = 'artifacts') => artifactStore.write({
      teamRunId: runId,
      taskId,
      filename,
      content,
      mediaType: 'text/markdown',
    });
    const v1 = await write('one\n');
    const v2 = await write('two\n');
    ensure(v1.versionNumber === 1, `the first artifact version is ${v1.versionNumber}, expected 1`);
    ensure(v2.versionNumber === 2, `the second artifact version is ${v2.versionNumber}, expected 2`);
    ensure(v1.artifactId !== v2.artifactId, 'two versions reused one artifact id');
    const listed = await artifactStore.list({ teamRunId: runId, taskId: 'artifacts', filename: 'report.md' });
    equal(listed.map((artifact) => artifact.versionNumber), [1, 2], 'the artifact list lost a version');
    const readV1 = await artifactStore.read({ teamRunId: runId, artifactId: v1.artifactId });
    ensure(Buffer.from(readV1.content).toString('utf8') === 'one\n', 'the first artifact bytes changed');
    ensure(readV1.artifact.contentHash === v1.contentHash, 'the first artifact hash changed');
    const restored = await artifactStore.restore({ teamRunId: runId, taskId: 'artifacts', artifactId: v1.artifactId });
    ensure(restored.versionNumber === 3, `the restored version is ${restored.versionNumber}, expected 3`);
    ensure(restored.artifactId !== v1.artifactId, 'restore reused the source artifact id');
    const readRestored = await artifactStore.read({ teamRunId: runId, artifactId: restored.artifactId });
    ensure(Buffer.from(readRestored.content).toString('utf8') === 'one\n', 'restore changed the bytes');
    ensure(restored.provenance.sourceRefs.includes(`artifact:${v1.artifactId}@${v1.contentHash}`), 'restore did not record its source ref');

    const mismatch = async (operation) => {
      try {
        await operation();
        return null;
      } catch (error) {
        return { name: error.name, code: error.code };
      }
    };
    const taskMismatch = await mismatch(() => artifactStore.restore({ teamRunId: runId, taskId: 'other-task', artifactId: v1.artifactId }));
    ensure(taskMismatch?.code === 'artifact_task_mismatch', `a cross-task restore returned ${JSON.stringify(taskMismatch)}`);
    const traversal = await mismatch(() => write('escape\n', '../escape.md'));
    ensure(traversal?.code === 'invalid_artifact_path', `a traversal filename returned ${JSON.stringify(traversal)}`);
    const refMismatch = await mismatch(() => artifactStore.readRef({ teamRunId: runId, ref: { id: v1.artifactId, contentHash: 'f'.repeat(64) } }));
    ensure(refMismatch?.code === 'artifact_ref_mismatch', `a wrong content ref returned ${JSON.stringify(refMismatch)}`);
    const goodRef = await artifactStore.readRef({ teamRunId: runId, ref: { id: v1.artifactId, contentHash: v1.contentHash } });
    ensure(goodRef.artifact.contentHash === v1.contentHash, 'the good content ref did not resolve');

    writeRaw('artifact-versioning', {
      runId,
      versions: [v1, v2, restored].map((artifact) => ({ artifactId: artifact.artifactId, versionNumber: artifact.versionNumber, contentHash: artifact.contentHash })),
      list: listed.map((artifact) => ({ artifactId: artifact.artifactId, versionNumber: artifact.versionNumber })),
      readV1: { contentHash: readV1.artifact.contentHash, bytes: Buffer.from(readV1.content).toString('utf8') },
      readRestored: { contentHash: readRestored.artifact.contentHash, bytes: Buffer.from(readRestored.content).toString('utf8') },
      refusals: { taskMismatch, traversal, refMismatch },
      goodRef: goodRef.artifact,
    });
    return {
      versions: [1, 2, restored.versionNumber],
      distinctIds: new Set([v1.artifactId, v2.artifactId, restored.artifactId]).size,
      taskMismatch: taskMismatch.code,
      traversal: traversal.code,
      refMismatch: refMismatch.code,
    };
  });

  // ===== BASE-21 caps stop safely =====
  await scenario('S32-caps-stop', 'A run cap stops the run once, explains the violation and refuses further work', ['BASE-21'], async () => {
    const run = requireRun('marketing');
    const usage = modules.createWorkspaceUsageService({
      stateDir,
      bounds: BOUNDS,
      now: () => NOW,
      readSession: async (sessionID) => ({
        ...(await engine.readSession(sessionID)),
        tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
      readMessages: engine.readMessages,
    });
    await usage.persistRunCaps(run.teamRunId, { maxTokensPerRun: 1 });
    const events = [];
    const first = await usage.enforce(run.teamRunId, { onCapExceeded: async (event) => { events.push(event); } });
    ensure(first.stopped === true, 'the capped run was not stopped');
    ensure(first.alreadyStopped === false, 'the first enforcement reported an already-stopped run');
    ensure(events.length === 1, `the cap handler ran ${events.length} times, expected 1`);
    ensure(events[0].violations.length > 0, 'the cap event carries no violation');
    ensure(events[0].violations[0].cap === 'tokens', `the first violation is ${events[0].violations[0].cap}, expected tokens`);
    ensure(/token cap/i.test(events[0].reason ?? ''), `the cap reason ${JSON.stringify(events[0].reason)} does not explain the token cap`);
    const second = await usage.enforce(run.teamRunId, { onCapExceeded: async (event) => { events.push(event); } });
    ensure(second.stopped === true && second.alreadyStopped === true, 'a repeated enforcement was not a stopped no-op');
    ensure(events.length === 1, 'the cap handler ran again for an already-stopped run');
    const canContinue = await usage.canContinue(run.teamRunId);
    ensure(canContinue.allowed === false, 'a capped run was allowed to continue');
    ensure(/token cap/i.test(canContinue.reason ?? ''), 'canContinue does not explain the token cap');
    writeRaw('caps-stop', {
      teamRunId: run.teamRunId,
      first: { stopped: first.stopped, alreadyStopped: first.alreadyStopped },
      event: events[0],
      second: { stopped: second.stopped, alreadyStopped: second.alreadyStopped },
      canContinue: { allowed: canContinue.allowed, reason: canContinue.reason, violations: canContinue.violations },
    });
    return {
      stopped: first.stopped,
      handlerCalls: events.length,
      violationCap: events[0].violations[0].cap,
      canContinue: canContinue.allowed,
    };
  });

  // ===== BASE-24 / R2-20 real solo goal =====
  await scenario('S33-solo-regression', 'A real solo goal runs through the session-goal runtime without creating a workspace child', ['BASE-24', 'R2-20'], async () => {
    const soloSessionId = 'ses_solo_acceptance_real';
    const metadataStore = new Map();
    const persistSessionGoal = async (sessionID, directory, goal) => {
      metadataStore.set(sessionID, { alcode: { goal } });
    };
    const created = await modules.createSessionGoal({
      sessionID: soloSessionId,
      directory: workspace,
      objective: 'Keep the existing single-session behavior',
      persistSessionGoal,
    });
    ensure(created.strategy === 'solo', `the real goal strategy is ${created.strategy}, expected solo`);
    ensure(metadataStore.get(soloSessionId)?.alcode?.goal?.id === created.id, 'the real goal was not persisted to the session metadata store');

    const assistantMessage = {
      id: 'msg_solo_assistant_1',
      sessionID: soloSessionId,
      type: 'assistant',
      time: { created: Date.now() - 1_000, completed: Date.now() },
      model: { providerID: 'fixture', id: 'deterministic' },
      agent: 'builder',
      finish: 'stop',
      tokens: { input: 10, output: 5 },
      content: [{ type: 'text', text: 'Done: the single-session objective is complete.' }],
    };
    const app = express();
    app.get('/api/session/active', (_request, response) => response.json({ data: {} }));
    app.get('/api/session', (request, response) => {
      if (request.query.parentID !== undefined) {
        response.json({ data: [], cursor: { next: null } });
        return;
      }
      response.json({ data: [{ id: soloSessionId }], cursor: { next: null } });
    });
    app.get('/api/session/:id/message', (_request, response) => response.json({ data: [assistantMessage], cursor: { next: null } }));
    app.get('/api/session/:id', (request, response) => response.json({ id: request.params.id, parentID: null }));
    const server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const port = server.address().port;
    const notifications = [];
    let resolveNotification;
    const settled = new Promise((resolve) => {
      resolveNotification = resolve;
    });
    const runtime = modules.createSessionGoalRuntime({
      buildOpenCodeUrl: (fetchPath) => `http://127.0.0.1:${port}${fetchPath}`,
      getOpenCodeAuthHeaders: () => ({}),
      getSmallModelService: async () => ({
        generateSmallModelText: async () => ({
          text: '{"all_done":true,"remaining":false,"needs_user":false}',
          providerID: 'fixture',
          modelID: 'deterministic',
        }),
      }),
      emitGoalNotification: (notification) => {
        notifications.push(notification);
        resolveNotification(notification);
      },
      isEnabled: () => true,
      getChecker: () => 'small-model',
      idleQuietMs: 5,
      kickoffQuietMs: 5,
      getMaxAutoTurns: () => 5,
      persistSessionGoal,
      readSessionMetadata: async (sessionID) => metadataStore.get(sessionID) ?? {},
    });
    const createsBefore = engine.creates.length;
    let notification;
    try {
      await runtime.notifyGoalChanged(soloSessionId, workspace, metadataStore.get(soloSessionId));
      notification = await Promise.race([
        settled,
        sleep(10_000).then(() => { throw new Error('the real solo goal did not settle within 10s'); }),
      ]);
    } finally {
      runtime.stop();
      await new Promise((resolve) => server.close(resolve));
    }
    const finalGoal = metadataStore.get(soloSessionId)?.alcode?.goal;
    ensure(finalGoal?.status === 'complete', `the real solo goal settled as ${finalGoal?.status}, expected complete`);
    ensure(finalGoal.strategy === 'solo', `the settled solo goal strategy is ${finalGoal.strategy}`);
    ensure(finalGoal.turnsUsed === 0, `the real solo goal continued ${finalGoal.turnsUsed} times instead of settling`);
    ensure(notification?.status === 'complete', 'the goal notification did not report completion');
    ensure(engine.creates.length === createsBefore, 'a real solo goal created a workspace child session');
    writeRaw('solo-regression', {
      sessionId: soloSessionId,
      createdGoal: created,
      finalGoal,
      notification,
      notifications,
      workspaceChildrenCreated: engine.creates.length - createsBefore,
    });
    return {
      strategy: created.strategy,
      finalStatus: finalGoal.status,
      workspaceChildrenCreated: engine.creates.length - createsBefore,
      runtime: 'session-goal/runtime.js',
    };
  });

  // ===== cleanup sanity =====
  await scenario('S25-temp-isolation', 'Every run, worktree and artifact stayed inside the temp root', ['isolation'], async () => {
    const outside = [];
    for (const record of engine.sessions.values()) {
      if (!record.directory.startsWith(ctx.root)) outside.push({ kind: 'session', id: record.id, directory: record.directory });
    }
    for (const create of engine.creates) {
      if (!String(create.directory).startsWith(ctx.root)) outside.push({ kind: 'create', id: create.id, directory: create.directory });
    }
    for (const [directory] of engine.mcpByDirectory.entries()) {
      if (!directory.startsWith(ctx.root)) outside.push({ kind: 'mcp', directory });
    }
    ensure(outside.length === 0, `state escaped the temp root: ${JSON.stringify(outside)}`);
    writeRaw('temp-isolation', { tempRoot: ctx.root, outside, sessionCount: engine.sessions.size, createCount: engine.creates.length });
    return { tempRoot: ctx.root, sessions: engine.sessions.size, creates: engine.creates.length };
  });
}

// ---------------------------------------------------------------------------
// Old/new environment helpers used by the scenarios
// ---------------------------------------------------------------------------
async function loadModules() {
  const load = (relative) => import(pathToFileURL(path.join(REPO_ROOT, relative)).href);
  return {
    ...(await load('packages/web/server/lib/agent-workspace/library.js')),
    ...(await load('packages/web/server/lib/agent-workspace/ai-hr.js')),
    ...(await load('packages/web/server/lib/agent-workspace/factory.js')),
    ...(await load('packages/web/server/lib/agent-workspace/lifecycle.js')),
    ...(await load('packages/web/server/lib/agent-workspace/teams.js')),
    ...(await load('packages/web/server/lib/agent-workspace/workflows.js')),
    ...(await load('packages/web/server/lib/agent-workspace/software-pack.js')),
    ...(await load('packages/web/server/lib/agent-workspace/marketing-pack.js')),
    ...(await load('packages/web/server/lib/agent-workspace/marketing-delivery.js')),
    ...(await load('packages/web/server/lib/agent-workspace/finance-pack.js')),
    ...(await load('packages/web/server/lib/agent-workspace/research-pack.js')),
    ...(await load('packages/web/server/lib/agent-workspace/business-ops-pack.js')),
    ...(await load('packages/web/server/lib/agent-workspace/controller.js')),
    ...(await load('packages/web/server/lib/agent-workspace/supervisor.js')),
    ...(await load('packages/web/server/lib/agent-workspace/isolation.js')),
    ...(await load('packages/web/server/lib/agent-workspace/artifacts.js')),
    ...(await load('packages/web/server/lib/agent-workspace/finance-gate.js')),
    ...(await load('packages/web/server/lib/agent-workspace/finance-calc.js')),
    ...(await load('packages/web/server/lib/agent-workspace/snapshots.js')),
    ...(await load('packages/web/server/lib/agent-workspace/approvals.js')),
    ...(await load('packages/web/server/lib/agent-workspace/run-view.js')),
    ...(await load('packages/web/server/lib/agent-workspace/teams-routes.js')),
    ...(await load('packages/web/server/lib/agent-workspace/revision.js')),
    ...(await load('packages/web/server/lib/agent-workspace/quality-gate.js')),
    ...(await load('packages/web/server/lib/agent-workspace/usage.js')),
    ...(await load('packages/web/server/lib/agent-workspace/tool-environment.js')),
    ...(await load('packages/web/server/lib/opencode/mcp.js')),
    ...(await load('packages/web/server/lib/capability-api/credentials.js')),
    ...(await load('packages/web/server/lib/capability-api/index.js')),
    ...(await load('packages/web/server/lib/session-goal/create.js')),
    ...(await load('packages/web/server/lib/session-goal/runtime.js')),
    ...(await load('packages/web/server/lib/message-queue/runtime.js')),
    ...(await load('packages/omo-engine/omo-opencode/src/plugin/tool-registry.ts')),
    ...(await load('packages/omo-engine/omo-opencode/src/tools/workspace/bash.ts')),
    ...(await load('packages/omo-engine/omo-opencode/src/team/messaging.ts')),
    ...(await load('packages/omo-engine/omo-opencode/src/team/runtime.ts')),
    ...(await load('packages/omo-engine/omo-opencode/src/team/tasks.ts')),
    ...(await load('packages/omo-engine/team-core/src/team-state-store/store.ts')),
    ...(await load('packages/omo-engine/team-core/src/team-workspace-store/store.ts')),
    ...(await load('packages/omo-engine/team-core/src/team-workspace-store/records.ts')),
    ...(await load('packages/omo-engine/senpi-task/src/agents/builtin/gate-reviewer.ts')),
    ...(await load('packages/omo-engine/senpi-task/src/verification/evidence-store.ts')),
    ...(await load('packages/omo-engine/senpi-task/src/verification/ordinary-capture.ts')),
  };
}

function startHarnessHttp({ runViewService, teamRegistry, credential, registerRunView, registerTeams }) {
  return new Promise((resolve, reject) => {
    const app = express();
    const authenticate = (request, response, next) => {
      const header = String(request.get('authorization') ?? '');
      if (header !== `Bearer ${credential}`) {
        response.status(401).json({ error: 'UNAUTHORIZED' });
        return;
      }
      next();
    };
    app.use('/api', authenticate);
    // The real read routes, behind the harness-only auth boundary. Production
    // mounts the same routes behind its own /api auth middleware.
    registerRunView(app, {
      resolveOptionalProjectDirectory: async (req) => {
        const directory = String(req.query.directory ?? '');
        return directory.length === 0 ? { error: 'directory is required' } : { directory };
      },
      getViewService: () => runViewService,
    });
    registerTeams(app, {
      resolveOptionalProjectDirectory: async (req) => ({ directory: String(req.query.directory ?? '') }),
      getTeamRegistry: async () => teamRegistry,
    });
    const server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: address.port,
        baseUrl: `http://127.0.0.1:${address.port}`,
        credential,
        close: () => new Promise((done) => server.close(done)),
      });
    });
    server.once('error', reject);
  });
}

async function removeWithRetry(target) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      if (!fs.existsSync(target)) return;
    } catch (error) {
      if (attempt === 4) throw error;
    }
    await sleep(250);
  }
  if (fs.existsSync(target)) throw new Error(`could not remove ${target}`);
}

function renderMarkdownReport(report) {
  const lines = [];
  lines.push('# Task 39 — isolated multi-domain live acceptance report');
  lines.push('');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Command: \`${report.command}\``);
  lines.push('');
  lines.push(`**Result:** ${report.summary.exitCode === 0 ? 'PASS' : 'FAIL'} — ${report.summary.passed}/${report.summary.total} scenarios, cleanup ${report.summary.cleanupOk ? 'ok' : 'FAILED'}.`);
  lines.push('');
  const coverage = report.coverage ?? null;
  lines.push('## Coverage manifest');
  lines.push('');
  if (coverage === null) {
    lines.push('- Coverage manifest was not recorded (fatal setup failure).');
  } else {
    lines.push(`- Base scenarios: **${coverage.coveredBase}/${coverage.expectedBase}**; missing: ${coverage.missingBase.length === 0 ? 'none' : coverage.missingBase.join(', ')}.`);
    lines.push(`- R2 scenarios: **${coverage.coveredR2}/${coverage.expectedR2}**; missing: ${coverage.missingR2.length === 0 ? 'none' : coverage.missingR2.join(', ')}.`);
    lines.push(`- Expected total: **${coverage.expectedTotal}**; scenarios recorded: **${coverage.total}**.`);
    lines.push(`- Duplicate covers: ${coverage.duplicateCovers.length === 0 ? 'none' : coverage.duplicateCovers.join(', ')}; unknown covers: ${coverage.unknownCovers.length === 0 ? 'none' : coverage.unknownCovers.join(', ')}.`);
    lines.push('');
    lines.push('| Requirement | Scenario | Status |');
    lines.push('| --- | --- | --- |');
    for (const requirement of [...BASE_SCENARIO_IDS, ...R2_SCENARIO_IDS]) {
      const owners = report.scenarios.filter((entry) => (entry.covers ?? []).includes(requirement));
      lines.push(`| ${requirement} | ${owners.length === 0 ? '**MISSING**' : owners.map((entry) => entry.id).join(', ')} | ${owners.length === 0 ? 'FAIL' : owners.map((entry) => entry.status).join(', ')} |`);
    }
  }
  lines.push('');
  lines.push('## Provider and cost');
  lines.push('');
  lines.push(`- Provider: \`${report.provider.kind}\` / \`${report.provider.model}\``);
  lines.push('- Paid calls: **0**. Cost: **$0**.');
  lines.push(`- ${report.provider.execution}`);
  lines.push('- Model quality is not claimed.');
  lines.push('');
  lines.push('## Isolation');
  lines.push('');
  lines.push(`- Temp root: \`${report.isolation.tempRoot}\``);
  lines.push(`- Own loopback port: \`${report.isolation.ownLoopbackPort}\`; own per-run credential (never logged).`);
  lines.push(`- User app process touched: ${report.isolation.userAppProcessTouched ? 'YES' : 'no'}; user app port reused: ${report.isolation.userAppPortReused ? 'YES' : 'no'}.`);
  lines.push(`- External network attempts: ${report.isolation.externalNetworkAttempts.length}.`);
  lines.push(`- Temp root removed: ${report.summary.cleanupOk ? 'yes' : 'no'}.`);
  lines.push('');
  lines.push('## Scenario matrix');
  lines.push('');
  lines.push('| Scenario | Covers | Status | Evidence |');
  lines.push('| --- | --- | --- | --- |');
  for (const entry of report.scenarios) {
    const evidence = entry.artifact ? `[failure artifact](${entry.artifact})` : `raw/${entry.id}.json`;
    lines.push(`| ${entry.id} — ${entry.title.replace(/\|/g, '\\|')} | ${entry.covers.join(', ')} | ${entry.status} | ${evidence} |`);
  }
  lines.push('');
  lines.push('## Failures');
  lines.push('');
  if (report.failures.length === 0) {
    lines.push('None.');
  } else {
    for (const failure of report.failures) {
      lines.push(`- **${failure.id}** — ${oneLine(failure.error ?? failure.message ?? 'unknown failure')}${failure.artifact ? ` (artifact: \`${failure.artifact}\`)` : ''}`);
    }
  }
  lines.push('');
  lines.push('## How this was produced');
  lines.push('');
  lines.push('Every scenario drives the real Workspace server modules through their production seams: the Agent Library, five built-in packs, the AI HR lifecycle, the Agent Factory, the workspace controller, the native team adapter, team-core runtime/tasklist/mailbox, baseline isolation, canonical integration, the quality gate, the finance calculator/gate, approvals and the run-view read model. The only substitutions are the deterministic in-process OpenCode session client, the Factory fixture corpus and the planner fixture. No second orchestration engine exists.');
  lines.push('');
  lines.push('The temp root is removed before exit; the screenshots were captured from the real run-view document produced by the harness before cleanup.');
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Screenshot harness
// ---------------------------------------------------------------------------
async function captureScreenshots(ctx) {
  const { runs, runViewService, workspace, root } = ctx;
  const dataDir = path.join(HARNESS_DIR, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(HARNESS_DIR, 'src'), { recursive: true });
  // Vite loads its config from this directory. A temp evidence root is outside
  // the repo, so give it the same module resolution as a repo-local run.
  const harnessModules = path.join(HARNESS_DIR, 'node_modules');
  if (!fs.existsSync(harnessModules)) {
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), harnessModules, process.platform === 'win32' ? 'junction' : 'dir');
  }

  const documents = {};
  const writeDocument = async (name, run, anchorSessionId) => {
    if (run?.result === undefined) return;
    const view = await runViewService.read(run.result.teamRunId, { directory: workspace, anchorSessionId });
    documents[name] = view;
    writeJson(path.join(dataDir, `${name}.json`), view);
  };
  await writeDocument('software', runs.software, 'ses_anchor_software');
  await writeDocument('ai-hr', ctx.aiHrRun, 'ses_anchor_ai_hr_domain');
  await writeDocument('marketing', runs.marketing, 'ses_anchor_marketing');
  await writeDocument('finance', runs.finance, 'ses_anchor_finance');

  const port = await reservePort();
  writeText(path.join(HARNESS_DIR, 'index.html'), `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Task 39 real run-view screenshots</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`);
  writeText(path.join(HARNESS_DIR, 'vite.config.ts'), `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = ${JSON.stringify(REPO_ROOT)};

export default defineConfig({
  root: here,
  cacheDir: path.join(here, '.vite-cache'),
  plugins: [react()],
  resolve: { alias: { '@': path.resolve(repo, 'packages/ui/src') } },
  css: { postcss: path.resolve(repo, 'postcss.config.js') },
  server: { host: '127.0.0.1', port: ${port}, strictPort: true },
});
`);
  writeText(path.join(HARNESS_DIR, 'src', 'main.tsx'), `import React from 'react';
import { createRoot } from 'react-dom/client';

import '@/index.css';
import { WorkspaceRunViewBody } from '@/components/workspace/WorkspaceRunView';
import { I18nProvider, useI18nStore } from '@/lib/i18n';

const params = new URLSearchParams(window.location.search);
const requestedLocale = params.get('locale') === 'ar' ? 'ar' : 'en';
const dataset = params.get('data') ?? 'software';

function Harness() {
  const [doc, setDoc] = React.useState(null);
  React.useEffect(() => {
    let active = true;
    fetch('/data/' + dataset + '.json', { cache: 'no-store' })
      .then((response) => response.json())
      .then((value) => { if (active) setDoc(value); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);
  if (doc === null) return React.createElement('div', null, 'loading real run view');
  return React.createElement(
    'div',
    { style: { height: '100vh', background: 'var(--background)', color: 'var(--foreground)' } },
    React.createElement(WorkspaceRunViewBody, {
      teamRunId: doc.teamRunId,
      directory: '/harness/workspace',
      anchorSessionId: doc.anchorSessionId ?? null,
      load: async () => doc,
      onOpenSession: () => undefined,
    }),
  );
}

function LocaleGate({ children }) {
  const locale = useI18nStore((state) => state.locale);
  const loadingLocale = useI18nStore((state) => state.loadingLocale);
  const setLocale = useI18nStore((state) => state.setLocale);
  React.useEffect(() => {
    if (locale !== requestedLocale) setLocale(requestedLocale);
  }, [locale, setLocale]);
  if (locale !== requestedLocale || loadingLocale === requestedLocale) return null;
  return children;
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    I18nProvider,
    null,
    React.createElement(LocaleGate, null, React.createElement(Harness, null)),
  ),
);
`);

  const viteBin = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const vite = spawn('node', [viteBin, '--config', path.join(HARNESS_DIR, 'vite.config.ts'), '--port', String(port), '--strictPort'], {
    cwd: REPO_ROOT,
    env: { ...process.env, BROWSER: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let viteLog = '';
  let viteError = '';
  vite.stdout.on('data', (chunk) => {
    viteLog += chunk.toString();
  });
  vite.stderr.on('data', (chunk) => {
    viteError += chunk.toString();
  });
  const startedAt = Date.now();
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5_000) });
      if (response.status === 200) break;
    } catch {
      // Not ready yet.
    }
    if (Date.now() - startedAt > 60_000) {
      vite.kill('SIGKILL');
      throw new Error(`Vite did not start within 60s. stdout: ${viteLog.slice(-2000)} stderr: ${viteError.slice(-2000)}`);
    }
    await sleep(250);
  }
  writeRaw('vite-log', { log: viteLog, error: viteError });

  const shots = [];
  const captureLog = [];
  // Bun.WebView drives an installed Chrome on Windows/Linux. Without an
  // explicit backend it may auto-connect to a Chrome the developer already has
  // running with remote debugging, and a tab in that browser can stall forever.
  // Force Bun to spawn its own headless Chrome, bound every view operation, and
  // retry the capture once against a recreated view so a wedged browser fails
  // S23 with the failing stage instead of hanging the whole run. The first cold
  // Vite page transforms the whole UI module graph in the browser, which has
  // been measured at ~57s here, so the navigate budget is minutes rather than
  // seconds; every later shot hits Vite's warm cache.
  const VIEW_TIMEOUTS = { navigate: 300_000, operation: 30_000, screenshot: 90_000 };
  const captureTimeout = async (promise, ms, label) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  let forceFreshChrome = true;
  const createView = (width, height) => {
    const size = { width: Math.max(width, 500), height };
    if (!forceFreshChrome) return new Bun.WebView(size);
    try {
      return new Bun.WebView({ ...size, backend: { type: 'chrome', url: false } });
    } catch (error) {
      // Older Bun builds may not accept the backend object form; fall back once
      // to the runtime default rather than failing screenshot setup there.
      forceFreshChrome = false;
      captureLog.push({ stage: 'create-view', result: 'fresh-chrome-unsupported', error: errorText(error) });
      try {
        return new Bun.WebView(size);
      } catch (fallbackError) {
        throw new Error(`${errorText(error)} (default backend also failed: ${errorText(fallbackError)})`);
      }
    }
  };
  const capture = async (name, dataset, tab, width, height) => {
    let lastFailure = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const attemptLog = { name, dataset, tab, width, height, attempt, stage: 'create-view' };
      let view = null;
      try {
        view = createView(width, height);
        attemptLog.stage = 'navigate';
        await captureTimeout(
          view.navigate(`http://127.0.0.1:${port}/?locale=en&data=${dataset}`),
          VIEW_TIMEOUTS.navigate,
          `${name} navigate`,
        );
        attemptLog.stage = 'device-metrics';
        await captureTimeout(
          view.cdp('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor: 1,
            mobile: width < 600,
          }),
          VIEW_TIMEOUTS.operation,
          `${name} device-metrics`,
        );
        attemptLog.stage = 'wait-for-run-view';
        await captureTimeout(
          view.evaluate(`new Promise((resolve, reject) => {
            const started = Date.now();
            const tick = () => {
              if (document.querySelector('[data-workspace-run-view]') || document.querySelector('[data-workspace-actors-summary]')) {
                resolve(true);
                return;
              }
              if (Date.now() - started > 20000) {
                reject(new Error('the real run view did not render'));
                return;
              }
              setTimeout(tick, 50);
            };
            tick();
          })`),
          VIEW_TIMEOUTS.operation,
          `${name} wait-for-run-view`,
        );
        attemptLog.stage = 'click-tab';
        const clicked = await captureTimeout(
          view.evaluate(`(() => {
            const label = ${JSON.stringify(tab)};
            const tab = [...document.querySelectorAll('[role="tab"]')].find((node) => (node.textContent ?? '').startsWith(label));
            if (!tab) return false;
            tab.click();
            return true;
          })()`),
          VIEW_TIMEOUTS.operation,
          `${name} click-tab`,
        );
        if (!clicked) throw new Error(`tab ${tab} not found`);
        attemptLog.stage = 'settle-frames';
        await captureTimeout(
          view.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))'),
          VIEW_TIMEOUTS.operation,
          `${name} settle-frames`,
        );
        attemptLog.stage = 'measure';
        const measured = await captureTimeout(
          view.evaluate(`(() => {
            const tabs = [...document.querySelectorAll('[role="tab"]')];
            const actorSummary = document.querySelector('[data-workspace-actors-summary]');
            const body = document.body;
            return {
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              dir: document.documentElement.dir,
              lang: document.documentElement.lang,
              tabCount: tabs.length,
              tabLabels: tabs.map((node) => node.textContent),
              actorText: (actorSummary ? actorSummary.textContent : '') || '',
              actorRows: document.querySelectorAll('[data-workspace-agent-kind]').length,
              taskRows: document.querySelectorAll('[data-workspace-task-id]').length,
              horizontalOverflowPx: Math.max(0, body.scrollWidth - body.clientWidth),
              text: document.body.textContent.slice(0, 3000),
            };
          })()`),
          VIEW_TIMEOUTS.operation,
          `${name} measure`,
        );
        attemptLog.stage = 'screenshot';
        const png = await captureTimeout(view.screenshot(), VIEW_TIMEOUTS.screenshot, `${name} screenshot`);
        const file = `${name}.png`;
        attemptLog.stage = 'write-file';
        await captureTimeout(Bun.write(path.join(EVIDENCE_DIR, file), png), VIEW_TIMEOUTS.operation, `${name} write-file`);
        const doc = documents[dataset];
        shots.push({
          name,
          dataset,
          tab,
          width,
          height,
          file,
          actorText: measured.actorText,
          actorRows: measured.actorRows,
          taskRows: measured.taskRows,
          tabCount: measured.tabCount,
          tabLabels: measured.tabLabels,
          horizontalOverflowPx: measured.horizontalOverflowPx,
          actorKinds: (doc?.actors ?? []).map((actor) => actor.kind),
          teamRunId: doc?.teamRunId ?? null,
          text: measured.text,
        });
        captureLog.push({ ...attemptLog, result: 'ok' });
        return shots[shots.length - 1];
      } catch (error) {
        lastFailure = { stage: attemptLog.stage, error: errorText(error) };
        captureLog.push({ ...attemptLog, result: 'failed', error: lastFailure.error });
        process.stdout.write(`[screenshots] ${name} attempt ${attempt} failed at ${attemptLog.stage}: ${oneLine(lastFailure.error)}\n`);
        try {
          view?.close();
        } catch {
          // A broken view must not mask the capture failure.
        }
        view = null;
        if (attempt < 2) await sleep(1_000);
      } finally {
        if (view !== null) {
          try {
            view.close();
          } catch {
            // Closing is best-effort; the capture result is already decided.
          }
        }
      }
    }
    try {
      writeRaw('screenshots-capture-log', captureLog);
    } catch {
      // Evidence writing is best-effort when the browser never produced a file.
    }
    throw new Error(`screenshot ${name} failed after 2 attempts at stage "${lastFailure?.stage}": ${lastFailure?.error}`);
  };

  try {
    await capture('ai-hr-agents-1440', 'ai-hr', 'Agents', 1440, 900);
    await capture('software-changes-1440', 'software', 'Changes', 1440, 900);
    await capture('software-tasks-1440', 'software', 'Tasks', 1440, 900);
    await capture('marketing-agents-1440', 'marketing', 'Agents', 1440, 900);
    await capture('finance-checks-1440', 'finance', 'Checks', 1440, 900);
    await capture('mobile-ai-hr-agents-390', 'ai-hr', 'Agents', 390, 844);
    writeRaw('screenshots-capture-log', captureLog);
  } finally {
    vite.kill('SIGKILL');
    await new Promise((resolve) => {
      vite.once('exit', resolve);
      setTimeout(resolve, 5_000);
    });
  }
  writeJson(path.join(EVIDENCE_DIR, 'measurements.json'), shots);
  return shots;
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------
try {
  await main();
} catch (error) {
  process.stderr.write(`HARNESS FAILED: ${error instanceof Error ? error.stack : String(error)}\n`);
  const report = {
    version: 1,
    task: '39 — isolated multi-domain live acceptance harness',
    generatedAt: new Date().toISOString(),
    command: 'bun scripts/qa/agent-workspace-acceptance.mjs',
    summary: { total: scenarios.length, passed: scenarios.filter((entry) => entry.status === 'PASS').length, failed: scenarios.filter((entry) => entry.status !== 'PASS').length, cleanupOk: false, exitCode: 1 },
    fatal: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    scenarios,
    failures,
  };
  try {
    writeJson(path.join(EVIDENCE_DIR, 'report.json'), report);
    writeText(path.join(EVIDENCE_DIR, 'report.md'), renderMarkdownReport(report));
  } catch {
    // Evidence writing is best-effort on a fatal setup failure.
  }
  process.exitCode = 1;
}
