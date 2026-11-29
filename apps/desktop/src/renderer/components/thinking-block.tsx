import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import styles from './thinking-block.module.css'

/**
 * Collapsible reasoning block (`Thinking…` with live dot while active, `Thought` once complete).
 * Collapsed to a single header line by default so reasoning stays accessible without noise.
 */
export function ThinkingBlock({
  text,
  active = false,
}: {
  text: string
  active?: boolean
}) {
  const [open, setOpen] = useState(false)
  const trimmed = text.trim()
  if (!trimmed && !active) return null

  return (
    <div
      className={styles.wrap}
      data-thinking-active={active ? 'true' : 'false'}
    >
      <button
        type="button"
        className={styles.header}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {active ? <span className={styles.liveDot} aria-hidden="true" /> : null}
        <span className={styles.label}>{active ? 'Thinking…' : 'Thought'}</span>
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={[styles.chevron, open ? styles.chevronOpen : '']
            .filter(Boolean)
            .join(' ')}
        />
      </button>
      {open && trimmed ? <pre className={styles.body}>{trimmed}</pre> : null}
    </div>
  )
}
