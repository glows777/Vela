/**
 * Presentational mode cards, collapsible LCS file diff cards, and label helpers
 * for `HerdrRewindDialog` (`herdr-rewind-diff.tsx`).
 */

import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  GitCompareArrows,
  MessageSquare,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type {
  HerdrRewindCheckpointSource,
  HerdrRewindFilePreview,
  HerdrRewindMode,
} from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { collapseLineDiff } from '../../shared/line-diff.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { parseHerdrMessageAttachments } from './herdr-attachment-chips.tsx'

export function summarizeRewindPrompt(raw: string): string {
  const clean = parseHerdrMessageAttachments(raw).text.trim()
  const firstLine = clean.split(/\r?\n/)[0] ?? clean
  return firstLine.trim() || raw.trim()
}

export function localizedRewindUnsupportedReason(
  reason: string | undefined,
  t: TranslateFn,
): string {
  switch (reason) {
    case 'remote':
      return t('herdr.rewind.reason.remote')
    case 'terminal_not_found':
      return t('herdr.rewind.reason.terminalGone')
    case 'no_transcript':
    case 'daemon_unavailable':
      return t('herdr.rewind.reason.noTranscript')
    default:
      return t('herdr.rewind.reason.unsupported')
  }
}

export function localizedRewindSourceLabel(
  source: HerdrRewindCheckpointSource | undefined,
  t: TranslateFn,
): string | null {
  switch (source) {
    case 'git-shadow':
      return t('herdr.rewind.source.gitShadow')
    case 'claude-file-history':
      return t('herdr.rewind.source.claudeFileHistory')
    case 'transcript-patch':
      return t('herdr.rewind.source.transcriptPatch')
    default:
      return null
  }
}

function localizedFileStatus(
  status: HerdrRewindFilePreview['status'],
  t: TranslateFn,
): { label: string; className: string } {
  switch (status) {
    case 'added':
      return {
        label: t('herdr.rewind.fileStatus.added'),
        className: 'bg-live-soft text-done',
      }
    case 'deleted':
      return {
        label: t('herdr.rewind.fileStatus.deleted'),
        className: 'bg-accent-soft text-accent-ink',
      }
    default:
      return {
        label: t('herdr.rewind.fileStatus.modified'),
        className: 'bg-fill-quiet text-muted',
      }
  }
}

export function RewindFileDiffCard({
  file,
  defaultExpanded,
}: {
  file: HerdrRewindFilePreview
  defaultExpanded: boolean
}) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [showAllRows, setShowAllRows] = useState(false)
  const entries = useMemo(
    () =>
      showAllRows
        ? file.rows.map((row) => ({ kind: 'line' as const, ...row }))
        : collapseLineDiff(file.rows, 2),
    [file.rows, showAllRows],
  )
  const status = localizedFileStatus(file.status, t)

  return (
    <div
      className="overflow-hidden rounded-[var(--vela-radius-md)] border border-line bg-canvas"
      data-rewind-file={file.path}
    >
      <button
        type="button"
        className="flex w-full items-center gap-2 border-0 bg-transparent px-2.5 py-1.5 text-left text-[12px] text-ink cursor-default select-none hover:bg-fill-quiet"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        {expanded ? (
          <ChevronDown
            size={13}
            className="flex-none text-muted"
            aria-hidden="true"
          />
        ) : (
          <ChevronRight
            size={13}
            className="flex-none text-muted"
            aria-hidden="true"
          />
        )}
        <span
          className={cn(
            'flex-none rounded-[4px] px-1.5 py-0.5 text-[10.5px] leading-none font-semibold',
            status.className,
          )}
        >
          {status.label}
        </span>
        <span
          className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink"
          title={file.path}
        >
          {file.path}
        </span>
        {file.binary ? (
          <span className="flex-none text-[11px] text-muted">
            {t('herdr.rewind.binaryFile')}
          </span>
        ) : (
          <span className="flex flex-none items-center gap-1.5 font-mono text-[11px] tabular-nums">
            {file.added > 0 ? (
              <span className="text-done">+{file.added}</span>
            ) : null}
            {file.removed > 0 ? (
              <span className="text-accent-ink">−{file.removed}</span>
            ) : null}
          </span>
        )}
      </button>

      {expanded && !file.binary && entries.length > 0 ? (
        <div
          className="selectable max-h-[200px] overflow-auto border-t border-line bg-code-bg font-mono text-[11px] leading-[1.45]"
          data-rewind-file-diff="true"
        >
          {entries.map((entry) => {
            if (entry.kind === 'collapse') {
              return (
                <button
                  key={`c-${entry.startIndex}`}
                  type="button"
                  className="block w-full border-0 bg-group-bg px-2.5 py-0.5 text-left font-sans text-[11px] text-muted cursor-default hover:bg-fill-quiet hover:text-ink"
                  onClick={() => setShowAllRows(true)}
                >
                  {t('chat.diff.collapsedLines', { count: entry.hiddenCount })}
                </button>
              )
            }
            const rowClass =
              entry.op === 'add'
                ? 'bg-live-soft/60 text-ink'
                : entry.op === 'remove'
                  ? 'bg-accent-soft/65 text-ink'
                  : 'text-muted'
            const mark =
              entry.op === 'add' ? '+' : entry.op === 'remove' ? '-' : ' '
            const markColor =
              entry.op === 'add'
                ? 'text-done'
                : entry.op === 'remove'
                  ? 'text-accent-ink'
                  : 'text-subtle'
            return (
              <div
                key={`r-${entry.op}-${entry.oldLine ?? 'n'}-${entry.newLine ?? 'n'}`}
                className={cn(
                  'grid grid-cols-[36px_36px_14px_1fr] px-2 py-px whitespace-pre',
                  rowClass,
                )}
              >
                <span className="pr-1.5 text-right text-subtle tabular-nums select-none">
                  {entry.oldLine ?? ''}
                </span>
                <span className="pr-1.5 text-right text-subtle tabular-nums select-none">
                  {entry.newLine ?? ''}
                </span>
                <span className={cn('text-center select-none', markColor)}>
                  {mark}
                </span>
                <span className="min-w-0">{entry.text}</span>
              </div>
            )
          })}
          {file.truncated ? (
            <div className="border-t border-line bg-group-bg px-2.5 py-1 font-sans text-[11px] text-muted">
              {t('herdr.rewind.truncatedFile')}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function RewindModeCard({
  mode,
  selected,
  available,
  disabledReason,
  disabled,
  onSelect,
}: {
  mode: HerdrRewindMode
  selected: boolean
  available: boolean
  disabledReason?: string
  disabled: boolean
  onSelect: () => void
}) {
  const { t } = useI18n()
  const label =
    mode === 'both'
      ? t('herdr.rewind.modeBothLabel')
      : mode === 'conversation'
        ? t('herdr.rewind.modeChatLabel')
        : t('herdr.rewind.modeCodeLabel')
  const description =
    mode === 'both'
      ? t('herdr.rewind.modeBothDesc')
      : mode === 'conversation'
        ? t('herdr.rewind.modeChatDesc')
        : t('herdr.rewind.modeCodeDesc')
  const Icon =
    mode === 'both'
      ? GitCompareArrows
      : mode === 'conversation'
        ? MessageSquare
        : FileCode2

  const isDisabled = disabled || !available
  return (
    <label
      data-rewind-mode={mode}
      className={cn(
        'relative flex w-full items-start gap-2.5 rounded-[var(--vela-radius-md)] border px-3 py-2.5 text-left cursor-default select-none transition-[background-color,border-color] duration-micro ease-standard has-[>input:focus-visible]:outline-[2.5px] has-[>input:focus-visible]:outline-solid has-[>input:focus-visible]:outline-focus-ring',
        selected
          ? 'border-nav-selected-edge bg-nav-selected text-on-nav-selected'
          : available
            ? 'border-line bg-canvas text-ink hover:border-border-strong hover:bg-group-bg'
            : 'border-line/70 bg-group-bg/60 text-muted opacity-60',
      )}
    >
      <input
        type="radio"
        name="herdr-rewind-mode"
        value={mode}
        checked={selected}
        disabled={isDisabled}
        onChange={onSelect}
        className="pointer-events-none absolute m-0 size-px opacity-0"
      />
      <span
        className={cn(
          'mt-0.5 inline-flex size-[15px] flex-none items-center justify-center rounded-full border',
          selected
            ? 'border-button bg-button'
            : 'border-border-strong bg-canvas',
        )}
        aria-hidden="true"
      >
        {selected ? (
          <span className="size-[6px] rounded-full bg-on-button" />
        ) : null}
      </span>
      <Icon
        size={14}
        className={cn(
          'mt-0.5 flex-none',
          selected ? 'text-on-nav-selected' : 'text-muted',
        )}
        aria-hidden="true"
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-[13px] leading-[1.3] font-semibold">{label}</span>
        <span
          className={cn(
            'text-[11.5px] leading-[1.4]',
            selected ? 'text-on-nav-selected-hint' : 'text-muted',
          )}
        >
          {available ? description : (disabledReason ?? description)}
        </span>
      </span>
    </label>
  )
}
