/**
 * 2.5s terminal screen-echo fallback for non-JSONL Herdr slash commands
 * (`/cost`, `/status`, `/help`, `/usage`, `/context`).
 *
 * After retiring Tier 2 PTY prose scraping in A1, built-in CLI commands that
 * print only to the TUI never append a JSONL turn. Right before sending one,
 * we capture `terminal.read({ lines: 0 })`; if no new JSONL assistant turn
 * arrives within 2500ms, we read `terminal.read({ lines: 0 })` again, diff out
 * unchanged scrollback and CLI composer chrome, and surface a synthetic
 * command-echo notice card in the Herdr transcript stream.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrReadResult,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  buildSlashEchoMessage,
  HERDR_SLASH_ECHO_PREFIX,
  parseNonJsonlSlashCommand,
  SLASH_ECHO_WAIT_MS,
} from '../../shared/herdr-slash-echo.ts'
import { stripAnsi } from './ansi.ts'
import { projectTranscriptStateForTerminal } from './transcript-projection.ts'

export { SLASH_ECHO_WAIT_MS }

const MAX_ECHO_LINES = 80
const MAX_ECHO_CHARS = 8_000
const MAX_ECHOES_PER_TERMINAL = 8

const RULE_ONLY_RE = /^[\s─━═\-╭╮╰╯┌┐└┘├┤┬┴┼]+$/
const PROMPT_LINE_RE = /^\s*[❯›>]\s*(.*)$/
const CHROME_FOOTER_RE =
  /^(?:\?\s+for\s+shortcuts|shift\+tab\b|\bplan\s+mode\b|accept\s+edits\b|bypass\s+permissions\b|ctrl\+[a-z]\b|esc\s+to\s+(?:close|cancel|interrupt)\b|press\s+esc\b|↑\/↓\b|context\s+left\b|tokens?\s+used\b)/i
const BOX_EDGE_LINE_RE = /^\s*[│┃║]\s?(.*?)\s?[│┃║]\s*$/

export type SlashEchoScreenReader = {
  readScreen?: (terminal: string) => Promise<HerdrReadResult>
}

export type PreSendSlashEchoSnapshot = {
  command: string
  commandName: string
  beforeScreen: string
  sentAtMs: number
}

function cleanScreenLines(raw: string): string[] {
  if (!raw) return []
  const clean = stripAnsi(raw, 'screen').replace(/\r\n?/g, '\n')
  const lines = clean.split('\n').map((line) => line.trimEnd())
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop()
  return lines
}

function isTrailingComposerChrome(
  lines: readonly string[],
  index: number,
): boolean {
  const trimmed = lines[index]!.trim()
  if (!trimmed) return true
  if (RULE_ONLY_RE.test(trimmed)) return true
  if (CHROME_FOOTER_RE.test(trimmed)) return true
  const promptMatch = PROMPT_LINE_RE.exec(lines[index]!)
  if (promptMatch) {
    const rest = promptMatch[1]!.trim()
    if (
      rest === '' ||
      /^try\s+["'“]|^ask\s+|^type\s+a\s+message|^explain\s+this|^find\s+and\s+fix/i.test(
        rest,
      )
    ) {
      return true
    }
  }
  return false
}

function stripTrailingChrome(lines: readonly string[]): string[] {
  let end = lines.length
  while (end > 0 && isTrailingComposerChrome(lines, end - 1)) {
    end--
  }
  return lines.slice(0, end)
}

function unwrapUniformBox(lines: readonly string[]): string[] {
  const nonEmpty = lines.filter((line) => line.trim() !== '')
  if (nonEmpty.length < 2) return [...lines]
  const boxedCount = nonEmpty.filter((line) =>
    BOX_EDGE_LINE_RE.test(line),
  ).length
  if (boxedCount < Math.ceil(nonEmpty.length * 0.7)) return [...lines]
  return lines.map((line) => {
    const m = BOX_EDGE_LINE_RE.exec(line)
    return m ? m[1]!.trimEnd() : line
  })
}

function isEchoedCommandLine(line: string, command: string): boolean {
  const normCmd = command.trim().toLowerCase()
  if (!normCmd) return false
  const trimmed = line.trim()
  if (trimmed.toLowerCase() === normCmd) return true
  const promptMatch = PROMPT_LINE_RE.exec(trimmed)
  if (promptMatch && promptMatch[1]!.trim().toLowerCase() === normCmd) {
    return true
  }
  return false
}

function findScrollAnchorAfter(
  before: readonly string[],
  after: readonly string[],
): number {
  const maxWin = Math.min(3, before.length)
  for (let win = maxWin; win >= 1; win--) {
    for (let bStart = before.length - win; bStart >= 0; bStart--) {
      const slice = before.slice(bStart, bStart + win)
      const hasDistinctive = slice.some(
        (line) => line.trim().length >= 3 && !RULE_ONLY_RE.test(line.trim()),
      )
      if (!hasDistinctive) continue
      for (let aStart = after.length - win; aStart >= 0; aStart--) {
        let matched = true
        for (let k = 0; k < win; k++) {
          if (before[bStart + k] !== after[aStart + k]) {
            matched = false
            break
          }
        }
        if (matched) {
          const nextIdx = aStart + win
          if (nextIdx < after.length) return nextIdx
          if (bStart + win === before.length) return after.length
        }
      }
    }
  }
  return -1
}

function diffLinesFallback(
  before: readonly string[],
  after: readonly string[],
): string[] {
  let prefix = 0
  while (
    prefix < before.length &&
    prefix < after.length &&
    before[prefix] === after[prefix]
  ) {
    prefix++
  }
  let bEnd = before.length
  let aEnd = after.length
  while (
    bEnd > prefix &&
    aEnd > prefix &&
    before[bEnd - 1] === after[aEnd - 1]
  ) {
    bEnd--
    aEnd--
  }
  return after.slice(prefix, aEnd)
}

function polishCapturedLines(
  rawLines: readonly string[],
  command: string,
): string {
  const stripped = unwrapUniformBox(stripTrailingChrome(rawLines))
  const out: string[] = []
  let blankRun = 0
  let droppedCommandEcho = false

  for (const rawLine of stripped) {
    const line = rawLine.trimEnd()
    const trimmed = line.trim()
    if (!trimmed) {
      if (out.length > 0 && blankRun === 0) {
        out.push('')
        blankRun++
      }
      continue
    }
    if (RULE_ONLY_RE.test(trimmed)) continue
    if (!droppedCommandEcho && out.length === 0) {
      if (isEchoedCommandLine(line, command)) {
        droppedCommandEcho = true
        continue
      }
    }
    blankRun = 0
    out.push(line)
  }

  while (out.length > 0 && out.at(-1)!.trim() === '') out.pop()
  if (out.length === 0) return ''

  let truncated = false
  let limited = out
  if (limited.length > MAX_ECHO_LINES) {
    limited = limited.slice(0, MAX_ECHO_LINES)
    truncated = true
  }
  let joined = limited.join('\n')
  if (joined.length > MAX_ECHO_CHARS) {
    joined = joined.slice(0, MAX_ECHO_CHARS).trimEnd()
    truncated = true
  }
  return truncated ? `${joined}\n…` : joined
}

/**
 * Extracts newly printed TUI output between pre-send and post-send `terminal.read({ lines: 0 })`
 * snapshots, stripping ANSI sequences, idle composer chrome, and the echoed command line.
 */
export function diffTerminalScreenOutput(
  beforeScreen: string,
  afterScreen: string,
  command: string,
): string {
  const afterAll = cleanScreenLines(afterScreen)
  if (afterAll.length === 0) return ''
  const beforeAll = cleanScreenLines(beforeScreen)
  if (beforeAll.join('\n') === afterAll.join('\n')) return ''

  const beforeBody = stripTrailingChrome(beforeAll)
  const afterBody = stripTrailingChrome(afterAll)
  if (afterBody.length === 0) return ''

  let candidate: string[]
  if (beforeBody.length === 0) {
    candidate = afterBody
  } else {
    const anchorAfter = findScrollAnchorAfter(beforeBody, afterBody)
    if (anchorAfter >= 0) {
      candidate = afterBody.slice(anchorAfter)
    } else {
      candidate = diffLinesFallback(beforeBody, afterBody)
    }
  }

  // Fallback for full-screen overlays (e.g. Claude /status or /help modal) where
  // bottom chrome stripping may differ between views.
  const primary = polishCapturedLines(candidate, command)
  if (primary) return primary

  const rawDiff = diffLinesFallback(beforeAll, afterAll)
  return polishCapturedLines(rawDiff, command)
}

/** Captures a pre-send `terminal.read({ lines: 0 })` snapshot when `text` is a non-JSONL slash command. */
export async function captureSlashEchoBeforeSend(
  client: SlashEchoScreenReader,
  address: string,
  text: string,
  now: () => number = Date.now,
): Promise<PreSendSlashEchoSnapshot | null> {
  const parsed = parseNonJsonlSlashCommand(text)
  if (!parsed || typeof client.readScreen !== 'function') return null
  let beforeScreen = ''
  try {
    const snap = await client.readScreen(address)
    beforeScreen = snap.text
  } catch {
    beforeScreen = ''
  }
  return {
    command: parsed.command,
    commandName: parsed.name,
    beforeScreen,
    sentAtMs: now(),
  }
}

type StoredSlashEcho = {
  message: Message
  bindingKey: string
  afterMessageId: string | null
}

type PendingSlashEcho = {
  timer: ReturnType<typeof setTimeout>
  seq: number
}

function countAssistantTurns(messages: readonly Message[]): {
  count: number
  lastId: string | null
  lastTextLen: number
} {
  let count = 0
  let lastId: string | null = null
  let lastTextLen = 0
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      count++
      lastId = msg.id
      lastTextLen = msg.text.length
    }
  }
  return { count, lastId, lastTextLen }
}

export type SlashEchoTrackerDeps = {
  readScreen: (address: string) => Promise<string | null>
  getSnapshot: (address: string) => {
    bindingKey: string
    messages: readonly Message[]
  } | null
  onEchoReady: (address: string) => void
  waitMs?: number
  now?: () => number
}

/**
 * Per-terminal `2.5s` timer & synthetic message registry owned by `HerdrTranscriptService`.
 * Guarantees clean timer teardown on unwatch/rebind/dispose and never duplicates a turn
 * once JSONL appends a real assistant response.
 */
export class HerdrSlashEchoTracker {
  private readonly waitMs: number
  private readonly now: () => number
  private readonly pending = new Map<string, PendingSlashEcho>()
  private readonly echoes = new Map<string, StoredSlashEcho[]>()
  private seq = 0
  private disposed = false

  constructor(private readonly deps: SlashEchoTrackerDeps) {
    this.waitMs = Math.max(0, deps.waitMs ?? SLASH_ECHO_WAIT_MS)
    this.now = deps.now ?? Date.now
  }

  schedule(address: string, pre: PreSendSlashEchoSnapshot): void {
    if (this.disposed) return
    this.cancelPending(address)
    const snap = this.deps.getSnapshot(address)
    if (!snap) return
    const baseline = countAssistantTurns(snap.messages)
    const afterMessageId =
      [...snap.messages]
        .reverse()
        .find((m) => !m.id.startsWith(HERDR_SLASH_ECHO_PREFIX))?.id ?? null
    const seq = ++this.seq
    const bindingKey = snap.bindingKey
    const timer = setTimeout(() => {
      const active = this.pending.get(address)
      if (!active || active.seq !== seq) return
      this.pending.delete(address)
      void this.finishCapture(
        address,
        seq,
        pre,
        bindingKey,
        baseline,
        afterMessageId,
      )
    }, this.waitMs)
    timer.unref?.()
    this.pending.set(address, { timer, seq })
  }

  /** Merges active synthetic echo notices for `bindingKey` at their original chronological position. */
  mergeMessages(
    address: string,
    bindingKey: string,
    messages: readonly Message[],
  ): Message[] {
    const list = this.echoes.get(address)
    if (!list || list.length === 0) return [...messages]
    const matching = list.filter((entry) => entry.bindingKey === bindingKey)
    if (matching.length === 0) {
      this.echoes.delete(address)
      return [...messages]
    }
    const out = [...messages]
    for (const entry of matching) {
      let insertAt = out.length
      if (entry.afterMessageId) {
        const idx = out.findIndex((m) => m.id === entry.afterMessageId)
        if (idx >= 0) {
          insertAt = idx + 1
          while (
            insertAt < out.length &&
            out[insertAt]!.id.startsWith(HERDR_SLASH_ECHO_PREFIX)
          ) {
            insertAt++
          }
        }
      }
      out.splice(insertAt, 0, entry.message)
    }
    return out
  }

  /** Applies active synthetic echo notices to a transcript state and rebuilds canonical turns. */
  applyToState(
    address: string,
    bindingKey: string,
    state: HerdrTranscriptState<Message>,
    workspaceCwd?: string,
  ): HerdrTranscriptState<Message> {
    const list = this.echoes.get(address)
    if (!list || list.length === 0) return state
    const merged = this.mergeMessages(address, bindingKey, state.messages)
    if (merged.length === state.messages.length) return state
    return projectTranscriptStateForTerminal(
      {
        ...state,
        messages: merged,
      },
      workspaceCwd ? { cwd: workspaceCwd } : undefined,
    )
  }

  clearTerminal(address: string): void {
    this.cancelPending(address)
    this.echoes.delete(address)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
    }
    this.pending.clear()
    this.echoes.clear()
  }

  private cancelPending(address: string): void {
    const prev = this.pending.get(address)
    if (prev) {
      clearTimeout(prev.timer)
      this.pending.delete(address)
    }
  }

  private async finishCapture(
    address: string,
    seq: number,
    pre: PreSendSlashEchoSnapshot,
    bindingKey: string,
    baseline: { count: number; lastId: string | null; lastTextLen: number },
    afterMessageId: string | null,
  ): Promise<void> {
    if (this.disposed) return
    const snap = this.deps.getSnapshot(address)
    if (!snap || snap.bindingKey !== bindingKey) return
    const current = countAssistantTurns(snap.messages)
    const assistantArrived =
      current.count > baseline.count ||
      current.lastId !== baseline.lastId ||
      current.lastTextLen > baseline.lastTextLen
    if (assistantArrived) return

    let afterScreen: string | null = null
    try {
      afterScreen = await this.deps.readScreen(address)
    } catch {
      afterScreen = null
    }
    if (this.disposed) return
    const postSnap = this.deps.getSnapshot(address)
    if (!postSnap || postSnap.bindingKey !== bindingKey) return
    const postCurrent = countAssistantTurns(postSnap.messages)
    if (
      postCurrent.count > baseline.count ||
      postCurrent.lastId !== baseline.lastId ||
      postCurrent.lastTextLen > baseline.lastTextLen
    ) {
      return
    }

    const output = afterScreen
      ? diffTerminalScreenOutput(pre.beforeScreen, afterScreen, pre.command)
      : ''
    const ts = this.now()
    const message = buildSlashEchoMessage({
      id: `${HERDR_SLASH_ECHO_PREFIX}${ts}:${seq}:${pre.commandName}`,
      sessionId: address,
      command: pre.command,
      output,
      createdAt: new Date(ts).toISOString(),
    })

    const prevList = (this.echoes.get(address) ?? []).filter(
      (entry) => entry.bindingKey === bindingKey,
    )
    prevList.push({ message, bindingKey, afterMessageId })
    while (prevList.length > MAX_ECHOES_PER_TERMINAL) prevList.shift()
    this.echoes.set(address, prevList)
    this.deps.onEchoReady(address)
  }
}

/** Factory wiring `HerdrSlashEchoTracker` to `HerdrTranscriptService`'s cache and IO. */
export function createTranscriptSlashEchoTracker(
  deps: SlashEchoTrackerDeps,
): HerdrSlashEchoTracker {
  return new HerdrSlashEchoTracker(deps)
}
