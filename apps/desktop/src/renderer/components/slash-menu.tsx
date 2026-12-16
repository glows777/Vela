import { useEffect, useRef } from 'react'
import type { SlashCommandItem } from './slash-commands.ts'

const styles = {
  menu: 'absolute right-0 bottom-[calc(100%+8px)] left-0 z-20 flex flex-col max-h-64 p-[5px] overflow-y-auto border border-line rounded-[11px] bg-popover backdrop-blur-[20px] backdrop-saturate-[1.3] text-ink shadow-popover overscroll-contain animate-[vela-popover-in_var(--vela-duration-micro)_var(--vela-ease-out)]',
  item: 'flex items-baseline justify-between gap-2.5 w-full min-h-[29px] py-[5px] px-[9px] border-0 rounded-[7px] bg-transparent text-inherit text-left cursor-default transition-[background-color] duration-[90ms] ease-vela-out data-[active]:not-active:bg-menu-hover active:bg-surface-active',
  left: 'flex flex-1 items-baseline gap-2 min-w-0',
  name: 'flex-none text-teal font-mono text-[12px] font-semibold',
  hint: 'flex-none text-subtle font-mono text-[11px]',
  desc: 'flex-1 min-w-0 overflow-hidden text-muted text-[12px] text-ellipsis whitespace-nowrap',
  cat: 'flex-none text-subtle text-[10.5px] font-medium capitalize',
} as const

/** Floating `/` autocomplete menu anchored above the composer. */
export function SlashMenu({
  items,
  activeIndex,
  onHover,
  onSelect,
}: {
  items: readonly SlashCommandItem[]
  activeIndex: number
  onHover: (index: number) => void
  onSelect: (item: SlashCommandItem) => void
}) {
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-slash-idx="${activeIndex}"]`,
    )
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  if (items.length === 0) return null

  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label="Slash commands"
      className={styles.menu}
    >
      {items.map((item, index) => (
        <button
          key={item.name}
          type="button"
          role="option"
          tabIndex={-1}
          aria-selected={index === activeIndex}
          data-active={index === activeIndex || undefined}
          data-slash-idx={index}
          className={styles.item}
          onPointerDown={(event) => event.preventDefault()}
          onPointerMove={() => onHover(index)}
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
    </div>
  )
}
