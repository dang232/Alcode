import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

/**
 * Opens a new-session draft for the active project with the composer in
 * "Agent Workspace" mode, optionally prefilled. Every launcher entry point goes
 * through here.
 *
 * A workspace run needs a project, so the draft never targets managed Chats.
 * Opening the draft is local state only: no session exists until the user
 * presses Start, which is when the server creates the anchor and the team.
 */
export function openAgentWorkspaceComposer(prompt = ''): void {
  const projects = useProjectsStore.getState();
  const project = projects.projects.find((entry) => entry.id === projects.activeProjectId) ?? projects.projects[0];
  useUIStore.getState().closeMainSurfaces();
  useSessionUIStore.getState().openNewSessionDraft(project
    ? { target: 'project', selectedProjectId: project.id, directoryOverride: project.path }
    : { target: 'project' });
  useUIStore.getState().requestAgentWorkspaceComposer(prompt);
}
