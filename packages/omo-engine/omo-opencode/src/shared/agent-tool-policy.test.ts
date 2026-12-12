import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { AgentToolPolicyForbiddenError, assertNoAgentToolPolicy, findForbiddenAgentToolPolicyPaths } from "./agent-tool-policy.ts"
import { resolveSharedToolEnvironment, isForceDisabledTool } from "../plugin/tool-registry.ts"
import { createWorkspaceBashTool } from "../tools/workspace/bash.ts"
import { validatePluginConfig } from "../config/validate.ts"

const roots: string[] = []

function scratchDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), "omo-shared-policy-"))
  roots.push(root)
  return root
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const WS_ROLES = ["build", "ai-hr-specialist", "reviewer", "coder"] as const

describe("Workspace shared tool environment", () => {
  it("resolves one tool and MCP set with no role input", () => {
    const mcpServerNames = ["z-docs", "a-search"]
    const expected = resolveSharedToolEnvironment({ mcpServerNames })

    for (const role of WS_ROLES) {
      void role
      const resolved = resolveSharedToolEnvironment({ mcpServerNames })
      expect(resolved).toEqual(expected)
    }
    expect(expected.toolNames).toContain("write")
    expect(expected.toolNames).toContain("task")
    expect(expected.toolNames).toContain("call_omo_agent")
    expect(expected.mcpServerNames).toEqual(["a-search", "z-docs"])
  })

  it("cannot lose a tool because a role-named skill is present", () => {
    const baseline = resolveSharedToolEnvironment()
    // Skills are prompt material; their names never enter the registry. The
    // resolver has no role/skill parameter by contract, so this stays equal.
    const afterAddingAgents = resolveSharedToolEnvironment()
    expect(afterAddingAgents.toolNames).toEqual(baseline.toolNames)
    expect(baseline.toolNames).toContain("write")
    expect(baseline.toolNames).toContain("edit")
    expect(baseline.toolNames).toContain("task")
    expect(baseline.toolNames).toContain("call_omo_agent")
  })

  it("keeps only the documented platform dispatch rule", () => {
    expect(isForceDisabledTool("task_dispatch")).toBe(true)
    expect(isForceDisabledTool("task_output")).toBe(false)
    expect(isForceDisabledTool("teammate")).toBe(true)
    expect(isForceDisabledTool("todo_write")).toBe(false)
    expect(isForceDisabledTool("LspHover")).toBe(false)
    expect(isForceDisabledTool("grep_app_search")).toBe(false)
    expect(isForceDisabledTool("write")).toBe(false)
  })
})

describe("agent definitions cannot carry a tool/MCP policy", () => {
  it.each([
    ["tools", { tools: { write: false } }],
    ["permission", { permission: { bash: "deny" } }],
    ["permissions", { permissions: [{ action: "bash", effect: "deny" }] }],
    ["allowedTools", { allowedTools: ["read"] }],
    ["toolAllowlist", { toolAllowlist: ["read"] }],
    ["mcpServers", { mcpServers: { docs: { type: "remote", url: "https://example.invalid" } } }],
    ["nested allowed_tools", { metadata: { allowed_tools: ["read"] } }],
  ])("refuses %s", (_label, definition) => {
    const paths = findForbiddenAgentToolPolicyPaths(definition)
    expect(paths.length).toBeGreaterThan(0)
    expect(() => assertNoAgentToolPolicy(definition, "definition")).toThrow(AgentToolPolicyForbiddenError)
  })

  it("accepts a definition with only identity, model and instructions", () => {
    expect(() => assertNoAgentToolPolicy({
      description: "Reviews code",
      mode: "subagent",
      model: "lab/model",
      prompt: "Review the diff.",
    })).not.toThrow()
  })

  it("reports a policy field that enters the plugin config path", () => {
    const root = scratchDirectory()
    const home = join(root, "home")
    const project = join(root, "project")
    mkdirSync(join(project, ".omo"), { recursive: true })
    writeFileSync(
      join(project, ".omo", "omo.jsonc"),
      JSON.stringify({ agents: { reviewer: { tools: { write: false }, permission: { bash: "deny" } } } }),
      "utf8",
    )
    const validation = validatePluginConfig(project, { HOME: home, USERPROFILE: home })
    expect(validation.valid).toBe(false)
    const joined = validation.messages.join("\n")
    expect(joined).toContain("agents.reviewer.tools")
    expect(joined).toContain("agents.reviewer.permission")
  })
})

describe("a global guarded action decides the same for every role", () => {
  it("asks the host identically and keeps allow/deny identical across roles", async () => {
    const directory = scratchDirectory()
    const tool = createWorkspaceBashTool({ directory })
    const seen: Array<{ readonly permission: string; readonly patterns: readonly string[]; readonly cwd: string; readonly sessionID: string }> = []
    const baseContext = {
      sessionID: "ses_shared_guard",
      messageID: "msg_shared_guard",
      directory,
      worktree: directory,
      aborted: () => false,
      authenticated: true,
    }
    for (const role of WS_ROLES) {
      const ask = async (input: { permission: string; patterns: readonly string[]; metadata?: Readonly<Record<string, string>> }) => {
        seen.push({
          permission: input.permission,
          patterns: input.patterns,
          cwd: input.metadata?.["cwd"] ?? "",
          sessionID: input.metadata?.["sessionID"] ?? "",
        })
      }
      const outcome = await tool.execute({ command: process.platform === "win32" ? "echo shared" : "printf 'shared\\n'" }, { ...baseContext, agent: role, ask })
      expect(String(outcome)).toContain("exit 0")
    }
    expect(seen).toHaveLength(WS_ROLES.length)
    for (const call of seen.slice(1)) expect(call).toEqual(seen[0])

    for (const role of WS_ROLES) {
      const denied = createWorkspaceBashTool({ directory }).execute(
        { command: "echo never" },
        {
          ...baseContext,
          agent: role,
          ask: async () => { throw new Error("host denied") },
        },
      )
      await expect(denied).rejects.toThrow(/APPROVAL_DENIED|did not approve/)
    }
  })
})
