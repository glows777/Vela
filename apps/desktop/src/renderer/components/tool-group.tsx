import { ChevronRight, GitBranch, Globe, Terminal, Wrench } from 'lucide-react'
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { MessageToolCall } from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { TranscriptImage } from './image-preview.tsx'
import { useLiveMotionScope } from './live-motion-context.ts'
import { isUnclaimedFocus } from './thinking-block.tsx'
import {
  subscribeThinkingOpen,
  takeThinkingFocus,
  takeThinkingHandoff,
  thinkingFocusClaim,
  thinkingFocusEpoch,
  thinkingHandoff,
  thinkingHandoffEpoch,
  thinkingLiveEpoch,
} from './thinking-state.ts'
import { styles } from './tool-group-styles.ts'
import {
  type CollapsedStepImage,
  formatStepBlockLabel,
  pickStepBlockIcon,
  type StepBlockIconKind,
} from './tool-summary.ts'

const LIVE_WINDOW_MASK_THRESHOLD_PX = 132
const LIVE_WINDOW_BASH_THRESHOLD_PX = 260

const useBeforePaint =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

function nothingFocused(): boolean {
  return isUnclaimedFocus()
}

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
 * - While `live`, wraps the rail in a ~3.5-row top-soft-masked rising viewport; clicking header or any tool unlocks full height.
 * - When `live -> settled` or `rollup: false -> true`, smoothly glides shut (`1fr -> 0fr`) when bottom-following,
 *   or snaps in 0ms under `!following` / history / silent sync / `prefers-reduced-motion`.
 * - Preserves live `ThinkingBlock` open state and keyboard focus handoff when committing into a step block.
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
  collapsedImages,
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
  collapsedImages?: readonly CollapsedStepImage[]
  children: ReactNode
}) {
  const { t } = useI18n()
  const { allowLiveMotion } = useLiveMotionScope()
  const [open, setOpen] = useState(() => Boolean(live || defaultOpen))
  const [expandedFull, setExpandedFull] = useState(() => !live)
  const [masked, setMasked] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const wasLiveRef = useRef(live)
  const wasRollupRef = useRef(rollup)
  const userToggledRef = useRef(false)
  const sessionKeyRef = useRef(thinkingSessionId ?? '')
  const mountEpochRef = useRef(
    !live && thinkingSessionId ? thinkingLiveEpoch(thinkingSessionId) : -1,
  )
  if (sessionKeyRef.current !== (thinkingSessionId ?? '')) {
    sessionKeyRef.current = thinkingSessionId ?? ''
    mountEpochRef.current =
      !live && thinkingSessionId ? thinkingLiveEpoch(thinkingSessionId) : -1
  }

  const handoff = useSyncExternalStore(
    subscribeThinkingOpen,
    () => (thinkingSessionId ? thinkingHandoff(thinkingSessionId) : 0),
    () => 0,
  )
  const focusClaim = useSyncExternalStore(
    subscribeThinkingOpen,
    () => (thinkingSessionId ? thinkingFocusClaim(thinkingSessionId) : 0),
    () => 0,
  )

  const isNewestThinkingNode = () => {
    if (!thinkingSessionId || !wrapRef.current) return false
    let last: Element | null = null
    for (const node of document.querySelectorAll('[data-thinking-session]')) {
      if (node.getAttribute('data-thinking-session') === thinkingSessionId) {
        last = node
      }
    }
    return last !== null && last === wrapRef.current
  }

  // Adopt expanded state & focus if a live `ThinkingBlock` handed off when committing into this block.
  useBeforePaint(() => {
    if (
      live ||
      !thinkingSessionId ||
      handoff === 0 ||
      thinkingHandoffEpoch(thinkingSessionId) !== mountEpochRef.current
    ) {
      return
    }
    if (!isNewestThinkingNode()) return
    if (
      !takeThinkingHandoff(
        thinkingSessionId,
        `step:${thinkingSessionId}:${handoff}`,
      )
    ) {
      return
    }
    userToggledRef.current = true
    setExpandedFull(true)
    setOpen(true)
  }, [handoff, live, thinkingSessionId])

  useBeforePaint(() => {
    if (
      live ||
      !thinkingSessionId ||
      focusClaim === 0 ||
      thinkingFocusEpoch(thinkingSessionId) !== mountEpochRef.current ||
      !nothingFocused()
    ) {
      return
    }
    if (!isNewestThinkingNode()) return
    if (!takeThinkingFocus(thinkingSessionId)) return
    triggerRef.current?.focus()
  }, [focusClaim, live, thinkingSessionId])

  // Handle `live -> settled` AND Herdr multi-step `rollup: false -> true` transitions on the SAME mounted block.
  useEffect(() => {
    const prevLive = wasLiveRef.current
    const prevRollup = wasRollupRef.current
    wasLiveRef.current = live
    wasRollupRef.current = rollup
    if (prevLive === live && prevRollup === rollup) return
    if (live) {
      setOpen(true)
      if (!userToggledRef.current) setExpandedFull(false)
    } else if ((!prevRollup && rollup) || (prevLive && !live)) {
      setExpandedFull(true)
      if (!userToggledRef.current && !defaultOpen) {
        setOpen(false)
      }
    }
  }, [live, rollup, defaultOpen])

  // Detect live rail overflow (including dynamic prose/Bash growth) while in compact masked viewport.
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
    const measure = () => {
      setMasked(el.scrollHeight > threshold || itemCount >= 4)
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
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
      ref={wrapRef}
      className={styles.stepWrap}
      data-step-block="true"
      data-step-live={live ? 'true' : 'false'}
      data-turn-rollup={rollup ? 'true' : undefined}
      data-thinking-session={thinkingSessionId}
    >
      <button
        ref={triggerRef}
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
          <span className={styles.errBadge}>
            {t('chat.tool.failedCount', { count: failedCount })}
          </span>
        ) : null}
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn(styles.chevron, isExpandedState && styles.chevronOpen)}
        />
      </button>
      <Collapsible
        open={open}
        animateOnMount={false}
        instant={!allowLiveMotion && !userToggledRef.current}
      >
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
            onClickCapture={(event) => {
              userToggledRef.current = true
              const target = event.target
              if (target instanceof Element && target.closest('button')) {
                setExpandedFull(true)
              }
            }}
          >
            {children}
          </div>
        </div>
      </Collapsible>
      {!live && !open && collapsedImages && collapsedImages.length > 0 ? (
        <div
          className={styles.collapsedImageStrip}
          data-step-collapsed-images="true"
        >
          {collapsedImages.map((item) => (
            <TranscriptImage
              key={item.key}
              sessionId={item.sessionId}
              image={item.image}
              maxWidth={180}
            />
          ))}
        </div>
      ) : null}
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
  collapsedImages,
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
  collapsedImages?: readonly CollapsedStepImage[]
  children: ReactNode
}) {
  const { locale } = useI18n()
  const label = formatStepBlockLabel(
    {
      tools,
      toolCount,
      hasThinking,
      hasCommentary,
      durationMs,
      live: false,
    },
    locale,
  )
  const icon = pickStepBlockIcon(tools, hasThinking)

  return (
    <ActivityStepBlock
      label={label}
      icon={icon}
      live={false}
      failedCount={failedCount}
      defaultOpen={defaultOpen}
      thinkingSessionId={thinkingSessionId}
      collapsedImages={collapsedImages}
      rollup
    >
      {children}
    </ActivityStepBlock>
  )
}
