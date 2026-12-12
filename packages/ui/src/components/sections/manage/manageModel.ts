import { getCurrentIntlLocale, type I18nKey } from '@/lib/i18n';
import { AgentWorkspaceHttpError } from '@/lib/agent-workspace/agentWorkspaceHttp';

/** The error shape every Manage page renders; a server code is kept verbatim. */
export interface ManageErrorState {
  status: number | null;
  code: string | null;
  message: string;
}

export const toManageError = (error: Error): ManageErrorState => {
  if (error instanceof AgentWorkspaceHttpError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  return { status: null, code: null, message: error.message };
};

export const manageErrorReasonKey = (error: ManageErrorState): I18nKey => {
  if (error.code === 'invalid_response') return 'settings.manage.common.errorInvalidResponse';
  if (error.status === 404) return 'settings.agents.library.error.notFound';
  if (error.status === 409) return 'settings.agents.library.error.conflict';
  if (error.status === 422) return 'settings.agents.library.error.invalid';
  return 'settings.agents.library.error.unavailable';
};

/** Comma-separated form values, trimmed, without empty entries. */
export const splitList = (value: string): string[] => (
  value.split(',').map((entry) => entry.trim()).filter(Boolean)
);

export const formatManageTimestamp = (timestamp: number | null | undefined): string => {
  if (timestamp === null || timestamp === undefined || !Number.isFinite(timestamp)) return '—';
  return new Date(timestamp).toLocaleString(getCurrentIntlLocale());
};
