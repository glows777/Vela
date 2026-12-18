import { ChevronRight, GitBranch, Globe, Terminal, Wrench } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { MessageToolCall } from '../../shared/bridge.ts'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { useLiveMotionScope } from './live-motion-context.ts'
import { styles } from './tool-group-styles.ts'
import {
  formatStepBlockLabel,
  pickStepBlockIcon,
  type StepBlockIconKind,
} from './tool-summary.ts'

const LIVE_WINDOW_MASK_THRESHOLD_PX = 132
const LIVE_WINDOW_BASH_THRESHOLD_PX = 210

function StepIcon({ icon, live }: { icon: StepBlockIconKind; live: boolean }) {
  if (icon === 'thinking') {
    return (
      <StatusMark
        state={live ? 'thinking' : 'thought'}
        size={live ? 14 : 13}
        tone={live ? 'live' : 'subtle'}
      />
    )
  }
  switch (icon) {
    case 'github':
      return (
        <GitBranch size={13} className={styles.stepIcon} aria-hidden="true" />
      )
    case 'globe':
      return <Globe size={13} className={styles.stepIcon} aria-hidden="true" />
    case 'terminal':
      return (
        <Terminal size={13} className={styles.stepIcon} aria-hidden="true" />
      )
    default:
      return <Wrench size={13} className={styles.stepIcon} aria-hidden="true" />
  }
}

/**
 * Direction 1B unified flat `Thought + Commands` step block:
 * - Single header line summarizing thinking + duration + tools (`Thought for 23s · Ran 1 command, 2 other steps`).
 * - Single click opens ONE left hairline rail showing thought prose + flat tool rows directly (zero nesting).
 * - While `live`, wraps the rail in a ~3.5-row top-soft-masked rising viewport; clicking header toggles full expansion.
 * - When `live -> settled`, smoothly glides shut (`1fr -> 0fr`) when bottom-following, or snaps in 0ms on history/reduced motion.
 */
export function ActivityStepBlock({
  label,
  icon = 'wrench',
  live = false,
  failedCount = 0,
  defaultOpen = false,
  hasBashRunning = false,
  itemCount = 0,
  thinkingSessionId,
  rollup = !live,
  children,
}: {
  label: string
  icon?: StepBlockIconKind
  live?: boolean
  failedCount?: number
  defaultOpen?: boolean
  hasBashRunning?: boolean
  itemCount?: number
  thinkingSessionId?: string
  rollup?: boolean
  children: ReactNode
}) {
  const { allowLiveMotion } = useLiveMotionScope()
  const [open, setOpen] = useState(() => Boolean(live || defaultOpen))
  const [expandedFull, setExpandedFull] = useState(() => !live)
  const [masked, setMasked] = useState(false)
  const railRef = useRef<HTMLDivElement>(null)
  const wasLiveRef = useRef(live)
  const userToggledRef = useRef(false)

  // Handle live <-> settled transitions on the SAME mounted step block.
  useEffect(() => {
    const prevLive = wasLiveRef.current
    wasLiveRef.current = live
    if (prevLive === live) return
    if (live) {
      setOpen(true)
      if (!userToggledRef.current) setExpandedFull(false)
    } else {
      setExpandedFull(true)
      if (!userToggledRef.current && !defaultOpen) {
        setOpen(false)
      }
    }
  }, [live, defaultOpen])

  // Detect whether the live rail overflows the compact ~3.5-row viewport for the top soft mask.
  useEffect(() => {
    if (!live || expandedFull || !open) {
      setMasked(false)
      return
    }
    const el = railRef.current
    if (!el) return
    const threshold = hasBashRunning
      ? LIVE_WINDOW_BASH_THRESHOLD_PX
      : LIVE_WINDOW_MASK_THRESHOLD_PX
    const nextMasked = el.scrollHeight > threshold || itemCount >= 4
    setMasked(nextMasked)
  }, [live, expandedFull, open, hasBashRunning, itemCount])

  const handleToggle = () => {
    userToggledRef.current = true
    if (live) {
      if (!open) {
        setOpen(true)
        setExpandedFull(true)
      } else if (!expandedFull && (masked || itemCount >= 3)) {
        setExpandedFull(true)
      } else {
        setOpen((v) => !v)
      }
      return
    }
    setExpandedFull(true)
    setOpen((v) => !v)
  }

  const isExpandedState = live ? open && (expandedFull || !masked) : open

  return (
    <div
      className={styles.stepWrap}
      data-step-block="true"
      data-step-live={live ? 'true' : 'false'}
      data-turn-rollup={rollup ? 'true' : undefined}
      data-thinking-session={thinkingSessionId}
    >
      <button
        type="button"
        className={styles.stepTrigger}
        aria-expanded={open}
        onClick={handleToggle}
      >
        <StepIcon icon={icon} live={live} />
        <span className={cn(styles.stepLabel, live && 'vela-shimmer-text')}>
          {label}
        </span>
        {failedCount > 0 ? (
          <span className={styles.errBadge}>{failedCount} failed</span>
        ) : null}
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn(styles.chevron, isExpandedState && styles.chevronOpen)}
        />
      </button>
      <Collapsible open={open} animateOnMount={false}>
        <div
          className="vela-step-live-window"
          data-full={!live || expandedFull ? 'true' : 'false'}
          data-masked={live && !expandedFull && masked ? 'true' : undefined}
          data-bash-open={
            live && !expandedFull && hasBashRunning ? 'true' : undefined
          }
          data-live-motion={allowLiveMotion ? 'true' : 'false'}
        >
          <div
            ref={railRef}
            className={styles.stepRail}
            onClickCapture={() => {
              userToggledRef.current = true
            }}
          >
            {children}
          </div>
        </div>
      </Collapsible>
    </div>
  )
}

/**
 * Completed-turn rollup wrapper delegating to the unified flat `ActivityStepBlock`.
 */
export function TurnRollup({
  durationMs,
  toolCount,
  failedCount,
  hasCommentary,
  hasThinking = false,
  tools = [],
  defaultOpen = false,
  thinkingSessionId,
  children,
}: {
  durationMs?: number
  toolCount: number
  failedCount: number
  hasCommentary: boolean
  hasThinking?: boolean
  tools?: readonly MessageToolCall[]
  defaultOpen?: boolean
  thinkingSessionId?: string
  children: ReactNode
}) {
  const label = formatStepBlockLabel({
    tools,
    toolCount,
    hasThinking,
    hasCommentary,
    durationMs,
    live: false,
  })
  const icon = pickStepBlockIcon(tools, hasThinking)

  return (
    <ActivityStepBlock
      label={label}
      icon={icon}
      live={false}
      failedCount={failedCount}
      defaultOpen={defaultOpen}
      thinkingSessionId={thinkingSessionId}
      rollup
    >
      {children}
    </ActivityStepBlock>
  )
}
