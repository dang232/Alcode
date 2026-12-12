import React from 'react';

import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { SettingsSection } from '@/components/sections/shared/SettingsSection';
import { WorkspaceUsageSection } from '@/components/sections/usage/WorkspaceUsageSection';
import type { WorkspaceUsageList } from '@/lib/agent-workspace/agentWorkspaceUsage';

/**
 * Manage → Workspace usage.
 *
 * The accounting is not recomputed here: `WorkspaceUsageSection` reads the same
 * `/api/agent-workspace/usage` snapshot the run record and Usage page use. The
 * provider quota view stays on its own page and is reached by a link.
 */
interface ManageUsagePageProps {
  /** Injected in tests and the isolated harness; the real usage route is read otherwise. */
  loadUsage?: () => Promise<WorkspaceUsageList>;
}

export const ManageUsagePage: React.FC<ManageUsagePageProps> = ({ loadUsage }) => {
  const { t } = useI18n();
  return (
    <SettingsPageLayout
      title={t('settings.page.manageUsage.title')}
      description={t('settings.page.manageUsage.description')}
      headerEnd={(
        <Button size="xs" variant="outline" className="!font-normal" onClick={() => useUIStore.getState().setSettingsPage('usage')}>
          {t('settings.manage.usage.openProvider')}
        </Button>
      )}
    >
      <div data-settings-item="manage.workspace-usage">
        <WorkspaceUsageSection {...(loadUsage ? { loadUsage } : {})} />
      </div>
      <SettingsSection title={t('settings.manage.usage.providerTitle')} description={t('settings.manage.usage.accountingNote')}>
        <Button size="xs" variant="ghost" className="!font-normal" onClick={() => useUIStore.getState().setSettingsPage('usage')}>
          {t('settings.manage.usage.openProvider')}
        </Button>
      </SettingsSection>
    </SettingsPageLayout>
  );
};
