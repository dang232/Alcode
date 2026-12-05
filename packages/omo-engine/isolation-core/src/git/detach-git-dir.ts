import { realpathSync } from "node:fs"
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { IsolationUnavailableError } from "../backend"
import { exists, git, gitResult } from "./command"

async function canonical(path: string): Promise<string> {
  // The native resolver expands 8.3 short names (RUNNER~1) that git's own
  // long-path registrations carry; the JS resolver leaves them unexpanded, so
  // back-pointer identity checks would never match on such paths.
  const value = realpathSync.native(path)
  return process.platform === "win32" ? value.toLowerCase() : value
}
async function gitdir(entry: string): Promise<string> {
  const text = (await readFile(entry, "utf8")).trim()
  if (!text.startsWith("gitdir: ")) throw new Error(`Invalid gitdir file: ${entry}`)
  return resolve(dirname(entry), text.slice(8))
}
async function removeLocks(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.name.endsWith(".lock")) await rm(path, { recursive: true, force: true })
    else if (entry.isDirectory()) await removeLocks(path)
  }
}
async function unset(config: string, key: string): Promise<void> {
  const result = await gitResult(dirname(config), ["config", "--file", config, "--unset-all", key])
  if (result.code !== 0 && result.code !== 5) throw new Error(`git config unset ${key}: ${result.stderr}`)
}

/** Git config values are quoted only when a raw value would change the parse. */
function quoteConfigValue(value: string): string {
  if (/^[A-Za-z0-9._/@+:=,-]*$/.test(value)) return value
  let escaped = ""
  for (const char of value) {
    switch (char) {
      case "\\": escaped += "\\\\"; break
      case '"': escaped += '\\"'; break
      case "\n": escaped += "\\n"; break
      case "\t": escaped += "\\t"; break
      case "\b": escaped += "\\b"; break
      default: escaped += char
    }
  }
  return `"${escaped}"`
}

/**
 * Render the private config in one write. `git config --file ... --add` per key
 * opens a `.lock` next to the file for every value; under load that transient
 * lock can fail with an empty stderr and leave the clone half-configured. A
 * single owned file write has no lock to contend with.
 */
function renderPrivateConfig(records: readonly { key: string; value: string }[]): string {
  const lines = ["[core]", "\trepositoryformatversion = 0"]
  let section = "core"
  for (const record of records) {
    const separator = record.key.indexOf(".")
    const nextSection = separator < 0 ? section : record.key.slice(0, separator)
    const name = separator < 0 ? record.key : record.key.slice(separator + 1)
    if (nextSection !== section) {
      lines.push(`[${nextSection}]`)
      section = nextSection
    }
    lines.push(`\t${name} = ${quoteConfigValue(record.value)}`)
  }
  return `${lines.join("\n")}\n`
}
async function copyOptional(src: string, dst: string): Promise<void> {
  if (!(await exists(src))) return
  await mkdir(dirname(dst), { recursive: true })
  await cp(src, dst, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true })
}

/** Shared Git mutation targets (objects, refs, HEAD, index, config) must stay
 * inside the copied metadata directory; a symlink escape would let isolated
 * operations mutate the source repository's store. */
async function assertContainedMetadata(gitDir: string): Promise<void> {
  const real = await canonical(gitDir)
  const inside = (path: string) => path === real || path.startsWith(real + sep)
  for (const name of ["objects", "refs", "HEAD", "config", "index"]) {
    const area = join(gitDir, name)
    if (!(await exists(area))) continue
    const info = await lstat(area)
    if (info.isSymbolicLink()) {
      if (!inside(await canonical(area))) throw new IsolationUnavailableError(`git metadata ${name} escapes the repository copy: ${gitDir}`)
      continue
    }
    if (!info.isDirectory()) continue
    const walk = async (dir: string): Promise<void> => {
      for (const child of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, child.name)
        if (child.isSymbolicLink()) {
          if (!inside(await canonical(path))) throw new IsolationUnavailableError(`git metadata under ${name} escapes the repository copy: ${gitDir}`)
        } else if (child.isDirectory()) await walk(path)
      }
    }
    await walk(area)
  }
}
/** Directory-form Git metadata becomes standalone: no locks, no external worktree
 * target, and no shared mutation targets. */
async function sanitizeStandaloneGitDir(entry: string): Promise<void> {
  await removeLocks(entry)
  if (await exists(join(entry, "config"))) {
    await unset(join(entry, "config"), "core.worktree")
    await unset(join(entry, "config"), "core.bare")
  }
  await assertContainedMetadata(entry)
}

const detachQueues = new Map<string, Promise<void>>()
function detachQueueKey(worktreeRoot: string): string {
  const resolved = resolve(worktreeRoot)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

/** One worktree's metadata is rewritten by exactly one detach at a time. */
export function detachGitDir(worktreeRoot: string, sourceCommonDir: string): Promise<"no-git" | "independent" | "detached"> {
  const key = detachQueueKey(worktreeRoot)
  const previous = detachQueues.get(key) ?? Promise.resolve()
  let release: () => void = () => {}
  const turn = new Promise<void>((resolveTurn) => { release = resolveTurn })
  const tail = previous.then(() => turn)
  detachQueues.set(key, tail)
  return (async () => {
    try {
      await previous
      return await detachGitDirUnlocked(worktreeRoot, sourceCommonDir)
    } finally {
      release()
      if (detachQueues.get(key) === tail) detachQueues.delete(key)
    }
  })()
}

async function detachGitDirUnlocked(worktreeRoot: string, sourceCommonDir: string): Promise<"no-git" | "independent" | "detached"> {
  const entry = join(worktreeRoot, ".git")
  if (!(await exists(entry))) return "no-git"
  const meta = await lstat(entry)
  if (meta.isDirectory()) {
    await sanitizeStandaloneGitDir(entry)
    return "independent"
  }
  if (!meta.isFile()) throw new IsolationUnavailableError(".git must not share metadata through a symlink")
  const admin = await gitdir(entry)
  // Canonicalize through the same resolver and case rules as every identity
  // comparison below, or the prune guard compares mismatched forms on win32.
  const common = await canonical(sourceCommonDir)
  let ownAdmin = false
  if (await exists(join(admin, "gitdir"))) {
    const backPointer = (await readFile(join(admin, "gitdir"), "utf8")).trim()
    const target = resolve(admin, backPointer)
    if (await exists(target)) ownAdmin = await canonical(target) === await canonical(entry)
  }
  const privateDir = await mkdtemp(join(worktreeRoot, ".git-private-"))
  try {
    await mkdir(join(privateDir, "objects/info"), { recursive: true })
    await mkdir(join(privateDir, "refs"))
    await writeFile(join(privateDir, "HEAD"), await readFile(join(admin, "HEAD")))
    const records: { key: string; value: string }[] = []
    if (await exists(join(common, "config"))) {
      const sourceConfig = await git(common, ["config", "--file", join(common, "config"), "--null", "--list", "--no-includes"])
      for (const record of sourceConfig.toString().split("\0").filter(Boolean)) {
        const split = record.indexOf("\n")
        const key = split < 0 ? record : record.slice(0, split)
        const value = split < 0 ? "true" : record.slice(split + 1)
        if (/^(user\..+|core\.(filemode|splitindex|sparsecheckout.*|symlinks|autocrlf|ignorecase))$/i.test(key)) {
          records.push({ key, value })
        }
      }
    }
    await writeFile(join(privateDir, "config"), renderPrivateConfig(records))
    for (const name of await readdir(join(common, "refs"))) await copyOptional(join(common, "refs", name), join(privateDir, "refs", name))
    await copyOptional(join(common, "packed-refs"), join(privateDir, "packed-refs"))
    for (const name of ["index", "info/sparse-checkout", "shallow", ...(await readdir(admin)).filter(name => name.startsWith("sharedindex."))]) {
      await copyOptional(join(admin, name), join(privateDir, name))
    }
    if (!(await exists(join(privateDir, "shallow")))) await copyOptional(join(common, "shallow"), join(privateDir, "shallow"))
    await writeFile(join(privateDir, "objects/info/alternates"), `${join(common, "objects")}\n`)
    await removeLocks(privateDir)
    await rm(entry)
    await rename(privateDir, entry)
  } catch (error) {
    await rm(privateDir, { recursive: true, force: true })
    throw error
  }
  if (ownAdmin) {
    // A matching back-pointer alone is not proof of ownership: the registration
    // must also live under the source common directory's worktrees area.
    const worktreesRoot = join(common, "worktrees")
    if (await canonical(admin) === worktreesRoot || (await canonical(admin)).startsWith(worktreesRoot + sep)) {
      await rm(admin, { recursive: true })
      await git(common, ["--git-dir", common, "worktree", "prune"])
    }
  }
  return "detached"
}

export interface NestedGitResult {
  nested_git_rewritten: string[]
  nested_git_skipped: string[]
}
export async function scanNestedGitDirs(merged: string): Promise<NestedGitResult> {
  const result: NestedGitResult = { nested_git_rewritten: [], nested_git_skipped: [] }
  const root = await canonical(merged)
  const inside = (path: string) => path === root || path.startsWith(`${root}${sep}`)
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 0) {
      const entry = join(dir, ".git")
      if (await exists(entry)) {
        const meta = await lstat(entry)
        if (meta.isSymbolicLink()) throw new IsolationUnavailableError(`submodule ${relative(merged, dir)} shares the source gitdir`)
        if (meta.isDirectory()) await sanitizeStandaloneGitDir(entry)
        if (meta.isFile()) {
          const target = await gitdir(entry)
          const resolved = await canonical(target)
          if (!inside(resolved)) {
            const path = relative(merged, dir).split(sep).join("/")
            const replacement = join(merged, ".git/modules", path)
            if (!(await exists(replacement)) || !inside(await canonical(replacement))) {
              throw new IsolationUnavailableError(`submodule ${path} shares the source gitdir`)
            }
            await writeFile(entry, `gitdir: ${relative(dir, replacement).split(sep).join("/")}\n`)
            result.nested_git_rewritten.push(path)
          }
        }
      }
    }
    // No fixed depth cap: symlinked directories are not descended (readdir reports
    // the link itself), so the walk cannot cycle, and stopping early would leave
    // deeper external Git-directory pointers unchecked.
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules") await walk(join(dir, entry.name), depth + 1)
    }
  }
  await walk(merged, 0)
  return result
}
