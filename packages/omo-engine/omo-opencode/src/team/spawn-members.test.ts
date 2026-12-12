import { describe, expect, test } from "bun:test"

import { createFakeHostClient, createFakeMemberStarter, callArgs } from "./fake-host-client.ts"
import {
  MEMBER_IDENTITY_ENV,
  MEMBER_TASK_ID_ENV,
  MEMBER_TEAM_CONFIG_ENV,
} from "./member-extension.ts"
import { normalizeTeamSpec } from "./normalize.ts"
import { toTeamCoreConfig } from "./runtime-config.ts"
import { spawnTeamMembers, type TeamMemberStartRequest } from "./spawn-members.ts"

const directory = process.platform === "win32" ? "I:/work/project" : "/work/project"

function twoMemberSpec() {
  return normalizeTeamSpec(
    {
      name: "alpha",
      members: [
        { name: "cat", kind: "category", category: "general", prompt: "do the assigned work well" },
        { name: "agt", kind: "subagent_type", subagent_type: "sisyphus" },
      ],
    },
    "alpha",
  )
}

describe("spawnTeamMembers", () => {
  test("spawns each member as a real child session with its agent and model", async () => {
    const fake = createFakeHostClient()
    const spec = twoMemberSpec()

    const result = await spawnTeamMembers({
      spec,
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: createFakeMemberStarter(fake),
      maxParallel: 2,
      deadlineAt: Date.now() + 60_000,
      models: { agt: { providerID: "anthropic", modelID: "claude-opus" } },
    })

    expect(result.failure).toBeUndefined()
    expect(result.spawned.size).toBe(2)
    for (const member of result.spawned.values()) {
      expect(member.sessionId.startsWith("ses_fake_")).toBe(true)
      expect(fake.sessions.has(member.sessionId)).toBe(true)
    }

    const creates = fake.calls.filter((call) => call.method === "create")
    expect(creates).toHaveLength(2)
    for (const call of creates) {
      expect(callArgs(call)["body"]).toMatchObject({ parentID: "ses_lead" })
      expect(callArgs(call)["query"]).toMatchObject({ directory })
    }

    const agtSession = result.spawned.get("agt")
    const agtPrompt = fake.sessions.get(agtSession?.sessionId ?? "")?.prompts[0]
    expect(agtPrompt?.agent).toBe("sisyphus")
    expect(agtPrompt?.model).toEqual({ providerID: "anthropic", modelID: "claude-opus" })

    const catSession = result.spawned.get("cat")
    const catPrompt = fake.sessions.get(catSession?.sessionId ?? "")?.prompts[0]
    expect(catPrompt?.agent).toBeUndefined()
    expect(String(catPrompt?.parts?.[0]?.text)).toContain("cat")
  })

  test("supplies the member extension environment and names the gap when a starter cannot apply it", async () => {
    // given
    const requests: TeamMemberStartRequest[] = []
    const teamConfig = toTeamCoreConfig(
      { max_members: 8, max_parallel_members: 4, max_wall_clock_minutes: 120 },
      directory,
    )

    // when
    const result = await spawnTeamMembers({
      spec: twoMemberSpec(),
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: async (request) => {
        requests.push(request)
        return { sessionId: `ses_${request.memberName}`, memberExtensionApplied: false }
      },
      maxParallel: 2,
      deadlineAt: Date.now() + 60_000,
      teamConfig,
    })

    // then
    const cat = requests.find((request) => request.memberName === "cat")
    expect(cat?.memberEnv?.[MEMBER_IDENTITY_ENV]).toBe("run-1::cat")
    expect(cat?.memberEnv?.[MEMBER_TASK_ID_ENV]).toBe("cat")
    const parsedTeamConfig = JSON.parse(cat?.memberEnv?.[MEMBER_TEAM_CONFIG_ENV] ?? "{}")
    expect(parsedTeamConfig.members).toEqual(["cat", "agt"])
    expect(result.messagingGaps).toHaveLength(2)
    expect(result.messagingGaps[0]).toMatchObject({ code: "member_extension_not_applied" })
    expect(result.spawned.get("cat")?.messaging.mode).toBe("host-injection")
  })

  test("records a member-extension mode when the starter applied the environment", async () => {
    // when
    const result = await spawnTeamMembers({
      spec: twoMemberSpec(),
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: async (request) => ({
        sessionId: `ses_${request.memberName}`,
        memberExtensionApplied: true,
      }),
      maxParallel: 2,
      deadlineAt: Date.now() + 60_000,
      teamConfig: toTeamCoreConfig(
        { max_members: 8, max_parallel_members: 4, max_wall_clock_minutes: 120 },
        directory,
      ),
    })

    // then
    expect(result.messagingGaps).toEqual([])
    expect(result.spawned.get("cat")?.messaging).toEqual({ mode: "member-extension" })
  })

  test("reports member_start_rejected when session creation fails", async () => {
    const fake = createFakeHostClient({ createErrorMessage: "boom" })

    const result = await spawnTeamMembers({
      spec: twoMemberSpec(),
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: createFakeMemberStarter(fake),
      maxParallel: 2,
      deadlineAt: Date.now() + 60_000,
    })

    expect(result.failure?.code).toBe("member_start_rejected")
    expect(result.spawned.size).toBe(0)
    expect(fake.sessions.size).toBe(0)
  })

  test("rejects gate-only roles before creating any session", async () => {
    const fake = createFakeHostClient()
    const spec = normalizeTeamSpec(
      { name: "alpha", members: [{ name: "g", kind: "subagent_type", subagent_type: "omo-native-code-reviewer" }] },
      "alpha",
    )

    const result = await spawnTeamMembers({
      spec,
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: createFakeMemberStarter(fake),
      maxParallel: 1,
      deadlineAt: Date.now() + 60_000,
    })

    expect(result.failure?.code).toBe("member_start_rejected")
    expect(fake.sessions.size).toBe(0)
  })

  test("plan-gated members need session evidence, and start once it is proven", async () => {
    const spec = normalizeTeamSpec(
      { name: "alpha", members: [{ name: "p", kind: "subagent_type", subagent_type: "plan-consultant" }] },
      "alpha",
    )

    const deniedFake = createFakeHostClient()
    const denied = await spawnTeamMembers({
      spec,
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: createFakeMemberStarter(deniedFake),
      maxParallel: 1,
      deadlineAt: Date.now() + 60_000,
    })
    expect(denied.failure?.code).toBe("member_start_rejected")
    expect(deniedFake.sessions.size).toBe(0)

    const allowedFake = createFakeHostClient()
    const allowed = await spawnTeamMembers({
      spec,
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: createFakeMemberStarter(allowedFake),
      maxParallel: 1,
      deadlineAt: Date.now() + 60_000,
      planGate: { userRequestedPlan: true, planArtifactTouched: true, executeStarted: false },
    })
    expect(allowed.failure).toBeUndefined()
    expect(allowed.spawned.get("p")?.sessionId.startsWith("ses_fake_")).toBe(true)
  })
})
