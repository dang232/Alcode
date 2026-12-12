import React from "react"

import { useI18n } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { workspaceStatusItemKeys, type WorkspaceStatusItem } from "@/lib/workspace/workspaceLabels"

/**
 * A responsive row of Agent Workspace status labels.
 *
 * It wraps instead of overflowing, lets a long translated label truncate, and
 * uses logical (not left/right) layout so the same row reads correctly in
 * Arabic or Hebrew. The workspace view composes it from the live store.
 */
export function WorkspaceStatusStrip({
  items,
  className,
}: {
  items: readonly WorkspaceStatusItem[]
  className?: string
}): React.ReactNode {
  const { t } = useI18n()

  return (
    <div
      className={cn("flex min-w-0 flex-wrap items-center gap-1.5", className)}
      data-workspace-status-strip="true"
    >
      {items.map((item, itemIndex) => (
        <span
          key={`${item.kind}-${itemIndex}`}
          className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 rounded-md border border-border bg-[var(--surface-elevated)] px-1.5 py-0.5 text-start typography-micro text-muted-foreground"
          data-workspace-status-kind={item.kind}
        >
          {workspaceStatusItemKeys(item).map((key, keyIndex) => (
            <span key={key} className={cn("truncate", keyIndex > 0 && "text-foreground/80")}>
              {t(key)}
            </span>
          ))}
        </span>
      ))}
    </div>
  )
}
