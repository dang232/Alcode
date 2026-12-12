import { randomUUID } from "node:crypto"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { TeamModeConfigSchema, type TeamModeConfig } from "../config"
import { createRuntimeState } from "../team-state-store/store"
import type { RuntimeState, TeamSpec } from "../types"

export async function createTemporaryWorkspaceBaseDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "team-workspace-store-"))
}

export function createTeamModeConfig(baseDir: string): TeamModeConfig {
  return TeamModeConfigSchema.parse({
    base_dir: baseDir,
    max_members: 6,
    max_parallel_members: 3,
    max_messages_per_run: 200,
    max_wall_clock_minutes: 45,
    max_member_turns: 50,
  })
}

function createTeamSpec(name = `team-${randomUUID().slice(0, 8)}`): TeamSpec {
  return {
    version: 1,
    name,
    createdAt: Date.now(),
    leadAgentId: "lead",
    members: [
      {
        kind: "subagent_type",
        name: "lead",
        subagent_type: "sisyphus",
        backendType: "in-process",
        isActive: true,
      },
    ],
  }
}

export async function createWorkspaceRun(config: TeamModeConfig): Promise<RuntimeState> {
  return await createRuntimeState(createTeamSpec(), undefined, "user", config)
}
