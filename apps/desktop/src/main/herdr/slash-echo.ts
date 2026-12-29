/**
 * Terminal screen-echo & dynamic `AgyPanel` tracker for non-JSONL Herdr slash commands
 * (`/cost`, `/status`, `/help`, `/usage`, `/context`, plus Antigravity `agy` local
 * bottom-panel commands `/skills`, `/mcp`, `/memory`, `/agents`, etc.).
 *
 * - Standard CLI engines: captures `terminal.read({ lines: 0 })` pre-send and diffs
 *   the screen after `2.5s` if no new JSONL turn arrived.
 * - Antigravity (`agy`): extracts `extractAgyPanel(screen)` below the input box and
 *   polls dynamically (`1.2s` interval up to `45s`) while the panel stays open,
 *   updating the synthetic echo message in place as async `/usage` or `/skills` loads
 *   and stopping immediately when the panel closes or a new turn begins.
 */

import type { Message } from '../../shared/bridge.ts'
import {
  type HerdrReadResult,
  type HerdrSnapshot,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  AGY_PANEL_INITIAL_WAIT_MS,
  AGY_PANEL_MAX_TRACK_MS,
  AGY_PANEL_POLL_INTERVAL_MS,
  buildSlashEchoMessage,
  HERDR_SLASH_ECHO_PREFIX,
  parseNonJsonlSlashCommand,
  SLASH_ECHO_WAIT_MS,
} from '../../shared/herdr-slash-echo.ts'
import { evaluateAgyPanelPollStep, extractAgyPanel } from './agy-panel.ts'
import { stripAnsi } from './ansi.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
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
  getSnapshot?: () => Pick<HerdrSnapshot, 'terminals'>
}

export type PreSendSlashEchoSnapshot = {
  command: string
  commandName: string
  beforeScreen: string
  sentAtMs: number
  engine?: string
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

function clampEchoText(text: string): string {
  if (!text) return ''
  const lines = text.split('\n')
  let truncated = false
  let limited = lines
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
  return clampEchoText(out.join('\n'))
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

  const primary = polishCapturedLines(candidate, command)
  if (primary) return primary

  const rawDiff = diffLinesFallback(beforeAll, afterAll)
  return polishCapturedLines(rawDiff, command)
}

function resolveTerminalEngineForEcho(
  client: SlashEchoScreenReader,
  address: string,
  explicitEngine?: string | null,
): string | undefined {
  const normExplicit = normalizeHerdrEngine(explicitEngine)
  if (normExplicit) return normExplicit
  const term = client
    .getSnapshot?.()
    .terminals.find((item) => item.address === address)
  if (!term) return undefined
  const detected = detectTerminalEngine(term)
  if (detected !== 'unknown' && detected !== 'shell') return detected
  return normalizeHerdrEngine(term.engine) ?? undefined
}

/** Captures a pre-send `terminal.read({ lines: 0 })` snapshot when `text` is a non-JSONL slash command. */
export async function captureSlashEchoBeforeSend(
  client: SlashEchoScreenReader,
  address: string,
  text: string,
  now: () => number = Date.now,
  engineOverride?: string | null,
): Promise<PreSendSlashEchoSnapshot | null> {
  const engine = resolveTerminalEngineForEcho(client, address, engineOverride)
  const parsed = parseNonJsonlSlashCommand(text, engine)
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
    ...(engine ? { engine } : {}),
  }
}

type StoredSlashEcho = {
  message: Message
  bindingKey: string
  afterMessageId: string | null
  command: string
  output: string
  createdAt: string
}

type PendingSlashEcho = {
  timer: ReturnType<typeof setTimeout>
  seq: number
}

type TranscriptBaseline = {
  nonEchoCount: number
  lastNonEchoId: string | null
  assistantCount: number
  lastAssistantId: string | null
  lastAssistantTextLen: number
}

function captureTranscriptBaseline(
  messages: readonly Message[],
): TranscriptBaseline {
  let nonEchoCount = 0
  let lastNonEchoId: string | null = null
  let assistantCount = 0
  let lastAssistantId: string | null = null
  let lastAssistantTextLen = 0
  for (const msg of messages) {
    if (msg.id.startsWith(HERDR_SLASH_ECHO_PREFIX)) continue
    nonEchoCount++
    lastNonEchoId = msg.id
    if (msg.role === 'assistant') {
      assistantCount++
      lastAssistantId = msg.id
      lastAssistantTextLen = msg.text.length
    }
  }
  return {
    nonEchoCount,
    lastNonEchoId,
    assistantCount,
    lastAssistantId,
    lastAssistantTextLen,
  }
}

function didTranscriptAdvance(
  baseline: TranscriptBaseline,
  current: TranscriptBaseline,
): boolean {
  return (
    current.nonEchoCount > baseline.nonEchoCount ||
    current.lastNonEchoId !== baseline.lastNonEchoId ||
    current.assistantCount > baseline.assistantCount ||
    current.lastAssistantId !== baseline.lastAssistantId ||
    current.lastAssistantTextLen > baseline.lastAssistantTextLen
  )
}

export type SlashEchoTrackerDeps = {
  readScreen: (address: string) => Promise<string | null>
  getSnapshot: (address: string) => {
    bindingKey: string
    engine?: string
    messages: readonly Message[]
  } | null
  onEchoReady: (address: string) => void
  waitMs?: number
  agyInitialWaitMs?: number
  agyPollIntervalMs?: number
  agyMaxTrackMs?: number
  now?: () => number
}

/**
 * Per-terminal screen-echo & dynamic `AgyPanel` registry owned by `HerdrTranscriptService`.
 * Guarantees clean timer teardown on unwatch/rebind/dispose and never duplicates a turn
 * once JSONL appends a real user/system/assistant response.
 */
export class HerdrSlashEchoTracker {
  private readonly waitMs: number
  private readonly agyInitialWaitMs: number
  private readonly agyPollIntervalMs: number
  private readonly agyMaxTrackMs: number
  private readonly now: () => number
  private readonly pending = new Map<string, PendingSlashEcho>()
  private readonly activeSeq = new Map<string, number>()
  private readonly echoes = new Map<string, StoredSlashEcho[]>()
  private seq = 0
  private disposed = false

  constructor(private readonly deps: SlashEchoTrackerDeps) {
    this.waitMs = Math.max(0, deps.waitMs ?? SLASH_ECHO_WAIT_MS)
    this.agyInitialWaitMs = Math.max(
      0,
      deps.agyInitialWaitMs ??
        (deps.waitMs !== undefined
          ? Math.min(deps.waitMs, AGY_PANEL_INITIAL_WAIT_MS)
          : AGY_PANEL_INITIAL_WAIT_MS),
    )
    this.agyPollIntervalMs = Math.max(
      50,
      deps.agyPollIntervalMs ?? AGY_PANEL_POLL_INTERVAL_MS,
    )
    this.agyMaxTrackMs = Math.max(
      this.agyPollIntervalMs,
      deps.agyMaxTrackMs ?? AGY_PANEL_MAX_TRACK_MS,
    )
    this.now = deps.now ?? Date.now
  }

  schedule(address: string, pre: PreSendSlashEchoSnapshot): void {
    if (this.disposed) return
    this.cancelPending(address)
    this.activeSeq.delete(address)
    const snap = this.deps.getSnapshot(address)
    if (!snap) return
    const baseline = captureTranscriptBaseline(snap.messages)
    const afterMessageId = baseline.lastNonEchoId
    const seq = ++this.seq
    this.activeSeq.set(address, seq)
    const bindingKey = snap.bindingKey
    const engine =
      normalizeHerdrEngine(pre.engine) ??
      normalizeHerdrEngine(snap.engine) ??
      undefined

    if (engine === 'agy') {
      const deadlineMs = this.now() + this.agyMaxTrackMs
      const echoId = `${HERDR_SLASH_ECHO_PREFIX}${this.now()}:${seq}:${pre.commandName}`
      this.armTimer(address, seq, this.agyInitialWaitMs, () => {
        void this.pollAgyPanel({
          address,
          seq,
          pre,
          bindingKey,
          baseline,
          afterMessageId,
          echoId,
          deadlineMs,
          seenPanel: false,
          emittedFallback: false,
        })
      })
      return
    }

    this.armTimer(address, seq, this.waitMs, () => {
      void this.finishCapture(
        address,
        seq,
        pre,
        bindingKey,
        baseline,
        afterMessageId,
      )
    })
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
    this.activeSeq.delete(address)
    this.echoes.delete(address)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
    }
    this.pending.clear()
    this.activeSeq.clear()
    this.echoes.clear()
  }

  private armTimer(
    address: string,
    seq: number,
    delayMs: number,
    fn: () => void,
  ): void {
    if (this.disposed) return
    const timer = setTimeout(() => {
      const active = this.pending.get(address)
      if (!active || active.seq !== seq) return
      this.pending.delete(address)
      fn()
    }, delayMs)
    timer.unref?.()
    this.pending.set(address, { timer, seq })
  }

  private cancelPending(address: string): void {
    const prev = this.pending.get(address)
    if (prev) {
      clearTimeout(prev.timer)
      this.pending.delete(address)
    }
  }

  private upsertEcho(
    address: string,
    bindingKey: string,
    afterMessageId: string | null,
    echoId: string,
    command: string,
    output: string,
  ): boolean {
    const prevList = (this.echoes.get(address) ?? []).filter(
      (entry) => entry.bindingKey === bindingKey,
    )
    const existingIdx = prevList.findIndex(
      (entry) => entry.message.id === echoId,
    )
    if (existingIdx >= 0) {
      const existing = prevList[existingIdx]!
      if (existing.output === output) return false
      const updated = buildSlashEchoMessage({
        id: echoId,
        sessionId: address,
        command,
        output,
        createdAt: existing.createdAt,
      })
      prevList[existingIdx] = {
        ...existing,
        output,
        message: updated,
      }
      this.echoes.set(address, prevList)
      return true
    }

    const createdAt = new Date(this.now()).toISOString()
    const message = buildSlashEchoMessage({
      id: echoId,
      sessionId: address,
      command,
      output,
      createdAt,
    })
    prevList.push({
      message,
      bindingKey,
      afterMessageId,
      command,
      output,
      createdAt,
    })
    while (prevList.length > MAX_ECHOES_PER_TERMINAL) prevList.shift()
    this.echoes.set(address, prevList)
    return true
  }

  private removeEchoById(address: string, echoId: string): boolean {
    const list = this.echoes.get(address)
    if (!list) return false
    const next = list.filter((entry) => entry.message.id !== echoId)
    if (next.length === list.length) return false
    if (next.length === 0) this.echoes.delete(address)
    else this.echoes.set(address, next)
    return true
  }

  private async pollAgyPanel(ctx: {
    address: string
    seq: number
    pre: PreSendSlashEchoSnapshot
    bindingKey: string
    baseline: TranscriptBaseline
    afterMessageId: string | null
    echoId: string
    deadlineMs: number
    seenPanel: boolean
    emittedFallback: boolean
  }): Promise<void> {
    if (this.disposed) return
    const snap = this.deps.getSnapshot(ctx.address)
    if (!snap || snap.bindingKey !== ctx.bindingKey) return
    if (
      didTranscriptAdvance(
        ctx.baseline,
        captureTranscriptBaseline(snap.messages),
      )
    ) {
      if (this.removeEchoById(ctx.address, ctx.echoId)) {
        this.deps.onEchoReady(ctx.address)
      }
      return
    }

    let screen: string | null = null
    try {
      screen = await this.deps.readScreen(ctx.address)
    } catch {
      screen = null
    }
    if (this.disposed || this.activeSeq.get(ctx.address) !== ctx.seq) return
    const postSnap = this.deps.getSnapshot(ctx.address)
    if (!postSnap || postSnap.bindingKey !== ctx.bindingKey) return
    if (
      didTranscriptAdvance(
        ctx.baseline,
        captureTranscriptBaseline(postSnap.messages),
      )
    ) {
      if (this.removeEchoById(ctx.address, ctx.echoId)) {
        this.deps.onEchoReady(ctx.address)
      }
      return
    }

    const nowMs = this.now()
    const step = evaluateAgyPanelPollStep({
      screen,
      beforeScreen: ctx.pre.beforeScreen,
      command: ctx.pre.command,
      seenPanel: ctx.seenPanel,
      emittedFallback: ctx.emittedFallback,
      elapsedMs: nowMs - ctx.pre.sentAtMs,
      fallbackWaitMs: this.waitMs,
      nowMs,
      deadlineMs: ctx.deadlineMs,
      clamp: clampEchoText,
      diffFallback: diffTerminalScreenOutput,
    })

    if (
      step.upsertOutput !== null &&
      this.upsertEcho(
        ctx.address,
        ctx.bindingKey,
        ctx.afterMessageId,
        ctx.echoId,
        ctx.pre.command,
        step.upsertOutput,
      )
    ) {
      this.deps.onEchoReady(ctx.address)
    }

    if (!step.continuePolling) return
    this.armTimer(ctx.address, ctx.seq, this.agyPollIntervalMs, () => {
      void this.pollAgyPanel({
        ...ctx,
        seenPanel: step.seenPanel,
        emittedFallback: step.emittedFallback,
      })
    })
  }

  private async finishCapture(
    address: string,
    seq: number,
    pre: PreSendSlashEchoSnapshot,
    bindingKey: string,
    baseline: TranscriptBaseline,
    afterMessageId: string | null,
  ): Promise<void> {
    if (this.disposed) return
    const snap = this.deps.getSnapshot(address)
    if (!snap || snap.bindingKey !== bindingKey) return
    if (
      didTranscriptAdvance(baseline, captureTranscriptBaseline(snap.messages))
    ) {
      return
    }

    let afterScreen: string | null = null
    try {
      afterScreen = await this.deps.readScreen(address)
    } catch {
      afterScreen = null
    }
    if (this.disposed || this.activeSeq.get(address) !== seq) return
    const postSnap = this.deps.getSnapshot(address)
    if (!postSnap || postSnap.bindingKey !== bindingKey) return
    if (
      didTranscriptAdvance(
        baseline,
        captureTranscriptBaseline(postSnap.messages),
      )
    ) {
      return
    }

    const agyPanel = afterScreen
      ? clampEchoText(extractAgyPanel(afterScreen))
      : ''
    const output =
      agyPanel ||
      (afterScreen
        ? diffTerminalScreenOutput(pre.beforeScreen, afterScreen, pre.command)
        : '')
    const echoId = `${HERDR_SLASH_ECHO_PREFIX}${this.now()}:${seq}:${pre.commandName}`
    if (
      this.upsertEcho(
        address,
        bindingKey,
        afterMessageId,
        echoId,
        pre.command,
        output,
      )
    ) {
      this.deps.onEchoReady(address)
    }
  }
}

/** Factory wiring `HerdrSlashEchoTracker` to `HerdrTranscriptService`'s cache and IO. */
export function createTranscriptSlashEchoTracker(
  deps: SlashEchoTrackerDeps,
): HerdrSlashEchoTracker {
  return new HerdrSlashEchoTracker(deps)
}
