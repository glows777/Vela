import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
} from 'motion/react'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { velaMotion } from '../ui/motion.ts'
import type { SlashCommandItem } from './slash-commands.ts'

const SCROLL_HOVER_GUARD_MS = 120

const styles = {
  menu: 'absolute right-0 bottom-[calc(100%+8px)] left-0 z-20 flex flex-col max-h-64 p-[5px] overflow-y-auto border-0 rounded-[12px] bg-popover backdrop-blur-[28px] backdrop-saturate-[1.8] text-ink shadow-popover overscroll-contain origin-bottom',
  highlight:
    'pointer-events-none absolute top-0 right-[5px] left-[5px] z-0 rounded-[7px] bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  item: 'group/slash relative z-[1] flex items-baseline justify-between gap-2.5 w-full min-h-[29px] py-[5px] px-[9px] border-0 rounded-[7px] bg-transparent text-inherit text-left cursor-default transition-[color] duration-[90ms] ease-vela-out data-[active]:not-active:text-on-nav-selected active:bg-surface-active',
  left: 'flex flex-1 items-baseline gap-2 min-w-0',
  name: 'flex-none text-teal font-mono text-[12px] font-semibold group-data-[active]/slash:text-inherit',
  hint: 'flex-none text-subtle font-mono text-[11px] group-data-[active]/slash:text-on-nav-selected-hint',
  desc: 'flex-1 min-w-0 overflow-hidden text-muted text-[12px] text-ellipsis whitespace-nowrap group-data-[active]/slash:text-on-nav-selected-hint',
  cat: 'flex-none text-subtle text-[10.5px] font-medium capitalize group-data-[active]/slash:text-on-nav-selected-hint',
} as const

function offsetTopWithin(el: HTMLElement, ancestor: HTMLElement): number {
  let top = 0
  let cur: HTMLElement | null = el
  while (cur && cur !== ancestor) {
    top += cur.offsetTop
    cur = cur.offsetParent instanceof HTMLElement ? cur.offsetParent : null
  }
  return top
}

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
  const reduced = useReducedMotion() ?? false
  const listRef = useRef<HTMLDivElement>(null)
  const lastItemsRef = useRef<readonly SlashCommandItem[]>(items)
  const hasHighlightRef = useRef(false)
  const scrollingUntilRef = useRef(0)
  const lastPointerRef = useRef({ x: -1, y: -1 })
  const visible = open && items.length > 0
  if (visible) lastItemsRef.current = items
  const shown = visible ? items : lastItemsRef.current
  const safeIndex =
    shown.length === 0
      ? 0
      : Math.max(0, Math.min(activeIndex, shown.length - 1))

  const highlightY = useMotionValue(0)
  const highlightH = useMotionValue(0)
  const highlightOpacity = useMotionValue(0)

  useEffect(() => {
    if (!visible) {
      hasHighlightRef.current = false
      return
    }
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-slash-idx="${safeIndex}"]`,
    )
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [visible, safeIndex])

  useLayoutEffect(() => {
    if (!visible) return
    const list = listRef.current
    const activeEl = shown[safeIndex]
      ? list?.querySelector<HTMLElement>(`[data-slash-idx="${safeIndex}"]`)
      : null
    if (!list || !activeEl) {
      highlightOpacity.set(0)
      hasHighlightRef.current = false
      return
    }
    const y = offsetTopWithin(activeEl, list)
    const h = activeEl.offsetHeight
    if (reduced || !hasHighlightRef.current) {
      highlightY.set(y)
      highlightH.set(h)
      highlightOpacity.set(1)
      hasHighlightRef.current = true
      return
    }
    const controls = [
      animate(highlightY, y, velaMotion.spring.snappy),
      animate(highlightH, h, velaMotion.spring.snappy),
      animate(highlightOpacity, 1, { duration: 0.08 }),
    ]
    return () => {
      for (const control of controls) control.stop()
    }
  }, [
    visible,
    shown,
    safeIndex,
    reduced,
    highlightY,
    highlightH,
    highlightOpacity,
  ])

  return (
    <AnimatePresence>
      {visible ? (
        <motion.div
          key="slash-menu"
          ref={listRef}
          role="listbox"
          aria-label="Slash commands"
          className={styles.menu}
          onScroll={() => {
            scrollingUntilRef.current =
              performance.now() + SCROLL_HOVER_GUARD_MS
          }}
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 5, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1, pointerEvents: 'unset' }}
          exit={
            reduced
              ? {
                  opacity: 0,
                  pointerEvents: 'none',
                  transition: velaMotion.instant,
                }
              : {
                  opacity: 0,
                  y: 3,
                  scale: 0.98,
                  pointerEvents: 'none',
                  transition: {
                    duration: 0.105,
                    ease: [...velaMotion.ease.standard],
                  },
                }
          }
          transition={
            reduced
              ? velaMotion.instant
              : {
                  opacity: { duration: 0.14, ease: [...velaMotion.ease.calm] },
                  y: velaMotion.spring.snappy,
                  scale: velaMotion.spring.snappy,
                }
          }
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
                const prev = lastPointerRef.current
                if (event.clientX === prev.x && event.clientY === prev.y) return
                lastPointerRef.current = {
                  x: event.clientX,
                  y: event.clientY,
                }
                if (performance.now() < scrollingUntilRef.current) return
                onHover(index)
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
              <span className={styles.cat}>{item.category}</span>
            </button>
          ))}
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}
