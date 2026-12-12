import React from 'react';

import { Button } from '@/components/ui/button';
import { SettingsSection } from '@/components/sections/shared/SettingsSection';
import { useI18n } from '@/lib/i18n';
import {
  AgentWorkspaceUsageError,
  listWorkspaceUsage,
  type WorkspaceUsageAgent,
  type WorkspaceUsageList,
  type WorkspaceUsageSnapshot,
} from '@/lib/agent-workspace/agentWorkspaceUsage';
import { cn } from '@/lib/utils';

/**
 * Settings → Usage → Workspace runs. The section reads the same run snapshot
 * the workspace surfaces use (`/api/agent-workspace/usage`); an unmounted route
 * is reported as unavailable, never as a zeroed report. Rendered values carry
 * `data-*` machine markers so tests compare the run record, not copy.
 */

export type WorkspaceUsageLoad =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'error'; message: string }
  | { state: 'loaded'; payload: WorkspaceUsageList };

const workspaceUsageState = (error: Error): WorkspaceUsageLoad => {
  if (error instanceof AgentWorkspaceUsageError && error.status === 404) {
    return { state: 'unavailable' };
  }
  return { state: 'error', message: error.message };
};

const formatTokens = (value: number): string => new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
}).format(value);

const formatCost = (value: number): string => new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 4,
}).format(value);

const formatDuration = (ms: number): string => {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
};

const fill = (template: string, values: Record<string, string>): string => template.replace(
  /\{([a-zA-Z0-9]+)\}/g,
  (match, key: string) => values[key] ?? match,
);

function AgentRow({
  agent,
  unpricedLabel,
}: {
  agent: WorkspaceUsageAgent;
  unpricedLabel: string;
}): React.ReactNode {
  return (
    <li
      className="flex min-w-0 flex-col gap-1 py-1.5"
      data-agent={agent.key}
      data-agent-tokens={agent.tokens.total}
      data-agent-cost={agent.costUsd}
      data-agent-unpriced={agent.unpriced ? 'true' : 'false'}
      data-agent-kind={agent.kind}
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate typography-ui-label text-foreground">{agent.name}</span>
        <span className="shrink-0 typography-micro text-muted-foreground">{agent.role}</span>
        <span className="shrink-0 typography-micro tabular-nums text-foreground">
          {formatTokens(agent.tokens.total)} · {formatCost(agent.costUsd)}
        </span>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 typography-micro text-muted-foreground">
        <span data-agent-turns={agent.turns}>{agent.turns} turns</span>
        <span data-agent-tools={agent.toolCalls}>{agent.toolCalls} tools</span>
        <span data-agent-retries={agent.retries}>{agent.retries} retries</span>
        <span data-agent-elapsed={agent.elapsedMs}>{formatDuration(agent.elapsedMs)}</span>
        {agent.unpriced ? (
          <span
            className="text-[var(--status-warning)]"
            data-agent-pricing="unpriced"
            data-agent-unpriced-tokens={agent.unpricedTokens}
          >
            {fill(unpricedLabel, {
              count: String(agent.unpricedSessions),
              tokens: formatTokens(agent.unpricedTokens),
            })}
          </span>
        ) : null}
      </div>
    </li>
  );
}

export function WorkspaceRunCard({ snapshot }: { snapshot: WorkspaceUsageSnapshot }): React.ReactNode {
  const { t } = useI18n();
  const exceeded = snapshot.status === 'exceeded';
  return (
    <article
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border/60 bg-[var(--surface-elevated)] px-3 py-2.5"
      data-testid={`workspace-run-${snapshot.teamRunId}`}
      data-team-run-id={snapshot.teamRunId}
      data-status={snapshot.status}
      data-runtime-status={snapshot.runtimeStatus}
      data-cap-reason={snapshot.reason ?? ''}
      data-total-tokens={snapshot.totals.tokens.total}
      data-total-cost={snapshot.totals.costUsd}
      data-cost-status={snapshot.totals.costStatus}
      data-unpriced-tokens={snapshot.totals.unpricedTokens}
      data-sessions={snapshot.totals.sessions}
      data-agents={snapshot.totals.agents}
      data-retries={snapshot.totals.retries}
      data-worktrees={snapshot.totals.worktrees}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="min-w-0 flex-1 truncate typography-ui-label font-semibold text-foreground">{snapshot.teamName}</span>
        <span
          className={cn(
            'shrink-0 rounded-full px-2 py-0.5 typography-micro',
            exceeded
              ? 'bg-[var(--status-warning-background)] text-[var(--status-warning)]'
              : 'bg-[var(--surface-subtle)] text-muted-foreground',
          )}
          data-status-label={snapshot.status}
        >
          {t(exceeded ? 'usageStats.workspace.statusExceeded' : 'usageStats.workspace.statusOk')}
        </span>
        <span className="w-full break-all font-mono typography-micro text-muted-foreground">{snapshot.teamRunId}</span>
      </div>

      {exceeded && snapshot.reason ? (
        <p
          className="rounded-md bg-[var(--status-warning-background)] px-2.5 py-1.5 typography-micro text-[var(--status-warning)]"
          role="status"
          data-visible-reason="true"
        >
          {t('usageStats.workspace.reason')}: {snapshot.reason}
        </p>
      ) : null}

      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-4">
        <div className="min-w-0">
          <dt className="typography-micro text-muted-foreground">{t('usageStats.metric.tokens')}</dt>
          <dd className="typography-ui-label tabular-nums text-foreground">{formatTokens(snapshot.totals.tokens.total)}</dd>
        </div>
        <div className="min-w-0">
          <dt className="typography-micro text-muted-foreground">{t('usageStats.metric.cost')}</dt>
          <dd className="typography-ui-label tabular-nums text-foreground">{formatCost(snapshot.totals.costUsd)}</dd>
        </div>
        <div className="min-w-0">
          <dt className="typography-micro text-muted-foreground">{t('usageStats.workspace.sessions')}</dt>
          <dd className="typography-ui-label tabular-nums text-foreground">{snapshot.totals.sessions}</dd>
        </div>
        <div className="min-w-0">
          <dt className="typography-micro text-muted-foreground">{t('usageStats.workspace.retries')}</dt>
          <dd className="typography-ui-label tabular-nums text-foreground">{snapshot.totals.retries}</dd>
        </div>
      </dl>

      {snapshot.totals.unpricedTokens > 0 ? (
        <p className="typography-micro text-[var(--status-warning)]" data-totals-pricing="unpriced">
          {fill(t('usageStats.workspace.unpriced'), {
            count: String(snapshot.totals.unpricedSessions),
            tokens: formatTokens(snapshot.totals.unpricedTokens),
          })}
        </p>
      ) : null}

      <ul className="flex flex-col divide-y divide-[var(--surface-subtle)]">
        {snapshot.agents.map((agent) => (
          <AgentRow
            key={agent.key}
            agent={agent}
            unpricedLabel={t('usageStats.workspace.unpriced')}
          />
        ))}
      </ul>
    </article>
  );
}

export function WorkspaceUsageSectionView({
  load,
  onRetry,
}: {
  load: WorkspaceUsageLoad;
  onRetry: () => void;
}): React.ReactNode {
  const { t } = useI18n();
  if (load.state === 'loading') {
    return (
      <SettingsSection title={t('usageStats.workspace.title')} settingsItem="usage.workspace-usage">
        <div data-testid="workspace-usage" data-state="loading">
          <p className="typography-micro text-muted-foreground">{t('usageStats.loading')}</p>
        </div>
      </SettingsSection>
    );
  }
  if (load.state === 'unavailable' || load.state === 'error') {
    return (
      <SettingsSection
        title={t('usageStats.workspace.title')}
        settingsItem="usage.workspace-usage"
        headerAction={(
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('usageStats.error.retry')}
          </Button>
        )}
      >
        <div
          data-testid="workspace-usage"
          data-state={load.state}
          data-error={load.state === 'error' ? load.message : undefined}
        >
          <p className="typography-micro text-muted-foreground">
            {load.state === 'unavailable'
              ? t('usageStats.workspace.unavailable')
              : load.message}
          </p>
        </div>
      </SettingsSection>
    );
  }
  const { payload } = load;
  if (payload.runs.length === 0) {
    return (
      <SettingsSection title={t('usageStats.workspace.title')} settingsItem="usage.workspace-usage">
        <div data-testid="workspace-usage" data-state="empty">
          <p className="typography-micro text-muted-foreground">{t('usageStats.workspace.empty')}</p>
        </div>
      </SettingsSection>
    );
  }
  return (
    <SettingsSection
      title={t('usageStats.workspace.title')}
      description={t('usageStats.workspace.description')}
      settingsItem="usage.workspace-usage"
      contentClassName="space-y-2"
    >
      <div data-testid="workspace-usage" data-state="populated" data-run-count={payload.runs.length}>
        {payload.runs.map((snapshot) => (
          <WorkspaceRunCard key={snapshot.teamRunId} snapshot={snapshot} />
        ))}
        {payload.errors.length > 0 ? (
          <p className="typography-micro text-muted-foreground" data-run-errors={payload.errors.length}>
            {payload.errors.map((entry) => entry.message).join(' · ')}
          </p>
        ) : null}
      </div>
    </SettingsSection>
  );
}

const defaultLoadUsage = (): Promise<WorkspaceUsageList> => listWorkspaceUsage();

export const WorkspaceUsageSection: React.FC<{
  loadUsage?: () => Promise<WorkspaceUsageList>;
}> = ({ loadUsage = defaultLoadUsage }) => {
  const [load, setLoad] = React.useState<WorkspaceUsageLoad>({ state: 'loading' });
  const [refreshing, setRefreshing] = React.useState(false);

  const refresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      setLoad({ state: 'loaded', payload: await loadUsage() });
    } catch (error) {
      setLoad(workspaceUsageState(error instanceof Error ? error : new Error(String(error))));
    } finally {
      setRefreshing(false);
    }
  }, [loadUsage]);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const payload = await loadUsage();
        if (!cancelled) setLoad({ state: 'loaded', payload });
      } catch (error) {
        if (!cancelled) setLoad(workspaceUsageState(error instanceof Error ? error : new Error(String(error))));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadUsage]);

  return (
    <div data-refreshing={refreshing ? 'true' : 'false'}>
      <WorkspaceUsageSectionView load={load} onRetry={() => void refresh()} />
    </div>
  );
};
