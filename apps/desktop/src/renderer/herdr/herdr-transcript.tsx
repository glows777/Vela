/**
 * Tier 1 structured transcript UI for `HerdrChatView`:
 * `Conversation` + `MessageView`, clickable `<hc from="...">` sub-agent quote cards,
 * `Load earlier`, `Bind transcript` picker banner, and live `working` status row.
 */

import { ArrowUpRight, ChevronDown, Link2, Loader2 } from 'lucide-react'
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
  type HerdrTerminal,
  type HerdrTranscriptCandidate,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { stripAgentTitlePrefix } from '../components/agent-icon.tsx'
import { Conversation } from '../components/conversation.tsx'
import { MessageView } from '../components/message.tsx'
import { errorMessage } from '../errors.ts'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { ThinkingMark } from '../ui/thinking-mark.tsx'
import { vela } from '../vela.ts'
import { chatStyles } from './herdr-chat-styles.ts'
import { mergeHerdrAssistantTurns } from './herdr-turn-merge.ts'
import { classifyHerdrTerminal, isPureShellTerminal } from './view-helpers.ts'

const BINDABLE_ENGINES = new Set(['claude', 'agy', 'pi', 'codex'])
const AUTO_BINDABLE_ENGINES = new Set(['claude', 'agy', 'pi', 'codex', 'vela'])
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
  if (engine === 'vela' && terminal.machine !== null) {
    return null
  }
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

export type OptimisticUserEntry = {
  id: string
  text: string
  createdAt: string
  /** ID of the last persisted user message present when queued (`null` if empty). */
  anchorUserId: string | null
  /** 1-based ordinal among optimistic sends queued after `anchorUserId`. */
  expectedAfterAnchor: number
}

function makeLaunchOptimistic(
  address: string,
  text?: string | null,
): OptimisticUserEntry[] {
  const trimmed = text?.trim()
  if (!trimmed) return []
  return [
    {
      id: `pending:launch:${address}`,
      text: trimmed,
      createdAt: new Date().toISOString(),
      anchorUserId: null,
      expectedAfterAnchor: 1,
    },
  ]
}

function countUserMessagesAfter(
  userMessages: readonly Message[],
  anchorUserId: string | null,
): number {
  if (anchorUserId === null) return userMessages.length
  const anchorIdx = userMessages.findIndex((m) => m.id === anchorUserId)
  if (anchorIdx < 0) return userMessages.length
  return userMessages.length - 1 - anchorIdx
}

/** Filters out optimistic user entries once persisted user messages after their tail anchor catch up. */
export function filterPendingOptimisticEntries(
  entries: readonly OptimisticUserEntry[],
  boundMessages: readonly Message[] | undefined,
): OptimisticUserEntry[] {
  if (entries.length === 0) return []
  const userMessages = (boundMessages ?? []).filter((m) => m.role === 'user')
  return entries.filter(
    (entry) =>
      countUserMessagesAfter(userMessages, entry.anchorUserId) <
      entry.expectedAfterAnchor,
  )
}

/** Queues a new optimistic user message anchored to the current tail user message ID. */
export function enqueueOptimisticEntry(
  prev: readonly OptimisticUserEntry[],
  boundMessages: readonly Message[] | undefined,
  entry: { id: string; text: string; createdAt: string },
): OptimisticUserEntry[] {
  const active = filterPendingOptimisticEntries(prev, boundMessages)
  const userMessages = (boundMessages ?? []).filter((m) => m.role === 'user')
  const anchorUserId = userMessages.at(-1)?.id ?? null
  const sameAnchorCount = active.filter(
    (item) => item.anchorUserId === anchorUserId,
  ).length
  return [
    ...active,
    {
      ...entry,
      anchorUserId,
      expectedAfterAnchor: sameAnchorCount + 1,
    },
  ]
}

/** Removes a failed optimistic entry and shifts later same-anchor concurrent entries down by 1. */
export function rollbackOptimisticEntry(
  prev: readonly OptimisticUserEntry[],
  id: string,
): OptimisticUserEntry[] {
  const idx = prev.findIndex((entry) => entry.id === id)
  if (idx < 0) return [...prev]
  const removed = prev[idx]!
  const out: OptimisticUserEntry[] = []
  for (let i = 0; i < prev.length; i++) {
    if (i === idx) continue
    const item = prev[i]!
    if (i > idx && item.anchorUserId === removed.anchorUserId) {
      out.push({
        ...item,
        expectedAfterAnchor: Math.max(1, item.expectedAfterAnchor - 1),
      })
    } else {
      out.push(item)
    }
  }
  return out
}

/** Tracks optimistic launch/sent user messages until the bound transcript catches up. */
export function useOptimisticHerdrMessages(
  address: string,
  boundMessages: readonly Message[] | undefined,
  initialPendingMessage?: string | null,
): {
  messages: Message[]
  enqueue: (text: string) => string
  rollback: (id: string) => void
} {
  const [entries, setEntries] = useState<OptimisticUserEntry[]>(() =>
    makeLaunchOptimistic(address, initialPendingMessage),
  )
  const [trackedAddress, setTrackedAddress] = useState(address)
  const seqRef = useRef(0)

  if (trackedAddress !== address) {
    setTrackedAddress(address)
    setEntries(makeLaunchOptimistic(address, initialPendingMessage))
  }

  const boundMessagesRef = useRef(boundMessages)
  boundMessagesRef.current = boundMessages

  const visible = useMemo(
    () => filterPendingOptimisticEntries(entries, boundMessages),
    [entries, boundMessages],
  )
  const messages = useMemo<Message[]>(
    () =>
      visible.map((entry) => ({
        id: entry.id,
        sessionId: address,
        role: 'user',
        text: entry.text,
        createdAt: entry.createdAt,
      })),
    [visible, address],
  )

  useEffect(() => {
    if (visible.length !== entries.length) {
      setEntries(visible)
    }
  }, [visible, entries.length])

  const enqueue = useCallback(
    (text: string): string => {
      const id = `pending:send:${address}:${++seqRef.current}`
      setEntries((prev) =>
        enqueueOptimisticEntry(prev, boundMessagesRef.current, {
          id,
          text,
          createdAt: new Date().toISOString(),
        }),
      )
      return id
    },
    [address],
  )

  const rollback = useCallback((id: string) => {
    setEntries((prev) => rollbackOptimisticEntry(prev, id))
  }, [])

  return { messages, enqueue, rollback }
}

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
  loading: boolean
  loadingEarlier: boolean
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

function formatCandidateTime(updatedAtMs?: number): string {
  if (!updatedAtMs || !Number.isFinite(updatedAtMs)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - updatedAtMs) / 1000))
  if (diffSec < 60) return 'just now'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`
  return `${Math.floor(diffSec / 86_400)}d ago`
}

/** Subscribe to a Herdr terminal's structured transcript and re-bind on foreground/label changes. */
export function useHerdrTranscript(
  terminal: HerdrTerminal,
  enabled = true,
): HerdrTranscriptController {
  const isAgent = classifyHerdrTerminal(terminal) === 'agent'
  const shouldLoad = enabled && isAgent
  const [state, setState] = useState<HerdrTranscriptState<Message> | null>(null)
  const [loading, setLoading] = useState(shouldLoad)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [trackedKey, setTrackedKey] = useState(
    `${terminal.address}:${shouldLoad}`,
  )

  const nextTrackedKey = `${terminal.address}:${shouldLoad}`
  if (trackedKey !== nextTrackedKey) {
    setTrackedKey(nextTrackedKey)
    setState(null)
    setLoading(shouldLoad)
  }

  useEffect(() => {
    if (!shouldLoad) {
      setState(null)
      setLoading(false)
      return
    }
    let cancelled = false
    let wasHidden =
      typeof document !== 'undefined' && document.visibilityState === 'hidden'
    setLoading(true)
    const unsubscribe = vela.herdr.onTranscriptUpdate((next) => {
      if (!cancelled && next.terminal === terminal.address) {
        setState(next)
      }
    })
    const fetchWatched = () =>
      vela.herdr
        .getTranscript(terminal.address, true)
        .then((next) => {
          if (!cancelled) setState(next)
        })
        .catch(() => {
          if (!cancelled) setState(null)
        })

    void fetchWatched().finally(() => {
      if (!cancelled) setLoading(false)
    })

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return
      if (document.visibilityState === 'hidden') {
        wasHidden = true
      } else if (document.visibilityState === 'visible' && wasHidden) {
        wasHidden = false
        void fetchWatched()
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      cancelled = true
      unsubscribe()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      void vela.herdr.unwatchTranscript(terminal.address).catch(() => {})
    }
  }, [shouldLoad, terminal.address])

  const loadEarlier = useCallback(async () => {
    setLoadingEarlier(true)
    try {
      const next = await vela.herdr.loadEarlierTranscript(terminal.address)
      setState(next)
    } finally {
      setLoadingEarlier(false)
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
      setState(next)
    },
    [terminal.address],
  )

  return { state, loading, loadingEarlier, loadEarlier, listCandidates, bind }
}

export function HerdrTranscriptBody({
  terminal,
  title,
  state,
  optimisticMessages,
  loadingEarlier,
  onLoadEarlier,
  onSelectTerminal,
  conversationRef,
}: {
  terminal: HerdrTerminal
  title: string
  state: HerdrTranscriptState<Message>
  optimisticMessages?: readonly Message[]
  loadingEarlier: boolean
  onLoadEarlier: () => Promise<void>
  onSelectTerminal?: (address: string) => void
  conversationRef?: RefObject<Conversation | null>
}) {
  const internalConversationRef = useRef<Conversation>(null)
  const activeConversationRef = conversationRef ?? internalConversationRef
  const prevOptimisticCountRef = useRef(optimisticMessages?.length ?? 0)
  const optimisticCount = optimisticMessages?.length ?? 0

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
    >
      <div className="flex flex-1 flex-col gap-3 w-full">
        {state.hasEarlier ? (
          <div className="flex justify-center pb-1">
            <button
              type="button"
              disabled={loadingEarlier}
              className="inline-flex items-center gap-1.5 h-7 px-3 rounded-[var(--vela-radius-pill)] border border-hairline bg-paper text-muted text-[12px] font-medium hover:bg-menu-hover hover:text-ink disabled:opacity-50"
              onClick={() => void onLoadEarlier()}
            >
              {loadingEarlier ? (
                <Loader2
                  size={12}
                  className="animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              <span>{loadingEarlier ? 'Loading…' : 'Load earlier'}</span>
            </button>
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

        {displayMessages.length === 0 ? (
          <div className="my-auto py-12 text-center text-muted text-[13px]">
            {emptyPrompt}
          </div>
        ) : (
          displayMessages.map((message) => {
            const hcReports =
              message.role === 'user' ? extractHcReports(message.text) : []
            if (hcReports.length > 0 && message.role === 'user') {
              return (
                <div key={message.id} className="flex flex-col gap-1.5">
                  {hcReports.map((report) => (
                    <div
                      key={`${message.id}:hc:${report.from}:${report.body.slice(0, 24)}`}
                      className="rounded-inner border border-hairline bg-paper px-3.5 py-2.5 text-[13px] text-ink"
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
            return (
              <div
                key={message.id}
                data-reading-id={message.id}
                data-optimistic={isPending ? 'true' : undefined}
                className={isPending ? 'group/pending relative' : undefined}
              >
                <MessageView
                  message={message}
                  assistantLabel={assistantLabel}
                  hideActions
                />
                {isPending ? (
                  <span
                    className="pointer-events-none absolute right-1 bottom-2.5 text-[11px] text-subtle select-none transition-opacity duration-150 group-hover/pending:opacity-0"
                    role="status"
                  >
                    Sending…
                  </span>
                ) : null}
              </div>
            )
          })
        )}
      </div>
    </Conversation>
  )
}

export function HerdrBindBanner({
  engine,
  listCandidates,
  onBind,
}: {
  engine: string
  listCandidates: () => Promise<HerdrTranscriptCandidate[]>
  onBind: (sessionId: string, path: string) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [candidates, setCandidates] = useState<HerdrTranscriptCandidate[]>([])
  const [error, setError] = useState<string | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (!BINDABLE_ENGINES.has(engine)) return null

  const handleToggle = async () => {
    if (open) {
      setOpen(false)
      return
    }
    setOpen(true)
    setBusy(true)
    setError(null)
    try {
      setCandidates(await listCandidates())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleSelect = async (candidate: HerdrTranscriptCandidate) => {
    setBusy(true)
    setError(null)
    try {
      await onBind(candidate.sessionId, candidate.path)
      setOpen(false)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      ref={wrapRef}
      className="relative flex items-center justify-between gap-3 px-3 py-2 rounded-inner border border-hairline bg-paper text-[12px] text-muted"
    >
      <div className="flex items-center gap-2 min-w-0">
        <Link2 size={13} className="flex-none text-subtle" aria-hidden="true" />
        <span className="truncate">
          Showing live terminal — transcript for{' '}
          <span className="font-mono text-ink">{engine}</span> could not be
          bound automatically.
        </span>
      </div>
      <button
        type="button"
        className="inline-flex items-center gap-1 flex-none h-7 px-2.5 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas text-ink text-[12px] font-medium hover:bg-menu-hover"
        aria-expanded={open}
        onClick={() => void handleToggle()}
      >
        <span>Bind transcript</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>

      {open ? (
        <div
          className="absolute right-0 top-[calc(100%+6px)] z-20 w-[380px] max-h-[300px] overflow-y-auto p-1.5 rounded-inner border border-paper-edge bg-paper shadow-popover"
          role="dialog"
          aria-label="Bind transcript"
        >
          {busy ? (
            <div className="flex items-center gap-2 px-2.5 py-3 text-muted text-[12px]">
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              <span>Loading sessions…</span>
            </div>
          ) : error ? (
            <div className="px-2.5 py-2 text-accent-ink text-[12px]">
              {error}
            </div>
          ) : candidates.length === 0 ? (
            <div className="px-2.5 py-3 text-muted text-[12px]">
              No recent {engine} sessions found.
            </div>
          ) : (
            candidates.map((item) => (
              <button
                key={`${item.sessionId}:${item.path}`}
                type="button"
                className="flex flex-col gap-0.5 w-full text-left px-2.5 py-2 rounded-[var(--vela-radius-sm)] hover:bg-menu-hover"
                onClick={() => void handleSelect(item)}
              >
                <div className="flex items-center justify-between gap-2 text-[12px] text-ink font-medium">
                  <span className="truncate">
                    {item.title || item.sessionId}
                  </span>
                  {item.updatedAtMs ? (
                    <span className="flex-none font-mono text-[10.5px] text-subtle">
                      {formatCandidateTime(item.updatedAtMs)}
                    </span>
                  ) : null}
                </div>
                <span className="font-mono text-[10.5px] text-muted truncate">
                  {item.sessionId}
                </span>
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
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
  const recordCount = useMemo(
    () => Object.keys(terminal.records).length,
    [terminal.records],
  )
  if (status?.state !== 'working') return null

  const elapsed = startedMs ? formatElapsed(now - startedMs) : ''
  const rawMsg = status.msg?.trim() ?? ''
  const rawTitle = status.title ? stripAgentTitlePrefix(status.title) : ''
  const liveLabel =
    rawMsg || (rawTitle ? `Thinking · ${rawTitle}` : 'Thinking…')
  return (
    <div className={chatStyles.liveRow} role="status">
      <ThinkingMark active size={14} tone="live" />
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
