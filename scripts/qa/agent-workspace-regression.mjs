#!/usr/bin/env node
/**
 * One command for the Agent Workspace security, identity, snapshot, isolation
 * and regression matrix (plan task 40).
 *
 * Every layer is an existing owning suite; nothing is re-implemented here. The
 * suite creates its fixtures in the OS temp directory, never reads repository
 * `.omo` files, and resolves every path from this file, so a clean checkout is
 * enough.
 *
 *   bun scripts/qa/agent-workspace-regression.mjs
 *   bun scripts/qa/agent-workspace-regression.mjs --list
 *   bun scripts/qa/agent-workspace-regression.mjs --only snapshot
 *   bun scripts/qa/agent-workspace-regression.mjs --evidence-dir .omo/evidence/agent-workspace/task-40
 *
 * Exit codes: 0 every layer PASS; 3 at least one scenario BLOCKED and none
 * failed; 1 a layer failed. A BLOCKED layer is never reported as PASS: the
 * known Phase 0 residual is printed by name, with its raw evidence.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveBunExecutable } from '../lib/bun-executable.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bun = resolveBunExecutable();
const COMMAND_TIMEOUT_MS = 15 * 60 * 1000;
const OUTPUT_LIMIT = 5 * 1024 * 1024;

const args = process.argv.slice(2);
const readOption = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1] ?? null;
};
const evidenceDir = readOption('--evidence-dir');
const only = readOption('--only');

/** A vitest file list run serially in one worker (the suites mutate process env). */
const web = (files, extraArgs = []) => ({
  label: 'web vitest',
  cwd: path.join(repoRoot, 'packages/web'),
  bin: bun,
  args: ['run', 'test', '--', ...files.map((file) => `server/lib/${file}`), '--no-file-parallelism', ...extraArgs],
  files: files.map((file) => path.join(repoRoot, 'packages/web/server/lib', file)),
});

/** A bun:test file list in one package. */
const bunTest = (packageDir, files) => ({
  label: `bun test ${packageDir}`,
  cwd: path.join(repoRoot, packageDir),
  bin: bun,
  args: ['test', ...files],
  files: files.map((file) => path.join(repoRoot, packageDir, file)),
});

const script = (relativePath, extraArgs = [], options = {}) => ({
  label: relativePath,
  cwd: repoRoot,
  bin: bun,
  args: [relativePath, ...extraArgs],
  files: [path.join(repoRoot, relativePath)],
  ...options,
});

const capabilityFiles = [
  'capability-api/routes.test.js',
  'capability-api/identity.test.js',
  'capability-api/ownership.test.js',
  'capability-api/mount.test.js',
  'capability-api/index.test.js',
  'capability-api/network.test.js',
  'capability-api/runtime.test.js',
  'capability-api/task-proxy.test.js',
  'capability-api/task-starter.test.js',
  'capability-api/real-process.test.js',
  'security/bind-host.test.js',
  'security/request-security.test.js',
];

const uiFiles = [
  'src/lib/i18n/messages/agent-workspace.i18n.test.ts',
  'src/lib/i18n/messages.test.ts',
  'src/lib/workspace/workspaceRunView.test.ts',
  'src/lib/workspace/workspaceApprovalApi.test.ts',
  'src/components/workspace/WorkspaceRunView.test.tsx',
  'src/components/chat/composer/workspace/useAgentWorkspaceComposer.test.tsx',
  'src/components/chat/composer/workspace/ComposerFooter.workspace.test.tsx',
];

const LAYERS = [
  {
    name: 'security.credential-identity',
    commands: [web(capabilityFiles)],
  },
  {
    name: 'security.agent-tool-callback',
    commands: [web(['agent-tool/runtime.test.js'])],
  },
  {
    name: 'security.agent-tool-caller-binding',
    commands: [script('scripts/qa/agent-workspace-mcp-token-probe.mjs', evidenceDir ? ['--evidence', path.join(evidenceDir, 'raw')] : [], { blockedExitCodes: [3] })],
  },
  {
    name: 'environment.shared-tool-mcp',
    commands: [
      web(['agent-workspace/tool-environment.test.js', 'agent-workspace/controller.test.js']),
      bunTest('packages/omo-engine/omo-opencode', [
        'src/shared/agent-tool-policy.test.ts',
        'src/plugin/tool-registry.test.ts',
        'src/plugin-handlers/tool-config-handler.test.ts',
        'src/create-tools.dispatch.test.ts',
      ]),
    ],
  },
  {
    name: 'snapshots.definition',
    commands: [web([
      'agent-workspace/library.test.js',
      'agent-workspace/sessions.test.js',
      'agent-workspace/teams-run.test.js',
    ])],
  },
  {
    name: 'isolation-and-recovery.combined-process',
    commands: [
      script('packages/web/scripts/test-agent-workspace-isolation.mjs'),
      web(['agent-workspace/controller.isolation.test.js']),
    ],
  },
  {
    name: 'finance.known-answer',
    commands: [web([
      'agent-workspace/finance-calc.test.js',
      'agent-workspace/finance-pack.test.js',
    ])],
  },
  {
    name: 'concurrency.claims-caps',
    commands: [
      web(['agent-workspace/controller.caps.test.js']),
      bunTest('packages/omo-engine/team-core', [
        'src/team-tasklist/claim.test.ts',
        'src/team-tasklist/admission.test.ts',
        'src/team-tasklist/graph.test.ts',
        'src/team-tasklist/dependencies.test.ts',
      ]),
    ],
  },
  {
    name: 'gate.approval',
    commands: [web([
      'agent-workspace/revision.test.js',
      'agent-workspace/quality-gate.test.js',
      'agent-workspace/approvals.test.js',
      'agent-workspace/approvals-routes.test.js',
    ])],
  },
  {
    name: 'messaging.membership',
    commands: [
      bunTest('packages/omo-engine/omo-opencode', ['src/team/messaging.test.ts']),
      bunTest('packages/omo-engine/team-core', [
        'src/team-mailbox/send.test.ts',
        'src/team-mailbox/poll.test.ts',
        'src/team-mailbox/consumed-ledger.test.ts',
      ]),
    ],
  },
  {
    name: 'regression.solo-legacy-double',
    commands: [web([
      'session-goal/create.test.js',
      'session-goal/runtime.test.js',
      'message-queue/runtime.test.js',
      'scheduled-tasks/runtime.test.js',
      'alcode-sessions/fork-inheritance.test.js',
    ])],
  },
  {
    name: 'regression.ui-i18n',
    commands: uiFiles.map((file) => ({
      label: `ui bun test ${file}`,
      cwd: path.join(repoRoot, 'packages/ui'),
      bin: bun,
      args: ['test', file],
    })),
  },
  {
    name: 'performance.large-run',
    commands: [web(['agent-workspace/large-run.performance.test.js'], ['--disableConsoleIntercept'])],
  },
];

const selected = only === null ? LAYERS : LAYERS.filter((layer) => layer.name.includes(only));
if (args.includes('--list')) {
  for (const layer of LAYERS) console.log(layer.name);
  process.exit(0);
}
if (selected.length === 0) {
  console.error(`no layer matches ${JSON.stringify(only)}`);
  process.exit(1);
}

// A renamed or deleted owning suite must fail the run, not silently shrink it.
const missingFiles = [];
for (const layer of selected) {
  for (const command of layer.commands) {
    for (const file of command.files ?? []) {
      if (!existsSync(file)) missingFiles.push({ layer: layer.name, file: path.relative(repoRoot, file) });
    }
  }
}
if (missingFiles.length > 0) {
  for (const missing of missingFiles) console.error(`MISSING ${missing.layer}: ${missing.file}`);
  process.exit(1);
}

const runCommand = (command, logPath) => new Promise((resolve) => {
  const env = {
    ...process.env,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CI: '1',
  };
  const child = spawn(command.bin, command.args, {
    cwd: command.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  let truncated = false;
  let timedOut = false;
  const append = (chunk) => {
    output += chunk;
    if (output.length > OUTPUT_LIMIT) {
      output = output.slice(-OUTPUT_LIMIT);
      truncated = true;
    }
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  const killTree = () => {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      return;
    }
    child.kill('SIGKILL');
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killTree();
  }, COMMAND_TIMEOUT_MS);

  child.on('error', (error) => {
    clearTimeout(timer);
    if (logPath) writeFileSync(logPath, `${output}\n${error.stack ?? error.message}\n`);
    resolve({ code: 1, output: `${output}\n${error.message}`, timedOut, truncated });
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    const text = timedOut ? `${output}\n[command killed after ${COMMAND_TIMEOUT_MS / 1000}s]` : output;
    if (logPath) writeFileSync(logPath, text);
    resolve({ code: code ?? 1, output: text, timedOut, truncated });
  });
});

const commandsFor = (layer) => layer.commands.map((command) => ({
  ...command,
  display: [command.bin === bun ? 'bun' : command.bin, ...command.args].join(' '),
}));

const startedAt = Date.now();
const results = [];

for (const [index, layer] of selected.entries()) {
  const layerStartedAt = Date.now();
  const commands = commandsFor(layer);
  let status = 'PASS';
  const commandResults = [];
  console.log(`\n=== ${layer.name} (${index + 1}/${selected.length}) ===`);

  for (const [commandIndex, command] of commands.entries()) {
    console.log(`  running ${command.display}`);
    const logPath = evidenceDir
      ? path.join(evidenceDir, 'raw', `${String(index + 1).padStart(2, '0')}-${layer.name}-${commandIndex + 1}.log`)
      : null;
    if (logPath) mkdirSync(path.dirname(logPath), { recursive: true });
    const result = await runCommand(command, logPath);
    const blocked = (command.blockedExitCodes ?? []).includes(result.code);
    const commandStatus = result.code === 0 ? 'PASS' : blocked ? 'BLOCKED' : 'FAIL';
    commandResults.push({
      display: command.display,
      code: result.code,
      status: commandStatus,
      timedOut: result.timedOut,
      log: logPath,
    });
    if (commandStatus === 'FAIL') {
      status = 'FAIL';
      console.error(`  FAIL (exit ${result.code})${result.log ? ` log: ${logPath}` : ''}`);
      const tail = result.output.split(/\r?\n/).slice(-80).join('\n');
      if (tail.trim()) console.error(tail);
      break;
    }
    if (commandStatus === 'BLOCKED') {
      if (status !== 'FAIL') status = 'BLOCKED';
      console.error(`  BLOCKED (exit ${result.code})${result.log ? ` log: ${logPath}` : ''}`);
      const tail = result.output.split(/\r?\n/).slice(-30).join('\n');
      if (tail.trim()) console.error(tail);
      continue;
    }
    console.log(`  PASS (exit 0)${result.log ? ` log: ${logPath}` : ''}`);
  }

  const seconds = ((Date.now() - layerStartedAt) / 1000).toFixed(1);
  if (status === 'FAIL') console.error(`--- ${layer.name}: FAIL after ${seconds}s`);
  else if (status === 'BLOCKED') console.error(`--- ${layer.name}: BLOCKED after ${seconds}s`);
  else console.log(`--- ${layer.name}: PASS after ${seconds}s`);
  results.push({ name: layer.name, status, seconds: Number(seconds), commands: commandResults });
  if (status === 'FAIL') break;
}

const overall = results.some((result) => result.status === 'FAIL')
  ? 'FAIL'
  : results.some((result) => result.status === 'BLOCKED')
    ? 'BLOCKED'
    : 'PASS';

console.log('\n===== Agent Workspace regression summary =====');
for (const result of results) {
  console.log(`${result.status.padEnd(7)} ${result.name} (${result.seconds}s)`);
}
const skipped = LAYERS.filter((layer) => !selected.includes(layer));
if (skipped.length > 0) console.log(`(not selected: ${skipped.map((layer) => layer.name).join(', ')})`);
console.log(`overall: ${overall} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
if (overall === 'BLOCKED') console.log('A BLOCKED layer is a proven residual, not a pass; see its log and the evidence README.');

if (evidenceDir) {
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(path.join(evidenceDir, 'run-summary.json'), `${JSON.stringify({
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    overall,
    results,
  }, null, 2)}\n`);
  console.log(`evidence: ${evidenceDir}`);
}

process.exit(overall === 'PASS' ? 0 : overall === 'BLOCKED' ? 3 : 1);
