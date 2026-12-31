/**
 * Terminal screen-echo & dynamic `AgyPanel` tracker for non-JSONL Herdr slash commands,
 * reusing the single authoritative `PreparedScreen` AST for screen cleaning and diffing.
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
import { detectTerminalEngine } from './parsers/normalize.ts'
import { prepareScreen } from './screen-state/prepared.ts'
import { projectTranscriptStateForTerminal } from './transcript-projection.ts'

export { SLASH_ECHO_WAIT_MS }

const RULE_ONLY_RE = /^[\s─━═\-╭╮╰╯┌┐└┘├┤┬┴┼]+$/
const PROMPT_LINE_RE = /^\s*[❯›>]\s*(.*)$/
const PROMPT_PLACEHOLDER_RE =
  /^try\s+["'“]|^ask\s+|^type\s+a\s+message|^explain\s+this|^find\s+and\s+fix/i
const CHROME_FOOTER_RE =
  /^(?:\?\s+for\s+shortcuts|shift\+tab\b|\bplan\s+mode\b|accept\s+edits\b|bypass\s+permissions\b|ctrl\+[a-z]\b|esc\s+to\s+(?:close|cancel|interrupt)\b|press\s+esc\b|↑\/↓\b|context\s+left\b|tokens?\s+used\b)/i
const BOX_EDGE_RE = /^\s*[│┃║]\s?(.*?)\s?[│┃║]\s*$/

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

function isChrome(line: string): boolean {
  const t = line.trim()
  if (!t || RULE_ONLY_RE.test(t) || CHROME_FOOTER_RE.test(t)) return true
  const rest = PROMPT_LINE_RE.exec(line)?.[1]?.trim()
  return rest !== undefined && (rest === '' || PROMPT_PLACEHOLDER_RE.test(rest))
}

function stripChrome(lines: readonly string[]): readonly string[] {
  let end = lines.length
  while (end > 0 && isChrome(lines[end - 1]!)) end--
  return end === lines.length ? lines : lines.slice(0, end)
}

function findScrollAnchorAfter(
  before: readonly string[],
  after: readonly string[],
): number {
  for (let win = Math.min(3, before.length); win >= 1; win--) {
    for (let b = before.length - win; b >= 0; b--) {
      if (
        !before
          .slice(b, b + win)
          .some((l) => l.trim().length >= 3 && !RULE_ONLY_RE.test(l.trim()))
      )
        continue
      for (let a = after.length - win; a >= 0; a--) {
        let ok = true
        for (let k = 0; k < win && ok; k++) ok = before[b + k] === after[a + k]
        if (ok && (a + win < after.length || b + win === before.length))
          return Math.min(a + win, after.length)
      }
    }
  }
  return -1
}

function diffLinesFallback(
  before: readonly string[],
  after: readonly string[],
): readonly string[] {
  let lo = 0
  while (lo < before.length && lo < after.length && before[lo] === after[lo])
    lo++
  let [bHi, aHi] = [before.length, after.length]
  while (bHi > lo && aHi > lo && before[bHi - 1] === after[aHi - 1]) {
    bHi--
    aHi--
  }
  return after.slice(lo, aHi)
}

function clampEchoText(text: string): string {
  if (!text) return ''
  const lines = text.split('\n')
  let cut = lines.length > 80
  let joined = (cut ? lines.slice(0, 80) : lines).join('\n')
  if (joined.length > 8_000) {
    joined = joined.slice(0, 8_000).trimEnd()
    cut = true
  }
  return cut ? `${joined}\n…` : joined
}

function polishLines(rawLines: readonly string[], command: string): string {
  const body = stripChrome(rawLines)
  const nonEmpty = body.filter((l) => l.trim()).length
  const lines =
    nonEmpty >= 2 &&
    body.filter((l) => BOX_EDGE_RE.test(l)).length >= Math.ceil(nonEmpty * 0.7)
      ? body.map((l) => BOX_EDGE_RE.exec(l)?.[1]?.trimEnd() ?? l)
      : body

  const normCmd = command.trim().toLowerCase()
  const out: string[] = []
  let blankRun = 0
  let droppedEcho = false
  for (const raw of lines) {
    const line = raw.trimEnd()
    const t = line.trim()
    if (!t) {
      if (out.length > 0 && blankRun++ === 0) out.push('')
      continue
    }
    if (RULE_ONLY_RE.test(t)) continue
    if (
      !droppedEcho &&
      out.length === 0 &&
      normCmd &&
      (t.toLowerCase() === normCmd ||
        PROMPT_LINE_RE.exec(t)?.[1]?.trim().toLowerCase() === normCmd)
    ) {
      droppedEcho = true
      continue
    }
    blankRun = 0
    out.push(line)
  }
  while (out.at(-1)?.trim() === '') out.pop()
  return out.length === 0 ? '' : clampEchoText(out.join('\n'))
}

export function diffTerminalScreenOutput(
  beforeScreen: string,
  afterScreen: string,
  command: string,
): string {
  const afterAll = prepareScreen(afterScreen).trimmedCleanRows
  if (afterAll.length === 0) return ''
  const beforeAll = prepareScreen(beforeScreen).trimmedCleanRows
  if (
    beforeAll.length === afterAll.length &&
    beforeAll.every((l, i) => l === afterAll[i])
  )
    return ''
  const [beforeBody, afterBody] = [
    stripChrome(beforeAll),
    stripChrome(afterAll),
  ]
  if (afterBody.length === 0) return ''
  const anchor =
    beforeBody.length > 0 ? findScrollAnchorAfter(beforeBody, afterBody) : -1
  const candidate =
    beforeBody.length === 0
      ? afterBody
      : anchor >= 0
        ? afterBody.slice(anchor)
        : diffLinesFallback(beforeBody, afterBody)
  return (
    polishLines(candidate, command) ||
    polishLines(diffLinesFallback(beforeAll, afterAll), command)
  )
}

export async function captureSlashEchoBeforeSend(
  client: SlashEchoScreenReader,
  address: string,
  text: string,
  now: () => number = Date.now,
  engineOverride?: string | null,
): Promise<PreSendSlashEchoSnapshot | null> {
  const term = client
    .getSnapshot?.()
    .terminals.find((item) => item.address === address)
  const detected = term ? detectTerminalEngine(term) : 'unknown'
  const engine =
    normalizeHerdrEngine(engineOverride) ??
    (detected !== 'unknown' && detected !== 'shell'
      ? detected
      : (normalizeHerdrEngine(term?.engine) ?? undefined))
  const parsed = parseNonJsonlSlashCommand(text, engine)
  if (!parsed || typeof client.readScreen !== 'function') return null
  const beforeScreen = await client.readScreen(address).then(
    (r) => r.text,
    () => '',
  )
  return {
    command: parsed.command,
    commandName: parsed.name,
    beforeScreen,
    sentAtMs: now(),
    ...(engine ? { engine } : {}),
  }
}

type StoredEcho = {
  message: Message
  bindingKey: string
  afterMessageId: string | null
  output: string
  createdAt: string
}
type Baseline = readonly [number, string | null, number, string | null, number]

function baselineOf(messages: readonly Message[]): Baseline {
  let n = 0
  let lastId: string | null = null
  let asst = 0
  let lastAsst: string | null = null
  let lastLen = 0
  for (const m of messages) {
    if (m.id.startsWith(HERDR_SLASH_ECHO_PREFIX)) continue
    n++
    lastId = m.id
    if (m.role === 'assistant') {
      asst++
      lastAsst = m.id
      lastLen = m.text.length
    }
  }
  return [n, lastId, asst, lastAsst, lastLen]
}

const advanced = (a: Baseline, b: Baseline) =>
  b[0] > a[0] || b[1] !== a[1] || b[2] > a[2] || b[3] !== a[3] || b[4] > a[4]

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

export class HerdrSlashEchoTracker {
  private readonly waitMs: number
  private readonly agyInitMs: number
  private readonly agyPollMs: number
  private readonly agyMaxMs: number
  private readonly now: () => number
  private readonly pending = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; seq: number }
  >()
  private readonly activeSeq = new Map<string, number>()
  private readonly echoes = new Map<string, StoredEcho[]>()
  private seq = 0
  private disposed = false

  constructor(private readonly deps: SlashEchoTrackerDeps) {
    this.waitMs = Math.max(0, deps.waitMs ?? SLASH_ECHO_WAIT_MS)
    this.agyInitMs = Math.max(
      0,
      deps.agyInitialWaitMs ??
        (deps.waitMs !== undefined
          ? Math.min(deps.waitMs, AGY_PANEL_INITIAL_WAIT_MS)
          : AGY_PANEL_INITIAL_WAIT_MS),
    )
    this.agyPollMs = Math.max(
      50,
      deps.agyPollIntervalMs ?? AGY_PANEL_POLL_INTERVAL_MS,
    )
    this.agyMaxMs = Math.max(
      this.agyPollMs,
      deps.agyMaxTrackMs ?? AGY_PANEL_MAX_TRACK_MS,
    )
    this.now = deps.now ?? Date.now
  }

  schedule(address: string, pre: PreSendSlashEchoSnapshot): void {
    if (this.disposed) return
    const prev = this.pending.get(address)
    if (prev) clearTimeout(prev.timer)
    this.pending.delete(address)
    this.activeSeq.delete(address)
    const snap = this.deps.getSnapshot(address)
    if (!snap) return
    const base = baselineOf(snap.messages)
    const seq = ++this.seq
    this.activeSeq.set(address, seq)
    const isAgy =
      (normalizeHerdrEngine(pre.engine) ??
        normalizeHerdrEngine(snap.engine)) === 'agy'
    const echoId = `${HERDR_SLASH_ECHO_PREFIX}${this.now()}:${seq}:${pre.commandName}`
    this.arm(address, seq, isAgy ? this.agyInitMs : this.waitMs, () => {
      void this.runCapture({
        address,
        seq,
        pre,
        bindingKey: snap.bindingKey,
        base,
        echoId,
        isAgy,
        deadlineMs: this.now() + this.agyMaxMs,
        seenPanel: false,
        emittedFallback: false,
      })
    })
  }

  mergeMessages(
    address: string,
    bindingKey: string,
    messages: readonly Message[],
  ): Message[] {
    const list = this.echoes.get(address)
    if (!list?.length) return [...messages]
    const matching = list.filter((e) => e.bindingKey === bindingKey)
    if (matching.length === 0) {
      this.echoes.delete(address)
      return [...messages]
    }
    const out = [...messages]
    for (const e of matching) {
      const idx = e.afterMessageId
        ? out.findIndex((m) => m.id === e.afterMessageId)
        : -1
      let at = idx >= 0 ? idx + 1 : out.length
      if (idx >= 0) {
        while (
          at < out.length &&
          out[at]!.id.startsWith(HERDR_SLASH_ECHO_PREFIX)
        )
          at++
      }
      out.splice(at, 0, e.message)
    }
    return out
  }

  applyToState(
    address: string,
    bindingKey: string,
    state: HerdrTranscriptState<Message>,
    workspaceCwd?: string,
  ): HerdrTranscriptState<Message> {
    if (!this.echoes.get(address)?.length) return state
    const merged = this.mergeMessages(address, bindingKey, state.messages)
    return merged.length === state.messages.length
      ? state
      : projectTranscriptStateForTerminal(
          { ...state, messages: merged },
          workspaceCwd ? { cwd: workspaceCwd } : undefined,
        )
  }

  clearTerminal(address: string): void {
    const prev = this.pending.get(address)
    if (prev) clearTimeout(prev.timer)
    this.pending.delete(address)
    this.activeSeq.delete(address)
    this.echoes.delete(address)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const p of this.pending.values()) clearTimeout(p.timer)
    this.pending.clear()
    this.activeSeq.clear()
    this.echoes.clear()
  }

  private arm(
    address: string,
    seq: number,
    delayMs: number,
    fn: () => void,
  ): void {
    if (this.disposed) return
    const timer = setTimeout(() => {
      if (this.pending.get(address)?.seq !== seq) return
      this.pending.delete(address)
      fn()
    }, delayMs)
    timer.unref?.()
    this.pending.set(address, { timer, seq })
  }

  private upsert(
    address: string,
    bindingKey: string,
    afterMessageId: string | null,
    id: string,
    command: string,
    output: string,
  ): void {
    const list = (this.echoes.get(address) ?? []).filter(
      (e) => e.bindingKey === bindingKey,
    )
    const idx = list.findIndex((e) => e.message.id === id)
    if (idx >= 0 && list[idx]!.output === output) return
    const createdAt =
      idx >= 0 ? list[idx]!.createdAt : new Date(this.now()).toISOString()
    const entry: StoredEcho = {
      message: buildSlashEchoMessage({
        id,
        sessionId: address,
        command,
        output,
        createdAt,
      }),
      bindingKey,
      afterMessageId: idx >= 0 ? list[idx]!.afterMessageId : afterMessageId,
      output,
      createdAt,
    }
    if (idx >= 0) list[idx] = entry
    else {
      list.push(entry)
      while (list.length > 8) list.shift()
    }
    this.echoes.set(address, list)
    this.deps.onEchoReady(address)
  }

  private async runCapture(ctx: {
    address: string
    seq: number
    pre: PreSendSlashEchoSnapshot
    bindingKey: string
    base: Baseline
    echoId: string
    isAgy: boolean
    deadlineMs: number
    seenPanel: boolean
    emittedFallback: boolean
  }): Promise<void> {
    const stillValid = (): boolean => {
      if (this.disposed) return false
      const snap = this.deps.getSnapshot(ctx.address)
      if (!snap || snap.bindingKey !== ctx.bindingKey) return false
      if (!advanced(ctx.base, baselineOf(snap.messages))) return true
      if (ctx.isAgy) {
        const list = this.echoes.get(ctx.address)
        const next = list?.filter((e) => e.message.id !== ctx.echoId)
        if (list && next && next.length !== list.length) {
          if (next.length === 0) this.echoes.delete(ctx.address)
          else this.echoes.set(ctx.address, next)
          this.deps.onEchoReady(ctx.address)
        }
      }
      return false
    }
    if (!stillValid()) return
    const screen = await this.deps.readScreen(ctx.address).catch(() => null)
    if (this.activeSeq.get(ctx.address) !== ctx.seq || !stillValid()) return

    if (!ctx.isAgy) {
      const out = screen
        ? clampEchoText(extractAgyPanel(screen)) ||
          diffTerminalScreenOutput(
            ctx.pre.beforeScreen,
            screen,
            ctx.pre.command,
          )
        : ''
      this.upsert(
        ctx.address,
        ctx.bindingKey,
        ctx.base[1],
        ctx.echoId,
        ctx.pre.command,
        out,
      )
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
    if (step.upsertOutput !== null)
      this.upsert(
        ctx.address,
        ctx.bindingKey,
        ctx.base[1],
        ctx.echoId,
        ctx.pre.command,
        step.upsertOutput,
      )
    if (step.continuePolling) {
      this.arm(ctx.address, ctx.seq, this.agyPollMs, () => {
        void this.runCapture({
          ...ctx,
          seenPanel: step.seenPanel,
          emittedFallback: step.emittedFallback,
        })
      })
    }
  }
}

export const createTranscriptSlashEchoTracker = (
  deps: SlashEchoTrackerDeps,
): HerdrSlashEchoTracker => new HerdrSlashEchoTracker(deps)
