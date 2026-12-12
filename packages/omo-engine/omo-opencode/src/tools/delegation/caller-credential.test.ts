import { createHmac } from "node:crypto"
import { describe, expect, it } from "bun:test"

import { signCallerCredential } from "./caller-credential.ts"

const caller = {
  sessionID: "ses_caller_0001",
  messageID: "msg_0001",
  agent: "build",
  directory: "/workspace",
  worktree: "/workspace",
}

describe("caller credential", () => {
  it("mints the exact caller-bound, operation-scoped format the host verifies", () => {
    const token = signCallerCredential({
      secret: "host-secret",
      caller,
      operation: "session.read",
      issuedAt: 1_000,
      expiresAt: 2_000,
    })
    const parts = token.split(".")
    expect(parts[0]).toBe("cap1")
    expect(parts).toHaveLength(3)

    const payload = parts[1]!
    expect(createHmac("sha256", "host-secret").update(`cap1.${payload}`).digest("base64url")).toBe(parts[2])
    expect(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))).toEqual({
      v: 1,
      sub: "ses_caller_0001",
      ops: ["session.read"],
      iat: 1_000,
      exp: 2_000,
      dir: "/workspace",
      wt: "/workspace",
    })
  })

  it("refuses to mint a credential without an authenticated caller session", () => {
    expect(() =>
      signCallerCredential({ secret: "host-secret", caller: { ...caller, sessionID: " " }, operation: "task.start" }),
    ).toThrow(/caller session/)
  })
})
