/**
 * Fetches Claude Code's idle dynamic follow-up prompt suggestion from an observe-only
 * ANSI-styled terminal snapshot (`readScreen(address, { styled: true })`) with a small
 * bounded retry schedule (450ms -> 1500ms -> 3000ms) so async suggestions arriving after
 * turn settle are captured without polling indefinitely.
 */

import { useEffect, useRef, useState } from 'react'
import { extractClaudeSuggestion } from '../../shared/claude-suggestion.ts'
import { normalizeHerdrEngine } from '../../shared/herdr.ts'
import { vela } from '../vela.ts'

const RETRY_DELAYS_MS = [450, 1_500, 3_000] as const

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
    let timer: ReturnType<typeof setTimeout> | undefined

    const attempt = (idx: number) => {
      if (cancelled || dismissedKeyRef.current === depKey) return
      const delay = RETRY_DELAYS_MS[idx]
      if (delay === undefined) return
      const waitMs = idx === 0 ? delay : delay - RETRY_DELAYS_MS[idx - 1]!
      timer = setTimeout(() => {
        if (cancelled || dismissedKeyRef.current === depKey) return
        void readScreen(address, { styled: true }).then(
          (res) => {
            if (cancelled || dismissedKeyRef.current === depKey) return
            const extracted = extractClaudeSuggestion(res?.text ?? '')
            if (extracted) {
              setState({ depKey, text: extracted })
              return
            }
            if (idx + 1 < RETRY_DELAYS_MS.length) {
              attempt(idx + 1)
            } else {
              setState({ depKey, text: null })
            }
          },
          () => {
            if (!cancelled) setState({ depKey, text: null })
          },
        )
      }, waitMs)
    }

    attempt(0)
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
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
