import { ArrowDown } from 'lucide-react'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import styles from './conversation.module.css'

/** Where each conversation was left, so switching projects or sessions keeps its place. */
const places = new Map<string, number>()

/**
 * The scrolling conversation column. A conversation opens where it was left, or at
 * its newest turn; new turns follow only when the reader is at the bottom.
 */
export function Conversation({
  label,
  place,
  centered = false,
  children,
}: {
  label: string
  place: string
  /** Centers messages in a 720px reading column while keeping the scrollbar at the pane edge. */
  centered?: boolean
  children: ReactNode
}) {
  const box = useRef<HTMLElement>(null)
  const pinned = useRef(true)
  const lastHeight = useRef(0)
  const restore = useRef<number | undefined>(undefined)
  const [showJump, setShowJump] = useState(false)

  useLayoutEffect(() => {
    const node = box.current
    if (!node) return
    const saved = places.get(place)
    restore.current = saved
    node.scrollTop = saved ?? node.scrollHeight
    lastHeight.current = node.scrollHeight
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    pinned.current = saved === undefined || distance < 48
    setShowJump(saved !== undefined && distance > 160)
    return () => {
      places.set(place, restore.current ?? node.scrollTop)
    }
  }, [place])

  useLayoutEffect(() => {
    const node = box.current
    if (!node) return
    // History and inline actions can arrive in separate renders. Keep the saved
    // offset until there is enough content to restore it.
    if (restore.current !== undefined) {
      node.scrollTop = restore.current
      if (node.scrollTop + 1 >= restore.current) {
        restore.current = undefined
        pinned.current =
          node.scrollHeight - node.scrollTop - node.clientHeight < 48
      }
    } else if (
      pinned.current &&
      lastHeight.current !== node.scrollHeight &&
      lastHeight.current - node.scrollTop - node.clientHeight < 48
    ) {
      node.scrollTop = node.scrollHeight
    }
    lastHeight.current = node.scrollHeight
  })

  return (
    <div className={styles.wrap}>
      <section
        ref={box}
        className={[styles.conversation, centered ? styles.centered : '']
          .filter(Boolean)
          .join(' ')}
        aria-label={label}
        onScroll={(event) => {
          const node = event.currentTarget
          places.set(place, node.scrollTop)
          const distance =
            node.scrollHeight - node.scrollTop - node.clientHeight
          pinned.current = distance < 48
          setShowJump(distance > 160)
        }}
      >
        {children}
      </section>
      {showJump ? (
        <button
          type="button"
          className={styles.jumpBottom}
          aria-label="Jump to bottom"
          onClick={() => {
            const node = box.current
            if (!node) return
            pinned.current = true
            setShowJump(false)
            node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' })
          }}
        >
          <ArrowDown size={13} aria-hidden="true" />
          <span>Jump to bottom</span>
        </button>
      ) : null}
    </div>
  )
}
