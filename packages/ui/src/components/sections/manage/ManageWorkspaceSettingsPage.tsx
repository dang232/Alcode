import React from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ModelSelector } from '@/components/sections/agents/ModelSelector';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useI18n } from '@/lib/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { useSettingsDirectory } from '@/hooks/useSettingsDirectory';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { SettingsSection, SettingsFieldRow, SettingsCheckboxRow, SETTINGS_SELECT_TRIGGER_CLASS } from '@/components/sections/shared/SettingsSection';
import { loadDesktopSettings, updateDesktopSettings } from '@/lib/persistence';
import type { DesktopSettings } from '@/lib/desktop';
import { workspaceTeamClient, type WorkspaceTeamClient } from '@/lib/agent-workspace/agentWorkspaceTeams';
import { createWorkspaceWorkflowClient, type WorkspaceWorkflowClient } from '@/lib/agent-workspace/agentWorkspaceWorkflows';
import {
  DEFAULT_WORKSPACE_PREFERENCES,
  type WorkspacePreferences,
  type WorkspaceOutputFormat,
} from '@/lib/workspace/workspacePreferences';

interface ManageWorkspaceSettingsPageProps {
  loadSettings?: () => Promise<DesktopSettings | null>;
  saveSettings?: (changes: Partial<DesktopSettings>) => Promise<void>;
  teams?: Pick<WorkspaceTeamClient, 'list'>;
  workflows?: Pick<WorkspaceWorkflowClient, 'list'>;
  directory?: string | null;
}

const isWorkspaceOutputFormat = (value: string): value is WorkspaceOutputFormat => (
  value === 'markdown' || value === 'json' || value === 'files'
);

const toNumber = (value: string, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const fromSettings = (settings: DesktopSettings | null): WorkspacePreferences => ({
  ...DEFAULT_WORKSPACE_PREFERENCES,
  ...(settings?.workspaceSettings ?? {}),
});

/**
 * The agent form's model editor bound to a `provider/model` string: blank
 * means not set, so the workspace default chain (defaultModel, pinned agent
 * model) applies. Fetched providers and models come from the same live
 * catalog the composer picker uses.
 */
const ModelBindingSelect: React.FC<{
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}> = ({ value, onChange, disabled = false }) => {
  const slash = value.indexOf('/');
  const providerId = slash <= 0 ? '' : value.slice(0, slash);
  const modelId = slash <= 0 ? '' : value.slice(slash + 1);
  return (
    <div className={disabled ? 'pointer-events-none opacity-60' : undefined}>
      <ModelSelector
        providerId={providerId}
        modelId={modelId}
        onChange={(providerID, modelID) => onChange(providerID !== '' && modelID !== '' ? `${providerID}/${modelID}` : '')}
      />
    </div>
  );
};

export const ManageWorkspaceSettingsPage: React.FC<ManageWorkspaceSettingsPageProps> = ({
  loadSettings,
  saveSettings,
  teams: injectedTeams,
  workflows: injectedWorkflows,
  directory: injectedDirectory,
}) => {
  const { t } = useI18n();
  const settingsDirectory = useSettingsDirectory();
  const directory = injectedDirectory === undefined ? settingsDirectory : injectedDirectory;
  const load = loadSettings ?? loadDesktopSettings;
  const save = saveSettings ?? (async (changes: Partial<DesktopSettings>) => {
    await updateDesktopSettings(changes);
  });
  const teamClient = injectedTeams ?? workspaceTeamClient;
  const workflowClient = React.useMemo(
    () => injectedWorkflows ?? createWorkspaceWorkflowClient(),
    [injectedWorkflows],
  );
  const [preferences, setPreferences] = React.useState<WorkspacePreferences>(DEFAULT_WORKSPACE_PREFERENCES);
  const [projects, setProjects] = React.useState<Array<{ id: string; label: string }>>([]);
  const [teamOptions, setTeamOptions] = React.useState<Array<{ id: string; name: string }>>([]);
  const [workflowOptions, setWorkflowOptions] = React.useState<Array<{ id: string; name: string }>>([]);
  const [status, setStatus] = React.useState<'loading' | 'ready' | 'saving' | 'saved' | 'failed'>('loading');

  React.useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const settings = await load();
        if (cancelled) return;
        setPreferences(fromSettings(settings));
        setProjects((settings?.projects ?? []).map((project) => ({
          id: project.id ?? project.path,
          label: project.label || project.path,
        })));
        if (directory) {
          const [teams, workflows] = await Promise.all([
            teamClient.list({ directory }).catch(() => []),
            workflowClient.list({ directory }).catch(() => []),
          ]);
          if (cancelled) return;
          setTeamOptions(teams.map((team) => ({ id: team.id, name: team.name })));
          setWorkflowOptions(workflows.map((workflow) => ({ id: workflow.id, name: workflow.name })));
        }
        setStatus('ready');
      } catch {
        if (!cancelled) setStatus('failed');
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [directory, load, teamClient, workflowClient]);

  const update = <K extends keyof WorkspacePreferences>(key: K, value: WorkspacePreferences[K]) => {
    setPreferences((current) => ({ ...current, [key]: value }));
  };

  const savePreferences = async () => {
    setStatus('saving');
    try {
      const next: WorkspacePreferences = {
        ...preferences,
        name: preferences.name.trim() || DEFAULT_WORKSPACE_PREFERENCES.name,
        mcpServerNames: preferences.mcpServerNames.map((entry) => entry.trim()).filter(Boolean),
      };
      await save({ workspaceSettings: next });
      const reloaded = await load();
      setPreferences(fromSettings(reloaded));
      setStatus('saved');
    } catch {
      setStatus('failed');
    }
  };

  return (
    <SettingsPageLayout
      title={t('settings.page.manageWorkspace.title')}
      description={t('settings.page.manageWorkspace.description')}
    >
      <div data-settings-item="manage.workspace-settings" data-workspace-settings-form="true">
        <SettingsSection title={t('settings.page.manageWorkspace.title')}>
          <SettingsFieldRow label={t('settings.projects.page.field.projectName')}>
            <Input data-workspace-field="name" value={preferences.name} onChange={(event) => update('name', event.target.value)} disabled={status === 'saving'} />
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.projects.page.field.projectIcon')}>
            <Input value={preferences.icon} onChange={(event) => update('icon', event.target.value)} disabled={status === 'saving'} />
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.common.field.description')}>
            <Input value={preferences.description} onChange={(event) => update('description', event.target.value)} disabled={status === 'saving'} />
          </SettingsFieldRow>
        </SettingsSection>

        <SettingsSection title={t('settings.page.manageWorkspace.title')}>
          <SettingsFieldRow label={t('settings.manage.workspace.defaultProject')}>
            <Select value={preferences.defaultProjectId || '__none__'} onValueChange={(value) => update('defaultProjectId', value === '__none__' ? '' : value)}>
              <SelectTrigger className={SETTINGS_SELECT_TRIGGER_CLASS}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">None</SelectItem>
                {projects.map((project) => <SelectItem key={project.id} value={project.id}>{project.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.alcode.defaults.field.defaultModel')}>
            <ModelBindingSelect
              value={preferences.defaultModel}
              onChange={(value) => update('defaultModel', value)}
              disabled={status === 'saving'}
            />
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.manage.workspace.modelTiers')}>
            <div className="flex flex-col gap-1.5">
              {(['simple', 'mid', 'extreme'] as const).map((tier) => (
                <div key={tier} className="flex items-center gap-2">
                  <span className="w-16 shrink-0 typography-micro font-semibold text-foreground" data-workspace-field={`tierLabel.${tier}`}>
                    {t(`settings.manage.workspace.tier.${tier}`)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <ModelBindingSelect
                      value={preferences.modelTiers[tier]}
                      onChange={(value) => update('modelTiers', { ...preferences.modelTiers, [tier]: value })}
                      disabled={status === 'saving'}
                    />
                  </div>
                </div>
              ))}
            </div>
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.manage.workspace.defaultVariant')}>
            <Input data-workspace-field="defaultVariant" value={preferences.defaultVariant} onChange={(event) => update('defaultVariant', event.target.value)} placeholder="high" disabled={status === 'saving'} />
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.manage.workspace.defaultTeam')}>
            <Select value={preferences.defaultTeam || '__none__'} onValueChange={(value) => update('defaultTeam', value === '__none__' ? '' : value)}>
              <SelectTrigger className={SETTINGS_SELECT_TRIGGER_CLASS}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">None</SelectItem>
                {teamOptions.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.manage.workspace.defaultWorkflow')}>
            <Select value={preferences.defaultWorkflow || '__none__'} onValueChange={(value) => update('defaultWorkflow', value === '__none__' ? '' : value)}>
              <SelectTrigger className={SETTINGS_SELECT_TRIGGER_CLASS}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">None</SelectItem>
                {workflowOptions.map((workflow) => <SelectItem key={workflow.id} value={workflow.id}>{workflow.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </SettingsFieldRow>
        </SettingsSection>

        <SettingsSection title={t('workspace.settings.voice')}>
          <SettingsFieldRow label={t('workspace.settings.voicePreset')}>
            <Select value={preferences.teamVoicePreset} onValueChange={(value) => update('teamVoicePreset', value as WorkspacePreferences['teamVoicePreset'])}>
              <SelectTrigger className={SETTINGS_SELECT_TRIGGER_CLASS}><SelectValue /></SelectTrigger>
              <SelectContent>
                {(['default', 'concise', 'warm', 'explanatory', 'custom'] as const).map((preset) => (
                  <SelectItem key={preset} value={preset}>{t(`workspace.settings.voicePreset.${preset}`)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsFieldRow>
          <SettingsFieldRow label={t('workspace.settings.voiceCustom')}>
            <Input
              data-workspace-field="teamVoice"
              value={preferences.teamVoice}
              onChange={(event) => update('teamVoice', event.target.value)}
              placeholder={t('workspace.settings.voiceHint')}
              disabled={status === 'saving'}
            />
          </SettingsFieldRow>
        </SettingsSection>

        <SettingsSection title={t('settings.manage.field.maxMembers')}>
          <SettingsFieldRow label={t('settings.manage.field.maxMembers')}>
            <Input type="number" min={1} value={preferences.maxParallelMembers} onChange={(event) => update('maxParallelMembers', Math.max(1, toNumber(event.target.value, 1)))} />
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.manage.workspace.maxTokens')}>
            <Input data-workspace-field="maxTokens" type="number" min={0} value={preferences.maxTokens} onChange={(event) => update('maxTokens', toNumber(event.target.value, 0))} disabled={status === 'saving'} />
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.manage.workspace.maxCost')}>
            <Input type="number" min={0} step="0.01" value={preferences.maxCostUsd} onChange={(event) => update('maxCostUsd', toNumber(event.target.value, 0))} />
          </SettingsFieldRow>
        </SettingsSection>

        <SettingsSection title={t('settings.manage.workspace.outputFormat')}>
          <SettingsFieldRow label={t('settings.manage.workspace.outputDirectory')}>
            <Input value={preferences.outputDirectory} onChange={(event) => update('outputDirectory', event.target.value)} disabled={status === 'saving'} />
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.manage.workspace.outputFormat')}>
            <Select value={preferences.outputFormat} onValueChange={(value) => {
              if (isWorkspaceOutputFormat(value)) update('outputFormat', value);
            }}>
              <SelectTrigger className={SETTINGS_SELECT_TRIGGER_CLASS}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="markdown">Markdown</SelectItem>
                <SelectItem value="json">JSON</SelectItem>
                <SelectItem value="files">Files</SelectItem>
              </SelectContent>
            </Select>
          </SettingsFieldRow>
          <SettingsFieldRow label={t('settings.manage.workspace.mcpDefaults')}>
            <Button size="xs" variant="outline" className="!font-normal" onClick={() => useUIStore.getState().setSettingsPage('mcp')} disabled={status === 'saving'}>
              {t('settings.page.manageTools.title')}
            </Button>
          </SettingsFieldRow>
          <SettingsCheckboxRow
            checked={preferences.notifications}
            onChange={(checked) => update('notifications', checked)}
            label={t('settings.notifications.page.delivery.enableLabel')}
          />
        </SettingsSection>

        <div className="flex items-center gap-3 pt-2">
          <Button data-workspace-save="true" size="xs" className="!font-normal" onClick={() => void savePreferences()} disabled={status === 'loading' || status === 'saving'}>
            {t('projectEditDialog.actions.save')}
          </Button>
          {status === 'saved' ? <span role="status" className="text-xs text-muted-foreground">{t('settings.manage.workspace.saved')}</span> : null}
          {status === 'failed' ? <span role="status" className="text-xs text-destructive">{t('settings.manage.workspace.saveFailed')}</span> : null}
        </div>
      </div>
    </SettingsPageLayout>
  );
};
