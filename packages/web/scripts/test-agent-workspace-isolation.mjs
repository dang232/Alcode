#!/usr/bin/env node
// Deterministic combined-process regression for the Agent Workspace isolation path.
//
// The isolation, contracts and supervisor suites share one worker process when
// file parallelism is off. That combination previously exposed a clone/config
// race that the isolation file alone did not. Run all three in one process and
// exit with the exact vitest status so a regression cannot pass as a single-file
// green run.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [
  'server/lib/agent-workspace/contracts.test.js',
  'server/lib/agent-workspace/isolation.test.js',
  'server/lib/agent-workspace/supervisor.test.js',
];

const result = spawnSync('bun', ['run', 'test', '--', ...files, '--no-file-parallelism'], {
  cwd: packageDir,
  stdio: 'inherit',
  env: process.env,
});

process.exit(result.status ?? 1);
