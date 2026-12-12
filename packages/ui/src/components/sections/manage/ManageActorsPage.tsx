import React from 'react';

import { Button } from '@/components/ui/button';
import { useI18n, type I18nKey } from '@/lib/i18n';
import { useSettingsDirectory } from '@/hooks/useSettingsDirectory';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { SettingsSection } from '@/components/sections/shared/SettingsSection';
import {
  AgentWorkspaceUsageError,
  listWorkspaceUsage,
  type WorkspaceUsageList,
  type WorkspaceUsageSnapshot,
} from '@/lib/agent-workspace/agentWorkspaceUsage';
import { fetchWorkspaceRunView } from '@/lib/workspace/workspaceRunApi';
import type { WorkspaceRunViewDoc } from '@/lib/workspace/workspaceRunView';
import type { WorkspaceActorKind } from '@/lib/agentWorkspaceContracts';
import {
  ManageBadge,
  ManageCode,
  ManageDetail,
  ManageEmpty,
  ManageErrorBox,
  ManageLoading,
} from './manageUi';
import {
  formatManageTimestamp,
  toManageError,
  type ManageErrorState,
} from './manageModel';

interface RunActors {
  snapshot: WorkspaceUsageSnapshot;
  view: WorkspaceRunViewDoc | null;
  error: string | null;
}

interface ManageActorsPageProps {
  loadUsage?: () => Promise<WorkspaceUsageList>;
  loadView?: (teamRunId: string) => Promise<WorkspaceRunViewDoc>;
  directory?: string | null;
  runLimit?: number;
}

const DEFAULT_RUN_LIMIT = 5;

const actorKindKey = (kind: WorkspaceActorKind): I18nKey => {
  const map = {
    'team-lead': 'workspace.actor.kind.teamLead',
    'ai-hr': 'workspace.actor.kind.aiHr',
    'specialist': 'workspace.actor.kind.specialist',
    'qa-review': 'workspace.actor.kind.qaReview',
    'controller': 'workspace.actor.kind.controller',
    'factory': 'workspace.actor.kind.factory',
    'watcher': 'workspace.actor.kind.watcher',
  } satisfies Record<WorkspaceActorKind, I18nKey>;
  return map[kind];
};

const actorStatusKey = (status: string): I18nKey => {
  if (status === 'idle') return 'workspace.actor.status.idle';
  if (status === 'running') return 'workspace.actor.status.running';
  if (status === 'waiting') return 'workspace.actor.status.waiting';
  if (status === 'completed') return 'workspace.actor.status.completed';
  if (status === 'failed') return 'workspace.actor.status.failed';
  if (status === 'cancelled') return 'workspace.actor.status.cancelled';
  return 'workspace.actor.status.idle';
};

const runStatusKey = (status: string): I18nKey => {
  if (status === 'planning') return 'workspace.status.run.planning';
  if (status === 'running') return 'workspace.status.run.running';
  if (status === 'paused') return 'workspace.status.run.paused';
  if (status === 'blocked') return 'workspace.status.run.blocked';
  if (status === 'completed') return 'workspace.status.run.completed';
  if (status === 'failed') return 'workspace.status.run.failed';
  if (status === 'cancelled') return 'workspace.status.run.cancelled';
  return 'workspace.status.run.running';
};

export const ManageActorsPage: React.FC<ManageActorsPageProps> = ({
  loadUsage: injectedLoadUsage,
  loadView: injectedLoadView,
  directory: injectedDirectory,
  runLimit = DEFAULT_RUN_LIMIT,
}) => {
  const { t } = useI18n();
  const settingsDirectory = useSettingsDirectory();
  const directory = injectedDirectory === undefined ? settingsDirectory : injectedDirectory;
  const loadUsage = React.useMemo(
    () => injectedLoadUsage ?? (() => listWorkspaceUsage()),
    [injectedLoadUsage],
  );
  const loadView = React.useMemo(
    () => injectedLoadView ?? ((teamRunId: string) => fetchWorkspaceRunView(teamRunId, directory ?? '', null)),
    [injectedLoadView, directory],
  );

  const [runs, setRuns] = React.useState<RunActors[]>([]);
  const [status, setStatus] = React.useState<'loading' | 'ready' | 'unavailable' | 'failed'>('loading');
  const [error, setError] = React.useState<ManageErrorState | null>(null);

  const reload = React.useCallback(async () => {
    setStatus('loading');
    setError(null);
    try {
      const usage = await loadUsage();
      const selected = usage.runs.slice(0, Math.max(1, runLimit));
      if (selected.length === 0) {
        setRuns([]);
        setStatus('ready');
        return;
      }
      const loaded = await Promise.all(selected.map(async (snapshot): Promise<RunActors> => {
        try {
          const view = await loadView(snapshot.teamRunId);
          return { snapshot, view, error: null };
        } catch (caught) {
          return { snapshot, view: null, error: caught instanceof Error ? caught.message : String(caught) };
        }
      }));
      setRuns(loaded);
      setStatus('ready');
    } catch (caught) {
      if (caught instanceof AgentWorkspaceUsageError && caught.status === 404) {
        setRuns([]);
        setStatus('unavailable');
        return;
      }
      setStatus('failed');
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    }
  }, [loadUsage, loadView, runLimit]);

  React.useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <SettingsPageLayout
      title={t('settings.page.manageActors.title')}
      description={t('settings.page.manageActors.description')}
      headerEnd={(
        <Button size="xs" variant="ghost" className="!font-normal" onClick={() => void reload()}>
          {t('settings.skills.catalog.page.actions.refreshTitle')}
        </Button>
      )}
    >
      {status === 'loading' ? <ManageLoading /> : null}
      {status === 'failed' && error ? <ManageErrorBox error={error} onRetry={() => void reload()} /> : null}
      {status === 'unavailable' ? (
        <div data-settings-item="manage.actors">
          <SettingsSection divider={false} title={t('settings.manage.actors.unavailable.title')}>
            <p className="typography-meta text-muted-foreground">{t('settings.manage.actors.unavailable.description')}</p>
          </SettingsSection>
        </div>
      ) : null}
      {status === 'ready' ? (
        <div data-settings-item="manage.actors">
          {directory === null ? (
            <p className="mb-3 typography-meta text-muted-foreground" data-manage-actors-directory="missing">
              {t('settings.manage.common.requiresDirectory')}
            </p>
          ) : null}
          {runs.length === 0 ? (
            <SettingsSection divider={false} title={t('settings.manage.actors.runs')}>
              <ManageEmpty title={t('settings.manage.actors.empty')} />
              {directory === null ? (
                <p className="mt-2 typography-meta text-muted-foreground">{t('settings.manage.common.requiresDirectory')}</p>
              ) : null}
            </SettingsSection>
          ) : (
            <div className="space-y-6" data-manage-actors="true">
            {runs.map(({ snapshot, view, error: runError }) => (
              <SettingsSection
                key={snapshot.teamRunId}
                divider={false}
                title={snapshot.teamName}
                titleAccessory={(
                  <span className="flex items-center gap-1.5">
                    <ManageBadge>{view ? t(runStatusKey(view.run.status)) : snapshot.runtimeStatus}</ManageBadge>
                    {snapshot.status === 'exceeded' ? (
                      <ManageBadge>{t('usageStats.workspace.statusExceeded')}</ManageBadge>
                    ) : null}
                  </span>
                )}
                description={(
                  <span className="flex flex-wrap items-center gap-2">
                    <ManageCode value={snapshot.teamRunId} />
                    <span className="typography-micro text-muted-foreground">{formatManageTimestamp(snapshot.generatedAt)}</span>
                  </span>
                )}
              >
                {runError && view === null ? (
                  <p className="typography-meta text-[var(--status-warning)]" data-manage-actors-error={runError}>
                    {t('settings.manage.actors.noView')}: {runError}
                  </p>
                ) : view ? (
                  <div className="space-y-4" data-manage-actors-run={snapshot.teamRunId}>
                    <div>
                      <div className="mb-2 typography-ui-label text-foreground">{t('settings.manage.actors.actors')}</div>
                      {view.actors.length === 0 ? (
                        <p className="typography-meta text-muted-foreground">{t('settings.manage.actors.noActors')}</p>
                      ) : (
                        <div className="space-y-1">
                          {view.actors.map((actor) => (
                            <div key={actor.actorId} className="flex min-w-0 flex-wrap items-center gap-2 rounded-md px-2 py-1" data-manage-actor={actor.actorId}>
                              <span className="typography-ui-label min-w-0 flex-1 truncate text-foreground">{actor.name}</span>
                              <ManageBadge>{t(actorKindKey(actor.kind))}</ManageBadge>
                              <span className="typography-micro text-muted-foreground">{t(actorStatusKey(actor.status))}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                    <div data-manage-watcher={view.watcher === null ? 'missing' : 'present'}>
                      <div className="mb-2 typography-ui-label text-foreground">{t('settings.manage.actors.watcher')}</div>
                      {view.watcher === null ? (
                        <p className="typography-meta text-muted-foreground">
                          {t('settings.manage.actors.noWatcher')}
                          {view.unavailable.watcher ? ` · ${view.unavailable.watcher}` : ''}
                        </p>
                      ) : (
                        <div className="grid gap-3 @xl:grid-cols-2">
                          <ManageDetail label={t('settings.manage.actors.state')}>
                            {t(view.watcher.paused ? 'settings.manage.actors.paused' : 'settings.manage.actors.active')}
                          </ManageDetail>
                          <ManageDetail label={t('settings.manage.actors.runtimeStatus')}>
                            {view.watcher.runtimeStatus ?? '—'}
                          </ManageDetail>
                          <ManageDetail label={t('settings.manage.actors.stuck')}>
                            {view.watcher.stuckTaskIds?.length ?? 0}
                          </ManageDetail>
                          <ManageDetail label={t('settings.manage.actors.failed')}>
                            {view.watcher.failedTaskIds?.length ?? 0}
                          </ManageDetail>
                          <ManageDetail label={t('settings.manage.actors.retried')}>
                            {view.watcher.retriedTaskIds?.length ?? 0}
                          </ManageDetail>
                          <ManageDetail label={t('settings.agents.library.label.capturedAt')}>
                            {formatManageTimestamp(view.watcher.at ?? null)}
                          </ManageDetail>
                        </div>
                      )}
                      {view.watcher?.error ? (
                        <p className="mt-2 typography-meta text-[var(--status-error)]">{view.watcher.error.message}</p>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </SettingsSection>
            ))}
            </div>
          )}
        </div>
      ) : null}
    </SettingsPageLayout>
  );
};
