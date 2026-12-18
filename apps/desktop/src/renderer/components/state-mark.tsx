import { Check, CircleDashed, CircleHelp, CircleSlash } from 'lucide-react'
import { cn } from '../ui/cn.ts'
import { ThinkingMark } from '../ui/thinking-mark.tsx'

const styles = {
  mark: 'flex-none',
  unstarted: 'text-muted',
  queued: 'text-muted',
  waiting: 'text-accent',
  done: 'text-teal',
  stopped: 'text-muted',
} as const

const marks = {
  queued: CircleDashed,
  waiting: CircleHelp,
  done: Check,
  unstarted: CircleDashed,
  stopped: CircleSlash,
} as const

/** The icon that goes with a session's one state word (app.md, states). */
export function StateMark({
  state,
  size = 16,
  quiet = false,
}: {
  state: 'running' | keyof typeof marks
  size?: number
  quiet?: boolean
}) {
  if (state === 'running') {
    return (
      <ThinkingMark
        active
        size={Math.max(12, size - 2)}
        tone={quiet ? 'subtle' : 'live'}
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
