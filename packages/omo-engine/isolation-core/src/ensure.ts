import { randomBytes } from "node:crypto"
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { IsolationUnavailableError, resolveCandidates, type BackendKind, type IsolationBackend } from "./backend"
import { chooseBaseDir } from "./base-dir"
import { markStarted } from "./backend-marker"
import { writeOwnerMarker, type IsolationOwner } from "./owner"
import { detachGitDir, scanNestedGitDirs, type NestedGitResult } from "./git/detach-git-dir"
import { exists, git, gitResult } from "./git/command"

export interface IsolationHandle {
  readonly mergedDir: string
  readonly baseDir: string
  readonly backend: BackendKind
  readonly fellBack: boolean
  readonly fallbackReason: string | null
  readonly strategy_detail?: string
  readonly nested_git_rewritten: string[]
  readonly nested_git_skipped: string[]
  readonly stop: (mergedDir: string) => Promise<void>
  readonly relocate?: (from: string, to: string) => Promise<void>
}

export interface EnsureIsolationOptions {
  readonly repoRoot: string
  readonly id: string
  readonly preferred?: BackendKind | "auto"
  readonly backends: readonly IsolationBackend[]
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly owner?: IsolationOwner
  readonly maxCopyBytes?: number
}

export class IsolationExistsError extends Error {
  readonly name = "IsolationExistsError"
  readonly code = "isolation_exists"
}

// A clone backend adds a Git worktree to the source repository and detach then
// prunes that registration. Those operations touch one shared metadata store,
// so two ensures for the same repository must not interleave even when their
// sandbox directories differ.
const repoStartQueues = new Map<string, Promise<void>>()
function repoQueueKey(repoRoot: string): string {
  const resolved = resolve(repoRoot)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}
async function withRepoStartQueue<T>(repoRoot: string, run: () => Promise<T>): Promise<T> {
  const key = repoQueueKey(repoRoot)
  const previous = repoStartQueues.get(key) ?? Promise.resolve()
  let release: () => void = () => {}
  const turn = new Promise<void>((resolveTurn) => { release = resolveTurn })
  const tail = previous.then(() => turn)
  repoStartQueues.set(key, tail)
  try {
    await previous
    return await run()
  } finally {
    release()
    if (repoStartQueues.get(key) === tail) repoStartQueues.delete(key)
  }
}

export async function relocateSandbox(backend: Pick<IsolationBackend, "relocate">, from: string, to: string): Promise<void> {
  if (backend.relocate) await backend.relocate(from, to)
  else await rename(from, to)
}

export async function ensureIsolation(options: EnsureIsolationOptions): Promise<IsolationHandle> {
  const { repoRoot, id, backends } = options
  const { baseDir, crossDevice } = await chooseBaseDir(repoRoot, options.homeDir ?? homedir(), id)
  const { candidates } = resolveCandidates(options.platform ?? process.platform, options.preferred)
  const creating = `${baseDir}.creating-${process.pid}`
  const merged = join(creating, "m")
  try {
    await lstat(baseDir)
    throw new IsolationExistsError(`Isolation already exists: ${baseDir}`)
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
  }
  let fallbackReason: string | null = null
  for (const [index, kind] of candidates.entries()) {
    const backend = backends.find((entry) => entry.kind === kind)
    if (!backend) {
      fallbackReason ??= `No implementation for ${kind}`
      continue
    }
    try {
      const probe = await backend.probe(repoRoot, { id, baseDir: creating, crossDevice, maxCopyBytes: options.maxCopyBytes })
      if (!probe.available) throw new IsolationUnavailableError(probe.reason ?? `${kind} is unavailable`)
      if (crossDevice && backend.clonesTree) throw new IsolationUnavailableError(`${kind} requires the same device`)
    } catch (error) {
      if (!(error instanceof IsolationUnavailableError)) throw error
      fallbackReason ??= error.message
      continue
    }
    await mkdir(dirname(baseDir), { recursive: true })
    // Exclusive creation prevents another ensure in this process from deleting an active clone.
    await mkdir(creating)
    let startAttempted = false
    try {
      await writeOwnerMarker(creating, id, options.owner)
      await writeFile(join(creating, ".omo-isolation-backend.json"), JSON.stringify({ backend: kind }))
      startAttempted = true
      let detail: void | { strategy_detail: string } | undefined
      let nested: NestedGitResult = { nested_git_rewritten: [], nested_git_skipped: [] }
      const common = await exists(join(repoRoot, ".git"))
        ? (await git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).toString().trim()
        : join(repoRoot, ".git")
      for (let attempt = 0; attempt < 2; attempt++) {
        const outcome = await withRepoStartQueue(repoRoot, async () => {
          const started = await backend.start(repoRoot, merged, { id, baseDir: creating, crossDevice, maxCopyBytes: options.maxCopyBytes })
          await markStarted(creating, kind)
          const detached = await detachGitDir(merged, common)
          nested = await scanNestedGitDirs(merged)
          if (detached === "no-git") return { started, ok: true, stderr: "" }
          const status = await gitResult(merged, ["status", "--porcelain"])
          return { started, ok: status.code === 0, stderr: status.stderr }
        })
        detail = outcome.started
        if (outcome.ok) break
        if (attempt === 1) throw new Error(`Git snapshot inconsistent after retry: ${outcome.stderr}`)
        await backend.stop(merged)
        // Mount backends may remove the whole base during teardown.
        await mkdir(creating, { recursive: true })
        await writeOwnerMarker(creating, id, options.owner)
        await writeFile(join(creating, ".omo-isolation-backend.json"), JSON.stringify({ backend: kind }))
      }
      await relocateSandbox(backend, creating, baseDir)
      return {
        baseDir, mergedDir: join(baseDir, "m"), backend: kind,
        fellBack: index > 0, fallbackReason, strategy_detail: detail?.strategy_detail, ...nested,
        stop: (path) => backend.stop(path),
        relocate: backend.relocate ? (from, to) => backend.relocate!(from, to) : undefined,
      }
    } catch (error) {
      if (startAttempted) {
        try {
          await backend.stop(merged)
        } catch (stopError) {
          throw new AggregateError([error, stopError], `Isolation teardown failed: ${creating}`)
        }
      }
      await rm(creating, { recursive: true, force: true })
      if (!(error instanceof IsolationUnavailableError)) throw error
      fallbackReason ??= error.message
    }
  }
  throw new IsolationUnavailableError(fallbackReason ?? "No isolation backend is available")
}

export async function cleanupIsolation(handle: IsolationHandle): Promise<void> {
  await handle.stop(handle.mergedDir)
  await rm(handle.baseDir, { recursive: true, force: true })
}

export async function retainIsolation(handle: IsolationHandle, reason: string): Promise<string> {
  const retained = `${handle.baseDir}.retained-${Date.now()}-${randomBytes(6).toString("hex")}`
  await writeFile(join(handle.baseDir, ".omo-isolation-retained.json"), JSON.stringify({ reason }))
  await relocateSandbox(handle, handle.baseDir, retained)
  return retained
}
