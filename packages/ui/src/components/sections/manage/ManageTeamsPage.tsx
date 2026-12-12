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
import { useI18n } from '@/lib/i18n';
import { useSettingsDirectory } from '@/hooks/useSettingsDirectory';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import {
  SettingsSection,
  SettingsStackedField,
  SettingsFieldRow,
  SettingsCheckboxRow,
  SettingsChipGroup,
} from '@/components/sections/shared/SettingsSection';
import type { AgentLibraryClient, AgentLibraryDefinition } from '@/lib/agentLibrary';
import {
  workspaceTeamClient,
  type WorkspaceTeam,
  type WorkspaceTeamClient,
  type WorkspaceTeamCreateInput,
  type WorkspaceTeamMemberInput,
  type WorkspaceTeamSnapshotSummary,
  type WorkspaceTeamUpdateInput,
} from '@/lib/agent-workspace/agentWorkspaceTeams';
import {
  createWorkspaceWorkflowClient,
  type WorkspaceWorkflow,
  type WorkspaceWorkflowClient,
} from '@/lib/agent-workspace/agentWorkspaceWorkflows';
import { agentLibraryClient } from '@/lib/agentLibrary';
import { cn } from '@/lib/utils';
import {
  ManageBadge,
  ManageDetail,
  ManageEmpty,
  ManageErrorBox,
  ManageLoading,
  ManageCode,
} from './manageUi';
import {
  formatManageTimestamp,
  toManageError,
  type ManageErrorState,
} from './manageModel';

type LibraryReader = Pick<AgentLibraryClient, 'listDefinitions'>;
type WorkflowReader = Pick<WorkspaceWorkflowClient, 'list'>;

interface TeamDraft {
  name: string;
  displayName: string;
  description: string;
  workflowId: string;
  executionMode: 'parallel' | 'serial';
  maxMembers: string;
  memberIds: string[];
  leadMemberKey: string;
}

type FormMode = 'view' | 'create' | 'edit';

/** The registry's legacy member cap; the server refuses more before a run. */
const MAX_TEAM_MEMBERS = 8;

const emptyDraft = (): TeamDraft => ({
  name: '',
  displayName: '',
  description: '',
  workflowId: '',
  executionMode: 'parallel',
  maxMembers: '',
  memberIds: [],
  leadMemberKey: '',
});

const scopeKey = (scope: WorkspaceTeam['scope']): 'settings.agents.library.scope.builtin'
  | 'settings.agents.library.scope.organization'
  | 'settings.agents.library.scope.personal'
  | 'settings.agents.library.scope.project' => `settings.agents.library.scope.${scope}`;

const lifecycleKey = (lifecycle: WorkspaceTeam['lifecycle']): 'settings.agents.library.lifecycle.draft'
  | 'settings.agents.library.lifecycle.active'
  | 'settings.agents.library.lifecycle.disabled'
  | 'settings.agents.library.lifecycle.archived' => `settings.agents.library.lifecycle.${lifecycle}`;

const teamMemberInputs = (draft: TeamDraft, definitions: AgentLibraryDefinition[]): WorkspaceTeamMemberInput[] => {
  const keys = new Set<string>();
  return draft.memberIds.flatMap((definitionId) => {
    const definition = definitions.find((entry) => entry.id === definitionId);
    if (!definition) return [];
    const base = definition.agentName;
    let key = base;
    let suffix = 2;
    while (keys.has(key)) {
      key = `${base}-${suffix}`;
      suffix += 1;
    }
    keys.add(key);
    return [{ key, agentDefinitionId: definition.id }];
  });
};

interface ManageTeamsPageProps {
  client?: WorkspaceTeamClient;
  library?: LibraryReader;
  workflows?: WorkflowReader;
  directory?: string | null;
}

export const ManageTeamsPage: React.FC<ManageTeamsPageProps> = ({
  client: injectedClient,
  library: injectedLibrary,
  workflows: injectedWorkflows,
  directory: injectedDirectory,
}) => {
  const { t } = useI18n();
  const settingsDirectory = useSettingsDirectory();
  const directory = injectedDirectory === undefined ? settingsDirectory : injectedDirectory;
  const client = injectedClient ?? workspaceTeamClient;
  const library = injectedLibrary ?? agentLibraryClient;
  const workflows = React.useMemo(
    () => injectedWorkflows ?? createWorkspaceWorkflowClient(),
    [injectedWorkflows],
  );

  const [teams, setTeams] = React.useState<WorkspaceTeam[]>([]);
  const [definitions, setDefinitions] = React.useState<AgentLibraryDefinition[]>([]);
  const [workflowList, setWorkflowList] = React.useState<WorkspaceWorkflow[]>([]);
  const [snapshots, setSnapshots] = React.useState<WorkspaceTeamSnapshotSummary[]>([]);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<'loading' | 'ready' | 'failed'>('loading');
  const [error, setError] = React.useState<ManageErrorState | null>(null);
  const [mode, setMode] = React.useState<FormMode>('view');
  const [draft, setDraft] = React.useState<TeamDraft>(emptyDraft);
  const [busy, setBusy] = React.useState<'create' | 'save' | 'clone' | 'archive' | null>(null);
  const [confirmArchive, setConfirmArchive] = React.useState(false);

  const selected = teams.find((team) => team.id === selectedId) ?? null;
  const selectedIdRef = React.useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const selectTeam = React.useCallback(async (team: WorkspaceTeam) => {
    setSelectedId(team.id);
    setMode('view');
    setConfirmArchive(false);
    setError(null);
    try {
      const history = await client.snapshots(team.id, { directory });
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
      const [nextTeams, nextDefinitions, nextWorkflows] = await Promise.all([
        client.list({ directory }),
        library.listDefinitions({ directory }),
        workflows.list({ directory }),
      ]);
      setTeams(nextTeams);
      setDefinitions(nextDefinitions.filter((definition) => definition.lifecycle === 'active'));
      setWorkflowList(nextWorkflows);
      setStatus('ready');
      const wanted = preferredId ?? selectedIdRef.current;
      const preferred = nextTeams.find((team) => team.id === wanted) ?? nextTeams[0] ?? null;
      if (preferred) {
        await selectTeam(preferred);
      } else {
        setSelectedId(null);
        setSnapshots([]);
      }
    } catch (caught) {
      setStatus('failed');
      setError(toManageError(caught instanceof Error ? caught : new Error(String(caught))));
    }
  }, [client, directory, library, selectTeam, workflows]);

  React.useEffect(() => {
    void reload();
  }, [reload]);

  const startCreate = () => {
    setMode('create');
    setConfirmArchive(false);
    setError(null);
    const base = emptyDraft();
    if (workflowList.length === 1) base.workflowId = workflowList[0].id;
    setDraft(base);
  };

  const startEdit = () => {
    if (!selected) return;
    setMode('edit');
    setConfirmArchive(false);
    setError(null);
    setDraft({
      name: selected.name,
      displayName: selected.displayName,
      description: selected.description ?? '',
      workflowId: selected.workflow.definitionId,
      executionMode: selected.executionMode,
      maxMembers: selected.caps.maxMembers === undefined ? '' : String(selected.caps.maxMembers),
      memberIds: selected.members.map((member) => member.agentDefinitionId),
      leadMemberKey: selected.lead.memberKey,
    });
  };

  const toggleMember = (definition: AgentLibraryDefinition, checked: boolean) => {
    setDraft((current) => {
      const memberIds = checked
        ? [...current.memberIds, definition.id]
        : current.memberIds.filter((id) => id !== definition.id);
      const inputs = teamMemberInputs({ ...current, memberIds }, definitions);
      const leadMemberKey = inputs.some((member) => member.key === current.leadMemberKey)
        ? current.leadMemberKey
        : inputs[0]?.key ?? '';
      return { ...current, memberIds, leadMemberKey };
    });
  };

  const draftMembers = teamMemberInputs(draft, definitions);
  const canSubmit = draftMembers.length > 0
    && draft.leadMemberKey !== ''
    && draft.workflowId !== ''
    && (mode === 'edit' || (draft.name.trim() !== '' && draft.displayName.trim() !== ''));

  const submit = async () => {
    if (!canSubmit || busy) return;
    const workflow = workflowList.find((entry) => entry.id === draft.workflowId);
    if (!workflow) {
      setError({ status: null, code: 'workflow_required', message: t('settings.manage.teams.required') });
      return;
    }
    const caps = draft.maxMembers.trim() === ''
      ? undefined
      : { maxMembers: Number(draft.maxMembers) };
    const workflowRef = { definitionId: workflow.id, definitionVersion: workflow.definitionVersion };
    const description = draft.description.trim();
    setBusy(mode === 'create' ? 'create' : 'save');
    setError(null);
    try {
      let next: WorkspaceTeam | null = null;
      if (mode === 'create') {
        const input: WorkspaceTeamCreateInput = {
          name: draft.name.trim(),
          displayName: draft.displayName.trim(),
          scope: 'personal',
          leadMemberKey: draft.leadMemberKey,
          members: draftMembers,
          workflow: workflowRef,
          executionMode: draft.executionMode,
        };
        if (description) input.description = description;
        if (caps) input.caps = caps;
        next = await client.create(input, { directory });
      } else if (selected) {
        const input: WorkspaceTeamUpdateInput = {
          displayName: draft.displayName.trim(),
          description,
          leadMemberKey: draft.leadMemberKey,
          members: draftMembers,
          workflow: workflowRef,
          executionMode: draft.executionMode,
        };
        if (caps) input.caps = caps;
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

  const workflowOptions = workflowList.map((workflow) => ({
    value: workflow.id,
    label: `${workflow.displayName} · ${t('settings.agents.library.versionValue', { version: workflow.definitionVersion })}`,
  }));

  const form = mode !== 'view' ? (
    <SettingsSection
      divider={false}
      title={mode === 'create' ? t('settings.manage.teams.new') : t('settings.manage.teams.section.details')}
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

        <SettingsFieldRow label={t('settings.manage.field.workflow')}>
          <Select
            value={draft.workflowId}
            onValueChange={(value) => setDraft({ ...draft, workflowId: value })}
          >
            <SelectTrigger className="w-fit min-w-[12rem]">
              <SelectValue placeholder={t('settings.manage.teams.required')} />
            </SelectTrigger>
            <SelectContent>
              {workflowOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsFieldRow>

        <SettingsFieldRow
          label={t('settings.manage.field.executionMode')}
        >
          <SettingsChipGroup
            aria-label={t('settings.manage.field.executionMode')}
            value={draft.executionMode}
            onChange={(value) => setDraft({ ...draft, executionMode: value })}
            options={[
              { value: 'parallel', label: t('settings.manage.teams.mode.parallel') },
              { value: 'serial', label: t('settings.manage.teams.mode.serial') },
            ]}
          />
        </SettingsFieldRow>

        <SettingsFieldRow label={t('settings.manage.field.maxMembers')}>
          <Input
            value={draft.maxMembers}
            onChange={(event) => setDraft({ ...draft, maxMembers: event.target.value.replace(/[^0-9]/g, '') })}
            inputMode="numeric"
            placeholder="—"
            aria-label={t('settings.manage.field.maxMembers')}
            className="h-8 w-24"
          />
        </SettingsFieldRow>

        <div className="space-y-1">
          <div className="typography-ui-label text-foreground">{t('settings.manage.field.members')}</div>
          <div className="pt-1">
            {definitions.length === 0 ? (
              <p className="typography-meta text-muted-foreground">{t('settings.manage.teams.noMembers')}</p>
            ) : (
              definitions.map((definition) => (
                <SettingsCheckboxRow
                  key={definition.id}
                  checked={draft.memberIds.includes(definition.id)}
                  onChange={(checked) => toggleMember(definition, checked)}
                  label={definition.displayName}
                  description={definition.agentName}
                  disabled={!draft.memberIds.includes(definition.id) && draft.memberIds.length >= MAX_TEAM_MEMBERS}
                />
              ))
            )}
          </div>
        </div>

        <SettingsFieldRow
          label={t('settings.manage.field.lead')}
        >
          <Select
            value={draft.leadMemberKey}
            onValueChange={(value) => setDraft({ ...draft, leadMemberKey: value })}
            disabled={draftMembers.length === 0}
          >
            <SelectTrigger className="w-fit min-w-[10rem]">
              <SelectValue placeholder={t('settings.manage.teams.required')} />
            </SelectTrigger>
            <SelectContent>
              {draftMembers.map((member) => (
                <SelectItem key={member.key} value={member.key}>{member.key}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsFieldRow>

        {error ? <ManageErrorBox error={error} /> : null}

        <div className="flex items-center gap-2">
          <Button size="xs" className="!font-normal" disabled={!canSubmit || busy !== null} onClick={() => void submit()}>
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
                  {busy === 'archive' ? t('settings.common.actions.saving') : t('settings.manage.teams.confirmArchiveAction')}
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
            <p className="w-full typography-meta text-muted-foreground">{t('settings.manage.teams.archivedNote')}</p>
          ) : null}
        </div>
        <div className="grid gap-4 @xl:grid-cols-2">
          <ManageDetail label={t('settings.manage.field.name')}>
            <ManageCode value={selected.name} />
          </ManageDetail>
          <ManageDetail label={t('settings.manage.field.workflow')}>
            {selected.workflow.definitionId} · {t('settings.agents.library.versionValue', { version: selected.workflow.definitionVersion })}
          </ManageDetail>
          <ManageDetail label={t('settings.manage.field.lead')}>
            <ManageCode value={selected.lead.memberKey} />
          </ManageDetail>
          <ManageDetail label={t('settings.manage.field.executionMode')}>
            {t(selected.executionMode === 'serial' ? 'settings.manage.teams.mode.serial' : 'settings.manage.teams.mode.parallel')}
          </ManageDetail>
          <ManageDetail label={t('settings.manage.field.maxMembers')}>
            {selected.caps.maxMembers ?? '—'}
          </ManageDetail>
          <ManageDetail label={t('settings.manage.field.members')}>
            {selected.members.length}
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
        </div>
        <div className="mt-4 space-y-0.5">
          {selected.members.map((member) => (
            <div key={member.key} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5">
              <span className="typography-ui-label text-foreground">{member.key}</span>
              <span className="typography-micro truncate text-muted-foreground">{member.agentName}</span>
              {member.key === selected.lead.memberKey ? (
                <ManageBadge>{t('settings.manage.field.lead')}</ManageBadge>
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
      title={t('settings.page.manageTeams.title')}
      description={t('settings.page.manageTeams.description')}
      headerEnd={mode === 'view' ? (
        <Button size="xs" className="!font-normal" onClick={startCreate} disabled={busy !== null}>
          {t('settings.manage.teams.new')}
        </Button>
      ) : undefined}
    >
      {error && status !== 'failed' ? <div className="mb-4"><ManageErrorBox error={error} /></div> : null}
      {status === 'loading' ? <ManageLoading /> : null}
      {status === 'failed' && error ? <ManageErrorBox error={error} onRetry={() => void reload()} /> : null}
      {status === 'ready' ? (
        <div className="grid grid-cols-1 gap-6 @3xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]" data-manage-teams="true" data-settings-item="manage.teams">
          <div className="min-w-0 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="typography-meta text-muted-foreground">{teams.length}</span>
              <Button size="xs" variant="ghost" className="!font-normal" onClick={() => void reload(selectedId)}>
                {t('settings.skills.catalog.page.actions.refreshTitle')}
              </Button>
            </div>
            {teams.length === 0 ? (
              <ManageEmpty title={t('settings.manage.teams.empty.title')} description={t('settings.manage.teams.empty.description')} />
            ) : (
              <div className="space-y-0.5">
                {teams.map((team) => (
                  <button
                    key={team.id}
                    type="button"
                    data-manage-team={team.id}
                    onClick={() => void selectTeam(team)}
                    className={cn(
                      'flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-start transition-colors',
                      selectedId === team.id ? 'bg-interactive-selection' : 'hover:bg-interactive-hover',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate typography-ui-label text-foreground">{team.displayName}</span>
                      <ManageBadge>{t(scopeKey(team.scope))}</ManageBadge>
                      <ManageBadge>{t(lifecycleKey(team.lifecycle))}</ManageBadge>
                    </span>
                    <span className="truncate typography-micro text-muted-foreground">
                      {team.name} · {t('settings.agents.library.versionValue', { version: team.definitionVersion })}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="min-w-0">
            {mode !== 'view' ? form : selected ? detail : (
              <p className="py-10 text-center typography-meta text-muted-foreground">{t('settings.manage.teams.select')}</p>
            )}
          </div>
        </div>
      ) : null}
    </SettingsPageLayout>
  );
};
