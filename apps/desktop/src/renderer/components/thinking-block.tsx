import { ChevronRight } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { ReplyText } from './streaming-markdown.tsx'
import { styles } from './thinking-block-styles.ts'
import {
  beginLiveThinkingEpoch,
  claimThinkingFocus,
  handOffThinkingOpen,
  LIVE_THINKING_BLOCK,
  releaseThinkingFocus,
  setThinkingOpen,
  subscribeThinkingOpen,
  takeThinkingFocus,
  takeThinkingHandoff,
  thinkingFocusClaim,
  thinkingFocusEpoch,
  thinkingHandoff,
  thinkingHandoffEpoch,
  thinkingLiveEpoch,
  thinkingOpen,
} from './thinking-state.ts'

/** Before the first paint, so a block that takes over another's state never flashes collapsed. */
const useBeforePaint =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

/** The element the keyboard is on, or none; removed nodes leave focus on `body` or Radix dialog root. */
export function isUnclaimedFocus(
  active: Element | null = document.activeElement,
): boolean {
  if (
    active === null ||
    active === document.body ||
    active === document.documentElement
  ) {
    return true
  }
  return (
    active.getAttribute('role') === 'dialog' ||
    active.getAttribute('data-overlay-layer') === 'dialog' ||
    active.classList.contains('vela-sheet-content')
  )
}

const nothingFocused = () => isUnclaimedFocus()

/**
 * Collapsible reasoning block (`Thinking…` with live dot while active, `Thought` once complete).
 * Collapsed to a single header line by default so reasoning stays accessible without noise.
 *
 * `blockId` is the message id, or `LIVE_THINKING_BLOCK` for the in-flight turn, so opening one
 * turn's reasoning opens that turn alone. The live block hands its state to the committed message
 * that replaces it (`thinking-state.ts`), which is also where the keyboard focus goes.
 */
export function ThinkingBlock({
  text,
  active = false,
  sessionId,
  blockId,
}: {
  text: string
  active?: boolean
  sessionId: string
  blockId: string
}) {
  const { t } = useI18n()
  const readOpen = () => thinkingOpen(sessionId, blockId)
  const open = useSyncExternalStore(subscribeThinkingOpen, readOpen, readOpen)
  const focusClaim = useSyncExternalStore(
    subscribeThinkingOpen,
    () => thinkingFocusClaim(sessionId),
    () => 0,
  )
  const handoff = useSyncExternalStore(
    subscribeThinkingOpen,
    () => thinkingHandoff(sessionId),
    () => 0,
  )
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const focused = useRef(false)
  const selfFocus = useRef(false)
  const live = blockId === LIVE_THINKING_BLOCK
  const blockKeyRef = useRef(`${sessionId}\0${blockId}`)
  const mountEpochRef = useRef(live ? -1 : thinkingLiveEpoch(sessionId))
  const nextKey = `${sessionId}\0${blockId}`
  if (blockKeyRef.current !== nextKey) {
    blockKeyRef.current = nextKey
    mountEpochRef.current = live ? -1 : thinkingLiveEpoch(sessionId)
  }
  const openNow = useRef(open)
  openNow.current = open
  const trimmed = text.trim()

  /** Whether this is the last reasoning block of its conversation on screen right now. */
  const newest = () => {
    let last: Element | null = null
    for (const node of document.querySelectorAll('[data-thinking-session]')) {
      if (node.getAttribute('data-thinking-session') === sessionId) last = node
    }
    return last !== null && last === wrap.current
  }

  useBeforePaint(() => {
    // Advance the live epoch and drop any unspent handoff from a previous dead run.
    if (live) beginLiveThinkingEpoch(sessionId)
  }, [live, sessionId])

  useBeforePaint(() => {
    if (
      live ||
      handoff === 0 ||
      thinkingHandoffEpoch(sessionId) !== mountEpochRef.current
    ) {
      return
    }
    // Only the newly mounted committed turn from this epoch (and newest if multiple blocks
    // commit together) adopts the live block's open state.
    if (!newest()) return
    takeThinkingHandoff(sessionId, blockId)
  }, [handoff, live, sessionId, blockId])

  useBeforePaint(() => {
    if (
      live ||
      focusClaim === 0 ||
      thinkingFocusEpoch(sessionId) !== mountEpochRef.current ||
      !nothingFocused() ||
      !newest()
    ) {
      return
    }
    if (!takeThinkingFocus(sessionId)) return
    selfFocus.current = true
    button.current?.focus()
  }, [focusClaim, live, sessionId])

  useBeforePaint(() => {
    return () => {
      // The turn moved this block's state or focus to another: hand both over instead of letting
      // the reader's choice go with the removed toggle.
      if (live) handOffThinkingOpen(sessionId, blockId, openNow.current)
      if (focused.current) claimThinkingFocus(sessionId)
    }
  }, [live, sessionId, blockId])

  if (!trimmed && !active) return null

  return (
    <div
      ref={wrap}
      className={styles.wrap}
      data-thinking-active={active ? 'true' : 'false'}
      data-thinking-session={sessionId}
    >
      <button
        ref={button}
        type="button"
        className={styles.header}
        aria-expanded={open}
        onFocus={() => {
          focused.current = true
          if (selfFocus.current) {
            selfFocus.current = false
            return
          }
          // Recorded as soon as the reader is on the toggle: the block that replaces it may mount
          // before this one is removed, and then has nothing left to look up.
          claimThinkingFocus(sessionId)
        }}
        onBlur={() => {
          focused.current = false
          // Leaving this toggle for anything else — another control, or text that cannot hold
          // focus, where `relatedTarget` is null — means the claim is not the reader's choice any
          // more. The commit that replaces this block removes it from the page instead, and that
          // path re-claims for the block that takes over, so tell the two apart by whether the
          // toggle is still on the page once the blur has settled.
          const node = button.current
          queueMicrotask(() => {
            if (node?.isConnected) releaseThinkingFocus(sessionId)
          })
        }}
        onClick={() => setThinkingOpen(sessionId, blockId, !open)}
      >
        <StatusMark
          state={active ? 'thinking' : 'thought'}
          size={active ? 14 : 13}
          tone={active ? 'live' : 'subtle'}
        />
        <StatusShimmer
          className={styles.label}
          label={active ? t('chat.live.thinking') : t('chat.live.thought')}
          active={active}
        />
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn(styles.chevron, open && styles.chevronOpen)}
        />
      </button>
      <Collapsible open={open && Boolean(trimmed)}>
        <div className={styles.body} data-thinking-body="true">
          <ReplyText
            text={trimmed}
            live={active}
            inLiveTurn={active}
            allowMdx={false}
          />
        </div>
      </Collapsible>
    </div>
  )
}
