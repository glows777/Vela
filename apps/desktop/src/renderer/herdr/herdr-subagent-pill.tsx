/**
 * Compact clickable floating pill & drill-down drawer for inspecting active and
 * recent subagents spawned during a Herdr session (live or archived), supporting
 * Claude Code / `pi-subagents` sidechain JSONL turns/steps and child PTY tails.
 */

import {
  ArrowLeft,
  Bot,
  ChevronDown,
  ChevronRight,
  Terminal,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Message, MessageToolCall } from '../../shared/bridge.ts'
import type {
  HerdrActiveSubagentsState,
  HerdrSnapshot,
  HerdrSubagentTranscriptResult,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { prettyStepToolName } from '../components/tool-summary.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { vela } from '../vela.ts'
import {
  countSubagentToolCalls,
  formatSubagentTranscriptForCopy,
  HerdrSubagentTranscriptView,
  resolveSubagentTurns,
  stripSubagentAnsi,
} from './herdr-subagent-transcript-view.tsx'
import { formatHerdrElapsed } from './view-helpers.ts'

export { stripSubagentAnsi }

const MAX_DISPLAYED_SUBAGENTS = 12
const LIVE_TAIL_POLL_MS = 2_000

const SUBAGENT_TOOL_NAMES = new Set([
  'task',
  'agent',
  'invoke_subagent',
  'spawn_agent',
  'spawn_subagent',
  'subagent',
  'delegate',
  'dispatch_agent',
  'run_subagent',
])

export type HerdrSubagentItem = {
  id: string
  toolUseId?: string
  title: string
  agentKind: string
  status: 'running' | 'done' | 'error'
  background?: boolean
  prompt: string
  output: string
  startedAtMs?: number
  durationMs?: number
  childTerminalAddress?: string
}

function canonicalSubagentToolName(rawName: string): string {
  const lower = rawName.trim().toLowerCase()
  const afterColon = lower.includes(':')
    ? lower.slice(lower.lastIndexOf(':') + 1)
    : lower
  const afterDunder = afterColon.includes('__')
    ? afterColon.slice(afterColon.lastIndexOf('__') + 2)
    : afterColon
  return afterDunder.includes('.')
    ? afterDunder.slice(afterDunder.lastIndexOf('.') + 1)
    : afterDunder
}

function isSubagentToolCall(tool: Pick<MessageToolCall, 'name'>): boolean {
  return SUBAGENT_TOOL_NAMES.has(canonicalSubagentToolName(tool.name))
}

function readInputString(input: unknown, keys: readonly string[]): string {
  if (typeof input === 'string') return input.trim()
  if (!input || typeof input !== 'object' || Array.isArray(input)) return ''
  const rec = input as Record<string, unknown>
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return ''
}

function extractToolOutputText(tool: MessageToolCall): string {
  if (typeof tool.output === 'string' && tool.output.trim()) {
    return tool.output.trim()
  }
  if (tool.resultBlocks?.length) {
    const parts: string[] = []
    for (const block of tool.resultBlocks) {
      if (block.type === 'text' && block.text.trim()) {
        parts.push(block.text.trim())
      }
    }
    if (parts.length > 0) return parts.join('\n\n')
  }
  return ''
}

function deriveSubagentTitle(tool: MessageToolCall, prompt: string): string {
  const direct = readInputString(tool.input, [
    'description',
    'title',
    'name',
    'label',
    'summary',
  ])
  if (direct) return direct.replace(/\s+/g, ' ').slice(0, 72)
  if (prompt) {
    const firstLine = prompt.split(/\r?\n/, 1)[0]?.trim() ?? ''
    if (firstLine) {
      return firstLine.length > 72
        ? `${firstLine.slice(0, 71).trimEnd()}…`
        : firstLine
    }
  }
  return prettyStepToolName(tool.name) || 'Subagent'
}

/**
 * Extracts active and recent subagents from Herdr transcript tool calls,
 * background active-subagent keep-alive entries, and child `HerdrTerminal`s
 * (`parent === parentAddress`).
 */
export function extractHerdrSubagents(
  messages: readonly Message[],
  isWorking: boolean,
  snapshot?: HerdrSnapshot,
  parentAddress?: string,
  activeSubagents?: HerdrActiveSubagentsState,
): HerdrSubagentItem[] {
  const items: HerdrSubagentItem[] = []
  const seenIds = new Set<string>()
  const matchedActiveIds = new Set<string>()
  const activeEntries =
    activeSubagents?.entries ??
    (parentAddress
      ? snapshot?.activeSubagents?.[parentAddress]?.entries
      : undefined) ??
    []
  const activeByCallId = new Map<string, (typeof activeEntries)[number]>()
  for (const entry of activeEntries) {
    if (entry.callId) activeByCallId.set(entry.callId, entry)
  }

  const childTerminals: HerdrTerminal[] = parentAddress
    ? (snapshot?.terminals ?? []).filter((t) => t.parent === parentAddress)
    : []

  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.tools?.length) continue
    const msgTs = Date.parse(msg.createdAt)
    const startedAtMs = Number.isFinite(msgTs) ? msgTs : undefined
    for (const tool of msg.tools) {
      if (!isSubagentToolCall(tool)) continue
      const id = `tool:${tool.id}`
      if (seenIds.has(id)) continue
      seenIds.add(id)
      const activeMatch = activeByCallId.get(tool.id)
      if (activeMatch) matchedActiveIds.add(activeMatch.id)
      const prompt = readInputString(tool.input, [
        'prompt',
        'task',
        'instructions',
        'message',
        'query',
      ])
      const agentKind = readInputString(tool.input, [
        'subagent_type',
        'agent',
        'agent_type',
        'role',
        'model',
      ])
      const title = deriveSubagentTitle(tool, prompt)
      const isBgRunning =
        Boolean(activeMatch) ||
        (tool.background === true &&
          (tool.status === 'running' || tool.status === 'pending'))
      const status: HerdrSubagentItem['status'] = isBgRunning
        ? 'running'
        : tool.status === 'running' || tool.status === 'pending'
          ? isWorking
            ? 'running'
            : 'done'
          : tool.status === 'error' || tool.isError
            ? 'error'
            : 'done'
      items.push({
        id,
        toolUseId: tool.id,
        title,
        agentKind,
        status,
        ...(tool.background || activeMatch ? { background: true } : {}),
        prompt,
        output: extractToolOutputText(tool),
        startedAtMs: activeMatch?.launchedAtMs ?? startedAtMs,
        durationMs: tool.durationMs,
      })
    }
  }

  for (const entry of activeEntries) {
    if (matchedActiveIds.has(entry.id)) continue
    const id = entry.callId ? `tool:${entry.callId}` : `active:${entry.id}`
    if (seenIds.has(id)) continue
    seenIds.add(id)
    const title =
      (entry.kind === 'claude_teammate' ? entry.name?.trim() : '') ||
      entry.description?.trim() ||
      entry.name?.trim() ||
      entry.agentId?.trim() ||
      'Subagent'
    const agentKind =
      entry.kind === 'claude_teammate'
        ? 'teammate'
        : entry.kind === 'claude_bg'
          ? 'background'
          : entry.kind
    items.push({
      id,
      ...(entry.callId ? { toolUseId: entry.callId } : {}),
      title,
      agentKind,
      status: 'running',
      background: true,
      prompt: '',
      output: '',
      startedAtMs: entry.launchedAtMs > 0 ? entry.launchedAtMs : undefined,
    })
  }

  for (const child of childTerminals) {
    const id = `term:${child.address}`
    if (seenIds.has(id)) continue
    seenIds.add(id)
    const status: HerdrSubagentItem['status'] =
      child.state === 'live' && child.status?.state === 'working'
        ? 'running'
        : child.state === 'finished' && (child.exit_code ?? 0) !== 0
          ? 'error'
          : 'done'
    items.push({
      id,
      title: child.title?.trim() || child.name || child.address,
      agentKind: child.engine || child.status?.app || '',
      status,
      prompt: '',
      output: '',
      startedAtMs: child.status_ms ?? child.created_ms ?? undefined,
      childTerminalAddress: child.address,
    })
  }

  if (items.length <= MAX_DISPLAYED_SUBAGENTS) return items
  const running = items.filter((item) => item.status === 'running')
  const recent = items
    .filter((item) => item.status !== 'running')
    .slice(-(MAX_DISPLAYED_SUBAGENTS - running.length))
  return [...recent, ...running]
}

export type HerdrSubagentPillProps = {
  terminal: HerdrTerminal
  messages: readonly Message[]
  isWorking: boolean
  snapshot?: HerdrSnapshot
  activeSubagents?: HerdrActiveSubagentsState
  isReadOnly?: boolean
  onRefreshTranscript?: () => Promise<void> | void
  onSelectTerminal?: (address: string) => void
}

export function HerdrSubagentPill({
  terminal,
  messages,
  isWorking,
  snapshot,
  activeSubagents,
  isReadOnly = false,
  onRefreshTranscript,
  onSelectTerminal,
}: HerdrSubagentPillProps) {
  const { t } = useI18n()
  const subagents = useMemo(
    () =>
      extractHerdrSubagents(
        messages,
        isWorking,
        snapshot,
        terminal.address,
        activeSubagents,
      ),
    [messages, isWorking, snapshot, terminal.address, activeSubagents],
  )
  const [open, setOpen] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [childLog, setChildLog] = useState<{
    address: string
    text: string
  } | null>(null)
  const [sidechainState, setSidechainState] = useState<{
    key: string
    loading: boolean
    result: HerdrSubagentTranscriptResult<Message> | null
  } | null>(null)
  const [copiedLog, setCopiedLog] = useState(false)
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const containerRef = useRef<HTMLDivElement>(null)
  const detailScrollRef = useRef<HTMLDivElement>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setOpen(false)
    setSelectedId(null)
    setChildLog(null)
    setSidechainState(null)
  }

  const runningCount = useMemo(
    () => subagents.filter((item) => item.status === 'running').length,
    [subagents],
  )
  const selected = useMemo(
    () =>
      selectedId
        ? (subagents.find((item) => item.id === selectedId) ?? null)
        : null,
    [subagents, selectedId],
  )

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!open || runningCount === 0) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [open, runningCount])

  useOverlayLayer({
    id: 'herdr-subagent-pill',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: false,
    onDismiss: () => {
      if (selectedId) setSelectedId(null)
      else setOpen(false)
    },
  })

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (
        target &&
        containerRef.current &&
        !containerRef.current.contains(target)
      ) {
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
    }
  }, [open])

  const activeSelectedId = selected?.id ?? null
  const selectedChildAddr = selected?.childTerminalAddress ?? null
  const selectedToolUseId = selected?.toolUseId ?? null
  const selectedRunning = selected?.status === 'running'
  const onRefreshTranscriptRef = useRef(onRefreshTranscript)
  onRefreshTranscriptRef.current = onRefreshTranscript

  // Poll child terminal screen output when inspecting a child `HerdrTerminal`.
  useEffect(() => {
    if (!open || !activeSelectedId || !selectedChildAddr) return
    if (typeof vela?.herdr?.readScreen !== 'function') return
    let cancelled = false

    const poll = () => {
      void vela.herdr.readScreen(selectedChildAddr).then(
        (res) => {
          if (!cancelled) {
            setChildLog({
              address: selectedChildAddr,
              text: stripSubagentAnsi(res.text),
            })
          }
        },
        () => {},
      )
    }

    poll()
    const timer = selectedRunning
      ? setInterval(poll, LIVE_TAIL_POLL_MS)
      : undefined
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
    }
  }, [open, activeSelectedId, selectedChildAddr, selectedRunning])

  // Fetch and live-poll sidechain JSONL transcript for tool-backed subagents.
  useEffect(() => {
    if (!open || !selectedToolUseId || selectedChildAddr) return
    const fetcher = vela?.herdr?.getSubagentTranscript
    if (typeof fetcher !== 'function') {
      setSidechainState(null)
      return
    }
    const fetchKey = `${terminal.address}::${selectedToolUseId}`
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    setSidechainState((prev) =>
      prev && prev.key === fetchKey
        ? { ...prev, loading: prev.result === null }
        : { key: fetchKey, loading: true, result: null },
    )

    const runFetch = async () => {
      try {
        const res = await fetcher({
          terminal: terminal.address,
          toolUseId: selectedToolUseId,
        })
        if (cancelled) return
        setSidechainState({ key: fetchKey, loading: false, result: res })
        const shouldContinuePolling =
          !isReadOnly &&
          !res.finished &&
          (res.status === 'ready' ||
            (res.status === 'missing' && selectedRunning))
        if (shouldContinuePolling) {
          void onRefreshTranscriptRef.current?.()
          timer = setTimeout(() => void runFetch(), LIVE_TAIL_POLL_MS)
        }
      } catch (error) {
        if (cancelled) return
        setSidechainState({
          key: fetchKey,
          loading: false,
          result: {
            status: 'error',
            toolUseId: selectedToolUseId,
            finished: true,
            messages: [],
            totalLines: 0,
            hasEarlier: false,
            error: error instanceof Error ? error.message : String(error),
          },
        })
      }
    }

    void runFetch()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [
    open,
    terminal.address,
    selectedToolUseId,
    selectedChildAddr,
    selectedRunning,
    isReadOnly,
  ])

  const activeSidechain =
    selectedToolUseId &&
    sidechainState?.key === `${terminal.address}::${selectedToolUseId}`
      ? sidechainState
      : null

  const copyText = useMemo(() => {
    if (!selected) return ''
    if (
      selected.childTerminalAddress &&
      childLog?.address === selected.childTerminalAddress
    ) {
      return childLog.text
    }
    if (activeSidechain?.result) {
      return formatSubagentTranscriptForCopy(
        activeSidechain.result,
        selected.output,
      )
    }
    return selected.output
  }, [selected, childLog, activeSidechain])

  const selectedToolCallCount = useMemo(() => {
    if (activeSidechain?.result?.status !== 'ready') return 0
    return countSubagentToolCalls(resolveSubagentTurns(activeSidechain.result))
  }, [activeSidechain])

  const selectedEffectiveRunning = Boolean(
    selectedRunning &&
      !isReadOnly &&
      activeSidechain?.result?.finished !== true,
  )

  const tailScrollKey = `${activeSidechain?.result?.totalLines ?? 0}:${childLog?.text.length ?? 0}`

  useEffect(() => {
    if (!selectedEffectiveRunning || !tailScrollKey) return
    const el = detailScrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [tailScrollKey, selectedEffectiveRunning])

  const handleCopyLog = useCallback(() => {
    if (!copyText) return
    void vela.copyMessageCode(copyText).then(
      () => {
        setCopiedLog(true)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopiedLog(false), 1600)
      },
      () => {},
    )
  }, [copyText])

  if (subagents.length === 0) return null

  const pillLabel =
    runningCount > 0
      ? t('herdr.subagent.pillRunning', { count: runningCount })
      : t('herdr.subagent.pillRecent', { count: subagents.length })

  const formatItemDuration = (item: HerdrSubagentItem): string => {
    if (item.status === 'running' && item.startedAtMs) {
      return formatHerdrElapsed(Math.max(0, now - item.startedAtMs), t)
    }
    if (item.durationMs !== undefined && item.durationMs >= 1000) {
      return formatHerdrElapsed(item.durationMs, t)
    }
    return ''
  }

  const displayKindLabel = (kind: string): string => {
    if (kind === 'teammate') return t('herdr.subagent.teammateKind')
    if (kind === 'background') return t('herdr.subagent.backgroundKind')
    return kind
  }

  const resolvedHeaderKind =
    activeSidechain?.result?.agentType || selected?.agentKind || ''

  return (
    <div
      ref={containerRef}
      className="relative flex flex-none items-center justify-start w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-1.5"
      data-herdr-subagent-host="true"
    >
      {open ? (
        <div
          role="dialog"
          aria-label={t('herdr.subagent.listAria')}
          data-overlay-layer="dialog"
          data-herdr-subagent-drawer="true"
          className="absolute bottom-full left-[max(24px,calc((100%-var(--vela-chat-max))/2))] z-30 mb-1.5 flex max-h-[460px] w-[min(620px,calc(100%-48px))] flex-col overflow-hidden rounded-[12px] border border-paper-edge bg-paper text-ink shadow-paper"
        >
          <header className="flex flex-none items-center justify-between gap-2 px-3 py-2 border-b border-hairline bg-surface-subtle text-[12px]">
            <div className="flex min-w-0 items-center gap-1.5">
              {selected ? (
                <button
                  type="button"
                  onClick={() => setSelectedId(null)}
                  aria-label={t('herdr.subagent.back')}
                  className="grid size-[22px] flex-none place-items-center rounded-control border-0 bg-transparent text-muted hover:bg-menu-hover hover:text-ink"
                >
                  <ArrowLeft size={13} aria-hidden="true" />
                </button>
              ) : (
                <Bot
                  size={13}
                  className="flex-none text-muted"
                  aria-hidden="true"
                />
              )}
              <span className="truncate font-medium text-ink">
                {selected ? selected.title : pillLabel}
              </span>
              {selected && resolvedHeaderKind ? (
                <span className="flex-none rounded-[5px] bg-fill-quiet px-1.5 py-0.5 font-mono text-[10.5px] text-muted">
                  {displayKindLabel(resolvedHeaderKind)}
                </span>
              ) : null}
              {selected && selectedToolCallCount > 0 ? (
                <span className="flex-none font-mono text-[10.5px] tabular-nums text-subtle">
                  {t('herdr.subagent.toolCalls', {
                    count: selectedToolCallCount,
                  })}
                </span>
              ) : null}
              {isReadOnly ? (
                <span className="flex-none rounded-[5px] border border-hairline bg-canvas px-1.5 py-0.5 text-[10px] font-medium text-subtle">
                  {t('herdr.subagent.readOnly')}
                </span>
              ) : null}
            </div>
            <div className="flex flex-none items-center gap-1">
              {selected && copyText ? (
                <button
                  type="button"
                  onClick={handleCopyLog}
                  className="inline-flex items-center gap-1 h-[22px] px-1.5 rounded-control border-0 bg-transparent text-[11px] text-muted hover:bg-menu-hover hover:text-ink"
                >
                  <CopyIcon copied={copiedLog} size={11} />
                  <span>
                    {copiedLog
                      ? t('herdr.subagent.copiedLog')
                      : t('herdr.subagent.copyLog')}
                  </span>
                </button>
              ) : null}
              {selected?.childTerminalAddress && onSelectTerminal ? (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    onSelectTerminal(selected.childTerminalAddress!)
                  }}
                  className="inline-flex items-center gap-1 h-[22px] px-1.5 rounded-control border-0 bg-transparent text-[11px] font-medium text-muted hover:bg-menu-hover hover:text-ink"
                >
                  <Terminal size={11} aria-hidden="true" />
                  <span>{t('herdr.subagent.openTerminal')}</span>
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label={t('herdr.subagent.closeAria')}
                className="grid size-[22px] place-items-center rounded-control border-0 bg-transparent text-subtle hover:bg-menu-hover hover:text-ink"
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          </header>

          {selected ? (
            <div
              ref={detailScrollRef}
              className="flex min-h-0 flex-1 flex-col overflow-auto"
            >
              {selected.childTerminalAddress ? (
                <pre
                  data-herdr-subagent-log="true"
                  className="m-0 min-h-[120px] flex-1 overflow-auto px-3 py-2.5 font-mono text-[11.5px] leading-[1.55] text-ink whitespace-pre-wrap break-words selectable"
                >
                  {(childLog?.address === selected.childTerminalAddress
                    ? childLog.text
                    : selected.output) || t('herdr.subagent.waitingOutput')}
                </pre>
              ) : selected.toolUseId &&
                typeof vela?.herdr?.getSubagentTranscript === 'function' ? (
                <HerdrSubagentTranscriptView
                  result={activeSidechain?.result ?? null}
                  loading={activeSidechain?.loading ?? true}
                  fallbackPrompt={selected.prompt}
                  fallbackOutput={selected.output}
                  running={selectedRunning}
                  isReadOnly={isReadOnly}
                />
              ) : (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {selected.prompt ? (
                    <div className="flex-none border-b border-hairline bg-canvas px-3 py-2 text-[11.5px] text-muted">
                      <div className="mb-0.5 text-[10.5px] font-medium uppercase tracking-[0.04em] text-subtle">
                        {t('herdr.subagent.promptLabel')}
                      </div>
                      <div className="line-clamp-3 whitespace-pre-wrap break-words text-ink">
                        {selected.prompt}
                      </div>
                    </div>
                  ) : null}
                  <pre
                    data-herdr-subagent-log="true"
                    className="m-0 min-h-[120px] flex-1 overflow-auto px-3 py-2.5 font-mono text-[11.5px] leading-[1.55] text-ink whitespace-pre-wrap break-words selectable"
                  >
                    {selected.output || t('herdr.subagent.waitingOutput')}
                  </pre>
                </div>
              )}
            </div>
          ) : (
            <ul className="m-0 list-none divide-y divide-hairline overflow-auto p-1">
              {[...subagents].reverse().map((item) => {
                const dur = formatItemDuration(item)
                const statusLabel =
                  item.status === 'running'
                    ? t('herdr.subagent.statusRunning')
                    : item.status === 'error'
                      ? t('herdr.subagent.statusError')
                      : t('herdr.subagent.statusDone')
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      data-subagent-row={item.id}
                      onClick={() => setSelectedId(item.id)}
                      className="flex w-full items-center justify-between gap-2 rounded-[8px] border-0 bg-transparent px-2.5 py-2 text-left text-[12px] text-ink hover:bg-menu-hover transition-colors duration-micro ease-standard"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <StatusMark
                          state={
                            item.status === 'running'
                              ? 'working'
                              : item.status === 'error'
                                ? 'blocked'
                                : 'done'
                          }
                          size={12}
                        />
                        <span className="truncate font-medium">
                          {item.title}
                        </span>
                        {item.agentKind ? (
                          <span className="flex-none rounded-[4px] bg-fill-quiet px-1.5 py-0.5 font-mono text-[10px] text-muted">
                            {displayKindLabel(item.agentKind)}
                          </span>
                        ) : null}
                      </span>
                      <span className="flex flex-none items-center gap-1.5 font-mono text-[11px] tabular-nums text-subtle">
                        <span>{dur || statusLabel}</span>
                        <ChevronRight size={12} aria-hidden="true" />
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : null}

      <button
        type="button"
        data-herdr-subagent-pill="true"
        data-running-count={runningCount}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          'inline-flex items-center gap-1.5 h-[26px] px-2.5 rounded-[var(--vela-radius-pill)] border text-[11.5px] font-medium select-none cursor-default',
          'transition-[background-color,border-color,color] duration-micro ease-standard',
          open
            ? 'border-border-strong bg-nav-selected text-on-nav-selected'
            : 'border-hairline bg-paper text-muted shadow-paper hover:border-border-strong hover:text-ink',
        )}
      >
        {runningCount > 0 ? (
          <StatusMark state="working" size={11} />
        ) : (
          <Bot size={12} className="text-muted" aria-hidden="true" />
        )}
        <span className="tabular-nums">{pillLabel}</span>
        <ChevronDown
          size={12}
          className={cn(
            'text-subtle transition-transform duration-micro ease-standard',
            open && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </button>
    </div>
  )
}
