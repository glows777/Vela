import { Check, Circle, ListChecks } from 'lucide-react'
import '../../styles/primitives-comp.css'
import { cn } from '../ui/cn.ts'
import type { TodoItem } from './todo-model.ts'

const styles = {
  card: 'group/todo flex flex-col gap-2 py-2.5 px-3 border border-paper-edge rounded-inner bg-canvas',
  compact: 'py-[9px] px-2.5',
  header: 'flex items-center justify-between gap-[var(--vela-space-2)]',
  titleRow:
    'flex items-center gap-1.5 text-ink text-[length:var(--vela-text-xs)] font-[650]',
  icon: 'text-teal',
  count: 'text-muted font-mono text-[11px] tabular-nums',
  barTrack:
    'w-full h-1 overflow-hidden rounded-[var(--vela-radius-pill)] bg-progress-track',
  barFill:
    'h-full rounded-[var(--vela-radius-pill)] bg-teal transition-[width] duration-quick ease-vela-out motion-reduce:transition-none',
  list: 'flex flex-col gap-[5px] m-0 p-0 list-none',
  item: 'flex items-start gap-[7px] text-[length:var(--vela-text-sm)] leading-[1.4]',
  itemCompact: 'text-[length:var(--vela-text-xs)]',
  mark: 'grid flex-none place-items-center w-3.5 h-[18px]',
  doneMark: 'text-teal',
  progressDot:
    'size-[7px] rounded-[var(--vela-radius-round)] bg-accent group-data-[active=true]/todo:animate-[todoPulse_1.4s_var(--vela-ease-out)_infinite] group-data-[active=true]/todo:motion-reduce:animate-none',
  pendingMark: 'text-subtle',
  doneText: 'text-muted line-through',
  progressText: 'text-ink font-semibold',
  pendingText: 'text-ink',
  cleared: 'm-0 text-muted text-[length:var(--vela-text-xs)]',
} as const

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
      className={cn(styles.card, compact && styles.compact)}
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
              <li
                key={key}
                className={cn(styles.item, compact && styles.itemCompact)}
              >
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
