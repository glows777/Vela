import { motion, useReducedMotion } from 'motion/react'
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { useDialogPresence } from '../ui/dialog.tsx'
import { useListboxHighlight } from '../ui/listbox-highlight.ts'

export const composerListboxStyles = {
  menu: 'vela-slash-menu absolute right-0 bottom-[calc(100%+8px)] left-0 z-20 flex flex-col max-h-64 p-[5px] overflow-y-auto border-0 rounded-[12px] bg-popover backdrop-blur-[28px] backdrop-saturate-[1.8] text-ink shadow-popover overscroll-contain origin-bottom',
  highlight:
    'pointer-events-none absolute top-0 right-[5px] left-[5px] z-0 rounded-[7px] bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  item: 'group/slash relative z-[1] flex items-baseline justify-between gap-2.5 w-full min-h-[29px] py-[5px] px-[9px] border-0 rounded-[7px] bg-transparent text-inherit text-left cursor-default transition-[color] duration-[90ms] ease-vela-out data-[active]:not-active:text-on-nav-selected active:bg-surface-active',
  left: 'flex flex-1 items-baseline gap-2 min-w-0',
  name: 'flex-none text-teal font-mono text-[12px] font-semibold group-data-[active]/slash:text-inherit',
  hint: 'flex-none text-subtle font-mono text-[11px] group-data-[active]/slash:text-on-nav-selected-hint',
  desc: 'flex-1 min-w-0 overflow-hidden text-muted text-[12px] text-ellipsis whitespace-nowrap group-data-[active]/slash:text-on-nav-selected-hint',
  cat: 'flex-none text-subtle text-[10.5px] font-medium capitalize group-data-[active]/slash:text-on-nav-selected-hint',
  statusRow:
    'relative z-[1] px-[9px] py-[6px] text-subtle text-[12px] select-none',
} as const

/**
 * Shared floating autocomplete listbox anchored above `<Composer />`,
 * reusing `.vela-slash-menu` motion, `useDialogPresence`, and `useListboxHighlight`.
 */
export function ComposerListbox<T>({
  open,
  ariaLabel,
  items,
  activeIndex,
  itemAttr,
  getKey,
  onHover,
  onSelect,
  renderItem,
  statusText,
}: {
  open: boolean
  ariaLabel: string
  items: readonly T[]
  activeIndex: number
  itemAttr: 'data-slash-idx' | 'data-mention-idx'
  getKey: (item: T) => string
  onHover: (index: number) => void
  onSelect: (item: T) => void
  renderItem: (item: T, index: number, active: boolean) => ReactNode
  statusText?: string
}) {
  const reduced = useReducedMotion() ?? false
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null)
  const lastItemsRef = useRef<readonly T[]>(items)
  const visible = open && (items.length > 0 || Boolean(statusText))
  const { present, contentRef } = useDialogPresence(visible, 105)
  const setListRef = useCallback(
    (node: HTMLDivElement | null) => {
      setListEl(node)
      contentRef(node)
    },
    [contentRef],
  )
  if (visible) lastItemsRef.current = items
  const shown = visible ? items : lastItemsRef.current
  const safeIndex =
    shown.length === 0
      ? 0
      : Math.max(0, Math.min(activeIndex, shown.length - 1))
  const activeKey =
    shown.length > 0 && shown[safeIndex] !== undefined
      ? `${safeIndex}:${getKey(shown[safeIndex]!)}`
      : null

  useLayoutEffect(() => {
    if (!visible || shown.length === 0 || !listEl) return
    const activeEl = listEl.querySelector<HTMLElement>(
      `[${itemAttr}="${safeIndex}"]`,
    )
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [visible, listEl, safeIndex, shown.length, itemAttr])

  const {
    highlightY,
    highlightH,
    highlightOpacity,
    markScrolling,
    shouldHoverPointer,
  } = useListboxHighlight({
    open: visible && shown.length > 0,
    reduced,
    container: listEl,
    activeKey,
    resolveActiveElement: (list) =>
      list.querySelector<HTMLElement>(`[${itemAttr}="${safeIndex}"]`),
  })

  if (!present) return null

  return (
    <div
      ref={setListRef}
      role="listbox"
      aria-label={ariaLabel}
      data-state={visible ? 'open' : 'closed'}
      className={composerListboxStyles.menu}
      onScroll={markScrolling}
    >
      {shown.length > 0 ? (
        <motion.div
          aria-hidden="true"
          className={composerListboxStyles.highlight}
          style={{
            y: highlightY,
            height: highlightH,
            opacity: highlightOpacity,
          }}
        />
      ) : null}
      {shown.length === 0 && statusText ? (
        <div role="status" className={composerListboxStyles.statusRow}>
          {statusText}
        </div>
      ) : (
        shown.map((item, index) => {
          const active = index === safeIndex
          const idxProps =
            itemAttr === 'data-slash-idx'
              ? { 'data-slash-idx': index }
              : { 'data-mention-idx': index }
          return (
            <button
              key={getKey(item)}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={active}
              data-active={active || undefined}
              {...idxProps}
              className={composerListboxStyles.item}
              onPointerDown={(event) => event.preventDefault()}
              onPointerMove={(event) => {
                if (shouldHoverPointer(event.clientX, event.clientY)) {
                  onHover(index)
                }
              }}
              onClick={() => onSelect(item)}
            >
              {renderItem(item, index, active)}
            </button>
          )
        })
      )}
    </div>
  )
}
