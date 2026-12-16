import {
  Check,
  Circle,
  CircleDashed,
  CircleHelp,
  CircleSlash,
} from 'lucide-react'
import styles from './state-mark.module.css'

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
      className={[styles.mark, quiet ? '' : styles[state]]
        .filter(Boolean)
        .join(' ')}
      size={size}
      aria-hidden="true"
    />
  )
}
