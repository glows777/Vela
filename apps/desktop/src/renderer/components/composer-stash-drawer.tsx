/**
 * Quiet Paper & Ink `Stash N` trigger pill and keyboard-navigable prompt stash
 * drawer rendered directly above `<Composer />`.
 */

import { Bookmark, ChevronDown, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { formatStashSnippet, type StashEntry } from './composer-stash.ts'

const styles = {
  bar: 'flex items-center justify-end mb-1',
  pill: 'inline-flex items-center gap-1.5 h-[22px] px-2 border border-hairline rounded-[var(--vela-radius-pill)] bg-paper text-subtle text-[11px] font-medium tabular-nums cursor-default select-none transition-colors duration-micro ease-standard hover:bg-fill-quiet hover:text-ink',
  drawer:
    'mb-1.5 overflow-hidden rounded-[12px] border border-paper-edge bg-paper text-ink shadow-popover',
  header:
    'flex w-full items-center gap-1.5 px-2.5 py-1.5 border-0 border-b border-b-hairline bg-transparent text-left text-[11.5px] font-medium text-muted cursor-default select-none hover:bg-menu-hover hover:text-ink',
  title: 'flex-1 min-w-0 truncate',
  count: 'flex-none font-mono text-[10.5px] text-subtle tabular-nums',
  list: 'flex flex-col max-h-[180px] p-1 overflow-y-auto overscroll-contain',
  row: 'group/stash flex items-center gap-1.5 px-2 py-1 rounded-[7px] transition-colors duration-micro ease-standard data-[active=true]:bg-nav-selected data-[active=true]:text-on-nav-selected',
  restoreBtn:
    'flex-1 min-w-0 py-0.5 px-0 border-0 bg-transparent text-left text-[12px] leading-[1.35] text-inherit truncate cursor-default focus-visible:outline-none',
  time: 'flex-none font-mono text-[10.5px] text-subtle tabular-nums select-none group-data-[active=true]/stash:text-on-nav-selected-hint',
  deleteBtn:
    'grid flex-none place-items-center size-[20px] p-0 border-0 rounded-[5px] bg-transparent text-subtle cursor-default hover:bg-menu-hover hover:text-ink group-data-[active=true]/stash:text-on-nav-selected-hint group-data-[active=true]/stash:hover:text-on-nav-selected',
} as const

function formatRelativeAge(
  createdAt: number,
  now: number,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const diffMs = Math.max(0, now - createdAt)
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return t('chat.stash.time.justNow')
  if (mins < 60) return t('chat.stash.time.minutes', { count: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return t('chat.stash.time.hours', { count: hours })
  const days = Math.floor(hours / 24)
  return t('chat.stash.time.days', { count: days })
}

export function ComposerStashDrawer({
  entries,
  open,
  activeIndex,
  shortcutLabel,
  onToggleOpen,
  onClose,
  onHover,
  onRestore,
  onDelete,
}: {
  entries: readonly StashEntry[]
  open: boolean
  activeIndex: number
  shortcutLabel: string
  onToggleOpen: () => void
  onClose: () => void
  onHover: (index: number) => void
  onRestore: (entry: StashEntry) => void
  onDelete: (id: string) => void
}) {
  const { t } = useI18n()
  const listRef = useRef<HTMLDivElement>(null)
  const visible = open && entries.length > 0
  const safeIndex =
    entries.length === 0
      ? 0
      : Math.max(0, Math.min(activeIndex, entries.length - 1))

  useOverlayLayer({
    kind: 'popover',
    active: visible,
    blocksAppShortcuts: false,
    onDismiss: onClose,
  })

  useEffect(() => {
    if (!visible) return
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-stash-idx="${safeIndex}"]`,
    )
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [visible, safeIndex])

  if (entries.length === 0) return null

  if (!visible) {
    return (
      <div className={styles.bar}>
        <button
          type="button"
          className={styles.pill}
          data-composer-stash-trigger="true"
          title={t('chat.stash.buttonTitle', { shortcut: shortcutLabel })}
          onClick={onToggleOpen}
        >
          <Bookmark size={11} aria-hidden="true" />
          <span>{t('chat.stash.button', { count: entries.length })}</span>
        </button>
      </div>
    )
  }

  const now = Date.now()
  return (
    <div className={styles.drawer} data-composer-stash-drawer="true">
      <button
        type="button"
        className={styles.header}
        aria-label={t('chat.stash.closeAria')}
        onClick={onClose}
      >
        <Bookmark size={12} aria-hidden="true" />
        <span className={styles.title}>{t('chat.stash.title')}</span>
        <span className={styles.count}>{entries.length}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      <div
        ref={listRef}
        role="listbox"
        tabIndex={-1}
        aria-label={t('chat.stash.listAria')}
        className={styles.list}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.key === 'Process') return
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            event.stopPropagation()
            onHover((safeIndex + 1) % entries.length)
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            event.stopPropagation()
            onHover((safeIndex - 1 + entries.length) % entries.length)
          } else if (event.key === 'Enter' && !event.shiftKey) {
            const picked = entries[safeIndex]
            if (picked) {
              event.preventDefault()
              event.stopPropagation()
              onRestore(picked)
            }
          } else if (event.key === 'Delete' || event.key === 'Backspace') {
            const picked = entries[safeIndex]
            if (picked) {
              event.preventDefault()
              event.stopPropagation()
              onDelete(picked.id)
            }
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
          }
        }}
      >
        {entries.map((entry, idx) => {
          const snippet = formatStashSnippet(entry.text)
          const active = idx === safeIndex
          return (
            <div
              key={entry.id}
              data-stash-idx={idx}
              data-active={active ? 'true' : undefined}
              className={cn(styles.row)}
              onPointerEnter={() => onHover(idx)}
            >
              <button
                type="button"
                role="option"
                aria-selected={active}
                aria-label={t('chat.stash.restoreAria', { preview: snippet })}
                className={styles.restoreBtn}
                onClick={() => onRestore(entry)}
              >
                {snippet}
              </button>
              <span className={styles.time}>
                {formatRelativeAge(entry.createdAt, now, t)}
              </span>
              <button
                type="button"
                className={styles.deleteBtn}
                aria-label={t('chat.stash.deleteAria')}
                title={t('chat.stash.deleteAria')}
                onClick={(event) => {
                  event.stopPropagation()
                  onDelete(entry.id)
                }}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}
