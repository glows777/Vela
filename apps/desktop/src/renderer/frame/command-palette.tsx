import {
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
} from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import styles from './command-palette.module.css'
import {
  type CommandPaletteGroup,
  type CommandPaletteIconKind,
  type CommandPaletteItem,
  filterPaletteItems,
} from './command-palette-model.ts'

const GROUP_ORDER: readonly CommandPaletteGroup[] = [
  'Projects',
  'Sessions',
  'Commands',
]

function itemIcon(kind: CommandPaletteIconKind) {
  switch (kind) {
    case 'local':
      return <Folder size={15} aria-hidden="true" />
    case 'lark':
    case 'quick':
      return <MessageCircle size={15} aria-hidden="true" />
    case 'session':
      return <MessageSquare size={15} aria-hidden="true" />
    case 'home':
      return <House size={15} aria-hidden="true" />
    case 'routines':
      return <Clock size={15} aria-hidden="true" />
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
  onOpenChange,
}: {
  open: boolean
  items: readonly CommandPaletteItem[]
  onOpenChange: (open: boolean) => void
}) {
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)

  const filtered = useMemo(
    () => filterPaletteItems(items, query),
    [items, query],
  )

  const orderedSections = useMemo(() => {
    const sections: Array<{
      group: CommandPaletteGroup
      entries: Array<{ item: CommandPaletteItem; flatIndex: number }>
    }> = []
    let flatIndex = 0
    for (const group of GROUP_ORDER) {
      const groupItems = filtered.filter((item) => item.group === group)
      if (groupItems.length === 0) continue
      const entries = groupItems.map((item) => ({
        item,
        flatIndex: flatIndex++,
      }))
      sections.push({ group, entries })
    }
    return sections
  }, [filtered])

  const flatItems = useMemo(
    () => orderedSections.flatMap((section) => section.entries),
    [orderedSections],
  )

  const safeActiveIndex =
    flatItems.length === 0 ? 0 : Math.min(activeIndex, flatItems.length - 1)

  useEffect(() => {
    if (open) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null
      setQuery('')
      setActiveIndex(0)
      requestAnimationFrame(() => inputRef.current?.focus())
      return
    }
    const prev = previousFocusRef.current
    previousFocusRef.current = null
    if (prev?.isConnected) prev.focus()
  }, [open])

  if (!open) return null

  const close = () => onOpenChange(false)

  const choose = (entry: { item: CommandPaletteItem } | undefined) => {
    if (!entry) return
    close()
    entry.item.onSelect()
  }

  const optionId = (index: number) => `${listId}-opt-${index}`

  const scrollToOption = (index: number) => {
    document
      .getElementById(optionId(index))
      ?.scrollIntoView({ block: 'nearest' })
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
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
    if (event.key === 'Home') {
      event.preventDefault()
      setActiveIndex(0)
      scrollToOption(0)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      const last = flatItems.length - 1
      setActiveIndex(last)
      scrollToOption(last)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      choose(flatItems[safeActiveIndex])
    }
  }

  return (
    <div className={styles.overlay}>
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close command palette"
        className={styles.scrimButton}
        onClick={close}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className={styles.palette}
      >
        <div className={styles.head}>
          <Search size={15} className={styles.searchIcon} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={
              flatItems[safeActiveIndex] ? optionId(safeActiveIndex) : undefined
            }
            aria-label="Command palette search"
            className={styles.input}
            placeholder="Jump to project, session, or command…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={handleKeyDown}
          />
          <span className={styles.esc} aria-hidden="true">
            Esc
          </span>
        </div>
        <div id={listId} role="listbox" className={styles.list}>
          {orderedSections.length === 0 ? (
            <p className={styles.empty}>No matching projects or commands.</p>
          ) : (
            orderedSections.map((section) => (
              <section key={section.group} aria-label={section.group}>
                <div className={styles.groupLabel}>{section.group}</div>
                {section.entries.map((entry) => {
                  const active = entry.flatIndex === safeActiveIndex
                  return (
                    <button
                      key={entry.item.id}
                      id={optionId(entry.flatIndex)}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={
                        active ? `${styles.item} ${styles.active}` : styles.item
                      }
                      onMouseMove={() => setActiveIndex(entry.flatIndex)}
                      onClick={() => choose(entry)}
                    >
                      <span className={styles.itemLeft}>
                        <span className={styles.itemIcon}>
                          {itemIcon(entry.item.iconKind)}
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
        <div className={styles.foot} aria-hidden="true">
          <span>↑↓ Navigate · ↵ Open · Esc Close</span>
          <span>
            {flatItems.length} {flatItems.length === 1 ? 'result' : 'results'}
          </span>
        </div>
      </div>
    </div>
  )
}
