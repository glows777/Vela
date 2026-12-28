/**
 * All-engine idle quick-reply suggestion hook (`ReplyChips`):
 * merges Claude Code's observe-only live dim suggestion (#1 when present)
 * with host background reply suggestions (utility model + zh/en regex fallback),
 * strictly gated on idle, non-working, non-blocked, non-empty sessions.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import {
  MAX_REPLY_CHIPS,
  mergeReplyChips,
} from '../../shared/herdr-reply-offers.ts'
import { vela } from '../vela.ts'
import { useClaudeSuggestion } from './use-claude-suggestion.ts'

export function useReplySuggestions({
  address,
  engine,
  isLive,
  isGuiChat,
  isWorking,
  isBlocked,
  isFreshEmpty,
  messages,
  turn,
  statusMs,
}: {
  address: string
  engine: string | null | undefined
  isLive: boolean
  isGuiChat: boolean
  isWorking: boolean
  isBlocked: boolean
  isFreshEmpty: boolean
  messages: readonly Message[] | undefined
  turn: number
  statusMs: number | null
}): {
  chips: string[]
  primaryIsClaude: boolean
  dismissSuggestions: () => void
} {
  const list = messages ?? []
  const last = list[list.length - 1]
  const hasAssistantTurn = Boolean(
    !isFreshEmpty && last?.role === 'assistant' && last.text.trim().length > 0,
  )
  const eligible =
    isLive && isGuiChat && !isWorking && !isBlocked && hasAssistantTurn
  const depKey = `${address}\0${turn}\0${statusMs ?? ''}\0${list.length}\0${last?.id ?? ''}`

  const { suggestion: claudeSuggestion, dismissSuggestion: dismissClaude } =
    useClaudeSuggestion({
      address,
      engine,
      isLive,
      isGuiChat,
      isWorking,
      isBlocked: isBlocked || !hasAssistantTurn,
      turn,
      statusMs,
      messageCount: list.length,
    })

  const [serverState, setServerState] = useState<{
    depKey: string
    turnHash: string
    chips: string[]
  }>({ depKey, turnHash: '', chips: [] })
  const dismissedKeyRef = useRef<string | null>(null)
  const expectedTurnHashRef = useRef<string>('')

  useEffect(() => {
    if (!eligible) {
      expectedTurnHashRef.current = ''
      setServerState({ depKey, turnHash: '', chips: [] })
      return
    }
    if (dismissedKeyRef.current === depKey) return
    expectedTurnHashRef.current = ''
    const getReplySuggestions = vela.herdr?.getReplySuggestions
    const onReplySuggestions = vela.herdr?.onReplySuggestions
    if (typeof getReplySuggestions !== 'function') return

    let cancelled = false
    const unsubscribe =
      typeof onReplySuggestions === 'function'
        ? onReplySuggestions((incoming) => {
            if (cancelled || dismissedKeyRef.current === depKey) return
            if (incoming.terminal !== address) return
            if (
              expectedTurnHashRef.current &&
              incoming.turnHash &&
              incoming.turnHash !== expectedTurnHashRef.current
            ) {
              return
            }
            if (incoming.turnHash) {
              expectedTurnHashRef.current = incoming.turnHash
            }
            setServerState({
              depKey,
              turnHash: incoming.turnHash,
              chips: incoming.chips,
            })
          })
        : undefined

    void getReplySuggestions(address).then(
      (res) => {
        if (cancelled || dismissedKeyRef.current === depKey || !res) return
        expectedTurnHashRef.current = res.turnHash
        setServerState({
          depKey,
          turnHash: res.turnHash,
          chips: res.chips,
        })
      },
      () => {
        if (!cancelled) {
          setServerState({ depKey, turnHash: '', chips: [] })
        }
      },
    )

    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [address, depKey, eligible])

  const activeServerChips =
    eligible &&
    serverState.depKey === depKey &&
    dismissedKeyRef.current !== depKey
      ? serverState.chips
      : []

  const activeClaudeSuggestion =
    eligible && dismissedKeyRef.current !== depKey ? claudeSuggestion : null

  const chips = useMemo(
    () =>
      mergeReplyChips(
        activeClaudeSuggestion,
        activeServerChips,
        MAX_REPLY_CHIPS,
      ),
    [activeClaudeSuggestion, activeServerChips],
  )

  const dismissSuggestions = () => {
    dismissedKeyRef.current = depKey
    dismissClaude()
    setServerState({ depKey, turnHash: '', chips: [] })
  }

  return {
    chips,
    primaryIsClaude: Boolean(activeClaudeSuggestion && chips.length > 0),
    dismissSuggestions,
  }
}
