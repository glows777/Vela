import { Check, Circle, ListChecks } from 'lucide-react'
import styles from './todo-card.module.css'
import type { TodoItem } from './todo-model.ts'

/** Warm inline checklist card for built-in `todo` tool calls and the session Inspector. */
export function TodoCard({
  items,
  compact = false,
  active = false,
}: {
  items: readonly TodoItem[]
  compact?: boolean
  active?: boolean
}) {
  const doneCount = items.filter((item) => item.status === 'done').length
  const totalCount = items.length
  const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0

  const seen = new Map<string, number>()
  const keyedItems = items.map((item) => {
    const count = (seen.get(item.text) ?? 0) + 1
    seen.set(item.text, count)
    return { item, key: `${item.text}:${count}` }
  })

  return (
    <section
      className={[styles.card, compact ? styles.compact : '']
        .filter(Boolean)
        .join(' ')}
      data-tool-name="todo"
      data-active={active ? 'true' : undefined}
      aria-label="Task progress"
    >
      <div className={styles.header}>
        <span className={styles.titleRow}>
          <ListChecks size={13} className={styles.icon} aria-hidden="true" />
          <span>Tasks</span>
        </span>
        <span className={styles.count}>
          {doneCount}/{totalCount}
        </span>
      </div>

      {totalCount === 0 ? (
        <p className={styles.cleared}>Task list cleared.</p>
      ) : (
        <>
          <div className={styles.barTrack} aria-hidden="true">
            <div className={styles.barFill} style={{ width: `${pct}%` }} />
          </div>
          <ul className={styles.list}>
            {keyedItems.map(({ item, key }) => (
              <li key={key} className={styles.item}>
                <span className={styles.mark} aria-hidden="true">
                  {item.status === 'done' ? (
                    <Check size={12} className={styles.doneMark} />
                  ) : item.status === 'in_progress' ? (
                    <span className={styles.progressDot} />
                  ) : (
                    <Circle size={11} className={styles.pendingMark} />
                  )}
                </span>
                <span
                  className={
                    item.status === 'done'
                      ? styles.doneText
                      : item.status === 'in_progress'
                        ? styles.progressText
                        : styles.pendingText
                  }
                >
                  {item.text}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
