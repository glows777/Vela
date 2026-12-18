import { CircleDashed, CircleSlash } from 'lucide-react'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'

const styles = {
  mark: 'flex-none',
  unstarted: 'text-muted',
  queued: 'text-muted',
  stopped: 'text-muted',
} as const

const marks = {
  queued: CircleDashed,
  unstarted: CircleDashed,
  stopped: CircleSlash,
} as const

/** The icon that goes with a session's one state word (app.md, states). */
export function StateMark({
  state,
  size = 16,
  quiet = false,
}: {
  state: 'running' | 'waiting' | 'done' | keyof typeof marks
  size?: number
  quiet?: boolean
}) {
  if (state === 'running') {
    return (
      <StatusMark
        state="working"
        size={size}
        tone={quiet ? 'subtle' : 'teal'}
        className={styles.mark}
      />
    )
  }
  if (state === 'waiting') {
    return (
      <StatusMark
        state="blocked"
        size={size}
        tone={quiet ? 'subtle' : 'accent'}
        className={styles.mark}
      />
    )
  }
  if (state === 'done') {
    return (
      <StatusMark
        state="done"
        size={size}
        tone={quiet ? 'subtle' : 'teal'}
        className={styles.mark}
      />
    )
  }
  const Icon = marks[state]
  return (
    <Icon
      className={cn(styles.mark, !quiet && styles[state])}
      size={size}
      aria-hidden="true"
    />
  )
}
