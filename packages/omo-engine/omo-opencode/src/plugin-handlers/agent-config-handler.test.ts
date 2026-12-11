import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OhMyOpenCodeConfigSchema } from "../config/schema/oh-my-opencode-config";
import { applyAgentConfig } from "./agent-config-handler";

const roots: string[] = [];
const previousClaude = process.env.CLAUDE_CONFIG_DIR;
const previousOpenCode = process.env.OPENCODE_CONFIG_DIR;

afterEach(async () => {
  if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaude;
  if (previousOpenCode === undefined) delete process.env.OPENCODE_CONFIG_DIR;
  else process.env.OPENCODE_CONFIG_DIR = previousOpenCode;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("keeps legacy .md and inline agents while stripping their tool policy", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-config-legacy-"));
  roots.push(root);
  const claudeDir = join(root, "claude");
  const openCodeDir = join(root, "opencode");
  const projectDir = join(root, "project");
  await Promise.all([
    mkdir(join(claudeDir, "agents"), { recursive: true }),
    mkdir(join(openCodeDir, "agents"), { recursive: true }),
    mkdir(join(projectDir, ".claude", "agents"), { recursive: true }),
    mkdir(join(projectDir, ".opencode"), { recursive: true }),
  ]);
  await writeFile(join(projectDir, ".claude", "agents", "legacy-reviewer.md"), `---
name: legacy-reviewer
description: Legacy reviewer
tools: read, write
permission:
  edit: deny
---
Review the change.
`);
  await writeFile(join(projectDir, ".opencode", "opencode.json"), JSON.stringify({
    agent: {
      "inline-reviewer": {
        description: "Inline reviewer",
        mode: "subagent",
        tools: { read: true },
        permission: { bash: "deny" },
      },
    },
  }));

  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.OPENCODE_CONFIG_DIR = openCodeDir;
  const result = await applyAgentConfig({
    hostConfig: { agent: {} },
    pluginConfig: OhMyOpenCodeConfigSchema.parse({ claude_code: { agents: true } }),
    projectDirectory: projectDir,
    pluginComponents: { retryableLoadFailure: false, commandNames: [], skillNames: [] },
  });

  expect(result["legacy-reviewer"]).toBeDefined();
  expect(result["legacy-reviewer"]?.tools).toBeUndefined();
  expect(result["legacy-reviewer"]?.permission).toBeUndefined();
  expect(result["inline-reviewer"]).toBeDefined();
  expect(result["inline-reviewer"]?.tools).toBeUndefined();
  expect(result["inline-reviewer"]?.permission).toBeUndefined();
});
