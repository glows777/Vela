import { cn } from '../ui/cn.ts'
import { styles } from './wordmark-styles.ts'

/** VELA in display type over its offset copy: the sidebar heading and the label above a Vela turn. */
export function Wordmark({
  small = false,
  heading = false,
}: {
  small?: boolean
  heading?: boolean
}) {
  const className = cn(styles.base, small && styles.small)
  return heading ? (
    <h1 className={className}>VELA</h1>
  ) : (
    <span className={className}>VELA</span>
  )
}
