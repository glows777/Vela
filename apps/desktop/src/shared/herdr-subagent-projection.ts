/**
 * Pure single-source subagent extraction, sidechain tool counting, copy-log
 * formatting, and ANSI stripping shared across Desktop Host, Desktop Renderer,
 * and VelaMobile wire projections. Zero Node/Electron/React/runtime-Zod imports.
 */

import type { Message, MessageToolCall } from './bridge-messages.ts'
import type { CanonicalTurn } from './herdr-canonical.ts'
import type {
  HerdrActiveSubagentsState,
  HerdrSubagentItem,
  HerdrSubagentTranscriptResult,
} from './herdr-subagent.ts'
import type { HerdrSnapshot, HerdrTerminal } from './herdr-types.ts'

export type { HerdrSubagentItem }

const MAX_DISPLAYED_SUBAGENTS = 12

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

const SUBAGENT_ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI CSI/OSC/charset escapes from raw child terminal screen output
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|[=>M78])|\x18/g

/** Strips terminal ANSI escape sequences (CSI/OSC/charset) from child terminal screen text. */
export function stripSubagentAnsi(text: string): string {
  if (!text.includes('\x1b') && !text.includes('\x18')) return text
  return text.replace(SUBAGENT_ANSI_RE, '')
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

function fallbackSubagentToolTitle(rawName: string): string {
  const clean = canonicalSubagentToolName(rawName)
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return 'Subagent'
  return clean[0]!.toUpperCase() + clean.slice(1)
}

function deriveSubagentTitle(tool: MessageToolCall, prompt: string): string {
  const direct = readInputString(tool.input, [
    'description',
    'title',
    'name',
    'label',
    'summary',
  ])
  if (direct) {
    const single = direct.replace(/\s+/g, ' ')
    return single.length > 72 ? `${single.slice(0, 71).trimEnd()}…` : single
  }
  if (prompt) {
    const firstLine = prompt.split(/\r?\n/, 1)[0]?.trim() ?? ''
    if (firstLine) {
      return firstLine.length > 72
        ? `${firstLine.slice(0, 71).trimEnd()}…`
        : firstLine
    }
  }
  return fallbackSubagentToolTitle(tool.name)
}

/**
 * Extracts subagent tool calls from transcript messages without requiring live
 * snapshot state (used at the Host `HerdrTranscriptState` projection boundary).
 */
export function extractTranscriptSubagents(
  messages: readonly Message[],
): HerdrSubagentItem[] {
  const items: HerdrSubagentItem[] = []
  const indexById = new Map<string, number>()
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.tools?.length) continue
    const msgTs = Date.parse(msg.createdAt)
    const startedAtMs = Number.isFinite(msgTs) ? msgTs : undefined
    for (const tool of msg.tools) {
      if (!isSubagentToolCall(tool)) continue
      const id = `tool:${tool.id}`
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
      const output = extractToolOutputText(tool)
      const status: HerdrSubagentItem['status'] =
        tool.status === 'running' || tool.status === 'pending'
          ? 'running'
          : tool.status === 'error' || tool.isError
            ? 'error'
            : 'done'
      const existingIdx = indexById.get(id)
      if (existingIdx !== undefined) {
        const prev = items[existingIdx]!
        const nextPrompt = prompt || prev.prompt
        const nextTitle =
          tool.input !== undefined
            ? deriveSubagentTitle(tool, nextPrompt)
            : prev.title
        items[existingIdx] = {
          ...prev,
          title: nextTitle,
          agentKind: agentKind || prev.agentKind,
          status,
          ...(prev.background || tool.background ? { background: true } : {}),
          prompt: nextPrompt,
          output: output || prev.output,
          ...(tool.durationMs !== undefined
            ? { durationMs: tool.durationMs }
            : prev.durationMs !== undefined
              ? { durationMs: prev.durationMs }
              : {}),
        }
        continue
      }
      indexById.set(id, items.length)
      items.push({
        id,
        toolUseId: tool.id,
        title: deriveSubagentTitle(tool, prompt),
        agentKind,
        status,
        ...(tool.background ? { background: true } : {}),
        prompt,
        output,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(tool.durationMs !== undefined
          ? { durationMs: tool.durationMs }
          : {}),
      })
    }
  }
  return items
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

  const matchedActiveIds = new Set<string>()
  const seenIds = new Set<string>()
  const items: HerdrSubagentItem[] = []

  for (const base of extractTranscriptSubagents(messages)) {
    seenIds.add(base.id)
    const activeMatch = base.toolUseId
      ? activeByCallId.get(base.toolUseId)
      : undefined
    if (activeMatch) matchedActiveIds.add(activeMatch.id)
    const isBgRunning =
      Boolean(activeMatch) ||
      (base.background === true && base.status === 'running')
    const status: HerdrSubagentItem['status'] = isBgRunning
      ? 'running'
      : base.status === 'running'
        ? isWorking
          ? 'running'
          : 'done'
        : base.status
    items.push({
      ...base,
      status,
      ...(base.background || activeMatch ? { background: true } : {}),
      ...(activeMatch?.launchedAtMs !== undefined
        ? { startedAtMs: activeMatch.launchedAtMs }
        : {}),
    })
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
      ...(entry.launchedAtMs > 0 ? { startedAtMs: entry.launchedAtMs } : {}),
    })
  }

  const childTerminals: HerdrTerminal[] = parentAddress
    ? (snapshot?.terminals ?? []).filter((t) => t.parent === parentAddress)
    : []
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
      ...((child.status_ms ?? child.created_ms)
        ? { startedAtMs: child.status_ms ?? child.created_ms }
        : {}),
      childTerminalAddress: child.address,
    })
  }

  if (items.length <= MAX_DISPLAYED_SUBAGENTS) return items
  const running = items.filter((item) => item.status === 'running')
  const remainingSlots = Math.max(0, MAX_DISPLAYED_SUBAGENTS - running.length)
  const recent =
    remainingSlots > 0
      ? items.filter((item) => item.status !== 'running').slice(-remainingSlots)
      : []
  return [...recent, ...running]
}

/** Counts total tool calls across a sidechain subagent's canonical turns. */
export function countSubagentToolCalls(
  turns: readonly CanonicalTurn<Message, MessageToolCall>[],
): number {
  let count = 0
  for (const turn of turns) {
    for (const seg of turn.segments) {
      if (seg.kind !== 'steps') continue
      for (const item of seg.group.items) {
        if (item.kind === 'tool') count += 1
      }
    }
  }
  return count
}

/** Builds a clean plain-text transcript summary suitable for one-click Copy Log. */
export function formatSubagentTranscriptForCopy(
  result: Pick<
    HerdrSubagentTranscriptResult<Message>,
    'status' | 'canonicalTurns' | 'copyText'
  >,
  fallbackOutput: string,
  resolvedTurns?: readonly CanonicalTurn<Message, MessageToolCall>[],
): string {
  if (result.status !== 'ready') return fallbackOutput
  if (typeof result.copyText === 'string' && result.copyText.length > 0) {
    return result.copyText
  }
  const turns = resolvedTurns ?? result.canonicalTurns ?? []
  const parts: string[] = []
  for (const turn of turns) {
    if (turn.message.role === 'user') {
      const text = (turn.displayText ?? turn.message.text).trim()
      if (text) parts.push(`Task:\n${text}`)
      continue
    }
    for (const seg of turn.segments) {
      if (seg.kind === 'steps') {
        for (const item of seg.group.items) {
          if (item.kind === 'tool') {
            const arg = readInputString(item.tool.input, [
              'path',
              'file_path',
              'command',
              'pattern',
              'query',
              'description',
            ])
            const header = arg
              ? `[${item.tool.name}] ${arg}`
              : `[${item.tool.name}]`
            const out = extractToolOutputText(item.tool)
            parts.push(out ? `${header}\n${out}` : header)
          } else if (item.kind === 'commentary' && item.text.trim()) {
            parts.push(item.text.trim())
          }
        }
      } else if (seg.kind === 'markdown' && seg.text.trim()) {
        parts.push(seg.text.trim())
      }
    }
  }
  return parts.join('\n\n') || fallbackOutput
}
