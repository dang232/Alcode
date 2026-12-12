import React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import type { I18nKey } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  boundRows,
  buildWorkspaceTimeline,
  createLiveOnlyView,
  groupArtifactVersions,
  mergeWorkspaceRunView,
  taskBlockerReasons,
  taskDependencyLabels,
  workspaceCalculations,
  workspaceFinanceChecks,
  workspaceGateCheck,
  WORKSPACE_RUN_ROW_LIMIT,
  type WorkspaceLiveRows,
  type WorkspaceRunViewAgent,
  type WorkspaceRunViewApproval,
  type WorkspaceRunViewCheck,
  type WorkspaceRunViewDoc,
  type WorkspaceRunViewTask,
} from '@/lib/workspace/workspaceRunView';
import {
  workspaceApprovalStatusKey,
  workspaceActorKindKey,
  workspaceActorStatusKey,
  workspaceBaselineModeKey,
  workspaceCheckStatusKey,
  workspaceEventLabelKey,
  workspaceIntegrationStatusKey,
  workspaceTaskStatusKey,
  type WorkspaceStatusItem,
} from '@/lib/workspace/workspaceLabels';
import type { WorkspaceActorKind, WorkspaceActorStatus } from '@/lib/opencode/events';
import { fetchWorkspaceRunView } from '@/lib/workspace/workspaceRunApi';
import { steerWorkspaceSession } from '@/lib/workspace/workspaceSteerApi';
import { postWorkspaceRoomEntry, fetchWorkspaceRoom, ackWorkspaceRoomLive } from '@/lib/workspace/workspaceRoomApi';
import { collapseRoomRows, extractFilePaths, looksLikeMarkdown, splitMentions, toRoomReferencePath } from '@/lib/workspace/roomRows';
import {
  decideWorkspaceApproval,
  type WorkspaceApprovalDecision,
  type WorkspaceApprovalDecisionOutcome,
} from '@/lib/workspace/workspaceApprovalApi';
import { useDirectorySync } from '@/sync/sync-context';
import { useAllAgentColors } from '@/hooks/useAgentColors';
import { pathForDroppedFile } from '@/lib/desktop';
import { selectSkillsForDirectory, useSkillsStore } from '@/stores/useSkillsStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { opencodeClient } from '@/lib/opencode/client';
import { useUIStore } from '@/stores/useUIStore';
import { WorkspaceStatusStrip } from './WorkspaceStatusStrip';
import { SimpleMarkdownRenderer } from '@/components/chat/MarkdownRenderer';

// The DAG panel and the subagent list pull the diff/prose renderers. Keep them
// out of this surface's eager graph; the run view only mounts them when the
// anchor session exists.
const LazyActivityPanel = React.lazy(() =>
  import('@/components/activity/ActivityPanel').then((module) => ({ default: module.ActivityPanel })));
const LazyWorkStatusSubagents = React.lazy(() =>
  import('@/components/chat/work-status/WorkStatusSubagentsSection').then((module) => ({ default: module.WorkStatusSubagentsSection })));

type WorkspaceRunTab = 'chat' | 'tasks' | 'agents' | 'artifacts' | 'changes' | 'checks' | 'activity';

const TABS: ReadonlyArray<{ id: WorkspaceRunTab; labelKey: I18nKey; icon: IconName }> = [
  { id: 'chat', labelKey: 'workspace.tab.chat', icon: 'chat-4' },
  { id: 'tasks', labelKey: 'workspace.tab.tasks', icon: 'task' },
  { id: 'agents', labelKey: 'workspace.tab.agents', icon: 'ai-agent' },
  { id: 'artifacts', labelKey: 'workspace.tab.artifacts', icon: 'file-text' },
  { id: 'changes', labelKey: 'workspace.tab.changes', icon: 'git-branch' },
  { id: 'checks', labelKey: 'workspace.tab.checks', icon: 'shield-check' },
  { id: 'activity', labelKey: 'workspace.tab.activity', icon: 'pulse' },
];

const EMPTY_LIVE: WorkspaceLiveRows = {
  run: undefined,
  tasks: [],
  agents: [],
  actors: [],
  watcher: undefined,
  baseline: undefined,
  integrations: [],
  artifacts: [],
  checks: [],
  approvals: [],
};

/** The directory store rows for one run, filtered once per workspace slice change. */
const useWorkspaceLiveRows = (teamRunId: string, directory: string): WorkspaceLiveRows => {
  const workspace = useDirectorySync(React.useCallback((state) => state.workspace, []), directory);
  return React.useMemo(() => {
    if (!workspace) return EMPTY_LIVE;
    return {
      run: workspace.runs[teamRunId],
      tasks: Object.values(workspace.tasks).filter((row) => row.teamRunId === teamRunId),
      agents: Object.values(workspace.agents).filter((row) => row.teamRunId === teamRunId),
      actors: Object.values(workspace.actors).filter((row) => row.teamRunId === teamRunId),
      watcher: workspace.watchers[teamRunId],
      baseline: workspace.baselines[teamRunId],
      integrations: Object.values(workspace.integrations).filter((row) => row.teamRunId === teamRunId),
      artifacts: Object.values(workspace.artifacts).filter((row) => row.teamRunId === teamRunId),
      checks: Object.values(workspace.checks).filter((row) => row.teamRunId === teamRunId),
      approvals: Object.values(workspace.approvals).filter((row) => row.teamRunId === teamRunId),
    };
  }, [teamRunId, workspace]);
};

type LoadResult =
  | { status: 'loading' }
  | { status: 'loaded'; view: WorkspaceRunViewDoc }
  | { status: 'unavailable'; reason: string };

export type WorkspaceRunViewLoader = (input: {
  teamRunId: string;
  directory: string;
  anchorSessionId: string | null;
  signal: AbortSignal;
}) => Promise<WorkspaceRunViewDoc>;

export type WorkspaceApprovalDecider = (input: {
  teamRunId: string;
  directory: string;
  approval: WorkspaceRunViewApproval;
  decision: WorkspaceApprovalDecision;
}) => Promise<WorkspaceApprovalDecisionOutcome>;

const defaultDecideApproval: WorkspaceApprovalDecider = (input) => decideWorkspaceApproval(input);

const defaultLoad: WorkspaceRunViewLoader = ({ teamRunId, directory, anchorSessionId, signal }) =>
  fetchWorkspaceRunView(teamRunId, directory, anchorSessionId, { signal });

const openChildSession = (sessionId: string, directory: string): void => {
  // The engine's session record owns its directory; the run's directory can be
  // written with other separators, and a chat opened under the wrong one shows
  // an empty transcript that never connects. Resolve it first, fall back to the
  // run's directory only when the lookup fails.
  void opencodeClient
    .getSession(sessionId, directory)
    .then((session) => {
      const realDirectory = (session as { directory?: string | null }).directory ?? directory;
      useSessionUIStore.getState().setCurrentSession(sessionId, realDirectory);
      useUIStore.getState().closeMainSurfaces();
    })
    .catch(() => {
      useSessionUIStore.getState().setCurrentSession(sessionId, directory);
      useUIStore.getState().closeMainSurfaces();
    });
};

/** Production surface: reads the open run from the UI store. */
export function WorkspaceRunView(): React.ReactNode {
  const open = useUIStore((state) => state.workspaceRunView);
  if (open === null) return null;
  return (
    <div className="absolute inset-0 z-10 bg-background" data-workspace-run-view="">
      <WorkspaceRunViewContent
        key={`${open.teamRunId}:${open.anchorSessionId ?? ''}:${open.directory}`}
        teamRunId={open.teamRunId}
        directory={open.directory}
        anchorSessionId={open.anchorSessionId}
      />
    </div>
  );
}

/**
 * Steer the Team Lead from the run menu: one typed instruction appended to
 * the lead session's turn. The lead is the only promptable actor in a run —
 * member sessions are subagents and stay closed to prompting.
 */
function SteerLeadControl({ leadSessionId, directory }: { leadSessionId: string | null; directory: string }): React.ReactNode {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const [text, setText] = React.useState('');
  const [sending, setSending] = React.useState(false);

  if (leadSessionId === null) return null;

  const submit = async () => {
    if (sending || text.trim().length === 0) return;
    setSending(true);
    try {
      await steerWorkspaceSession({ sessionId: leadSessionId, directory, text });
      toast.success(t('workspace.view.steer.sent'));
      setText('');
      setOpen(false);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      toast.error(t('workspace.view.steer.failed', { detail }));
    } finally {
      setSending(false);
    }
  };

  if (!open) {
    return (
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0"
        onClick={() => setOpen(true)}
        data-workspace-steer-open=""
      >
        <Icon name="route" className="size-4" aria-hidden="true" />
        {t('workspace.view.steer')}
      </Button>
    );
  }

  return (
    <div className="flex shrink-0 items-center gap-2" data-workspace-steer-input="">
      <Input
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void submit();
          if (event.key === 'Escape') setOpen(false);
        }}
        placeholder={t('workspace.view.steer.placeholder')}
        disabled={sending}
        autoFocus
        className="h-7 w-64"
      />
      <Button size="sm" onClick={() => void submit()} disabled={sending || text.trim().length === 0}>
        {sending ? <Spinner className="size-4" /> : null}
        {t('workspace.view.steer.send')}
      </Button>
      <Button
        variant="ghost"
        size="icon"
        onClick={() => setOpen(false)}
        disabled={sending}
        aria-label={t('workspace.view.steer.cancel')}
        title={t('workspace.view.steer.cancel')}
      >
        <Icon name="close" className="size-4" aria-hidden="true" />
      </Button>
    </div>
  );
}

/** Store-connected content: live rows come from the existing event stream. */
export function WorkspaceRunViewContent(props: {
  teamRunId: string;
  directory: string;
  anchorSessionId: string | null;
}): React.ReactNode {
  const live = useWorkspaceLiveRows(props.teamRunId, props.directory);
  const liveRoom = useDirectorySync(React.useCallback((state) => state.workspace.room, []), props.directory);
  const roomParticipants = React.useMemo(
    () =>
      (live.actors ?? [])
        .filter((actor) => typeof actor.sessionId === 'string' && actor.sessionId.length > 0)
        .map((actor) => ({ name: actor.name, sessionId: actor.sessionId as string, kind: actor.kind, isLead: actor.kind === 'team-lead' })),
    [live.actors],
  );
    const roomTyping = useRoomTyping(props.directory, roomParticipants);
  return (
    <WorkspaceRunViewBody
      liveRoom={liveRoom}
      {...props}
      roomTyping={roomTyping}
      live={live}
      onOpenSession={(sessionId) => openChildSession(sessionId, props.directory)}
    />
  );
}

export type WorkspaceLeadSteerer = (input: { leadSessionId: string; directory: string; text: string }) => Promise<void>;
export interface RoomDeliveryRow {
  name?: string;
  sessionId: string;
  delivered: boolean;
  error?: string;
}

export type RoomLiveEntry = { teamRunId: string; messageId: string; authorKind: 'user' | 'agent'; authorName: string; text: string; at: number };
export type RoomLiveMap = Record<string, RoomLiveEntry>;

export type WorkspaceRoomPoster = (input: {
  teamRunId: string;
  directory?: string;
  entry: { messageId: string; authorKind: 'user'; authorName: string; text: string; at: number; targetName?: string };
}) => Promise<{ delivery?: RoomDeliveryRow[] } | void>;

export type WorkspaceSessionSteerer = (input: { sessionId: string; directory: string; text: string }) => Promise<void>;

interface RoomParticipant {
  name: string;
  sessionId: string;
  kind: string;
  isLead: boolean;
}

export function WorkspaceRunViewBody({
  teamRunId,
  directory,
  anchorSessionId,
  live = EMPTY_LIVE,
  liveRoom,
  load = defaultLoad,
  onOpenSession,
  decideApproval = defaultDecideApproval,
  onPostRoom = async (input) => {
    await postWorkspaceRoomEntry({ ...input, directory });
  },
  roomTyping = [],
  now = Date.now,
}: {
  teamRunId: string;
  directory: string;
  anchorSessionId: string | null;
  live?: WorkspaceLiveRows;
  liveRoom?: RoomLiveMap;
  load?: WorkspaceRunViewLoader;
  onOpenSession?: (sessionId: string) => void;
  decideApproval?: WorkspaceApprovalDecider;
  onPostRoom?: WorkspaceRoomPoster;
  roomTyping?: string[];
  now?: () => number;
}): React.ReactNode {
  const { t } = useI18n();
  const [result, setResult] = React.useState<LoadResult>({ status: 'loading' });
  const [tab, setTab] = React.useState<WorkspaceRunTab>('chat');
  const [taskLimit, setTaskLimit] = React.useState(WORKSPACE_RUN_ROW_LIMIT);
  const [artifactLimit, setArtifactLimit] = React.useState(WORKSPACE_RUN_ROW_LIMIT);
  const [timelineLimit, setTimelineLimit] = React.useState(WORKSPACE_RUN_ROW_LIMIT);
  const [approvalOverrides, setApprovalOverrides] = React.useState<Readonly<Record<string, WorkspaceRunViewApproval>>>({});
  const [decidingApproval, setDecidingApproval] = React.useState<{ id: string; decision: WorkspaceApprovalDecision } | null>(null);
  const [approvalError, setApprovalError] = React.useState<{ id: string; message: string } | null>(null);

  React.useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setResult({ status: 'loading' });
    load({ teamRunId, directory, anchorSessionId, signal: controller.signal }).then(
      (view) => {
        if (!cancelled) setResult({ status: 'loaded', view });
      },
      (error) => {
        if (cancelled) return;
        setResult({
          status: 'unavailable',
          reason: error instanceof Error && error.message.length > 0 ? error.message : t('workspace.view.loadFailed'),
        });
      },
    );
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [anchorSessionId, directory, load, t, teamRunId]);

  React.useEffect(() => {
    setTaskLimit(WORKSPACE_RUN_ROW_LIMIT);
    setArtifactLimit(WORKSPACE_RUN_ROW_LIMIT);
    setTimelineLimit(WORKSPACE_RUN_ROW_LIMIT);
    setApprovalOverrides({});
    setDecidingApproval(null);
    setApprovalError(null);
  }, [teamRunId]);

  const onDecideApproval = React.useCallback((approval: WorkspaceRunViewApproval, decision: WorkspaceApprovalDecision) => {
    if (decidingApproval !== null) return;
    setDecidingApproval({ id: approval.id, decision });
    setApprovalError(null);
    void decideApproval({ teamRunId, directory, approval, decision }).then(
      (outcome) => {
        setDecidingApproval(null);
        if (outcome.ok) {
          setApprovalOverrides((current) => ({ ...current, [approval.id]: outcome.row }));
          return;
        }
        setApprovalError({ id: approval.id, message: outcome.error });
      },
      (error) => {
        setDecidingApproval(null);
        setApprovalError({ id: approval.id, message: error instanceof Error ? error.message : String(error) });
      },
    );
  }, [decideApproval, decidingApproval, directory, teamRunId]);

  const doc = React.useMemo(() => {
    if (result.status === 'loading') return null;
    return result.status === 'loaded'
      ? mergeWorkspaceRunView(result.view, live)
      : mergeWorkspaceRunView(createLiveOnlyView(teamRunId, live, anchorSessionId, now()), live);
  }, [anchorSessionId, live, now, result, teamRunId]);

  const approvals = React.useMemo(
    () => (doc === null ? [] : doc.approvals.map((row) => approvalOverrides[row.id] ?? row)),
    [approvalOverrides, doc],
  );

  if (result.status === 'loading' || doc === null) {
    return (
      <div className="flex h-full items-center justify-center gap-2 typography-ui text-muted-foreground">
        <Spinner aria-label={t('common.loading')} />
        {t('common.loading')}
      </div>
    );
  }

  const statusItems: WorkspaceStatusItem[] = [{ kind: 'run', status: doc.run.status }];
  if (doc.baseline !== null) {
    statusItems.push({ kind: 'baseline', mode: doc.baseline.mode, status: doc.baseline.status ?? 'ready' });
  }
  if (doc.integration !== null) {
    statusItems.push({ kind: 'integration', status: doc.integration.status });
  }
  const teamLead = doc.agents.find((agent) => agent.kind === 'team-lead')
    ?? doc.actors.find((actor) => actor.kind === 'team-lead');
  const aiHr = doc.actors.find((actor) => actor.kind === 'ai-hr');
  const watcherActor = doc.actors.find((actor) => actor.kind === 'watcher');
  const watcherStatus: WorkspaceActorStatus | null = watcherActor?.status
    ?? (doc.watcher === null ? null : doc.watcher.paused ? 'waiting' : 'running');
  const openSession = onOpenSession ?? ((sessionId: string) => openChildSession(sessionId, directory));
  const counts = {
    chat: 0,
    tasks: doc.tasks.length,
    agents: doc.agents.length,
    artifacts: doc.artifacts.length,
    changes: doc.integration?.patches.length ?? 0,
    checks: doc.checks.length,
    activity: doc.approvals.length,
  };
  const caps = doc.run.caps;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="shrink-0 border-b border-[var(--surface-border)] px-3 pb-2 pt-3 sm:px-5">
        <div className="flex min-w-0 items-start gap-2">
          <Button
            variant="ghost"
            size="icon"
            className="shrink-0"
            aria-label={t('header.mainSurface.backToChat')}
            title={t('header.mainSurface.backToChat')}
            onClick={() => {
              const view = useUIStore.getState().workspaceRunView;
              useUIStore.getState().closeWorkspaceRun();
              // Back must land on the chat the owner came from, not on the
              // run's anchor session inside the workspace surface.
              useSessionUIStore.getState().setCurrentSession(view?.returnSessionId ?? null, view?.directory ?? null);
            }}
          >
            <Icon name="arrow-left" className="size-[18px]" aria-hidden="true" />
          </Button>
          <div className="min-w-0 flex-1">
            <h1 dir="auto" className="truncate typography-heading-lg text-foreground">
              {doc.run.goal.objective || t('workspace.view.untitled')}
            </h1>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2">
              <WorkspaceStatusStrip items={statusItems} />
              {caps.maxMembers !== undefined || caps.maxParallelMembers !== undefined ? (
                <span className="inline-flex items-center gap-1 typography-micro text-muted-foreground">
                  <Icon name="team" className="size-3.5" aria-hidden="true" />
                  {t('workspace.view.caps', {
                    members: caps.maxMembers ?? 0,
                    parallel: caps.maxParallelMembers ?? 0,
                  })}
                </span>
              ) : null}
            </div>
          </div>
          <SteerLeadControl
            leadSessionId={teamLead?.sessionId ?? null}
            directory={directory}
          />
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1" data-workspace-actors-summary="true">
          <ActorSummary
            kind="team-lead"
            status={teamLead?.status ?? null}
            session={teamLead?.sessionId ?? null}
            missingLabel={t('workspace.actors.notActive')}
            onOpen={openSession}
          />
          <ActorSummary
            kind="ai-hr"
            status={aiHr?.status ?? null}
            session={aiHr?.sessionId ?? null}
            missingLabel={t('workspace.actors.notActive')}
            onOpen={openSession}
          />
          <ActorSummary
            kind="watcher"
            status={watcherStatus}
            session={watcherActor?.sessionId ?? null}
            missingLabel={t('workspace.actors.notReporting')}
            onOpen={openSession}
          />
        </div>

        <div className="mt-2 flex min-w-0 items-center gap-1 overflow-x-auto" role="tablist" aria-label={t('workspace.tabs.aria')}>
          {TABS.map((entry) => {
            const selected = entry.id === tab;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setTab(entry.id)}
                className={cn(
                  'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 typography-ui-label',
                  selected
                    ? 'bg-interactive-selection text-interactive-selection-foreground'
                    : 'text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
                )}
              >
                <Icon name={entry.icon} className="size-3.5" aria-hidden="true" />
                {t(entry.labelKey)}
                {counts[entry.id] > 0 ? (
                  <span className="rounded bg-[var(--surface-muted)] px-1 typography-micro tabular-nums text-muted-foreground">
                    {counts[entry.id]}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </header>

      {result.status === 'unavailable' ? (
        <div className="mx-3 mt-2 rounded-md border border-[var(--status-warning)]/40 bg-[var(--status-warning)]/10 px-2.5 py-1.5 typography-micro text-[var(--status-warning)] sm:mx-5" role="status">
          {t('workspace.view.liveOnly', { reason: result.reason })}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto px-3 py-3 sm:px-5">
        {tab === 'chat' ? (
          <ChatTab roomTyping={roomTyping} doc={doc} directory={directory} liveRoom={liveRoom} anchorSessionId={anchorSessionId} refreshKey={`${live.actors.map((actor) => actor.updatedAt).join(',')}:${live.tasks.length}:${live.run?.updatedAt ?? 0}`} onPostRoom={onPostRoom} teamRunId={teamRunId} />
        ) : null}
        {tab === 'tasks' ? (
          <TasksTab doc={doc} limit={taskLimit} onMore={() => setTaskLimit((value) => value + WORKSPACE_RUN_ROW_LIMIT)} />
        ) : null}
        {tab === 'agents' ? (
          <AgentsTab doc={doc} onOpenSession={openSession} />
        ) : null}
        {tab === 'artifacts' ? (
          <ArtifactsTab
            doc={doc}
            limit={artifactLimit}
            onMore={() => setArtifactLimit((value) => value + WORKSPACE_RUN_ROW_LIMIT)}
          />
        ) : null}
        {tab === 'changes' ? <ChangesTab doc={doc} /> : null}
        {tab === 'checks' ? <ChecksTab doc={doc} /> : null}
        {tab === 'activity' ? (
          <ActivityTab
            doc={doc}
            directory={directory}
            anchorSessionId={anchorSessionId}
            limit={timelineLimit}
            onMore={() => setTimelineLimit((value) => value + WORKSPACE_RUN_ROW_LIMIT)}
            approvals={approvals}
            decidingApproval={decidingApproval}
            approvalError={approvalError}
            onDecideApproval={onDecideApproval}
          />
        ) : null}
      </div>
    </div>
  );
}

const Section: React.FC<{ title: string; count?: number; children: React.ReactNode; className?: string }> = ({
  title,
  count,
  children,
  className,
}) => (
  <section className={cn('flex min-w-0 flex-col gap-1.5', className)}>
    <h2 className="flex items-center gap-1.5 typography-ui-label font-semibold text-foreground">
      {title}
      {count !== undefined && count > 0 ? (
        <span className="rounded bg-[var(--surface-muted)] px-1 typography-micro tabular-nums text-muted-foreground">{count}</span>
      ) : null}
    </h2>
    {children}
  </section>
);

const Empty: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="typography-ui text-muted-foreground">{children}</p>
);

const StatusPill: React.FC<{ labelKey: I18nKey; tone?: 'success' | 'warning' | 'error' | 'muted' }> = ({ labelKey, tone = 'muted' }) => {
  const { t } = useI18n();
  const color = tone === 'success'
    ? 'text-[var(--status-success)]'
    : tone === 'warning'
      ? 'text-[var(--status-warning)]'
      : tone === 'error'
        ? 'text-[var(--status-error)]'
        : 'text-muted-foreground';
  return (
    <span className={cn('inline-flex items-center rounded border border-border px-1.5 py-0.5 typography-micro', color)}>
      {t(labelKey)}
    </span>
  );
};

const ShowMore: React.FC<{ hidden: number; onClick: () => void }> = ({ hidden, onClick }) => {
  const { t } = useI18n();
  if (hidden <= 0) return null;
  return (
    <Button variant="outline" size="sm" onClick={onClick}>
      {t('workspace.common.showMore', { count: hidden })}
    </Button>
  );
};

const ActorSummary: React.FC<{
  kind: WorkspaceActorKind;
  status: WorkspaceActorStatus | null;
  session: string | null;
  missingLabel: string;
  onOpen: (sessionId: string) => void;
}> = ({ kind, status, session, missingLabel, onOpen }) => {
  const { t } = useI18n();
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 typography-micro" data-workspace-actor-kind={kind}>
      <Icon
        name={kind === 'team-lead' ? 'team' : kind === 'ai-hr' ? 'ai-agent' : 'pulse'}
        className="size-3.5 text-[var(--primary-base)]"
        aria-hidden="true"
      />
      <span className="font-semibold text-foreground">{t(workspaceActorKindKey(kind))}</span>
      {status === null ? (
        <span className="text-muted-foreground">{missingLabel}</span>
      ) : session === null ? (
        <span className="text-muted-foreground">{t(workspaceActorStatusKey(status))}</span>
      ) : (
        <button
          type="button"
          onClick={() => onOpen(session)}
          className="min-w-0 truncate rounded text-start text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t(workspaceActorStatusKey(status))}
        </button>
      )}
    </span>
  );
};

const ChatTab: React.FC<{ doc: WorkspaceRunViewDoc; directory: string; anchorSessionId: string | null; refreshKey: string; onPostRoom: WorkspaceRoomPoster; teamRunId: string; roomTyping: string[]; liveRoom?: RoomLiveMap }> = ({
  doc,
  directory,
  liveRoom,
  anchorSessionId,
  refreshKey,
  onPostRoom,
  teamRunId,
  roomTyping,
}) => {
  const { t } = useI18n();
  const selection = doc.run.selection;
  const participants: RoomParticipant[] = doc.actors
    .filter((actor) => actor.sessionId !== undefined)
    .map((actor) => ({
      name: actor.name,
      sessionId: actor.sessionId!,
      kind: actor.kind,
      isLead: actor.kind === 'team-lead',
    }));
  return (
    <div className="flex flex-col gap-4">
      <Section title={t('workspace.chat.goal')}>
        <p dir="auto" className="whitespace-pre-wrap break-words typography-ui text-foreground">
          {doc.run.goal.objective || t('workspace.view.untitled')}
        </p>
      </Section>
      {selection !== null ? (
        <Section title={t('workspace.chat.team')}>
          <p dir="auto" className="break-words typography-ui text-foreground">
            {selection.reason}
          </p>
          <p className="typography-micro text-muted-foreground">
            {t('workspace.chat.teamMembers', { count: selection.members.length + 1 })}
            {selection.source === 'ai-hr' ? ` · ${t('workspace.actor.kind.aiHr')}` : ''}
          </p>
        </Section>
      ) : null}
      {directory.length > 0 ? (
        <Section title={t('workspace.chat.steerThread')}>
          <WorkspaceTeamChat participants={participants} directory={directory} refreshKey={refreshKey} onPostRoom={onPostRoom} teamRunId={teamRunId} roomTyping={roomTyping} liveRoom={liveRoom} />
        </Section>
      ) : null}
      {anchorSessionId !== null && directory.length > 0 ? (
        <Section title={t('workspace.chat.subagents')}>
          <React.Suspense fallback={null}>
            <LazyWorkStatusSubagents sessionId={anchorSessionId} directory={directory} />
          </React.Suspense>
        </Section>
      ) : null}
    </div>
  );
};

interface RoomEntry {
  participant: string;
  isUser: boolean;
  text: string;
  at: number;
}


/**
 * The run's room: a resizable chat card shared by every participant of the
 * run — you, the lead and each spawned member — with all their session
 * threads merged into one timeline by time. The input routes by @name to a
 * specific participant and to the lead when no name matches; the goal stays
 * steerable mid-run, so a blocker, an impossible path or a scope change is
 * just a message the lead re-plans from. The card's height is dragged from
 * its top edge and persisted per run.
 */

const useRoomTyping = (directory: string, participants: RoomParticipant[]): string[] => {
  const statuses = useDirectorySync(React.useCallback((state) => state.session_status, []), directory);
  return React.useMemo(
    () =>
      participants
        .filter((participant) => {
          const status = statuses?.[participant.sessionId];
          return status !== undefined && status.type !== 'idle';
        })
        .map((participant) => participant.name),
    [participants, statuses],
  );
};

const formatRoomTime = (at: number): string => {
  try {
    return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
};

const participantInitial = (name: string): string => (name.length > 0 ? name[0].toUpperCase() : '?');

/**
 * The circular agent avatar used everywhere a member is named: the member
 * strip, a message header and an inline @mention. Same colour the picker
 * gives that agent, initial as the glyph.
 */
const RoomAvatar: React.FC<{ name: string; size?: 'sm' | 'md' }> = ({ name, size = 'md' }) => {
  const getColor = useAllAgentColors();
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full font-semibold text-white/95',
        size === 'md' ? 'size-6 typography-meta' : 'size-5 typography-micro',
      )}
      style={{ backgroundColor: getColor(name).color }}
    >
      {participantInitial(name)}
    </span>
  );
};

const MENTION_SKIP_SELECTOR = 'pre, code, a, [data-room-mention]';

/**
 * Colours and bolds `@name` inside rendered markdown, where the text is not
 * ours to split at render time. Walks text nodes only, leaves code and links
 * alone, and never wraps the same run twice.
 */
const decorateMentions = (
  root: HTMLElement | null,
  names: string[],
  colorFor: (name: string) => string,
): void => {
  if (root === null || names.length === 0) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement?.closest(MENTION_SKIP_SELECTOR) === null
      ? NodeFilter.FILTER_ACCEPT
      : NodeFilter.FILTER_REJECT),
  });
  const targets: Text[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.nodeValue !== null && node.nodeValue.includes('@')) targets.push(node as Text);
  }
  for (const node of targets) {
    const value = node.nodeValue ?? '';
    const parts = splitMentions(value, names);
    if (parts.every((part) => part.kind === 'text')) continue;
    const fragment = document.createDocumentFragment();
    for (const part of parts) {
      if (part.kind === 'text') {
        fragment.append(document.createTextNode(part.text));
        continue;
      }
      const span = document.createElement('span');
      span.dataset.roomMention = part.name;
      span.style.color = colorFor(part.name);
      span.style.fontWeight = '600';
      span.textContent = `@${part.name}`;
      fragment.append(span);
    }
    node.replaceWith(fragment);
  }
};

/**
 * A room line with its `@name` mentions rendered as the member's own chip:
 * coloured initial + coloured name, matching the member strip above the log.
 * Text outside a mention stays plain, including names the run does not know.
 */
const RoomMessageText: React.FC<{ text: string; participants: RoomParticipant[]; directory: string }> = ({ text, participants, directory }) => {
  const getAgentColor = useAllAgentColors();
  const parts = React.useMemo(
    () => splitMentions(text, participants.map((participant) => participant.name)),
    [participants, text],
  );
  const files = React.useMemo(() => extractFilePaths(text), [text]);
  const markdown = looksLikeMarkdown(text);
  const markdownRef = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!markdown) return;
    decorateMentions(markdownRef.current, participants.map((participant) => participant.name), (name) => getAgentColor(name).color);
  }, [getAgentColor, markdown, participants, text]);
  const body = markdown ? (
    <div ref={markdownRef}>
      <SimpleMarkdownRenderer
        content={text}
        variant="assistant"
        className="room-markdown typography-ui"
        fallbackContent={<span className="whitespace-pre-wrap">{text}</span>}
      />
    </div>
  ) : (
    <>
      {parts.map((part, index) => {
        if (part.kind === 'text') return <React.Fragment key={index}>{part.text}</React.Fragment>;
        const color = getAgentColor(part.name).color;
        return (
          <span key={index} className="inline-flex items-center gap-1 whitespace-nowrap align-baseline" data-room-mention={part.name}>
            <RoomAvatar name={part.name} size="sm" />
            <span className="font-semibold" style={{ color }}>@{part.name}</span>
          </span>
        );
      })}
    </>
  );
  return (
    <>
      {body}
      {files.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-1" data-room-files="">
          {files.map((path) => (
            <button
              key={path}
              type="button"
              onClick={() => useUIStore.getState().openContextFile(directory, path, { preview: true })}
              className="inline-flex max-w-full items-center gap-1 rounded border border-border/60 bg-[var(--surface-base)] px-1.5 py-0.5 typography-micro text-muted-foreground hover:text-foreground"
              title={path}
            >
              <Icon name="file-text" className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{path}</span>
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
};

const WorkspaceTeamChat: React.FC<{ participants: RoomParticipant[]; directory: string; refreshKey: string; onPostRoom?: WorkspaceRoomPoster; teamRunId: string; roomTyping: string[]; liveRoom?: RoomLiveMap }> = ({
  participants,
  directory,
  liveRoom,
  refreshKey,
  onPostRoom = async (input) => {
    await postWorkspaceRoomEntry({ ...input, directory });
  },
  teamRunId,
  roomTyping,
}) => {
  const { t } = useI18n();
  const [sendError, setSendError] = React.useState<string | null>(null);
  const [mention, setMention] = React.useState<{ query: string; start: number; index: number } | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [reloadToken, setReloadToken] = React.useState(0);
  const [entries, setEntries] = React.useState<RoomEntry[] | null>(null);
  // AIGIT-style: the room is its own log, not a view of each participant's
  // session transcript (those carry spawn briefs and echo the owner's line).
  // It also streams: `workspace.room.updated` lands in the workspace slice, so
  // a member's line appears without waiting for the next reload.
  const liveEntries = React.useMemo<RoomEntry[]>(() =>
    Object.values(liveRoom ?? {})
      .filter((entry) => entry.teamRunId === teamRunId)
      .map((entry) => ({
        participant: entry.authorKind === 'user' ? 'user' : entry.authorName,
        isUser: entry.authorKind === 'user',
        text: entry.text,
        at: entry.at,
      })), [liveRoom, teamRunId]);
  const typing = roomTyping;
  // Each agent frame merged from the live slice is acknowledged once, so the
  // installed app itself records that the line arrived without a reload.
  const acknowledgedLive = React.useRef<Set<string>>(new Set());
  React.useEffect(() => {
    const frames = Object.values(liveRoom ?? {}).filter(
      (entry) => entry.teamRunId === teamRunId && entry.authorKind === 'agent' && typeof entry.messageId === 'string',
    );
    for (const frame of frames) {
      if (acknowledgedLive.current.has(frame.messageId)) continue;
      acknowledgedLive.current.add(frame.messageId);
      // Diagnostic only: the line is already on screen, and a failed write must
      // not turn a delivered line into an error banner.
      void ackWorkspaceRoomLive({ teamRunId, messageId: frame.messageId }).catch(() => undefined);
    }
  }, [liveRoom, teamRunId]);
  const [text, setText] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLTextAreaElement | null>(null);
  const overlayRef = React.useRef<HTMLDivElement | null>(null);
  const getComposerColor = useAllAgentColors();
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [skillMenuOpen, setSkillMenuOpen] = React.useState(false);
  const skills = useSkillsStore(React.useCallback((state) => selectSkillsForDirectory(state, directory), [directory]));
  React.useEffect(() => {
    void useSkillsStore.getState().loadSkills(directory);
  }, [directory]);
  const attachFiles = (files: FileList | null) => {
    if (files === null || files.length === 0) return;
    const references: string[] = [];
    for (const file of Array.from(files).slice(0, 5)) {
      const absolute = pathForDroppedFile(file);
      references.push(`\`${absolute === null ? file.name : toRoomReferencePath(directory, absolute)}\``);
    }
    setText((value) => `${value}${value.length > 0 && !value.endsWith(' ') ? ' ' : ''}${references.join(' ')} `);
    inputRef.current?.focus();
  };
  const insertSkill = (name: string) => {
    setText((value) => `${value}${value.length > 0 && !value.endsWith(' ') ? ' ' : ''}Use the skill "${name}". `);
    setSkillMenuOpen(false);
    inputRef.current?.focus();
  };
  const composerParts = React.useMemo(
    () => splitMentions(text, participants.map((participant) => participant.name)),
    [participants, text],
  );
  const participantKey = participants.map((participant) => participant.sessionId).join(',');
  const colorizeComposer = composerParts.some((part) => part.kind === 'mention');

  React.useEffect(() => {
    let cancelled = false;
    fetchWorkspaceRoom({ teamRunId, limit: 200 })
      .then((stored) => {
        if (cancelled) return;
        const rows: RoomEntry[] = stored.map((entry) => ({
          participant: entry.authorKind === 'user' ? 'user' : entry.authorName,
          isUser: entry.authorKind === 'user',
          text: entry.text,
          at: entry.at,
        }));
        setEntries(rows);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // A failed read is a failure, never an empty room.
        setEntries(null);
        setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [directory, participantKey, refreshKey, reloadToken, teamRunId]);

  React.useEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    // Follow the tail only when the reader is already there; a background
    // refresh must not yank them away from the message they are reading.
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    if (nearBottom) list.scrollTo({ top: list.scrollHeight });
  }, [entries, liveEntries]);

  // The room must be live even when the event stream misses a line: a window
  // that is open polls the stored log every few seconds and refetches on
  // focus. Switching tabs used to be the only way to see an agent's answer.
  React.useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') setReloadToken((value) => value + 1);
    };
    const interval = window.setInterval(refresh, 4_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  // Stored lines are the authored record; the live store is what each
  // participant is saying right now. Neither replaces the other.
  const merged = React.useMemo(() => {
    const base = entries ?? [];
    const seen = new Set(base.map((row) => `${row.participant}|${row.text}|${Math.round(row.at / 2000)}`));
    const extra = liveEntries.filter((row) => {
      const key = `${row.participant}|${row.text}|${Math.round(row.at / 2000)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return collapseRoomRows([...base, ...extra]);
  }, [entries, liveEntries]);

  const suggestions = mention === null
    ? []
    : participants.filter((participant) => participant.name.toLowerCase().startsWith(mention.query.toLowerCase())).slice(0, 6);

  const applyMention = (name: string) => {
    if (mention === null) return;
    const next = `${text.slice(0, mention.start)}@${name} ${text.slice(mention.start + 1 + mention.query.length)}`;
    setText(next);
    setMention(null);
  };

  const syncMention = (value: string, caret: number) => {
    const match = /(^|\s)@([\w-]*)$/.exec(value.slice(0, caret));
    setMention(match === null ? null : { query: match[2], start: caret - match[2].length - 1, index: 0 });
  };

  const route = (message: string): Array<{ sessionId: string; name: string; text: string }> => {
    const mentionMatch = message.startsWith('@') ? message.slice(1) : null;
    const spaceIdx = mentionMatch === null ? -1 : mentionMatch.indexOf(' ');
    const mentionName = mentionMatch === null || spaceIdx <= 0 ? null : mentionMatch.slice(0, spaceIdx);
    const mentionRest = mentionMatch === null || spaceIdx <= 0 ? null : mentionMatch.slice(spaceIdx + 1);
    if (mentionName !== null && mentionRest !== null) {
      const matches = participants.filter((participant) => participant.name.toLowerCase().startsWith(mentionName.toLowerCase()));
      // A named participant answers alone; an unknown name falls through to the room.
      if (matches.length === 1) return [{ sessionId: matches[0].sessionId, name: matches[0].name, text: mentionRest }];
    }
    // No name: the whole room hears it, so every participant can answer in
    // the shared thread instead of the exchange collapsing into a 1:1 with
    // the lead.
    const lead = participants.find((participant) => participant.isLead);
    const ordered = lead === undefined ? participants : [lead, ...participants.filter((participant) => !participant.isLead)];
    return ordered.map((participant) => ({ sessionId: participant.sessionId, name: participant.name, text: message }));
  };

  const submit = async () => {
    const message = text.trim();
    if (sending || message.length === 0) return;
    const targets = route(message);
    if (targets.length === 0) {
      toast.error(t('workspace.view.steer.failed', { detail: t('workspace.chat.noParticipant') }));
      return;
    }
    setSending(true);
    setText('');
    setSendError(null);
    const at = Date.now();
    setEntries((current) => [
      ...(current ?? []),
      { participant: 'user', isUser: true, text: message, at },
    ]);
    try {
      // One delivery path: the store append fans out to the roster on the
      // server. Steering here as well woke every participant twice, which read
      // as "one send, many messages".
      const stored = await onPostRoom({
        teamRunId,
        entry: {
          messageId: crypto.randomUUID(),
          authorKind: 'user',
          authorName: 'you',
          text: message,
          at,
          ...(targets.length === 1 && targets[0].text !== message ? { targetName: targets[0].name } : {}),
        },
      });
      // The line is stored even when a participant could not be woken; say so
      // instead of leaving the room looking like nobody heard it.
      const rows = stored?.delivery ?? [];
      const unreached = rows.filter((row) => row.delivered === false);
      if (unreached.length > 0) {
        setSendError(t('workspace.chat.deliveryFailed', {
          failed: unreached.length,
          total: rows.length,
          names: unreached.map((row) => row.name ?? row.sessionId).join(', '),
        }));
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      setEntries((current) => (current ?? []).filter((row) => row.at !== at));
      setText(message);
      setSendError(detail);
      toast.error(t('workspace.view.steer.failed', { detail }));
    } finally {
      setSending(false);
    }
  };
  return (
    <div
      data-workspace-team-chat=""
      role="region"
      aria-label={t('workspace.chat.steerThread')}
      className="flex h-[clamp(420px,62vh,760px)] w-full min-h-0 flex-col overflow-hidden rounded-[10px] bg-[var(--surface-elevated)]"
    >
      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        <span className="typography-micro font-semibold text-foreground">{t('workspace.chat.steerThread')}</span>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {participants.map((participant) => (
            <span key={participant.sessionId} className="inline-flex items-center gap-1.5 rounded-full bg-[var(--surface-base)] py-0.5 pe-2 ps-0.5 typography-micro text-muted-foreground" data-workspace-room-member={participant.name}>
              <RoomAvatar name={participant.name} size="sm" />
              <span className="truncate max-w-32" style={{ color: getComposerColor(participant.name).color }}>{participant.name}</span>
            </span>
          ))}
        </span>
      </div>
      <div
        ref={listRef}
        data-room-log=""
        role="log"
        aria-live="polite"
        aria-busy={sending}
        aria-label={t('workspace.chat.steerThread')}
        className="mx-auto flex min-h-0 w-full max-w-[900px] flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-3"
      >
        {loadError !== null ? (
          <div className="flex flex-col items-start gap-2 self-center px-3 py-6" data-workspace-room-load-error="">
            <p className="typography-micro text-[var(--status-error)]">{loadError}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setLoadError(null);
                setEntries(null);
                setReloadToken((token) => token + 1);
              }}
            >
              {t('workspace.chat.retry')}
            </Button>
          </div>
        ) : entries === null ? (
          <Spinner className="size-4 self-center" />
        ) : merged.length === 0 ? (
          <p className="self-center px-3 py-6 text-center typography-micro text-muted-foreground">{t('workspace.chat.steerEmpty')}</p>
        ) : (
          merged.map((entry, index) => {
            // One header per author burst: consecutive lines from the same
            // participant within five minutes read as one turn.
            const previous = index > 0 ? merged[index - 1] : undefined;
            const burst = previous !== undefined
              && previous.participant === entry.participant
              && previous.isUser === entry.isUser
              && Math.abs(entry.at - previous.at) < 300_000;
            return (
            <div key={`${entry.at}:${entry.participant}:${index}`} className={cn('flex flex-col gap-0.5', entry.isUser ? 'items-end' : 'items-start', burst ? 'mt-2' : 'mt-6')}>
              {burst ? null : (
              <span className="flex items-center gap-1.5 typography-micro text-muted-foreground">
                {entry.isUser ? t('workspace.chat.you') : (
                  <>
                    <RoomAvatar name={entry.participant} size="sm" />
                    <span className="font-medium" style={{ color: getComposerColor(entry.participant).color }}>{entry.participant}</span>
                  </>
                )}
                {entry.at > 0 ? <span>· {formatRoomTime(entry.at)}</span> : null}
              </span>
              )}
              <div
                className={cn(
                  'max-w-[78%] whitespace-pre-wrap break-words rounded-lg px-3 py-2 typography-ui leading-relaxed',
                  entry.isUser
                    ? 'bg-[var(--surface-active)] text-foreground rounded-ee-sm'
                    : 'bg-[var(--surface-elevated)] text-foreground rounded-es-sm',
                )}
                dir="auto"
              >
                <RoomMessageText text={entry.text} participants={participants} directory={directory} />
              </div>
            </div>
            );
          })
        )}
        {sending ? <Spinner className="size-3.5 self-end" /> : null}
      </div>
      {typing.length > 0 ? (
        <div className="flex shrink-0 items-center gap-1.5 px-3 pb-1 typography-micro text-muted-foreground" data-workspace-room-typing="">
          <Spinner className="size-3" />
          {`${typing.join(', ')} ${t('workspace.chat.typing')}`}
        </div>
      ) : null}
      {mention !== null && suggestions.length > 0 ? (
        <div
          className="mx-auto mb-1 flex w-full max-w-[900px] flex-wrap gap-1 px-3"
          data-workspace-room-mention=""
        >
          {suggestions.map((participant, index) => (
            <button
              key={participant.sessionId}
              type="button"
              onMouseDown={(event) => { event.preventDefault(); applyMention(participant.name); }}
              className={cn(
                'rounded-full px-2 py-0.5 typography-micro',
                index === mention.index ? 'bg-[var(--surface-active)] text-foreground' : 'bg-[var(--surface-elevated)] text-muted-foreground',
              )}
            >
              @{participant.name}
            </button>
          ))}
        </div>
      ) : null}
      <div className="mx-auto flex w-full max-w-[900px] shrink-0 items-end gap-1.5 px-3 pt-1">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            attachFiles(event.target.files);
            event.target.value = '';
          }}
          data-workspace-room-attach-input=""
        />
        <Button
          variant="ghost"
          size="sm"
          className="size-8 shrink-0 p-0"
          aria-label={t('workspace.chat.attachFile')}
          title={t('workspace.chat.attachFile')}
          onClick={() => fileInputRef.current?.click()}
          disabled={sending}
          data-workspace-room-attach=""
        >
          <Icon name="attachment-2" className="size-4" aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="size-8 shrink-0 p-0"
          aria-label={t('workspace.chat.useSkill')}
          title={t('workspace.chat.useSkill')}
          onClick={() => setSkillMenuOpen((open) => !open)}
          disabled={sending}
          data-workspace-room-skill=""
        >
          <Icon name="sparkling" className="size-4" aria-hidden="true" />
        </Button>
        <div className="relative min-w-0 flex-1 rounded-md bg-[var(--surface-base)]">
          {/* The textarea's own glyphs are transparent; this mirror paints the
              same text with `@name` in its agent's colour. Same font, padding
              and wrapping, and its scroll follows the textarea. */}
          <div
            ref={overlayRef}
            aria-hidden="true"
            dir="auto"
            className={cn(
              'pointer-events-none absolute inset-0 overflow-hidden rounded-md px-2.5 py-1.5 typography-ui whitespace-pre-wrap break-words text-foreground',
              colorizeComposer ? undefined : 'invisible',
            )}
            data-workspace-room-composer-overlay=""
          >
            {composerParts.map((part, index) => {
              if (part.kind === 'text') return <React.Fragment key={index}>{part.text}</React.Fragment>;
              return (
                <span key={index} style={{ color: getComposerColor(part.name).color }} className="font-medium">
                  @{part.name}
                </span>
              );
            })}
            {'\u200b'}
          </div>
          <textarea
            ref={inputRef}
            value={text}
            rows={1}
            onChange={(event) => {
              setText(event.target.value);
              syncMention(event.target.value, event.target.selectionStart ?? event.target.value.length);
            }}
            onScroll={(event) => {
              if (overlayRef.current !== null) overlayRef.current.scrollTop = event.currentTarget.scrollTop;
            }}
          onKeyDown={(event) => {
            if (mention !== null && suggestions.length > 0) {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setMention({ ...mention, index: (mention.index + 1) % suggestions.length });
                return;
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault();
                setMention({ ...mention, index: (mention.index - 1 + suggestions.length) % suggestions.length });
                return;
              }
              if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault();
                applyMention(suggestions[Math.min(mention.index, suggestions.length - 1)].name);
                return;
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                setMention(null);
                return;
              }
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder={participants.length === 0 ? t('workspace.chat.noParticipant') : t('workspace.chat.steerPlaceholder')}
          disabled={sending || participants.length === 0}
          className={cn(
            'relative min-h-8 max-h-64 w-full resize-none bg-transparent px-2.5 py-1.5 typography-ui caret-[var(--foreground)] outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60',
            colorizeComposer ? 'text-transparent' : 'text-foreground',
          )}
          data-workspace-team-chat-input=""
        />
        </div>
        <Button
          size="sm"
          className="size-8 shrink-0 p-0"
          aria-label={t('workspace.chat.steerSend')}
          title={t('workspace.chat.steerSend')}
          onClick={() => void submit()}
          disabled={sending || participants.length === 0 || text.trim().length === 0}
          data-workspace-room-send=""
        >
          <Icon name="send-plane-2" className="size-4" aria-hidden="true" />
        </Button>
      </div>
      {skillMenuOpen ? (
        <div className="mx-auto w-full max-w-[900px] shrink-0 px-3" data-workspace-room-skill-menu="">
          <div className="max-h-56 overflow-y-auto rounded-md border border-border/60 bg-[var(--surface-base)] p-1">
            {skills.length === 0 ? (
              <p className="px-2 py-1.5 typography-micro text-muted-foreground">{t('workspace.chat.noSkills')}</p>
            ) : skills.map((skill) => (
              <button
                key={skill.name}
                type="button"
                onClick={() => insertSkill(skill.name)}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-start typography-micro text-foreground hover:bg-[var(--surface-elevated)]"
              >
                <Icon name="sparkling" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{skill.name}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <p
        className="mx-auto flex min-h-6 w-full max-w-[900px] shrink-0 items-center gap-2 truncate px-3 pb-1.5 typography-micro text-[var(--status-error)]"
        title={sendError ?? undefined}
        data-workspace-room-error=""
      >
        <span className="min-w-0 flex-1 truncate">{sendError ?? ''}</span>
        {sendError !== null && text.trim().length > 0 ? (
          <Button variant="outline" size="sm" onClick={() => void submit()} disabled={sending}>
            {t('workspace.chat.retry')}
          </Button>
        ) : null}
        {sendError !== null ? (
          <Button variant="ghost" size="sm" onClick={() => setSendError(null)}>
            {t('workspace.common.dismiss')}
          </Button>
        ) : null}
      </p>
    </div>
  );
};

const TasksTab: React.FC<{ doc: WorkspaceRunViewDoc; limit: number; onMore: () => void }> = ({ doc, limit, onMore }) => {
  const { t } = useI18n();
  const sorted = React.useMemo(
    () => [...doc.tasks].sort((left, right) => Number(left.id) - Number(right.id)),
    [doc.tasks],
  );
  const { rows, hidden } = boundRows(sorted, limit);
  if (doc.tasks.length === 0) {
    return <Empty>{t('workspace.tasks.empty')}</Empty>;
  }
  return (
    <div className="flex flex-col gap-2">
      {rows.map((task) => (
        <TaskRow key={task.id} task={task} doc={doc} />
      ))}
      <ShowMore hidden={hidden} onClick={onMore} />
    </div>
  );
};

const TaskRow: React.FC<{ task: WorkspaceRunViewTask; doc: WorkspaceRunViewDoc }> = ({ task, doc }) => {
  const { t } = useI18n();
  const dependencies = taskDependencyLabels(doc.tasks, task.blockedBy);
  const blocks = taskDependencyLabels(doc.tasks, task.blocks);
  const blockers = taskBlockerReasons(task, doc);
  const blockerText = (blocker: ReturnType<typeof taskBlockerReasons>[number]): string => {
    if (blocker.kind === 'blocked-by') return t('workspace.tasks.blockerWaiting', { task: blocker.label });
    if (blocker.kind === 'watcher-stuck') return t('workspace.tasks.blockerStuck');
    if (blocker.kind === 'watcher-failed') return t('workspace.tasks.blockerFailed');
    return t('workspace.tasks.blockerSupervision', { reason: blocker.reason });
  };
  return (
    <article className="min-w-0 rounded-md border border-border bg-[var(--surface-elevated)] px-2.5 py-2" data-workspace-task-id={task.id}>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="typography-micro text-muted-foreground">#{task.id}</span>
        <span dir="auto" className="min-w-0 flex-1 truncate typography-ui font-semibold text-foreground">{task.subject}</span>
        <StatusPill
          labelKey={workspaceTaskStatusKey(task.status)}
          tone={task.status === 'completed' ? 'success' : task.status === 'blocked' ? 'warning' : 'muted'}
        />
      </div>
      <dl className="mt-1 grid gap-x-3 gap-y-1 typography-micro sm:grid-cols-2">
        <div className="flex min-w-0 gap-1">
          <dt className="shrink-0 text-muted-foreground">{t('workspace.tasks.owner')}</dt>
          <dd className="min-w-0 truncate text-foreground">{task.owner ?? t('workspace.common.none')}</dd>
        </div>
        <div className="flex min-w-0 gap-1">
          <dt className="shrink-0 text-muted-foreground">{t('workspace.tasks.dependsOn')}</dt>
          <dd className="min-w-0 truncate text-foreground">{dependencies.length > 0 ? dependencies.join(', ') : t('workspace.common.none')}</dd>
        </div>
        <div className="flex min-w-0 gap-1">
          <dt className="shrink-0 text-muted-foreground">{t('workspace.tasks.blocks')}</dt>
          <dd className="min-w-0 truncate text-foreground">{blocks.length > 0 ? blocks.join(', ') : t('workspace.common.none')}</dd>
        </div>
        <div className="flex min-w-0 gap-1">
          <dt className="shrink-0 text-muted-foreground">{t('workspace.tasks.acceptance')}</dt>
          <dd className="min-w-0 text-foreground">
            {task.metadata.acceptanceCriteria.length > 0
              ? task.metadata.acceptanceCriteria.join(' · ')
              : t('workspace.common.none')}
          </dd>
        </div>
      </dl>
      {blockers.length > 0 ? (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          <span className="typography-micro text-[var(--status-warning)]">{t('workspace.tasks.blockers')}</span>
          {blockers.map((blocker, index) => (
            <span key={index} className="rounded bg-[var(--status-warning)]/10 px-1.5 py-0.5 typography-micro text-[var(--status-warning)]">
              {blockerText(blocker)}
            </span>
          ))}
        </div>
      ) : null}
      {task.metadataError !== undefined ? (
        <p className="mt-1 typography-micro text-[var(--status-warning)]">{t('workspace.tasks.metadataError')}</p>
      ) : null}
    </article>
  );
};

const SessionLink: React.FC<{ sessionId: string | null; onOpen: (sessionId: string) => void }> = ({ sessionId, onOpen }) => {
  const { t } = useI18n();
  if (sessionId === null) {
    return <span className="text-muted-foreground">{t('workspace.agents.noSession')}</span>;
  }
  return (
    <button
      type="button"
      onClick={() => onOpen(sessionId)}
      className="rounded text-start text-[var(--primary-base)] underline decoration-dotted underline-offset-2 hover:text-[var(--primary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {t('workspace.agents.openSession')}
    </button>
  );
};

const AgentCard: React.FC<{ agent: WorkspaceRunViewAgent; onOpen: (sessionId: string) => void }> = ({ agent, onOpen }) => {
  const { t } = useI18n();
  const getColor = useAllAgentColors();
  const isLead = agent.kind === 'team-lead';
  const model = agent.model === null
    ? null
    : `${agent.model.providerID}/${agent.model.modelID}${agent.model.variant ? ` · ${agent.model.variant}` : ''}`;
  return (
    <article className="min-w-0 rounded-lg border border-border/60 bg-[var(--surface-elevated)] px-3 py-2.5" data-workspace-agent-kind={agent.kind}>
      <div className="flex min-w-0 items-center gap-2.5">
        <RoomAvatar name={agent.name} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span dir="auto" className="min-w-0 truncate typography-ui font-semibold" style={{ color: getColor(agent.name).color }}>
              {agent.name}
            </span>
            <span className="shrink-0 typography-micro text-muted-foreground">{t(workspaceActorKindKey(agent.kind))}</span>
          </div>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 typography-micro text-muted-foreground">
            {model !== null ? <span className="min-w-0 truncate" title={model}>{model}</span> : null}
            {!isLead && agent.taskId !== null ? <span className="shrink-0">{t('workspace.agents.task')} {agent.taskId}</span> : null}
          </div>
        </div>
        <StatusPill
          labelKey={workspaceActorStatusKey(agent.status)}
          tone={agent.status === 'completed' ? 'success' : agent.status === 'failed' ? 'error' : 'muted'}
        />
        <SessionLink sessionId={agent.sessionId} onOpen={onOpen} />
      </div>
    </article>
  );
};

const AgentsTab: React.FC<{ doc: WorkspaceRunViewDoc; onOpenSession: (sessionId: string) => void }> = ({ doc, onOpenSession }) => {
  const { t } = useI18n();
  if (doc.agents.length === 0) {
    return <Empty>{t('workspace.agents.empty')}</Empty>;
  }
  return (
    <div className="flex flex-col gap-2">
      {doc.agents.map((agent) => (
        <AgentCard key={agent.instanceKey} agent={agent} onOpen={onOpenSession} />
      ))}
    </div>
  );
};

const ArtifactsTab: React.FC<{ doc: WorkspaceRunViewDoc; limit: number; onMore: () => void }> = ({ doc, limit, onMore }) => {
  const { t } = useI18n();
  const { rows: visibleArtifacts, hidden } = boundRows(doc.artifacts, limit);
  const groups = groupArtifactVersions(visibleArtifacts);
  if (doc.artifacts.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        <Empty>{t('workspace.artifacts.empty')}</Empty>
        {doc.unavailable.artifacts !== null ? (
          <p className="typography-micro text-muted-foreground">{t(artifactUnavailableKey(doc.unavailable.artifacts))}</p>
        ) : null}
      </div>
    );
  }
  const totalVersions = doc.artifacts.length;
  return (
    <div className="flex flex-col gap-3">
      {groups.map((group) => (
        <Section key={group.filename} title={group.filename} count={group.versions.length}>
          {group.versions.map((artifact) => {
            const calculation = artifact.provenance.calculation;
            const createdBy = artifact.provenance.createdBy;
            return (
              <article
                key={artifact.artifactId}
                className="min-w-0 rounded-md border border-border bg-[var(--surface-elevated)] px-2.5 py-2"
                data-workspace-artifact-version={artifact.versionNumber}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="typography-ui font-semibold text-foreground">
                    {t('workspace.artifacts.version', { version: artifact.versionNumber })}
                  </span>
                  <span className="typography-micro text-muted-foreground">{artifact.mediaType}</span>
                  <span className="typography-micro text-muted-foreground">{formatBytes(artifact.byteSize)}</span>
                  <span className="min-w-0 truncate typography-micro text-muted-foreground" title={artifact.contentHash}>
                    {t('workspace.artifacts.hash')}: {artifact.contentHash.slice(0, 12)}
                  </span>
                </div>
                <p className="mt-1 typography-micro text-muted-foreground">
                  {t('workspace.artifacts.createdBy', { by: t(createdByKey(createdBy)) })}
                  {artifact.provenance.instanceId ? ` · ${artifact.provenance.instanceId}` : ''}
                </p>
                {calculation !== undefined ? (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 typography-micro">
                    <span className="text-muted-foreground">{t('workspace.artifacts.calculation')}:</span>
                    <span className="font-mono text-foreground">{calculation.formula}</span>
                    <span className="rounded border border-border px-1.5 py-0.5 text-foreground">
                      {t(artifactLabelKey(calculation.label))}
                    </span>
                    <StatusPill
                      labelKey={calculation.validated ? 'workspace.artifacts.validated' : 'workspace.artifacts.unvalidated'}
                      tone={calculation.validated ? 'success' : 'warning'}
                    />
                  </div>
                ) : null}
              </article>
            );
          })}
        </Section>
      ))}
      {hidden > 0 ? <ShowMore hidden={hidden} onClick={onMore} /> : null}
      <p className="typography-micro text-muted-foreground">
        {t('workspace.artifacts.totalVersions', { count: totalVersions })}
      </p>
    </div>
  );
};

const ChangesTab: React.FC<{ doc: WorkspaceRunViewDoc }> = ({ doc }) => {
  const { t } = useI18n();
  const baseline = doc.baseline;
  const integration = doc.integration;
  if (baseline === null && integration === null) {
    return <Empty>{t('workspace.changes.empty')}</Empty>;
  }
  return (
    <div className="flex flex-col gap-4">
      {baseline !== null ? (
        <Section title={t('workspace.changes.baseline')}>
          <article className="min-w-0 rounded-md border border-border bg-[var(--surface-elevated)] px-2.5 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusPill labelKey={workspaceBaselineModeKey(baseline.mode)} tone="muted" />
            </div>
            <dl className="mt-1 grid gap-x-3 gap-y-1 typography-micro sm:grid-cols-2">
              <DataRow label={t('workspace.changes.baseCommit')} value={baseline.baseCommit || t('workspace.common.none')} mono />
              <DataRow label={t('workspace.changes.revision')} value={shortHash(baseline.contentRevision)} mono />
              <DataRow label={t('workspace.changes.untracked')} value={String(baseline.untrackedFiles.length)} />
              <DataRow label={t('workspace.changes.contentHash')} value={shortHash(baseline.contentHash ?? '')} mono />
            </dl>
            {baseline.untrackedFiles.length > 0 ? (
              <p className="mt-1 break-all typography-micro text-muted-foreground">{baseline.untrackedFiles.join(' · ')}</p>
            ) : null}
          </article>
        </Section>
      ) : null}

      {integration !== null ? (
        <Section title={t('workspace.changes.integration')}>
          <article className="min-w-0 rounded-md border border-border bg-[var(--surface-elevated)] px-2.5 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusPill
                labelKey={workspaceIntegrationStatusKey(integration.status)}
                tone={integration.status === 'ready' ? 'success' : integration.status === 'blocked' || integration.status === 'failed' ? 'error' : 'muted'}
              />
              <span className="min-w-0 truncate typography-micro text-muted-foreground">{integration.candidateId}</span>
            </div>
            <dl className="mt-1 grid gap-x-3 gap-y-1 typography-micro sm:grid-cols-2">
              <DataRow label={t('workspace.changes.branch')} value={integration.branch || t('workspace.common.none')} mono />
              <DataRow label={t('workspace.changes.revision')} value={shortHash(integration.revision)} mono />
              <DataRow label={t('workspace.changes.contentHash')} value={shortHash(integration.contentHash)} mono />
              <DataRow label={t('workspace.changes.patches')} value={String(integration.patches.length)} />
            </dl>

            <h3 className="mt-2 typography-micro font-semibold text-foreground">{t('workspace.changes.diffs')}</h3>
            {integration.patches.length === 0 ? (
              <p className="typography-micro text-muted-foreground">{t('workspace.changes.noPatches')}</p>
            ) : (
              <ul className="mt-1 flex flex-col gap-1">
                {integration.patches.map((patch, index) => (
                  <li key={`${patch.taskId}:${patch.instanceId}:${index}`} className="flex min-w-0 flex-wrap items-center gap-1.5 typography-micro">
                    <span className="text-foreground">#{patch.taskId}</span>
                    <span className="min-w-0 truncate text-muted-foreground">{patch.instanceId}</span>
                    <StatusPill labelKey={patchStatusKey(patch.status)} tone={patch.status === 'applied' ? 'success' : patch.status === 'conflict' ? 'error' : 'muted'} />
                    {patch.contentHash !== undefined ? (
                      <span className="min-w-0 truncate text-muted-foreground">{shortHash(patch.contentHash)}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {integration.conflicts.length > 0 ? (
              <div className="mt-2">
                <h3 className="typography-micro font-semibold text-[var(--status-error)]">{t('workspace.changes.conflicts')}</h3>
                <ul className="mt-1 flex flex-col gap-0.5">
                  {integration.conflicts.map((conflict) => (
                    <li key={conflict.taskId} className="break-all typography-micro text-foreground">
                      #{conflict.taskId}: {conflict.paths.length > 0 ? conflict.paths.join(', ') : t('workspace.common.none')}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </article>
        </Section>
      ) : null}
      {doc.unavailable.records !== undefined && doc.unavailable.records.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          {doc.unavailable.records.map((record, index) => (
            <p key={`${record.slice}:${index}`} className="typography-micro text-[var(--status-warning)]">
              {t('workspace.changes.recordUnavailable', { slice: t(sliceLabelKey(record.slice)) })}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
};

const ChecksTab: React.FC<{ doc: WorkspaceRunViewDoc }> = ({ doc }) => {
  const { t } = useI18n();
  const gate = workspaceGateCheck(doc);
  const finance = workspaceFinanceChecks(doc);
  const calculations = workspaceCalculations(doc);
  const evidence = doc.checks.filter((check) => check.kind !== 'gate' && check.kind !== 'finance');
  const gateTone = gate === null ? 'muted' : gate.status === 'pass' ? 'success' : gate.status === 'fail' || gate.status === 'blocked' ? 'error' : 'warning';
  return (
    <div className="flex flex-col gap-4">
      <Section title={t('workspace.checks.gate')}>
        {gate === null ? (
          <Empty>{t('workspace.checks.gateMissing')}</Empty>
        ) : (
          <CheckRow check={gate} tone={gateTone} />
        )}
      </Section>

      <Section title={t('workspace.checks.finance')} count={finance.length}>
        {finance.length === 0 ? <Empty>{t('workspace.checks.noFinance')}</Empty> : null}
        {finance.map((check) => (
          <CheckRow key={check.evidenceId} check={check} tone={check.status === 'pass' ? 'success' : check.status === 'fail' ? 'error' : 'warning'} />
        ))}
      </Section>

      <Section title={t('workspace.checks.calculations')} count={calculations.length}>
        {calculations.length === 0 ? <Empty>{t('workspace.checks.noCalculations')}</Empty> : null}
        {calculations.map((calculation) => (
          <article key={`${calculation.artifactId}:${calculation.versionNumber}`} className="rounded-md border border-border px-2.5 py-1.5">
            <div className="flex flex-wrap items-center gap-1.5 typography-micro">
              <span className="text-foreground">{calculation.filename}</span>
              <span className="text-muted-foreground">v{calculation.versionNumber}</span>
              <span className="rounded border border-border px-1.5 py-0.5 text-foreground">{t(artifactLabelKey(calculation.label))}</span>
              <StatusPill
                labelKey={calculation.validated ? 'workspace.artifacts.validated' : 'workspace.artifacts.unvalidated'}
                tone={calculation.validated ? 'success' : 'warning'}
              />
            </div>
            <p className="mt-1 break-all font-mono typography-micro text-foreground">{calculation.formula}</p>
          </article>
        ))}
      </Section>

      <Section title={t('workspace.checks.evidence')} count={evidence.length}>
        {evidence.length === 0 ? <Empty>{t('workspace.checks.noEvidence')}</Empty> : null}
        {evidence.map((check) => (
          <CheckRow key={check.evidenceId} check={check} tone={check.status === 'pass' ? 'success' : check.status === 'fail' ? 'error' : 'warning'} />
        ))}
      </Section>

      {doc.unavailable.checks !== null ? (
        <p className="typography-micro text-[var(--status-warning)]">{t(checkUnavailableKey(doc.unavailable.checks))}</p>
      ) : null}
    </div>
  );
};

const CheckRow: React.FC<{ check: WorkspaceRunViewCheck; tone: 'success' | 'warning' | 'error' | 'muted' }> = ({ check, tone }) => {
  const { t } = useI18n();
  return (
    <article className="min-w-0 rounded-md border border-border px-2.5 py-1.5" data-workspace-check-kind={check.kind}>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="rounded border border-border px-1.5 py-0.5 typography-micro text-foreground">{t(checkKindKey(check.kind))}</span>
        <StatusPill labelKey={workspaceCheckStatusKey(check.status)} tone={tone} />
        <span dir="auto" className="min-w-0 flex-1 break-words typography-micro text-foreground">{check.summary}</span>
      </div>
      {check.command !== undefined || check.exitCode !== undefined ? (
        <p className="mt-1 flex flex-wrap items-center gap-x-3 typography-micro text-muted-foreground">
          {check.command !== undefined ? <span className="break-all">{t('workspace.checks.command')}: {check.command}</span> : null}
          {check.exitCode !== undefined ? <span>{t('workspace.checks.exitCode', { code: check.exitCode })}</span> : null}
        </p>
      ) : null}
    </article>
  );
};

const ActivityTab: React.FC<{
  doc: WorkspaceRunViewDoc;
  directory: string;
  anchorSessionId: string | null;
  limit: number;
  onMore: () => void;
  approvals: readonly WorkspaceRunViewApproval[];
  decidingApproval: { id: string; decision: WorkspaceApprovalDecision } | null;
  approvalError: { id: string; message: string } | null;
  onDecideApproval: (approval: WorkspaceRunViewApproval, decision: WorkspaceApprovalDecision) => void;
}> = ({ doc, directory, anchorSessionId, limit, onMore, approvals, decidingApproval, approvalError, onDecideApproval }) => {
  const { t } = useI18n();
  const timeline = React.useMemo(() => buildWorkspaceTimeline(doc), [doc]);
  const { rows, hidden } = boundRows(timeline, limit);
  const [panelOpen, setPanelOpen] = React.useState(false);
  return (
    <div className="flex flex-col gap-4">
      <Section title={t('workspace.activity.timeline')} count={timeline.length}>
        {timeline.length === 0 ? <Empty>{t('workspace.activity.empty')}</Empty> : null}
        <ol className="flex flex-col gap-1">
          {rows.map((entry) => (
            <li key={entry.id} className="flex min-w-0 flex-wrap items-center gap-1.5 typography-micro" data-workspace-event-kind={entry.kind}>
              <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-muted-foreground">{t(workspaceEventLabelKey(entry.kind))}</span>
              <span dir="auto" className="min-w-0 flex-1 truncate text-foreground">{entry.title}</span>
              {entry.at > 0 ? <time className="shrink-0 tabular-nums text-muted-foreground" dateTime={new Date(entry.at).toISOString()}>{formatTime(entry.at)}</time> : null}
            </li>
          ))}
        </ol>
        <ShowMore hidden={hidden} onClick={onMore} />
      </Section>

      <Section title={t('workspace.activity.approvals')} count={approvals.length}>
        {approvals.length === 0 ? <Empty>{t('workspace.activity.approvalEmpty')}</Empty> : null}
        {approvals.map((approval) => (
          <ApprovalCard
            key={approval.id}
            approval={approval}
            deciding={decidingApproval !== null && decidingApproval.id === approval.id ? decidingApproval.decision : null}
            error={approvalError !== null && approvalError.id === approval.id ? approvalError.message : null}
            onDecide={onDecideApproval}
          />
        ))}
      </Section>

      <Section title={t('workspace.activity.watcher')}>
        <WatcherCard doc={doc} />
      </Section>

      {anchorSessionId !== null && directory.length > 0 ? (
        <Section title={t('workspace.activity.runPanel')}>
          <Button variant="outline" size="sm" aria-expanded={panelOpen} onClick={() => setPanelOpen((value) => !value)}>
            {panelOpen ? t('workspace.activity.closeRunPanel') : t('workspace.activity.openRunPanel')}
          </Button>
          {panelOpen ? (
            <React.Suspense fallback={null}>
              <LazyActivityPanel directory={directory} conversationId={anchorSessionId} />
            </React.Suspense>
          ) : null}
        </Section>
      ) : null}
    </div>
  );
};

const ApprovalCard: React.FC<{
  approval: WorkspaceRunViewApproval;
  deciding: WorkspaceApprovalDecision | null;
  error: string | null;
  onDecide: (approval: WorkspaceRunViewApproval, decision: WorkspaceApprovalDecision) => void;
}> = ({ approval, deciding, error, onDecide }) => {
  const { t } = useI18n();
  const canDecide = approval.status === 'pending'
    && approval.target !== undefined
    && approval.candidateId !== undefined;
  const expires = approval.expiresAt === undefined ? null : formatDateTime(approval.expiresAt);
  return (
    <article
      className="rounded-md border border-border px-2.5 py-1.5"
      data-workspace-approval-id={approval.id}
      data-workspace-approval-status={approval.status}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="typography-ui font-semibold text-foreground">{approval.action}</span>
        <StatusPill
          labelKey={workspaceApprovalStatusKey(approval.status)}
          tone={approval.status === 'approved' ? 'success' : approval.status === 'rejected' ? 'error' : 'warning'}
        />
      </div>
      {approval.target !== undefined || approval.candidateId !== undefined || approval.revision !== undefined
        || approval.requestedBy !== undefined || expires !== null ? (
        <dl className="mt-1 grid gap-x-3 gap-y-1 typography-micro sm:grid-cols-2">
          {approval.target !== undefined ? <DataRow label={t('workspace.approval.field.target')} value={approval.target} mono /> : null}
          {approval.candidateId !== undefined ? <DataRow label={t('workspace.approval.field.candidate')} value={approval.candidateId} mono /> : null}
          {approval.revision !== undefined ? <DataRow label={t('workspace.approval.field.revision')} value={shortHash(approval.revision)} mono /> : null}
          {approval.requestedBy !== undefined ? <DataRow label={t('workspace.approval.field.requester')} value={approval.requestedBy} /> : null}
          {expires !== null ? <DataRow label={t('workspace.approval.field.expires')} value={expires} /> : null}
        </dl>
      ) : null}
      {approval.reason !== undefined ? (
        <p className="mt-1 break-words typography-micro text-muted-foreground">{approval.reason}</p>
      ) : null}
      {canDecide ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            disabled={deciding !== null}
            onClick={() => onDecide(approval, 'approve')}
          >
            {deciding === 'approve' ? <Icon name="loader-4" className="size-3.5 animate-spin" aria-hidden="true" /> : <Icon name="check" className="size-3.5" aria-hidden="true" />}
            {deciding === 'approve' ? t('workspace.approval.deciding') : t('workspace.approval.action.approve')}
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={deciding !== null}
            onClick={() => onDecide(approval, 'reject')}
          >
            <Icon name="close" className="size-3.5" aria-hidden="true" />
            {t('workspace.approval.action.reject')}
          </Button>
        </div>
      ) : null}
      {error !== null ? (
        <p role="alert" className="mt-1 break-words typography-micro text-[var(--status-error)]">
          {t('workspace.approval.decisionFailed', { reason: error })}
        </p>
      ) : null}
    </article>
  );
};

const WatcherCard: React.FC<{ doc: WorkspaceRunViewDoc }> = ({ doc }) => {
  const { t } = useI18n();
  const watcher = doc.watcher;
  if (watcher === null) {
    return <Empty>{t('workspace.activity.watcherNotReporting')}</Empty>;
  }
  return (
    <article className="min-w-0 rounded-md border border-border px-2.5 py-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusPill
          labelKey={watcher.paused ? 'workspace.actor.status.waiting' : 'workspace.actor.status.running'}
          tone={watcher.paused ? 'warning' : 'muted'}
        />
        {watcher.runtimeStatus !== undefined ? <span className="typography-micro text-muted-foreground">{watcher.runtimeStatus}</span> : null}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 typography-micro text-muted-foreground">
        {watcher.stuckTaskIds !== undefined && watcher.stuckTaskIds.length > 0 ? (
          <span>{t('workspace.activity.stuck', { count: watcher.stuckTaskIds.length })}: {watcher.stuckTaskIds.join(', ')}</span>
        ) : null}
        {watcher.failedTaskIds !== undefined && watcher.failedTaskIds.length > 0 ? (
          <span>{t('workspace.activity.failedTasks', { count: watcher.failedTaskIds.length })}: {watcher.failedTaskIds.join(', ')}</span>
        ) : null}
        {watcher.retriedTaskIds !== undefined && watcher.retriedTaskIds.length > 0 ? (
          <span>{t('workspace.activity.retried', { count: watcher.retriedTaskIds.length })}: {watcher.retriedTaskIds.join(', ')}</span>
        ) : null}
        {watcher.cancel !== null ? (
          <span>{t(watcher.cancel.state === 'cancelling' ? 'workspace.activity.cancelling' : 'workspace.activity.cancelled')}</span>
        ) : null}
      </div>
      {watcher.error !== undefined ? (
        <p className="mt-1 break-words typography-micro text-[var(--status-error)]">
          {t('workspace.activity.watcherError', { message: watcher.error.message })}
        </p>
      ) : null}
      {doc.unavailable.watcher !== null ? (
        <p className="mt-1 typography-micro text-[var(--status-warning)]">{t('workspace.activity.watcherUnavailable')}</p>
      ) : null}
    </article>
  );
};

const DataRow: React.FC<{ label: string; value: string; mono?: boolean }> = ({ label, value, mono }) => (
  <div className="flex min-w-0 gap-1">
    <dt className="shrink-0 text-muted-foreground">{label}</dt>
    <dd className={cn('min-w-0 truncate text-foreground', mono && 'font-mono')}>{value}</dd>
  </div>
);

const artifactLabelKey = (label: 'actual' | 'estimate' | 'forecast'): I18nKey => {
  if (label === 'actual') return 'workspace.artifacts.label.actual';
  if (label === 'estimate') return 'workspace.artifacts.label.estimate';
  return 'workspace.artifacts.label.forecast';
};

const createdByKey = (createdBy: 'agent' | 'user' | 'system'): I18nKey => {
  if (createdBy === 'user') return 'workspace.artifacts.createdBy.user';
  if (createdBy === 'system') return 'workspace.artifacts.createdBy.system';
  return 'workspace.artifacts.createdBy.agent';
};

const patchStatusKey = (status: 'pending' | 'applied' | 'conflict' | 'skipped'): I18nKey => {
  if (status === 'applied') return 'workspace.changes.patch.applied';
  if (status === 'conflict') return 'workspace.changes.patch.conflict';
  if (status === 'skipped') return 'workspace.changes.patch.skipped';
  return 'workspace.changes.patch.pending';
};

const checkKindKey = (kind: WorkspaceRunViewCheck['kind']): I18nKey => {
  switch (kind) {
    case 'test':
      return 'workspace.check.kind.test';
    case 'build':
      return 'workspace.check.kind.build';
    case 'typecheck':
      return 'workspace.check.kind.typecheck';
    case 'lint':
      return 'workspace.check.kind.lint';
    case 'review':
      return 'workspace.check.kind.review';
    case 'finance':
      return 'workspace.check.kind.finance';
    case 'artifact':
      return 'workspace.check.kind.artifact';
    case 'gate':
      return 'workspace.check.kind.gate';
    default:
      return 'workspace.check.kind.manual';
  }
};

const artifactUnavailableKey = (code: string): I18nKey => {
  if (code === 'artifact_store_unreadable') return 'workspace.artifacts.unavailableUnreadable';
  if (code === 'no_run_view_route') return 'workspace.artifacts.unavailableRoute';
  return 'workspace.artifacts.unavailableStore';
};

const checkUnavailableKey = (code: string): I18nKey => {
  if (code === 'evidence_store_unreadable') return 'workspace.checks.unavailableUnreadable';
  if (code === 'no_run_view_route') return 'workspace.checks.unavailableRoute';
  return 'workspace.checks.unavailableStore';
};

const sliceLabelKey = (slice: string): I18nKey => {
  if (slice === 'baseline') return 'workspace.changes.baseline';
  if (slice === 'integration') return 'workspace.changes.integration';
  if (slice === 'watcher') return 'workspace.activity.watcher';
  return 'workspace.tab.tasks';
};

const shortHash = (value: string): string => (value.length > 12 ? value.slice(0, 12) : value || '—');

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const formatTime = (value: number): string => {
  try {
    return new Date(value).toLocaleTimeString();
  } catch {
    return '';
  }
};

const formatDateTime = (value: number): string => {
  try {
    return new Date(value).toLocaleString();
  } catch {
    return '';
  }
};

