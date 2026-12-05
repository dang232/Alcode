import React from 'react';

import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { useSettingsDirectory } from '@/hooks/useSettingsDirectory';
import { useUIStore } from '@/stores/useUIStore';
import {
  selectMcpServersForDirectory,
  useMcpConfigStore,
} from '@/stores/useMcpConfigStore';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { SettingsSection } from '@/components/sections/shared/SettingsSection';
import { cn } from '@/lib/utils';
import {
  ManageBadge,
  ManageDetail,
  ManageEmpty,
  ManageHint,
  ManageLoading,
  ManageCode,
} from './manageUi';

/** The fields this page reads from a configured MCP server. */
interface ManageMcpServerView {
  name: string;
  type?: string;
  disabled?: boolean;
  command?: string[];
  url?: string;
}

interface ManageToolsPageProps {
  /** Injected in tests and the isolated harness; the page reads the store otherwise. */
  servers?: ManageMcpServerView[];
  directory?: string | null;
}

const commandText = (server: ManageMcpServerView): string => (
  server.command && server.command.length > 0 ? server.command.join(' ') : '—'
);

const typeLabel = (
  server: ManageMcpServerView,
  t: (key: 'settings.mcp.sidebar.serverType.localTitle' | 'settings.mcp.sidebar.serverType.remoteTitle') => string,
): string | null => {
  if (server.type === 'local') return t('settings.mcp.sidebar.serverType.localTitle');
  if (server.type === 'remote') return t('settings.mcp.sidebar.serverType.remoteTitle');
  return null;
};

export const ManageToolsPage: React.FC<ManageToolsPageProps> = ({
  servers: injectedServers,
  directory: injectedDirectory,
}) => {
  const { t } = useI18n();
  const settingsDirectory = useSettingsDirectory();
  const directory = injectedDirectory === undefined ? settingsDirectory : injectedDirectory;
  const storedServers = useMcpConfigStore((state) => selectMcpServersForDirectory(state, directory));
  const isLoading = useMcpConfigStore((state) => state.isLoading);

  React.useEffect(() => {
    if (injectedServers !== undefined) return;
    void useMcpConfigStore.getState().loadMcpConfigs({ directory });
  }, [directory, injectedServers]);

  const servers: ManageMcpServerView[] = injectedServers ?? storedServers;

  const openMcp = React.useCallback((name?: string) => {
    if (name) useMcpConfigStore.getState().setSelectedMcp(name);
    useUIStore.getState().setSettingsPage('mcp');
  }, []);

  return (
    <SettingsPageLayout
      title={t('settings.page.manageTools.title')}
      description={t('settings.page.manageTools.description')}
      headerEnd={(
        <Button size="xs" className="!font-normal" onClick={() => openMcp()}>
          {t('settings.manage.tools.openSettings')}
        </Button>
      )}
    >
      <SettingsSection
        divider={false}
        title={t('settings.manage.tools.servers')}
        description={t('settings.manage.tools.note')}
        settingsItem="manage.tools"
        titleAccessory={<ManageBadge>{servers.length}</ManageBadge>}
      >
        {injectedServers === undefined && isLoading && servers.length === 0 ? (
          <ManageLoading />
        ) : servers.length === 0 ? (
          <ManageEmpty title={t('settings.manage.tools.empty')} />
        ) : (
          <div className="space-y-1" data-manage-tools="true">
            {servers.map((server) => (
              <div key={server.name} className="flex min-w-0 flex-wrap items-center gap-2 rounded-md px-2 py-1.5">
                <span className="typography-ui-label min-w-0 flex-1 truncate text-foreground">{server.name}</span>
                <ManageBadge>{typeLabel(server, t) ?? '—'}</ManageBadge>
                <span
                  className={cn(
                    'typography-micro shrink-0',
                    server.disabled ? 'text-muted-foreground' : 'text-[var(--status-success)]',
                  )}
                >
                  {t(server.disabled ? 'settings.manage.tools.disabled' : 'settings.manage.tools.enabled')}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  className="!font-normal"
                  aria-label={t('settings.manage.tools.openServer', { name: server.name })}
                  onClick={() => openMcp(server.name)}
                >
                  {t('settings.manage.tools.open')}
                </Button>
                <div className="grid w-full gap-2 @xl:grid-cols-2">
                  {server.type === 'local' ? (
                    <ManageDetail label={t('settings.mcp.page.connection.command')}>
                      <ManageCode value={commandText(server)} />
                    </ManageDetail>
                  ) : (
                    <ManageDetail label={t('settings.manage.tools.url')}>
                      <ManageCode value={server.url ?? '—'} />
                    </ManageDetail>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        <ManageHint>{t('settings.manage.tools.singleSurface')}</ManageHint>
      </SettingsSection>
    </SettingsPageLayout>
  );
};
