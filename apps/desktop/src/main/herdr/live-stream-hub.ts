/**
 * Unified main-process live streaming hub (`HerdrLiveStreamHub`) for all Herdr engines.
 *
 * Consolidates Tier 1 lossless structured deltas (local `vela daemon` `StreamDeltaEvent`
 * and in-band `OSC 7599` frames over persistent `observe: true` `terminal.attach`) with
 * Tier 2 bounded PTY extraction (`@xterm/headless` + `readScreen`/`readStyledScreen`
 * fallback) behind a single state machine with `source: 'structured' | 'pty'` provenance,
 * Tier 1 > Tier 2 precedence, 64 KiB cap, settling/commit handoff, and zero-leak cleanup.
 */

import type { StreamDeltaEvent } from '@glows777/vela'
import {
  type HerdrLivePreview,
  type HerdrLivePreviewPhase,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import {
  type LivePreviewTerminalContext,
  type LocalVelaStreamTarget,
  mapVelaDaemonDelta,
} from './live-preview-context.ts'
import {
  LIVE_PREVIEW_STREAM_MAX_BYTES,
  previewMatchesCommittedMessage,
  supportsLivePreviewEngine,
} from './live-preview-screen.ts'
import {
  HerdrLivePreviewStream,
  type LivePreviewStreamFrame,
} from './live-preview-stream.ts'
import {
  applyPtyScreenSnapshot,
  applyStructuredDeltaToEntry,
  buildLivePreviewUpdate,
  clearAllEntryTimers,
  clearEntryPollAndNullTimers,
  clearEntrySettlingTimer,
  evaluateTranscriptCommit,
  type HubEntry,
  hasHubEntryContent,
  makeFreshHubEntry,
  type PtyHubHost,
  promoteEntryToStructured,
  resetHubEntryForTurn,
  schedulePtyPoll,
} from './live-stream-state.ts'
import type { HerdrStructuredDelta } from './osc-7599.ts'

export type {
  HerdrLivePreviewPhase,
  LivePreviewTerminalContext,
  LocalVelaStreamTarget,
}
export type HerdrLivePreviewUpdate = HerdrLivePreview

const DEFAULT_NULL_HOLD_MS = 900
const DEFAULT_LOCAL_SETTLING_TTL_MS = 1200
const DEFAULT_REMOTE_SETTLING_TTL_MS = 2500
const DEFAULT_BLOCKED_SETTLING_TTL_MS = 800

export type StructuredDeltaPushOptions = {
  engine?: string
  sessionId?: string
  runId?: string
  baseTotalLines?: number
  baseLastMessageId?: string | null
  turn?: number
  localVelaDirect?: boolean
  bypassWorkingGate?: boolean
  dedupSeq?: boolean
}

export type HerdrLiveStreamHubOptions = {
  readScreen?: (address: string) => Promise<{ text: string; complete: boolean }>
  /** Optional ANSI-styled screen reader used for fallback `pi` polling when `attach` is absent. */
  readStyledScreen?: (
    address: string,
  ) => Promise<{ text: string; complete: boolean }>
  /** Optional persistent `observe: true` attach transport backed by `@xterm/headless` + `Osc7599Decoder`. */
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
  maxBytes?: number
  localSettlingTtlMs?: number
  remoteSettlingTtlMs?: number
  blockedSettlingTtlMs?: number
  now?: () => number
}

export class HerdrLiveStreamHub {
  private readonly entries = new Map<string, HubEntry>()
  private readonly inFlightAddresses = new Set<string>()
  private readonly streamFallbackAddresses = new Set<string>()
  private readonly stream?: HerdrLivePreviewStream
  private readonly ptyHost: PtyHubHost
  private paused = false
  private disposed = false

  constructor(private readonly opts: HerdrLiveStreamHubOptions) {
    this.ptyHost = {
      get maxBytes() {
        return opts.maxBytes ?? LIVE_PREVIEW_STREAM_MAX_BYTES
      },
      get nullHoldMs() {
        return Math.max(0, opts.nullHoldMs ?? DEFAULT_NULL_HOLD_MS)
      },
      get maxBackoffMs() {
        return Math.max(50, opts.maxBackoffMs ?? 2000)
      },
      inFlightAddresses: this.inFlightAddresses,
      hasEntry: (address) => this.entries.has(address),
      isActiveEntry: (address, entry) => this.entries.get(address) === entry,
      isStale: (address, entry, gen) =>
        this.disposed ||
        this.paused ||
        this.entries.get(address) !== entry ||
        entry.gen !== gen ||
        entry.structuredActive,
      isStopped: () => this.disposed || this.paused,
      getContext: (address) => this.opts.getContext(address),
      canTrack: (ctx) => this.canTrack(ctx),
      canUseStream: (address, normEngine, machine) =>
        this.canUseStream(address, normEngine, machine),
      pollDelayFor: (engine) => this.pollDelayFor(engine),
      getPollReader: (normEngine) =>
        normEngine === 'pi' ? this.opts.readStyledScreen : this.opts.readScreen,
      now: () => (this.opts.now ?? Date.now)(),
      sync: (address) => this.sync(address),
      clear: (address) => this.clear(address),
      emitClear: (address, entry) => this.emitClear(address, entry),
      emitUpdate: (address, entry, text, thinking, phase) =>
        this.emitUpdate(address, entry, text, thinking, phase),
    }

    if (opts.attach && opts.findTerminal) {
      this.stream = new HerdrLivePreviewStream({
        attach: opts.attach,
        findTerminal: opts.findTerminal,
        isStopped: () =>
          this.disposed || this.paused || Boolean(opts.isStopped?.()),
        onFrame: (address, frame) => this.handleStreamFrame(address, frame),
        onStructuredDelta: (address, delta) =>
          this.pushStructuredDelta(address, delta),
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
      if (
        ctx.statusState !== 'working' &&
        !(existing?.structuredActive && delta.type === 'turn_end')
      ) {
        return
      }
    }

    const entry = this.acquireStructuredEntry(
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
      this.ptyHost.maxBytes,
    )
    if (outcome.action === 'emit') {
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
      this.clear(address)
      return
    }

    const existing = this.entries.get(address)
    if (existing?.localVelaDirect) {
      if (ctx.statusState !== 'working' && hasHubEntryContent(existing)) {
        this.enterSettling(address, existing, ctx, true)
      }
      return
    }

    if (this.canTrack(ctx)) {
      const entry = this.getOrCreate(ctx)
      const normEngine = normalizeHerdrEngine(ctx.engine)!
      if (entry.turn !== ctx.turn || entry.engine !== ctx.engine) {
        const had = hasHubEntryContent(entry)
        this.stream?.close(address)
        this.streamFallbackAddresses.delete(address)
        resetHubEntryForTurn(entry, ctx, normEngine)
        if (had) this.emitClear(address, entry)
      } else if (entry.settlingTimer && !entry.structuredActive) {
        clearEntrySettlingTimer(entry)
      }

      if (
        !entry.structuredActive &&
        entry.ptySnapshot?.text &&
        previewMatchesCommittedMessage(
          entry.ptySnapshot.text,
          ctx.lastAssistantText,
        )
      ) {
        this.clear(address)
        return
      }

      if (this.canUseStream(address, normEngine, ctx.machine)) {
        if (entry.pollTimer) {
          clearTimeout(entry.pollTimer)
          entry.pollTimer = undefined
        }
        if (
          this.stream!.ensureAttached(address, normEngine, {
            structuredOnly: normEngine === 'vela',
          })
        ) {
          return
        }
      }

      if (
        !entry.structuredActive &&
        normEngine !== 'vela' &&
        this.canPollFallback(normEngine) &&
        !this.inFlightAddresses.has(address) &&
        !entry.pollTimer
      ) {
        schedulePtyPoll(
          this.ptyHost,
          address,
          entry,
          this.pollDelayFor(ctx.engine),
        )
      }
      return
    }

    const entry = this.entries.get(address)
    if (!entry) {
      this.stream?.close(address)
      return
    }
    this.stream?.close(address)
    clearEntryPollAndNullTimers(entry)
    entry.gen++
    const done =
      (entry.text !== null &&
        previewMatchesCommittedMessage(entry.text, ctx.lastAssistantText)) ||
      (!ctx.awaitingReply &&
        (ctx.totalLines > entry.baseTotalLines ||
          ctx.lastMessageId !== entry.baseLastMessageId))
    const ttl = this.settlingTtl(ctx, entry)
    const unsupportedEngine =
      entry.source !== 'structured' && !supportsLivePreviewEngine(ctx.engine)
    if (
      !hasHubEntryContent(entry) ||
      !ctx.bound ||
      unsupportedEngine ||
      done ||
      ttl <= 0
    ) {
      this.clear(address)
      return
    }
    this.enterSettling(address, entry, ctx, true)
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
    const entry = this.entries.get(address)
    const isLocalVela = Boolean(entry?.localVelaDirect)
    if (entry) {
      const verdict = evaluateTranscriptCommit(entry, state)
      if (verdict === 'keep') return
      if (verdict === 'clear') this.clear(address)
    }
    if (!this.disposed && !this.paused && !isLocalVela) this.sync(address)
  }

  unwatch(address: string): void {
    this.streamFallbackAddresses.delete(address)
    this.clear(address)
  }

  clear(address: string): void {
    this.stream?.close(address)
    const entry = this.entries.get(address)
    if (!entry) return
    entry.gen++
    clearAllEntryTimers(entry)
    this.entries.delete(address)
    if (!this.disposed && entry.phase !== null && hasHubEntryContent(entry)) {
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
    this.disposed = true
    this.stream?.dispose()
    for (const entry of this.entries.values()) {
      entry.gen++
      clearAllEntryTimers(entry)
    }
    this.entries.clear()
    this.streamFallbackAddresses.clear()
  }

  private get pollMs(): number {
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

  private settlingTtl(
    ctx: LivePreviewTerminalContext | null,
    entry: HubEntry,
  ): number {
    if (ctx?.statusState === 'blocked') {
      return Math.max(
        0,
        this.opts.blockedSettlingTtlMs ?? DEFAULT_BLOCKED_SETTLING_TTL_MS,
      )
    }
    if (entry.localVelaDirect) {
      return Math.max(
        0,
        this.opts.localSettlingTtlMs ?? DEFAULT_LOCAL_SETTLING_TTL_MS,
      )
    }
    return Math.max(
      0,
      ctx && ctx.machine !== null
        ? (this.opts.remoteSettlingTtlMs ?? DEFAULT_REMOTE_SETTLING_TTL_MS)
        : (this.opts.localSettlingTtlMs ?? DEFAULT_LOCAL_SETTLING_TTL_MS),
    )
  }

  private canUseStream(
    address: string,
    normEngine: string,
    machine: string | null,
  ): boolean {
    if (!this.stream || this.streamFallbackAddresses.has(address)) return false
    if (normEngine === 'vela') return machine !== null
    return supportsLivePreviewEngine(normEngine)
  }

  private canPollFallback(normEngine: string): boolean {
    if (normEngine === 'pi') {
      return typeof this.opts.readStyledScreen === 'function'
    }
    return typeof this.opts.readScreen === 'function'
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
    if (norm === 'vela') {
      return this.canUseStream(ctx.address, norm, ctx.machine)
    }
    if (!ctx.awaitingReply || !supportsLivePreviewEngine(ctx.engine)) {
      return false
    }
    return (
      this.canUseStream(ctx.address, norm, ctx.machine) ||
      this.canPollFallback(norm)
    )
  }

  private acquireStructuredEntry(
    address: string,
    delta: HerdrStructuredDelta,
    existing: HubEntry | undefined,
    ctx: LivePreviewTerminalContext | null,
    meta?: StructuredDeltaPushOptions,
  ): HubEntry {
    const desiredRunId =
      meta?.runId ??
      (delta.type === 'turn_start' ? (delta.turnId ?? null) : null)
    const shouldResetDirect = Boolean(
      existing &&
        meta?.localVelaDirect &&
        ((meta.sessionId && existing.structuredSessionId !== meta.sessionId) ||
          (meta.runId && existing.structuredRunId !== meta.runId)),
    )

    if (!existing || shouldResetDirect) {
      if (existing) clearAllEntryTimers(existing)
      const created = makeFreshHubEntry({
        address,
        engine: meta?.engine ?? ctx?.engine ?? 'vela',
        source: 'structured',
        gen: (existing?.gen ?? 0) + 1,
        baseTotalLines: meta?.baseTotalLines ?? ctx?.totalLines ?? 0,
        baseLastMessageId:
          meta?.baseLastMessageId ?? ctx?.lastMessageId ?? null,
        turn: meta?.turn ?? ctx?.turn ?? 0,
        structuredActive: true,
        localVelaDirect: Boolean(meta?.localVelaDirect),
        sessionId: meta?.sessionId ?? null,
        runId: desiredRunId,
      })
      this.entries.set(address, created)
      return created
    }

    if (!existing.structuredActive) {
      promoteEntryToStructured(
        existing,
        {
          sessionId: meta?.sessionId,
          runId: desiredRunId,
          baseTotalLines: meta?.baseTotalLines,
          baseLastMessageId: meta?.baseLastMessageId,
          turn: meta?.turn,
          localVelaDirect: meta?.localVelaDirect,
        },
        ctx,
      )
    }
    return existing
  }

  private getOrCreate(ctx: LivePreviewTerminalContext): HubEntry {
    let entry = this.entries.get(ctx.address)
    if (!entry) {
      const norm = normalizeHerdrEngine(ctx.engine)
      entry = makeFreshHubEntry({
        address: ctx.address,
        engine: ctx.engine!,
        source: norm === 'vela' ? 'structured' : 'pty',
        gen: 0,
        baseTotalLines: ctx.totalLines,
        baseLastMessageId: ctx.lastMessageId,
        turn: ctx.turn,
        structuredActive: false,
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
        if (this.entries.get(address) === entry) {
          this.clear(address)
        }
      }, ttl)
      entry.settlingTimer.unref?.()
    }
  }

  private handleStreamFrame(
    address: string,
    frame: LivePreviewStreamFrame,
  ): void {
    if (this.disposed || this.paused) return
    const entry = this.entries.get(address)
    if (!entry) {
      this.stream?.close(address)
      return
    }
    if (entry.structuredActive) return
    const ctx = this.opts.getContext(address)
    if (
      !ctx ||
      !this.canTrack(ctx) ||
      entry.turn !== ctx.turn ||
      entry.engine !== ctx.engine
    ) {
      this.sync(address)
      return
    }
    applyPtyScreenSnapshot(
      this.ptyHost,
      address,
      entry,
      ctx,
      frame.text,
      frame.isAltBuffer,
    )
  }

  private emitClear(address: string, entry: HubEntry): void {
    entry.text = null
    entry.thinking = null
    entry.phase = null
    this.opts.onPreview(this.makeUpdate(address, entry, null, null, 'settling'))
  }

  private emitUpdate(
    address: string,
    entry: HubEntry,
    text: string | null,
    thinking: string | null,
    phase: HerdrLivePreviewPhase,
  ): void {
    this.opts.onPreview(this.makeUpdate(address, entry, text, thinking, phase))
  }

  private makeUpdate(
    terminal: string,
    entry: HubEntry,
    text: string | null,
    thinking: string | null,
    phase: HerdrLivePreviewPhase,
  ): HerdrLivePreviewUpdate {
    return buildLivePreviewUpdate(
      terminal,
      entry,
      text,
      thinking,
      phase,
      this.opts.now ?? Date.now,
    )
  }
}

/** Creates the unified `HerdrLiveStreamHub` wired to `HerdrClient` attach/readScreen capabilities. */
export function createTranscriptLiveStreamHub(input: {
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
}): HerdrLiveStreamHub {
  const hasRead = typeof input.client.readScreen === 'function'
  const hasAttach = typeof input.client.attach === 'function'
  return new HerdrLiveStreamHub({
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
}
