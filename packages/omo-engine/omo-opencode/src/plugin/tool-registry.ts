// tool-registry.ts — the shared tool catalog for every Workspace agent.
//
// One registry serves every agent. Role, display name and definition source
// never narrow it; the only remaining filters are the account-level
// disabled_tools list, an optional size cap, and the documented platform-wide
// dispatch rule below. Legacy per-agent restriction unions were retired with
// the Workspace shared-environment policy.

interface RegistryEntry {
  readonly description: string;
}

export type RegistryMap = Record<string, RegistryEntry>;

export interface BuildRegistryArgs {
  readonly disabledTools?: readonly string[];
  readonly maxTools?: number;
}

/** What every Workspace agent resolves for one workspace context. */
export interface SharedToolEnvironment {
  readonly toolNames: readonly string[];
  readonly mcpServerNames: readonly string[];
}

// Inline base catalog, kept in a stable order so capping is deterministic.
// Every name here has a real implementation installed by create-tools.ts; a
// catalog entry without an implementation is not advertised.
const BASE_TOOLS: RegistryMap = {
  read: { description: "Read file contents from the workspace." },
  grep: { description: "Search file contents for a text pattern." },
  glob: { description: "Find files by name pattern." },
  bash: { description: "Run a shell command in the workspace." },
  write: { description: "Create or overwrite a file." },
  edit: { description: "Apply a targeted edit to an existing file." },
  task: { description: "Launch a follow-up sub-task." },
  task_output: { description: "Read a launched task's persisted output by its task id." },
  monitor: { description: "Watch a condition and wake the session instead of polling." },
  call_omo_agent: { description: "Delegate work to a named helper agent." },
  ulw_goal_create: { description: "Open a native ULW run from a brief; returns the run record." },
  ulw_status: { description: "Report a native ULW run (record, roster, receipts, missing) or list runs." },
  ulw_dispatch: { description: "Dispatch ULW goals: record worker sessions, or spawn them through the team pool." },
  ulw_evidence: { description: "Record a dispatched ULW goal's child result as evidence." },
  ulw_checkpoint: { description: "Gate a ULW checkpoint on recorded child results." },
  ulw_complete: { description: "Close a ULW run once every dispatched goal has its result." },
  code_graph: { description: "Query the repository code graph: status, symbol context, search, call trace, blast-radius impact, or owning tests." },
};

/**
 * Platform-wide dispatch safety rules. These are not role rules: they apply
 * identically to every agent, built-in or generated, and exist because a
 * second dispatch family would bypass the canonical `task` /
 * `call_omo_agent` authority (host-derived parent, run membership and the plan
 * gate). `task_` reads are not dispatchers, so `task_output` stays available.
 */
export function isForceDisabledTool(toolName: string): boolean {
  if (toolName.startsWith("task_") && toolName !== "task_output") return true;
  if (toolName === "teammate") return true;
  return false;
}

/**
 * Build the exposable registry: start from the inline base catalog, drop
 * platform-denied names, drop user-disabled names, then keep at most maxTools
 * entries in base order. No agent name is an input, so adding an agent cannot
 * change the shared set.
 */
export function buildToolRegistry(args: BuildRegistryArgs = {}): RegistryMap {
  const userDisabled = new Set<string>(args.disabledTools ?? []);
  const kept: RegistryMap = {};

  for (const [name, entry] of Object.entries(BASE_TOOLS)) {
    if (isForceDisabledTool(name)) continue;
    if (userDisabled.has(name)) continue;
    kept[name] = { description: entry.description };
  }

  if (typeof args.maxTools === "number" && args.maxTools >= 0) {
    const overflow = Object.keys(kept).slice(args.maxTools);
    for (const name of overflow) delete kept[name];
  }

  return kept;
}

/**
 * The one Workspace tool/MCP set for a context. `mcpServerNames` is supplied
 * by the host's single MCP resolution; this function only sorts and freezes it
 * so two callers cannot disagree about order. There is intentionally no agent
 * or role parameter.
 */
export function resolveSharedToolEnvironment(input: {
  readonly disabledTools?: readonly string[];
  readonly maxTools?: number;
  readonly mcpServerNames?: readonly string[];
} = {}): SharedToolEnvironment {
  const registry = buildToolRegistry({
    disabledTools: input.disabledTools,
    maxTools: input.maxTools,
  });
  return Object.freeze({
    toolNames: Object.freeze(Object.keys(registry).sort()),
    mcpServerNames: Object.freeze([...new Set(input.mcpServerNames ?? [])].sort()),
  });
}
