/**
 * Session-scoped Herdr skill suggestions fetcher, live `onSkillSuggestion`
 * subscriber (with terminal-switch stale-response guards), and inline slot.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SkillSuggestionRecord } from '../../shared/herdr-skill-extraction.ts'
import { vela } from '../vela.ts'
import { SkillSuggestionCard } from './skill-suggestion-card.tsx'

function upsertSuggestion(
  current: readonly SkillSuggestionRecord[],
  incoming: SkillSuggestionRecord,
): SkillSuggestionRecord[] {
  const next = current.filter((item) => item.id !== incoming.id)
  next.push(incoming)
  next.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
  return next
}

function useSkillSuggestions(
  terminalAddress: string,
  enabled: boolean,
): {
  suggestions: readonly SkillSuggestionRecord[]
  applyUpdate: (record: SkillSuggestionRecord) => void
} {
  const [suggestions, setSuggestions] = useState<SkillSuggestionRecord[]>([])
  const requestSeqRef = useRef(0)

  const applyUpdate = useCallback((record: SkillSuggestionRecord) => {
    setSuggestions((prev) => upsertSuggestion(prev, record))
  }, [])

  useEffect(() => {
    requestSeqRef.current += 1
    const seq = requestSeqRef.current
    setSuggestions([])
    if (!enabled || !terminalAddress) return

    const getSkillSuggestions = vela?.herdr?.getSkillSuggestions
    const onSkillSuggestion = vela?.herdr?.onSkillSuggestion
    if (
      typeof getSkillSuggestions !== 'function' &&
      typeof onSkillSuggestion !== 'function'
    ) {
      return
    }

    let cancelled = false
    const unsubscribe =
      typeof onSkillSuggestion === 'function'
        ? onSkillSuggestion((update) => {
            if (cancelled || requestSeqRef.current !== seq) return
            if (update.terminal !== terminalAddress) return
            setSuggestions((prev) => upsertSuggestion(prev, update.suggestion))
          })
        : undefined

    if (typeof getSkillSuggestions === 'function') {
      void getSkillSuggestions(terminalAddress).then(
        (snapshot) => {
          if (cancelled || requestSeqRef.current !== seq) return
          if (!snapshot || snapshot.terminal !== terminalAddress) return
          setSuggestions((prev) => {
            let merged = [...snapshot.suggestions]
            for (const item of prev) {
              const existing = merged.find((entry) => entry.id === item.id)
              if (!existing || item.updatedAt > existing.updatedAt) {
                merged = upsertSuggestion(merged, item)
              }
            }
            merged.sort(
              (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt,
            )
            return merged
          })
        },
        () => {
          // Silently ignore unsupported-method or transient host errors.
        },
      )
    }

    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [terminalAddress, enabled])

  return { suggestions, applyUpdate }
}

export function HerdrSkillSuggestionsSlot({
  terminalAddress,
  enabled,
}: {
  terminalAddress: string
  enabled: boolean
}) {
  const { suggestions, applyUpdate } = useSkillSuggestions(
    terminalAddress,
    enabled,
  )
  const [trackedTerminal, setTrackedTerminal] = useState(terminalAddress)
  const [hiddenAcceptedIds, setHiddenAcceptedIds] = useState<
    ReadonlySet<string>
  >(() => new Set())

  if (trackedTerminal !== terminalAddress) {
    setTrackedTerminal(terminalAddress)
    if (hiddenAcceptedIds.size > 0) setHiddenAcceptedIds(new Set())
  }

  const visibleSuggestions = useMemo(
    () =>
      suggestions.filter((item) => {
        if (item.status === 'pending') return true
        if (item.status === 'accepted') return !hiddenAcceptedIds.has(item.id)
        return false
      }),
    [suggestions, hiddenAcceptedIds],
  )

  const handleHideAccepted = useCallback((id: string) => {
    setHiddenAcceptedIds((prev) => {
      if (prev.has(id)) return prev
      const next = new Set(prev)
      next.add(id)
      return next
    })
  }, [])

  if (visibleSuggestions.length === 0) return null

  return (
    <div
      data-skill-suggestions-slot="true"
      className="mt-3 flex flex-col gap-2"
    >
      {visibleSuggestions.map((suggestion) => (
        <SkillSuggestionCard
          key={suggestion.id}
          suggestion={suggestion}
          terminalAddress={terminalAddress}
          onUpdated={applyUpdate}
          onHideAccepted={handleHideAccepted}
        />
      ))}
    </div>
  )
}
