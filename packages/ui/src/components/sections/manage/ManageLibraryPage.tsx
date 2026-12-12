import React from 'react';

import { useSettingsDirectory } from '@/hooks/useSettingsDirectory';
import { useUIStore } from '@/stores/useUIStore';
import { useAgentsStore } from '@/stores/useAgentsStore';
import { AgentLibraryPanel } from '@/components/sections/agents/AgentLibraryPanel';
import type { AgentLibraryClient } from '@/lib/agentLibrary';
import type { AgentEntityEnvelope } from '@/stores/useAgentsStore';

interface ManageLibraryPageProps {
  client?: AgentLibraryClient;
  directory?: string | null;
  onEditCurrent?: (agentName: string) => void;
  /** Injected in tests and the isolated harness; the store reader is used otherwise. */
  fetchCurrentConfig?: (agentName: string, directory?: string | null) => Promise<AgentEntityEnvelope | null>;
}

/**
 * Manage → Agent Library.
 *
 * This is the same library surface Settings → Agents shows when no agent is
 * selected (`AgentLibraryPanel`), not a second editor: metadata and versions
 * are edited in place, while "Edit instructions and model" switches to the
 * existing agent form through the page change the panel already exposes.
 */
export const ManageLibraryPage: React.FC<ManageLibraryPageProps> = ({
  client,
  directory: injectedDirectory,
  onEditCurrent,
  fetchCurrentConfig: injectedFetchCurrentConfig,
}) => {
  const settingsDirectory = useSettingsDirectory();
  const directory = injectedDirectory === undefined ? settingsDirectory : injectedDirectory;
  const fetchAgentEntity = useAgentsStore((state) => state.fetchAgentEntity);
  const fetchCurrentConfig = injectedFetchCurrentConfig ?? fetchAgentEntity;

  const openEditor = React.useCallback((agentName: string) => {
    if (onEditCurrent) {
      onEditCurrent(agentName);
      return;
    }
    useAgentsStore.getState().setAgentDraft(null);
    useAgentsStore.getState().setSelectedAgent(agentName);
    useUIStore.getState().setSettingsPage('agents');
  }, [onEditCurrent]);

  return (
    <div className="h-full" data-manage-library="true" data-settings-item="manage.agent-library">
      <AgentLibraryPanel
        {...(client ? { client } : {})}
        directory={directory}
        fetchCurrentConfig={fetchCurrentConfig}
        onEditCurrent={openEditor}
      />
    </div>
  );
};
