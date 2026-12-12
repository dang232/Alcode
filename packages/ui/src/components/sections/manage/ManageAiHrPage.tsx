import React from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useI18n } from '@/lib/i18n';
import { useSettingsDirectory } from '@/hooks/useSettingsDirectory';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import {
  SettingsSection,
  SettingsStackedField,
  SettingsFieldRow,
  SettingsChipGroup,
} from '@/components/sections/shared/SettingsSection';
import { agentLibraryClient, type AgentLibraryClient, type AgentLibraryDefinition } from '@/lib/agentLibrary';
import {
  agentLifecycleClient,
  type AgentLifecycleAudit,
  type AgentLifecycleCaps,
  type AgentLifecycleClient,
  type AgentLifecycleObservation,
} from '@/lib/agent-workspace/agentHrLifecycle';
import { cn } from '@/lib/utils';
import {
  ManageBadge,
  ManageCode,
  ManageDetail,
  ManageEmpty,
  ManageErrorBox,
  ManageHint,
  ManageLoading,
} from './manageUi';
import {
  formatManageTimestamp,
  splitList,
  toManageError,
  type ManageErrorState,
} from './manageModel';

type LibraryReader = Pick<AgentLibraryClient, 'listDefinitions'>;
type FormMode = 'view' | 'create' | 'improve';
type BusyAction = 'create' | 'improve' | 'rollback' | 'retire' | null;

interface CreateDraft {
  agentName: string;
  displayName: string;
  instructions: string;
  model: string;
  tags: string;
  domains: string;
}

interface ImproveDraft {
  displayName: string;
  description: string;
  tags: string;
  domains: string;
}

const emptyCreate = (): CreateDraft => ({
  agentName: '',
  displayName: '',
  instructions: '',
  model: '',
  tags: '',
  domains: '',
});

const scopeKey = (scope: AgentLibraryDefinition['scope']): 'settings.agents.library.scope.builtin'
  | 'settings.agents.library.scope.organization'
  | 'settings.agents.library.scope.personal'
  | 'settings.agents.library.scope.project' => `settings.agents.library.scope.${scope}`;

const lifecycleKey = (lifecycle: AgentLibraryDefinition['lifecycle']): 'settings.agents.library.lifecycle.draft'
  | 'settings.agents.library.lifecycle.active'
  | 'settings.agents.library.lifecycle.disabled'
  | 'settings.agents.library.lifecycle.archived' => `settings.agents.library.lifecycle.${lifecycle}`;

interface ManageAiHrPageProps {
  client?: AgentLifecycleClient;
  library?: LibraryReader;
  directory?: string | null;
  sessionId?: string | null;
}

export const ManageAiHrPage: React.FC<ManageAiHrPageProps> = ({
  client: injectedClient,
  library: injectedLibrary,
  directory: injectedDirectory,
  sessionId: injectedSessionId,
}) => {
  const { t } = useI18n();
  const settingsDirectory = useSettingsDirectory();
  const directory = injectedDirectory === undefined ? settingsDirectory : injectedDirectory;
  const activeSessionId = useSessionUIStore((state) => state.currentSessionId);
  const sessionId = injectedSessionId === undefined ? activeSessionId : injectedSessionId;
  const client = injectedClient ?? agentLifecycleClient;
  const library = injectedLibrary ?? agentLibraryClient;

  const [definitions, setDefinitions] = React.useState<AgentLibraryDefinition[]>([]);
  const [caps, setCaps] = React.useState<AgentLifecycleCaps | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const selectedIdRef = React.useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [observation, setObservation] = React.useState<AgentLifecycleObservation | null>(null);
  const [audits, setAudits] = React.useState<AgentLifecycleAudit[]>([]);
  const [auditTotal, setAuditTotal] = React.useState(0);
  const [status, setStatus] = React.useState<'loading' | 'ready' | 'failed'>('loading');
  const [error, setError] = React.useState<ManageErrorState | null>(null);
  const [mode, setMode] = React.useState<FormMode>('view');
  const [createDraft, setCreateDraft] = React.useState<CreateDraft>(emptyCreate);
  const [improveDraft, setImproveDraft] = React.useState<ImproveDraft | null>(null);
  const [busy, setBusy] = React.useState<BusyAction>(null);
  const [retireMode, setRetireMode] = React.useState<'archive' | 'disable'>('archive');
  const [confirmRetire, setConfirmRetire] = React.useState(false);
  const [createOutcome, setCreateOutcome] = React.useState<'saved' | 'draft' | 'reused' | null>(null);

  const selected = definitions.find((definition) => definition.id === selectedId) ?? null;

  const loadObservation = React.useCallback(async (definitionId: string) => {
    try {
      const [nextObservation, nextAudit] = await Promise.all([
        client.observe(definitionId, { directory }),
        client.audit({ directory, definitionId, limit: 25 }),
      ]);
      setObservation(nextObservation);
      setAudits(nextAudit.audits);
      setAuditTotal(nextAudit.total);
      setError(null);
    } catch (caught) {
      setObservation(null);
      setAudits([]);
      setAuditTotal(0);
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    }
  }, [client, directory]);

  const selectDefinition = React.useCallback(async (definition: AgentLibraryDefinition) => {
    setSelectedId(definition.id);
    setMode('view');
    setImproveDraft(null);
    setConfirmRetire(false);
    await loadObservation(definition.id);
  }, [loadObservation]);

  const reload = React.useCallback(async (preferredId?: string | null) => {
    setStatus('loading');
    setError(null);
    try {
      const [nextDefinitions, nextCaps] = await Promise.all([
        library.listDefinitions({ directory }),
        client.caps({ directory }),
      ]);
      setDefinitions(nextDefinitions);
      setCaps(nextCaps);
      setStatus('ready');
      const wanted = preferredId ?? selectedIdRef.current;
      const preferred = nextDefinitions.find((definition) => definition.id === wanted) ?? nextDefinitions[0] ?? null;
      if (preferred) {
        await selectDefinition(preferred);
      } else {
        setSelectedId(null);
        setObservation(null);
        setAudits([]);
        setAuditTotal(0);
      }
    } catch (caught) {
      setStatus('failed');
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    }
  }, [client, directory, library, selectDefinition]);

  React.useEffect(() => {
    void reload();
  }, [reload]);

  const requiresSession = sessionId === null || sessionId.length === 0;
  const requiresDirectory = directory === null || directory.length === 0;

  const startCreate = () => {
    setMode('create');
    setError(null);
    setCreateOutcome(null);
    setCreateDraft(emptyCreate());
  };

  const startImprove = () => {
    if (!observation) return;
    setMode('improve');
    setError(null);
    setConfirmRetire(false);
    setImproveDraft({
      displayName: observation.definition.displayName,
      description: observation.definition.description ?? '',
      tags: observation.definition.tags.join(', '),
      domains: observation.definition.domains.join(', '),
    });
  };

  const submitCreate = async () => {
    if (busy || requiresSession || requiresDirectory) return;
    if (!createDraft.agentName.trim() || !createDraft.displayName.trim() || !createDraft.instructions.trim() || !createDraft.model.trim()) {
      setError({
        status: null,
        code: 'invalid_agent_lifecycle_request',
        message: t('settings.manage.aiHr.create.required'),
      });
      return;
    }
    setBusy('create');
    setError(null);
    setCreateOutcome(null);
    try {
      const result = await client.create({
        parentSessionID: sessionId,
        proposal: {
          agentName: createDraft.agentName.trim(),
          displayName: createDraft.displayName.trim(),
          instructions: createDraft.instructions.trim(),
          model: createDraft.model.trim(),
          tags: splitList(createDraft.tags),
          domains: splitList(createDraft.domains),
        },
      }, { directory });
      setCreateOutcome(result.outcome);
      setMode('view');
      await reload(result.definition?.id ?? null);
    } catch (caught) {
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    } finally {
      setBusy(null);
    }
  };

  const submitImprove = async () => {
    if (!selected || !improveDraft || busy || requiresSession || requiresDirectory) return;
    setBusy('improve');
    setError(null);
    try {
      const result = await client.improve(selected.id, {
        parentSessionID: sessionId,
        updates: {
          displayName: improveDraft.displayName.trim(),
          description: improveDraft.description.trim(),
          tags: splitList(improveDraft.tags),
          domains: splitList(improveDraft.domains),
        },
      }, { directory });
      setMode('view');
      setImproveDraft(null);
      await reload(result.definition.id);
    } catch (caught) {
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    } finally {
      setBusy(null);
    }
  };

  const rollbackTo = async (snapshotId: string) => {
    if (!selected || busy || requiresSession || requiresDirectory) return;
    setBusy('rollback');
    setError(null);
    try {
      const result = await client.rollback(selected.id, { parentSessionID: sessionId, snapshotId }, { directory });
      await reload(result.definition.id);
    } catch (caught) {
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    } finally {
      setBusy(null);
    }
  };

  const retireSelected = async () => {
    if (!selected || busy || requiresSession || requiresDirectory) return;
    setBusy('retire');
    setError(null);
    try {
      const result = await client.retire(selected.id, { parentSessionID: sessionId, mode: retireMode }, { directory });
      setConfirmRetire(false);
      await reload(result.definition.id);
    } catch (caught) {
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    } finally {
      setBusy(null);
    }
  };

  const sessionNote = requiresSession ? (
    <p className="typography-meta text-muted-foreground" data-manage-hr-session="missing">
      {t('settings.manage.aiHr.requiresSession')}
    </p>
  ) : null;
  const directoryNote = requiresDirectory ? (
    <p className="typography-meta text-muted-foreground" data-manage-hr-directory="missing">
      {t('settings.manage.common.requiresDirectory')}
    </p>
  ) : null;

  const createForm = mode === 'create' ? (
    <SettingsSection
      divider={false}
      title={t('settings.manage.aiHr.create.title')}
      description={t('settings.manage.aiHr.create.note')}
    >
      <div className="space-y-4">
        <SettingsFieldRow label={t('settings.manage.aiHr.field.agentName')}>
          <Input
            value={createDraft.agentName}
            onChange={(event) => setCreateDraft({ ...createDraft, agentName: event.target.value.trim().toLowerCase() })}
            aria-label={t('settings.manage.aiHr.field.agentName')}
            className="h-8 w-56"
          />
        </SettingsFieldRow>
        <SettingsFieldRow label={t('settings.agents.library.label.displayName')}>
          <Input
            value={createDraft.displayName}
            onChange={(event) => setCreateDraft({ ...createDraft, displayName: event.target.value })}
            aria-label={t('settings.agents.library.label.displayName')}
            className="h-8 w-56"
          />
        </SettingsFieldRow>
        <SettingsFieldRow label={t('settings.agents.library.label.model')}>
          <Input
            value={createDraft.model}
            onChange={(event) => setCreateDraft({ ...createDraft, model: event.target.value })}
            placeholder="provider/model"
            aria-label={t('settings.agents.library.label.model')}
            className="h-8 w-56"
          />
        </SettingsFieldRow>
        <SettingsStackedField
          label={t('settings.manage.field.instructions')}
          controlClassName="w-full max-w-none"
        >
          <Textarea
            value={createDraft.instructions}
            onChange={(event) => setCreateDraft({ ...createDraft, instructions: event.target.value })}
            rows={6}
            aria-label={t('settings.manage.field.instructions')}
            className="min-h-[120px] w-full resize-none bg-transparent"
          />
        </SettingsStackedField>
        <SettingsFieldRow label={t('settings.agents.library.label.tags')}>
          <Input
            value={createDraft.tags}
            onChange={(event) => setCreateDraft({ ...createDraft, tags: event.target.value })}
            aria-label={t('settings.agents.library.label.tags')}
            className="h-8 w-56"
          />
        </SettingsFieldRow>
        <SettingsFieldRow label={t('settings.agents.library.label.domains')}>
          <Input
            value={createDraft.domains}
            onChange={(event) => setCreateDraft({ ...createDraft, domains: event.target.value })}
            aria-label={t('settings.agents.library.label.domains')}
            className="h-8 w-56"
          />
        </SettingsFieldRow>
        {sessionNote}
        {directoryNote}
        {error ? <ManageErrorBox error={error} /> : null}
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            className="!font-normal"
            disabled={busy !== null || requiresSession || requiresDirectory}
            onClick={() => void submitCreate()}
          >
            {busy === 'create' ? t('settings.common.actions.saving') : t('settings.manage.aiHr.create.action')}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="!font-normal"
            disabled={busy !== null}
            onClick={() => {
              setMode('view');
              setError(null);
            }}
          >
            {t('settings.common.actions.cancel')}
          </Button>
        </div>
      </div>
    </SettingsSection>
  ) : null;

  const improveForm = mode === 'improve' && improveDraft ? (
    <SettingsSection
      divider={false}
      title={t('settings.manage.aiHr.section.improve')}
      description={t('settings.manage.common.versionNote')}
    >
      <div className="space-y-4">
        <SettingsFieldRow label={t('settings.agents.library.label.displayName')}>
          <Input
            value={improveDraft.displayName}
            onChange={(event) => setImproveDraft({ ...improveDraft, displayName: event.target.value })}
            aria-label={t('settings.agents.library.label.displayName')}
            className="h-8 w-56"
          />
        </SettingsFieldRow>
        <SettingsStackedField label={t('settings.common.field.description')} controlClassName="w-full max-w-none">
          <Textarea
            value={improveDraft.description}
            onChange={(event) => setImproveDraft({ ...improveDraft, description: event.target.value })}
            rows={2}
            aria-label={t('settings.common.field.description')}
            className="min-h-[60px] w-full resize-none bg-transparent"
          />
        </SettingsStackedField>
        <SettingsFieldRow label={t('settings.agents.library.label.tags')}>
          <Input
            value={improveDraft.tags}
            onChange={(event) => setImproveDraft({ ...improveDraft, tags: event.target.value })}
            aria-label={t('settings.agents.library.label.tags')}
            className="h-8 w-56"
          />
        </SettingsFieldRow>
        <SettingsFieldRow label={t('settings.agents.library.label.domains')}>
          <Input
            value={improveDraft.domains}
            onChange={(event) => setImproveDraft({ ...improveDraft, domains: event.target.value })}
            aria-label={t('settings.agents.library.label.domains')}
            className="h-8 w-56"
          />
        </SettingsFieldRow>
        {sessionNote}
        {directoryNote}
        {error ? <ManageErrorBox error={error} /> : null}
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            className="!font-normal"
            disabled={busy !== null || requiresSession || requiresDirectory}
            onClick={() => void submitImprove()}
          >
            {busy === 'improve' ? t('settings.common.actions.saving') : t('settings.manage.aiHr.improve.action')}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="!font-normal"
            disabled={busy !== null}
            onClick={() => {
              setMode('view');
              setImproveDraft(null);
              setError(null);
            }}
          >
            {t('settings.common.actions.cancel')}
          </Button>
        </div>
      </div>
    </SettingsSection>
  ) : null;

  const detail = mode === 'view' && observation ? (
    <>
      <SettingsSection
        divider={false}
        title={observation.definition.displayName}
        titleAccessory={(
          <span className="flex items-center gap-1.5">
            <ManageBadge>{t(scopeKey(observation.definition.scope))}</ManageBadge>
            <ManageBadge>{t(lifecycleKey(observation.definition.lifecycle))}</ManageBadge>
            <ManageBadge>{t('settings.agents.library.versionValue', { version: observation.definition.definitionVersion })}</ManageBadge>
          </span>
        )}
      >
        {observation.definition.description ? (
          <p className="mb-4 typography-meta text-foreground">{observation.definition.description}</p>
        ) : null}
        {createOutcome ? (
          <p className="mb-4 typography-meta text-[var(--status-success)]" data-manage-hr-outcome={createOutcome}>
            {t(createOutcome === 'saved'
              ? 'settings.manage.aiHr.create.saved'
              : createOutcome === 'draft'
                ? 'settings.manage.aiHr.create.draft'
                : 'settings.manage.aiHr.create.reused')}
          </p>
        ) : null}
        <div className="mb-4 flex flex-wrap gap-2">
          {observation.definition.scope !== 'builtin' && observation.definition.lifecycle !== 'archived' ? (
            <Button size="xs" variant="outline" className="!font-normal" disabled={busy !== null} onClick={startImprove}>
              {t('settings.manage.common.edit')}
            </Button>
          ) : null}
          {observation.definition.lifecycle !== 'archived' ? (
            confirmRetire ? (
              <>
                <Button size="xs" variant="destructive" className="!font-normal" disabled={busy !== null || requiresSession || requiresDirectory} onClick={() => void retireSelected()}>
                  {busy === 'retire' ? t('settings.common.actions.saving') : t('settings.manage.aiHr.retire.action')}
                </Button>
                <Button size="xs" variant="ghost" className="!font-normal" disabled={busy !== null} onClick={() => setConfirmRetire(false)}>
                  {t('settings.common.actions.cancel')}
                </Button>
              </>
            ) : (
              <Button
                size="xs"
                variant="outline"
                className="!font-normal"
                disabled={busy !== null || requiresSession || requiresDirectory || observation.definition.scope === 'builtin'}
                onClick={() => setConfirmRetire(true)}
              >
                {t('settings.manage.aiHr.retire.title')}
              </Button>
            )
          ) : null}
        </div>
        {observation.definition.lifecycle !== 'archived' && confirmRetire ? (
          <SettingsFieldRow label={t('settings.manage.aiHr.retire.mode')}>
            <SettingsChipGroup
              aria-label={t('settings.manage.aiHr.retire.mode')}
              value={retireMode}
              onChange={setRetireMode}
              options={[
                { value: 'archive', label: t('settings.manage.aiHr.retire.archive') },
                { value: 'disable', label: t('settings.manage.aiHr.retire.disable') },
              ]}
            />
          </SettingsFieldRow>
        ) : null}
        {observation.definition.scope === 'builtin' ? (
          <ManageHint>{t('settings.manage.aiHr.builtinReadOnly')}</ManageHint>
        ) : null}
        {sessionNote}
        {directoryNote}
        <div className="mt-4 grid gap-4 @xl:grid-cols-2">
          <ManageDetail label={t('settings.manage.field.name')}>
            <ManageCode value={observation.definition.agentName} />
          </ManageDetail>
          <ManageDetail label={t('settings.agents.library.label.currentSnapshotId')}>
            <ManageCode value={observation.definition.currentSnapshotId} />
          </ManageDetail>
          <ManageDetail label={t('settings.agents.library.label.currentSnapshotHash')}>
            <ManageCode value={observation.definition.currentSnapshotHash} />
          </ManageDetail>
          <ManageDetail label={t('settings.agents.library.label.capturedAt')}>
            {formatManageTimestamp(observation.definition.updatedAt)}
          </ManageDetail>
        </div>
      </SettingsSection>

      <SettingsSection title={t('settings.manage.aiHr.section.caps')}>
        {caps ? (
          <div className="grid gap-4 @xl:grid-cols-3">
            <ManageDetail label={t('settings.manage.aiHr.caps.perRun')}>
              {caps.maxCreationsPerRun}
            </ManageDetail>
            <ManageDetail label={t('settings.manage.aiHr.caps.perWindow')}>
              {caps.maxCreationsPerWindow}
            </ManageDetail>
            <ManageDetail label={t('settings.manage.aiHr.caps.window')}>
              {t('settings.manage.aiHr.caps.windowValue', { hours: Math.round(caps.windowMs / 3_600_000) })}
            </ManageDetail>
          </div>
        ) : null}
      </SettingsSection>

      <SettingsSection title={t('settings.manage.aiHr.section.observation')}>
        <div className="grid gap-4 @xl:grid-cols-2">
          <ManageDetail label={t('settings.manage.aiHr.stat.versions')}>{observation.versions.length}</ManageDetail>
          <ManageDetail label={t('settings.manage.aiHr.stat.evaluations')}>{observation.evaluations.length}</ManageDetail>
          <ManageDetail label={t('settings.manage.aiHr.stat.creationsSaved')}>{observation.usage.creationsSaved}</ManageDetail>
          <ManageDetail label={t('settings.manage.aiHr.stat.drafts')}>{observation.usage.drafts}</ManageDetail>
          <ManageDetail label={t('settings.manage.aiHr.stat.successes')}>{observation.usage.successes}</ManageDetail>
          <ManageDetail label={t('settings.manage.aiHr.stat.failures')}>{observation.usage.failures}</ManageDetail>
        </div>
      </SettingsSection>

      <SettingsSection title={t('settings.manage.aiHr.section.versions')}>
        {observation.versions.length === 0 ? (
          <p className="typography-meta text-muted-foreground">{t('settings.manage.common.noVersions')}</p>
        ) : (
          <div className="space-y-1">
            {observation.versions.map((version) => {
              const current = version.snapshotId === observation.definition.currentSnapshotId;
              return (
                <div key={version.snapshotId} className="flex min-w-0 flex-wrap items-center gap-2 rounded-md px-2 py-1.5">
                  <span className="typography-ui-label text-foreground">
                    {t('settings.agents.library.versionValue', { version: version.definitionVersion })}
                  </span>
                  {current ? <ManageBadge>{t('settings.agents.library.label.current')}</ManageBadge> : null}
                  <span className="typography-micro min-w-0 flex-1 truncate text-muted-foreground">
                    {version.snapshotId} · {formatManageTimestamp(version.capturedAt)}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    className="!font-normal"
                    disabled={current || busy !== null || requiresSession || requiresDirectory || observation.definition.scope === 'builtin'}
                    onClick={() => void rollbackTo(version.snapshotId)}
                  >
                    {busy === 'rollback' ? t('settings.common.actions.saving') : t('settings.manage.aiHr.versions.restore')}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
        {requiresSession ? sessionNote : null}
        {directoryNote}
      </SettingsSection>

      <SettingsSection title={t('settings.manage.aiHr.section.history')}>
        {audits.length === 0 ? (
          <p className="typography-meta text-muted-foreground">{t('settings.manage.aiHr.history.empty')}</p>
        ) : (
          <>
            <p className="mb-2 typography-micro text-muted-foreground">
              {t('settings.manage.aiHr.history.total', { total: auditTotal })}
            </p>
            <div className="space-y-0.5">
              {audits.map((audit) => (
                <div key={audit.auditId} className="flex min-w-0 flex-col gap-0.5 px-2 py-1.5" data-manage-hr-audit={audit.event}>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ManageBadge>{audit.event}</ManageBadge>
                    <span className="typography-micro truncate text-muted-foreground">{audit.status}</span>
                    <span className="typography-micro shrink-0 text-muted-foreground">{formatManageTimestamp(audit.at)}</span>
                  </span>
                  {audit.reason || audit.message ? (
                    <span className="typography-micro break-words text-muted-foreground">
                      {audit.reason ?? audit.message}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          </>
        )}
      </SettingsSection>
    </>
  ) : null;

  return (
    <SettingsPageLayout
      title={t('settings.page.manageAiHr.title')}
      description={t('settings.page.manageAiHr.description')}
      headerEnd={mode === 'view' ? (
        <Button size="xs" className="!font-normal" onClick={startCreate} disabled={busy !== null}>
          {t('settings.manage.aiHr.create.title')}
        </Button>
      ) : undefined}
    >
      {error && status !== 'failed' ? <div className="mb-4"><ManageErrorBox error={error} /></div> : null}
      {status === 'loading' ? <ManageLoading /> : null}
      {status === 'failed' && error ? <ManageErrorBox error={error} onRetry={() => void reload()} /> : null}
      {status === 'ready' ? (
        <div className="grid grid-cols-1 gap-6 @3xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]" data-manage-ai-hr="true" data-settings-item="manage.ai-hr">
          <div className="min-w-0 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="typography-meta text-muted-foreground">{definitions.length}</span>
              <Button size="xs" variant="ghost" className="!font-normal" onClick={() => void reload(selectedId)}>
                {t('settings.skills.catalog.page.actions.refreshTitle')}
              </Button>
            </div>
            {definitions.length === 0 ? (
              <ManageEmpty title={t('settings.manage.aiHr.empty.title')} description={t('settings.manage.aiHr.empty.description')} />
            ) : (
              <div className="space-y-0.5">
                {definitions.map((definition) => (
                  <button
                    key={definition.id}
                    type="button"
                    data-manage-hr-definition={definition.id}
                    onClick={() => void selectDefinition(definition)}
                    className={cn(
                      'flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-start transition-colors',
                      selectedId === definition.id ? 'bg-interactive-selection' : 'hover:bg-interactive-hover',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate typography-ui-label text-foreground">{definition.displayName}</span>
                      <ManageBadge>{t(scopeKey(definition.scope))}</ManageBadge>
                      <ManageBadge>{t(lifecycleKey(definition.lifecycle))}</ManageBadge>
                    </span>
                    <span className="truncate typography-micro text-muted-foreground">
                      {definition.agentName} · {t('settings.agents.library.versionValue', { version: definition.definitionVersion })}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {requiresDirectory ? <ManageHint>{t('settings.manage.common.requiresDirectory')}</ManageHint> : null}
          </div>
          <div className="min-w-0">
            {mode === 'create' ? createForm : mode === 'improve' ? improveForm : selected ? detail : (
              <p className="py-10 text-center typography-meta text-muted-foreground">{t('settings.manage.aiHr.select')}</p>
            )}
          </div>
        </div>
      ) : null}
    </SettingsPageLayout>
  );
};
