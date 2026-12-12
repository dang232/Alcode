import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { artifactRevision, createFileEvidenceStore, workspaceRevision } from "./evidence-store"

function ledger() {
  const root = join(mkdtempSync(join(tmpdir(), "evidence-store-")), "verifications")
  return { root, store: createFileEvidenceStore(root) }
}

describe("file evidence store", () => {
  test("#given a written record #when a newly constructed store reads it #then the evidence survives reconstruction", () => {
    const { root, store } = ledger()
    const path = store.writeVerification("run-a", "run", "unit-core", 1, '{"status":"passed"}')
    expect(path.startsWith(root)).toBe(true)
    const fresh = createFileEvidenceStore(root)
    expect(fresh.readVerification("run-a", "run", "unit-core", 1)).toBe('{"status":"passed"}')
  })

  test("#given two runs #when each writes #then neither can see the other's evidence", () => {
    const { store } = ledger()
    store.writeVerification("run-a", "run", "unit-core", 1, '{"status":"passed"}')
    store.writeVerification("run-b", "run", "unit-core", 1, '{"status":"failed"}')
    expect(store.listVerifications("run-a")).toEqual(["run.unit-core.1.json"])
    expect(store.listVerifications("run-b")).toEqual(["run.unit-core.1.json"])
    expect(store.readVerification("run-a", "run", "unit-core", 1)).toBe('{"status":"passed"}')
    expect(store.readVerification("run-b", "run", "unit-core", 1)).toBe('{"status":"failed"}')
  })

  test("#given a missing record #when read #then it reports null instead of throwing", () => {
    const { store } = ledger()
    expect(store.readVerification("run-none", "run", "unit-core", 1)).toBeNull()
  })

  test("#given a run id carrying a path separator #when written #then it is rejected rather than escaping the root", () => {
    const { store } = ledger()
    expect(() => store.writeVerification("../escape", "run", "unit-core", 1, "x")).toThrow()
    expect(() => store.writeVerification("run", "run", "../unit", 1, "x")).toThrow()
  })

  test("#given an unwritable destination #when written #then the failure surfaces instead of reporting success", () => {
    const root = join(mkdtempSync(join(tmpdir(), "evidence-locked-")), "verifications")
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, "run-a"), "occupied by a file")
    const store = createFileEvidenceStore(root)
    expect(() => store.writeVerification("run-a", "run", "unit-core", 1, "x")).toThrow()
  })
})

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "workspace-rev-"))
  const run = (args: readonly string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" })
  run(["init"])
  run(["config", "user.email", "qa@example.invalid"])
  run(["config", "user.name", "qa"])
  writeFileSync(join(dir, "a.ts"), "export const a = 1\n")
  run(["add", "."])
  run(["commit", "-m", "initial"])
  return dir
}

function runGit(dir: string, args: readonly string[]): void {
  execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" })
}

// The seven cases the plan requires of the content-sensitive contract. A status-only digest
// (`HEAD + hash(git status --porcelain)`) passes 1, 2, 5 and 7 and fails 3, 4 and 6; the comparison
// artifact under .omo/evidence/agent-workspace/task-5 records that difference.
describe("workspace revision", () => {
  test("#given a clean tree #when read twice #then the revision is stable", () => {
    const dir = gitRepo()
    expect(workspaceRevision(dir)).toBe(workspaceRevision(dir))
  }, 30_000)

  test("#given the first edit to a tracked file #when read again #then the revision changes", () => {
    const dir = gitRepo()
    const before = workspaceRevision(dir)
    writeFileSync(join(dir, "a.ts"), "export const a = 2\n")
    expect(workspaceRevision(dir)).not.toBe(before)
  }, 30_000)

  test("#given an already-dirty tracked file #when it is edited again #then the revision changes", () => {
    const dir = gitRepo()
    writeFileSync(join(dir, "a.ts"), "export const a = 2\n")
    const firstEdit = workspaceRevision(dir)
    writeFileSync(join(dir, "a.ts"), "export const a = 3\n")
    expect(workspaceRevision(dir)).not.toBe(firstEdit)
  }, 30_000)

  test("#given an already-listed untracked file #when its content changes #then the revision changes", () => {
    const dir = gitRepo()
    writeFileSync(join(dir, "new.ts"), "export const n = 1\n")
    const firstContent = workspaceRevision(dir)
    writeFileSync(join(dir, "new.ts"), "export const n = 2\n")
    expect(workspaceRevision(dir)).not.toBe(firstContent)
  }, 30_000)

  test("#given an untracked file #when it is added or removed #then the revision changes at each step", () => {
    const dir = gitRepo()
    const pristine = workspaceRevision(dir)
    writeFileSync(join(dir, "new.ts"), "export const n = 1\n")
    expect(workspaceRevision(dir)).not.toBe(pristine)
    unlinkSync(join(dir, "new.ts"))
    expect(workspaceRevision(dir)).toBe(pristine)
  }, 30_000)

  test("#given the same content #when staged or unstaged #then the revision is identical", () => {
    const dir = gitRepo()
    writeFileSync(join(dir, "a.ts"), "export const a = 2\n")
    const unstaged = workspaceRevision(dir)
    runGit(dir, ["add", "a.ts"])
    expect(workspaceRevision(dir)).toBe(unstaged)
    runGit(dir, ["restore", "--staged", "a.ts"])
    expect(workspaceRevision(dir)).toBe(unstaged)

    writeFileSync(join(dir, "new.ts"), "export const n = 1\n")
    const untracked = workspaceRevision(dir)
    runGit(dir, ["add", "new.ts"])
    expect(workspaceRevision(dir)).toBe(untracked)
  }, 30_000)

  test("#given a directory that is not a Git worktree #when resolved #then it throws instead of inventing a revision", () => {
    const plain = mkdtempSync(join(tmpdir(), "not-a-repo-"))
    expect(() => workspaceRevision(plain)).toThrow(/requires a Git worktree/)
  }, 30_000)

  test("#given a repository with no commit yet #when read #then it uses the unborn sentinel and stays content-sensitive", () => {
    const dir = mkdtempSync(join(tmpdir(), "workspace-unborn-"))
    runGit(dir, ["init", "-q"])
    writeFileSync(join(dir, "a.ts"), "export const a = 1\n")
    const first = workspaceRevision(dir)
    expect(first.startsWith("unborn+v2-")).toBe(true)
    expect(workspaceRevision(dir)).toBe(first)
    writeFileSync(join(dir, "a.ts"), "export const a = 2\n")
    const second = workspaceRevision(dir)
    expect(second).not.toBe(first)
    runGit(dir, ["add", "a.ts"])
    expect(workspaceRevision(dir)).toBe(second)
  }, 60_000)

  test("#given two workspaces at the same commit #when compared #then their revisions differ", () => {
    const one = gitRepo()
    const two = gitRepo()
    writeFileSync(join(two, "b.ts"), "export const b = 1\n")
    expect(workspaceRevision(one)).not.toBe(workspaceRevision(two))
  }, 30_000)

  test("#given binary content and an ignored file #when their bytes change #then only the content-bearing file moves the revision", () => {
    const dir = gitRepo()
    writeFileSync(join(dir, ".gitignore"), "ignored.bin\n")
    runGit(dir, ["add", ".gitignore"])
    runGit(dir, ["commit", "-m", "ignore generated files"])

    writeFileSync(join(dir, "ignored.bin"), Buffer.from([0, 1, 2, 255]))
    const withIgnored = workspaceRevision(dir)
    writeFileSync(join(dir, "ignored.bin"), Buffer.from([0, 1, 2, 254]))
    expect(workspaceRevision(dir)).toBe(withIgnored)

    writeFileSync(join(dir, "payload.bin"), Buffer.from([0, 1, 2, 255]))
    const withBinary = workspaceRevision(dir)
    writeFileSync(join(dir, "payload.bin"), Buffer.from([0, 1, 2, 254]))
    expect(workspaceRevision(dir)).not.toBe(withBinary)
  }, 30_000)
})

describe("artifact revision", () => {
  test("#given identical bytes #when revisioned #then the digest is stable and format-versioned", () => {
    const first = artifactRevision("quarterly report")
    expect(first).toBe(artifactRevision("quarterly report"))
    expect(first.startsWith("artifact-v1-")).toBe(true)
  })

  test("#given different content #when revisioned #then the digest differs", () => {
    expect(artifactRevision("report v1")).not.toBe(artifactRevision("report v2"))
  })

  test("#given UTF-8 text and its bytes #when revisioned #then both forms agree", () => {
    const text = "doanh thu 2026"
    expect(artifactRevision(Buffer.from(text, "utf8"))).toBe(artifactRevision(text))
  })
})
