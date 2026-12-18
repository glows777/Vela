/**
 * Layer 1 bounded live PTY preview controller for watched `working` Herdr terminals.
 *
 * Drives persistent `observe: true` `@xterm/headless` PTY streams when `client.attach` is
 * available (zero RPC round-trips per frame, ~50ms dirty extraction, native SGR styling for
 * `pi` and `agy`), with graceful fallback to single-flight `readScreen` polling when `attach`
 * is unavailable or fails persistently. Includes a brief null-frame grace hold window so
 * transient TUI redraws never white-flash already-streamed prose.
 */

import type { Message } from '../../shared/bridge.ts'
import {
  type HerdrLivePreview,
  type HerdrLivePreviewPhase,
  type HerdrTerminal,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import {
  extractHerdrLivePreview,
  type LivePreviewSnapshot,
  previewMatchesCommittedMessage,
  supportsLivePreviewEngine,
} from './live-preview-screen.ts'
import {
  HerdrLivePreviewStream,
  type LivePreviewStreamFrame,
} from './live-preview-stream.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'

export type { HerdrLivePreviewPhase }
export type HerdrLivePreviewUpdate = HerdrLivePreview

const DEFAULT_NULL_HOLD_MS = 900

export type LivePreviewTerminalContext = {
  address: string
  engine: string | null
  machine: string | null
  state: string
  statusState: string | null
  turn: number
  watched: boolean
  bound: boolean
  awaitingReply: boolean
  totalLines: number
  lastMessageId: string | null
  lastUserPrompt?: string | null
  lastAssistantText?: string | null
  /** True when awaiting post-tool continuation (the turn's user prompt may have scrolled off). */
  afterToolStep?: boolean
}

export type HerdrLivePreviewPollerOptions = {
  readScreen?: (address: string) => Promise<{ text: string; complete: boolean }>
  /** Optional ANSI-styled screen reader used for fallback `pi` polling when `attach` is absent. */
  readStyledScreen?: (
    address: string,
  ) => Promise<{ text: string; complete: boolean }>
  /** Optional persistent `observe: true` attach transport backed by `@xterm/headless`. */
  attach?: HerdrClient['attach']
  findTerminal?: (address: string) => HerdrTerminal | undefined
  isStopped?: () => boolean
  getContext: (address: string) => LivePreviewTerminalContext | null
  onPreview: (update: HerdrLivePreviewUpdate) => void
  onSettlingRefresh?: (address: string) => void
  pollIntervalMs?: number
  styledPollIntervalMs?: number
  streamExtractIntervalMs?: number
  streamReconnectBaseMs?: number
  nullHoldMs?: number
  maxBackoffMs?: number
  localSettlingTtlMs?: number
  remoteSettlingTtlMs?: number
  blockedSettlingTtlMs?: number
  now?: () => number
}

type PollEntry = {
  gen: number
  timer?: ReturnType<typeof setTimeout>
  settling?: ReturnType<typeof setTimeout>
  nullGraceTimer?: ReturnType<typeof setTimeout>
  snapshot: LivePreviewSnapshot | null
  text: string | null
  thinking: string | null
  phase: HerdrLivePreviewPhase | null
  baseTotalLines: number
  baseLastMessageId: string | null
  turn: number
  engine: string
  errors: number
  nulls: number
  firstNullAt: number | null
}

function hasLiveContent(e: PollEntry): boolean {
  return e.text !== null || e.thinking !== null
}

export class HerdrLivePreviewPoller {
  private readonly entries = new Map<string, PollEntry>()
  private readonly inFlightAddresses = new Set<string>()
  private readonly streamFallbackAddresses = new Set<string>()
  private readonly stream?: HerdrLivePreviewStream
  private paused = false
  private disposed = false

  constructor(private readonly opts: HerdrLivePreviewPollerOptions) {
    if (opts.attach && opts.findTerminal) {
      this.stream = new HerdrLivePreviewStream({
        attach: opts.attach,
        findTerminal: opts.findTerminal,
        isStopped: () =>
          this.disposed || this.paused || Boolean(opts.isStopped?.()),
        onFrame: (address, frame) => this.handleStreamFrame(address, frame),
        onFallback: (address) => {
          if (this.disposed || this.paused) return
          this.streamFallbackAddresses.add(address)
          this.sync(address)
        },
        extractIntervalMs: opts.streamExtractIntervalMs,
        reconnectBaseMs: opts.streamReconnectBaseMs,
        now: opts.now,
      })
    }
  }

  get activeCount(): number {
    return this.entries.size
  }

  get activeStreamCount(): number {
    return this.stream?.activeCount ?? 0
  }

  getPreview(address: string): HerdrLivePreviewUpdate | null {
    const e = this.entries.get(address)
    if (!e || !hasLiveContent(e) || !e.phase) return null
    return this.makeUpdate(address, e, e.text, e.thinking, e.phase)
  }

  sync(address: string): void {
    if (this.disposed || this.paused) return
    const ctx = this.opts.getContext(address)
    if (!ctx?.watched || ctx.state !== 'live') {
      this.clear(address)
      return
    }

    if (this.canTrack(ctx)) {
      const e = this.getOrCreate(ctx)
      if (e.turn !== ctx.turn || e.engine !== ctx.engine) {
        const had = hasLiveContent(e)
        e.gen++
        this.clearTimers(e)
        this.stream?.close(address)
        this.streamFallbackAddresses.delete(address)
        Object.assign(e, {
          snapshot: null,
          errors: 0,
          nulls: 0,
          firstNullAt: null,
          turn: ctx.turn,
          engine: ctx.engine!,
          baseTotalLines: ctx.totalLines,
          baseLastMessageId: ctx.lastMessageId,
        })
        if (had) this.emitClear(address, e)
      } else if (e.settling) {
        clearTimeout(e.settling)
        e.settling = undefined
      }
      if (
        e.snapshot?.text &&
        previewMatchesCommittedMessage(e.snapshot.text, ctx.lastAssistantText)
      ) {
        this.clear(address)
        return
      }
      const normEngine = normalizeHerdrEngine(ctx.engine)!
      if (this.canUseStream(address, normEngine)) {
        if (e.timer) {
          clearTimeout(e.timer)
          e.timer = undefined
        }
        if (this.stream!.ensureAttached(address, normEngine)) {
          return
        }
      }
      if (
        this.canPollFallback(normEngine) &&
        !this.inFlightAddresses.has(address) &&
        !e.timer
      ) {
        this.schedule(address, e, this.pollDelayFor(ctx.engine))
      }
      return
    }

    const e = this.entries.get(address)
    if (!e) {
      this.stream?.close(address)
      return
    }
    this.stream?.close(address)
    if (e.timer) clearTimeout(e.timer)
    e.timer = undefined
    this.clearNullGraceTimer(e)
    e.gen++
    const done =
      (e.text !== null &&
        previewMatchesCommittedMessage(e.text, ctx.lastAssistantText)) ||
      (!ctx.awaitingReply &&
        (ctx.totalLines > e.baseTotalLines ||
          ctx.lastMessageId !== e.baseLastMessageId))
    const ttl = this.settlingTtl(ctx)
    if (
      !hasLiveContent(e) ||
      !ctx.bound ||
      !supportsLivePreviewEngine(ctx.engine) ||
      done ||
      ttl <= 0
    ) {
      this.clear(address)
      return
    }
    if (e.phase !== 'settling') {
      e.phase = 'settling'
      this.opts.onPreview(
        this.makeUpdate(address, e, e.text, e.thinking, 'settling'),
      )
      this.opts.onSettlingRefresh?.(address)
    }
    if (!e.settling) {
      e.settling = setTimeout(() => {
        if (this.entries.get(address) === e) this.clear(address)
      }, ttl)
      e.settling.unref?.()
    }
  }

  notifyTranscriptCommitted(
    address: string,
    state: {
      totalLines: number
      lastMessageId: string | null
      awaitingReply: boolean
      lastAssistantText?: string | null
    },
  ): void {
    const e = this.entries.get(address)
    if (e && hasLiveContent(e)) {
      const committed =
        !state.awaitingReply ||
        (state.lastMessageId !== null &&
          state.lastMessageId !== e.baseLastMessageId) ||
        (e.text !== null &&
          previewMatchesCommittedMessage(e.text, state.lastAssistantText)) ||
        (e.phase === 'settling' && state.totalLines > e.baseTotalLines)
      if (committed) this.clear(address)
    }
    if (!this.disposed && !this.paused) this.sync(address)
  }

  unwatch(address: string): void {
    this.streamFallbackAddresses.delete(address)
    this.clear(address)
  }

  clear(address: string): void {
    this.stream?.close(address)
    const e = this.entries.get(address)
    if (!e) return
    e.gen++
    this.clearTimers(e)
    this.entries.delete(address)
    if (!this.disposed && hasLiveContent(e)) this.emitClear(address, e)
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    if (paused) {
      this.stream?.closeAll()
      for (const address of [...this.entries.keys()]) this.clear(address)
    }
  }

  dispose(): void {
    this.disposed = true
    this.stream?.dispose()
    for (const e of this.entries.values()) {
      e.gen++
      this.clearTimers(e)
    }
    this.entries.clear()
    this.streamFallbackAddresses.clear()
  }

  private get pollMs() {
    return Math.max(10, this.opts.pollIntervalMs ?? 220)
  }

  private get nullHoldMs() {
    return Math.max(0, this.opts.nullHoldMs ?? DEFAULT_NULL_HOLD_MS)
  }

  private pollDelayFor(engine: string | null | undefined): number {
    if (normalizeHerdrEngine(engine) === 'pi') {
      return Math.max(
        10,
        this.opts.styledPollIntervalMs ?? Math.max(this.pollMs, 320),
      )
    }
    return this.pollMs
  }

  private settlingTtl(ctx: LivePreviewTerminalContext): number {
    if (ctx.statusState === 'blocked')
      return Math.max(0, this.opts.blockedSettlingTtlMs ?? 800)
    return Math.max(
      0,
      ctx.machine !== null
        ? (this.opts.remoteSettlingTtlMs ?? 2500)
        : (this.opts.localSettlingTtlMs ?? 1200),
    )
  }

  private canUseStream(address: string, normEngine: string): boolean {
    return (
      Boolean(this.stream) &&
      supportsLivePreviewEngine(normEngine) &&
      !this.streamFallbackAddresses.has(address)
    )
  }

  private canPollFallback(normEngine: string): boolean {
    if (normEngine === 'pi')
      return typeof this.opts.readStyledScreen === 'function'
    return typeof this.opts.readScreen === 'function'
  }

  private canTrack(ctx: LivePreviewTerminalContext): boolean {
    if (
      !ctx.watched ||
      ctx.state !== 'live' ||
      ctx.statusState !== 'working' ||
      !ctx.bound ||
      !ctx.awaitingReply ||
      !supportsLivePreviewEngine(ctx.engine)
    ) {
      return false
    }
    const norm = normalizeHerdrEngine(ctx.engine)!
    return this.canUseStream(ctx.address, norm) || this.canPollFallback(norm)
  }

  private getOrCreate(ctx: LivePreviewTerminalContext): PollEntry {
    let e = this.entries.get(ctx.address)
    if (!e) {
      e = {
        gen: 0,
        snapshot: null,
        text: null,
        thinking: null,
        phase: null,
        baseTotalLines: ctx.totalLines,
        baseLastMessageId: ctx.lastMessageId,
        turn: ctx.turn,
        engine: ctx.engine!,
        errors: 0,
        nulls: 0,
        firstNullAt: null,
      }
      this.entries.set(ctx.address, e)
    }
    return e
  }

  private handleStreamFrame(
    address: string,
    frame: LivePreviewStreamFrame,
  ): void {
    if (this.disposed || this.paused) return
    const e = this.entries.get(address)
    if (!e) {
      this.stream?.close(address)
      return
    }
    const ctx = this.opts.getContext(address)
    if (
      !ctx ||
      !this.canTrack(ctx) ||
      e.turn !== ctx.turn ||
      e.engine !== ctx.engine
    ) {
      this.sync(address)
      return
    }
    this.applyScreenSnapshot(address, e, ctx, frame.text, frame.isAltBuffer)
  }

  private applyScreenSnapshot(
    address: string,
    e: PollEntry,
    ctx: LivePreviewTerminalContext,
    screen: string,
    isAltBuffer?: boolean,
  ): void {
    const next = extractHerdrLivePreview(ctx.engine, screen, e.snapshot, {
      lastUserPrompt: ctx.lastUserPrompt,
      afterToolStep: ctx.afterToolStep,
      isAltBuffer,
    })
    if (next) {
      e.nulls = 0
      e.firstNullAt = null
      this.clearNullGraceTimer(e)
      if (
        next.text &&
        previewMatchesCommittedMessage(next.text, ctx.lastAssistantText)
      ) {
        this.clear(address)
        return
      }
      e.snapshot = next
      const nextThinking = next.thinking ?? null
      if (
        next.text !== e.text ||
        nextThinking !== e.thinking ||
        e.phase !== 'streaming'
      ) {
        e.text = next.text
        e.thinking = nextThinking
        e.phase = 'streaming'
        e.baseTotalLines = ctx.totalLines
        e.baseLastMessageId = ctx.lastMessageId
        e.turn = ctx.turn
        this.opts.onPreview(
          this.makeUpdate(address, e, next.text, nextThinking, 'streaming'),
        )
      }
      return
    }

    if (!hasLiveContent(e)) return
    const now = (this.opts.now ?? Date.now)()
    e.nulls++
    e.firstNullAt ??= now
    const holdMs = this.nullHoldMs
    const elapsed = now - e.firstNullAt
    if (e.nulls >= 2 && elapsed >= holdMs) {
      this.clearNullGraceTimer(e)
      e.snapshot = null
      e.nulls = 0
      e.firstNullAt = null
      this.emitClear(address, e)
      return
    }
    if (!e.nullGraceTimer && holdMs > 0) {
      const remaining = Math.max(5, holdMs - elapsed)
      e.nullGraceTimer = setTimeout(() => {
        e.nullGraceTimer = undefined
        if (
          !this.disposed &&
          !this.paused &&
          this.entries.get(address) === e &&
          hasLiveContent(e) &&
          e.firstNullAt !== null
        ) {
          e.snapshot = null
          e.nulls = 0
          e.firstNullAt = null
          this.emitClear(address, e)
        }
      }, remaining)
      e.nullGraceTimer.unref?.()
    }
  }

  private schedule(address: string, e: PollEntry, delayMs: number): void {
    if (e.timer) clearTimeout(e.timer)
    e.timer = setTimeout(() => {
      e.timer = undefined
      void this.pollOnce(address, e)
    }, delayMs)
    e.timer.unref?.()
  }

  private async pollOnce(address: string, e: PollEntry): Promise<void> {
    if (
      this.disposed ||
      this.paused ||
      this.inFlightAddresses.has(address) ||
      this.entries.get(address) !== e
    )
      return
    const before = this.opts.getContext(address)
    if (
      !before ||
      !this.canTrack(before) ||
      e.turn !== before.turn ||
      e.engine !== before.engine
    ) {
      this.sync(address)
      return
    }
    const normEngine = normalizeHerdrEngine(before.engine)!
    if (this.canUseStream(address, normEngine)) {
      this.sync(address)
      return
    }
    const reader =
      normEngine === 'pi' ? this.opts.readStyledScreen : this.opts.readScreen
    if (!reader) {
      this.sync(address)
      return
    }
    const gen = e.gen
    this.inFlightAddresses.add(address)
    let res: { text: string; complete: boolean }
    try {
      res = await reader(address)
    } catch {
      this.inFlightAddresses.delete(address)
      if (this.isStale(address, e, gen)) {
        if (!this.disposed && !this.paused && this.entries.has(address)) {
          this.sync(address)
        }
        return
      }
      const maxBackoff = Math.max(50, this.opts.maxBackoffMs ?? 2000)
      this.schedule(
        address,
        e,
        Math.min(
          maxBackoff,
          this.pollDelayFor(before.engine) * 2 ** Math.min(++e.errors, 4),
        ),
      )
      return
    }
    this.inFlightAddresses.delete(address)
    if (this.isStale(address, e, gen)) {
      if (!this.disposed && !this.paused && this.entries.has(address)) {
        this.sync(address)
      }
      return
    }
    e.errors = 0
    const ctx = this.opts.getContext(address)
    if (
      !ctx ||
      !this.canTrack(ctx) ||
      e.turn !== ctx.turn ||
      e.engine !== ctx.engine
    ) {
      this.sync(address)
      return
    }

    if (res.complete) {
      this.applyScreenSnapshot(address, e, ctx, res.text)
    }
    if (!this.isStale(address, e, gen)) {
      this.schedule(address, e, this.pollDelayFor(ctx.engine))
    }
  }

  private isStale = (address: string, e: PollEntry, gen: number) =>
    this.disposed ||
    this.paused ||
    this.entries.get(address) !== e ||
    e.gen !== gen

  private clearNullGraceTimer(e: PollEntry): void {
    if (e.nullGraceTimer) {
      clearTimeout(e.nullGraceTimer)
      e.nullGraceTimer = undefined
    }
  }

  private clearTimers(e: PollEntry): void {
    if (e.timer) clearTimeout(e.timer)
    if (e.settling) clearTimeout(e.settling)
    this.clearNullGraceTimer(e)
    e.timer = undefined
    e.settling = undefined
  }

  private emitClear(address: string, e: PollEntry): void {
    e.text = null
    e.thinking = null
    e.phase = null
    this.opts.onPreview(this.makeUpdate(address, e, null, null, 'settling'))
  }

  private makeUpdate(
    terminal: string,
    e: PollEntry,
    text: string | null,
    thinking: string | null,
    phase: HerdrLivePreviewPhase,
  ): HerdrLivePreviewUpdate {
    return {
      terminal,
      engine: e.engine,
      text,
      ...(thinking !== null
        ? { thinking }
        : text === null
          ? { thinking: null }
          : {}),
      phase,
      baseTotalLines: e.baseTotalLines,
      baseLastMessageId: e.baseLastMessageId,
      turn: e.turn,
      updatedAt: (this.opts.now ?? Date.now)(),
    }
  }
}

/** True when a bound transcript awaits an assistant prose reply (initial, post-user, or post-tool). */
export function isTranscriptAwaitingReply(
  state: HerdrTranscriptState<Message> | undefined,
): boolean {
  if (!state || state.messages.length === 0) return true
  const last = state.messages.at(-1)!
  if (last.role !== 'assistant') return true
  if (last.blocks?.length) {
    const tail = last.blocks.at(-1)!
    if (tail.type === 'tool' || tail.type === 'thinking') return true
    if (tail.type === 'text')
      return Boolean(tail.commentary) || !tail.text.trim()
    return false
  }
  if (
    last.tools?.some((t) => t.status === 'running' || t.status === 'pending')
  ) {
    return true
  }
  return !last.text.trim()
}

/** Extracts the active turn's last user prompt and trailing post-tool assistant text (if any). */
export function extractLastTurnPrompts(
  messages: readonly Message[] | undefined,
): { lastUserPrompt: string | null; lastAssistantText: string | null } {
  if (!messages?.length) {
    return { lastUserPrompt: null, lastAssistantText: null }
  }
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') {
      lastUserIdx = i
      break
    }
  }
  const lastUserPrompt =
    lastUserIdx >= 0 ? messages[lastUserIdx]!.text.trim() || null : null
  const tail = messages.at(-1)
  if (tail?.role !== 'assistant' || messages.length - 1 <= lastUserIdx) {
    return { lastUserPrompt, lastAssistantText: null }
  }
  if (tail.blocks?.length) {
    const lastBlock = tail.blocks.at(-1)!
    if (
      lastBlock.type === 'text' &&
      !lastBlock.commentary &&
      lastBlock.text.trim()
    ) {
      return { lastUserPrompt, lastAssistantText: lastBlock.text }
    }
    return { lastUserPrompt, lastAssistantText: null }
  }
  if (
    tail.tools?.some((t) => t.status === 'running' || t.status === 'pending')
  ) {
    return { lastUserPrompt, lastAssistantText: null }
  }
  return {
    lastUserPrompt,
    lastAssistantText: tail.text.trim() ? tail.text : null,
  }
}

/** Builds a `LivePreviewTerminalContext` snapshot for `HerdrLivePreviewPoller`. */
export function buildLivePreviewContext(input: {
  terminal: HerdrTerminal | undefined
  binding: SessionBinding | undefined
  state: HerdrTranscriptState<Message> | undefined
  watched: boolean
}): LivePreviewTerminalContext | null {
  const { terminal, binding, state, watched } = input
  if (!terminal) return null
  const engine =
    binding?.kind === 'file' || binding?.kind === 'pending'
      ? binding.engine
      : detectTerminalEngine({
          address: terminal.address,
          machine: terminal.machine,
          cwd: terminal.cwd,
          argv: terminal.argv,
          state: terminal.state,
          pid: terminal.pid,
          foreground: terminal.foreground,
          labels: terminal.labels,
          status: terminal.status,
          turn: terminal.turn,
        })
  const { lastUserPrompt, lastAssistantText } = extractLastTurnPrompts(
    state?.messages,
  )
  const awaitingReply = isTranscriptAwaitingReply(state)
  const lastMsg = state?.messages.at(-1)
  return {
    address: terminal.address,
    engine,
    machine: terminal.machine,
    state: terminal.state,
    statusState: terminal.status?.state ?? null,
    turn: terminal.turn,
    watched,
    bound: binding ? binding.kind !== 'unbound' : false,
    awaitingReply,
    totalLines: state?.totalLines ?? 0,
    lastMessageId: lastMsg?.id ?? null,
    lastUserPrompt,
    lastAssistantText,
    afterToolStep: Boolean(awaitingReply && lastMsg?.role === 'assistant'),
  }
}

/**
 * Wires `HerdrLivePreviewPoller` with persistent `observe: true` `@xterm/headless` streaming
 * whenever `client.attach` is available, falling back to `readScreen` polling otherwise.
 */
export function createTranscriptLivePreviewPoller(input: {
  client: {
    readScreen?: HerdrClient['readScreen']
    attach?: HerdrClient['attach']
  }
  findTerminal: (address: string) => HerdrTerminal | undefined
  isStopped: () => boolean
  getContext: (address: string) => LivePreviewTerminalContext | null
  onPreview: (update: HerdrLivePreviewUpdate) => void
  onSettlingRefresh: (address: string) => void
  pollIntervalMs?: number
  styledPollIntervalMs?: number
  localSettlingTtlMs?: number
}): {
  poller?: HerdrLivePreviewPoller
} {
  const hasRead = typeof input.client.readScreen === 'function'
  const hasAttach = typeof input.client.attach === 'function'
  if (!hasRead && !hasAttach) return {}
  const poller = new HerdrLivePreviewPoller({
    ...(hasRead
      ? { readScreen: input.client.readScreen!.bind(input.client) }
      : {}),
    ...(hasAttach
      ? {
          attach: input.client.attach!.bind(input.client),
          findTerminal: input.findTerminal,
          isStopped: input.isStopped,
          streamExtractIntervalMs:
            input.pollIntervalMs !== undefined
              ? Math.min(50, Math.max(5, input.pollIntervalMs))
              : undefined,
          streamReconnectBaseMs:
            input.styledPollIntervalMs !== undefined
              ? Math.max(10, input.styledPollIntervalMs)
              : undefined,
        }
      : {}),
    getContext: input.getContext,
    onPreview: input.onPreview,
    onSettlingRefresh: input.onSettlingRefresh,
    pollIntervalMs: input.pollIntervalMs,
    styledPollIntervalMs: input.styledPollIntervalMs,
    localSettlingTtlMs: input.localSettlingTtlMs,
  })
  return { poller }
}
