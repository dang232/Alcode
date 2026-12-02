import { describe, expect, it } from "bun:test"

import { createCommandLoopGuard, isBareWaitCommand, unwrapShellCommand } from "./wait-guard.ts"

describe("bare wait classification", () => {
  it("recognizes the wrappers the tools run commands through", () => {
    expect(unwrapShellCommand('cmd /c dir /b analysis')).toBe("dir /b analysis")
    expect(unwrapShellCommand('powershell -NoProfile -Command "Start-Sleep -Seconds 45"')).toBe("Start-Sleep -Seconds 45")
    expect(unwrapShellCommand('cmd.exe /d /s /c "cmd /c echo hi"')).toBe("echo hi")
  })

  it("treats a command that only waits as a bare wait", () => {
    expect(isBareWaitCommand('powershell -NoProfile -Command "Start-Sleep -Seconds 45"')).toBe(true)
    expect(isBareWaitCommand("Start-Sleep -Milliseconds 200")).toBe(true)
    expect(isBareWaitCommand("sleep 5")).toBe(true)
    expect(isBareWaitCommand("timeout /t 30")).toBe(true)
    expect(isBareWaitCommand("ping -n 6 127.0.0.1 > NUL")).toBe(true)
  })

  it("leaves real work alone, including a sleep inside a chained command", () => {
    expect(isBareWaitCommand("cmd /c dir /b analysis")).toBe(false)
    expect(isBareWaitCommand("sleep 2 && npm test")).toBe(false)
    expect(isBareWaitCommand("bun test")).toBe(false)
    expect(isBareWaitCommand("")).toBe(false)
  })
})

describe("command loop guard", () => {
  it("allows the first bare wait in a session and refuses the next", () => {
    const guard = createCommandLoopGuard()
    expect(guard.check("ses_a", "Start-Sleep -Seconds 45").allowed).toBe(true)
    const verdict = guard.check("ses_a", "Start-Sleep -Seconds 45")
    expect(verdict.allowed).toBe(false)
    expect(verdict.reason).toContain("completion message")
  })

  it("refuses the fifth identical command in one session", () => {
    const guard = createCommandLoopGuard()
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(guard.check("ses_b", "cmd /c dir /b analysis").allowed).toBe(true)
    }
    const verdict = guard.check("ses_b", "cmd /c dir /b analysis")
    expect(verdict.allowed).toBe(false)
    expect(verdict.reason).toContain("polling loop")
  })

  it("counts per session, so one session's poll never blocks another", () => {
    const guard = createCommandLoopGuard()
    expect(guard.check("ses_c", "Start-Sleep 1").allowed).toBe(true)
    expect(guard.check("ses_c", "Start-Sleep 1").allowed).toBe(false)
    expect(guard.check("ses_d", "Start-Sleep 1").allowed).toBe(true)
  })

  it("normalizes whitespace so a reformatted repeat still counts", () => {
    const guard = createCommandLoopGuard({ repeatLimit: 1 })
    expect(guard.check("ses_e", "cmd /c dir /b analysis").allowed).toBe(true)
    expect(guard.check("ses_e", "cmd  /c   dir /b analysis").allowed).toBe(false)
  })

  it("bounds tracked sessions and forgets a session on request", () => {
    const guard = createCommandLoopGuard({ maxSessions: 2 })
    expect(guard.check("ses_1", "echo one").allowed).toBe(true)
    expect(guard.check("ses_2", "echo two").allowed).toBe(true)
    expect(guard.check("ses_3", "echo three").allowed).toBe(true)
    guard.forget("ses_3")
    expect(guard.check("ses_3", "echo three").allowed).toBe(true)
  })
})
