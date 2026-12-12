import React from 'react';

import { toast } from '@/components/ui';
import {
  AgentWorkspaceRequestError,
  listAgentWorkspaceTeams,
  startAgentWorkspaceRun,
  type AgentWorkspaceStartInput,
  type AgentWorkspaceStartResult,
  type AgentWorkspaceTeamOption,
} from '@/lib/agent-workspace/agentWorkspaceStart';
import { useI18n } from '@/lib/i18n';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

export type AgentWorkspaceComposerStart = (input: AgentWorkspaceStartInput) => Promise<AgentWorkspaceStartResult>;
export type AgentWorkspaceTeamsLoader = (directory: string) => Promise<AgentWorkspaceTeamOption[]>;

export type AgentWorkspaceTeamsStatus = 'idle' | 'loading' | 'ready' | 'failed';

/**
 * "Agent Workspace" state of the composer. The editor keeps being the goal
 * input: this hook only holds the mode, the optional explicit team and the
 * launch state. Opening the mode writes no session; the first session appears
 * only when `launch` calls the workspace start contract.
 */
export function useAgentWorkspaceComposer(input: {
  enabled: boolean;
  draftOpen: boolean;
  draftProjectId: string | null;
  message: string;
  setMessage: (text: string) => void;
  startRun?: AgentWorkspaceComposerStart;
  loadTeams?: AgentWorkspaceTeamsLoader;
}) {
  const {
    enabled,
    draftOpen,
    draftProjectId,
    message,
    setMessage,
    startRun = startAgentWorkspaceRun,
    loadTeams = listAgentWorkspaceTeams,
  } = input;
  const { t } = useI18n();
  const [active, setActive] = React.useState(false);
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [teamId, setTeamId] = React.useState<string | null>(null);
  const [model, setModel] = React.useState('');
  const [teams, setTeams] = React.useState<AgentWorkspaceTeamOption[]>([]);
  const [teamsStatus, setTeamsStatus] = React.useState<AgentWorkspaceTeamsStatus>('idle');
  const [teamsDirectory, setTeamsDirectory] = React.useState<string | null>(null);
  const [isLaunching, setIsLaunching] = React.useState(false);
  const messageRef = React.useRef(message);
  const launchingRef = React.useRef(false);
  // Retry idempotency: minted on the first Start attempt and kept until a
  // successful start or leaving the mode, so a retry after a lost response
  // reuses the anchor instead of starting a second team.
  const intentIdRef = React.useRef<string | null>(null);
  const teamsRequestedFor = React.useRef<string | null>(null);
  messageRef.current = message;

  const projectDirectory = useProjectsStore(React.useCallback((state) => {
    const id = draftProjectId ?? state.activeProjectId;
    return state.projects.find((project) => project.id === id)?.path ?? null;
  }, [draftProjectId]));

  // Leaving the project draft (or a surface where the mode is not offered)
  // ends the mode. The request below can enter it again.
  React.useEffect(() => {
    if (enabled && draftOpen) return;
    setActive(false);
    setAdvancedOpen(false);
    setTeamId(null);
    setModel('');
    intentIdRef.current = null;
  }, [draftOpen, enabled]);

  // Launcher entry points ask through the UI store, the same way parallel
  // mode does. Consuming happens once per request id.
  const request = useUIStore((store) => store.agentWorkspaceComposerRequest);
  React.useEffect(() => {
    if (!request || !enabled || !draftOpen) return;
    useUIStore.getState().consumeAgentWorkspaceComposerRequest(request.id);
    setActive(true);
    setAdvancedOpen(false);
    setTeamId(null);
    setModel('');
    if (request.prompt) setMessage(request.prompt);
  }, [draftOpen, enabled, request, setMessage]);

  // Teams are read only when the user opens the advanced options. Auto never
  // waits for this request, so the default path needs no team setup. The
  // in-flight guard stays in a ref: putting the status in this effect's
  // dependencies would clean up the pending request on the first setState and
  // silently discard its result. A project switch resets the selection and
  // schedules one fresh load for the new directory.
  React.useEffect(() => {
    if (teamsDirectory !== projectDirectory) {
      teamsRequestedFor.current = null;
      setTeams([]);
      setTeamsStatus('idle');
      setTeamId(null);
      setTeamsDirectory(projectDirectory);
      return;
    }
    if (!advancedOpen || projectDirectory === null || teamsRequestedFor.current === projectDirectory) return;
    teamsRequestedFor.current = projectDirectory;
    let cancelled = false;
    setTeamsStatus('loading');
    loadTeams(projectDirectory).then(
      (loaded) => {
        if (cancelled) return;
        setTeams(loaded);
        setTeamsStatus('ready');
      },
      () => {
        if (cancelled) return;
        teamsRequestedFor.current = null;
        setTeamsStatus('failed');
      },
    );
    return () => { cancelled = true; };
  }, [advancedOpen, loadTeams, projectDirectory, teamsDirectory]);

  const exit = React.useCallback(() => {
    setActive(false);
    setAdvancedOpen(false);
    setTeamId(null);
    setModel('');
    intentIdRef.current = null;
  }, []);

  const toggleAdvanced = React.useCallback(() => {
    setAdvancedOpen((current) => !current);
  }, []);

  const launch = React.useCallback(async (): Promise<AgentWorkspaceStartResult | null> => {
    if (!active || launchingRef.current) return null;
    const goal = messageRef.current.trim();
    if (!goal) {
      toast.error(t('chat.agentWorkspace.toast.goalRequired'));
      return null;
    }
    const projects = useProjectsStore.getState();
    const projectId = draftProjectId ?? projects.activeProjectId;
    if (projectId === null) {
      toast.error(t('chat.agentWorkspace.toast.projectRequired'));
      return null;
    }
    const project = projects.projects.find((entry) => entry.id === projectId);
    if (!project) {
      toast.error(t('chat.agentWorkspace.toast.projectRequired'));
      return null;
    }
    if (projectId !== projects.activeProjectId) projects.setActiveProjectIdOnly(projectId);

    launchingRef.current = true;
    setIsLaunching(true);
    try {
      const input: AgentWorkspaceStartInput = { directory: project.path, goal, teamId };
      const trimmedModel = model.trim();
      if (trimmedModel !== '') input.model = trimmedModel;
      if (intentIdRef.current === null) {
        intentIdRef.current = `intent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      }
      input.intentId = intentIdRef.current;
      console.log('STARTPROBE3 src:', String(startRun).slice(0, 90));
      const result = await startRun(input);
      intentIdRef.current = null;
      setMessage('');
      setActive(false);
      setAdvancedOpen(false);
      toast.success(t('chat.agentWorkspace.toast.started'));
      // The run surface owns the started run. It is the only post-start
      // navigation, so a failed start never opens an empty view.
      useUIStore.getState().openWorkspaceRun({
        teamRunId: result.teamRunId,
        anchorSessionId: result.anchorSessionId ?? null,
        directory: project.path,
        returnSessionId: useSessionUIStore.getState().currentSessionId,
      });
      return result;
    } catch (error) {
      if (error instanceof AgentWorkspaceRequestError && error.status === 404) {
        toast.error(t('chat.agentWorkspace.toast.unavailable'));
      } else if (error instanceof AgentWorkspaceRequestError && error.code === 'workspace_conversational_input') {
        toast.info(error.message);
      } else if (error instanceof AgentWorkspaceRequestError) {
        // The server names the failure class and the concrete reason; show
        // both instead of one generic sentence the person cannot act on.
        const reason = error.code ? `${error.message} (${error.code})` : error.message;
        toast.error(t('chat.agentWorkspace.toast.failedWithReason', { reason }));
      } else {
        toast.error(t('chat.agentWorkspace.toast.failed'));
      }
      return null;
    } finally {
      launchingRef.current = false;
      setIsLaunching(false);
    }
  }, [active, draftProjectId, model, setMessage, startRun, t, teamId]);

  return {
    isActive: active,
    isLaunching,
    canStart: active && !isLaunching && message.trim().length > 0 && projectDirectory !== null,
    advancedOpen,
    teamId,
    model,
    setModel,
    teams,
    teamsStatus,
    setTeamId,
    exit,
    toggleAdvanced,
    launch,
  };
}

export type AgentWorkspaceComposer = ReturnType<typeof useAgentWorkspaceComposer>;
