import type {
  SyncEvent,
  WorkspaceActorRow,
  WorkspaceAgentRow,
  WorkspaceApprovalRow,
  WorkspaceArtifactRow,
  WorkspaceBaselineRow,
  WorkspaceCheckRow,
  WorkspaceIntegrationRow,
  WorkspaceRoomEntry,
  WorkspaceRunRow,
  WorkspaceTaskRow,
  WorkspaceTaskStatesSnapshot,
  WorkspaceWatcherRow,
} from "@/lib/opencode/events"
import type { State } from "./types"

/**
 * Agent Workspace rows in the directory store.
 *
 * Every row is keyed by its stable identity and replaced whole, so a replayed
 * event after a reconnect cannot create a second row. `updatedAt`/`at` is the
 * row's own monotonic stamp: an event older than what the store already holds
 * is ignored rather than rolling the row back. The task-state projection is
 * keyed by run because the controller publishes it as one authoritative
 * snapshot of the queues, not as a set of patches.
 */
export type WorkspaceState = {
  runs: Record<string, WorkspaceRunRow>
  tasks: Record<string, WorkspaceTaskRow>
  taskStates: Record<string, WorkspaceTaskStatesSnapshot>
  agents: Record<string, WorkspaceAgentRow & { teamRunId: string }>
  actors: Record<string, WorkspaceActorRow>
  watchers: Record<string, WorkspaceWatcherRow>
  baselines: Record<string, WorkspaceBaselineRow>
  integrations: Record<string, WorkspaceIntegrationRow>
  artifacts: Record<string, WorkspaceArtifactRow>
  checks: Record<string, WorkspaceCheckRow>
  approvals: Record<string, WorkspaceApprovalRow>
  room: Record<string, WorkspaceRoomEntry & { teamRunId: string }>
}

export const EMPTY_WORKSPACE_STATE: WorkspaceState = Object.freeze({
  runs: {},
  tasks: {},
  taskStates: {},
  agents: {},
  actors: {},
  watchers: {},
  baselines: {},
  integrations: {},
  artifacts: {},
  checks: {},
  approvals: {},
  room: {},
})

function upsert<T extends object>(
  record: Record<string, T>,
  id: string,
  row: T,
  timestamp: (value: T) => number,
): Record<string, T> | null {
  const existing = record[id]
  if (existing !== undefined) {
    if (timestamp(existing) > timestamp(row)) return null
    if (JSON.stringify(existing) === JSON.stringify(row)) return null
  }
  return { ...record, [id]: row }
}

const agentKey = (teamRunId: string, instanceKey: string) => `${teamRunId}/${instanceKey}`

/**
 * Applies one workspace event to the draft. Returns false for an event that is
 * not a workspace event, a replay of the row already held, or a stale update.
 * The caller clones the `workspace` field once per batch; each branch clones
 * only the map it writes.
 */
export function applyWorkspaceEvent(draft: State, event: SyncEvent): boolean {
  const workspace = draft.workspace
  switch (event.type) {
    case "workspace.run.updated": {
      const next = upsert(workspace.runs, event.properties.teamRunId, event.properties, (row) => row.updatedAt)
      if (next === null) return false
      draft.workspace = { ...workspace, runs: next }
      return true
    }
    case "workspace.task.updated": {
      const { teamRunId, task, cap, taskStates, updatedAt } = event.properties
      if (task !== undefined) {
        const row: WorkspaceTaskRow = { ...task, teamRunId, updatedAt }
        const next = upsert(workspace.tasks, row.taskId, row, (value) => value.updatedAt)
        if (next === null) return false
        draft.workspace = { ...workspace, tasks: next }
        return true
      }
      if (taskStates !== undefined && cap !== undefined) {
        const snapshot: WorkspaceTaskStatesSnapshot = { cap, taskStates, updatedAt }
        const next = upsert(workspace.taskStates, teamRunId, snapshot, (value) => value.updatedAt)
        if (next === null) return false
        draft.workspace = { ...workspace, taskStates: next }
        return true
      }
      return false
    }
    case "workspace.agent.updated": {
      const { teamRunId, agent } = event.properties
      const row = { ...agent, teamRunId }
      const next = upsert(workspace.agents, agentKey(teamRunId, agent.instanceKey), row, (value) => value.updatedAt)
      if (next === null) return false
      draft.workspace = { ...workspace, agents: next }
      return true
    }
    case "workspace.actor.updated": {
      const { actor } = event.properties
      const next = upsert(workspace.actors, actor.actorId, actor, (value) => value.updatedAt)
      if (next === null) return false
      draft.workspace = { ...workspace, actors: next }
      return true
    }
    case "workspace.watcher.updated": {
      const next = upsert(workspace.watchers, event.properties.teamRunId, event.properties, (value) => value.at)
      if (next === null) return false
      draft.workspace = { ...workspace, watchers: next }
      return true
    }
    case "workspace.baseline.updated": {
      const next = upsert(workspace.baselines, event.properties.teamRunId, event.properties, (value) => value.updatedAt)
      if (next === null) return false
      draft.workspace = { ...workspace, baselines: next }
      return true
    }
    case "workspace.integration.updated": {
      const next = upsert(workspace.integrations, event.properties.candidateId, event.properties, (value) => value.updatedAt)
      if (next === null) return false
      draft.workspace = { ...workspace, integrations: next }
      return true
    }
    case "workspace.artifact.updated": {
      const { artifact } = event.properties
      const next = upsert(workspace.artifacts, artifact.artifactId, artifact, (value) => value.createdAt)
      if (next === null) return false
      draft.workspace = { ...workspace, artifacts: next }
      return true
    }
    case "workspace.check.updated": {
      const { check } = event.properties
      const next = upsert(workspace.checks, check.evidenceId, check, (value) => value.createdAt)
      if (next === null) return false
      draft.workspace = { ...workspace, checks: next }
      return true
    }
    case "workspace.approval.updated": {
      const { approval } = event.properties
      const next = upsert(workspace.approvals, approval.id, approval, (value) => value.decidedAt ?? value.requestedAt)
      if (next === null) return false
      draft.workspace = { ...workspace, approvals: next }
      return true
    }
    case "workspace.room.updated": {
      const { teamRunId, entry } = event.properties
      const key = `${teamRunId}:${entry.messageId}`
      if (workspace.room[key] !== undefined) return false
      draft.workspace = { ...workspace, room: { ...workspace.room, [key]: { ...entry, teamRunId } } }
      return true
    }
    default:
      return false
  }
}

export const selectWorkspaceRun = (state: State, teamRunId: string | undefined): WorkspaceRunRow | undefined =>
  teamRunId === undefined ? undefined : state.workspace.runs[teamRunId]

export const selectWorkspaceTaskStates = (state: State, teamRunId: string | undefined): WorkspaceTaskStatesSnapshot | undefined =>
  teamRunId === undefined ? undefined : state.workspace.taskStates[teamRunId]

export const selectWorkspaceWatcher = (state: State, teamRunId: string | undefined): WorkspaceWatcherRow | undefined =>
  teamRunId === undefined ? undefined : state.workspace.watchers[teamRunId]

export const selectWorkspaceBaseline = (state: State, teamRunId: string | undefined): WorkspaceBaselineRow | undefined =>
  teamRunId === undefined ? undefined : state.workspace.baselines[teamRunId]

export const selectWorkspaceActor = (state: State, actorId: string | undefined): WorkspaceActorRow | undefined =>
  actorId === undefined ? undefined : state.workspace.actors[actorId]
