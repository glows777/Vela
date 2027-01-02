/**
 * Session-scoped Herdr skill suggestions fetcher, live `onSkillSuggestion`
 * subscriber (with terminal-switch stale-response guards, reconnect reload,
 * and fail-loud load error + retry), and inline slot.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SkillSuggestionRecord } from '../../shared/herdr-skill-extraction.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { SkillSuggestionCard } from './skill-suggestion-card.tsx'

const UNSUPPORTED_METHOD_RE =
  /unsupported method|unknown method|method not found|not implemented/i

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
  reloadKey: string,
): {
  suggestions: readonly SkillSuggestionRecord[]
  loadError: string | null
  retrying: boolean
  retry: () => void
  applyUpdate: (record: SkillSuggestionRecord) => void
} {
  const [suggestions, setSuggestions] = useState<SkillSuggestionRecord[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [retrySeq, setRetrySeq] = useState(0)
  const requestSeqRef = useRef(0)
  const lastTerminalRef = useRef(terminalAddress)

  const applyUpdate = useCallback((record: SkillSuggestionRecord) => {
    setLoadError(null)
    setSuggestions((prev) => upsertSuggestion(prev, record))
  }, [])

  const retry = useCallback(() => {
    setRetrySeq((n) => n + 1)
  }, [])

  useEffect(() => {
    void reloadKey
    requestSeqRef.current += 1
    const seq = requestSeqRef.current
    const switchedTerminal = lastTerminalRef.current !== terminalAddress
    lastTerminalRef.current = terminalAddress
    if (switchedTerminal || !enabled || !terminalAddress) {
      setSuggestions([])
      setLoadError(null)
    }
    if (!enabled || !terminalAddress) {
      setRetrying(false)
      return
    }

    const getSkillSuggestions = vela?.herdr?.getSkillSuggestions
    const onSkillSuggestion = vela?.herdr?.onSkillSuggestion
    if (
      typeof getSkillSuggestions !== 'function' &&
      typeof onSkillSuggestion !== 'function'
    ) {
      setRetrying(false)
      return
    }

    let cancelled = false
    const unsubscribe =
      typeof onSkillSuggestion === 'function'
        ? onSkillSuggestion((update) => {
            if (cancelled || requestSeqRef.current !== seq) return
            if (update.terminal !== terminalAddress) return
            setLoadError(null)
            setSuggestions((prev) => upsertSuggestion(prev, update.suggestion))
          })
        : undefined

    if (typeof getSkillSuggestions === 'function') {
      if (retrySeq > 0) setRetrying(true)
      void getSkillSuggestions(terminalAddress).then(
        (snapshot) => {
          if (cancelled || requestSeqRef.current !== seq) return
          setRetrying(false)
          if (!snapshot || snapshot.terminal !== terminalAddress) return
          setLoadError(null)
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
        (cause) => {
          if (cancelled || requestSeqRef.current !== seq) return
          setRetrying(false)
          const detail = errorMessage(cause)
          if (UNSUPPORTED_METHOD_RE.test(detail)) return
          setLoadError(detail)
        },
      )
    }

    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [terminalAddress, enabled, reloadKey, retrySeq])

  return { suggestions, loadError, retrying, retry, applyUpdate }
}

export function HerdrSkillSuggestionsSlot({
  terminalAddress,
  enabled,
  reloadKey = '',
}: {
  terminalAddress: string
  enabled: boolean
  reloadKey?: string
}) {
  const { t } = useI18n()
  const { suggestions, loadError, retrying, retry, applyUpdate } =
    useSkillSuggestions(terminalAddress, enabled, reloadKey)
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

  if (visibleSuggestions.length === 0 && !loadError) return null

  return (
    <div
      data-skill-suggestions-slot="true"
      className="mt-3 flex flex-col gap-2"
    >
      {loadError ? (
        <div
          role="alert"
          data-skill-suggestions-load-error="true"
          className="flex flex-wrap items-center justify-between gap-2 rounded-paper border-[0.5px] border-hairline bg-accent-soft px-[12px] py-[8px] text-[12px] leading-[1.4] text-accent-ink"
        >
          <span className="min-w-0 flex-1 break-words">
            {t('herdr.skillSuggestion.loadFailed', { error: loadError })}
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-skill-suggestions-retry="true"
            loading={retrying}
            disabled={retrying}
            onClick={retry}
          >
            {t('common.action.retry')}
          </Button>
        </div>
      ) : null}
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
