/**
 * Pure scrollable-menu merge, row indexing, write-in free-text detection,
 * transcript-first `ChatBusy` arbitration, and command display-row helpers
 * shared between `main/herdr/` and `renderer/{herdr,projects}/`.
 */

import type { Message, MessageToolCall } from './bridge-messages.ts'
import type {
  HerdrApprovalContext,
  HerdrApprovalKind,
  HerdrApprovalOption,
  HerdrApprovalSnapshot,
  HerdrParsedApproval,
} from './herdr-interactions.ts'
import { HERDR_SLASH_ECHO_PREFIX } from './herdr-slash-echo.ts'

export const AGY_WRITE_IN_OPEN_PREFIX = 'Write-in reply'

/** True when `label` is an open Antigravity write-in field (`"Write-in reply..."`). */
export function isWriteInOpenLabel(label: string): boolean {
  return label.startsWith(AGY_WRITE_IN_OPEN_PREFIX)
}

/** True when `label` is Antigravity's custom write-in row (`"Write-in..."`, `"Write-in…"`, or `"Write-in reply*"`). */
export function isAgyWriteInLabel(label: string): boolean {
  return (
    label === 'Write-in...' ||
    label === 'Write-in…' ||
    isWriteInOpenLabel(label)
  )
}

/** True when `label` is a placeholder label for a free-text option rather than pre-filled user text. */
export function isFreeTextPlaceholderLabel(label: string): boolean {
  return label.startsWith('Type something') || isAgyWriteInLabel(label)
}

/** Maximum age (`10m`) for a transcript message to still indicate active `ChatBusy` work. */
export const CHAT_BUSY_STALE_MS = 10 * 60_000

/** Multi-question (`Question 1/2 -> 2/2`) sequential post-answer poll intervals (`G10`). */
export const APPROVAL_FOLLOW_UP_DELAYS_MS = [150, 350, 700, 1_500] as const

/** Shorter in-place reread intervals after checkbox `toggle`, `cycle`, or `scroll`. */
export const APPROVAL_IN_PLACE_FOLLOW_UP_DELAYS_MS = [150, 350] as const

function isUnsettledToolCall(tool: MessageToolCall): boolean {
  return tool.status === 'pending' || tool.status === 'running'
}

function isSyntheticTerminalEcho(msg: Pick<Message, 'id' | 'role'>): boolean {
  return msg.role === 'system' && msg.id.startsWith(HERDR_SLASH_ECHO_PREFIX)
}

function isAssistantMessageBusy(msg: Message): boolean {
  const tools = msg.tools ?? []
  if (tools.some(isUnsettledToolCall)) return false

  const blocks = msg.blocks ?? []
  if (blocks.length > 0) {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i]!
      if (block.type === 'tool') return tools.length > 0
      if (block.type === 'thinking') {
        if (block.text.trim()) return true
        continue
      }
      if (block.type === 'text') {
        if (!block.text.trim()) continue
        return block.commentary === true && tools.length > 0
      }
      if (block.type === 'image') return false
    }
  }

  if (tools.length > 0) {
    return !msg.text.trim()
  }
  return Boolean(msg.thinking?.trim()) && !msg.text.trim()
}

/**
 * Transcript-first `ChatBusy` arbitration (matching Alma `chat_busy.go`):
 * returns `true` when the newest non-echo transcript message is `< 10m` old,
 * has `0` pending/running tool calls, and represents a user prompt, thinking step,
 * or settled tool result rather than a finished assistant answer or system notice.
 */
export function isTranscriptChatBusy(
  messages: readonly Message[] | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!messages || messages.length === 0) return false
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (isSyntheticTerminalEcho(msg)) continue
    if (!msg.createdAt) return false
    const ts = Date.parse(msg.createdAt)
    if (!Number.isFinite(ts) || nowMs - ts > CHAT_BUSY_STALE_MS) return false
    if (msg.role === 'user') return true
    if (msg.role === 'assistant') return isAssistantMessageBusy(msg)
    return false
  }
  return false
}

/**
 * Epoch ms deadline (`newestMessageMs + CHAT_BUSY_STALE_MS`) while the transcript
 * indicates active `ChatBusy` work, or `undefined` when the transcript is not busy.
 */
export function transcriptChatBusyUntilMs(
  messages: readonly Message[] | undefined,
): number | undefined {
  if (!messages || messages.length === 0) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (isSyntheticTerminalEcho(msg)) continue
    if (!msg.createdAt) return undefined
    const ts = Date.parse(msg.createdAt)
    if (!Number.isFinite(ts)) return undefined
    if (msg.role === 'user') return ts + CHAT_BUSY_STALE_MS
    if (msg.role === 'assistant') {
      return isAssistantMessageBusy(msg) ? ts + CHAT_BUSY_STALE_MS : undefined
    }
    return undefined
  }
  return undefined
}

/**
 * Milliseconds after `nowMs` when `isTranscriptChatBusy`'s answer could flip to `false`
 * by clock aging alone (`0` when not currently busy).
 */
export function chatBusyForMs(
  messages: readonly Message[] | undefined,
  nowMs: number = Date.now(),
): number {
  if (!messages || messages.length === 0) return 0
  if (!isTranscriptChatBusy(messages, nowMs)) return 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (isSyntheticTerminalEcho(msg)) continue
    if (!msg.createdAt) return 0
    const ts = Date.parse(msg.createdAt)
    if (!Number.isFinite(ts)) return 0
    const remaining = ts + CHAT_BUSY_STALE_MS - nowMs
    return remaining >= 0 ? remaining + 5 : 0
  }
  return 0
}

const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x20000, 0x3fffd],
]

/** Terminal display cell width for a single character or rough grapheme cluster. */
export function terminalCellWidth(grapheme: string): number {
  if (!grapheme) return 0
  const cp = grapheme.codePointAt(0)!
  if (cp < 0x80 && grapheme.length === 1) return 1
  if (
    grapheme.includes('\uFE0F') ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x27bf && grapheme.includes('\uFE0F'))
  ) {
    return 2
  }
  for (const [lo, hi] of WIDE_RANGES) {
    if (cp >= lo && cp <= hi) return 2
  }
  return 1
}

/** Splits `text` into rough grapheme clusters (combining marks, VS, skin tones, ZWJ). */
export function splitPromptGraphemes(text: string): string[] {
  const out: string[] = []
  const chars = [...text]
  for (let i = 0; i < chars.length; ) {
    let cluster = chars[i]!
    i++
    while (i < chars.length) {
      const next = chars[i]!
      const cp = next.codePointAt(0)!
      if (
        (cp >= 0x0300 && cp <= 0x036f) ||
        (cp >= 0x1ab0 && cp <= 0x1aff) ||
        (cp >= 0x1dc0 && cp <= 0x1dff) ||
        (cp >= 0x20d0 && cp <= 0x20ff) ||
        (cp >= 0xfe00 && cp <= 0xfe0f) ||
        (cp >= 0xfe20 && cp <= 0xfe2f) ||
        (cp >= 0x1f3fb && cp <= 0x1f3ff)
      ) {
        cluster += next
        i++
        continue
      }
      if (cp === 0x200d && i + 1 < chars.length) {
        cluster += next + chars[i + 1]!
        i += 2
        continue
      }
      break
    }
    out.push(cluster)
  }
  return out
}

/** Counts terminal display cells taken by `text`. */
export function terminalCellsOf(text: string): number {
  let cells = 0
  for (const g of splitPromptGraphemes(text)) {
    cells += terminalCellWidth(g)
  }
  return cells
}

/** Estimates rendered line count for a command block wrapping around `maxCols` columns. */
export function countCommandDisplayRows(command: string, maxCols = 88): number {
  let total = 0
  for (const line of command.split('\n')) {
    const cells = terminalCellsOf(line)
    total += Math.max(1, Math.ceil(cells / maxCols))
  }
  return total
}

/** Returns the terminal row index of option `index`, accounting for an inline `Submit` row. */
export function rowOfApprovalOption(
  prompt: Pick<HerdrParsedApproval, 'submit'>,
  index: number,
): number {
  if (prompt.submit && index >= prompt.submit.row) {
    return index + 1
  }
  return index
}

function optionNumber(option: HerdrApprovalOption): number {
  if (!option.number || !/^\d+$/.test(option.number)) return -1
  return Number.parseInt(option.number, 10)
}

function scrollLabel(label: string): string {
  return label
    .trim()
    .replace(/[✓✔]+$/u, '')
    .trim()
}

function scrollUnion(
  prev: HerdrParsedApproval | null,
  now: HerdrParsedApproval | null,
): { merged: HerdrParsedApproval | null; ok: boolean } {
  if (
    !now ||
    !prev ||
    now.bare ||
    now.fromCall ||
    now.submit ||
    prev.submit ||
    !now.options?.length ||
    !prev.options?.length ||
    prev.title !== now.title
  ) {
    return { merged: now, ok: false }
  }

  const nowFirst = optionNumber(now.options[0]!)
  const prevFirst = optionNumber(prev.options[0]!)
  const nowLast = nowFirst + now.options.length - 1
  const prevLast = prevFirst + prev.options.length - 1
  if (
    nowFirst < 1 ||
    prevFirst < 1 ||
    prevLast + 1 < nowFirst ||
    nowLast + 1 < prevFirst
  ) {
    return { merged: now, ok: false }
  }

  for (const opt of now.options) {
    const idx = optionNumber(opt) - prevFirst
    if (
      idx >= 0 &&
      idx < prev.options.length &&
      scrollLabel(prev.options[idx]!.label) !== scrollLabel(opt.label)
    ) {
      return { merged: now, ok: false }
    }
  }

  if (nowFirst <= prevFirst && nowLast >= prevLast) {
    return { merged: now, ok: true }
  }

  const first = Math.min(nowFirst, prevFirst)
  const last = Math.max(nowLast, prevLast)
  const mergedOptions: HerdrApprovalOption[] = []
  for (let n = first; n <= last; n++) {
    const nowIdx = n - nowFirst
    if (nowIdx >= 0 && nowIdx < now.options.length) {
      mergedOptions.push(now.options[nowIdx]!)
      continue
    }
    const prevOpt = prev.options[n - prevFirst]!
    mergedOptions.push({ ...prevOpt, selected: false })
  }

  const moreAbove = first - 1
  const moreBelow = Math.max(0, nowLast + (now.moreBelow ?? 0) - last)
  let cursor = -1
  for (let i = 0; i < mergedOptions.length; i++) {
    if (mergedOptions[i]!.selected) {
      cursor = rowOfApprovalOption(now, i)
      break
    }
  }

  const { moreAbove: _prevAbove, moreBelow: _prevBelow, ...restNow } = now
  return {
    merged: {
      ...restNow,
      options: mergedOptions,
      ...(moreAbove > 0 ? { moreAbove } : {}),
      ...(moreBelow > 0 ? { moreBelow } : {}),
      cursor,
    },
    ok: true,
  }
}

/**
 * Merges a newly read scrolled menu window (`now`) with previously seen rows (`prev`)
 * of the same numbered list (e.g. Claude Code `/model`), accumulating rows cleanly.
 */
export function mergeScrolledApproval(
  prev: HerdrParsedApproval | null,
  now: HerdrParsedApproval | null,
): HerdrParsedApproval | null {
  return scrollUnion(prev, now).merged
}

/** Reports whether `a` and `b` represent windows of the same scrollable numbered list. */
export function sameScrolledApprovalList(
  a: HerdrParsedApproval | null,
  b: HerdrParsedApproval | null,
): boolean {
  if (!a || !b) return false
  const totalHidden =
    (a.moreAbove ?? 0) +
    (a.moreBelow ?? 0) +
    (b.moreAbove ?? 0) +
    (b.moreBelow ?? 0)
  if (totalHidden === 0) return false
  return scrollUnion(a, b).ok
}

function normalizedOptionIdentity(o: HerdrApprovalOption): string {
  const label = isAgyWriteInLabel(o.label) ? 'Write-in...' : o.label
  return `${o.number ?? ''}\0${label}`
}

/**
 * Compares two parsed approval prompts for question/subject identity while ignoring
 * checkbox tick mutations and cursor-relative bare-menu movement keys, so post-answer
 * follow-up polling detects `Question 1/2 -> 2/2` or queued permission advances immediately.
 */
export function isSameApprovalPromptIdentity(
  a: HerdrParsedApproval | null,
  b: HerdrParsedApproval | null,
): boolean {
  if (!a || !b) return a === b
  const sameQuestion =
    (a.title === b.title &&
      (a.submit?.label ?? '') === (b.submit?.label ?? '') &&
      (a.submit?.row ?? -1) === (b.submit?.row ?? -1) &&
      (a.options ?? []).map(normalizedOptionIdentity).join('\x01') ===
        (b.options ?? []).map(normalizedOptionIdentity).join('\x01')) ||
    sameScrolledApprovalList(a, b)
  if (!sameQuestion) return false
  const qa = a.context?.queue ?? ''
  const qb = b.context?.queue ?? ''
  if (qa && qb && qa !== qb) return false
  const cmdA = (a.context?.command ?? '').replace(/\s+/g, '')
  const cmdB = (b.context?.command ?? '').replace(/\s+/g, '')
  if (cmdA || cmdB) return cmdA === cmdB
  return (a.context?.title ?? '') === (b.context?.title ?? '')
}

type SerializedPromptIdentity = {
  kind: HerdrApprovalKind
  mode: HerdrParsedApproval['mode']
  title: string
  options?: { number?: string; label: string; keys: string[] }[]
  submit?: { label: string; row: number }
  context?: HerdrApprovalContext
  bare?: boolean
  fromCall?: boolean
  moreAbove?: number
  moreBelow?: number
}

const MAX_PROMPT_KEY_CONTEXT_CHARS = 8_192

function boundContextField(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value.length <= MAX_PROMPT_KEY_CONTEXT_CHARS
    ? value
    : value.slice(0, MAX_PROMPT_KEY_CONTEXT_CHARS)
}

/**
 * Serializes the compact identity of a parsed approval prompt (including merged
 * scrolled option lists and `moreAbove`/`moreBelow` bounds) for live-screen re-verification.
 */
export function encodeApprovalPromptKey(parsed: HerdrParsedApproval): string {
  const payload: SerializedPromptIdentity = {
    kind: parsed.kind,
    mode: parsed.mode,
    title: parsed.title,
    ...(parsed.options
      ? {
          options: parsed.options.map((o) => ({
            ...(o.number ? { number: o.number } : {}),
            label: o.label,
            keys: o.keys,
          })),
        }
      : {}),
    ...(parsed.submit ? { submit: parsed.submit } : {}),
    ...(parsed.context
      ? {
          context: {
            title: parsed.context.title,
            detail: parsed.context.detail,
            notes: parsed.context.notes,
            ...(parsed.context.command !== undefined
              ? { command: boundContextField(parsed.context.command) }
              : {}),
            ...(parsed.context.queue ? { queue: parsed.context.queue } : {}),
            ...(parsed.context.clipped ? { clipped: true } : {}),
            ...(parsed.context.raw !== undefined
              ? { raw: boundContextField(parsed.context.raw) }
              : {}),
            ...(parsed.context.fromCall ? { fromCall: true } : {}),
          },
        }
      : {}),
    ...(parsed.bare ? { bare: true } : {}),
    ...(parsed.fromCall ? { fromCall: true } : {}),
    ...(parsed.moreAbove ? { moreAbove: parsed.moreAbove } : {}),
    ...(parsed.moreBelow ? { moreBelow: parsed.moreBelow } : {}),
  }
  return JSON.stringify(payload)
}

const COMPACT_COMMAND_COLS = 56

function computeApprovalAskIdentityKey(
  parsed: HerdrParsedApproval,
  scrollableOverride = false,
): string {
  const isScrollableList =
    !parsed.bare &&
    !parsed.fromCall &&
    !parsed.submit &&
    (scrollableOverride ||
      (parsed.moreAbove ?? 0) > 0 ||
      (parsed.moreBelow ?? 0) > 0)
  const questionKey = isScrollableList
    ? `scroll:${parsed.title}`
    : JSON.stringify([
        parsed.title,
        parsed.submit?.label ?? '',
        parsed.submit?.row ?? -1,
        (parsed.options ?? []).map(normalizedOptionIdentity),
      ])
  const queue = parsed.context?.queue ?? ''
  const compactCmd = (parsed.context?.command ?? '').replace(/\s+/g, '')
  const subject = compactCmd
    ? `cmd:${compactCmd}`
    : `ctx:${parsed.context?.title ?? ''}`
  return JSON.stringify([questionKey, queue, subject])
}

/**
 * Enriches a host `HerdrApprovalSnapshot` with single-source UI projection metadata
 * (`askIdentityKey`, per-option `isFreeTextPlaceholder`, and formatted command metrics)
 * so mobile and desktop clients do not duplicate approval text/row heuristics.
 */
export function enrichApprovalSnapshot(
  snapshot: HerdrApprovalSnapshot,
  options?: { scrollable?: boolean },
): HerdrApprovalSnapshot {
  const parsed = snapshot.parsed
  const nextOptions = parsed.options?.map((opt) =>
    isFreeTextPlaceholderLabel(opt.label)
      ? { ...opt, isFreeTextPlaceholder: true }
      : opt,
  )
  let nextContext = parsed.context
  if (nextContext?.command) {
    const expanded = nextContext.command.replaceAll('\t', '    ')
    const formattedCommand =
      nextContext.clipped && !nextContext.fromCall ? `⋯\n${expanded}` : expanded
    nextContext = {
      ...nextContext,
      formattedCommand,
      commandDisplayRows: countCommandDisplayRows(
        formattedCommand,
        COMPACT_COMMAND_COLS,
      ),
    }
  }
  const nextParsed: HerdrParsedApproval = {
    ...parsed,
    ...(nextOptions ? { options: nextOptions } : {}),
    ...(nextContext ? { context: nextContext } : {}),
  }
  return {
    ...snapshot,
    parsed: nextParsed,
    askIdentityKey: computeApprovalAskIdentityKey(
      nextParsed,
      options?.scrollable === true,
    ),
  }
}

const approvalScrollCache = new WeakMap<
  object,
  Map<string, HerdrApprovalSnapshot>
>()

/** Clears any cached scroll-window state for `(client, address)`. */
export function clearClientApprovalScroll(
  client: object,
  address: string,
): void {
  approvalScrollCache.get(client)?.delete(address)
}

/**
 * Merges a freshly parsed approval snapshot with any same-turn/same-pid scroll
 * window cached on `client`, recomputes `promptKey` via `encodeKey`, enriches
 * UI metadata, and updates the per-client cache.
 */
export function mergeAndEnrichClientApproval(
  client: object,
  candidate: Omit<HerdrApprovalSnapshot, 'promptKey'>,
  encodeKey: (parsed: HerdrParsedApproval) => string,
): HerdrApprovalSnapshot {
  let map = approvalScrollCache.get(client)
  if (!map) {
    map = new Map()
    approvalScrollCache.set(client, map)
  }
  const prev = map.get(candidate.address)
  const mergedResult =
    prev &&
    prev.turn === candidate.turn &&
    prev.foregroundPid === candidate.foregroundPid
      ? mergeScrolledApproval(prev.parsed, candidate.parsed)
      : null
  const parsed = mergedResult ?? candidate.parsed
  const snapshot = enrichApprovalSnapshot(
    { ...candidate, parsed, promptKey: encodeKey(parsed) },
    { scrollable: mergedResult !== null },
  )
  map.set(candidate.address, snapshot)
  return snapshot
}
