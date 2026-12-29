/**
 * Collapsible Paper & Ink `"Context compacted"` turn divider for Codex and Pi
 * compacted context records, folding multi-page local compaction summaries
 * behind a quiet centered hairline button.
 */

import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import type { ParsedCompactedMessage } from '../../shared/herdr-compaction.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'

export function HerdrCompactedDivider({
  compacted,
}: {
  compacted: ParsedCompactedMessage
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const hasSummary = Boolean(compacted.summary)
  const label = t('herdr.compacted.label')

  if (!hasSummary) {
    return (
      <div
        data-compacted-divider="true"
        data-reading-id={compacted.id}
        className="my-1.5 flex items-center gap-3 text-[11px] text-subtle select-none"
      >
        <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
        <span className="flex-none font-mono tracking-[0.01em]">{label}</span>
        <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
      </div>
    )
  }

  return (
    <section
      data-compacted-divider="true"
      data-compacted-expandable="true"
      data-reading-id={compacted.id}
      aria-label={label}
      className="my-1.5 flex flex-col gap-2"
    >
      <div className="flex items-center gap-3 text-[11px] text-subtle select-none">
        <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="inline-flex flex-none items-center gap-1 rounded-pill border border-hairline bg-paper px-2.5 py-0.5 font-mono text-[11px] text-muted hover:bg-menu-hover hover:text-ink transition-colors duration-micro ease-standard"
        >
          <ChevronRight
            size={11}
            aria-hidden="true"
            className={cn(
              'transition-transform duration-quick ease-vela-out motion-reduce:transition-none',
              open && 'rotate-90',
            )}
          />
          <span>{label}</span>
        </button>
        <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
      </div>
      <Collapsible open={open}>
        <div
          data-compacted-summary="true"
          className="max-h-[320px] overflow-auto rounded-[10px] border border-hairline bg-paper px-3.5 py-2.5 text-[12px] leading-[1.55] text-muted whitespace-pre-wrap break-words selectable"
        >
          {compacted.summary}
        </div>
      </Collapsible>
    </section>
  )
}
