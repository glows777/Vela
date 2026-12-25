/**
 * Fetches Claude Code's idle dynamic follow-up prompt suggestion from the live
 * terminal screen once after the turn settles, guarded strictly against busy/blocked
 * states, non-Claude engines, and ANSI/chrome noise.
 */

import { useEffect, useRef, useState } from 'react'
import { extractClaudeSuggestion } from '../../shared/claude-suggestion.ts'
import { normalizeHerdrEngine } from '../../shared/herdr.ts'
import { vela } from '../vela.ts'

const SETTLE_DELAY_MS = 450

export function useClaudeSuggestion({
  address,
  engine,
  isLive,
  isGuiChat,
  isWorking,
  isBlocked,
  turn,
  statusMs,
  messageCount,
}: {
  address: string
  engine: string | null | undefined
  isLive: boolean
  isGuiChat: boolean
  isWorking: boolean
  isBlocked: boolean
  turn: number
  statusMs: number | null
  messageCount: number
}): {
  suggestion: string | null
  dismissSuggestion: () => void
} {
  const isClaude = normalizeHerdrEngine(engine) === 'claude'
  const eligible = isLive && isGuiChat && isClaude && !isWorking && !isBlocked
  const depKey = `${address}\0${turn}\0${statusMs ?? ''}\0${messageCount}`
  const [state, setState] = useState<{
    depKey: string
    text: string | null
  }>({ depKey, text: null })
  const dismissedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (!eligible) {
      setState({ depKey, text: null })
      return
    }
    if (dismissedKeyRef.current === depKey) return
    const readScreen = vela.herdr?.readScreen
    if (typeof readScreen !== 'function') return
    let cancelled = false
    const timer = setTimeout(() => {
      void readScreen(address).then(
        (res) => {
          if (cancelled || dismissedKeyRef.current === depKey) return
          const extracted = extractClaudeSuggestion(res?.text ?? '')
          setState({ depKey, text: extracted })
        },
        () => {
          if (!cancelled) setState({ depKey, text: null })
        },
      )
    }, SETTLE_DELAY_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [address, depKey, eligible])

  const suggestion =
    eligible && state.depKey === depKey && dismissedKeyRef.current !== depKey
      ? state.text
      : null

  const dismissSuggestion = () => {
    dismissedKeyRef.current = depKey
    setState({ depKey, text: null })
  }

  return { suggestion, dismissSuggestion }
}
