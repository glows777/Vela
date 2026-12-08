import { useEffect, useRef } from 'react'
import type { SlashCommandItem } from './slash-commands.ts'
import styles from './slash-menu.module.css'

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
