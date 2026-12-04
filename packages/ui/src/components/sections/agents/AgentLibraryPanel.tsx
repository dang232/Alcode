import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Icon } from '@/components/icon/Icon';
import { useI18n, getCurrentIntlLocale, type I18nKey } from '@/lib/i18n';
import type { AgentEntityEnvelope } from '@/stores/useAgentsStore';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import {
  SettingsSection,
  SettingsStackedField,
  SETTINGS_FIELD_LABEL_CLASS,
  SETTINGS_HELPER_CLASS,
} from '@/components/sections/shared/SettingsSection';
import {
  SettingsSidebarNoMatches,
  SettingsSidebarSearch,
} from '@/components/sections/shared/SettingsSidebarSearch';
import { SettingsSidebarItem } from '@/components/sections/shared/SettingsSidebarItem';
import { matchesRankQuery } from '@/lib/search/fuzzySearch';
import { parseModelSelection } from '@/lib/modelIdentifier';
import { cn } from '@/lib/utils';
import type {
  AgentDefinitionSnapshot,
  ModelBinding,
  ModelParameters,
} from '@/lib/agentWorkspaceContracts';
import {
  AgentLibraryRequestError,
  agentLibraryClient,
  type AgentLibraryClient,
  type AgentLibraryDefinition,
  type AgentLibraryLifecycleAction,
  type AgentLibrarySnapshotSummary,
} from '@/lib/agentLibrary';

export interface AgentLibraryPanelProps {
  /** Injected in tests so no request reaches a provider or a real server. */
  client?: AgentLibraryClient;
  /** Open a definition in the existing agent form; this panel never edits it. */
  onEditCurrent: (agentName: string) => void;
  /** Reads the stored agent config the library joins current instructions/model from. */
  fetchCurrentConfig: (agentName: string, directory?: string | null) => Promise<AgentEntityEnvelope | null>;
  /** Project whose library is addressed; the Settings page passes its selector value. */
  directory?: string | null;
  /** Pre-select a definition by id or agent name (tests and deep links). */
  initialDefinitionName?: string | null;
}

interface LibraryErrorState {
  status: number | null;
  code: string | null;
  message: string;
}

interface MetadataDraft {
  displayName: string;
  description: string;
  tags: string;
  domains: string;
}

type BusyAction = 'duplicate' | 'override' | 'save' | 'disable' | 'enable' | 'archive' | 'rollback' | null;

const toLibraryError = (error: Error): LibraryErrorState => {
  if (error instanceof AgentLibraryRequestError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  return { status: null, code: null, message: error.message };
};

const errorReasonKey = (error: LibraryErrorState): I18nKey => {
  if (error.code === 'builtin_read_only' || error.code === 'builtin_requires_override') {
    return 'settings.agents.library.error.builtinReadOnly';
  }
  if (error.code === 'rollback_to_current') {
    return 'settings.agents.library.error.rollbackCurrent';
  }
  if (error.code === 'invalid_agent_library_input') {
    return 'settings.agents.library.error.invalid';
  }
  if (error.code === 'definition_archived' || error.code === 'invalid_lifecycle_transition') {
    return 'settings.agents.library.error.archived';
  }
  if (
    error.code === 'agent_model_unresolved'
    || error.code === 'invalid_agent_model'
    || error.code === 'invalid_default_model'
    || error.code === 'invalid_agent_parameters'
  ) {
    return 'settings.agents.library.error.modelUnresolved';
  }
  if (error.status === 404 || error.code?.endsWith('_not_found')) {
    return 'settings.agents.library.error.notFound';
  }
  if (error.status === 409) return 'settings.agents.library.error.conflict';
  if (error.status === 422) return 'settings.agents.library.error.invalid';
  return 'settings.agents.library.error.unavailable';
};

const formatBinding = (model: ModelBinding): string => {
  const base = `${model.providerID}/${model.modelID}`;
  return model.variant ? `${base}#${model.variant}` : base;
};

const formatParameters = (parameters: ModelParameters | undefined): string => {
  if (!parameters || Object.keys(parameters).length === 0) return '—';
  return JSON.stringify(parameters);
};

const formatTimestamp = (timestamp: number): string => (
  new Date(timestamp).toLocaleString(getCurrentIntlLocale())
);

const splitList = (value: string): string[] => (
  value.split(',').map((entry) => entry.trim()).filter(Boolean)
);

const joinOrDash = (values: string[]): string => (values.length > 0 ? values.join(', ') : '—');

const Badge: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="typography-micro shrink-0 rounded bg-muted px-1 leading-none pb-px text-muted-foreground">
    {children}
  </span>
);

const DetailValue: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="min-w-0 space-y-0.5">
    <div className={SETTINGS_FIELD_LABEL_CLASS}>{label}</div>
    <div className="typography-meta min-w-0 break-words text-foreground">{children}</div>
  </div>
);

const CodeValue: React.FC<{ value: string }> = ({ value }) => (
  <code className="typography-code break-all text-foreground">{value}</code>
);

const scopeKey = (scope: AgentLibraryDefinition['scope']): I18nKey => (
  `settings.agents.library.scope.${scope}`
);

const lifecycleKey = (lifecycle: AgentLibraryDefinition['lifecycle']): I18nKey => (
  `settings.agents.library.lifecycle.${lifecycle}`
);

/**
 * The Agent Library browser for Settings → Agents.
 *
 * Current instructions, model and parameters are read from the same agent
 * config route the editor uses and edited in that editor; this panel only
 * shows them. Version history is append-only and a historical snapshot is
 * displayed read-only: the only action it offers is restoring it as a new
 * current version through the library rollback route.
 */
export const AgentLibraryPanel: React.FC<AgentLibraryPanelProps> = ({
  client = agentLibraryClient,
  onEditCurrent,
  fetchCurrentConfig,
  directory = null,
  initialDefinitionName = null,
}) => {
  const { t } = useI18n();

  const [definitions, setDefinitions] = React.useState<AgentLibraryDefinition[]>([]);
  const [query, setQuery] = React.useState('');
  const [selected, setSelected] = React.useState<AgentLibraryDefinition | null>(null);
  const [currentSnapshot, setCurrentSnapshot] = React.useState<AgentDefinitionSnapshot | null>(null);
  const [snapshots, setSnapshots] = React.useState<AgentLibrarySnapshotSummary[]>([]);
  const [historySnapshot, setHistorySnapshot] = React.useState<AgentDefinitionSnapshot | null>(null);
  const [configEnvelope, setConfigEnvelope] = React.useState<AgentEntityEnvelope | null>(null);
  const [listStatus, setListStatus] = React.useState<'loading' | 'ready' | 'failed'>('loading');
  const [detailStatus, setDetailStatus] = React.useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [snapshotLoading, setSnapshotLoading] = React.useState(false);
  const [error, setError] = React.useState<LibraryErrorState | null>(null);
  const [busy, setBusy] = React.useState<BusyAction>(null);
  const [draft, setDraft] = React.useState<MetadataDraft | null>(null);

  const listRequestRef = React.useRef(0);
  const detailRequestRef = React.useRef(0);
  const selectedRef = React.useRef<AgentLibraryDefinition | null>(null);
  selectedRef.current = selected;

  const loadDefinition = React.useCallback(async (definitionId: string) => {
    const requestId = ++detailRequestRef.current;
    setDetailStatus('loading');
    setError(null);
    setHistorySnapshot(null);
    setDraft(null);
    if (selectedRef.current?.id !== definitionId) setSelected(null);
    try {
      const history = await client.listSnapshots(definitionId, { directory });
      const definition = history.definition;
      const [snapshotDetail, envelope] = await Promise.all([
        client.getSnapshot(definition.id, definition.currentSnapshotId, { directory }),
        fetchCurrentConfig(definition.agentName, directory),
      ]);
      if (detailRequestRef.current !== requestId) return;
      setSelected(definition);
      setSnapshots(history.snapshots);
      setCurrentSnapshot(snapshotDetail.snapshot);
      setConfigEnvelope(envelope);
      setDetailStatus('ready');
    } catch (caught) {
      if (detailRequestRef.current !== requestId) return;
      setDetailStatus('failed');
      setError(toLibraryError(caught instanceof Error ? caught : new Error(String(caught))));
    }
  }, [client, directory, fetchCurrentConfig]);

  const loadList = React.useCallback(async (preferredId?: string) => {
    const requestId = ++listRequestRef.current;
    setListStatus('loading');
    setError(null);
    try {
      const items = await client.listDefinitions({ directory });
      if (listRequestRef.current !== requestId) return;
      setDefinitions(items);
      setListStatus('ready');
      const wanted = preferredId ?? selectedRef.current?.id ?? null;
      const next = items.find((item) => item.id === wanted)
        ?? items.find((item) => item.agentName === wanted)
        ?? items.find((item) => item.agentName === initialDefinitionName)
        ?? items[0];
      if (next) {
        await loadDefinition(next.id);
      } else {
        setSelected(null);
        setSnapshots([]);
        setCurrentSnapshot(null);
        setConfigEnvelope(null);
        setDetailStatus('idle');
      }
    } catch (caught) {
      if (listRequestRef.current !== requestId) return;
      setListStatus('failed');
      setError(toLibraryError(caught instanceof Error ? caught : new Error(String(caught))));
    }
  }, [client, directory, initialDefinitionName, loadDefinition]);

  React.useEffect(() => {
    void loadList();
  }, [loadList]);

  const openSnapshot = React.useCallback(async (snapshotId: string) => {
    const definition = selectedRef.current;
    if (!definition || snapshotLoading) return;
    if (definition.currentSnapshotId === snapshotId) return;
    setSnapshotLoading(true);
    setError(null);
    try {
      const detail = await client.getSnapshot(definition.id, snapshotId, { directory });
      setSelected(detail.definition);
      setHistorySnapshot(detail.snapshot);
    } catch (caught) {
      setError(toLibraryError(caught instanceof Error ? caught : new Error(String(caught))));
    } finally {
      setSnapshotLoading(false);
    }
  }, [client, directory, snapshotLoading]);

  const runAction = React.useCallback(async (
    action: Exclude<BusyAction, null>,
    operation: () => Promise<string | null>,
  ) => {
    if (busy) return;
    setBusy(action);
    setError(null);
    try {
      const nextId = await operation();
      await loadList(nextId ?? selectedRef.current?.id);
    } catch (caught) {
      setError(toLibraryError(caught instanceof Error ? caught : new Error(String(caught))));
    } finally {
      setBusy(null);
    }
  }, [busy, loadList]);

  const duplicate = (definition: AgentLibraryDefinition) => {
    void runAction('duplicate', async () => {
      const copy = await client.duplicateDefinition(definition.id, {
        scope: definition.scope === 'project' ? 'project' : 'personal',
      }, { directory });
      return copy.id;
    });
  };

  const override = (definition: AgentLibraryDefinition) => {
    void runAction('override', async () => {
      const envelope = configEnvelope ?? await fetchCurrentConfig(definition.agentName, directory);
      if (!envelope) throw new Error(t('settings.agents.library.configUnavailable'));
      const next = await client.overrideDefinition(definition.id, envelope.config, { directory });
      return next.id;
    });
  };

  const setLifecycle = (definition: AgentLibraryDefinition, action: AgentLibraryLifecycleAction) => {
    void runAction(action, async () => {
      const next = await client.setLifecycle(definition.id, action, { directory });
      return next.id;
    });
  };

  const restore = (definition: AgentLibraryDefinition, snapshotId: string) => {
    void runAction('rollback', async () => {
      const result = await client.rollback(definition.id, snapshotId, { directory });
      return result.definition.id;
    });
  };

  const startEditing = (definition: AgentLibraryDefinition) => {
    setDraft({
      displayName: definition.displayName,
      description: definition.description ?? '',
      tags: definition.tags.join(', '),
      domains: definition.domains.join(', '),
    });
  };

  const saveMetadata = (definition: AgentLibraryDefinition) => {
    if (!draft) return;
    const displayName = draft.displayName.trim();
    if (!displayName) {
      setError({
        status: null,
        code: 'invalid_agent_library_input',
        message: t('settings.agents.library.displayNameRequired'),
      });
      return;
    }
    void runAction('save', async () => {
      const next = await client.updateDefinition(definition.id, {
        displayName,
        description: draft.description.trim(),
        tags: splitList(draft.tags),
        domains: splitList(draft.domains),
      }, { directory });
      setDraft(null);
      return next.id;
    });
  };

  const shownDefinitions = React.useMemo(() => definitions.filter((definition) => (
    matchesRankQuery([
      definition.displayName,
      definition.agentName,
      definition.description ?? '',
      ...definition.tags,
      ...definition.domains,
    ], query)
  )), [definitions, query]);

  const currentModel = parseModelSelection(configEnvelope?.config.model);
  const readOnly = selected?.readOnly === true;
  const archived = selected?.lifecycle === 'archived';

  const errorRegion = error ? (
    <div
      role="alert"
      className="rounded-md bg-[var(--status-error-background)] p-3 typography-meta text-[var(--status-error)]"
    >
      <p className="font-medium">{t('settings.agents.library.error.title')}</p>
      {error.status !== null ? (
        <p className="mt-1">{t('settings.agents.library.error.status', { status: error.status })}</p>
      ) : null}
      <p className="mt-1">{t(errorReasonKey(error))}</p>
      {error.message ? <p className="mt-1 break-words opacity-80">{error.message}</p> : null}
    </div>
  ) : null;

  const list = (
    <div className="min-w-0 space-y-3">
      <SettingsSidebarSearch value={query} onChange={setQuery} />
      {listStatus === 'loading' && definitions.length === 0 ? (
        <p className="px-2 py-6 text-center typography-meta text-muted-foreground">
          {t('settings.agents.library.loading')}
        </p>
      ) : definitions.length === 0 ? (
        <div className="px-2 py-10 text-center">
          <Icon name="book-open" className="mx-auto mb-3 h-8 w-8 opacity-50" />
          <p className="typography-ui-label text-muted-foreground">{t('settings.agents.library.empty.title')}</p>
          <p className="typography-meta mt-1 text-muted-foreground">{t('settings.agents.library.empty.description')}</p>
        </div>
      ) : shownDefinitions.length === 0 ? (
        <SettingsSidebarNoMatches query={query} />
      ) : (
        <div className="space-y-0.5">
          <p className="px-2 typography-meta text-muted-foreground">
            {t('settings.agents.sidebar.total', { count: definitions.length })}
          </p>
          {shownDefinitions.map((definition) => (
            <SettingsSidebarItem
              key={definition.id}
              title={(
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{definition.displayName}</span>
                  <Badge>{t(scopeKey(definition.scope))}</Badge>
                  <Badge>{t(lifecycleKey(definition.lifecycle))}</Badge>
                </span>
              )}
              metadata={[definition.agentName, ...definition.tags].join(' · ')}
              selected={selected?.id === definition.id}
              onSelect={() => void loadDefinition(definition.id)}
            />
          ))}
        </div>
      )}
    </div>
  );

  const snapshotView = historySnapshot && selected ? (
    <SettingsSection
      divider={false}
      title={t('settings.agents.library.section.snapshot')}
      headerAction={(
        <Button
          variant="ghost"
          size="xs"
          className="!font-normal"
          onClick={() => setHistorySnapshot(null)}
        >
          <Icon name="arrow-go-back" className="h-3.5 w-3.5" />
          {t('settings.agents.library.backToCurrent')}
        </Button>
      )}
    >
      <p className="rounded-md bg-[var(--status-info-background)] p-3 typography-meta text-[var(--status-info)]">
        {t('settings.agents.library.historyNote')}
      </p>
      <div className="mt-4 grid gap-4 @xl:grid-cols-2">
        <DetailValue label={t('settings.agents.library.label.snapshotId')}>
          <CodeValue value={historySnapshot.snapshotId} />
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.contentHash')}>
          <CodeValue value={historySnapshot.contentHash} />
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.version')}>
          {t('settings.agents.library.versionValue', { version: historySnapshot.definitionVersion })}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.capturedAt')}>
          {formatTimestamp(historySnapshot.capturedAt)}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.model')}>
          {formatBinding(historySnapshot.model)}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.variant')}>
          {historySnapshot.model.variant ?? '—'}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.parameters')}>
          <CodeValue value={formatParameters(historySnapshot.parameters)} />
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.resolution')}>
          {historySnapshot.resolution.provenance}
          {historySnapshot.resolution.attempted?.length
            ? ` · ${historySnapshot.resolution.attempted.join(' → ')}`
            : ''}
        </DetailValue>
        <DetailValue label={t('settings.agents.catalog.details.fallback')}>
          {historySnapshot.fallback.policy}
          {historySnapshot.fallback.entries.length
            ? ` · ${historySnapshot.fallback.entries.map((entry) => entry.model).join(' → ')}`
            : ''}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.precedence')}>
          {historySnapshot.precedence.effectiveLayer}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.sourceConfigHash')}>
          <CodeValue value={historySnapshot.sourceConfigHash} />
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.tags')}>
          {joinOrDash(historySnapshot.tags)}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.domains')}>
          {joinOrDash(historySnapshot.domains)}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.skills')}>
          {historySnapshot.skills.length > 0
            ? historySnapshot.skills.map((skill) => `${skill.id}@${skill.version}`).join(', ')
            : '—'}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.knowledge')}>
          {historySnapshot.knowledge.length > 0
            ? historySnapshot.knowledge.map((entry) => `${entry.id}@${entry.version}`).join(', ')
            : '—'}
        </DetailValue>
        <DetailValue label={t('settings.agents.library.label.outputContract')}>
          {historySnapshot.outputContract.format}
        </DetailValue>
      </div>
      <div className="mt-4">
        <div className={SETTINGS_FIELD_LABEL_CLASS}>{t('settings.agents.catalog.details.prompt')}</div>
        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-muted/30 p-3 typography-meta text-foreground">
          {historySnapshot.instructions}
        </pre>
      </div>
      {!readOnly && !archived && historySnapshot.snapshotId !== selected.currentSnapshotId ? (
        <Button
          size="xs"
          className="mt-4 !font-normal"
          disabled={busy !== null}
          onClick={() => restore(selected, historySnapshot.snapshotId)}
        >
          {busy === 'rollback'
            ? t('settings.agents.library.restoring')
            : t('settings.agents.library.restore')}
        </Button>
      ) : null}
    </SettingsSection>
  ) : null;

  const currentView = selected && !historySnapshot ? (
    <>
      <SettingsSection divider={false} title={t('settings.agents.library.section.current')}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="typography-ui-label font-medium text-foreground">{selected.displayName}</span>
          <Badge>{t(scopeKey(selected.scope))}</Badge>
          <Badge>{t(lifecycleKey(selected.lifecycle))}</Badge>
        </div>
        <p className="mt-1 typography-meta text-muted-foreground">{selected.agentName}</p>
        {selected.description ? (
          <p className="mt-2 typography-meta text-foreground">{selected.description}</p>
        ) : null}
        <div className="mt-4 flex flex-wrap gap-2">
          <Button
            size="xs"
            variant="outline"
            className="!font-normal"
            disabled={busy !== null}
            onClick={() => duplicate(selected)}
          >
            {busy === 'duplicate'
              ? t('settings.common.actions.saving')
              : t('settings.common.actions.duplicate')}
          </Button>
          {selected.isBuiltIn ? (
            <Button
              size="xs"
              variant="outline"
              className="!font-normal"
              disabled={busy !== null}
              onClick={() => override(selected)}
            >
              {busy === 'override'
                ? t('settings.common.actions.saving')
                : t('settings.agents.library.action.override')}
            </Button>
          ) : null}
          {!readOnly && !archived ? (
            <Button
              size="xs"
              variant="outline"
              className="!font-normal"
              disabled={busy !== null}
              onClick={() => startEditing(selected)}
            >
              {t('settings.agents.library.action.edit')}
            </Button>
          ) : null}
          {!readOnly && (selected.lifecycle === 'active' || selected.lifecycle === 'draft') ? (
            <Button
              size="xs"
              variant="outline"
              className="!font-normal"
              disabled={busy !== null}
              onClick={() => setLifecycle(selected, 'disable')}
            >
              {busy === 'disable'
                ? t('settings.common.actions.saving')
                : t('settings.agents.sidebar.actions.disable')}
            </Button>
          ) : null}
          {!readOnly && selected.lifecycle === 'disabled' ? (
            <Button
              size="xs"
              variant="outline"
              className="!font-normal"
              disabled={busy !== null}
              onClick={() => setLifecycle(selected, 'enable')}
            >
              {busy === 'enable'
                ? t('settings.common.actions.saving')
                : t('settings.agents.sidebar.actions.enable')}
            </Button>
          ) : null}
          {!readOnly && !archived ? (
            <Button
              size="xs"
              variant="outline"
              className="!font-normal"
              disabled={busy !== null}
              onClick={() => setLifecycle(selected, 'archive')}
            >
              {busy === 'archive'
                ? t('settings.common.actions.saving')
                : t('settings.agents.library.action.archive')}
            </Button>
          ) : null}
        </div>
        {readOnly ? (
          <p className={`mt-3 ${SETTINGS_HELPER_CLASS}`}>{t('settings.agents.library.readOnly')}</p>
        ) : null}
        <div className="mt-4 grid gap-4 @xl:grid-cols-2">
          <DetailValue label={t('settings.agents.library.label.currentSnapshotId')}>
            <CodeValue value={selected.currentSnapshotId} />
          </DetailValue>
          <DetailValue label={t('settings.agents.library.label.currentSnapshotHash')}>
            <CodeValue value={selected.currentSnapshotHash} />
          </DetailValue>
          <DetailValue label={t('settings.agents.library.label.version')}>
            {t('settings.agents.library.versionValue', { version: selected.definitionVersion })}
          </DetailValue>
          <DetailValue label={t('settings.agents.library.label.capturedAt')}>
            {currentSnapshot ? formatTimestamp(currentSnapshot.capturedAt) : '—'}
          </DetailValue>
          <DetailValue label={t('settings.agents.library.label.tags')}>
            {joinOrDash(selected.tags)}
          </DetailValue>
          <DetailValue label={t('settings.agents.library.label.domains')}>
            {joinOrDash(selected.domains)}
          </DetailValue>
        </div>
      </SettingsSection>

      <SettingsSection title={t('settings.agents.library.section.instructions')}>
        {configEnvelope ? (
          <div className="space-y-4">
            <div className="grid gap-4 @xl:grid-cols-2">
              <DetailValue label={t('settings.agents.library.label.model')}>
                {configEnvelope.config.model ?? '—'}
              </DetailValue>
              <DetailValue label={t('settings.agents.library.label.variant')}>
                {currentModel?.variant ?? '—'}
              </DetailValue>
              <DetailValue label={t('settings.agents.library.label.parameters')}>
                <CodeValue value={formatParameters(configEnvelope.config.request?.body)} />
              </DetailValue>
              <DetailValue label={t('settings.agents.library.label.configSource')}>
                {configEnvelope.source}
                {configEnvelope.path ? ` · ${configEnvelope.path}` : ''}
              </DetailValue>
            </div>
            <div>
              <div className={SETTINGS_FIELD_LABEL_CLASS}>{t('settings.agents.catalog.details.prompt')}</div>
              <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-muted/30 p-3 typography-meta text-foreground">
                {configEnvelope.config.system ?? '—'}
              </pre>
            </div>
            <p className={SETTINGS_HELPER_CLASS}>{t('settings.agents.library.currentNote')}</p>
            <Button
              size="xs"
              className="!font-normal"
              onClick={() => onEditCurrent(selected.agentName)}
            >
              <Icon name="edit" className="h-3.5 w-3.5" />
              {t('settings.agents.library.openEditor')}
            </Button>
          </div>
        ) : (
          <p className={SETTINGS_HELPER_CLASS}>{t('settings.agents.library.configUnavailable')}</p>
        )}
      </SettingsSection>

      {currentSnapshot ? (
        <SettingsSection title={t('settings.agents.library.section.provenance')}>
          <div className="grid gap-4 @xl:grid-cols-2">
            <DetailValue label={t('settings.agents.library.label.model')}>
              {formatBinding(currentSnapshot.model)}
            </DetailValue>
            <DetailValue label={t('settings.agents.library.label.resolution')}>
              {currentSnapshot.resolution.provenance}
              {currentSnapshot.resolution.attempted?.length
                ? ` · ${currentSnapshot.resolution.attempted.join(' → ')}`
                : ''}
            </DetailValue>
            <DetailValue label={t('settings.agents.catalog.details.fallback')}>
              {currentSnapshot.fallback.policy}
            </DetailValue>
            <DetailValue label={t('settings.agents.library.label.precedence')}>
              {currentSnapshot.precedence.effectiveLayer}
            </DetailValue>
            <DetailValue label={t('settings.agents.library.label.sourceConfigHash')}>
              <CodeValue value={currentSnapshot.sourceConfigHash} />
            </DetailValue>
            <DetailValue label={t('settings.agents.library.label.parameters')}>
              <CodeValue value={formatParameters(currentSnapshot.parameters)} />
            </DetailValue>
          </div>
        </SettingsSection>
      ) : null}

      <SettingsSection
        title={t('settings.agents.library.section.history')}
        info={t('settings.agents.library.historyNote')}
      >
        <div className="space-y-0.5">
          {snapshots.map((snapshot) => (
            <button
              key={snapshot.snapshotId}
              type="button"
              onClick={() => void openSnapshot(snapshot.snapshotId)}
              className={cn(
                'flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-start transition-colors',
                snapshot.snapshotId === selected.currentSnapshotId
                  ? 'bg-interactive-selection'
                  : 'hover:bg-interactive-hover',
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="typography-ui-label shrink-0 text-foreground">
                  {t('settings.agents.library.versionValue', { version: snapshot.definitionVersion })}
                </span>
                {snapshot.snapshotId === selected.currentSnapshotId ? (
                  <Badge>{t('settings.agents.library.label.current')}</Badge>
                ) : null}
                <span className="typography-micro truncate text-muted-foreground">{snapshot.snapshotId}</span>
              </span>
              <span className="typography-micro truncate text-muted-foreground">{snapshot.contentHash}</span>
            </button>
          ))}
        </div>
      </SettingsSection>

      {draft ? (
        <SettingsSection title={t('settings.agents.library.section.details')}>
          <div className="space-y-4">
            <SettingsStackedField label={t('settings.agents.library.label.displayName')}>
              <Input
                value={draft.displayName}
                onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
                aria-label={t('settings.agents.library.label.displayName')}
                className="h-8"
              />
            </SettingsStackedField>
            <SettingsStackedField
              label={t('settings.common.field.description')}
              controlClassName="w-full max-w-none"
            >
              <Textarea
                value={draft.description}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                aria-label={t('settings.common.field.description')}
                rows={2}
                className="min-h-[60px] w-full resize-none bg-transparent"
              />
            </SettingsStackedField>
            <SettingsStackedField label={t('settings.agents.library.label.tags')}>
              <Input
                value={draft.tags}
                onChange={(event) => setDraft({ ...draft, tags: event.target.value })}
                aria-label={t('settings.agents.library.label.tags')}
                className="h-8"
              />
            </SettingsStackedField>
            <SettingsStackedField label={t('settings.agents.library.label.domains')}>
              <Input
                value={draft.domains}
                onChange={(event) => setDraft({ ...draft, domains: event.target.value })}
                aria-label={t('settings.agents.library.label.domains')}
                className="h-8"
              />
            </SettingsStackedField>
            <div className="flex items-center gap-2">
              <Button
                size="xs"
                className="!font-normal"
                disabled={busy !== null || !draft.displayName.trim()}
                onClick={() => saveMetadata(selected)}
              >
                {busy === 'save'
                  ? t('settings.common.actions.saving')
                  : t('settings.common.actions.saveChanges')}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                className="!font-normal"
                disabled={busy !== null}
                onClick={() => setDraft(null)}
              >
                {t('settings.common.actions.cancel')}
              </Button>
            </div>
          </div>
        </SettingsSection>
      ) : null}
    </>
  ) : null;

  return (
    <SettingsPageLayout
      title={t('settings.agents.library.title')}
      description={t('settings.agents.library.description')}
    >
      <div className="grid grid-cols-1 gap-6 @3xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]">
        <div className="min-w-0">
          {list}
          {listStatus === 'failed' && error ? (
            <div className="mt-3 flex justify-start">
              <Button size="xs" variant="ghost" className="!font-normal" onClick={() => void loadList()}>
                {t('settings.agents.library.retry')}
              </Button>
            </div>
          ) : null}
        </div>
        <div className="min-w-0">
          {errorRegion}
          {detailStatus === 'loading' && !selected ? (
            <p className="py-10 text-center typography-meta text-muted-foreground">
              {t('settings.agents.library.loading')}
            </p>
          ) : detailStatus === 'failed' && !selected ? null : selected ? (
            snapshotView ?? currentView
          ) : null}
        </div>
      </div>
    </SettingsPageLayout>
  );
};
