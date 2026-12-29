import * as DialogPrimitive from '@radix-ui/react-dialog'
import {
  Archive,
  BarChart3,
  Bookmark,
  Clock,
  Folder,
  GitBranch,
  GitPullRequest,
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
import { animate, motion, useMotionValue, useReducedMotion } from 'motion/react'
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
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { isStaleOutsidePointer, useDialogPresence } from '../ui/dialog.tsx'
import { useListboxHighlight } from '../ui/listbox-highlight.ts'
import { velaMotion } from '../ui/motion.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import {
  type CommandPaletteGroup,
  type CommandPaletteIconKind,
  type CommandPaletteItem,
  filterPaletteItems,
} from './command-palette-model.ts'
import { styles } from './command-palette-styles.ts'

import {
  type PaletteAgentSearchProps,
  PaletteHighlightedSnippet,
  usePaletteAgentChats,
} from './palette-agent-search.tsx'

const MAX_LIST_HEIGHT = 320
const LIST_PAD_Y = 24

const GROUP_ORDER: readonly CommandPaletteGroup[] = [
  'Projects',
  'Agents',
  'Sessions',
  'PastArchived',
  'Commands',
  'AgentChats',
]

const GROUP_LABEL_KEY: Readonly<
  Record<
    CommandPaletteGroup,
    | 'nav.palette.group.projects'
    | 'nav.palette.group.agents'
    | 'nav.palette.group.sessions'
    | 'nav.palette.group.pastArchived'
    | 'nav.palette.group.commands'
    | 'nav.palette.group.agentChats'
    | 'nav.palette.group.messages'
  >
> = {
  Projects: 'nav.palette.group.projects',
  Agents: 'nav.palette.group.agents',
  Sessions: 'nav.palette.group.sessions',
  PastArchived: 'nav.palette.group.pastArchived',
  Commands: 'nav.palette.group.commands',
  AgentChats: 'nav.palette.group.agentChats',
  Messages: 'nav.palette.group.messages',
}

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
    case 'archive':
      return <Archive size={15} aria-hidden="true" />
    case 'session':
      return <MessageSquare size={15} aria-hidden="true" />
    case 'home':
      return <House size={15} aria-hidden="true" />
    case 'usage':
      return <BarChart3 size={15} aria-hidden="true" />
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
    case 'pr':
      return <GitPullRequest size={15} aria-hidden="true" />
    case 'worktree':
      return <GitBranch size={15} aria-hidden="true" />
    default:
      return <Plus size={15} aria-hidden="true" />
  }
}

function toneClass(tone: CommandPaletteItem['tone']): string {
  if (tone === 'waiting') return styles.dotWaiting
  if (tone === 'running') return styles.dotRunning
  return styles.dotIdle
}

/** Top-anchored v10 `⌘K` command palette with full keyboard navigation across projects, agents, threads, and commands. */
export function CommandPalette({
  open,
  items,
  agentSearch,
  onOpenChange,
}: {
  open: boolean
  agentSearch?: PaletteAgentSearchProps
  items: readonly CommandPaletteItem[]
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null)
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null)
  const composingRef = useRef(false)
  const wasOpenRef = useRef(false)
  const openedAtRef = useRef(0)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const actionSelectedRef = useRef(false)
  const hasHeightRef = useRef(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [trackedOpen, setTrackedOpen] = useState(open)
  const frameHeight = useMotionValue<number | string>('auto')

  if (trackedOpen !== open) {
    setTrackedOpen(open)
    if (open) {
      composingRef.current = false
      setQuery('')
      setActiveIndex(0)
    }
  }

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

  const agentChats = usePaletteAgentChats(open, query, agentSearch)
  const orderedSections = useMemo(() => {
    const sections: Array<{
      group: CommandPaletteGroup
      entries: Array<{ item: CommandPaletteItem; flatIndex: number }>
    }> = []
    let flatIndex = 0
    for (const group of GROUP_ORDER) {
      const groupItems =
        group === 'AgentChats'
          ? agentChats.items
          : filtered.filter((item) => item.group === group)
      if (groupItems.length === 0) continue
      const entries = groupItems.map((item) => ({
        item,
        flatIndex: flatIndex++,
      }))
      sections.push({ group, entries })
    }
    return sections
  }, [filtered, agentChats.items])

  const flatItems = useMemo(
    () => orderedSections.flatMap((section) => section.entries),
    [orderedSections],
  )

  const safeActiveIndex =
    flatItems.length === 0 ? 0 : Math.min(activeIndex, flatItems.length - 1)
  const activeEntry = flatItems[safeActiveIndex]
  useLayoutEffect(() => {
    if (open && listEl) {
      listEl.scrollTop = 0
    }
  }, [open, listEl])

  const {
    highlightY,
    highlightH,
    highlightOpacity,
    markScrolling,
    shouldHoverPointer,
  } = useListboxHighlight({
    open,
    reduced,
    container: contentEl,
    scrollContainer: listEl,
    activeKey: activeEntry
      ? `${safeActiveIndex}:${activeEntry.item.id}:${flatItems.length}`
      : null,
    resolveActiveElement: () =>
      document.getElementById(`${listId}-opt-${safeActiveIndex}`),
  })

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
      hasHeightRef.current = false
      restorePreviousFocus()
    }
  }, [open, restorePreviousFocus])

  useLayoutEffect(() => {
    if (!open || !contentEl) return
    const container = contentEl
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
  }, [open, contentEl, reduced, frameHeight])

  const close = useCallback(() => onOpenChange(false), [onOpenChange])

  useOverlayLayer({
    id: 'command-palette',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    canDismiss: () => !composingRef.current,
    onDismiss: close,
  })

  const choose = (entry: { item: CommandPaletteItem } | undefined) => {
    if (!entry) return
    if (entry.item.keepOpen) {
      entry.item.onSelect()
      inputRef.current?.focus({ preventScroll: true })
      return
    }
    actionSelectedRef.current = true
    close()
    entry.item.onSelect()
  }

  const chooseSecondary = (entry: { item: CommandPaletteItem } | undefined) => {
    if (!entry?.item.secondaryAction) return
    actionSelectedRef.current = true
    close()
    entry.item.secondaryAction.onSelect()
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
      const currentEntry = flatItems[safeActiveIndex]
      if (event.shiftKey && currentEntry?.item.secondaryAction) {
        chooseSecondary(currentEntry)
      } else {
        choose(currentEntry)
      }
    }
  }

  const { present, contentRef: dialogContentRef } = useDialogPresence(open, 115)

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      {present ? (
        <DialogPrimitive.Portal forceMount>
          <DialogPrimitive.Overlay
            className={cn(
              styles.overlay,
              'data-[state=closed]:pointer-events-none',
            )}
            forceMount
          />
          <DialogPrimitive.Content
            ref={dialogContentRef}
            data-overlay-layer="dialog"
            className={cn('vela-palette-content', styles.palette)}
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
            <DialogPrimitive.Title className={styles.srOnly}>
              {t('nav.palette.title')}
            </DialogPrimitive.Title>
            <DialogPrimitive.Description className={styles.srOnly}>
              {t('nav.palette.description')}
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
                aria-label={t('nav.palette.searchAria')}
                className={styles.input}
                placeholder={t('nav.palette.searchPlaceholder')}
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
              <kbd className={styles.esc}>Esc</kbd>
            </div>
            {query.trim() && agentChats.pending && (
              <div className={styles.searchScope}>
                <span role="status">
                  {t('nav.palette.searchingAgentChats')}
                </span>
              </div>
            )}
            <motion.div
              className={styles.resultsFrame}
              style={{ height: frameHeight }}
            >
              <div
                ref={setListEl}
                id={listId}
                role="listbox"
                className={styles.list}
                onScroll={markScrolling}
              >
                <div ref={setContentEl} className="relative">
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
                    <p className={styles.empty}>{t('nav.palette.empty')}</p>
                  ) : (
                    orderedSections.map((section) => {
                      const groupLabel = t(GROUP_LABEL_KEY[section.group])
                      return (
                        <section key={section.group} aria-label={groupLabel}>
                          <div className={styles.groupLabel}>{groupLabel}</div>
                          {section.entries.map((entry) => {
                            const active = entry.flatIndex === safeActiveIndex
                            const secondary = entry.item.secondaryAction
                            const optionBtn = (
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
                                  secondary && styles.itemHasSecondary,
                                )}
                                onPointerMove={(event) => {
                                  if (
                                    shouldHoverPointer(
                                      event.clientX,
                                      event.clientY,
                                    )
                                  ) {
                                    setActiveIndex(entry.flatIndex)
                                  }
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
                                  {entry.item.snippet ? (
                                    <span className={styles.itemBody}>
                                      <span className={styles.itemTopRow}>
                                        <span className={styles.itemLabel}>
                                          {entry.item.label}
                                        </span>
                                        {entry.item.badge ? (
                                          <span className={styles.itemBadge}>
                                            {entry.item.badge}
                                          </span>
                                        ) : null}
                                      </span>
                                      <PaletteHighlightedSnippet
                                        text={entry.item.snippet}
                                        query={
                                          entry.item.highlightQuery ?? query
                                        }
                                        className={styles.itemSnippet}
                                      />
                                    </span>
                                  ) : (
                                    <>
                                      <span className={styles.itemLabel}>
                                        {entry.item.label}
                                      </span>
                                      {entry.item.badge ? (
                                        <span className={styles.itemBadge}>
                                          {entry.item.badge}
                                        </span>
                                      ) : null}
                                      {entry.item.detail ? (
                                        <span className={styles.itemDetail}>
                                          {entry.item.detail}
                                        </span>
                                      ) : null}
                                    </>
                                  )}
                                </span>
                                <span className={styles.itemRight}>
                                  {entry.item.inlineControl ? (
                                    entry.item.inlineControl.kind ===
                                    'toggle' ? (
                                      <span
                                        className="inline-flex items-center gap-1.5"
                                        data-palette-inline-setting={
                                          entry.item.id
                                        }
                                        data-checked={
                                          entry.item.inlineControl.checked
                                            ? 'true'
                                            : 'false'
                                        }
                                      >
                                        {entry.item.inlineControl.valueLabel ? (
                                          <span className={styles.inlineBadge}>
                                            {
                                              entry.item.inlineControl
                                                .valueLabel
                                            }
                                          </span>
                                        ) : null}
                                        <span
                                          className={styles.inlineSwitch}
                                          data-checked={
                                            entry.item.inlineControl.checked
                                              ? 'true'
                                              : 'false'
                                          }
                                          aria-hidden="true"
                                        >
                                          <span
                                            className={styles.inlineSwitchThumb}
                                            data-checked={
                                              entry.item.inlineControl.checked
                                                ? 'true'
                                                : 'false'
                                            }
                                          />
                                        </span>
                                      </span>
                                    ) : (
                                      <span
                                        className={styles.inlineBadge}
                                        data-palette-inline-setting={
                                          entry.item.id
                                        }
                                        data-value={
                                          entry.item.inlineControl.valueLabel
                                        }
                                      >
                                        {entry.item.inlineControl.valueLabel}
                                      </span>
                                    )
                                  ) : null}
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
                            if (!secondary) return optionBtn
                            return (
                              <div
                                key={entry.item.id}
                                className={styles.itemWrap}
                                data-active={active ? 'true' : undefined}
                              >
                                {optionBtn}
                                <button
                                  type="button"
                                  tabIndex={-1}
                                  className={styles.secondaryBtn}
                                  data-palette-secondary-action={entry.item.id}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    chooseSecondary(entry)
                                  }}
                                >
                                  <span>{secondary.label}</span>
                                  {secondary.shortcutHint ? (
                                    <kbd className="font-mono text-[10px] opacity-80">
                                      {secondary.shortcutHint}
                                    </kbd>
                                  ) : null}
                                </button>
                              </div>
                            )
                          })}
                        </section>
                      )
                    })
                  )}
                </div>
              </div>
            </motion.div>
            <div className={styles.foot} aria-hidden="true">
              <span>
                {activeEntry?.item.secondaryAction
                  ? t('nav.palette.footerHintsWithAction', {
                      shortcut:
                        activeEntry.item.secondaryAction.shortcutHint ?? '⇧↵',
                      action: activeEntry.item.secondaryAction.label,
                    })
                  : t('nav.palette.footerHints')}
              </span>
              <span>
                {t('nav.palette.resultCount', { count: flatItems.length })}
              </span>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      ) : null}
    </DialogPrimitive.Root>
  )
}
