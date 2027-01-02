/**
 * Session-scoped Herdr skill suggestions fetcher, live `onSkillSuggestion`
 * subscriber (with synchronous terminal projection, bounded module-level
 * hidden-accepted persistence, `visibilitychange` hidden-window recovery,
 * reconnect reload, and fail-loud load error + retry), and inline slot.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { SkillSuggestionRecord } from '../../shared/herdr-skill-extraction.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { SkillSuggestionCard } from './skill-suggestion-card.tsx'

const UNSUPPORTED_METHOD_RE =
  /unsupported method|unknown method|method not found|not implemented/i
const MAX_HIDDEN_ACCEPTED_IDS = 500

const hiddenAcceptedIds = new Set<string>()
const hiddenListeners = new Set<() => void>()
let hiddenVersion = 0

function subscribeHiddenAccepted(listener: () => void): () => void {
  hiddenListeners.add(listener)
  return () => {
    hiddenListeners.delete(listener)
  }
}

function getHiddenAcceptedVersion(): number {
  return hiddenVersion
}

function hideAcceptedSkillId(id: string): void {
  if (!id) return
  if (hiddenAcceptedIds.has(id)) return
  hiddenAcceptedIds.add(id)
  while (hiddenAcceptedIds.size > MAX_HIDDEN_ACCEPTED_IDS) {
    const oldest = hiddenAcceptedIds.values().next().value
    if (oldest === undefined) break
    hiddenAcceptedIds.delete(oldest)
  }
  hiddenVersion += 1
  for (const listener of hiddenListeners) listener()
}

function unhideAcceptedSkillId(id: string): void {
  if (!hiddenAcceptedIds.delete(id)) return
  hiddenVersion += 1
  for (const listener of hiddenListeners) listener()
}

function upsertSuggestion(
  current: readonly SkillSuggestionRecord[],
  incoming: SkillSuggestionRecord,
): SkillSuggestionRecord[] {
  const existing = current.find((item) => item.id === incoming.id)
  if (existing && existing.updatedAt > incoming.updatedAt) {
    return [...current]
  }
  const next = current.filter((item) => item.id !== incoming.id)
  next.push(incoming)
  next.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
  return next
}

type SlotState = {
  terminal: string
  items: SkillSuggestionRecord[]
  loadError: string | null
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
  const [slotState, setSlotState] = useState<SlotState>({
    terminal: terminalAddress,
    items: [],
    loadError: null,
  })
  const [retrying, setRetrying] = useState(false)
  const [retrySeq, setRetrySeq] = useState(0)
  const requestSeqRef = useRef(0)

  const applyUpdate = useCallback(
    (record: SkillSuggestionRecord) => {
      if (record.status !== 'accepted') {
        unhideAcceptedSkillId(record.id)
      }
      setSlotState((prev) => {
        const base = prev.terminal === terminalAddress ? prev.items : []
        return {
          terminal: terminalAddress,
          items: upsertSuggestion(base, record),
          loadError: null,
        }
      })
    },
    [terminalAddress],
  )

  const retry = useCallback(() => {
    setRetrySeq((n) => n + 1)
  }, [])

  useEffect(() => {
    void reloadKey
    const effectSeq = ++requestSeqRef.current
    if (!enabled || !terminalAddress) {
      setSlotState({ terminal: terminalAddress, items: [], loadError: null })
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

    const fetchSnapshot = (markRetrying: boolean) => {
      if (typeof getSkillSuggestions !== 'function') return
      const fetchSeq = ++requestSeqRef.current
      if (markRetrying) setRetrying(true)
      void getSkillSuggestions(terminalAddress).then(
        (snapshot) => {
          if (cancelled || requestSeqRef.current !== fetchSeq) return
          setRetrying(false)
          if (!snapshot || snapshot.terminal !== terminalAddress) return
          setSlotState((prev) => {
            const prior = prev.terminal === terminalAddress ? prev.items : []
            let merged = [...snapshot.suggestions]
            for (const item of prior) {
              const existing = merged.find((entry) => entry.id === item.id)
              if (!existing || item.updatedAt > existing.updatedAt) {
                merged = upsertSuggestion(merged, item)
              }
            }
            merged.sort(
              (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt,
            )
            return {
              terminal: terminalAddress,
              items: merged,
              loadError: null,
            }
          })
        },
        (cause) => {
          if (cancelled || requestSeqRef.current !== fetchSeq) return
          setRetrying(false)
          const detail = errorMessage(cause)
          if (UNSUPPORTED_METHOD_RE.test(detail)) return
          setSlotState((prev) => ({
            terminal: terminalAddress,
            items: prev.terminal === terminalAddress ? prev.items : [],
            loadError: detail,
          }))
        },
      )
    }

    const unsubscribe =
      typeof onSkillSuggestion === 'function'
        ? onSkillSuggestion((update) => {
            if (cancelled || requestSeqRef.current < effectSeq) return
            if (update.terminal !== terminalAddress) return
            if (update.suggestion.status !== 'accepted') {
              unhideAcceptedSkillId(update.suggestion.id)
            }
            setSlotState((prev) => {
              const base = prev.terminal === terminalAddress ? prev.items : []
              return {
                terminal: terminalAddress,
                items: upsertSuggestion(base, update.suggestion),
                loadError: null,
              }
            })
          })
        : undefined

    fetchSnapshot(retrySeq > 0)

    const onVisibilityChange = () => {
      if (cancelled || typeof document === 'undefined') return
      if (document.visibilityState === 'visible') {
        fetchSnapshot(false)
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      cancelled = true
      unsubscribe?.()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [terminalAddress, enabled, reloadKey, retrySeq])

  const isCurrentTerminal = enabled && slotState.terminal === terminalAddress
  return {
    suggestions: isCurrentTerminal ? slotState.items : [],
    loadError: isCurrentTerminal ? slotState.loadError : null,
    retrying: isCurrentTerminal ? retrying : false,
    retry,
    applyUpdate,
  }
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
  const hiddenVer = useSyncExternalStore(
    subscribeHiddenAccepted,
    getHiddenAcceptedVersion,
    getHiddenAcceptedVersion,
  )

  const visibleSuggestions = useMemo(() => {
    void hiddenVer
    return suggestions.filter((item) => {
      if (item.status === 'pending') return true
      if (item.status === 'accepted') return !hiddenAcceptedIds.has(item.id)
      return false
    })
  }, [suggestions, hiddenVer])

  const handleHideAccepted = useCallback((id: string) => {
    hideAcceptedSkillId(id)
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
