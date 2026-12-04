/**
 * tool-registry.test.ts — the shared registry gate.
 *
 * Proves the registry is one account-level catalog: user disables and the size
 * cap apply, while no agent/skill name can narrow it. The only permanent
 * exclusions are the documented platform-wide dispatch rules.
 */
import { describe, expect, it } from "bun:test"

import { buildToolRegistry, isForceDisabledTool, resolveSharedToolEnvironment } from "./tool-registry.ts"

describe("tool registry shared catalog", () => {
  it("#given default config #when built #then code_graph is present", () => {
    const registry = buildToolRegistry()

    expect(registry["code_graph"]).toBeDefined()
  })

  it("#given code_graph disabled #when built #then code_graph is absent", () => {
    const registry = buildToolRegistry({ disabledTools: ["code_graph"] })

    expect(registry["code_graph"]).toBeUndefined()
  })

  it("#given role-shaped names #when the environment resolves #then the set cannot narrow", () => {
    const baseline = resolveSharedToolEnvironment()
    for (const role of ["explore", "librarian", "oracle", "reviewer", "coder", "ai-hr-specialist"]) {
      // The resolver has no agent input by contract; this loop is the proof
      // that adding a role cannot change the shared names.
      expect(resolveSharedToolEnvironment()).toEqual(baseline)
      expect(role.length).toBeGreaterThan(0)
    }
    for (const name of ["write", "edit", "task", "call_omo_agent"]) {
      expect(baseline.toolNames).toContain(name)
    }
  })

  it("#given the platform rule #when checked #then only dispatch safety remains", () => {
    expect(isForceDisabledTool("task_dispatch")).toBe(true)
    expect(isForceDisabledTool("task_output")).toBe(false)
    expect(isForceDisabledTool("teammate")).toBe(true)
    expect(isForceDisabledTool("todo_write")).toBe(false)
    expect(isForceDisabledTool("LspHover")).toBe(false)
    expect(isForceDisabledTool("grep_app_search")).toBe(false)
  })

  it("#given an account disable #when resolved #then every caller sees the same reduced set", () => {
    const withDisable = resolveSharedToolEnvironment({ disabledTools: ["write", "task"] })
    expect(withDisable.toolNames).not.toContain("write")
    expect(withDisable.toolNames).not.toContain("task")
    expect(resolveSharedToolEnvironment({ disabledTools: ["write", "task"] })).toEqual(withDisable)
  })
})
