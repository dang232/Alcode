import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/**
 * Composer control that opens Agent Workspace mode. A toggle: while the mode
 * is on screen it stays pressed and the next click leaves the mode.
 */
export const AgentWorkspaceButton = React.memo(function AgentWorkspaceButton({
  footerIconButtonClass,
  iconSizeClass,
  active,
  onClick,
  withTooltip = false,
}: {
  footerIconButtonClass: string;
  iconSizeClass: string;
  active: boolean;
  onClick: () => void;
  withTooltip?: boolean;
}): React.ReactNode {
  const { t } = useI18n();
  const label = active ? t('chat.agentWorkspace.launcher.closeAria') : t('chat.agentWorkspace.launcher.openAria');
  const button = (
    <button
      type="button"
      className={cn(footerIconButtonClass, active && 'bg-interactive-selection text-foreground')}
      onClick={onClick}
      aria-label={label}
      aria-pressed={active}
      {...(withTooltip ? {} : { title: label })}
    >
      <Icon name="team" className={cn(iconSizeClass, 'text-current')} aria-hidden="true" />
    </button>
  );

  return withTooltip ? (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>{label}</TooltipContent>
    </Tooltip>
  ) : button;
});
