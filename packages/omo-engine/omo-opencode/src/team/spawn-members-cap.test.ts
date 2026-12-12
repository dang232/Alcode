import { describe, expect, test } from "bun:test"

import { normalizeTeamSpec } from "./normalize.ts"
import { spawnTeamMembers, type TeamMemberStartRequest } from "./spawn-members.ts"

const directory = process.platform === "win32" ? "I:/work/project" : "/work/project"

function threeMemberSpec() {
  return normalizeTeamSpec(
    {
      name: "alpha",
      members: [
        { name: "cat", kind: "category", category: "general", prompt: "do the assigned work well" },
        { name: "agt", kind: "subagent_type", subagent_type: "sisyphus" },
        { name: "review", kind: "subagent_type", subagent_type: "sisyphus" },
      ],
    },
    "alpha",
  )
}

function createStartGate() {
  const started: string[] = []
  const waiters: Array<{ count: number; resolve: () => void }> = []
  const releases = new Map<string, () => void>()
  let active = 0
  let maxActive = 0

  const notify = () => {
    for (const waiter of [...waiters]) {
      if (started.length < waiter.count) continue
      waiters.splice(waiters.indexOf(waiter), 1)
      waiter.resolve()
    }
  }

  const waitForStarted = (count: number): Promise<void> => new Promise((resolve) => {
    if (started.length >= count) {
      resolve()
      return
    }
    waiters.push({ count, resolve })
  })

  const starter = async (request: TeamMemberStartRequest) => {
    started.push(request.memberName)
    active += 1
    maxActive = Math.max(maxActive, active)
    notify()
    await new Promise<void>((resolve) => {
      releases.set(request.memberName, resolve)
    })
    active -= 1
    return { sessionId: `ses_${request.memberName}` }
  }

  const release = (memberName: string) => {
    const resolve = releases.get(memberName)
    expect(resolve).toBeDefined()
    releases.delete(memberName)
    resolve?.()
  }

  return { started, starter, waitForStarted, release, maxActive: () => maxActive }
}

describe("spawnTeamMembers parallel cap", () => {
  test("two independent starts overlap inside the cap and the third waits for a slot", async () => {
    const gate = createStartGate()

    const run = spawnTeamMembers({
      spec: threeMemberSpec(),
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: gate.starter,
      maxParallel: 2,
      deadlineAt: Date.now() + 60_000,
    })

    await gate.waitForStarted(2)
    expect(gate.started).toHaveLength(2)
    expect(gate.started).not.toContain("review")

    gate.release("cat")
    await gate.waitForStarted(3)
    expect(gate.started[2]).toBe("review")

    gate.release("agt")
    gate.release("review")
    const result = await run

    expect(result.failure).toBeUndefined()
    expect(result.spawned.size).toBe(3)
    expect(gate.maxActive()).toBe(2)
  })

  test("cap 1 strictly serializes every start", async () => {
    const gate = createStartGate()

    const run = spawnTeamMembers({
      spec: threeMemberSpec(),
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: gate.starter,
      maxParallel: 1,
      deadlineAt: Date.now() + 60_000,
    })

    await gate.waitForStarted(1)
    expect(gate.started).toHaveLength(1)
    gate.release(gate.started[0] ?? "")

    await gate.waitForStarted(2)
    expect(gate.started).toHaveLength(2)
    gate.release(gate.started[1] ?? "")

    await gate.waitForStarted(3)
    gate.release(gate.started[2] ?? "")

    const result = await run
    expect(result.failure).toBeUndefined()
    expect(result.spawned.size).toBe(3)
    expect(gate.maxActive()).toBe(1)
  })

  test("rejects a non-positive cap before starting any member", async () => {
    const gate = createStartGate()

    await expect(spawnTeamMembers({
      spec: threeMemberSpec(),
      teamRunId: "run-1",
      parentSessionId: "ses_lead",
      directory,
      createAndStartMember: gate.starter,
      maxParallel: 0,
      deadlineAt: Date.now() + 60_000,
    })).rejects.toMatchObject({ code: "invalid_bounds" })

    expect(gate.started).toEqual([])
  })
})
