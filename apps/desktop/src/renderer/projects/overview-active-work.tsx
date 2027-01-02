/**
 * Lightweight collapsible `Active Work` projection strip inside
 * `Overview → Threads`.
 *
 * Strictly adheres to Anti-Regression #1 & #5:
 * - Renders STRICTLY ONLY when `activeWork` exists in `/channel_private/`
 * - ZERO greeting/hero block, ZERO placeholder when absent
 * - Compact hairline disclosure showing bounded preview + one-click
 *   `Open in Memory` jump to Project Settings › Memory.
 */

import { ChevronRight, FileText } from 'lucide-react'
import { useState } from 'react'
import type { ProjectActiveWorkProjection } from '../../shared/projects-bridge.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'

export function OverviewActiveWork({
  activeWork,
  onOpenMemory,
}: {
  activeWork?: ProjectActiveWorkProjection
  onOpenMemory?: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)

  if (!activeWork) return null

  return (
    <section
      className="rounded-[10px] border border-hairline bg-surface-subtle/60 overflow-hidden"
      data-overview-active-work="true"
      aria-label={t('projects.activeWork.heading')}
    >
      <button
        type="button"
        className="w-full flex items-center justify-between gap-2 h-[32px] px-2.5 border-0 bg-transparent text-left cursor-default hover:bg-fill-quiet/60"
        aria-expanded={open}
        data-overview-active-work-toggle="true"
        onClick={() => setOpen((prev) => !prev)}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <ChevronRight
            size={12.5}
            className={cn(
              'flex-none text-subtle transition-transform duration-[180ms] ease-vela-spring',
              open && 'rotate-90',
            )}
            aria-hidden="true"
          />
          <FileText
            size={12.5}
            className="flex-none text-muted"
            aria-hidden="true"
          />
          <span className="text-[12px] font-medium text-ink truncate">
            {t('projects.activeWork.heading')}
          </span>
        </div>
        <span className="text-[11px] font-mono text-subtle tabular-nums flex-none">
          {t('projects.activeWork.lineCount', { count: activeWork.totalLines })}
        </span>
      </button>

      <Collapsible open={open}>
        <div className="px-3 pb-2.5 pt-1.5 border-t border-t-hairline flex flex-col gap-2">
          {activeWork.description ? (
            <p className="m-0 text-[11.5px] text-subtle leading-[1.4]">
              {activeWork.description}
            </p>
          ) : null}
          <div
            className="max-h-[180px] overflow-y-auto text-[12px] leading-[1.5] text-muted whitespace-pre-wrap break-words selectable"
            data-overview-active-work-preview="true"
          >
            {activeWork.preview || t('projects.activeWork.emptyPreview')}
          </div>
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span className="font-mono text-[10.5px] text-subtle truncate">
              {activeWork.filename}
            </span>
            {onOpenMemory ? (
              <button
                type="button"
                className="vela-tactile inline-flex items-center justify-center h-[23px] px-2 border border-hairline rounded-[6px] bg-paper text-ink text-[11.5px] font-medium whitespace-nowrap cursor-default hover:bg-fill-quiet hover:border-paper-edge"
                data-overview-active-work-open-memory="true"
                onClick={onOpenMemory}
              >
                {t('projects.activeWork.openInMemory')}
              </button>
            ) : null}
          </div>
        </div>
      </Collapsible>
    </section>
  )
}
