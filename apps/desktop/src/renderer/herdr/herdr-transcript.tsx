/**
 * Tier 1 structured transcript body (`HerdrTranscriptBody`) and Herdr-specific
 * transcript exports for `HerdrChatView`, Projects drawer `[ Session ]` tab,
 * and transcript tests.
 */

import {
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useState,
} from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrLivePreview,
  HerdrLocalizedSummary,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  AssistantImageContext,
  type AssistantImageReader,
} from '../components/assistant-image-context.ts'
import {
  ConversationStage,
  type ScrollAnchor,
} from '../components/conversation-stage.tsx'
import { StepSummaryContext } from '../components/step-summary-context.ts'
import type { HerdrMessageAttachment } from '../conversation-chrome/attachment-chips.tsx'
import {
  buildPendingTranscriptState,
  isBindableHerdrTerminal,
  useHerdrTranscript,
} from '../conversation-chrome/use-transcript.ts'
import { vela } from '../vela.ts'
import { HerdrLiveStatusRow } from './herdr-live-preview-turn.tsx'
import type { HerdrMessageActionCallbacks } from './herdr-message-actions.tsx'
import { useHerdrConversationSource } from './use-herdr-conversation-source.ts'

export {
  enqueueOptimisticEntry,
  filterPendingOptimisticEntries,
  rollbackOptimisticEntry,
  useOptimisticHerdrMessages,
} from './herdr-optimistic.ts'
export {
  buildPendingTranscriptState,
  HerdrLiveStatusRow,
  isBindableHerdrTerminal,
  useHerdrTranscript,
}

const MAX_LIVE_STEP_SUMMARIES = 256

export function HerdrTranscriptBody({
  terminal,
  title,
  state,
  place,
  compact = false,
  foldLeadingForwardedPrompt = 'auto',
  leadSlots,
  footerSlots,
  emptyContent,
  livePreview = null,
  loading = false,
  revalidating = false,
  silentSyncSeq = 0,
  optimisticMessages,
  optimisticAttachments,
  loadingEarlier,
  loadEarlierError = null,
  onLoadEarlier,
  onSelectTerminal,
  onOpenTerminal,
  onOpenWorkspaceFile,
  messageActionCallbacks,
  conversationRef,
}: {
  terminal: HerdrTerminal
  title: string
  state: HerdrTranscriptState<Message>
  place?: string
  compact?: boolean
  foldLeadingForwardedPrompt?: boolean | 'auto'
  leadSlots?: ReactNode
  footerSlots?: ReactNode
  emptyContent?: ReactNode
  livePreview?: HerdrLivePreview | null
  loading?: boolean
  revalidating?: boolean
  silentSyncSeq?: number
  optimisticMessages?: readonly Message[]
  optimisticAttachments?: ReadonlyMap<string, readonly HerdrMessageAttachment[]>
  loadingEarlier: boolean
  loadEarlierError?: string | null
  onLoadEarlier: () => Promise<void>
  onSelectTerminal?: (address: string) => void
  onOpenTerminal?: () => void
  onOpenWorkspaceFile?: (relPath: string) => void
  messageActionCallbacks?: HerdrMessageActionCallbacks
  conversationRef?: RefObject<ScrollAnchor | null>
}) {
  const source = useHerdrConversationSource({
    terminal,
    title,
    state,
    place,
    compact,
    foldLeadingForwardedPrompt,
    leadSlots,
    footerSlots,
    emptyContent,
    livePreview,
    loading,
    revalidating,
    silentSyncSeq,
    optimisticMessages,
    optimisticAttachments,
    loadingEarlier,
    loadEarlierError,
    onLoadEarlier,
    onSelectTerminal,
    onOpenTerminal,
    onOpenWorkspaceFile,
    messageActionCallbacks,
  })
  const [liveStepSummaries, setLiveStepSummaries] = useState<
    ReadonlyMap<string, HerdrLocalizedSummary>
  >(() => new Map())

  useEffect(() => {
    const onStepSummary = vela?.herdr?.onStepSummary
    if (typeof onStepSummary !== 'function') return
    return onStepSummary((update) => {
      if (update.terminal !== terminal.address) return
      setLiveStepSummaries((prev) => {
        const cur = prev.get(update.segmentKey)
        if (
          cur &&
          cur.en === update.summary.en &&
          cur.zh === update.summary.zh
        ) {
          return prev
        }
        const next = new Map(prev)
        next.delete(update.segmentKey)
        next.set(update.segmentKey, update.summary)
        while (next.size > MAX_LIVE_STEP_SUMMARIES) {
          const oldest = next.keys().next().value
          if (oldest === undefined) break
          next.delete(oldest)
        }
        return next
      })
    })
  }, [terminal.address])

  const stepSummaryMap = useMemo(() => {
    const merged = new Map<string, HerdrLocalizedSummary>()
    for (const turn of state.canonicalTurns ?? []) {
      for (const seg of turn.segments) {
        if (
          seg.kind === 'steps' &&
          seg.group.segmentKey &&
          seg.group.localizedSummary
        ) {
          merged.set(seg.group.segmentKey, seg.group.localizedSummary)
        }
      }
    }
    for (const [k, v] of liveStepSummaries) {
      merged.set(k, v)
    }
    return merged
  }, [state.canonicalTurns, liveStepSummaries])

  const imageRefreshKey = `${terminal.turn}:${terminal.status_ms ?? 0}:${state.messages.length}`
  const assistantImages = useMemo<AssistantImageReader>(
    () => ({
      scopeKey: `herdr:${terminal.address}`,
      refreshKey: imageRefreshKey,
      readImage: (path, opts) =>
        typeof vela?.herdr?.readAssistantImage === 'function'
          ? vela.herdr.readAssistantImage(terminal.address, path, opts)
          : Promise.resolve(undefined),
    }),
    [terminal.address, imageRefreshKey],
  )
  return (
    <AssistantImageContext.Provider value={assistantImages}>
      <StepSummaryContext.Provider value={stepSummaryMap}>
        <ConversationStage source={source} scrollRef={conversationRef} />
      </StepSummaryContext.Provider>
    </AssistantImageContext.Provider>
  )
}
