import { Loader2 } from 'lucide-react'
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { DisplayMessage } from '../../shared/bridge.ts'
import type {
  HerdrLivePreviewPhase,
  HerdrLivePreviewSource,
  HerdrTranscriptSearchAnchor,
} from '../../shared/herdr.ts'
import type {
  CanonicalLiveTurn,
  CanonicalTurn,
} from '../../shared/herdr-canonical.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import { FIND_IN_SESSION_EVENT } from '../frame/use-app-shortcuts.ts'
import {
  HerdrLivePreviewLeaf,
  HerdrTranscriptMessageItem,
  type TrailingAssistantTarget,
} from '../herdr/herdr-live-preview-turn.tsx'
import {
  type HerdrRevealStore,
  useHerdrRevealStore,
} from '../herdr/use-herdr-streaming-reveal.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Conversation } from './conversation.tsx'
import {
  LiveMotionContext,
  useLiveMotionScopeValue,
} from './live-motion-context.ts'
import type { MessageView } from './message.tsx'
import { findTurnStepGroupMeta } from './tool-summary.ts'

export type ScrollAnchor = Conversation

const DEFAULT_AUTO_TOP_THRESHOLD_PX = 600
const LOADING_EARLIER_INDICATOR_DELAY_MS = 120
const MAX_CONSECUTIVE_EMPTY_AUTOLOADS = 3

type ConversationPaging = {
  mode: 'auto' | 'button'
  hasEarlier: boolean
  loadingEarlier: boolean
  loadEarlierError?: string | null
  topThresholdPx?: number
  onLoadEarlier: () => Promise<void> | void
}

type ConversationMotionConfig = {
  sessionKey: string
  hydrated: boolean
  suppress: boolean
  currentToolIds: readonly string[]
}

export type HerdrConversationSource = {
  kind: 'herdr'
  key: string
  place: string
  label: string
  turns: readonly CanonicalTurn<DisplayMessage>[]
  liveTurn: CanonicalLiveTurn | null
  paging: ConversationPaging
  motion: ConversationMotionConfig
  errorBanner?: string | null
  emptyContent?: ReactNode
  compact?: boolean
  headerSlots?: ReactNode
  leadSlots?: ReactNode
  footerSlots?: ReactNode
  composer?: ReactNode
  renderSpecialTurn?: (
    turn: CanonicalTurn<DisplayMessage>,
    index: number,
  ) => ReactNode | undefined
  herdr: {
    sessionKey: string
    loading: boolean
    revalidating: boolean
    silentSyncSeq: number
    working: boolean
    assistantLabel: string
    trailing: TrailingAssistantTarget
    liveRunId: string
    liveSessionId: string
    thinkingSessionId: string
    livePhase?: HerdrLivePreviewPhase
    liveSource?: HerdrLivePreviewSource
    hasRawLivePreview: boolean
    optimisticIds?: ReadonlySet<string>
    optimisticCount: number
    actionsById?: ReadonlyMap<
      string,
      ComponentProps<typeof MessageView>['messageActions']
    >
    workspaceTarget?: WorkspaceInspectorTarget
    workspaceCwd?: string
    isLocalWorkspace?: boolean
    onOpenWorkspaceFile?: (relPath: string) => void
    workedDurationsById?: ReadonlyMap<string, number>
  }
}

export type ConversationSource = HerdrConversationSource

/** Shared `⌘F` / `Ctrl+F` (`FIND_IN_SESSION_EVENT`) find-bar state hook across HerdrChatView and previews. */
export function useConversationFind(
  containerRef: RefObject<HTMLElement | null>,
  resetKey: string,
  enabled = true,
  externalFind?: {
    query?: string | null
    seq?: number
    anchor?: HerdrTranscriptSearchAnchor | null
  },
): {
  findOpen: boolean
  findFocusSeq: number
  initialQuery: string | undefined
  initialAnchor: HerdrTranscriptSearchAnchor | undefined
  initialQuerySeq: number
  preferLatest: boolean
  closeFind: () => void
} {
  const extQuery = externalFind?.query?.trim() || undefined
  const extAnchor = externalFind?.anchor ?? undefined
  const extSeq = externalFind?.seq ?? 0
  const [findOpen, setFindOpen] = useState(Boolean(extQuery && extSeq > 0))
  const [findFocusSeq, setFindFocusSeq] = useState(extSeq > 0 ? 1 : 0)
  const [initialQuery, setInitialQuery] = useState<string | undefined>(
    extQuery && extSeq > 0 ? extQuery : undefined,
  )
  const [initialAnchor, setInitialAnchor] = useState<
    HerdrTranscriptSearchAnchor | undefined
  >(extQuery && extSeq > 0 ? extAnchor : undefined)
  const [initialQuerySeq, setInitialQuerySeq] = useState(extSeq > 0 ? 1 : 0)
  const [preferLatest, setPreferLatest] = useState(
    Boolean(extQuery && extSeq > 0),
  )
  const [tracked, setTracked] = useState(resetKey)
  const [trackedExtSeq, setTrackedExtSeq] = useState(extSeq)

  if (tracked !== resetKey) {
    setTracked(resetKey)
    if (extQuery && extSeq > 0 && extSeq !== trackedExtSeq) {
      setTrackedExtSeq(extSeq)
      setFindOpen(true)
      setFindFocusSeq((value) => value + 1)
      setInitialQuery(extQuery)
      setInitialAnchor(extAnchor)
      setInitialQuerySeq((value) => value + 1)
      setPreferLatest(true)
    } else if (!extQuery || extSeq <= 0) {
      setFindOpen(false)
      setInitialQuery(undefined)
      setInitialAnchor(undefined)
      setPreferLatest(false)
    }
  } else if (extSeq > 0 && extSeq !== trackedExtSeq) {
    setTrackedExtSeq(extSeq)
    if (extQuery) {
      setFindOpen(true)
      setFindFocusSeq((value) => value + 1)
      setInitialQuery(extQuery)
      setInitialAnchor(extAnchor)
      setInitialQuerySeq((value) => value + 1)
      setPreferLatest(true)
    }
  }

  useEffect(() => {
    const node = containerRef.current
    if (!node || !enabled) return
    const openFind = () => {
      setPreferLatest(false)
      setInitialAnchor(undefined)
      setFindOpen(true)
      setFindFocusSeq((value) => value + 1)
    }
    node.addEventListener(FIND_IN_SESSION_EVENT, openFind)
    return () => node.removeEventListener(FIND_IN_SESSION_EVENT, openFind)
  }, [containerRef, enabled])

  return {
    findOpen,
    findFocusSeq,
    initialQuery,
    initialAnchor,
    initialQuerySeq,
    preferLatest,
    closeFind: () => {
      setFindOpen(false)
      setInitialAnchor(undefined)
      setPreferLatest(false)
    },
  }
}

function PagingHeader({
  paging,
  canScroll,
  showLoadingEarlier,
  onManualEarlier,
}: {
  paging: ConversationPaging
  canScroll: boolean
  showLoadingEarlier: boolean
  onManualEarlier: () => void
}) {
  const { t } = useI18n()
  if (!paging.hasEarlier) return null
  if (paging.mode === 'button') {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        loading={paging.loadingEarlier}
        data-history-control="true"
        onClick={() => void paging.onLoadEarlier()}
      >
        {t('chat.conversation.showEarlier')}
      </Button>
    )
  }
  if (paging.loadEarlierError) {
    return (
      <div
        className="flex items-center justify-center gap-2 py-1.5 text-[12px] text-accent-ink"
        role="alert"
        data-load-earlier-error="true"
      >
        <span className="truncate">{paging.loadEarlierError}</span>
        <button
          type="button"
          className="inline-flex flex-none items-center gap-1.5 h-7 px-3 rounded-[var(--vela-radius-pill)] border border-hairline bg-paper text-ink text-[12px] font-medium hover:bg-menu-hover"
          onClick={onManualEarlier}
        >
          {t('chat.conversation.retryEarlier')}
        </button>
      </div>
    )
  }
  if (showLoadingEarlier) {
    return (
      <div
        className="flex items-center gap-2.5 py-1.5 text-[11px] text-subtle select-none"
        role="status"
        data-loading-earlier="true"
      >
        <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
        <span className="inline-flex flex-none items-center gap-1.5">
          <Loader2 size={11} className="animate-spin" aria-hidden="true" />
          <span>{t('chat.conversation.loadingEarlier')}</span>
        </span>
        <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
      </div>
    )
  }
  if (!canScroll) {
    return (
      <div
        className="flex items-center gap-2.5 py-1 text-[11px] text-subtle select-none"
        data-earlier-fallback="true"
      >
        <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
        <button
          type="button"
          className="flex-none border-0 bg-transparent px-1.5 py-0.5 rounded-[var(--vela-radius-sm)] text-[11px] text-subtle hover:text-ink hover:bg-menu-hover transition-colors duration-micro ease-standard"
          onClick={onManualEarlier}
        >
          {t('chat.conversation.showEarlier')}
        </button>
        <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
      </div>
    )
  }
  return null
}

function TurnList({
  source,
  revealStore,
}: {
  source: ConversationSource
  revealStore: HerdrRevealStore | null
}) {
  const { turns, emptyContent, renderSpecialTurn } = source
  const {
    assistantLabel,
    trailing,
    optimisticIds,
    hasRawLivePreview,
    actionsById,
    workspaceTarget,
    workspaceCwd,
    isLocalWorkspace,
    onOpenWorkspaceFile,
    workedDurationsById,
  } = source.herdr
  if (turns.length === 0 && !hasRawLivePreview) {
    return <>{emptyContent}</>
  }
  return (
    <>
      {turns.map((turn, idx) => {
        const special = renderSpecialTurn?.(turn, idx)
        if (special !== undefined) return special
        const message = turn.message
        const isPending = Boolean(optimisticIds?.has(message.id))
        const isRevealingTarget = Boolean(
          idx === trailing.messageIndex && trailing.committedMessageId,
        )
        const isTrailingWorkingTurn =
          source.herdr.working &&
          idx === turns.length - 1 &&
          message.role === 'assistant' &&
          trailing.openAssistantTurn
        return (
          <HerdrTranscriptMessageItem
            key={turn.id}
            store={isRevealingTarget ? revealStore : null}
            message={message}
            trailing={isRevealingTarget ? trailing : null}
            assistantLabel={assistantLabel}
            isPending={isPending}
            activeTurn={isTrailingWorkingTurn}
            messageActions={actionsById?.get(message.id)}
            workspaceTarget={workspaceTarget}
            workspaceCwd={workspaceCwd}
            isLocalWorkspace={isLocalWorkspace}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
            workedDurationMs={workedDurationsById?.get(message.id)}
            displaySegments={turn.displaySegments}
            stepGroupMeta={findTurnStepGroupMeta(turn.segments)}
          />
        )
      })}
    </>
  )
}

function HerdrConversationBody({
  source,
  effectiveFollowing,
  canScroll,
  showLoadingEarlier,
  onManualEarlier,
}: {
  source: HerdrConversationSource
  effectiveFollowing: boolean
  canScroll: boolean
  showLoadingEarlier: boolean
  onManualEarlier: () => void
}) {
  const listWrapRef = useRef<HTMLDivElement>(null)
  const revealStore = useHerdrRevealStore({
    sessionKey: source.herdr.sessionKey,
    loading: source.herdr.loading,
    loadingEarlier: source.paging.loadingEarlier,
    revalidating: source.herdr.revalidating,
    silentSyncSeq: source.herdr.silentSyncSeq,
    committedMessageId: source.herdr.trailing.committedMessageId,
    committedText: source.herdr.trailing.committedText,
    livePreviewText: source.liveTurn?.text ?? null,
    livePreviewThinking: source.liveTurn?.thinking ?? null,
    livePreviewPhase: source.herdr.livePhase,
    following: effectiveFollowing,
    containerRef: listWrapRef,
  })

  return (
    <div
      ref={listWrapRef}
      className="vela-transcript-list flex flex-1 flex-col gap-[26px] w-full"
    >
      <PagingHeader
        paging={source.paging}
        canScroll={canScroll}
        showLoadingEarlier={showLoadingEarlier}
        onManualEarlier={onManualEarlier}
      />
      {source.leadSlots}
      {source.errorBanner ? (
        <div
          className="px-3 py-2 rounded-inner border border-hairline bg-paper text-accent-ink text-[12px]"
          role="alert"
        >
          {source.errorBanner}
        </div>
      ) : null}
      <TurnList source={source} revealStore={revealStore} />
      <HerdrLivePreviewLeaf
        store={revealStore}
        phase={source.herdr.livePhase}
        source={source.herdr.liveSource}
        rawPreviewText={source.liveTurn?.text ?? null}
        displaySegments={source.liveTurn?.displaySegments}
        assistantLabel={source.herdr.assistantLabel}
        showHeader={!source.herdr.trailing.openAssistantTurn}
        runId={source.herdr.liveRunId}
        sessionId={source.herdr.liveSessionId}
        thinkingSessionId={source.herdr.thinkingSessionId}
      />
    </div>
  )
}

export function ConversationStage({
  source,
  scrollRef,
}: {
  source: ConversationSource
  scrollRef?: RefObject<ScrollAnchor | null>
}) {
  const internalScrollRef = useRef<ScrollAnchor>(null)
  const activeScrollRef = scrollRef ?? internalScrollRef
  const [canScroll, setCanScroll] = useState(true)
  const [following, setFollowing] = useState(true)
  const [showLoadingEarlier, setShowLoadingEarlier] = useState(false)
  const emptyAutoLoadsRef = useRef(0)
  const prevLoadingEarlierRef = useRef(source.paging.loadingEarlier)
  const prevTurnCountRef = useRef(source.turns.length)
  const prevKeyRef = useRef(source.key)
  const prevOptimisticCountRef = useRef(source.herdr.optimisticCount)

  const optimisticCount = source.herdr.optimisticCount

  if (prevKeyRef.current !== source.key) {
    prevKeyRef.current = source.key
    emptyAutoLoadsRef.current = 0
    prevLoadingEarlierRef.current = source.paging.loadingEarlier
    prevTurnCountRef.current = source.turns.length
    prevOptimisticCountRef.current = optimisticCount
    if (showLoadingEarlier) setShowLoadingEarlier(false)
  }

  useLayoutEffect(() => {
    const prev = prevOptimisticCountRef.current
    prevOptimisticCountRef.current = optimisticCount
    if (optimisticCount <= prev) return
    activeScrollRef.current?.jumpToBottom()
    const frame = requestAnimationFrame(() => {
      activeScrollRef.current?.jumpToBottom()
    })
    return () => cancelAnimationFrame(frame)
  }, [optimisticCount, activeScrollRef])

  useEffect(() => {
    if (source.paging.mode !== 'auto' || !source.paging.loadingEarlier) {
      setShowLoadingEarlier(false)
      return
    }
    const timer = setTimeout(() => {
      setShowLoadingEarlier(true)
    }, LOADING_EARLIER_INDICATOR_DELAY_MS)
    return () => clearTimeout(timer)
  }, [source.paging.mode, source.paging.loadingEarlier])

  const topThresholdPx =
    source.paging.topThresholdPx ?? DEFAULT_AUTO_TOP_THRESHOLD_PX

  const handleScrollNearTop = useCallback(() => {
    emptyAutoLoadsRef.current = 0
    if (
      source.paging.mode !== 'auto' ||
      !source.paging.hasEarlier ||
      source.paging.loadingEarlier ||
      source.paging.loadEarlierError
    ) {
      return
    }
    void source.paging.onLoadEarlier()
  }, [
    source.paging.mode,
    source.paging.hasEarlier,
    source.paging.loadingEarlier,
    source.paging.loadEarlierError,
    source.paging.onLoadEarlier,
  ])

  const handleManualEarlierFallback = useCallback(() => {
    emptyAutoLoadsRef.current = 0
    if (!source.paging.hasEarlier || source.paging.loadingEarlier) return
    activeScrollRef.current?.breakFollowForEarlier()
    void source.paging.onLoadEarlier()
  }, [
    source.paging.hasEarlier,
    source.paging.loadingEarlier,
    source.paging.onLoadEarlier,
    activeScrollRef,
  ])

  useEffect(() => {
    if (source.paging.mode !== 'auto') return
    const wasLoading = prevLoadingEarlierRef.current
    prevLoadingEarlierRef.current = source.paging.loadingEarlier
    if (!wasLoading && source.paging.loadingEarlier) {
      prevTurnCountRef.current = source.turns.length
      return
    }
    if (!wasLoading || source.paging.loadingEarlier) return
    const grew = source.turns.length > prevTurnCountRef.current
    prevTurnCountRef.current = source.turns.length
    if (!source.paging.hasEarlier || source.paging.loadEarlierError) {
      emptyAutoLoadsRef.current = 0
      return
    }
    if (grew) {
      emptyAutoLoadsRef.current = 0
    } else {
      emptyAutoLoadsRef.current += 1
      if (emptyAutoLoadsRef.current >= MAX_CONSECUTIVE_EMPTY_AUTOLOADS) return
    }
    const frame = requestAnimationFrame(() => {
      if (activeScrollRef.current?.isNearTop(topThresholdPx)) {
        void source.paging.onLoadEarlier()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [
    source.paging.mode,
    source.paging.loadingEarlier,
    source.paging.hasEarlier,
    source.paging.loadEarlierError,
    source.paging.onLoadEarlier,
    source.turns.length,
    topThresholdPx,
    activeScrollRef,
  ])

  const effectiveFollowing = following || !canScroll
  const motionScope = useLiveMotionScopeValue({
    sessionKey: source.motion.sessionKey,
    hydrated: source.motion.hydrated,
    suppress: source.motion.suppress,
    following: effectiveFollowing,
    currentToolIds: source.motion.currentToolIds,
  })

  return (
    <LiveMotionContext.Provider value={motionScope}>
      {source.headerSlots}
      <Conversation
        ref={activeScrollRef}
        label={source.label}
        place={source.place}
        centered={!source.compact}
        compact={source.compact}
        working={Boolean(source.liveTurn) || source.herdr.working}
        suppressUnseen={
          source.paging.loadingEarlier ||
          source.herdr.loading ||
          source.herdr.revalidating
        }
        topThresholdPx={topThresholdPx}
        onScrollNearTop={
          source.paging.mode === 'auto' && source.paging.hasEarlier
            ? handleScrollNearTop
            : undefined
        }
        onScrollabilityChange={setCanScroll}
        onFollowChange={setFollowing}
      >
        <HerdrConversationBody
          source={source}
          effectiveFollowing={effectiveFollowing}
          canScroll={canScroll}
          showLoadingEarlier={showLoadingEarlier}
          onManualEarlier={handleManualEarlierFallback}
        />
        {source.footerSlots}
      </Conversation>
      {source.composer}
    </LiveMotionContext.Provider>
  )
}
