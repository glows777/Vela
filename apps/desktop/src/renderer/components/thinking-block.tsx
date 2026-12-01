import { ChevronRight } from 'lucide-react'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import styles from './thinking-block.module.css'
import {
  claimThinkingFocus,
  releaseThinkingFocus,
  setThinkingOpen,
  subscribeThinkingOpen,
  takeThinkingFocus,
  thinkingFocusClaim,
  thinkingOpen,
} from './thinking-state.ts'

/** The element the keyboard is on, or none; a removed node leaves Chromium on `body`. */
const nothingFocused = () =>
  document.activeElement === null || document.activeElement === document.body

/**
 * Collapsible reasoning block (`Thinking…` with live dot while active, `Thought` once complete).
 * Collapsed to a single header line by default so reasoning stays accessible without noise.
 *
 * Its open state lives per conversation (`thinking-state.ts`), so an answer that commits keeps the
 * block the reader opened open, and puts the keyboard focus back on its toggle.
 */
export function ThinkingBlock({
  text,
  active = false,
  sessionId,
}: {
  text: string
  active?: boolean
  sessionId: string
}) {
  const open = useSyncExternalStore(
    subscribeThinkingOpen,
    () => thinkingOpen(sessionId),
    () => thinkingOpen(sessionId),
  )
  const claim = useSyncExternalStore(
    subscribeThinkingOpen,
    () => thinkingFocusClaim(sessionId),
    () => thinkingFocusClaim(sessionId),
  )
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const focused = useRef(false)
  const selfFocus = useRef(false)
  const trimmed = text.trim()

  useEffect(() => {
    if (claim === 0 || !nothingFocused()) return
    // Only the newest reasoning block of a conversation takes over: a committed answer comes
    // before a live turn that is still drawing its own, and one toggle alone wins the claim.
    let newest: Element | null = null
    for (const node of document.querySelectorAll('[data-thinking-session]')) {
      if (node.getAttribute('data-thinking-session') === sessionId)
        newest = node
    }
    if (newest !== wrap.current || !takeThinkingFocus(sessionId)) return
    selfFocus.current = true
    button.current?.focus()
  }, [claim, sessionId])

  useEffect(() => {
    return () => {
      // The reader was on this toggle when the turn moved it to another block: claim the focus
      // back so the block that replaces it picks it up instead of leaving the window focused.
      if (focused.current) claimThinkingFocus(sessionId)
    }
  }, [sessionId])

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
        onBlur={(event) => {
          focused.current = false
          // A reader who moved on to another control keeps that focus.
          if (event.relatedTarget instanceof Node)
            releaseThinkingFocus(sessionId)
        }}
        onClick={() => setThinkingOpen(sessionId, !open)}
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
