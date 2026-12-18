/**
 * Layer 1 bounded live PTY preview poller for watched `working` Herdr terminals.
 * Guarantees single-flight RPC dedup (slow SSH never piles up), bounded memory (<= 16 KiB per
 * terminal), settling hold + TTL across `working -> idle` JSONL flushes, and zero timer leaks.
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
  createStyledScreenReader,
  type StyledScreenReader,
} from './live-preview-pi.ts'
import {
  extractHerdrLivePreview,
  type LivePreviewSnapshot,
  previewMatchesCommittedMessage,
  supportsLivePreviewEngine,
} from './live-preview-screen.ts'
import { detectTerminalEngine } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'

export type { HerdrLivePreviewPhase }
export type HerdrLivePreviewUpdate = HerdrLivePreview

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
  readScreen: (address: string) => Promise<{ text: string; complete: boolean }>
  /** Optional ANSI-styled observe-attach reader required for `pi` thinking/prose separation. */
  readStyledScreen?: (
    address: string,
  ) => Promise<{ text: string; complete: boolean }>
  getContext: (address: string) => LivePreviewTerminalContext | null
  onPreview: (update: HerdrLivePreviewUpdate) => void
  onSettlingRefresh?: (address: string) => void
  pollIntervalMs?: number
  styledPollIntervalMs?: number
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
}

function hasLiveContent(e: PollEntry): boolean {
  return e.text !== null || e.thinking !== null
}

export class HerdrLivePreviewPoller {
  private readonly entries = new Map<string, PollEntry>()
  private readonly inFlightAddresses = new Set<string>()
  private paused = false
  private disposed = false

  constructor(private readonly opts: HerdrLivePreviewPollerOptions) {}

  get activeCount(): number {
    return this.entries.size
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

    if (this.canPoll(ctx)) {
      const e = this.getOrCreate(ctx)
      if (e.turn !== ctx.turn || e.engine !== ctx.engine) {
        const had = hasLiveContent(e)
        e.gen++
        this.clearTimers(e)
        Object.assign(e, {
          snapshot: null,
          errors: 0,
          nulls: 0,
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
      if (!this.inFlightAddresses.has(address) && !e.timer) {
        this.schedule(address, e, this.pollDelayFor(ctx.engine))
      }
      return
    }

    const e = this.entries.get(address)
    if (!e) return
    if (e.timer) clearTimeout(e.timer)
    e.timer = undefined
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
    this.clear(address)
  }

  clear(address: string): void {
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
    if (paused)
      for (const address of [...this.entries.keys()]) this.clear(address)
  }

  dispose(): void {
    this.disposed = true
    for (const e of this.entries.values()) {
      e.gen++
      this.clearTimers(e)
    }
    this.entries.clear()
  }

  private get pollMs() {
    return Math.max(10, this.opts.pollIntervalMs ?? 220)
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

  private canPoll(ctx: LivePreviewTerminalContext): boolean {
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
    if (
      normalizeHerdrEngine(ctx.engine) === 'pi' &&
      !this.opts.readStyledScreen
    )
      return false
    return true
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
      }
      this.entries.set(ctx.address, e)
    }
    return e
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
    if (!before || !this.canPoll(before)) {
      this.sync(address)
      return
    }
    const gen = e.gen
    this.inFlightAddresses.add(address)
    const reader =
      normalizeHerdrEngine(before.engine) === 'pi'
        ? this.opts.readStyledScreen!
        : this.opts.readScreen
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
    if (!ctx || !this.canPoll(ctx)) {
      this.sync(address)
      return
    }

    if (res.complete) {
      const next = extractHerdrLivePreview(ctx.engine, res.text, e.snapshot, {
        lastUserPrompt: ctx.lastUserPrompt,
        afterToolStep: ctx.afterToolStep,
      })
      if (next) {
        e.nulls = 0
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
      } else if (hasLiveContent(e) && ++e.nulls >= 2) {
        e.snapshot = null
        e.nulls = 0
        this.emitClear(address, e)
      }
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

  private clearTimers(e: PollEntry): void {
    if (e.timer) clearTimeout(e.timer)
    if (e.settling) clearTimeout(e.settling)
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

/** Wires `HerdrLivePreviewPoller` with optional `pi` observe-attach styled screen reading. */
export function createTranscriptLivePreviewPoller(input: {
  client: {
    readScreen?: HerdrClient['readScreen']
    attach?: HerdrClient['attach']
  }
  findTerminal: (address: string) => HerdrTerminal | undefined
  isLocal: (machine: string | null) => boolean
  isStopped: () => boolean
  getContext: (address: string) => LivePreviewTerminalContext | null
  onPreview: (update: HerdrLivePreviewUpdate) => void
  onSettlingRefresh: (address: string) => void
  pollIntervalMs?: number
  styledPollIntervalMs?: number
  localSettlingTtlMs?: number
}): {
  poller?: HerdrLivePreviewPoller
  styledReader?: StyledScreenReader
} {
  if (typeof input.client.readScreen !== 'function') return {}
  const styledReader =
    typeof input.client.attach === 'function'
      ? createStyledScreenReader({
          attach: input.client.attach.bind(input.client),
          findTerminal: input.findTerminal,
          isLocal: input.isLocal,
          isStopped: input.isStopped,
        })
      : undefined
  const poller = new HerdrLivePreviewPoller({
    readScreen: input.client.readScreen.bind(input.client),
    readStyledScreen: styledReader?.read,
    getContext: input.getContext,
    onPreview: input.onPreview,
    onSettlingRefresh: input.onSettlingRefresh,
    pollIntervalMs: input.pollIntervalMs,
    styledPollIntervalMs: input.styledPollIntervalMs,
    localSettlingTtlMs: input.localSettlingTtlMs,
  })
  return { poller, styledReader }
}
