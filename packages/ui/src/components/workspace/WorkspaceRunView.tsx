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
import { opencodeClient } from '@/lib/opencode/client';
import { fetchWorkspaceRunView } from '@/lib/workspace/workspaceRunApi';
import { steerWorkspaceSession } from '@/lib/workspace/workspaceSteerApi';
import { postWorkspaceRoomEntry, fetchWorkspaceRoom, type WorkspaceRoomEntry } from '@/lib/workspace/workspaceRoomApi';
import {
  decideWorkspaceApproval,
  type WorkspaceApprovalDecision,
  type WorkspaceApprovalDecisionOutcome,
} from '@/lib/workspace/workspaceApprovalApi';
import { useDirectorySync } from '@/sync/sync-context';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useUIStore } from '@/stores/useUIStore';
import { WorkspaceStatusStrip } from './WorkspaceStatusStrip';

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
  useSessionUIStore.getState().setCurrentSession(sessionId, directory);
  useUIStore.getState().closeMainSurfaces();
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
  const roomParticipants = React.useMemo(
    () =>
      (live.actors ?? [])
        .filter((actor) => typeof actor.sessionId === 'string' && actor.sessionId.length > 0)
        .map((actor) => ({ name: actor.name, sessionId: actor.sessionId as string, kind: actor.kind, isLead: actor.kind === 'team-lead' })),
    [live.actors],
  );
  const roomLiveEntries = useRoomLiveEntries(props.directory, roomParticipants);
  const roomTyping = useRoomTyping(props.directory, roomParticipants);
  return (
    <WorkspaceRunViewBody
      {...props}
      roomLiveEntries={roomLiveEntries}
      roomTyping={roomTyping}
      live={live}
      onOpenSession={(sessionId) => openChildSession(sessionId, props.directory)}
    />
  );
}

export type WorkspaceLeadSteerer = (input: { leadSessionId: string; directory: string; text: string }) => Promise<void>;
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
  load = defaultLoad,
  onOpenSession,
  decideApproval = defaultDecideApproval,
  onSteer = steerWorkspaceSession,
  roomLiveEntries = [],
  roomTyping = [],
  now = Date.now,
}: {
  teamRunId: string;
  directory: string;
  anchorSessionId: string | null;
  live?: WorkspaceLiveRows;
  load?: WorkspaceRunViewLoader;
  onOpenSession?: (sessionId: string) => void;
  decideApproval?: WorkspaceApprovalDecider;
  onSteer?: WorkspaceSessionSteerer;
  roomLiveEntries?: RoomEntry[];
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
            onClick={() => useUIStore.getState().closeMainSurfaces()}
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
          <ChatTab roomLiveEntries={roomLiveEntries} roomTyping={roomTyping} doc={doc} directory={directory} anchorSessionId={anchorSessionId} refreshKey={`${live.actors.map((actor) => actor.updatedAt).join(',')}:${live.tasks.length}:${live.run?.updatedAt ?? 0}`} onSteer={onSteer} teamRunId={teamRunId} />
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

const ChatTab: React.FC<{ doc: WorkspaceRunViewDoc; directory: string; anchorSessionId: string | null; refreshKey: string; onSteer: WorkspaceSessionSteerer; teamRunId: string; roomLiveEntries: RoomEntry[]; roomTyping: string[] }> = ({
  doc,
  directory,
  anchorSessionId,
  refreshKey,
  onSteer,
  teamRunId,
  roomLiveEntries,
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
      {participants.length > 0 && directory.length > 0 ? (
        <Section title={t('workspace.chat.steerThread')}>
          <WorkspaceTeamChat participants={participants} directory={directory} refreshKey={refreshKey} onSteer={onSteer} teamRunId={teamRunId} roomLiveEntries={roomLiveEntries} roomTyping={roomTyping} />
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

const roomText = (parts: unknown): string => {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part): part is { type: string; text: string } => (part as { type?: string })?.type === 'text' && typeof (part as { text?: unknown })?.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
};

/**
 * The run's room: a resizable chat card shared by every participant of the
 * run — you, the lead and each spawned member — with all their session
 * threads merged into one timeline by time. The input routes by @name to a
 * specific participant and to the lead when no name matches; the goal stays
 * steerable mid-run, so a blocker, an impossible path or a scope change is
 * just a message the lead re-plans from. The card's height is dragged from
 * its top edge and persisted per run.
 */
const ROOM_MIN_WIDTH = 380;
const ROOM_MAX_WIDTH = 1600;
const ROOM_MIN_HEIGHT = 360;
const ROOM_MAX_HEIGHT = 1100;
const ROOM_DEFAULT_HEIGHT = 640;
const ROOM_DEFAULT_WIDTH = 980;

type RoomBox = { x: number; y: number; w: number; h: number };

const roomBoxKey = (teamRunId: string): string => `workspace.room.box.${teamRunId}`;

const clampRoomBox = (box: RoomBox): RoomBox => ({
  x: Math.max(0, Math.min(400, Math.round(box.x))),
  y: Math.max(0, Math.min(400, Math.round(box.y))),
  w: Math.min(ROOM_MAX_WIDTH, Math.max(ROOM_MIN_WIDTH, Math.round(box.w))),
  h: Math.min(ROOM_MAX_HEIGHT, Math.max(ROOM_MIN_HEIGHT, Math.round(box.h))),
});

const readRoomBox = (teamRunId: string): RoomBox => {
  const fallback: RoomBox = { x: 0, y: 0, w: ROOM_DEFAULT_WIDTH, h: ROOM_DEFAULT_HEIGHT };
  try {
    const raw = window.localStorage.getItem(roomBoxKey(teamRunId));
    if (raw === null) return fallback;
    const parsed = JSON.parse(raw) as Partial<RoomBox>;
    return clampRoomBox({
      x: Number(parsed.x ?? 0),
      y: Number(parsed.y ?? 0),
      w: Number(parsed.w ?? fallback.w),
      h: Number(parsed.h ?? fallback.h),
    });
  } catch {
    return fallback;
  }
};

const saveRoomBox = (teamRunId: string, box: RoomBox): void => {
  try {
    window.localStorage.setItem(roomBoxKey(teamRunId), JSON.stringify(box));
  } catch {
    // Persistence is best-effort: the drag result stays for this session.
  }
};

const ROOM_DUPLICATE_WINDOW_MS = 5_000;

// A legacy fan-out wrote the owner's line once per participant; the room
// shows one row per send, so identical neighbours inside the window collapse.
export const collapseRoomRows = (rows: RoomEntry[]): RoomEntry[] => {
  const ordered = [...rows].sort((left, right) => left.at - right.at);
  const kept: RoomEntry[] = [];
  for (const row of ordered) {
    const last = kept[kept.length - 1];
    if (
      last !== undefined &&
      last.participant === row.participant &&
      last.text === row.text &&
      Math.abs(row.at - last.at) < ROOM_DUPLICATE_WINDOW_MS
    ) {
      continue;
    }
    kept.push(row);
  }
  return kept;
};

const ROOM_LIVE_LIMIT = 200;

const useRoomLiveEntries = (directory: string, participants: RoomParticipant[]): RoomEntry[] => {
  const messagesBySession = useDirectorySync(React.useCallback((state) => state.message, []), directory);
  const partsById = useDirectorySync(React.useCallback((state) => state.part, []), directory);
  return React.useMemo(() => {
    const entries: RoomEntry[] = [];
    for (const participant of participants) {
      const messages = messagesBySession?.[participant.sessionId] ?? [];
      for (const message of messages.slice(-ROOM_LIVE_LIMIT)) {
        if (message.role !== 'assistant') continue;
        const parts = partsById?.[message.id] ?? [];
        const text = parts
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n')
          .trim();
        if (text.length === 0) continue;
        entries.push({ participant: participant.name, isUser: false, text, at: message.time.created });
      }
    }
    return entries.sort((left, right) => left.at - right.at);
  }, [messagesBySession, partsById, participants]);
};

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

const WorkspaceTeamChat: React.FC<{ participants: RoomParticipant[]; directory: string; refreshKey: string; onSteer: WorkspaceSessionSteerer; teamRunId: string; roomLiveEntries: RoomEntry[]; roomTyping: string[] }> = ({
  participants,
  directory,
  refreshKey,
  onSteer,
  teamRunId,
  roomLiveEntries,
  roomTyping,
}) => {
  const { t } = useI18n();
  const [box, setBox] = React.useState(() => readRoomBox(teamRunId));
  const boxRef = React.useRef(box);
  const [entries, setEntries] = React.useState<RoomEntry[] | null>(null);
  // AIGIT-style: the room is its own log, not a view of each participant's
  // session transcript (those carry spawn briefs and echo the owner's line).
  const liveEntries: RoomEntry[] = [];
  const typing = roomTyping;
  const [text, setText] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const cardRef = React.useRef<HTMLDivElement | null>(null);
  const moveState = React.useRef<{ pointerId: number; x: number; y: number; box: RoomBox } | null>(null);
  const sizeState = React.useRef<{ pointerId: number; x: number; y: number; box: RoomBox } | null>(null);
  const bySession = React.useMemo(
    () => new Map(participants.map((participant) => [participant.sessionId, participant])),
    [participants],
  );

  React.useEffect(() => {
    const next = readRoomBox(teamRunId);
    boxRef.current = next;
    setBox(next);
  }, [teamRunId]);

  React.useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetchWorkspaceRoom({ teamRunId, limit: 200 }).catch(() => [] as WorkspaceRoomEntry[]),
      Promise.all(
        participants.map((participant) =>
          opencodeClient
            .getSessionMessages(participant.sessionId, { limit: 30, order: 'asc' }, directory)
            .then((page) => {
              const rows: RoomEntry[] = [];
              for (const item of page.items) {
                const role = item.info.role === 'user' ? 'user' : item.info.role === 'assistant' ? 'participant' : null;
                if (role === null) continue;
                const messageText = roomText(item.parts);
                if (messageText.length === 0) continue;
                rows.push({
                  participant: role === 'user' ? 'user' : participant.name,
                  isUser: role === 'user',
                  text: messageText,
                  at: item.info.time?.created ?? 0,
                });
              }
              return rows;
            })
            .catch(() => [] as RoomEntry[]),
        ),
      ),
    ]).then(([stored, groups]) => {
      if (cancelled) return;
      // A stored room is the authored thread; session transcripts are the
      // fallback while it is still empty.
      const transcriptRows = groups.flat().sort((left, right) => left.at - right.at);
      const storedRows: RoomEntry[] = stored.map((entry) => ({
        participant: entry.authorKind === 'user'
          ? 'user'
          : participants.find((participant) => participant.sessionId === entry.sessionId)?.name ?? entry.authorName,
        isUser: entry.authorKind === 'user',
        text: entry.text,
        at: entry.at,
      }));
      // Both sources matter: the store holds authored room lines, the session
      // transcripts hold what each participant actually said back. Merge, then
      // drop exact repeats so the same line never shows twice.
      const seen = new Set<string>();
      const merged: RoomEntry[] = [];
      for (const row of [...storedRows, ...transcriptRows].sort((left, right) => left.at - right.at)) {
        const key = `${row.participant}|${row.at}|${row.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(row);
      }
      setEntries(merged);
    });
    return () => {
      cancelled = true;
    };
  }, [participants, directory, refreshKey, teamRunId]);

  React.useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [entries, liveEntries, box.h]);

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

  const handleMoveStart = React.useCallback((event: React.PointerEvent) => {
    if ((event.target as HTMLElement).closest('button,input,textarea,a,select,[role="separator"],[data-room-control],[data-room-log]') !== null) return;
    moveState.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, box: boxRef.current };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }, []);

  const handleMove = React.useCallback((event: React.PointerEvent) => {
    const drag = moveState.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const next = clampRoomBox({
      ...drag.box,
      x: drag.box.x + (event.clientX - drag.x),
      y: drag.box.y + (event.clientY - drag.y),
    });
    boxRef.current = next;
    setBox(next);
  }, []);

  const handleMoveEnd = React.useCallback((event: React.PointerEvent) => {
    const drag = moveState.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    moveState.current = null;
    saveRoomBox(teamRunId, boxRef.current);
  }, [teamRunId]);

  const handleResizeStart = React.useCallback((event: React.PointerEvent) => {
    sizeState.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, box: boxRef.current };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }, []);

  const handleResizeMove = React.useCallback((event: React.PointerEvent) => {
    const drag = sizeState.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const next = clampRoomBox({
      ...drag.box,
      w: drag.box.w + (event.clientX - drag.x),
      h: drag.box.h + (event.clientY - drag.y),
    });
    boxRef.current = next;
    setBox(next);
  }, []);

  const handleResizeEnd = React.useCallback((event: React.PointerEvent) => {
    const drag = sizeState.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    sizeState.current = null;
    saveRoomBox(teamRunId, boxRef.current);
  }, [teamRunId]);

  const route = (message: string): Array<{ sessionId: string; text: string }> => {
    const mentionMatch = message.startsWith('@') ? message.slice(1) : null;
    const spaceIdx = mentionMatch === null ? -1 : mentionMatch.indexOf(' ');
    const mentionName = mentionMatch === null || spaceIdx <= 0 ? null : mentionMatch.slice(0, spaceIdx);
    const mentionRest = mentionMatch === null || spaceIdx <= 0 ? null : mentionMatch.slice(spaceIdx + 1);
    if (mentionName !== null && mentionRest !== null) {
      const matches = participants.filter((participant) => participant.name.toLowerCase().startsWith(mentionName.toLowerCase()));
      // A named participant answers alone; an unknown name falls through to the room.
      if (matches.length === 1) return [{ sessionId: matches[0].sessionId, text: mentionRest }];
    }
    // No name: the whole room hears it, so every participant can answer in
    // the shared thread instead of the exchange collapsing into a 1:1 with
    // the lead.
    const lead = participants.find((participant) => participant.isLead);
    const ordered = lead === undefined ? participants : [lead, ...participants.filter((participant) => !participant.isLead)];
    return ordered.map((participant) => ({ sessionId: participant.sessionId, text: message }));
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
    const at = Date.now();
    setEntries((current) => [
      ...(current ?? []),
      { participant: 'user', isUser: true, text: message, at },
    ]);
    // The room store keeps the authored thread; delivery stays the steer below.
    void postWorkspaceRoomEntry({
      teamRunId,
      entry: {
        messageId: crypto.randomUUID(),
        authorKind: 'user',
        authorName: 'you',
        text: message,
        at,
      },
    }).catch(() => undefined);
    try {
      const results = await Promise.allSettled(
        targets.map((target) => onSteer({ sessionId: target.sessionId, directory, text: target.text })),
      );
      const failures = results.filter((result) => result.status === 'rejected');
      if (failures.length > 0) {
        const first = failures[0] as PromiseRejectedResult;
        const detail = first.reason instanceof Error ? first.reason.message : String(first.reason);
        toast.error(t('workspace.view.steer.failed', { detail: failures.length === targets.length ? detail : `${failures.length}/${targets.length} — ${detail}` }));
      }
    } finally {
      setSending(false);
    }
  };
  const leadName = participants.find((participant) => participant.isLead)?.name;
  return (
    <div
      className="relative min-h-0 w-full"
      style={{ height: `${box.h + box.y + 16}px`, paddingBottom: '8px' }}
      data-room-frame=""
    >
    <div
      ref={cardRef}
      data-workspace-team-chat=""
      className="absolute z-10 flex flex-col overflow-hidden rounded-[10px] border border-border bg-background oc-panel-edge shadow-sm"
      onPointerDown={handleMoveStart}
      onPointerMove={handleMove}
      onPointerUp={handleMoveEnd}
      onPointerCancel={handleMoveEnd}
      style={{ left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` }}
    >
      <div className="flex shrink-0 cursor-move touch-none items-center gap-2 border-b border-border px-3 py-2">
        <span className="typography-micro font-semibold text-foreground">{t('workspace.chat.steerThread')}</span>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {participants.map((participant) => (
            <span key={participant.sessionId} className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-elevated)] px-1.5 py-0.5 typography-micro text-muted-foreground">
              <span className="flex size-3.5 items-center justify-center rounded-full bg-[var(--surface-active)] typography-micro font-semibold text-foreground">{participantInitial(participant.name)}</span>
              <span className="truncate max-w-32">{participant.name}</span>
            </span>
          ))}
        </span>
      </div>
      <div ref={listRef} data-room-log="" className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-2.5">
        {merged.length === 0 ? (
          <Spinner className="size-4 self-center" />
        ) : false ? (
          <p className="typography-micro text-muted-foreground">{t('workspace.chat.steerEmpty')}</p>
        ) : (
          merged.map((entry, index) => (
            <div key={`${entry.at}:${entry.participant}:${index}`} className={cn('flex flex-col gap-0.5', entry.isUser ? 'items-end' : 'items-start')}>
              <span className="typography-micro text-muted-foreground">
                {entry.isUser ? t('workspace.chat.you') : entry.participant}
                {entry.at > 0 ? ` · ${formatRoomTime(entry.at)}` : ''}
              </span>
              <div
                className={cn(
                  'max-w-[78%] whitespace-pre-wrap break-words rounded-lg px-3 py-2 typography-ui leading-relaxed',
                  entry.isUser
                    ? 'bg-[var(--surface-active)] text-foreground rounded-br-sm'
                    : 'bg-[var(--surface-elevated)] text-foreground rounded-bl-sm',
                )}
                dir="auto"
              >
                {entry.text}
              </div>
            </div>
          ))
        )}
        {sending ? <Spinner className="size-3.5 self-end" /> : null}
      </div>
      {typing.length > 0 ? (
        <div className="flex shrink-0 items-center gap-1.5 px-3 pb-1 typography-micro text-muted-foreground" data-workspace-room-typing="">
          <Spinner className="size-3" />
          {`${typing.join(', ')} ${t('workspace.chat.typing')}`}
        </div>
      ) : null}
      <div
        role="separator"
        aria-label={t('workspace.chat.steerResizeAria')}
        className="absolute bottom-0 right-0 z-20 size-4 cursor-nwse-resize"
        onPointerDown={handleResizeStart}
        onPointerMove={handleResizeMove}
        onPointerUp={handleResizeEnd}
        onPointerCancel={handleResizeEnd}
        data-room-control=""
      />
      <div className="flex shrink-0 items-end gap-2 border-t border-border px-3 py-2">
        <Input
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void submit();
          }}
          placeholder={t('workspace.chat.steerPlaceholder')}
          disabled={sending}
          className="h-8 flex-1"
          data-workspace-team-chat-input=""
        />
        <Button size="sm" onClick={() => void submit()} disabled={sending || text.trim().length === 0}>
          {t('workspace.chat.steerSend')}
        </Button>
      </div>
    </div>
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
  const model = agent.model === null
    ? null
    : `${agent.model.providerID}/${agent.model.modelID}${agent.model.variant ? ` · ${agent.model.variant}` : ''}`;
  return (
    <article className="min-w-0 rounded-md border border-border bg-[var(--surface-elevated)] px-2.5 py-2" data-workspace-agent-kind={agent.kind}>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Icon name={agent.kind === 'team-lead' ? 'team' : 'ai-agent'} className="size-3.5 text-[var(--primary-base)]" aria-hidden="true" />
        <span dir="auto" className="min-w-0 flex-1 truncate typography-ui font-semibold text-foreground">{agent.name}</span>
        <StatusPill labelKey={workspaceActorKindKey(agent.kind)} />
        <StatusPill
          labelKey={workspaceActorStatusKey(agent.status)}
          tone={agent.status === 'completed' ? 'success' : agent.status === 'failed' ? 'error' : 'muted'}
        />
      </div>
      <dl className="mt-1 grid gap-x-3 gap-y-1 typography-micro sm:grid-cols-2">
        <div className="flex min-w-0 gap-1">
          <dt className="shrink-0 text-muted-foreground">{t('workspace.agents.model')}</dt>
          <dd className="min-w-0 truncate text-foreground">{model ?? t('workspace.agents.noModel')}</dd>
        </div>
        <div className="flex min-w-0 gap-1">
          <dt className="shrink-0 text-muted-foreground">{t('workspace.agents.task')}</dt>
          <dd className="min-w-0 truncate text-foreground">{agent.taskId ?? t('workspace.common.none')}</dd>
        </div>
        <div className="flex min-w-0 gap-1">
          <dt className="shrink-0 text-muted-foreground">{t('workspace.agents.snapshot')}</dt>
          <dd className="min-w-0 truncate text-foreground">{agent.definitionSnapshotId ?? t('workspace.common.none')}</dd>
        </div>
        <div className="flex min-w-0 items-center gap-1">
          <dt className="shrink-0 text-muted-foreground">{t('workspace.agents.session')}</dt>
          <dd className="min-w-0 truncate">
            <SessionLink sessionId={agent.sessionId} onOpen={onOpen} />
          </dd>
        </div>
      </dl>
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
