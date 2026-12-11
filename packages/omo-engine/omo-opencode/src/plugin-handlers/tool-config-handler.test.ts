import { describe, expect, it } from "bun:test"

import type { OhMyOpenCodeConfig } from "../config/schema/oh-my-opencode-config"
import { OhMyOpenCodeConfigSchema } from "../config/schema/oh-my-opencode-config"
import type { OmoHostConfig } from "../plugin-types"
import { applyToolConfig } from "./tool-config-handler"

const config = (value: { disabled_tools?: string[] } = {}): OhMyOpenCodeConfig => OhMyOpenCodeConfigSchema.parse(value)

function hostConfig(): OmoHostConfig {
  return {
    agent: {
      build: { description: "built-in", tools: { write: false }, permission: { bash: "deny" } },
      "AI HR Specialist": { description: "generated", tools: { task: false } },
      Reviewer: { description: "reviewer", permission: { edit: "deny" } },
      Coder: { description: "coder", tools: { read: true } },
    },
  }
}

describe("applyToolConfig applies one shared environment", () => {
  it("drops every legacy per-agent allow/deny map", () => {
    const host = hostConfig()
    applyToolConfig({ hostConfig: host, pluginConfig: config({}) })

    for (const entry of Object.values(host.agent)) {
      expect(entry.tools).toBeUndefined()
      expect(entry.permission).toBeUndefined()
      expect(entry.description).toBeDefined()
    }
  })

  it("writes the same global disabled_tools map to every agent", () => {
    const host = hostConfig()
    applyToolConfig({ hostConfig: host, pluginConfig: config({ disabled_tools: ["write", "task"] }) })

    const maps = Object.values(host.agent).map((entry) => entry.tools)
    expect(maps).toHaveLength(4)
    for (const map of maps) expect(map).toEqual({ task: false, write: false })
    for (const entry of Object.values(host.agent)) expect(entry.permission).toBeUndefined()
  })

  it("does not change another agent when an agent is added", () => {
    const host = hostConfig()
    applyToolConfig({ hostConfig: host, pluginConfig: config({ disabled_tools: ["write"] }) })
    const before = { ...host.agent }
    host.agent["New Role"] = { description: "added later" }
    applyToolConfig({ hostConfig: host, pluginConfig: config({ disabled_tools: ["write"] }) })

    for (const [name, entry] of Object.entries(before)) expect(host.agent[name]).toEqual(entry)
    expect(host.agent["New Role"].tools).toEqual({ write: false })
  })
})
