import {
  Check,
  Circle,
  CircleDashed,
  CircleHelp,
  CircleSlash,
} from 'lucide-react'
import { cn } from '../ui/cn.ts'

const styles = {
  mark: 'flex-none',
  running: 'text-ink',
  unstarted: 'text-muted',
  queued: 'text-muted',
  waiting: 'text-accent',
  done: 'text-teal',
  stopped: 'text-muted',
} as const

const marks = {
  running: Circle,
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
  state: keyof typeof marks
  size?: number
  quiet?: boolean
}) {
  const Icon = marks[state]
  return (
    <Icon
      className={cn(styles.mark, !quiet && styles[state])}
      size={size}
      aria-hidden="true"
    />
  )
}
