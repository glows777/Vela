import * as DialogPrimitive from '@radix-ui/react-dialog'
import {
  Bookmark,
  Clock,
  Folder,
  House,
  MessageCircle,
  MessageSquare,
  PanelRight,
  Plus,
  Search,
  SlidersHorizontal,
  SquarePen,
  SunMoon,
  Terminal,
} from 'lucide-react'
import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
} from 'motion/react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { AgentIcon } from '../components/agent-icon.tsx'
import { cn } from '../ui/cn.ts'
import { isStaleOutsidePointer } from '../ui/dialog.tsx'
import { velaMotion } from '../ui/motion.ts'
import {
  type CommandPaletteGroup,
  type CommandPaletteIconKind,
  type CommandPaletteItem,
  filterPaletteItems,
} from './command-palette-model.ts'
import { styles } from './command-palette-styles.ts'

import {
  type PaletteMessageProps,
  usePaletteMessages,
} from './palette-message-search.tsx'

const MAX_LIST_HEIGHT = 320
const LIST_PAD_Y = 24
const SCROLL_HOVER_GUARD_MS = 120

function offsetTopWithin(el: HTMLElement, ancestor: HTMLElement): number {
  let top = 0
  let cur: HTMLElement | null = el
  while (cur && cur !== ancestor) {
    top += cur.offsetTop
    cur = cur.offsetParent instanceof HTMLElement ? cur.offsetParent : null
  }
  return top
}

const GROUP_ORDER: readonly CommandPaletteGroup[] = [
  'Projects',
  'Agents',
  'Sessions',
  'Commands',
  'Messages',
]

function itemIcon(kind: CommandPaletteIconKind, agentEngine?: string) {
  switch (kind) {
    case 'local':
      return <Folder size={15} aria-hidden="true" />
    case 'lark':
      return <MessageCircle size={15} aria-hidden="true" />
    case 'agent':
      return agentEngine ? (
        <AgentIcon engine={agentEngine} size={15} />
      ) : (
        <Terminal size={15} aria-hidden="true" />
      )
    case 'session':
      return <MessageSquare size={15} aria-hidden="true" />
    case 'home':
      return <House size={15} aria-hidden="true" />
    case 'routines':
      return <Clock size={15} aria-hidden="true" />
    case 'memory':
      return <Bookmark size={15} aria-hidden="true" />
    case 'settings':
      return <SlidersHorizontal size={15} aria-hidden="true" />
    case 'new':
      return <SquarePen size={15} aria-hidden="true" />
    case 'panel':
      return <PanelRight size={15} aria-hidden="true" />
    case 'theme':
      return <SunMoon size={15} aria-hidden="true" />
    default:
      return <Plus size={15} aria-hidden="true" />
  }
}

function toneClass(tone: CommandPaletteItem['tone']): string {
  if (tone === 'waiting') return styles.dotWaiting
  if (tone === 'running') return styles.dotRunning
  return styles.dotIdle
}

/** Top-anchored v10 `⌘K` command palette with full keyboard navigation across projects, sessions, and commands. */
export function CommandPalette({
  open,
  items,
  messageSearch,
  onOpenChange,
}: {
  open: boolean
  messageSearch: PaletteMessageProps
  items: readonly CommandPaletteItem[]
  onOpenChange: (open: boolean) => void
}) {
  const reduced = useReducedMotion() ?? false
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const composingRef = useRef(false)
  const wasOpenRef = useRef(false)
  const openedAtRef = useRef(0)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const actionSelectedRef = useRef(false)
  const hasHighlightRef = useRef(false)
  const hasHeightRef = useRef(false)
  const scrollingUntilRef = useRef(0)
  const lastPointerRef = useRef({ x: -1, y: -1 })
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const highlightY = useMotionValue(0)
  const highlightH = useMotionValue(0)
  const highlightOpacity = useMotionValue(0)
  const frameHeight = useMotionValue<number | string>('auto')

  if (open && !wasOpenRef.current) {
    openedAtRef.current = performance.now()
    const active = document.activeElement
    previousFocusRef.current = active instanceof HTMLElement ? active : null
    actionSelectedRef.current = false
  }
  wasOpenRef.current = open

  const filtered = useMemo(
    () => filterPaletteItems(items, query),
    [items, query],
  )

  const messages = usePaletteMessages(open, query, {
    ...messageSearch,
    onScopeChange: () => inputRef.current?.focus(),
  })
  const orderedSections = useMemo(() => {
    const sections: Array<{
      group: CommandPaletteGroup
      entries: Array<{ item: CommandPaletteItem; flatIndex: number }>
    }> = []
    let flatIndex = 0
    for (const group of GROUP_ORDER) {
      const groupItems =
        group === 'Messages'
          ? messages.items
          : filtered.filter((item) => item.group === group)
      if (groupItems.length === 0) continue
      const entries = groupItems.map((item) => ({
        item,
        flatIndex: flatIndex++,
      }))
      sections.push({ group, entries })
    }
    return sections
  }, [filtered, messages.items])

  const flatItems = useMemo(
    () => orderedSections.flatMap((section) => section.entries),
    [orderedSections],
  )

  const safeActiveIndex =
    flatItems.length === 0 ? 0 : Math.min(activeIndex, flatItems.length - 1)

  const restorePreviousFocus = useCallback(() => {
    const target = previousFocusRef.current
    previousFocusRef.current = null
    if (actionSelectedRef.current) {
      actionSelectedRef.current = false
      return
    }
    if (target?.isConnected) {
      target.focus()
    }
  }, [])

  useEffect(() => {
    if (!open) {
      hasHighlightRef.current = false
      hasHeightRef.current = false
      restorePreviousFocus()
      return
    }
    composingRef.current = false
    setQuery('')
    setActiveIndex(0)
  }, [open, restorePreviousFocus])

  useLayoutEffect(() => {
    if (!open) return
    const container = contentRef.current
    const activeEl = flatItems[safeActiveIndex]
      ? document.getElementById(`${listId}-opt-${safeActiveIndex}`)
      : null
    if (!container || !activeEl) {
      highlightOpacity.set(0)
      hasHighlightRef.current = false
      return
    }
    const y = offsetTopWithin(activeEl, container)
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
    open,
    flatItems,
    safeActiveIndex,
    listId,
    reduced,
    highlightY,
    highlightH,
    highlightOpacity,
  ])

  useLayoutEffect(() => {
    if (!open) return
    const container = contentRef.current
    if (!container) return
    let heightAnim: ReturnType<typeof animate> | undefined
    const applyHeight = (raw: number, immediate: boolean) => {
      const target = Math.min(
        MAX_LIST_HEIGHT,
        Math.max(0, Math.ceil(raw) + LIST_PAD_Y),
      )
      heightAnim?.stop()
      const current = frameHeight.get()
      if (immediate || reduced || typeof current !== 'number') {
        frameHeight.set(target)
        return
      }
      if (Math.abs(current - target) < 1) return
      heightAnim = animate(frameHeight, target, {
        duration: velaMotion.duration.fast,
        ease: [...velaMotion.ease.standard],
      })
    }
    applyHeight(container.offsetHeight, !hasHeightRef.current)
    hasHeightRef.current = true
    if (typeof ResizeObserver === 'undefined') {
      return () => heightAnim?.stop()
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1]
      const h = entry ? entry.contentRect.height : container.offsetHeight
      applyHeight(h, false)
    })
    observer.observe(container)
    return () => {
      heightAnim?.stop()
      observer.disconnect()
    }
  }, [open, reduced, frameHeight])

  const close = () => onOpenChange(false)

  const choose = (entry: { item: CommandPaletteItem } | undefined) => {
    if (!entry) return
    actionSelectedRef.current = true
    close()
    entry.item.onSelect()
  }

  const optionId = (index: number) => `${listId}-opt-${index}`

  const scrollToOption = (index: number) => {
    document
      .getElementById(optionId(index))
      ?.scrollIntoView({ block: 'nearest' })
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.key === 'Process'
    ) {
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (
      event.target instanceof HTMLInputElement &&
      event.target.type === 'radio' &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
    )
      return
    if (flatItems.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = (safeActiveIndex + 1) % flatItems.length
      setActiveIndex(next)
      scrollToOption(next)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const next = (safeActiveIndex - 1 + flatItems.length) % flatItems.length
      setActiveIndex(next)
      scrollToOption(next)
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (event.target instanceof HTMLInputElement) return
      event.preventDefault()
      const targetIndex = event.key === 'Home' ? 0 : flatItems.length - 1
      setActiveIndex(targetIndex)
      scrollToOption(targetIndex)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      choose(flatItems[safeActiveIndex])
    }
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <AnimatePresence>
        {open ? (
          <DialogPrimitive.Portal key="command-palette" forceMount>
            <DialogPrimitive.Overlay asChild forceMount>
              <motion.div
                className={styles.overlay}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1, pointerEvents: 'auto' }}
                exit={{ opacity: 0, pointerEvents: 'none' }}
                transition={velaMotion.instant}
              />
            </DialogPrimitive.Overlay>
            <DialogPrimitive.Content
              asChild
              forceMount
              onOpenAutoFocus={(event) => {
                event.preventDefault()
                inputRef.current?.focus()
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                restorePreviousFocus()
              }}
              onPointerDownOutside={(event) => {
                if (isStaleOutsidePointer(event, openedAtRef.current)) {
                  event.preventDefault()
                }
              }}
              onEscapeKeyDown={(event) => {
                if (composingRef.current) event.preventDefault()
              }}
              onKeyDown={handleKeyDown}
            >
              <motion.div
                className={styles.palette}
                initial={
                  reduced ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }
                }
                animate={{ opacity: 1, y: 0, scale: 1, pointerEvents: 'auto' }}
                exit={
                  reduced
                    ? {
                        opacity: 0,
                        pointerEvents: 'none',
                        transition: velaMotion.instant,
                      }
                    : {
                        opacity: 0,
                        y: -3,
                        scale: 0.985,
                        pointerEvents: 'none',
                        transition: {
                          duration: 0.115,
                          ease: [...velaMotion.ease.standard],
                        },
                      }
                }
                transition={
                  reduced
                    ? velaMotion.instant
                    : {
                        opacity: {
                          duration: 0.14,
                          ease: [...velaMotion.ease.calm],
                        },
                        y: velaMotion.spring.smooth,
                        scale: velaMotion.spring.smooth,
                      }
                }
              >
                <DialogPrimitive.Title className={styles.srOnly}>
                  Command palette
                </DialogPrimitive.Title>
                <DialogPrimitive.Description className={styles.srOnly}>
                  Search projects, sessions, commands, and messages.
                </DialogPrimitive.Description>
                <div className={styles.head}>
                  <Search
                    size={15}
                    className={styles.searchIcon}
                    aria-hidden="true"
                  />
                  <input
                    ref={inputRef}
                    type="text"
                    role="combobox"
                    aria-expanded="true"
                    aria-controls={listId}
                    aria-activedescendant={
                      flatItems[safeActiveIndex]
                        ? optionId(safeActiveIndex)
                        : undefined
                    }
                    aria-label="Command palette search"
                    className={styles.input}
                    placeholder="Search projects, sessions, commands, or messages…"
                    value={query}
                    onCompositionStart={() => {
                      composingRef.current = true
                    }}
                    onCompositionEnd={() => {
                      composingRef.current = false
                    }}
                    onChange={(event) => {
                      setQuery(event.target.value)
                      setActiveIndex(0)
                    }}
                  />
                  <span className={styles.esc} aria-hidden="true">
                    Esc
                  </span>
                </div>
                {query.trim() && (
                  <div className={styles.searchScope}>
                    {messages.controls}
                    {messages.pending && (
                      <span role="status">Searching messages…</span>
                    )}
                    {messages.error && (
                      <span role="alert">{messages.error}</span>
                    )}
                    {!messages.pending &&
                      !messages.error &&
                      !messages.items.length && (
                        <span>No matching messages.</span>
                      )}
                  </div>
                )}
                <motion.div
                  className={styles.resultsFrame}
                  style={{ height: frameHeight }}
                >
                  <div
                    id={listId}
                    role="listbox"
                    className={styles.list}
                    onScroll={() => {
                      scrollingUntilRef.current =
                        performance.now() + SCROLL_HOVER_GUARD_MS
                    }}
                  >
                    <div ref={contentRef} className="relative">
                      <motion.div
                        aria-hidden="true"
                        className={styles.highlight}
                        style={{
                          y: highlightY,
                          height: highlightH,
                          opacity: highlightOpacity,
                        }}
                      />
                      {orderedSections.length === 0 ? (
                        <p className={styles.empty}>
                          No matching projects, sessions, or commands.
                        </p>
                      ) : (
                        orderedSections.map((section) => (
                          <section
                            key={section.group}
                            aria-label={section.group}
                          >
                            <div className={styles.groupLabel}>
                              {section.group}
                            </div>
                            {section.entries.map((entry) => {
                              const active = entry.flatIndex === safeActiveIndex
                              return (
                                <button
                                  key={entry.item.id}
                                  id={optionId(entry.flatIndex)}
                                  type="button"
                                  tabIndex={-1}
                                  role="option"
                                  aria-selected={active}
                                  className={cn(
                                    styles.item,
                                    active && styles.active,
                                  )}
                                  onPointerMove={(event) => {
                                    const prev = lastPointerRef.current
                                    if (
                                      event.clientX === prev.x &&
                                      event.clientY === prev.y
                                    ) {
                                      return
                                    }
                                    lastPointerRef.current = {
                                      x: event.clientX,
                                      y: event.clientY,
                                    }
                                    if (
                                      performance.now() <
                                      scrollingUntilRef.current
                                    )
                                      return
                                    setActiveIndex(entry.flatIndex)
                                  }}
                                  onClick={() => choose(entry)}
                                >
                                  <span className={styles.itemLeft}>
                                    <span className={styles.itemIcon}>
                                      {itemIcon(
                                        entry.item.iconKind,
                                        entry.item.agentEngine,
                                      )}
                                    </span>
                                    <span className={styles.itemLabel}>
                                      {entry.item.label}
                                    </span>
                                    {entry.item.detail ? (
                                      <span className={styles.itemDetail}>
                                        {entry.item.detail}
                                      </span>
                                    ) : null}
                                  </span>
                                  <span className={styles.itemRight}>
                                    {entry.item.tone ? (
                                      <span
                                        className={`${styles.dot} ${toneClass(entry.item.tone)}`}
                                        aria-hidden="true"
                                      />
                                    ) : null}
                                    {entry.item.shortcut ? (
                                      <kbd className={styles.shortcut}>
                                        {entry.item.shortcut}
                                      </kbd>
                                    ) : null}
                                  </span>
                                </button>
                              )
                            })}
                          </section>
                        ))
                      )}
                    </div>
                  </div>
                </motion.div>
                <div className={styles.foot} aria-hidden="true">
                  <span>↑↓ Navigate · ↵ Open · Esc Close</span>
                  <span>
                    {flatItems.length}{' '}
                    {flatItems.length === 1 ? 'result' : 'results'}
                  </span>
                </div>
              </motion.div>
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        ) : null}
      </AnimatePresence>
    </DialogPrimitive.Root>
  )
}
