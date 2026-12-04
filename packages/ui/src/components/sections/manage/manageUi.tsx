import React from 'react';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import {
  SETTINGS_FIELD_LABEL_CLASS,
  SETTINGS_HELPER_CLASS,
} from '@/components/sections/shared/SettingsSection';
import { manageErrorReasonKey, type ManageErrorState } from './manageModel';

export const ManageLoading: React.FC = () => {
  const { t } = useI18n();
  return (
    <p className="py-8 text-center typography-meta text-muted-foreground">{t('settings.manage.common.loading')}</p>
  );
};

export const ManageEmpty: React.FC<{ title: string; description?: string }> = ({ title, description }) => (
  <div className="px-2 py-10 text-center">
    <Icon name="stack" className="mx-auto mb-3 h-8 w-8 opacity-50" />
    <p className="typography-ui-label text-muted-foreground">{title}</p>
    {description ? <p className="mt-1 typography-meta text-muted-foreground">{description}</p> : null}
  </div>
);

export const ManageErrorBox: React.FC<{ error: ManageErrorState; onRetry?: () => void }> = ({
  error,
  onRetry,
}) => {
  const { t } = useI18n();
  return (
    <div
      role="alert"
      className="rounded-md bg-[var(--status-error-background)] p-3 typography-meta text-[var(--status-error)]"
      data-manage-error={error.code ?? 'request_failed'}
    >
      <p className="font-medium">{t('settings.agents.library.error.title')}</p>
      {error.status !== null ? (
        <p className="mt-1">{t('settings.manage.common.errorStatus', { status: error.status })}</p>
      ) : null}
      <p className="mt-1">{t(manageErrorReasonKey(error))}</p>
      {error.message ? <p className="mt-1 break-words opacity-80">{error.message}</p> : null}
      {onRetry ? (
        <Button variant="ghost" size="xs" className="mt-2 !font-normal" onClick={onRetry}>
          {t('settings.projects.setup.retry')}
        </Button>
      ) : null}
    </div>
  );
};

export const ManageBadge: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="typography-micro shrink-0 rounded bg-muted px-1 leading-none pb-px text-muted-foreground">
    {children}
  </span>
);

export const ManageDetail: React.FC<{ label: React.ReactNode; children: React.ReactNode }> = ({
  label,
  children,
}) => (
  <div className="min-w-0 space-y-0.5">
    <div className={SETTINGS_FIELD_LABEL_CLASS}>{label}</div>
    <div className="typography-meta min-w-0 break-words text-foreground">{children}</div>
  </div>
);

export const ManageCode: React.FC<{ value: string }> = ({ value }) => (
  <code className="typography-code break-all text-foreground">{value}</code>
);

export const ManageHint: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className={SETTINGS_HELPER_CLASS}>{children}</p>
);
