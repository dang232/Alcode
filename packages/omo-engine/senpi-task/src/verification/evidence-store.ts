// Canonical evidence storage and the host-owned tree revision for ordinary verification.
//
// The store reuses the layout and record format the DAG gate already writes
// (`<root>/<runId>/<nodeId>.<checkId>.<attempt>.json`, serialized by `serializeVerificationRecord`),
// so there is one evidence format in the product, not two. Writes are temp+rename so a torn write can
// never be mistaken for a record, and a failed write throws instead of reporting success.
import { createHash, type Hash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DAG_VERIFICATION_STATUSES, type DagVerificationStatus } from "../dag/verification"
import type { OrdinaryEvidenceStore } from "./ordinary-capture"

function recordPath(root: string, runId: string, nodeId: string, checkId: string, attempt: number): string {
  return join(root, runId, `${nodeId}.${checkId}.${attempt}.json`)
}

// A path segment coming from a caller is rejected rather than normalized: run ids, node ids and check
// ids are host-produced identifiers, and a separator in one of them would escape the run directory.
function segment(value: string, name: string): string {
  if (value.length === 0 || value.includes("/") || value.includes("\\") || value === "." || value === "..") {
    throw new Error(`invalid ${name} for evidence storage: ${JSON.stringify(value)}`)
  }
  return value
}

export function createFileEvidenceStore(rootDir: string): OrdinaryEvidenceStore {
  return {
    rootDir,
    writeVerification(runId, nodeId, checkId, attempt, record) {
      const target = recordPath(rootDir, segment(runId, "runId"), segment(nodeId, "nodeId"), segment(checkId, "checkId"), attempt)
      const dir = join(rootDir, runId)
      mkdirSync(dir, { recursive: true })
      const temp = `${target}.${process.pid}.tmp`
      try {
        writeFileSync(temp, record)
        renameSync(temp, target)
      } catch (error) {
        try {
          unlinkSync(temp)
        } catch {
          // The temp file may not exist; the original write error below is the one that matters.
        }
        throw new Error(`failed to persist verification evidence for ${runId}/${checkId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return target
    },
    readVerification(runId, nodeId, checkId, attempt) {
      try {
        return readFileSync(recordPath(rootDir, runId, nodeId, checkId, attempt), "utf8")
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
        throw error
      }
    },
    listVerifications(runId) {
      return readdirSync(join(rootDir, runId))
    },
  }
}

// ---------------------------------------------------------------------------
// Content-sensitive workspace revision
//
// The revision identifies the exact tree a check ran against, so an approval bound to it can never
// survive a content edit. A Git status string is not that tree: `XY PATH` is unchanged when an
// already-dirty file is edited again, when an untracked file's bytes change, or when a change is
// merely staged. This contract therefore hashes:
//   - HEAD (the commit the working tree is based on),
//   - the working-tree content of every path that differs from HEAD (staged and unstaged alike),
//   - the path and bytes of every untracked, non-ignored file,
// with one sorted, length-prefixed encoding so staging a change cannot alter the digest.
//
// Defined edge behaviour:
//   - binary files: the raw working-tree bytes are hashed (no text conversion),
//   - symlinks: the link target bytes are hashed instead of the target file's content,
//   - submodules: the gitlink's checked-out commit (or its index commit) is hashed, never the
//     submodule's working tree; `--ignore-submodules=dirty` keeps nested dirt out of the digest,
//   - ignored files: excluded by `--exclude-standard`; changing one never invalidates evidence,
//   - paths: repo-relative Git bytes (forward slashes), sorted with byte comparison, so the result
//     does not depend on locale, creation order or staging state,
//   - unborn HEAD (a symbolic branch with no commit yet): hashed as `unborn` plus the same content
//     digest, because the working tree is still fully describable and `git status` lists every file;
//     an unreadable HEAD that is not an unborn branch throws instead of naming no tree,
//   - non-Git roots: throw instead of returning a revision that names no tree.
//
// Callers must pass the canonical integration candidate root (or anchor checkout) they will judge.
// A subdirectory resolves to its enclosing worktree; the function never invents a revision for a
// directory outside Git.
const WORKSPACE_REVISION_FORMAT = "alcode-workspace-revision-v2"
const WORKSPACE_REVISION_MAX_BUFFER = 512 * 1024 * 1024
// The HEAD field for an unborn branch. Real object ids are hexadecimal, so this token cannot
// collide with a commit, and two unborn checkouts with the same bytes get the same revision.
const UNBORN_HEAD = "unborn"

type RevisionStatus = "A" | "M" | "D" | "T" | "U"

type RevisionEntry = {
  readonly path: Buffer
  readonly status: RevisionStatus
}

type WorktreeContent = {
  readonly kind: "deleted" | "gitlink" | "symlink" | "file" | "executable" | "special"
  readonly bytes: Buffer
}

function gitBytes(workspaceDir: string, args: readonly string[]): Buffer {
  return execFileSync("git", ["-C", workspaceDir, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: WORKSPACE_REVISION_MAX_BUFFER,
    // A revision read must never hold or rewrite the user's index.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  })
}

function gitText(workspaceDir: string, args: readonly string[]): string {
  return gitBytes(workspaceDir, args).toString("utf8")
}

function splitNulList(bytes: Buffer): Buffer[] {
  const parts: Buffer[] = []
  let start = 0
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0) {
      parts.push(bytes.subarray(start, index))
      start = index + 1
    }
  }
  if (start < bytes.length) parts.push(bytes.subarray(start))
  return parts
}

function hashField(hash: Hash, field: Buffer): void {
  hash.update(Buffer.from(`${field.length}:`, "utf8"))
  hash.update(field)
}

function failureText(error: Error | string): string {
  return error instanceof Error ? error.message : error
}

// One `git status` call supplies both halves of the working tree: tracked paths changed relative
// to HEAD (staged and unstaged) and untracked, non-ignored paths. `--untracked-files=all` expands
// untracked directories to files so their bytes are covered; a nested repository stays one `dir/`
// entry. Status is used only to enumerate and classify, never hashed as text.
//
// The status letter is normalized to the WORKTREE state so staging cannot change it: ` M`, `M `
// and `MM` are all M; `??` and `A ` are both A; ` D` and `D ` are both D. `AD` is the one
// disappearing case - a staged add removed from the worktree means the executable tree has no such
// path, exactly like a path that was never added - so it contributes no entry.
function normalizeStatus(xy: string): RevisionStatus | null {
  if (xy === "??") return "A"
  if (xy === "AD") return null
  if (xy.includes("U")) return "U"
  const indexStatus = xy[0] ?? ""
  const worktreeStatus = xy[1] ?? ""
  if (indexStatus === "D" || worktreeStatus === "D") return "D"
  if (indexStatus === "A") return "A"
  if (indexStatus === "T" || worktreeStatus === "T") return "T"
  return "M"
}

function revisionEntries(root: string): RevisionEntry[] {
  const raw = gitBytes(root, [
    "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=no",
    "--ignore-submodules=dirty", "--no-renames",
  ])
  const entries: RevisionEntry[] = []
  for (const record of splitNulList(raw)) {
    if (record.length < 4 || record[2] !== 0x20) {
      throw new Error("workspace revision could not parse a Git status entry")
    }
    const status = normalizeStatus(record.subarray(0, 2).toString("latin1"))
    if (status === null) continue
    entries.push({ path: record.subarray(3), status })
  }
  return entries
}

// A single rev-parse resolves both facts on the happy path. Any failure takes the slow path, which
// names the actual cause: outside Git, an unborn branch, or an unreadable HEAD.
function worktreeIdentity(workspaceDir: string) {
  try {
    const output = gitText(workspaceDir, ["rev-parse", "--show-toplevel", "--verify", "HEAD"])
    const lines = output.split(/\r?\n/).filter((line) => line.length > 0)
    if (lines.length === 2) return { root: lines[0]!, head: lines[1]! }
  } catch {
    // Fall through to the slow path below, which distinguishes the failure modes.
  }
  return slowWorktreeIdentity(workspaceDir)
}

function slowWorktreeIdentity(workspaceDir: string) {
  let root: string
  try {
    root = gitText(workspaceDir, ["rev-parse", "--show-toplevel"]).trim()
  } catch (error) {
    throw new Error(`workspace revision requires a Git worktree at ${workspaceDir}: ${failureText(error instanceof Error ? error : String(error))}`)
  }
  if (root.length === 0) {
    throw new Error(`workspace revision requires a Git worktree at ${workspaceDir}: Git reported no worktree root`)
  }
  try {
    return { root, head: gitText(root, ["rev-parse", "--verify", "HEAD"]).trim() }
  } catch (error) {
    // A symbolic HEAD whose branch has no commit is an unborn branch; the tree is still real.
    let symbolic: string | null = null
    try {
      symbolic = gitText(root, ["symbolic-ref", "--quiet", "HEAD"]).trim()
    } catch {
      // No symbolic ref: this is not an unborn branch, so history genuinely cannot be named.
    }
    if (symbolic !== null && symbolic.startsWith("refs/")) return { root, head: UNBORN_HEAD }
    throw new Error(`workspace revision could not resolve HEAD in ${root}: ${failureText(error instanceof Error ? error : String(error))}`)
  }
}

// A gitlink has no content in the superproject: its identity is the commit it records. The
// checked-out submodule HEAD wins because it can move before `git add`; the index entry covers an
// uninitialised submodule. A nested untracked repository is treated the same way.
function submoduleRevision(root: string, relativePath: string): string {
  try {
    return gitText(join(root, relativePath), ["rev-parse", "--verify", "HEAD"]).trim()
  } catch {
    // The submodule is not initialised or has no commit; fall through to the superproject index.
  }
  try {
    const staged = gitText(root, ["ls-files", "--stage", "-z", "--", relativePath])
    const sha = (staged.split("\0")[0] ?? "").split(" ")[1] ?? ""
    if (/^[0-9a-f]{40,64}$/.test(sha)) return sha
  } catch {
    // An unreadable index is not evidence of a commit.
  }
  return "unresolved"
}

function readWorktreeContent(root: string, entry: RevisionEntry): WorktreeContent {
  if (entry.status === "D") return { kind: "deleted", bytes: Buffer.alloc(0) }
  const relativePath = entry.path.toString("utf8")
  const absolute = join(root, relativePath)
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(absolute)
  } catch (error) {
    throw new Error(`workspace revision could not read ${relativePath}: ${failureText(error instanceof Error ? error : String(error))}`)
  }
  if (stat.isSymbolicLink()) {
    return { kind: "symlink", bytes: readlinkSync(absolute, { encoding: "buffer" }) }
  }
  if (stat.isDirectory()) {
    // A tracked directory is a submodule; an untracked one is a nested repository.
    return { kind: "gitlink", bytes: Buffer.from(submoduleRevision(root, relativePath), "utf8") }
  }
  if (!stat.isFile()) {
    return { kind: "special", bytes: Buffer.from(String(stat.mode), "utf8") }
  }
  let bytes: Buffer
  try {
    bytes = readFileSync(absolute)
  } catch (error) {
    throw new Error(`workspace revision could not read ${relativePath}: ${failureText(error instanceof Error ? error : String(error))}`)
  }
  return { kind: (stat.mode & 0o111) === 0 ? "file" : "executable", bytes }
}

export function workspaceRevision(workspaceDir: string): string {
  const { root, head } = worktreeIdentity(workspaceDir)
  const entries = revisionEntries(root)
  entries.sort((left, right) => Buffer.compare(left.path, right.path))
  const hash = createHash("sha256")
  hashField(hash, Buffer.from(WORKSPACE_REVISION_FORMAT, "utf8"))
  hashField(hash, Buffer.from(head, "utf8"))
  hashField(hash, Buffer.from(String(entries.length), "utf8"))
  let previousPath: Buffer | null = null
  for (const entry of entries) {
    if (previousPath !== null && Buffer.compare(previousPath, entry.path) === 0) {
      throw new Error(`workspace revision found duplicate path ${entry.path.toString("utf8")}`)
    }
    previousPath = entry.path
    const content = readWorktreeContent(root, entry)
    hashField(hash, entry.path)
    hashField(hash, Buffer.from(entry.status, "utf8"))
    hashField(hash, Buffer.from(content.kind, "utf8"))
    hashField(hash, content.bytes)
  }
  return `${head}+v2-${hash.digest("hex")}`
}

// Non-code deliverables (reports, spreadsheets, designs, images) have no working tree to describe:
// their identity is the exact bytes of the artifact version. The format prefix keeps a later
// content scheme distinguishable from today's digest, so old approvals cannot be re-interpreted.
export function artifactRevision(content: string | Uint8Array): string {
  return `artifact-v1-${createHash("sha256").update(content).digest("hex")}`
}

// ---------------------------------------------------------------------------
// Host capture receipts
//
// The receipt is the host's own statement about which evidence files it wrote. It lives OUTSIDE
// the evidence directory (a sibling of `<stateDir>/verifications`) so the gate's directory listing
// can never parse it as a verification record. A record that is not listed here, or whose bytes no
// longer match the recorded digest, was not written by this host capture and is never accepted.
// ---------------------------------------------------------------------------

export type CaptureReceiptRecord = {
  readonly file: string
  readonly sha256: string
  readonly checkId: string
  readonly status: DagVerificationStatus
}

export type CaptureReceipt = {
  readonly taskId: string
  readonly epoch: number
  readonly dagRunId: string
  readonly sourceRevision: string
  readonly records: readonly CaptureReceiptRecord[]
}

export type CaptureReceiptRead =
  | { readonly kind: "found"; readonly receipt: CaptureReceipt }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly reason: string }

// `<stateDir>/verification-receipts` for the canonical `<stateDir>/verifications` evidence root.
// Deriving the sibling keeps one layout for every caller instead of a second path argument that
// could silently point at a different state tree.
export function verificationReceiptRoot(evidenceRoot: string): string {
  return join(dirname(evidenceRoot), "verification-receipts")
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

// Reads one listed evidence file by NAME. The receipt names its files, so the gate must hash the
// exact bytes that name resolves to without re-deriving the (dotted) id segments from it. A name
// that could escape the task directory is rejected, never normalized.
export function readEvidenceFile(rootDir: string, taskId: string, fileName: string): string | null {
  if (fileName.length === 0 || fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
    return null
  }
  try {
    return readFileSync(join(rootDir, segment(taskId, "taskId"), fileName), "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    throw error
  }
}

function receiptPath(rootDir: string, taskId: string, epoch: number): string {
  return join(rootDir, segment(taskId, "taskId"), `${epoch}.json`)
}

export function writeCaptureReceipt(rootDir: string, receipt: CaptureReceipt): string {
  const target = receiptPath(rootDir, receipt.taskId, receipt.epoch)
  const dir = join(rootDir, receipt.taskId)
  mkdirSync(dir, { recursive: true })
  const temp = `${target}.${process.pid}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(receipt))
    renameSync(temp, target)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {
      // The temp file may not exist; the original write error below is the one that matters.
    }
    throw new Error(`failed to persist capture receipt for ${receipt.taskId}/${receipt.epoch}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return target
}

// A missing receipt and an unreadable one are different failures, and the gate names both. Neither
// is ever treated as "nothing to check": acceptance requires a receipt the host itself wrote.
export function readCaptureReceipt(rootDir: string, taskId: string, epoch: number): CaptureReceiptRead {
  let raw: string
  try {
    raw = readFileSync(receiptPath(rootDir, taskId, epoch), "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "missing" }
    return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) }
  }
  let value: unknown
  try {
    // SAFETY: JSON boundary; the envelope is validated field-by-field below before use.
    value = JSON.parse(raw) as unknown
  } catch {
    return { kind: "invalid", reason: "capture receipt is not valid JSON" }
  }
  if (value === null || Array.isArray(value)) return { kind: "invalid", reason: "capture receipt is not an object" }
  // SAFETY: the envelope fields checked below are the ones the gate reads; record entries are
  // validated one by one before any of them is trusted.
  const envelope = value as { readonly taskId?: unknown; readonly epoch?: unknown; readonly dagRunId?: unknown; readonly sourceRevision?: unknown; readonly records?: unknown }
  if (typeof envelope.taskId !== "string" || envelope.taskId.length === 0) return { kind: "invalid", reason: "capture receipt has no task id" }
  if (typeof envelope.epoch !== "number" || !Number.isInteger(envelope.epoch) || envelope.epoch < 0) return { kind: "invalid", reason: "capture receipt has no epoch" }
  if (typeof envelope.dagRunId !== "string") return { kind: "invalid", reason: "capture receipt has no DAG run id" }
  if (typeof envelope.sourceRevision !== "string") return { kind: "invalid", reason: "capture receipt has no source revision" }
  if (!Array.isArray(envelope.records)) return { kind: "invalid", reason: "capture receipt has no record list" }
  const records: CaptureReceiptRecord[] = []
  for (const entry of envelope.records) {
    if (entry === null || Array.isArray(entry)) return { kind: "invalid", reason: "capture receipt record is not an object" }
    // SAFETY: each field is type-checked before it is copied into the typed receipt.
    const record = entry as { readonly file?: unknown; readonly sha256?: unknown; readonly checkId?: unknown; readonly status?: unknown }
    if (typeof record.file !== "string" || record.file.length === 0) return { kind: "invalid", reason: "capture receipt record has no file" }
    if (typeof record.sha256 !== "string" || record.sha256.length === 0) return { kind: "invalid", reason: "capture receipt record has no digest" }
    if (typeof record.checkId !== "string" || record.checkId.length === 0) return { kind: "invalid", reason: "capture receipt record has no check id" }
    if (!isReceiptStatus(record.status)) return { kind: "invalid", reason: "capture receipt record has an unknown status" }
    records.push({ file: record.file, sha256: record.sha256, checkId: record.checkId, status: record.status })
  }
  return {
    kind: "found",
    receipt: {
      taskId: envelope.taskId,
      epoch: envelope.epoch,
      dagRunId: envelope.dagRunId,
      sourceRevision: envelope.sourceRevision,
      records,
    },
  }
}

function isReceiptStatus(value: unknown): value is CaptureReceiptRecord["status"] {
  const statuses: readonly unknown[] = DAG_VERIFICATION_STATUSES
  return statuses.includes(value)
}

