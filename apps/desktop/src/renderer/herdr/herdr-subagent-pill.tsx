/**
 * Compact clickable floating pill & lightweight drawer/popover for inspecting
 * active and recent subagents spawned during a Herdr session.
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
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import { prettyStepToolName } from '../components/tool-summary.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { vela } from '../vela.ts'
import { formatHerdrElapsed } from './view-helpers.ts'

const MAX_DISPLAYED_SUBAGENTS = 12
const LIVE_TAIL_POLL_MS = 2_000

const SUBAGENT_ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI CSI/OSC/charset escapes from raw child terminal screen output
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|[=>M78])|\x18/g

/** Strips terminal ANSI escape sequences (CSI/OSC/charset) from child terminal screen text. */
export function stripSubagentAnsi(text: string): string {
  if (!text.includes('\x1b') && !text.includes('\x18')) return text
  return text.replace(SUBAGENT_ANSI_RE, '')
}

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
  title: string
  agentKind: string
  status: 'running' | 'done' | 'error'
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
 * Extracts active and recent subagents from Herdr transcript tool calls and child
 * `HerdrTerminal`s (`parent === parentAddress`).
 */
export function extractHerdrSubagents(
  messages: readonly Message[],
  isWorking: boolean,
  snapshot?: HerdrSnapshot,
  parentAddress?: string,
): HerdrSubagentItem[] {
  const items: HerdrSubagentItem[] = []
  const seenIds = new Set<string>()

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
      const status: HerdrSubagentItem['status'] =
        tool.status === 'running' || tool.status === 'pending'
          ? isWorking
            ? 'running'
            : 'done'
          : tool.status === 'error' || tool.isError
            ? 'error'
            : 'done'
      items.push({
        id,
        title,
        agentKind,
        status,
        prompt,
        output: extractToolOutputText(tool),
        startedAtMs,
        durationMs: tool.durationMs,
      })
    }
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
  onRefreshTranscript?: () => Promise<void> | void
  onSelectTerminal?: (address: string) => void
}

export function HerdrSubagentPill({
  terminal,
  messages,
  isWorking,
  snapshot,
  onRefreshTranscript,
  onSelectTerminal,
}: HerdrSubagentPillProps) {
  const { t } = useI18n()
  const subagents = useMemo(
    () =>
      extractHerdrSubagents(messages, isWorking, snapshot, terminal.address),
    [messages, isWorking, snapshot, terminal.address],
  )
  const [open, setOpen] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [childLog, setChildLog] = useState<{
    address: string
    text: string
  } | null>(null)
  const [copiedLog, setCopiedLog] = useState(false)
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const containerRef = useRef<HTMLDivElement>(null)
  const logScrollRef = useRef<HTMLPreElement>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setOpen(false)
    setSelectedId(null)
    setChildLog(null)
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

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        if (selectedId) setSelectedId(null)
        else setOpen(false)
      }
    }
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
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mousedown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mousedown', onPointerDown)
    }
  }, [open, selectedId])

  const activeSelectedId = selected?.id ?? null
  const selectedChildAddr = selected?.childTerminalAddress ?? null
  const selectedRunning = selected?.status === 'running'
  const onRefreshTranscriptRef = useRef(onRefreshTranscript)
  onRefreshTranscriptRef.current = onRefreshTranscript

  useEffect(() => {
    if (!open || !activeSelectedId) return
    if (!selectedChildAddr && !selectedRunning) return
    let cancelled = false

    const poll = () => {
      if (selectedChildAddr && typeof vela?.herdr?.readScreen === 'function') {
        void vela.herdr.readScreen(selectedChildAddr).then(
          (res) => {
            if (!cancelled) {
              setChildLog({
                address: selectedChildAddr,
                text: stripSubagentAnsi(res.text),
              })
            }
          },
          () => {
            // Ignore transient readScreen errors while polling child terminal output.
          },
        )
      } else if (selectedRunning) {
        void onRefreshTranscriptRef.current?.()
      }
    }

    poll()
    const timer = setInterval(poll, LIVE_TAIL_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [open, activeSelectedId, selectedChildAddr, selectedRunning])

  const liveOutput = selected
    ? selected.childTerminalAddress &&
      childLog?.address === selected.childTerminalAddress
      ? childLog.text
      : selected.output
    : ''

  useEffect(() => {
    if (!liveOutput && !selectedRunning) return
    const el = logScrollRef.current
    if (!el || !selectedRunning) return
    el.scrollTop = el.scrollHeight
  }, [liveOutput, selectedRunning])

  const handleCopyLog = useCallback(() => {
    if (!liveOutput) return
    void vela.copyMessageCode(liveOutput).then(
      () => {
        setCopiedLog(true)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopiedLog(false), 1600)
      },
      () => {},
    )
  }, [liveOutput])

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

  return (
    <div
      ref={containerRef}
      className="relative flex flex-none items-center justify-start px-3.5 pb-1"
      data-herdr-subagent-host="true"
    >
      {open ? (
        <div
          role="dialog"
          aria-label={t('herdr.subagent.listAria')}
          data-herdr-subagent-drawer="true"
          className="absolute bottom-full left-3.5 right-3.5 z-30 mb-1.5 flex max-h-[340px] max-w-[560px] flex-col overflow-hidden rounded-[12px] border border-paper-edge bg-paper text-ink shadow-paper"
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
              {selected?.agentKind ? (
                <span className="flex-none rounded-[5px] bg-fill-quiet px-1.5 py-0.5 font-mono text-[10.5px] text-muted">
                  {selected.agentKind}
                </span>
              ) : null}
            </div>
            <div className="flex flex-none items-center gap-1">
              {selected && liveOutput ? (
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
                ref={logScrollRef}
                data-herdr-subagent-log="true"
                className="m-0 min-h-[120px] flex-1 overflow-auto px-3 py-2.5 font-mono text-[11.5px] leading-[1.55] text-ink whitespace-pre-wrap break-words selectable"
              >
                {liveOutput || t('herdr.subagent.waitingOutput')}
              </pre>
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
                            {item.agentKind}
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
