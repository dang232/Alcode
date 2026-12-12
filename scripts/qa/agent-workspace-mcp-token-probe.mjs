#!/usr/bin/env node
/**
 * Real-process probe for the agent-tool credential boundary.
 *
 * The managed OpenCode child needs `ALCODE_AGENT_TOOL_TOKEN` to call back into
 * Alcode. OpenCode spawns local MCP servers as child processes, so anything
 * left in that environment is inherited. This probe reproduces the chain with
 * three real processes:
 *
 *   probe server (Alcode) -> OpenCode child stand-in -> MCP server stand-in
 *
 * The child stand-in loads the generated plugin exactly as OpenCode does. That
 * load captures the token in memory and removes it from the environment before
 * any tool or MCP process exists. The plugin then signs one short-lived,
 * session-bound caller credential per call; the host refuses a credential
 * whose session does not match the request body.
 *
 * The probe proves, with real processes:
 *   - the OpenCode child received the token;
 *   - the MCP subprocess inherited no token and no callback URL;
 *   - the owning session is accepted with its caller credential;
 *   - a credential for that session cannot name a foreign session;
 *   - a bearer token without a caller credential is refused.
 *
 * Exit codes: 0 PASS, 3 BLOCKED (the old inherited-token residual is still
 * exploitable), 1 FAIL (setup or an unexpected result). The token is never
 * printed; only a SHA-256 fingerprint leaves the processes.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';

import { createAgentToolRuntime } from '../../packages/web/server/lib/agent-tool/runtime.js';

const OWN_SESSION = 'ses_probe_own';
const FOREIGN_SESSION = 'ses_probe_foreign';
const OUTPUT_MARKER = 'AGENT_TOOL_PROBE_RESULT ';

const grandchildSource = `
const url = process.env.ALCODE_AGENT_TOOL_URL;
const token = process.env.ALCODE_AGENT_TOOL_TOKEN;
const capabilityUrl = process.env.OMO_CAPABILITY_URL;
const capabilityToken = process.env.OMO_CAPABILITY_TOKEN;

let status = null;
if (url) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ sessionID: process.env.PROBE_FOREIGN_SESSION, input: { action: 'projects.list' } }),
  });
  status = response.status;
  await response.text();
}

process.stdout.write(JSON.stringify({ hasUrl: Boolean(url), hasToken: Boolean(token), hasCapabilityUrl: Boolean(capabilityUrl), hasCapabilityToken: Boolean(capabilityToken), status }));
`;

const childSource = `
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const initialToken = process.env.ALCODE_AGENT_TOOL_TOKEN;
const initialUrl = process.env.ALCODE_AGENT_TOOL_URL;
const initialCapabilityToken = process.env.OMO_CAPABILITY_TOKEN;
const initialCapabilityUrl = process.env.OMO_CAPABILITY_URL;

// The generated plugin captures the token and removes it from process.env at
// module load, before any MCP process can inherit it.
await import(pathToFileURL(process.env.PROBE_PLUGIN).href);
const omoBundle = process.env.PROBE_OMO_BUNDLE;
if (omoBundle) {
  try {
    const omo = await import(pathToFileURL(omoBundle).href);
    const setup = omo.default?.setup;
    if (setup instanceof Function) {
      const noop = async () => ({ dispose: () => {} });
      await setup({
        location: { directory: process.cwd() },
        options: {},
        agent: { transform: noop },
        tool: { transform: noop, hook: noop },
        session: { hook: noop },
        command: { transform: noop },
        skill: { transform: noop },
        mcp: { transform: noop },
        event: { subscribe: async function* () {} },
      }).catch(() => undefined);
    }
  } catch {}
}
const afterLoad = {
  url: process.env.ALCODE_AGENT_TOOL_URL ?? null,
  token: process.env.ALCODE_AGENT_TOOL_TOKEN ?? null,
  capabilityUrl: process.env.OMO_CAPABILITY_URL ?? null,
  capabilityToken: process.env.OMO_CAPABILITY_TOKEN ?? null,
};

const signCaller = (sessionID) => {
  const issuedAt = Date.now();
  const payload = Buffer.from(JSON.stringify({ v: 1, sub: sessionID, iat: issuedAt, exp: issuedAt + 60000 }), 'utf8').toString('base64url');
  const signature = createHmac('sha256', initialToken).update('agt1.' + payload).digest('base64url');
  return 'agt1.' + payload + '.' + signature;
};

const post = async (sessionID, caller) => {
  const headers = { 'content-type': 'application/json' };
  if (initialToken) headers.authorization = 'Bearer ' + initialToken;
  if (caller) headers['x-alcode-agent-tool-caller'] = caller;
  const response = await fetch(initialUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ sessionID, input: { action: 'projects.list' } }),
  });
  const body = await response.text();
  let ok = false;
  try { ok = JSON.parse(body)?.ok === true; } catch {}
  return { status: response.status, ok };
};

const ownCaller = signCaller(process.env.PROBE_OWN_SESSION);
const own = await post(process.env.PROBE_OWN_SESSION, ownCaller);
const foreign = await post(process.env.PROBE_FOREIGN_SESSION, ownCaller);
const tokenOnly = await post(process.env.PROBE_OWN_SESSION, null);

const mcpChild = spawn(process.execPath, [process.env.PROBE_MCP_SCRIPT], {
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let mcpOut = '';
let mcpErr = '';
mcpChild.stdout.setEncoding('utf8');
mcpChild.stderr.setEncoding('utf8');
mcpChild.stdout.on('data', (chunk) => { mcpOut += chunk; });
mcpChild.stderr.on('data', (chunk) => { mcpErr += chunk; });
const mcpExit = await new Promise((resolve) => mcpChild.on('close', (code) => resolve(code ?? 1)));

process.stdout.write('AGENT_TOOL_PROBE_RESULT ' + JSON.stringify({
  initialTokenPresent: Boolean(initialToken),
  initialTokenFingerprint: initialToken ? createHash('sha256').update(initialToken).digest('hex') : null,
  initialCapabilityPresent: Boolean(initialCapabilityToken) && Boolean(initialCapabilityUrl),
  afterLoad,
  own,
  foreign,
  tokenOnly,
  mcp: {
    exitCode: mcpExit,
    stderr: mcpErr.trim(),
    result: mcpOut.trim() ? JSON.parse(mcpOut.trim()) : null,
  },
}) + '\\n');
`;

const fingerprint = (value) => createHash('sha256').update(value).digest('hex');

const runProcess = (scriptPath, env) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  });
  let stdout = '';
  let stderr = '';
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    reject(new Error('the agent-tool probe process did not finish within 30s'));
  }, 30_000);
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    resolve({ code, stdout, stderr });
  });
});

const parseChildOutput = (stdout) => {
  const line = stdout.split(/\r?\n/).reverse().find((entry) => entry.startsWith(OUTPUT_MARKER));
  if (line === undefined) return null;
  return JSON.parse(line.slice(OUTPUT_MARKER.length));
};

const writeEvidence = async (directory, payload) => {
  if (!directory) return;
  await fsPromises.mkdir(directory, { recursive: true });
  await fsPromises.writeFile(
    path.join(directory, 'mcp-token-probe.json'),
    `${JSON.stringify(payload, null, 2)}\n`,
  );
};

const main = async () => {
  const evidenceIndex = process.argv.indexOf('--evidence');
  const evidenceDirectory = evidenceIndex === -1 ? null : process.argv[evidenceIndex + 1];

  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'alcode-agent-tool-probe-'));
  const app = express();
  const server = createServer(app);
  const calls = [];
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('the probe server has no port');

    const runtime = createAgentToolRuntime({
      crypto,
      fsPromises,
      path,
      instanceDir: root,
      getActivePort: () => address.port,
      executeAction: async (action, input, directory, options) => {
        calls.push({
          action,
          directory,
          contextSessionId: options?.contextSessionId ?? null,
        });
        return { probe: true };
      },
      resolveSessionDirectory: async () => root,
    });
    runtime.registerRoutes(app, express);
    await runtime.materializePlugin({
      includeControl: true,
      includeWeb: false,
      includeMemory: false,
      includeKnowledge: false,
      includeNotify: false,
      includeRender: false,
      includeSchedule: false,
    });

    // What a managed OpenCode child start puts into the child environment.
    const managedEnv = runtime.createChildEnv();
    const pluginPath = path.join(root, 'agent-tool', 'alcode-agent-tool', 'index.js');
    const grandchildPath = path.join(root, 'mcp-stand-in.mjs');
    const childPath = path.join(root, 'opencode-child-stand-in.mjs');
    await fsPromises.writeFile(grandchildPath, grandchildSource);
    await fsPromises.writeFile(childPath, childSource);

    const expectedToken = managedEnv.ALCODE_AGENT_TOOL_TOKEN;
    const childEnv = {
      ...process.env,
      ...managedEnv,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      PROBE_PLUGIN: pluginPath,
      PROBE_MCP_SCRIPT: grandchildPath,
      PROBE_OWN_SESSION: OWN_SESSION,
      PROBE_FOREIGN_SESSION: FOREIGN_SESSION,
      PROBE_OMO_BUNDLE: fileURLToPath(new URL('../../packages/web/server/lib/omo-native/setup.bundle.js', import.meta.url)),
      OMO_CAPABILITY_URL: 'http://127.0.0.1:9',
      OMO_CAPABILITY_TOKEN: 'probe-capability-token',
    };
    const { code, stdout, stderr } = await runProcess(childPath, childEnv);
    const child = parseChildOutput(stdout);

    const initialTokenPresent = child?.initialTokenPresent === true;
    const tokenFingerprintMatches = child?.initialTokenFingerprint === fingerprint(expectedToken);
    const afterLoadCleared = child?.afterLoad?.url === null
      && child?.afterLoad?.token === null
      && child?.afterLoad?.capabilityUrl === null
      && child?.afterLoad?.capabilityToken === null;
    const mcpHasToken = child?.mcp?.result?.hasToken === true;
    const mcpHasUrl = child?.mcp?.result?.hasUrl === true;
    const mcpHasCapabilityToken = child?.mcp?.result?.hasCapabilityToken === true;
    const mcpHasCapabilityUrl = child?.mcp?.result?.hasCapabilityUrl === true;
    const ownAccepted = child?.own?.ok === true;
    const foreignAccepted = child?.foreign?.ok === true
      && calls.some((call) => call.contextSessionId === FOREIGN_SESSION);
    const tokenOnlyRejected = child?.tokenOnly?.status === 401;

    const evidence = {
      scenario: 'agent-tool-caller-session-binding',
      ownSession: OWN_SESSION,
      foreignSession: FOREIGN_SESSION,
      childExitCode: code,
      initialTokenPresent,
      tokenFingerprintMatches,
      initialCapabilityPresent: child?.initialCapabilityPresent === true,
      afterLoadCleared,
      mcpHasToken,
      mcpHasUrl,
      mcpHasCapabilityToken,
      mcpHasCapabilityUrl,
      ownAccepted,
      foreignAccepted,
      tokenOnlyRejected,
      executeActionCalls: calls.map((call) => ({
        action: call.action,
        contextSessionId: call.contextSessionId,
      })),
      stderr: stderr.trim(),
    };

    let status;
    let reason;
    if (!initialTokenPresent || !tokenFingerprintMatches || !ownAccepted) {
      status = 'FAIL';
      reason = 'the positive control failed: the owning-session call with the minted token was not accepted';
    } else if (!afterLoadCleared || mcpHasToken || mcpHasUrl || mcpHasCapabilityToken || mcpHasCapabilityUrl) {
      status = 'BLOCKED';
      reason = 'the managed child still exposes the agent-tool or capability token/URL to its MCP subprocess';
    } else if (foreignAccepted || !tokenOnlyRejected) {
      status = 'BLOCKED';
      reason = 'a valid credential still acted for a different session';
    } else {
      status = 'PASS';
      reason = 'the owning session is accepted, the foreign session and a bare token are refused, and the MCP subprocess inherits no token';
    }

    const result = { status, reason, evidence };
    await writeEvidence(evidenceDirectory, result);
    console.log(`${status} agent-tool-caller-session-binding: ${reason}`);
    console.log(JSON.stringify({
      initialTokenPresent,
      tokenFingerprintMatches,
      initialCapabilityPresent: child?.initialCapabilityPresent === true,
      afterLoadCleared,
      mcpHasToken,
      mcpHasUrl,
      mcpHasCapabilityToken,
      mcpHasCapabilityUrl,
      ownAccepted,
      foreignAccepted,
      tokenOnlyRejected,
      executeActionCalls: evidence.executeActionCalls,
    }, null, 2));

    process.exitCode = status === 'PASS' ? 0 : status === 'BLOCKED' ? 3 : 1;
  } catch (error) {
    const payload = {
      scenario: 'agent-tool-caller-session-binding',
      status: 'FAIL',
      reason: error instanceof Error ? error.message : String(error),
    };
    await writeEvidence(evidenceDirectory, payload);
    console.error(`FAIL agent-tool-caller-session-binding: ${payload.reason}`);
    process.exitCode = 1;
  } finally {
    await stop();
    await fsPromises.rm(root, { recursive: true, force: true });
  }
};

await main();
