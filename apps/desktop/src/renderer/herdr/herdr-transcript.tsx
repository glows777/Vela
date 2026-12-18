/**
 * Tier 1 structured transcript UI for `HerdrChatView`:
 * `Conversation` + `MessageView`, clickable `<hc from="...">` sub-agent quote cards,
 * automatic upward-scroll history loading, compact attachment pills, and live `working` status row.
 */

import { ArrowUpRight, Loader2 } from 'lucide-react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Message } from '../../shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrLivePreview,
  type HerdrTerminal,
  type HerdrTranscriptCandidate,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { stripAgentTitlePrefix } from '../components/agent-icon.tsx'
import { Conversation } from '../components/conversation.tsx'
import { MessageView } from '../components/message.tsx'
import { errorMessage } from '../errors.ts'
import { resolveHerdrLiveStatus, StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { vela } from '../vela.ts'
import {
  HerdrAttachmentChips,
  type HerdrMessageAttachment,
  parseHerdrMessageAttachments,
} from './herdr-attachment-chips.tsx'
import { chatStyles } from './herdr-chat-styles.ts'
import {
  applyRevealedTailText,
  HerdrLivePreviewTurn,
  inspectTrailingAssistant,
} from './herdr-live-preview-turn.tsx'
import { mergeHerdrAssistantTurns } from './herdr-turn-merge.ts'
import { useHerdrStreamingReveal } from './use-herdr-streaming-reveal.ts'
import { classifyHerdrTerminal, isPureShellTerminal } from './view-helpers.ts'

const AUTO_BINDABLE_ENGINES = new Set(['claude', 'agy', 'pi', 'codex', 'vela'])
const AUTO_LOAD_TOP_THRESHOLD_PX = 600
const LOADING_EARLIER_INDICATOR_DELAY_MS = 120
const MAX_CONSECUTIVE_EMPTY_AUTOLOADS = 3
const ASSISTANT_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  agy: 'Antigravity',
  pi: 'pi',
  codex: 'Codex',
  vela: 'Vela',
}

export function herdrAssistantLabel(engine: string): string {
  const normalized = normalizeHerdrEngine(engine) ?? engine.trim().toLowerCase()
  return ASSISTANT_LABELS[normalized] ?? (engine.trim() || 'Agent')
}

export function buildPendingTranscriptState(
  terminal: HerdrTerminal,
): HerdrTranscriptState<Message> | null {
  if (
    isPureShellTerminal(terminal) ||
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] !== '1' ||
    terminal.state === 'finished'
  ) {
    return null
  }
  const engine =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name) ??
    normalizeHerdrEngine(terminal.argv[0]) ??
    'agent'
  return {
    terminal: terminal.address,
    binding: {
      kind: 'pending',
      engine,
      reason: 'awaiting_transcript',
    },
    messages: [],
    hasEarlier: false,
    totalLines: 0,
  }
}

export {
  enqueueOptimisticEntry,
  filterPendingOptimisticEntries,
  rollbackOptimisticEntry,
  useOptimisticHerdrMessages,
} from './herdr-optimistic.ts'

export function isBindableHerdrTerminal(terminal: HerdrTerminal): boolean {
  if (isPureShellTerminal(terminal)) return false
  if (
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1' ||
    terminal.labels['vela.session'] ||
    terminal.labels['alma.session'] ||
    terminal.labels['pi.session_file']
  ) {
    return true
  }
  const detected =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name) ??
    normalizeHerdrEngine(terminal.argv[0])
  return Boolean(detected && AUTO_BINDABLE_ENGINES.has(detected))
}
const HC_XML_RE = /<hc\b([^>]*)>([\s\S]*?)<\/hc>/g
const HC_ATTR_RE = /\b(from|reach)=(?:"([^"]*)"|'([^']*)')/g
const HC_QUOTE_RE = /^>\s+\*\*From `([^`]+)`\*\*(?:\s+\(([^)]+)\))?/m

type HcReport = {
  from: string
  reach?: string
  body: string
}

export type HerdrTranscriptController = {
  state: HerdrTranscriptState<Message> | null
  livePreview: HerdrLivePreview | null
  loading: boolean
  loadingEarlier: boolean
  revalidating: boolean
  silentSyncSeq: number
  loadEarlierError: string | null
  loadEarlier: () => Promise<void>
  listCandidates: () => Promise<HerdrTranscriptCandidate[]>
  bind: (sessionId: string, path: string) => Promise<void>
}

function extractHcReports(text: string): HcReport[] {
  const reports: HcReport[] = []
  if (text.includes('<hc')) {
    HC_XML_RE.lastIndex = 0
    for (let m = HC_XML_RE.exec(text); m; m = HC_XML_RE.exec(text)) {
      let from = ''
      let reach = ''
      HC_ATTR_RE.lastIndex = 0
      for (
        let a = HC_ATTR_RE.exec(m[1] ?? '');
        a;
        a = HC_ATTR_RE.exec(m[1] ?? '')
      ) {
        const val = (a[2] ?? a[3] ?? '').trim()
        if (a[1] === 'from') from = val
        if (a[1] === 'reach') reach = val
      }
      if (from) {
        reports.push({
          from,
          ...(reach ? { reach } : {}),
          body: (m[2] ?? '').trim(),
        })
      }
    }
    if (reports.length > 0) return reports
  }

  const quoteMatch = HC_QUOTE_RE.exec(text)
  if (!quoteMatch?.[1]) return reports
  const lines = text.slice(quoteMatch.index).split('\n')
  const bodyLines: string[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.startsWith('>')) break
    bodyLines.push(line.replace(/^>\s?/, ''))
  }
  reports.push({
    from: quoteMatch[1],
    ...(quoteMatch[2] ? { reach: quoteMatch[2] } : {}),
    body: bodyLines.join('\n').trim(),
  })
  return reports
}

function formatElapsed(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

/** Subscribe to a Herdr terminal's structured transcript and re-bind on foreground/label changes. */
export function useHerdrTranscript(
  terminal: HerdrTerminal,
  enabled = true,
): HerdrTranscriptController {
  const isAgent = classifyHerdrTerminal(terminal) === 'agent'
  const shouldLoad = enabled && isAgent
  const [state, setState] = useState<HerdrTranscriptState<Message> | null>(null)
  const [livePreview, setLivePreview] = useState<HerdrLivePreview | null>(null)
  const [loading, setLoading] = useState(shouldLoad)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [revalidating, setRevalidating] = useState(false)
  const [silentSyncSeq, setSilentSyncSeq] = useState(0)
  const [loadEarlierError, setLoadEarlierError] = useState<string | null>(null)
  const [trackedKey, setTrackedKey] = useState(
    `${terminal.address}:${shouldLoad}`,
  )
  const loadEarlierGenRef = useRef(0)
  const loadingEarlierRef = useRef(false)

  const nextTrackedKey = `${terminal.address}:${shouldLoad}`
  if (trackedKey !== nextTrackedKey) {
    setTrackedKey(nextTrackedKey)
    setState(null)
    setLivePreview(null)
    setLoading(shouldLoad)
    setLoadingEarlier(false)
    setRevalidating(false)
    setSilentSyncSeq((n) => n + 1)
    setLoadEarlierError(null)
    loadEarlierGenRef.current += 1
    loadingEarlierRef.current = false
  }

  useEffect(() => {
    if (!shouldLoad) {
      setState(null)
      setLivePreview(null)
      setLoading(false)
      setRevalidating(false)
      return
    }
    let cancelled = false
    let wasHidden =
      typeof document !== 'undefined' && document.visibilityState === 'hidden'
    setLoading(true)
    const unsubscribe = vela.herdr.onTranscriptUpdate((next) => {
      if (!cancelled && next.terminal === terminal.address) {
        if (next.backgroundRefresh) setSilentSyncSeq((n) => n + 1)
        setState(next)
      }
    })
    const unsubscribePreview = vela.herdr.onLivePreview((next) => {
      if (!cancelled && next.terminal === terminal.address) {
        setLivePreview(next.text || next.thinking ? next : null)
      }
    })
    const fetchWatched = (silent = false) =>
      vela.herdr
        .getTranscript(terminal.address, true)
        .then((next) => {
          if (!cancelled) {
            if (silent) setSilentSyncSeq((n) => n + 1)
            setState(next)
          }
        })
        .catch(() => {
          if (!cancelled) setState(null)
        })

    void fetchWatched(true).finally(() => {
      if (!cancelled) setLoading(false)
    })

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return
      if (document.visibilityState === 'hidden') {
        wasHidden = true
      } else if (document.visibilityState === 'visible' && wasHidden) {
        wasHidden = false
        setRevalidating(true)
        void fetchWatched(true).finally(() => {
          if (!cancelled) setRevalidating(false)
        })
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      cancelled = true
      unsubscribe()
      unsubscribePreview()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      void vela.herdr.unwatchTranscript(terminal.address).catch(() => {})
    }
  }, [shouldLoad, terminal.address])

  const loadEarlier = useCallback(async () => {
    if (loadingEarlierRef.current) return
    const targetAddress = terminal.address
    const requestGen = ++loadEarlierGenRef.current
    loadingEarlierRef.current = true
    setLoadingEarlier(true)
    setLoadEarlierError(null)
    try {
      const next = await vela.herdr.loadEarlierTranscript(targetAddress)
      if (loadEarlierGenRef.current !== requestGen) return
      if (next.error) {
        setLoadEarlierError(next.error)
      } else {
        setSilentSyncSeq((n) => n + 1)
        setState(next)
      }
    } catch (cause) {
      if (loadEarlierGenRef.current === requestGen) {
        setLoadEarlierError(errorMessage(cause))
      }
    } finally {
      if (loadEarlierGenRef.current === requestGen) {
        loadingEarlierRef.current = false
        setLoadingEarlier(false)
      }
    }
  }, [terminal.address])

  const listCandidates = useCallback(
    () => vela.herdr.listTranscriptCandidates(terminal.address),
    [terminal.address],
  )

  const bind = useCallback(
    async (sessionId: string, path: string) => {
      const next = await vela.herdr.bindTranscript(
        terminal.address,
        sessionId,
        path,
      )
      setSilentSyncSeq((n) => n + 1)
      setState(next)
    },
    [terminal.address],
  )

  return {
    state,
    livePreview,
    loading,
    loadingEarlier,
    revalidating,
    silentSyncSeq,
    loadEarlierError,
    loadEarlier,
    listCandidates,
    bind,
  }
}

export function HerdrTranscriptBody({
  terminal,
  title,
  state,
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
  conversationRef,
}: {
  terminal: HerdrTerminal
  title: string
  state: HerdrTranscriptState<Message>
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
  conversationRef?: RefObject<Conversation | null>
}) {
  const internalConversationRef = useRef<Conversation>(null)
  const activeConversationRef = conversationRef ?? internalConversationRef
  const transcriptWrapRef = useRef<HTMLDivElement>(null)
  const prevOptimisticCountRef = useRef(optimisticMessages?.length ?? 0)
  const optimisticCount = optimisticMessages?.length ?? 0
  const [showLoadingEarlier, setShowLoadingEarlier] = useState(false)
  const [canScroll, setCanScroll] = useState(true)
  const [following, setFollowing] = useState(true)
  const emptyAutoLoadsRef = useRef(0)
  const prevLoadingEarlierRef = useRef(loadingEarlier)
  const prevMessageCountRef = useRef(state.messages.length)
  const prevTerminalRef = useRef(terminal.address)

  if (prevTerminalRef.current !== terminal.address) {
    prevTerminalRef.current = terminal.address
    emptyAutoLoadsRef.current = 0
    prevLoadingEarlierRef.current = loadingEarlier
    prevMessageCountRef.current = state.messages.length
  }

  useLayoutEffect(() => {
    const prev = prevOptimisticCountRef.current
    prevOptimisticCountRef.current = optimisticCount
    if (optimisticCount <= prev) return
    activeConversationRef.current?.jumpToBottom()
    const frame = requestAnimationFrame(() => {
      activeConversationRef.current?.jumpToBottom()
    })
    return () => cancelAnimationFrame(frame)
  }, [optimisticCount, activeConversationRef])

  // Delay the hairline spinner so prefetched cached pages prepend silently with zero flash.
  useEffect(() => {
    if (!loadingEarlier) {
      setShowLoadingEarlier(false)
      return
    }
    const timer = setTimeout(() => {
      setShowLoadingEarlier(true)
    }, LOADING_EARLIER_INDICATOR_DELAY_MS)
    return () => clearTimeout(timer)
  }, [loadingEarlier])

  const handleScrollNearTop = useCallback(() => {
    emptyAutoLoadsRef.current = 0
    if (!state.hasEarlier || loadingEarlier || loadEarlierError) return
    void onLoadEarlier()
  }, [state.hasEarlier, loadingEarlier, loadEarlierError, onLoadEarlier])

  const handleManualEarlierFallback = useCallback(() => {
    emptyAutoLoadsRef.current = 0
    if (!state.hasEarlier || loadingEarlier) return
    activeConversationRef.current?.breakFollowForEarlier()
    void onLoadEarlier()
  }, [state.hasEarlier, loadingEarlier, activeConversationRef, onLoadEarlier])

  // If a sparse page left the viewport pinned within 600px of the top, keep loading cleanly.
  useEffect(() => {
    const wasLoading = prevLoadingEarlierRef.current
    prevLoadingEarlierRef.current = loadingEarlier
    if (!wasLoading && loadingEarlier) {
      prevMessageCountRef.current = state.messages.length
      return
    }
    if (!wasLoading || loadingEarlier) return
    const grew = state.messages.length > prevMessageCountRef.current
    prevMessageCountRef.current = state.messages.length
    if (!state.hasEarlier || loadEarlierError) {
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
      if (
        activeConversationRef.current?.isNearTop(AUTO_LOAD_TOP_THRESHOLD_PX)
      ) {
        void onLoadEarlier()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [
    loadingEarlier,
    state.hasEarlier,
    state.messages.length,
    loadEarlierError,
    activeConversationRef,
    onLoadEarlier,
  ])

  const resolveTarget = (from: string): string =>
    terminal.machine && !from.includes('/')
      ? `${terminal.machine}/${from}`
      : from

  const assistantLabel = herdrAssistantLabel(state.binding.engine)
  const optimisticIds = useMemo(
    () => new Set((optimisticMessages ?? []).map((m) => m.id)),
    [optimisticMessages],
  )
  const displayMessages = useMemo(
    () =>
      mergeHerdrAssistantTurns(
        optimisticMessages && optimisticMessages.length > 0
          ? [...state.messages, ...optimisticMessages]
          : state.messages,
      ),
    [state.messages, optimisticMessages],
  )
  const trailing = useMemo(
    () => inspectTrailingAssistant(displayMessages),
    [displayMessages],
  )
  const reveal = useHerdrStreamingReveal({
    sessionKey: terminal.address,
    loading,
    loadingEarlier,
    revalidating,
    silentSyncSeq,
    committedMessageId: trailing.committedMessageId,
    committedText: trailing.committedText,
    livePreviewText: livePreview?.text || null,
    following: following || !canScroll,
    containerRef: transcriptWrapRef,
  })
  const liveRunId = `herdr:${terminal.address}:turn:${livePreview?.turn ?? terminal.turn}`
  const emptyPrompt =
    state.binding.kind === 'pending' && terminal.status?.state === 'working'
      ? `Starting ${assistantLabel}…`
      : `Start a conversation with ${assistantLabel}…`

  return (
    <Conversation
      ref={activeConversationRef}
      label={`Transcript for ${title}`}
      place={`herdr:${terminal.address}`}
      centered
      topThresholdPx={AUTO_LOAD_TOP_THRESHOLD_PX}
      onScrollNearTop={state.hasEarlier ? handleScrollNearTop : undefined}
      onScrollabilityChange={setCanScroll}
      onFollowChange={setFollowing}
    >
      <div
        ref={transcriptWrapRef}
        className="flex flex-1 flex-col gap-3 w-full"
      >
        {state.hasEarlier && loadEarlierError ? (
          <div
            className="flex items-center justify-center gap-2 py-1.5 text-[12px] text-accent-ink"
            role="alert"
            data-load-earlier-error="true"
          >
            <span className="truncate">{loadEarlierError}</span>
            <button
              type="button"
              className="inline-flex flex-none items-center gap-1.5 h-7 px-3 rounded-[var(--vela-radius-pill)] border border-hairline bg-paper text-ink text-[12px] font-medium hover:bg-menu-hover"
              onClick={handleManualEarlierFallback}
            >
              Retry loading earlier
            </button>
          </div>
        ) : state.hasEarlier && showLoadingEarlier ? (
          <div
            className="flex items-center gap-2.5 py-1.5 text-[11px] text-subtle select-none"
            role="status"
            data-loading-earlier="true"
          >
            <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
            <span className="inline-flex flex-none items-center gap-1.5">
              <Loader2 size={11} className="animate-spin" aria-hidden="true" />
              <span>Loading earlier…</span>
            </span>
            <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
          </div>
        ) : state.hasEarlier && !canScroll ? (
          <div
            className="flex items-center gap-2.5 py-1 text-[11px] text-subtle select-none"
            data-earlier-fallback="true"
          >
            <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
            <button
              type="button"
              className="flex-none border-0 bg-transparent px-1.5 py-0.5 rounded-[var(--vela-radius-sm)] text-[11px] text-subtle hover:text-ink hover:bg-menu-hover transition-colors duration-micro ease-standard"
              onClick={handleManualEarlierFallback}
            >
              Show earlier messages
            </button>
            <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
          </div>
        ) : null}

        {state.error ? (
          <div
            className="px-3 py-2 rounded-inner border border-hairline bg-paper text-accent-ink text-[12px]"
            role="alert"
          >
            {state.error}
          </div>
        ) : null}

        {displayMessages.length === 0 &&
        !reveal.previewText &&
        !livePreview?.thinking ? (
          <div className="my-auto py-12 text-center text-muted text-[13px]">
            {emptyPrompt}
          </div>
        ) : (
          displayMessages.map((message, idx) => {
            const hcReports =
              message.role === 'user' ? extractHcReports(message.text) : []
            if (hcReports.length > 0 && message.role === 'user') {
              return (
                <div
                  key={message.id}
                  data-reading-id={message.id}
                  className="flex flex-col gap-1.5"
                >
                  {hcReports.map((report) => (
                    <div
                      key={`${message.id}:hc:${report.from}:${report.body.slice(0, 24)}`}
                      className="rounded-inner border border-hairline bg-paper px-3.5 py-2.5 text-[length:calc(var(--vela-chat-text-size)-1px)] text-ink"
                    >
                      <div className="flex items-center justify-between gap-2 pb-1 text-[11px] text-muted">
                        <span className="font-mono font-medium text-ink">
                          From {report.from}
                          {report.reach ? ` · ${report.reach}` : ''}
                        </span>
                        {onSelectTerminal ? (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 text-muted hover:text-ink"
                            onClick={() =>
                              onSelectTerminal(resolveTarget(report.from))
                            }
                          >
                            <span>Open {report.from}</span>
                            <ArrowUpRight size={12} aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                      {report.body ? (
                        <p className="m-0 whitespace-pre-wrap leading-[1.55]">
                          {report.body}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              )
            }
            const isPending = optimisticIds.has(message.id)
            if (message.role === 'user') {
              const parsed = parseHerdrMessageAttachments(message.text)
              const extra = optimisticAttachments?.get(message.id)
              const attachments = extra?.length
                ? [...parsed.attachments, ...extra]
                : parsed.attachments
              if (attachments.length > 0) {
                return (
                  <div
                    key={message.id}
                    data-reading-id={parsed.text ? undefined : message.id}
                    data-optimistic={isPending ? 'true' : undefined}
                    className="flex flex-col items-end gap-1.5 w-full"
                  >
                    <HerdrAttachmentChips attachments={attachments} />
                    {parsed.text ? (
                      <div className="w-full">
                        <MessageView
                          message={{ ...message, text: parsed.text }}
                          assistantLabel={assistantLabel}
                          hideActions
                        />
                      </div>
                    ) : null}
                  </div>
                )
              }
            }
            const isRevealingTail =
              idx === trailing.messageIndex && reveal.isRevealingCommitted
            const renderedMessage = isRevealingTail
              ? applyRevealedTailText(
                  message,
                  trailing,
                  reveal.committedVisibleText,
                )
              : message
            return (
              <div
                key={message.id}
                data-optimistic={isPending ? 'true' : undefined}
                data-revealing={isRevealingTail ? 'true' : undefined}
              >
                <MessageView
                  message={renderedMessage}
                  assistantLabel={assistantLabel}
                  liveAnswer={isRevealingTail}
                  hideActions
                />
              </div>
            )
          })
        )}
        {reveal.previewText || livePreview?.thinking ? (
          <HerdrLivePreviewTurn
            text={reveal.previewText ?? ''}
            thinking={livePreview?.thinking}
            phase={livePreview?.phase}
            assistantLabel={assistantLabel}
            showHeader={!trailing.openAssistantTurn}
            runId={liveRunId}
            sessionId={terminal.address}
            thinkingSessionId={
              state.binding.kind === 'file' ||
              (state.binding.kind === 'pending' && state.binding.sessionId)
                ? state.binding.sessionId
                : terminal.address
            }
          />
        ) : null}
      </div>
    </Conversation>
  )
}

export function HerdrLiveStatusRow({ terminal }: { terminal: HerdrTerminal }) {
  const startedMs = terminal.status_ms
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!startedMs) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [startedMs])

  const status = terminal.status
  if (status?.state !== 'working') return null

  const recordCount = Object.keys(terminal.records).length
  const elapsed = startedMs ? formatElapsed(now - startedMs) : ''
  const rawTitle = status.title ? stripAgentTitlePrefix(status.title) : ''
  const { state: markState, label: liveLabel } = resolveHerdrLiveStatus(
    status,
    recordCount,
    rawTitle,
  )
  return (
    <div className={chatStyles.liveRow} role="status">
      <StatusMark state={markState} size={14} />
      <StatusShimmer label={liveLabel} active truncate />
      {status.progress != null ? (
        <span className="font-mono tabular-nums">{status.progress}%</span>
      ) : null}
      {recordCount > 0 ? (
        <span className="font-mono text-subtle">
          · {recordCount} {recordCount === 1 ? 'task' : 'tasks'}
        </span>
      ) : null}
      {elapsed ? (
        <span className="font-mono tabular-nums text-subtle">· {elapsed}</span>
      ) : null}
    </div>
  )
}
