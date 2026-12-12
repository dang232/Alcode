import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { ModelSelector } from '@/components/sections/agents/ModelSelector';
import { cn } from '@/lib/utils';
import type { AgentWorkspaceComposer } from './useAgentWorkspaceComposer';

/**
 * Agent Workspace controls above the editor inside the composer box. The
 * editor itself is the goal input; this strip carries the mode, the team
 * summary and the Start action. Advanced team/model/workflow information is
 * collapsed by default so the default path is only a goal and Start.
 */
export function AgentWorkspaceComposerStrip({
  workspace,
  className,
}: {
  workspace: AgentWorkspaceComposer;
  className?: string;
}): React.ReactNode {
  const { t } = useI18n();
  const advancedId = React.useId();
  const selectedTeam = workspace.teamId === null
    ? null
    : workspace.teams.find((team) => team.id === workspace.teamId) ?? null;
  const summary = selectedTeam
    ? t('chat.agentWorkspace.strip.summaryTeam', { team: selectedTeam.displayName ?? selectedTeam.name })
    : t('chat.agentWorkspace.strip.summaryAuto');
  const modelSlash = workspace.model.indexOf('/');
  const overrideProviderId = modelSlash <= 0 ? '' : workspace.model.slice(0, modelSlash);
  const overrideModelId = modelSlash <= 0 ? '' : workspace.model.slice(modelSlash + 1);

  return (
    <div
      className={cn('relative z-10 flex flex-col gap-1.5 px-3 pt-2.5', className)}
      data-agent-workspace="true"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-border bg-[var(--surface-elevated)] px-2 typography-micro font-semibold text-foreground">
          <Icon name="team" className="size-3.5 text-[var(--primary-base)]" aria-hidden="true" />
          {t('chat.agentWorkspace.strip.title')}
        </span>
        <span className="min-w-0 truncate typography-micro text-muted-foreground">{summary}</span>
        <span className="flex-1" />
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={workspace.toggleAdvanced}
          aria-expanded={workspace.advancedOpen}
          aria-controls={advancedId}
        >
          <Icon name={workspace.advancedOpen ? 'arrow-up-s' : 'arrow-down-s'} className="size-3.5" aria-hidden="true" />
          {workspace.advancedOpen ? t('chat.agentWorkspace.advanced.hide') : t('chat.agentWorkspace.advanced.show')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6"
          onClick={workspace.exit}
          aria-label={t('chat.agentWorkspace.strip.exit')}
          title={t('chat.agentWorkspace.strip.exit')}
        >
          <Icon name="close" className="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      {workspace.advancedOpen ? (
        <div
          id={advancedId}
          data-agent-workspace-advanced="true"
          className="flex flex-col gap-2.5 rounded-lg border border-border bg-[var(--surface-elevated)] p-2.5"
        >
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 typography-micro font-semibold text-foreground">
              {t('chat.agentWorkspace.advanced.teamTitle')}
            </legend>
            <label className="flex cursor-pointer items-start gap-2 typography-micro">
              <input
                type="radio"
                name={advancedId}
                className="mt-0.5 size-3.5 accent-[var(--primary-base)]"
                checked={workspace.teamId === null}
                onChange={() => workspace.setTeamId(null)}
              />
              <span className="flex flex-col">
                <span className="text-foreground">{t('chat.agentWorkspace.advanced.teamAuto')}</span>
                <span className="text-muted-foreground">{t('chat.agentWorkspace.advanced.teamAutoHint')}</span>
              </span>
            </label>
            {workspace.teams.map((team) => (
              <label key={team.id} className="flex cursor-pointer items-start gap-2 typography-micro">
                <input
                  type="radio"
                  name={advancedId}
                  className="mt-0.5 size-3.5 accent-[var(--primary-base)]"
                  checked={workspace.teamId === team.id}
                  onChange={() => workspace.setTeamId(team.id)}
                />
                <span className="text-foreground">{team.displayName ?? team.name}</span>
              </label>
            ))}
            {workspace.teamsStatus === 'loading' ? (
              <span className="typography-micro text-muted-foreground">{t('chat.agentWorkspace.advanced.teamsLoading')}</span>
            ) : null}
            {workspace.teamsStatus === 'failed' ? (
              <span className="typography-micro text-[var(--status-warning)]">{t('chat.agentWorkspace.advanced.teamsFailed')}</span>
            ) : null}
          </fieldset>

          <dl className="grid gap-x-3 gap-y-1.5 sm:grid-cols-2">
            <div className="flex flex-col">
              <dt className="typography-micro font-semibold text-foreground">{t('chat.agentWorkspace.advanced.modelTitle')}</dt>
              {workspace.model === '' ? (
                <dd className="typography-micro text-muted-foreground">{t('chat.agentWorkspace.advanced.modelAuto')}</dd>
              ) : null}
              <dd>
                <ModelSelector
                  providerId={overrideProviderId}
                  modelId={overrideModelId}
                  onChange={(providerId, modelId) => workspace.setModel(providerId !== '' && modelId !== '' ? `${providerId}/${modelId}` : '')}
                  dropdownPortalToBody
                />
              </dd>
              <dd className="typography-micro text-muted-foreground/80">{t('chat.agentWorkspace.advanced.modelHint')}</dd>
            </div>
            <div className="flex flex-col">
              <dt className="typography-micro font-semibold text-foreground">{t('chat.agentWorkspace.advanced.workflowTitle')}</dt>
              <dd className="typography-micro text-muted-foreground">{t('chat.agentWorkspace.advanced.workflowAuto')}</dd>
              <dd className="typography-micro text-muted-foreground/80">{t('chat.agentWorkspace.advanced.workflowHint')}</dd>
            </div>
          </dl>
        </div>
      ) : null}

      <div className="flex items-center justify-end gap-1.5">
        <Button
          type="button"
          size="sm"
          onClick={() => { void workspace.launch(); }}
          disabled={!workspace.canStart}
        >
          <Icon name="play" className="size-3.5" aria-hidden="true" />
          {workspace.isLaunching
            ? t('chat.agentWorkspace.starting')
            : t('chat.agentWorkspace.start')}
        </Button>
      </div>
    </div>
  );
}
