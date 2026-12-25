/**
 * Structured context preview for `HerdrApprovalCard`: title + queue counter (`1 of 3`),
 * description lines, foldable command preview (>12 lines -> `Show all N lines` + hover `Copy`),
 * notes, and raw screen fallback.
 */

import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { countCommandDisplayRows } from '../../shared/herdr-approval-scroll.ts'
import type { HerdrApprovalContext } from '../../shared/herdr-interactions.ts'
import { styles as cardStyles } from '../components/approval-card-styles.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'

const APPROVAL_COMMAND_FOLD_LINES = 12

function keyedLines(
  lines: readonly string[],
): Array<{ key: string; text: string }> {
  const counts = new Map<string, number>()
  return lines.map((text) => {
    const seen = counts.get(text) ?? 0
    counts.set(text, seen + 1)
    return { key: `${text}::${seen}`, text }
  })
}

export function HerdrApprovalContextView({
  context,
}: {
  context: HerdrApprovalContext
}) {
  const { t } = useI18n()
  const [expandedCmd, setExpandedCmd] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const command = context.command
  const shownCommand = command
    ? `${context.clipped && !context.fromCall ? '⋯\n' : ''}${command.replaceAll('\t', '    ')}`
    : null
  const commandLines = shownCommand ? countCommandDisplayRows(shownCommand) : 0
  const foldable = commandLines > APPROVAL_COMMAND_FOLD_LINES
  const isExpanded = Boolean(foldable && command && expandedCmd === command)
  const title =
    context.title || (command ? t('herdr.approval.commandHeading') : '')

  const handleCopyCommand = () => {
    if (!command) return
    const copyPromise =
      typeof vela?.copyMessageCode === 'function'
        ? vela.copyMessageCode(command)
        : navigator.clipboard?.writeText(command)
    void Promise.resolve(copyPromise)
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => {})
  }

  return (
    <div className="flex flex-col gap-1.5" data-herdr-approval-context="true">
      {title || context.queue ? (
        <div className="flex items-center justify-between gap-2 text-[length:var(--vela-text-xs)] text-muted">
          <span className="min-w-0 truncate font-medium">{title}</span>
          {context.queue ? (
            <span
              className="flex-none tabular-nums text-subtle"
              data-herdr-approval-queue={context.queue}
            >
              {context.queue}
            </span>
          ) : null}
        </div>
      ) : null}

      {keyedLines(context.detail).map((entry) => (
        <p key={entry.key} className={cardStyles.reason}>
          {entry.text}
        </p>
      ))}

      {shownCommand ? (
        <div
          className="group relative"
          data-herdr-approval-command="true"
          data-command-folded={foldable && !isExpanded ? 'true' : 'false'}
        >
          <pre
            className={cn(
              cardStyles.payload,
              'pr-9',
              foldable && !isExpanded
                ? 'overflow-hidden line-clamp-[12]'
                : 'max-h-[320px] overflow-y-auto',
            )}
          >
            {shownCommand}
          </pre>
          <button
            type="button"
            aria-label={
              copied
                ? t('herdr.approval.copiedCommandAria')
                : t('herdr.approval.copyCommandAria')
            }
            title={
              copied
                ? t('herdr.approval.copiedCommandAria')
                : t('herdr.approval.copyCommandAria')
            }
            data-herdr-approval-copy="true"
            className="absolute top-2 right-2 grid size-6 place-items-center rounded-[6px] border border-white/15 bg-inverse/90 text-on-inverse/80 opacity-0 transition-opacity duration-fast ease-standard hover:text-on-inverse group-hover:opacity-100 focus-visible:opacity-100"
            onClick={handleCopyCommand}
          >
            {copied ? (
              <Check size={12} aria-hidden="true" />
            ) : (
              <Copy size={12} aria-hidden="true" />
            )}
          </button>
          {foldable ? (
            <button
              type="button"
              data-herdr-approval-toggle-fold="true"
              className="mt-1 border-0 bg-transparent p-0 text-[11.5px] font-medium text-teal hover:underline"
              onClick={() =>
                setExpandedCmd(isExpanded ? null : (command ?? null))
              }
            >
              {isExpanded
                ? t('herdr.approval.showLess')
                : t('herdr.approval.showAllLines', { count: commandLines })}
            </button>
          ) : null}
        </div>
      ) : null}

      {keyedLines(context.notes).map((entry) => (
        <p
          key={entry.key}
          className="m-0 text-[length:var(--vela-text-xs)] text-subtle leading-[1.45]"
        >
          {entry.text}
        </p>
      ))}

      {!shownCommand && context.raw ? (
        <pre
          className={cn(cardStyles.payload, 'max-h-[200px] overflow-y-auto')}
        >
          {context.raw}
        </pre>
      ) : null}
    </div>
  )
}
