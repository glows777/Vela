import { motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useRef } from 'react'
import { useI18n } from '../i18n.tsx'
import { useDialogPresence } from '../ui/dialog.tsx'
import { useListboxHighlight } from '../ui/listbox-highlight.ts'
import type {
  SlashCommandCategory,
  SlashCommandItem,
} from './slash-commands.ts'

const SLASH_CATEGORY_KEYS: Readonly<
  Record<
    SlashCommandCategory,
    | 'chat.slash.category.session'
    | 'chat.slash.category.model'
    | 'chat.slash.category.info'
    | 'chat.slash.category.skill'
    | 'chat.slash.category.prompt'
    | 'chat.slash.category.extension'
    | 'chat.slash.category.app'
    | 'chat.slash.category.builtin'
    | 'chat.slash.category.terminal'
  >
> = {
  session: 'chat.slash.category.session',
  model: 'chat.slash.category.model',
  info: 'chat.slash.category.info',
  skill: 'chat.slash.category.skill',
  prompt: 'chat.slash.category.prompt',
  extension: 'chat.slash.category.extension',
  app: 'chat.slash.category.app',
  builtin: 'chat.slash.category.builtin',
  terminal: 'chat.slash.category.terminal',
}

const styles = {
  menu: 'vela-slash-menu absolute right-0 bottom-[calc(100%+8px)] left-0 z-20 flex flex-col max-h-64 p-[5px] overflow-y-auto border-0 rounded-[12px] bg-popover backdrop-blur-[28px] backdrop-saturate-[1.8] text-ink shadow-popover overscroll-contain origin-bottom',
  highlight:
    'pointer-events-none absolute top-0 right-[5px] left-[5px] z-0 rounded-[7px] bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  item: 'group/slash relative z-[1] flex items-baseline justify-between gap-2.5 w-full min-h-[29px] py-[5px] px-[9px] border-0 rounded-[7px] bg-transparent text-inherit text-left cursor-default transition-[color] duration-[90ms] ease-vela-out data-[active]:not-active:text-on-nav-selected active:bg-surface-active',
  left: 'flex flex-1 items-baseline gap-2 min-w-0',
  name: 'flex-none text-teal font-mono text-[12px] font-semibold group-data-[active]/slash:text-inherit',
  hint: 'flex-none text-subtle font-mono text-[11px] group-data-[active]/slash:text-on-nav-selected-hint',
  desc: 'flex-1 min-w-0 overflow-hidden text-muted text-[12px] text-ellipsis whitespace-nowrap group-data-[active]/slash:text-on-nav-selected-hint',
  cat: 'flex-none text-subtle text-[10.5px] font-medium capitalize group-data-[active]/slash:text-on-nav-selected-hint',
} as const

/** Floating `/` autocomplete menu anchored above the composer. */
export function SlashMenu({
  open = true,
  items,
  activeIndex,
  onHover,
  onSelect,
}: {
  open?: boolean
  items: readonly SlashCommandItem[]
  activeIndex: number
  onHover: (index: number) => void
  onSelect: (item: SlashCommandItem) => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const listRef = useRef<HTMLDivElement>(null)
  const lastItemsRef = useRef<readonly SlashCommandItem[]>(items)
  const visible = open && items.length > 0
  const { present, contentRef } = useDialogPresence(visible, 105)
  const setListRef = useCallback(
    (node: HTMLDivElement | null) => {
      listRef.current = node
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
  const activeItemName = shown[safeIndex]?.name ?? null
  const {
    highlightY,
    highlightH,
    highlightOpacity,
    markScrolling,
    shouldHoverPointer,
  } = useListboxHighlight({
    open: visible,
    reduced,
    containerRef: listRef,
    activeKey:
      activeItemName !== null ? `${safeIndex}:${activeItemName}` : null,
    resolveActiveElement: (list) =>
      list.querySelector<HTMLElement>(`[data-slash-idx="${safeIndex}"]`),
  })

  useEffect(() => {
    if (!visible) return
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-slash-idx="${safeIndex}"]`,
    )
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [visible, safeIndex])

  if (!present) return null

  return (
    <div
      ref={setListRef}
      role="listbox"
      aria-label={t('chat.composer.slashAria')}
      data-state={visible ? 'open' : 'closed'}
      className={styles.menu}
      onScroll={markScrolling}
    >
      <motion.div
        aria-hidden="true"
        className={styles.highlight}
        style={{
          y: highlightY,
          height: highlightH,
          opacity: highlightOpacity,
        }}
      />
      {shown.map((item, index) => (
        <button
          key={item.name}
          type="button"
          role="option"
          tabIndex={-1}
          aria-selected={index === safeIndex}
          data-active={index === safeIndex || undefined}
          data-slash-idx={index}
          className={styles.item}
          onPointerDown={(event) => event.preventDefault()}
          onPointerMove={(event) => {
            if (shouldHoverPointer(event.clientX, event.clientY)) {
              onHover(index)
            }
          }}
          onClick={() => onSelect(item)}
        >
          <span className={styles.left}>
            <span className={styles.name}>/{item.name}</span>
            {item.argumentHint ? (
              <span className={styles.hint}>{item.argumentHint}</span>
            ) : null}
            <span className={styles.desc}>{item.description}</span>
          </span>
          <span className={styles.cat}>
            {t(SLASH_CATEGORY_KEYS[item.category])}
          </span>
        </button>
      ))}
    </div>
  )
}
