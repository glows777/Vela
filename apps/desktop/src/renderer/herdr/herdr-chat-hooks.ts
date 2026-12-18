/**
 * Focused `⌘F` / `Ctrl+F` (`FIND_IN_SESSION_EVENT`) find-bar state hook for `HerdrChatView`,
 * resetting cleanly on `terminal.address` switches while `<HerdrChatView />` stays mounted.
 */

import { type RefObject, useEffect, useState } from 'react'
import { FIND_IN_SESSION_EVENT } from '../frame/use-app-shortcuts.ts'

/** Listens for `⌘F` / `Ctrl+F` find events on the active Herdr chat `<main>` container. */
export function useHerdrFindInSession(
  containerRef: RefObject<HTMLElement | null>,
  address: string,
  enabled: boolean,
): {
  findOpen: boolean
  findFocusSeq: number
  closeFind: () => void
} {
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusSeq, setFindFocusSeq] = useState(0)
  const [tracked, setTracked] = useState(address)

  if (tracked !== address) {
    setTracked(address)
    setFindOpen(false)
  }

  useEffect(() => {
    const node = containerRef.current
    if (!node || !enabled) return
    const openFind = () => {
      setFindOpen(true)
      setFindFocusSeq((value) => value + 1)
    }
    node.addEventListener(FIND_IN_SESSION_EVENT, openFind)
    return () => node.removeEventListener(FIND_IN_SESSION_EVENT, openFind)
  }, [containerRef, enabled])

  return {
    findOpen,
    findFocusSeq,
    closeFind: () => setFindOpen(false),
  }
}
