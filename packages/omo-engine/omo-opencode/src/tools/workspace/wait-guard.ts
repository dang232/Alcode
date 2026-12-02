/**
 * wait-guard.ts — refuse a shell polling loop before it consumes the turn.
 *
 * The harness has two real waits and neither is a shell sleep: a spawned child
 * posts a completion message into the parent session when it goes idle, and
 * `monitor` posts the matching line back into the session. A sleep loop
 * produces neither — it only burns wall-clock and tool calls. One code-mode
 * script ran `dir /b analysis` + `Start-Sleep -Seconds 45` more than twenty
 * times because the run procedure told it to poll.
 *
 * The guard is narrow so it never refuses ordinary work: a bare wait command
 * is allowed once per session, and an exact command repeated beyond the limit
 * in one session is refused as a poll.
 */

const BARE_WAIT_ALLOWANCE = 1

const DEFAULT_REPEAT_LIMIT = 4

const MAX_TRACKED_SESSIONS = 256
const MAX_COMMANDS_PER_SESSION = 64

export interface WaitGuardVerdict {
  readonly allowed: boolean
  readonly reason?: string
}

export interface CommandLoopGuard {
  check: (sessionID: string, command: string) => WaitGuardVerdict
  forget: (sessionID: string) => void
}

const SHELL_WRAPPER =
  /^(?:cmd(?:\.exe)?\s+(?:\/[a-z]\s+)+|(?:powershell|pwsh)(?:\.exe)?\s+(?:-no(?:profile)|-noprofile)\s+(?:-command|-c)\s+)/i

export function unwrapShellCommand(command: string): string {
  let text = command.trim()
  for (let step = 0; step < 3; step += 1) {
    text = text.replace(/^["']+/, "").trim()
    const match = SHELL_WRAPPER.exec(text)
    if (match === null) break
    text = text.slice(match[0].length).trim()
  }
  return text.replace(/^["']+/, "").replace(/["']+$/, "").trim()
}

export function isBareWaitCommand(command: string): boolean {
  const text = unwrapShellCommand(command).toLowerCase()
  if (text.length === 0) return false
  if (/^start-sleep(?:\s|$)/.test(text)) return true
  if (/^sleep\s+\d+(?:\.\d+)?$/.test(text)) return true
  if (/^timeout\s+\/t\s+\d+(?:\s+.*)?$/.test(text)) return true
  if (/^timeout\s+\d+(?:\.\d+)?$/.test(text)) return true
  if (/^ping\s+-n\s+\d+\s+(?:127\.0\.0\.1|localhost)(?:\s*>.*)?$/.test(text)) return true
  return false
}

export interface CommandLoopGuardOptions {
  readonly repeatLimit?: number
  readonly bareWaitAllowance?: number
  readonly maxSessions?: number
}

interface SessionWaitState {
  readonly counts: Map<string, number>
  waits: number
}

export function createCommandLoopGuard(options: CommandLoopGuardOptions = {}): CommandLoopGuard {
  const repeatLimit = options.repeatLimit ?? DEFAULT_REPEAT_LIMIT
  const bareWaitAllowance = options.bareWaitAllowance ?? BARE_WAIT_ALLOWANCE
  const maxSessions = options.maxSessions ?? MAX_TRACKED_SESSIONS
  const sessions = new Map<string, SessionWaitState>()

  const stateFor = (sessionID: string): SessionWaitState => {
    const existing = sessions.get(sessionID)
    if (existing !== undefined) return existing
    const fresh: SessionWaitState = { counts: new Map<string, number>(), waits: 0 }
    sessions.set(sessionID, fresh)
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value
      if (oldest === undefined) break
      sessions.delete(oldest)
    }
    return fresh
  }

  return {
    check: (sessionID, command) => {
      const scope = sessionID.trim()
      const commandKey = command.replace(/\s+/g, " ").trim()
      if (scope.length === 0 || commandKey.length === 0) return { allowed: true }
      const state = stateFor(scope)
      const seen = state.counts.get(commandKey) ?? 0
      const bareWait = isBareWaitCommand(commandKey)

      if (bareWait && state.waits >= bareWaitAllowance) {
        return {
          allowed: false,
          reason:
            `'${commandKey}' is a bare shell sleep, and this session already spent its wait on one. ` +
            "A shell sleep is not a wait here: a spawned child posts a completion message into this session " +
            "when it goes idle, and `monitor` wakes the session on a matched line. End your turn and act on " +
            "that message instead of sleeping again",
        }
      }

      if (seen >= repeatLimit) {
        return {
          allowed: false,
          reason:
            `'${commandKey}' already ran ${seen} times in this session. That is a polling loop, not progress. ` +
            "Stop calling it: keep the child session id the spawn returned, end your turn, and record the " +
            "result when its completion message arrives. For a condition that is not a session, call `monitor` " +
            "once and end your turn",
        }
      }

      state.counts.set(commandKey, seen + 1)
      if (state.counts.size > MAX_COMMANDS_PER_SESSION) {
        const oldestCommand = state.counts.keys().next().value
        if (oldestCommand !== undefined) state.counts.delete(oldestCommand)
      }
      if (bareWait) state.waits += 1
      return { allowed: true }
    },
    forget: (sessionID) => {
      sessions.delete(sessionID)
    },
  }
}

/**
 * One guard per process: the bash tool is instantiated by several host
 * entrypoints, and a per-instance counter would let the same session poll
 * past the limit through a second instance.
 */
export const sharedCommandLoopGuard: CommandLoopGuard = createCommandLoopGuard()
