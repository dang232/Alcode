import React from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useI18n, type I18nKey } from '@/lib/i18n';
import { useSettingsDirectory } from '@/hooks/useSettingsDirectory';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import {
  SettingsSection,
  SettingsStackedField,
  SettingsFieldRow,
  SettingsCheckboxRow,
  SettingsChipGroup,
} from '@/components/sections/shared/SettingsSection';
import { agentLibraryClient, type AgentLibraryClient, type AgentLibraryDefinition } from '@/lib/agentLibrary';
import {
  workspaceWorkflowClient,
  type WorkspaceWorkflow,
  type WorkspaceWorkflowClient,
  type WorkspaceWorkflowCreateInput,
  type WorkspaceWorkflowSnapshotSummary,
  type WorkspaceWorkflowStageInput,
  type WorkspaceWorkflowUpdateInput,
} from '@/lib/agent-workspace/agentWorkspaceWorkflows';
import { cn } from '@/lib/utils';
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
  splitList,
  toManageError,
  type ManageErrorState,
} from './manageModel';

type LibraryReader = Pick<AgentLibraryClient, 'listDefinitions'>;

interface StageDraft {
  id: string;
  name: string;
  route: 'library' | 'role';
  agentDefinitionId: string;
  agentRole: string;
  dependsOn: string;
  inputs: string;
  outputs: string;
  acceptance: string;
  approvalRequired: boolean;
}

interface WorkflowDraft {
  name: string;
  displayName: string;
  description: string;
  maxFanOut: string;
  stages: StageDraft[];
}

type FormMode = 'view' | 'create' | 'edit';
type BusyAction = 'create' | 'save' | 'clone' | 'archive' | null;

const emptyStage = (index: number): StageDraft => ({
  id: index === 0 ? 'plan' : `stage-${index + 1}`,
  name: '',
  route: 'library',
  agentDefinitionId: '',
  agentRole: '',
  dependsOn: '',
  inputs: '',
  outputs: '',
  acceptance: '',
  approvalRequired: false,
});

const emptyDraft = (): WorkflowDraft => ({
  name: '',
  displayName: '',
  description: '',
  maxFanOut: '',
  stages: [emptyStage(0)],
});

const scopeKey = (scope: WorkspaceWorkflow['scope']): 'settings.agents.library.scope.builtin'
  | 'settings.agents.library.scope.organization'
  | 'settings.agents.library.scope.personal'
  | 'settings.agents.library.scope.project' => `settings.agents.library.scope.${scope}`;

const lifecycleKey = (lifecycle: WorkspaceWorkflow['lifecycle']): 'settings.agents.library.lifecycle.draft'
  | 'settings.agents.library.lifecycle.active'
  | 'settings.agents.library.lifecycle.disabled'
  | 'settings.agents.library.lifecycle.archived' => `settings.agents.library.lifecycle.${lifecycle}`;

const stageInputs = (draft: WorkflowDraft): WorkspaceWorkflowStageInput[] => draft.stages.map((stage) => {
  const base = {
    id: stage.id.trim(),
    name: stage.name.trim(),
    dependsOn: splitList(stage.dependsOn),
    approvalRequired: stage.approvalRequired,
    inputs: splitList(stage.inputs),
    outputs: splitList(stage.outputs),
    acceptance: splitList(stage.acceptance),
  };
  return stage.route === 'role'
    ? { ...base, agentRole: stage.agentRole.trim() }
    : { ...base, agentDefinitionId: stage.agentDefinitionId };
});

const stageValidationError = (draft: WorkflowDraft): I18nKey | null => {
  const fanOut = draft.maxFanOut.trim() === '' ? 16 : Number(draft.maxFanOut);
  if (draft.stages.length > fanOut) return 'settings.manage.workflows.required';
  const ids = new Set<string>();
  for (const stage of draft.stages) {
    const id = stage.id.trim();
    if (!id || !stage.name.trim()) return 'settings.manage.workflows.required';
    if (ids.has(id)) return 'settings.manage.workflows.required';
    ids.add(id);
    if (stage.route === 'role' ? !stage.agentRole.trim() : !stage.agentDefinitionId) {
      return 'settings.manage.workflows.required';
    }
  }
  for (const stage of draft.stages) {
    const unknown = splitList(stage.dependsOn).find((dependency) => !ids.has(dependency));
    if (unknown !== undefined) return 'settings.manage.workflows.required';
  }
  return null;
};

interface ManageWorkflowsPageProps {
  client?: WorkspaceWorkflowClient;
  library?: LibraryReader;
  directory?: string | null;
}

export const ManageWorkflowsPage: React.FC<ManageWorkflowsPageProps> = ({
  client: injectedClient,
  library: injectedLibrary,
  directory: injectedDirectory,
}) => {
  const { t } = useI18n();
  const settingsDirectory = useSettingsDirectory();
  const directory = injectedDirectory === undefined ? settingsDirectory : injectedDirectory;
  const client = injectedClient ?? workspaceWorkflowClient;
  const library = injectedLibrary ?? agentLibraryClient;

  const [workflows, setWorkflows] = React.useState<WorkspaceWorkflow[]>([]);
  const [definitions, setDefinitions] = React.useState<AgentLibraryDefinition[]>([]);
  const [snapshots, setSnapshots] = React.useState<WorkspaceWorkflowSnapshotSummary[]>([]);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const selectedIdRef = React.useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [status, setStatus] = React.useState<'loading' | 'ready' | 'failed'>('loading');
  const [error, setError] = React.useState<ManageErrorState | null>(null);
  const [formErrorKey, setFormErrorKey] = React.useState<I18nKey | null>(null);
  const [mode, setMode] = React.useState<FormMode>('view');
  const [draft, setDraft] = React.useState<WorkflowDraft>(emptyDraft);
  const [busy, setBusy] = React.useState<BusyAction>(null);
  const [confirmArchive, setConfirmArchive] = React.useState(false);

  const selected = workflows.find((workflow) => workflow.id === selectedId) ?? null;

  const selectWorkflow = React.useCallback(async (workflow: WorkspaceWorkflow) => {
    setSelectedId(workflow.id);
    setMode('view');
    setConfirmArchive(false);
    setError(null);
    try {
      const history = await client.snapshots(workflow.id, { directory });
      setSnapshots(history.snapshots);
    } catch (caught) {
      setSnapshots([]);
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    }
  }, [client, directory]);

  const reload = React.useCallback(async (preferredId?: string | null) => {
    setStatus('loading');
    setError(null);
    try {
      const [nextWorkflows, nextDefinitions] = await Promise.all([
        client.list({ directory }),
        library.listDefinitions({ directory }),
      ]);
      setWorkflows(nextWorkflows);
      setDefinitions(nextDefinitions.filter((definition) => definition.lifecycle === 'active'));
      setStatus('ready');
      const wanted = preferredId ?? selectedIdRef.current;
      const preferred = nextWorkflows.find((workflow) => workflow.id === wanted) ?? nextWorkflows[0] ?? null;
      if (preferred) {
        await selectWorkflow(preferred);
      } else {
        setSelectedId(null);
        setSnapshots([]);
      }
    } catch (caught) {
      setStatus('failed');
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    }
  }, [client, directory, library, selectWorkflow]);

  React.useEffect(() => {
    void reload();
  }, [reload]);

  const startCreate = () => {
    setMode('create');
    setConfirmArchive(false);
    setError(null);
    setFormErrorKey(null);
    const base = emptyDraft();
    if (definitions.length > 0) base.stages[0].agentDefinitionId = definitions[0].id;
    setDraft(base);
  };

  const startEdit = () => {
    if (!selected) return;
    setMode('edit');
    setConfirmArchive(false);
    setError(null);
    setFormErrorKey(null);
    setDraft({
      name: selected.name,
      displayName: selected.displayName,
      description: selected.description ?? '',
      maxFanOut: String(selected.maxFanOut),
      stages: selected.stages.map((stage) => ({
        id: stage.id,
        name: stage.name,
        route: stage.agentDefinitionId ? 'library' : 'role',
        agentDefinitionId: stage.agentDefinitionId ?? '',
        agentRole: stage.agentRole ?? '',
        dependsOn: stage.dependsOn.join(', '),
        inputs: stage.inputs.join(', '),
        outputs: stage.outputs.join(', '),
        acceptance: stage.acceptance.join(', '),
        approvalRequired: stage.approvalRequired,
      })),
    });
  };

  const updateStage = (index: number, patch: Partial<StageDraft>) => {
    setDraft((current) => ({
      ...current,
      stages: current.stages.map((stage, position) => (position === index ? { ...stage, ...patch } : stage)),
    }));
  };

  const submit = async () => {
    if (busy) return;
    if (mode === 'create' && (!draft.name.trim() || !draft.displayName.trim())) {
      setFormErrorKey('settings.manage.workflows.required');
      return;
    }
    if (!draft.displayName.trim()) {
      setFormErrorKey('settings.manage.workflows.required');
      return;
    }
    const invalid = stageValidationError(draft);
    if (invalid !== null) {
      setFormErrorKey(invalid);
      return;
    }
    const fanOut = draft.maxFanOut.trim() === '' ? undefined : Number(draft.maxFanOut);
    const description = draft.description.trim();
    const stages = stageInputs(draft);
    setBusy(mode === 'create' ? 'create' : 'save');
    setError(null);
    setFormErrorKey(null);
    try {
      let next: WorkspaceWorkflow | null = null;
      if (mode === 'create') {
        const input: WorkspaceWorkflowCreateInput = {
          name: draft.name.trim(),
          displayName: draft.displayName.trim(),
          scope: 'personal',
          stages,
        };
        if (description) input.description = description;
        if (fanOut !== undefined) input.maxFanOut = fanOut;
        next = await client.create(input, { directory });
      } else if (selected) {
        const input: WorkspaceWorkflowUpdateInput = {
          displayName: draft.displayName.trim(),
          description,
          stages,
        };
        if (fanOut !== undefined) input.maxFanOut = fanOut;
        next = await client.update(selected.id, input, { directory });
      }
      if (!next) return;
      setMode('view');
      await reload(next.id);
    } catch (caught) {
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    } finally {
      setBusy(null);
    }
  };

  const cloneSelected = async () => {
    if (!selected || busy) return;
    setBusy('clone');
    setError(null);
    try {
      const next = await client.clone(selected.id, {
        displayName: `${selected.displayName} copy`,
        scope: selected.scope === 'project' ? 'project' : 'personal',
      }, { directory });
      await reload(next.id);
    } catch (caught) {
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    } finally {
      setBusy(null);
    }
  };

  const archiveSelected = async () => {
    if (!selected || busy) return;
    setBusy('archive');
    setError(null);
    try {
      const next = await client.archive(selected.id, { directory });
      setConfirmArchive(false);
      await reload(next.id);
    } catch (caught) {
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    } finally {
      setBusy(null);
    }
  };

  const form = mode !== 'view' ? (
    <SettingsSection
      divider={false}
      title={mode === 'create' ? t('settings.manage.workflows.new') : t('settings.manage.workflows.section.details')}
      description={t('settings.manage.common.versionNote')}
    >
      <div className="space-y-4">
        {mode === 'create' ? (
          <SettingsStackedField label={t('settings.manage.field.name')}>
            <Input
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value.trim().toLowerCase() })}
              aria-label={t('settings.manage.field.name')}
              className="h-8"
            />
          </SettingsStackedField>
        ) : null}

        <SettingsStackedField label={t('settings.agents.library.label.displayName')}>
          <Input
            value={draft.displayName}
            onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
            aria-label={t('settings.agents.library.label.displayName')}
            className="h-8"
          />
        </SettingsStackedField>

        <SettingsStackedField label={t('settings.common.field.description')} controlClassName="w-full max-w-none">
          <Textarea
            value={draft.description}
            onChange={(event) => setDraft({ ...draft, description: event.target.value })}
            aria-label={t('settings.common.field.description')}
            rows={2}
            className="min-h-[60px] w-full resize-none bg-transparent"
          />
        </SettingsStackedField>

        <SettingsFieldRow label={t('settings.manage.field.maxFanOut')}>
          <Input
            value={draft.maxFanOut}
            onChange={(event) => setDraft({ ...draft, maxFanOut: event.target.value.replace(/[^0-9]/g, '') })}
            inputMode="numeric"
            placeholder="—"
            aria-label={t('settings.manage.field.maxFanOut')}
            className="h-8 w-24"
          />
        </SettingsFieldRow>

        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="typography-ui-label text-foreground">{t('settings.manage.field.stages')}</div>
            <Button
              size="xs"
              variant="outline"
              className="!font-normal"
              onClick={() => setDraft({ ...draft, stages: [...draft.stages, emptyStage(draft.stages.length)] })}
            >
              {t('settings.manage.workflows.action.addStage')}
            </Button>
          </div>
          {draft.stages.map((stage, index) => (
            <div key={index} className="space-y-3 rounded-md border border-border/60 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="typography-ui-label text-foreground">
                  {t('settings.manage.workflows.stage.index', { index: index + 1 })}
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  className="!font-normal"
                  disabled={draft.stages.length === 1}
                  onClick={() => setDraft({ ...draft, stages: draft.stages.filter((_, position) => position !== index) })}
                >
                  {t('settings.manage.workflows.action.removeStage')}
                </Button>
              </div>

              <SettingsFieldRow label={t('settings.manage.field.stageId')}>
                <Input
                  value={stage.id}
                  onChange={(event) => updateStage(index, { id: event.target.value.trim().toLowerCase() })}
                  aria-label={t('settings.manage.field.stageId')}
                  className="h-8 w-40"
                />
              </SettingsFieldRow>

              <SettingsFieldRow label={t('settings.manage.field.stageName')}>
                <Input
                  value={stage.name}
                  onChange={(event) => updateStage(index, { name: event.target.value })}
                  aria-label={t('settings.manage.field.stageName')}
                  className="h-8 w-56"
                />
              </SettingsFieldRow>

              <SettingsFieldRow label={t('settings.manage.field.agent')}>
                <SettingsChipGroup
                  aria-label={t('settings.manage.field.agent')}
                  value={stage.route}
                  onChange={(value) => updateStage(index, { route: value })}
                  options={[
                    { value: 'library', label: t('settings.manage.workflows.stage.route.library') },
                    { value: 'role', label: t('settings.manage.workflows.stage.route.role') },
                  ]}
                />
              </SettingsFieldRow>

              {stage.route === 'library' ? (
                <SettingsFieldRow label={t('settings.manage.field.agent')}>
                  <Select
                    value={stage.agentDefinitionId}
                    onValueChange={(value) => updateStage(index, { agentDefinitionId: value })}
                  >
                    <SelectTrigger className="w-fit min-w-[12rem]">
                      <SelectValue placeholder={t('settings.manage.workflows.required')} />
                    </SelectTrigger>
                    <SelectContent>
                      {definitions.map((definition) => (
                        <SelectItem key={definition.id} value={definition.id}>
                          {definition.displayName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </SettingsFieldRow>
              ) : (
                <SettingsFieldRow label={t('settings.manage.field.role')}>
                  <Input
                    value={stage.agentRole}
                    onChange={(event) => updateStage(index, { agentRole: event.target.value })}
                    aria-label={t('settings.manage.field.role')}
                    className="h-8 w-56"
                  />
                </SettingsFieldRow>
              )}

              <SettingsFieldRow label={t('settings.manage.field.dependsOn')}>
                <Input
                  value={stage.dependsOn}
                  onChange={(event) => updateStage(index, { dependsOn: event.target.value })}
                  aria-label={t('settings.manage.field.dependsOn')}
                  className="h-8 w-56"
                />
              </SettingsFieldRow>

              <SettingsFieldRow label={t('settings.manage.field.inputs')}>
                <Input
                  value={stage.inputs}
                  onChange={(event) => updateStage(index, { inputs: event.target.value })}
                  aria-label={t('settings.manage.field.inputs')}
                  className="h-8 w-56"
                />
              </SettingsFieldRow>

              <SettingsFieldRow label={t('settings.manage.field.outputs')}>
                <Input
                  value={stage.outputs}
                  onChange={(event) => updateStage(index, { outputs: event.target.value })}
                  aria-label={t('settings.manage.field.outputs')}
                  className="h-8 w-56"
                />
              </SettingsFieldRow>

              <SettingsFieldRow label={t('settings.manage.field.acceptance')}>
                <Input
                  value={stage.acceptance}
                  onChange={(event) => updateStage(index, { acceptance: event.target.value })}
                  aria-label={t('settings.manage.field.acceptance')}
                  className="h-8 w-56"
                />
              </SettingsFieldRow>

              <SettingsCheckboxRow
                checked={stage.approvalRequired}
                onChange={(checked) => updateStage(index, { approvalRequired: checked })}
                label={t('settings.manage.field.approval')}
              />
            </div>
          ))}
        </div>

        {formErrorKey ? (
          <p role="alert" className="typography-meta text-[var(--status-error)]">
            {t(formErrorKey)}
          </p>
        ) : null}
        {error ? <ManageErrorBox error={error} /> : null}

        <div className="flex items-center gap-2">
          <Button size="xs" className="!font-normal" disabled={busy !== null} onClick={() => void submit()}>
            {busy ? t('settings.common.actions.saving') : mode === 'create' ? t('settings.common.actions.create') : t('settings.common.actions.saveChanges')}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="!font-normal"
            disabled={busy !== null}
            onClick={() => {
              setMode('view');
              setError(null);
              setFormErrorKey(null);
            }}
          >
            {t('settings.common.actions.cancel')}
          </Button>
        </div>
      </div>
    </SettingsSection>
  ) : null;

  const detail = selected && mode === 'view' ? (
    <>
      <SettingsSection
        divider={false}
        title={selected.displayName}
        titleAccessory={(
          <span className="flex items-center gap-1.5">
            <ManageBadge>{t(scopeKey(selected.scope))}</ManageBadge>
            <ManageBadge>{t(lifecycleKey(selected.lifecycle))}</ManageBadge>
            <ManageBadge>{t('settings.agents.library.versionValue', { version: selected.definitionVersion })}</ManageBadge>
          </span>
        )}
      >
        {selected.description ? (
          <p className="mb-4 typography-meta text-foreground">{selected.description}</p>
        ) : null}
        <div className="mb-4 flex flex-wrap gap-2">
          {selected.scope !== 'builtin' ? (
            <Button size="xs" variant="outline" className="!font-normal" disabled={busy !== null || selected.lifecycle === 'archived'} onClick={startEdit}>
              {t('settings.manage.common.edit')}
            </Button>
          ) : null}
          <Button size="xs" variant="outline" className="!font-normal" disabled={busy !== null} onClick={() => void cloneSelected()}>
            {busy === 'clone' ? t('settings.common.actions.saving') : t('settings.common.actions.duplicate')}
          </Button>
          {selected.lifecycle !== 'archived' && selected.scope !== 'builtin' ? (
            confirmArchive ? (
              <>
                <Button size="xs" variant="destructive" className="!font-normal" disabled={busy !== null} onClick={() => void archiveSelected()}>
                  {busy === 'archive' ? t('settings.common.actions.saving') : t('settings.manage.workflows.confirmArchiveAction')}
                </Button>
                <Button size="xs" variant="ghost" className="!font-normal" disabled={busy !== null} onClick={() => setConfirmArchive(false)}>
                  {t('settings.common.actions.cancel')}
                </Button>
              </>
            ) : (
              <Button size="xs" variant="outline" className="!font-normal" disabled={busy !== null} onClick={() => setConfirmArchive(true)}>
                {t('settings.agents.library.action.archive')}
              </Button>
            )
          ) : selected.lifecycle === 'archived' ? (
            <p className="w-full typography-meta text-muted-foreground">{t('settings.manage.workflows.archivedNote')}</p>
          ) : null}
        </div>
        <div className="grid gap-4 @xl:grid-cols-2">
          <ManageDetail label={t('settings.manage.field.name')}>
            <ManageCode value={selected.name} />
          </ManageDetail>
          <ManageDetail label={t('settings.manage.field.maxFanOut')}>
            {selected.maxFanOut}
          </ManageDetail>
          <ManageDetail label={t('settings.agents.library.label.currentSnapshotId')}>
            <ManageCode value={selected.currentSnapshotId} />
          </ManageDetail>
          <ManageDetail label={t('settings.agents.library.label.currentSnapshotHash')}>
            <ManageCode value={selected.currentSnapshotHash} />
          </ManageDetail>
          <ManageDetail label={t('settings.agents.library.label.capturedAt')}>
            {formatManageTimestamp(selected.updatedAt)}
          </ManageDetail>
          <ManageDetail label={t('settings.manage.field.stages')}>
            {selected.stages.length}
          </ManageDetail>
        </div>
      </SettingsSection>

      <SettingsSection title={t('settings.manage.field.stages')}>
        <div className="space-y-2">
          {selected.stages.map((stage) => (
            <div key={stage.id} className="rounded-md border border-border/60 p-3">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="typography-ui-label text-foreground">{stage.name}</span>
                <ManageBadge>{stage.id}</ManageBadge>
                {stage.approvalRequired ? <ManageBadge>{t('settings.manage.field.approval')}</ManageBadge> : null}
              </div>
              <p className="mt-1 typography-micro text-muted-foreground">
                {stage.agentDefinitionId ?? stage.agentRole ?? '—'}
              </p>
              {stage.dependsOn.length > 0 ? (
                <p className="mt-1 typography-micro text-muted-foreground">
                  {t('settings.manage.field.dependsOn')}: {stage.dependsOn.join(', ')}
                </p>
              ) : null}
              {stage.acceptance.length > 0 ? (
                <p className="mt-1 typography-micro text-muted-foreground">
                  {t('settings.manage.field.acceptance')}: {stage.acceptance.join(', ')}
                </p>
              ) : null}
            </div>
          ))}
        </div>
      </SettingsSection>

      <SettingsSection title={t('settings.agents.library.section.history')}>
        {snapshots.length === 0 ? (
          <p className="typography-meta text-muted-foreground">{t('settings.manage.common.noVersions')}</p>
        ) : (
          <div className="space-y-0.5">
            {snapshots.map((snapshot) => (
              <div key={snapshot.snapshotId} className="flex min-w-0 flex-col gap-0.5 px-2 py-1.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="typography-ui-label shrink-0 text-foreground">
                    {t('settings.agents.library.versionValue', { version: snapshot.definitionVersion })}
                  </span>
                  <ManageBadge>{t(lifecycleKey(snapshot.lifecycle))}</ManageBadge>
                  <span className="typography-micro truncate text-muted-foreground">{snapshot.snapshotId}</span>
                </span>
                <span className="typography-micro truncate text-muted-foreground">
                  {snapshot.snapshotHash} · {formatManageTimestamp(snapshot.capturedAt)}
                </span>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>
    </>
  ) : null;

  return (
    <SettingsPageLayout
      title={t('settings.page.manageWorkflows.title')}
      description={t('settings.page.manageWorkflows.description')}
      headerEnd={mode === 'view' ? (
        <Button size="xs" className="!font-normal" onClick={startCreate} disabled={busy !== null}>
          {t('settings.manage.workflows.new')}
        </Button>
      ) : undefined}
    >
      {error && status !== 'failed' ? <div className="mb-4"><ManageErrorBox error={error} /></div> : null}
      {status === 'loading' ? <ManageLoading /> : null}
      {status === 'failed' && error ? <ManageErrorBox error={error} onRetry={() => void reload()} /> : null}
      {status === 'ready' ? (
        <div className="grid grid-cols-1 gap-6 @3xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]" data-manage-workflows="true" data-settings-item="manage.workflows">
          <div className="min-w-0 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="typography-meta text-muted-foreground">{workflows.length}</span>
              <Button size="xs" variant="ghost" className="!font-normal" onClick={() => void reload(selectedId)}>
                {t('settings.skills.catalog.page.actions.refreshTitle')}
              </Button>
            </div>
            {workflows.length === 0 ? (
              <ManageEmpty title={t('settings.manage.workflows.empty.title')} description={t('settings.manage.workflows.empty.description')} />
            ) : (
              <div className="space-y-0.5">
                {workflows.map((workflow) => (
                  <button
                    key={workflow.id}
                    type="button"
                    data-manage-workflow={workflow.id}
                    onClick={() => void selectWorkflow(workflow)}
                    className={cn(
                      'flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-start transition-colors',
                      selectedId === workflow.id ? 'bg-interactive-selection' : 'hover:bg-interactive-hover',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate typography-ui-label text-foreground">{workflow.displayName}</span>
                      <ManageBadge>{t(scopeKey(workflow.scope))}</ManageBadge>
                      <ManageBadge>{t(lifecycleKey(workflow.lifecycle))}</ManageBadge>
                    </span>
                    <span className="truncate typography-micro text-muted-foreground">
                      {workflow.name} · {t('settings.agents.library.versionValue', { version: workflow.definitionVersion })}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="min-w-0">
            {mode !== 'view' ? form : selected ? detail : (
              <p className="py-10 text-center typography-meta text-muted-foreground">{t('settings.manage.workflows.select')}</p>
            )}
          </div>
        </div>
      ) : null}
    </SettingsPageLayout>
  );
};
