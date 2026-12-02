/**
 * bash.ts — the native `bash` tool: bounded command execution inside the workspace.
 *
 * What this enforces: the working directory is contained by the shared rule, the run
 * has a deadline, both streams are capped, and the whole process tree is killed on
 * timeout so a shell cannot outlive its call. The exit code is reported as it was — a
 * non-zero exit is a failure, never an empty success.
 *
 * What this does NOT do: there is no OS sandbox, no host approval round-trip in this
 * package, and no filesystem boundary at all — the workspace is only the default
 * working directory, so a command may read or write any path the app's OS identity can
 * reach. On Windows the tree kill cannot be guaranteed: `taskkill /T` needs a live
 * leader, so a grandchild that outlives its shell may survive the deadline. Treat this
 * tool as an audited action, not as containment.
 */

import { spawn } from "node:child_process"
import { z } from "zod"

import type { OmoJsonObject, OmoToolContext, OmoToolDefinition } from "../../plugin-types.ts"
import { resolveInsideWorkspace, workspaceRootFor } from "./containment.ts"
import { workspaceApprovalDenied, workspaceInputRefused, workspacePollingRefused, workspaceUnauthenticated } from "./errors.ts"
import { sharedCommandLoopGuard, type CommandLoopGuard } from "./wait-guard.ts"

export const BASH_TOOL_NAME = "bash"

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const OUTPUT_LIMIT_BYTES = 64 * 1024

const BASH_DESCRIPTION =
  "Run a shell command with the project workspace as its working directory. Returns the exit code with bounded stdout and stderr; a non-zero exit is reported as a failure. On Windows the command runs under cmd.exe, not PowerShell: use cmd syntax and single backslashes in paths. A bare shell sleep is refused: a spawned child's completion message or the monitor tool is the wait primitive."

const BashArgs = z.object({
  command: z.string().trim().min(1),
  cwd: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS).optional(),
})

type StreamCapture = { readonly text: string; readonly truncated: boolean; readonly bytes: number }

const capture = () => {
  const chunks: Buffer[] = []
  let bytes = 0
  let truncated = false
  return {
    push: (chunk) => {
      bytes += chunk.length
      if (bytes <= OUTPUT_LIMIT_BYTES) chunks.push(chunk)
      else truncated = true
    },
    result: (): StreamCapture => ({
      text: Buffer.concat(chunks).toString("utf8"),
      truncated,
      bytes,
    }),
  }
}

const killTree = async (pid: number | undefined, platform: NodeJS.Platform): Promise<void> => {
  if (pid === undefined) return
  if (platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      const done = setTimeout(() => resolve(), 5000)
      killer.on("close", () => {
        clearTimeout(done)
        resolve()
      })
      killer.on("error", () => {
        clearTimeout(done)
        resolve()
      })
    })
    return
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      return
    }
  }
}

type BashInvocation =
  | { readonly kind: "argv"; readonly shell: string; readonly argv: readonly string[]; readonly detached: boolean }
  | { readonly kind: "shell"; readonly shell: string; readonly command: string; readonly detached: boolean }

/**
 * The exact invocation for a platform, kept separate from spawning so both
 * branches can be tested anywhere.
 *
 * Windows runs through Node's own cmd.exe shell form. Commands carry quotes of
 * their own (`powershell -Command "..."`, `cmd /c "a & b"`), and handing that
 * string to cmd.exe as an argv element makes Node escape the inner quotes, so
 * cmd receives `\"...\"`: PowerShell then prints the command text instead of
 * running it, and quoted `&` chains fail. `shell: "cmd.exe"` builds the
 * `cmd.exe /d /s /c "..."` line with the quoting cmd expects.
 */
export const bashInvocation = (platform: NodeJS.Platform, command: string): BashInvocation =>
  platform === "win32"
    ? { kind: "shell", shell: "cmd.exe", command, detached: false }
    : { kind: "argv", shell: "/bin/bash", argv: ["/bin/bash", "-lc", command], detached: true }

export function createWorkspaceBashTool(options: { readonly directory: string; readonly loopGuard?: CommandLoopGuard }): OmoToolDefinition {
  return {
    description: BASH_DESCRIPTION,
    args: {
      properties: {
        command: { type: "string", description: "Command line to run through the platform shell (cmd.exe on Windows, /bin/bash elsewhere)." },
        cwd: { type: "string", description: "Working directory inside the workspace; defaults to the project root." },
        timeoutMs: { type: "number", description: `Deadline in milliseconds, 1-${MAX_TIMEOUT_MS}.` },
      },
    },
    execute: async (toolArgs: OmoJsonObject, context?: OmoToolContext) => {
      if (context?.authenticated !== true) workspaceUnauthenticated(BASH_TOOL_NAME)
      const parsed = BashArgs.safeParse(toolArgs)
      if (!parsed.success) {
        const named = z.object({ command: z.string() }).safeParse(toolArgs)
        workspaceInputRefused(named.success ? named.data.command : "", parsed.error.issues[0]?.message ?? "invalid arguments")
      }
      const cwd = resolveInsideWorkspace(workspaceRootFor(options.directory, context), parsed.data.cwd ?? ".")
      const guard = options.loopGuard ?? sharedCommandLoopGuard
      const verdict = guard.check(context.sessionID ?? "", parsed.data.command)
      if (!verdict.allowed) workspacePollingRefused(BASH_TOOL_NAME, verdict.reason ?? "this command repeats a wait pattern")
      const timeoutMs = parsed.data.timeoutMs ?? DEFAULT_TIMEOUT_MS
      // The host owns the veto: when it offers an approval surface, the command does
      // not start until that surface allows it. No surface means no approval, and the
      // result says so instead of implying one was granted.
      let approval = "not offered by this runtime"
      if (context?.ask !== undefined) {
        try {
          await context.ask({ permission: BASH_TOOL_NAME, patterns: [parsed.data.command], metadata: { cwd, sessionID: context.sessionID } })
          approval = "granted by host"
        } catch (error) {
          workspaceApprovalDenied(BASH_TOOL_NAME, error instanceof Error ? error.message : String(error))
        }
      }
      const platform = process.platform
      const invocation = bashInvocation(platform, parsed.data.command)

      const stdout = capture()
      const stderr = capture()
      const child = invocation.kind === "shell"
        ? spawn(invocation.command, {
            shell: invocation.shell,
            cwd,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            detached: invocation.detached,
          })
        : spawn(invocation.argv[0], invocation.argv.slice(1), {
            cwd,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            detached: invocation.detached,
          })

      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk))
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk))

      const outcome = await new Promise<{ kind: "exit" | "timeout" | "error"; code: number | null; signal: string | null; message?: string }>((resolve) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          void killTree(child.pid, platform).then(() => resolve({ kind: "timeout", code: null, signal: null }))
        }, timeoutMs)
        child.on("error", (error: Error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ kind: "error", code: null, signal: null, message: error.message })
        })
        child.on("close", (code: number | null, signal: string | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ kind: "exit", code, signal })
        })
      })

      const out = stdout.result()
      const err = stderr.result()
      const header =
        outcome.kind === "timeout"
          ? `timed out after ${timeoutMs}ms`
          : outcome.kind === "error"
            ? `could not start: ${outcome.message ?? "unknown error"}`
            : `exit ${outcome.code ?? "none"}${outcome.signal === null ? "" : ` (signal ${outcome.signal})`}`
      const parts = [header, `shell: ${invocation.shell}`, `approval: ${approval}`]
      parts.push(`stdout${out.truncated ? ` (truncated at ${OUTPUT_LIMIT_BYTES}B of ${out.bytes}B)` : ""}:`)
      parts.push(out.text.length > 0 ? out.text.replace(/\s+$/, "") : "(empty)")
      if (err.text.length > 0 || err.truncated) {
        parts.push(`stderr${err.truncated ? ` (truncated at ${OUTPUT_LIMIT_BYTES}B of ${err.bytes}B)` : ""}:`)
        parts.push(err.text.replace(/\s+$/, ""))
      }
      return parts.join("\n")
    },
  }
}
