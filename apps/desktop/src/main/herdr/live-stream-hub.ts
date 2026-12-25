/**
 * Unified main-process Tier 1 structured live streaming hub (`HerdrLiveStreamHub`).
 *
 * Consolidates lossless structured deltas from local `vela daemon` (`StreamDeltaEvent`)
 * and in-band `OSC 7599` observe-only byte streams (remote `vela` and local/remote `pi`),
 * coalescing `HERDR_LIVE_PREVIEW` emissions per terminal at 16ms (0ms on first chunk after
 * a quiet gap, immediate synchronous flush on phase transitions, settling, clear, and dispose)
 * with 64 KiB cap, settling/commit handoff, and zero-leak cleanup.
 */

import type { StreamDeltaEvent } from '@glows777/vela'
import {
  type HerdrLivePreview,
  type HerdrLivePreviewPhase,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  LIVE_PREVIEW_STREAM_MAX_BYTES,
  previewMatchesCommittedMessage,
} from '../../shared/herdr-live-match.ts'
import type { HerdrClient } from './client.ts'
import {
  type LivePreviewTerminalContext,
  type LocalVelaStreamTarget,
  mapVelaDaemonDelta,
} from './live-preview-context.ts'
import {
  HerdrLivePreviewStream,
  supportsOsc7599Stream,
} from './live-preview-stream.ts'
import {
  acquireStructuredHubEntry,
  applyStructuredDeltaToEntry,
  buildLivePreviewUpdate,
  clearAllEntryTimers,
  clearEntryEmitTimer,
  clearEntrySettlingTimer,
  computeSettlingTtl,
  evaluateTranscriptCommit,
  type HubEntry,
  hasHubEntryContent,
  makeFreshHubEntry,
  resetHubEntryForTurn,
  type StructuredDeltaPushOptions,
} from './live-stream-state.ts'
import type { HerdrStructuredDelta } from './osc-7599.ts'

export type {
  HerdrLivePreviewPhase,
  LivePreviewTerminalContext,
  LocalVelaStreamTarget,
}
export type HerdrLivePreviewUpdate = HerdrLivePreview

const DEFAULT_EMIT_COALESCE_MS = 16

export type HerdrLiveStreamHubOptions = {
  /** Optional persistent `observe: true` attach transport for `OSC 7599` (remote `vela`, local/remote `pi`). */
  attach?: HerdrClient['attach']
  findTerminal?: (address: string) => HerdrTerminal | undefined
  isStopped?: () => boolean
  getContext: (address: string) => LivePreviewTerminalContext | null
  onPreview: (update: HerdrLivePreviewUpdate) => void
  onSettlingRefresh?: (address: string) => void
  streamReconnectBaseMs?: number
  emitCoalesceMs?: number
  maxBytes?: number
  localSettlingTtlMs?: number
  remoteSettlingTtlMs?: number
  blockedSettlingTtlMs?: number
  now?: () => number
}

export class HerdrLiveStreamHub {
  private readonly entries = new Map<string, HubEntry>()
  private readonly streamFailedMeta = new Map<
    string,
    { turn: number; engine: string | null }
  >()
  private readonly stream?: HerdrLivePreviewStream
  private drainingAddress: string | null = null
  private paused = false
  private disposed = false

  constructor(private readonly opts: HerdrLiveStreamHubOptions) {
    if (opts.attach && opts.findTerminal) {
      this.stream = new HerdrLivePreviewStream({
        attach: opts.attach,
        findTerminal: opts.findTerminal,
        isStopped: () =>
          this.disposed || this.paused || Boolean(opts.isStopped?.()),
        onStructuredDelta: (address, delta) =>
          this.pushStructuredDelta(address, delta),
        onExhausted: (address) => {
          if (this.disposed || this.paused) return
          const ctx = this.opts.getContext(address)
          this.streamFailedMeta.set(address, {
            turn: ctx?.turn ?? -1,
            engine: ctx?.engine ?? null,
          })
        },
        reconnectBaseMs: opts.streamReconnectBaseMs,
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
    const entry = this.entries.get(address)
    if (!entry || !hasHubEntryContent(entry) || !entry.phase) return null
    return this.makeUpdate(
      address,
      entry,
      entry.text,
      entry.thinking,
      entry.phase,
    )
  }

  /** Pushes a Tier 1 structured delta (`OSC 7599` or direct local `vela daemon` RPC) into the hub. */
  pushStructuredDelta(
    address: string,
    delta: HerdrStructuredDelta,
    meta?: StructuredDeltaPushOptions,
  ): void {
    if (this.disposed || this.paused) return
    const ctx = this.opts.getContext(address)
    const existing = this.entries.get(address)
    if (!meta?.bypassWorkingGate) {
      if (!ctx?.watched || ctx.state !== 'live') return
      const isDraining = this.drainingAddress === address && Boolean(existing)
      if (
        ctx.statusState !== 'working' &&
        !isDraining &&
        !(existing?.hasStructuredTurn && delta.type === 'turn_end')
      ) {
        return
      }
    }

    const entry = acquireStructuredHubEntry(
      this.entries,
      address,
      delta,
      existing,
      ctx,
      meta,
    )
    if (meta?.dedupSeq && typeof delta.seq === 'number') {
      if (delta.seq <= entry.structuredLastSeq) return
      entry.structuredLastSeq = delta.seq
    }

    const outcome = applyStructuredDeltaToEntry(
      entry,
      delta,
      ctx,
      meta,
      this.maxBytes,
    )
    if (outcome.action === 'clear') {
      this.emitClear(address, entry)
    } else if (outcome.action === 'emit') {
      this.emitUpdate(
        address,
        entry,
        outcome.text,
        outcome.thinking,
        'streaming',
      )
    } else if (outcome.action === 'settle') {
      if (hasHubEntryContent(entry)) {
        this.enterSettling(address, entry, ctx, true)
      } else {
        if (entry.published || entry.pendingEmit !== null) {
          this.emitClear(address, entry)
        }
        this.opts.onSettlingRefresh?.(address)
      }
    }
  }

  /** Pipes a local `vela daemon` `StreamDeltaEvent` to matching watched local `vela-rpc` terminals. */
  handleVelaDaemonDelta(
    delta: StreamDeltaEvent,
    targets: readonly LocalVelaStreamTarget[],
  ): void {
    if (this.disposed || this.paused || targets.length === 0) return
    const runId = 'runId' in delta && delta.runId ? delta.runId : ''
    if (!runId) return
    const mapped = mapVelaDaemonDelta(delta)
    if (!mapped) return
    for (const target of targets) {
      this.pushStructuredDelta(target.address, mapped, {
        engine: 'vela',
        sessionId: target.sessionId,
        runId,
        baseTotalLines: target.totalLines,
        baseLastMessageId: target.lastMessageId,
        turn: target.turn,
        localVelaDirect: true,
        bypassWorkingGate: true,
        dedupSeq: true,
      })
    }
  }

  /** Transitions local `vela-rpc` previews for `sessionId` into settling after a durable commit. */
  notifyVelaSessionChanged(sessionId: string, address?: string): void {
    if (this.disposed || this.paused || !sessionId) return
    for (const entry of this.entries.values()) {
      if (!entry.localVelaDirect || entry.structuredSessionId !== sessionId) {
        continue
      }
      if (address !== undefined && entry.address !== address) continue
      if (hasHubEntryContent(entry)) {
        this.enterSettling(
          entry.address,
          entry,
          this.opts.getContext(entry.address),
          false,
        )
      }
    }
  }

  sync(address: string): void {
    if (this.disposed || this.paused) return
    const ctx = this.opts.getContext(address)
    if (!ctx?.watched || ctx.state !== 'live') {
      this.streamFailedMeta.delete(address)
      this.clear(address)
      return
    }

    // Clear any attach exhaustion mark on turn/engine change or after leaving `working`
    // so remote `vela` and `pi` retry observe attach on subsequent turns.
    const failed = this.streamFailedMeta.get(address)
    if (
      failed &&
      (ctx.statusState !== 'working' ||
        failed.turn !== ctx.turn ||
        failed.engine !== ctx.engine)
    ) {
      this.streamFailedMeta.delete(address)
    }

    const existing = this.entries.get(address)
    if (existing?.localVelaDirect) {
      const stillLocalVela =
        normalizeHerdrEngine(ctx.engine) === 'vela' && ctx.machine === null
      if (
        !stillLocalVela ||
        (ctx.statusState !== 'working' &&
          !hasHubEntryContent(existing) &&
          !existing.published &&
          existing.pendingEmit === null)
      ) {
        this.clear(address)
      } else {
        if (ctx.statusState !== 'working' && hasHubEntryContent(existing)) {
          this.enterSettling(address, existing, ctx, true)
        }
        return
      }
    }

    if (this.canTrack(ctx)) {
      const entry = this.getOrCreate(ctx)
      const normEngine = normalizeHerdrEngine(ctx.engine)!
      if (entry.turn !== ctx.turn || entry.engine !== ctx.engine) {
        const had =
          entry.published ||
          entry.pendingEmit !== null ||
          hasHubEntryContent(entry)
        this.stream?.close(address)
        this.streamFailedMeta.delete(address)
        resetHubEntryForTurn(entry, ctx)
        if (had) this.emitClear(address, entry)
      }

      if (this.canUseStream(address, normEngine, ctx.machine)) {
        this.stream!.ensureAttached(address, normEngine)
      }
      return
    }

    // Drain any buffered trailing OSC 7599 frames from the local coalescer before closing the observer.
    this.drainAndCloseStream(address)
    const entry = this.entries.get(address)
    if (!entry) return
    entry.gen++
    const done =
      (entry.text !== null &&
        previewMatchesCommittedMessage(entry.text, ctx.lastAssistantText)) ||
      (!ctx.awaitingReply &&
        (ctx.totalLines > entry.baseTotalLines ||
          ctx.lastMessageId !== entry.baseLastMessageId))
    const ttl = this.settlingTtl(ctx, entry)
    if (!hasHubEntryContent(entry) || !ctx.bound || done || ttl <= 0) {
      this.clear(address)
      return
    }
    this.enterSettling(address, entry, ctx, true)
  }

  /** Preserves an active streaming structured turn on mid-turn steering while clearing idle previews. */
  notifySent(address: string): void {
    if (this.disposed || this.paused) return
    const entry = this.entries.get(address)
    if (entry) {
      if (entry.phase === 'streaming') return
      const ctx = this.opts.getContext(address)
      if (!entry.localVelaDirect && ctx && this.canTrack(ctx)) {
        this.clearPreviewContent(address, entry)
        return
      }
    }
    this.clear(address)
    this.sync(address)
  }

  notifyTranscriptCommitted(
    address: string,
    state: {
      totalLines: number
      lastMessageId: string | null
      lastMessageRole?: string | null
      awaitingReply: boolean
      lastAssistantText?: string | null
    },
  ): void {
    const entry = this.entries.get(address)
    const isLocalVela = Boolean(entry?.localVelaDirect)
    if (entry) {
      const verdict = evaluateTranscriptCommit(entry, state)
      if (verdict === 'keep') return
      if (verdict === 'clear') {
        const ctx = this.opts.getContext(address)
        if (!isLocalVela && ctx && this.canTrack(ctx)) {
          // Mid-turn commit while still working: clear displayed preview without closing the observer/decoder.
          this.clearPreviewContent(address, entry)
          entry.baseTotalLines = state.totalLines
          entry.baseLastMessageId = state.lastMessageId
          return
        }
        this.clear(address)
      }
    }
    if (!this.disposed && !this.paused && !isLocalVela) this.sync(address)
  }

  unwatch(address: string): void {
    this.streamFailedMeta.delete(address)
    this.clear(address)
  }

  clear(address: string): void {
    this.stream?.close(address)
    const entry = this.entries.get(address)
    if (!entry) return
    const hadPending = entry.pendingEmit !== null
    entry.gen++
    clearAllEntryTimers(entry)
    entry.pendingEmit = null
    this.entries.delete(address)
    if (
      !this.disposed &&
      (entry.published ||
        hadPending ||
        (entry.phase !== null && hasHubEntryContent(entry)))
    ) {
      this.emitClear(address, entry)
    }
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
    if (this.disposed) return
    if (!this.paused) {
      for (const [address, entry] of [...this.entries]) {
        if (this.disposed) break
        if (this.entries.get(address) !== entry) continue
        const pending = entry.pendingEmit
        clearEntryEmitTimer(entry)
        entry.pendingEmit = null
        if (pending) {
          this.flushEmitImmediate(
            address,
            entry,
            pending.text,
            pending.thinking,
            pending.phase,
            this.now(),
          )
        }
      }
    }
    this.disposed = true
    this.stream?.dispose()
    for (const entry of this.entries.values()) {
      entry.gen++
      clearAllEntryTimers(entry)
      entry.pendingEmit = null
    }
    this.entries.clear()
    this.streamFailedMeta.clear()
  }

  private get maxBytes(): number {
    return this.opts.maxBytes ?? LIVE_PREVIEW_STREAM_MAX_BYTES
  }

  private get emitCoalesceMs(): number {
    return Math.max(0, this.opts.emitCoalesceMs ?? DEFAULT_EMIT_COALESCE_MS)
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }

  private settlingTtl(
    ctx: LivePreviewTerminalContext | null,
    entry: HubEntry,
  ): number {
    return computeSettlingTtl(ctx, entry, this.opts)
  }

  private canUseStream(
    address: string,
    normEngine: string,
    machine: string | null,
  ): boolean {
    if (!this.stream || this.streamFailedMeta.has(address)) return false
    return supportsOsc7599Stream(normEngine, machine)
  }

  private canTrack(ctx: LivePreviewTerminalContext): boolean {
    if (
      !ctx.watched ||
      ctx.state !== 'live' ||
      ctx.statusState !== 'working' ||
      !ctx.bound
    ) {
      return false
    }
    const norm = normalizeHerdrEngine(ctx.engine)
    if (!norm) return false
    return this.canUseStream(ctx.address, norm, ctx.machine)
  }

  private getOrCreate(ctx: LivePreviewTerminalContext): HubEntry {
    let entry = this.entries.get(ctx.address)
    if (!entry) {
      entry = makeFreshHubEntry({
        address: ctx.address,
        engine: ctx.engine!,
        gen: 0,
        baseTotalLines: ctx.totalLines,
        baseLastMessageId: ctx.lastMessageId,
        turn: ctx.turn,
        hasStructuredTurn: false,
        localVelaDirect: false,
        sessionId: null,
        runId: null,
      })
      this.entries.set(ctx.address, entry)
    }
    return entry
  }

  private enterSettling(
    address: string,
    entry: HubEntry,
    ctx: LivePreviewTerminalContext | null,
    triggerRefresh: boolean,
  ): void {
    const ttl = this.settlingTtl(ctx, entry)
    if (ttl <= 0) {
      this.clear(address)
      return
    }
    if (entry.phase !== 'settling') {
      entry.phase = 'settling'
      this.emitUpdate(
        address,
        entry,
        entry.text,
        entry.thinking || null,
        'settling',
      )
      if (triggerRefresh) {
        this.opts.onSettlingRefresh?.(address)
      }
    }
    if (!entry.settlingTimer) {
      entry.settlingTimer = setTimeout(() => {
        entry.settlingTimer = undefined
        if (this.entries.get(address) !== entry) return
        const latestCtx = this.opts.getContext(address)
        if (!entry.localVelaDirect && latestCtx && this.canTrack(latestCtx)) {
          this.clearPreviewContent(address, entry)
          return
        }
        this.clear(address)
      }, ttl)
      entry.settlingTimer.unref?.()
    }
  }

  private drainAndCloseStream(address: string): void {
    if (!this.stream) return
    this.drainingAddress = address
    try {
      this.stream.close(address, { drain: true })
    } finally {
      this.drainingAddress = null
    }
  }

  private clearPreviewContent(address: string, entry: HubEntry): void {
    clearEntrySettlingTimer(entry)
    clearEntryEmitTimer(entry)
    const hadPublished =
      entry.published || entry.pendingEmit !== null || hasHubEntryContent(entry)
    entry.pendingEmit = null
    entry.text = null
    entry.thinking = null
    entry.phase = null
    entry.textTruncated = false
    entry.thinkingTruncated = false
    entry.structuredResetOnNextDelta = false
    if (!this.disposed && hadPublished) {
      this.emitClear(address, entry)
    }
  }

  private emitClear(address: string, entry: HubEntry): void {
    clearEntryEmitTimer(entry)
    entry.pendingEmit = null
    entry.lastEmitAt = null
    entry.publishedPhase = null
    entry.text = null
    entry.thinking = null
    entry.phase = null
    entry.published = false
    this.opts.onPreview(this.makeUpdate(address, entry, null, null, 'settling'))
  }

  private emitUpdate(
    address: string,
    entry: HubEntry,
    text: string | null,
    thinking: string | null,
    phase: HerdrLivePreviewPhase,
  ): void {
    const now = this.now()
    const coalesceMs = this.emitCoalesceMs
    const elapsed =
      entry.lastEmitAt === null
        ? Number.POSITIVE_INFINITY
        : now - entry.lastEmitAt
    const phaseChanged = entry.publishedPhase !== phase
    if (
      coalesceMs <= 0 ||
      phase !== 'streaming' ||
      phaseChanged ||
      elapsed < 0 ||
      elapsed >= coalesceMs
    ) {
      this.flushEmitImmediate(address, entry, text, thinking, phase, now)
      return
    }
    entry.pendingEmit = { text, thinking, phase }
    if (!entry.emitTimer) {
      const remaining = Math.max(1, coalesceMs - elapsed)
      entry.emitTimer = setTimeout(() => {
        entry.emitTimer = undefined
        if (this.disposed || this.paused) return
        if (this.entries.get(address) !== entry) return
        const pending = entry.pendingEmit
        if (!pending) return
        entry.pendingEmit = null
        this.flushEmitImmediate(
          address,
          entry,
          pending.text,
          pending.thinking,
          pending.phase,
          this.now(),
        )
      }, remaining)
      entry.emitTimer.unref?.()
    }
  }

  private flushEmitImmediate(
    address: string,
    entry: HubEntry,
    text: string | null,
    thinking: string | null,
    phase: HerdrLivePreviewPhase,
    emittedAt: number,
  ): void {
    clearEntryEmitTimer(entry)
    entry.pendingEmit = null
    entry.lastEmitAt = emittedAt
    entry.publishedPhase = phase
    entry.published = text !== null || thinking !== null
    this.opts.onPreview(this.makeUpdate(address, entry, text, thinking, phase))
  }

  private makeUpdate(
    terminal: string,
    entry: HubEntry,
    text: string | null,
    thinking: string | null,
    phase: HerdrLivePreviewPhase,
  ): HerdrLivePreviewUpdate {
    return buildLivePreviewUpdate(terminal, entry, text, thinking, phase, () =>
      this.now(),
    )
  }
}

/** Creates the unified `HerdrLiveStreamHub` wired to `HerdrClient` observe attach capabilities. */
export function createTranscriptLiveStreamHub(input: {
  client: {
    attach?: HerdrClient['attach']
  }
  findTerminal: (address: string) => HerdrTerminal | undefined
  isStopped: () => boolean
  getContext: (address: string) => LivePreviewTerminalContext | null
  onPreview: (update: HerdrLivePreviewUpdate) => void
  onSettlingRefresh: (address: string) => void
  localSettlingTtlMs?: number
  emitCoalesceMs?: number
}): HerdrLiveStreamHub {
  const hasAttach = typeof input.client.attach === 'function'
  return new HerdrLiveStreamHub({
    ...(hasAttach
      ? {
          attach: input.client.attach!.bind(input.client),
          findTerminal: input.findTerminal,
          isStopped: input.isStopped,
        }
      : {}),
    getContext: input.getContext,
    onPreview: input.onPreview,
    onSettlingRefresh: input.onSettlingRefresh,
    localSettlingTtlMs: input.localSettlingTtlMs,
    emitCoalesceMs: input.emitCoalesceMs,
  })
}
