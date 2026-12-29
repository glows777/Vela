/**
 * `10s` `chatMissGrace` disconnect anti-blanking controller for `HerdrTranscriptService`.
 *
 * Retains the last valid transcript state across transient `herdr-core` reconnects,
 * `pane_not_found` / `terminal_not_found`, `read_failed`, or brief empty-snapshot
 * hiccups for up to `10_000 ms`, clearing immediately only when the terminal is
 * explicitly closed/archived by the user or the miss persists past the grace window.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  CHAT_MISS_GRACE_MS,
  evaluateChatMissGrace,
} from '../../shared/herdr-ops.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import {
  executeBackgroundRefresh,
  persistAutoSessionLabel,
  resolveBindingForLoad,
  type TranscriptCacheEntry,
} from './transcript-load.ts'
import {
  manualBindingKeyOf,
  reconcileWatchedSnapshot,
  unboundTranscriptState,
  type WatchEntry,
} from './transcript-watch.ts'
import type { VelaMessagesFetcher } from './vela-remote.ts'

type MissEntry = {
  sinceMs: number
  timer?: ReturnType<typeof setTimeout>
  lastReason: string
}

function isPopulatedTranscriptState(
  state: HerdrTranscriptState<Message> | undefined,
): state is HerdrTranscriptState<Message> {
  if (!state) return false
  if (state.messages.length > 0) return true
  return state.binding.kind === 'file' || state.binding.kind === 'vela-rpc'
}

function isTransientMissState(
  state: HerdrTranscriptState<Message>,
  terminal?: Pick<HerdrTerminal, 'foreground' | 'labels'>,
): string | null {
  if (state.binding.kind === 'unbound') {
    const reason = state.binding.reason || 'unbound'
    // Right after herdr-core reconnects, foreground polling may transiently report
    // `foreground: null` (making a shell-hosted agent look like `shell_terminal`).
    if (
      reason === 'shell_terminal' &&
      terminal &&
      (terminal.foreground === null || Boolean(terminal.labels['vela.session']))
    ) {
      return 'pane_not_found'
    }
    return reason
  }
  if (state.error) {
    return 'read_failed'
  }
  if (state.messages.length === 0) {
    return 'empty_page'
  }
  return null
}

export class HerdrChatMissGraceController {
  private readonly graceMs: number
  private readonly now: () => number
  private readonly active = new Map<string, MissEntry>()
  private readonly explicitlyClosed = new Set<string>()
  private disposed = false

  constructor(options?: { graceMs?: number; now?: () => number }) {
    this.graceMs = Math.max(0, options?.graceMs ?? CHAT_MISS_GRACE_MS)
    this.now = options?.now ?? (() => Date.now())
  }

  /** Marks `address` explicitly closed/removed so grace is bypassed immediately. */
  markExplicitlyClosed(address: string): void {
    this.explicitlyClosed.add(address)
    this.clear(address)
  }

  /** Clears explicit-close suppression when a terminal address is freshly observed/reused. */
  clearExplicitlyClosed(address: string): void {
    this.explicitlyClosed.delete(address)
  }

  isExplicitlyClosed(address: string): boolean {
    return this.explicitlyClosed.has(address)
  }

  hasPendingMiss(address: string): boolean {
    return this.active.has(address)
  }

  /** Clears any active miss grace window when valid transcript content arrives. */
  clear(address: string): void {
    const entry = this.active.get(address)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    this.active.delete(address)
  }

  /**
   * Decides whether to hold the last valid transcript state during a transient miss
   * and arms a single deadline timer to invoke `onExpire` if the miss persists past
   * `graceMs`.
   */
  holdOrExpire(input: {
    address: string
    reason: string
    hasValidContent: boolean
    onExpire: (reason: string) => void
  }): boolean {
    if (this.disposed) return false
    const existing = this.active.get(input.address)
    const decision = evaluateChatMissGrace({
      hasValidContent: input.hasValidContent,
      explicitlyClosed: this.explicitlyClosed.has(input.address),
      reason: input.reason,
      missSinceMs: existing?.sinceMs ?? null,
      nowMs: this.now(),
      graceMs: this.graceMs,
    })
    if (!decision.keep) {
      this.clear(input.address)
      return false
    }
    const entry: MissEntry = existing ?? {
      sinceMs: decision.missSinceMs,
      lastReason: input.reason,
    }
    entry.lastReason = input.reason
    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        if (this.disposed || this.active.get(input.address) !== entry) return
        this.active.delete(input.address)
        input.onExpire(entry.lastReason)
      }, decision.remainingMs)
      entry.timer.unref?.()
    }
    this.active.set(input.address, entry)
    return true
  }

  dispose(): void {
    this.disposed = true
    for (const entry of this.active.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    this.active.clear()
    this.explicitlyClosed.clear()
  }
}

/**
 * Reconciles watched transcripts against `snapshot` while honoring the `10s`
 * `chatMissGrace` window across transient disconnects and missing-terminal hiccups.
 */
export function reconcileWatchedWithMissGrace(input: {
  snapshot: HerdrSnapshot
  watched: Map<string, WatchEntry>
  missGrace: HerdrChatMissGraceController
  getCachedState: (address: string) => HerdrTranscriptState<Message> | undefined
  isPresentNow: (address: string) => boolean
  unwatchAndEmitMissing: (address: string, reason: string) => void
  onRefresh: (address: string, forceRebind: boolean) => void
  onSyncLivePreview: (address: string) => void
  onSyncRemotePoll: (address: string) => void
}): void {
  const { snapshot, watched, missGrace } = input
  const holdMissing = (address: string, reason: string): boolean =>
    missGrace.holdOrExpire({
      address,
      reason,
      hasValidContent: isPopulatedTranscriptState(
        input.getCachedState(address),
      ),
      onExpire: (expiredReason) => {
        if (input.isPresentNow(address)) return
        input.unwatchAndEmitMissing(address, expiredReason)
      },
    })

  if (snapshot.connection !== 'connected') {
    for (const address of [...watched.keys()]) {
      if (!holdMissing(address, 'disconnected')) {
        input.unwatchAndEmitMissing(address, 'terminal_not_found')
      }
    }
    return
  }

  for (const terminal of snapshot.terminals) {
    missGrace.clearExplicitlyClosed(terminal.address)
  }
  if (watched.size === 0) return

  reconcileWatchedSnapshot({
    snapshot,
    watched,
    onMissing: (address) => {
      if (holdMissing(address, 'terminal_not_found')) return
      input.unwatchAndEmitMissing(address, 'terminal_not_found')
    },
    onBindingOrTurnChanged: (address) => {
      missGrace.clear(address)
      input.onRefresh(address, true)
      input.onSyncLivePreview(address)
    },
    onSteady: (address) => {
      if (missGrace.hasPendingMiss(address)) {
        missGrace.clear(address)
        input.onRefresh(address, true)
      }
      input.onSyncLivePreview(address)
      input.onSyncRemotePoll(address)
    },
  })
}

function resolveLoadedStateWithMissGrace<
  TCached extends { state: HerdrTranscriptState<Message> },
>(input: {
  address: string
  terminal?: Pick<HerdrTerminal, 'foreground' | 'labels'>
  loadedState: HerdrTranscriptState<Message>
  prevCached: TCached | undefined
  missGrace: HerdrChatMissGraceController
  restoreCached: (cached: TCached) => void
  onExpireRefresh: () => void
}): HerdrTranscriptState<Message> {
  const missReason = isTransientMissState(input.loadedState, input.terminal)
  if (
    missReason &&
    input.prevCached &&
    isPopulatedTranscriptState(input.prevCached.state) &&
    input.missGrace.holdOrExpire({
      address: input.address,
      reason: missReason,
      hasValidContent: true,
      onExpire: input.onExpireRefresh,
    })
  ) {
    input.restoreCached(input.prevCached)
    return input.prevCached.state
  }
  if (!missReason) input.missGrace.clear(input.address)
  return input.loadedState
}

/** Runs a background cache refresh and commits only when valid and outside miss grace. */
export async function runBackgroundTranscriptRefresh(input: {
  address: string
  expectedBindingKey: string
  allowRebind: boolean
  findTerminal: (
    address: string,
  ) => import('../../shared/herdr.ts').HerdrTerminal | undefined
  getCached: (address: string) => TranscriptCacheEntry | undefined
  getManual: (address: string) => ManualBinding | undefined
  io: TranscriptIO
  pageSize?: number
  fetchVelaMessages?: VelaMessagesFetcher
  getSessionTitle?: (address: string) => string | undefined
  isStopped: () => boolean
  hasInFlightRefresh: (address: string) => boolean
  missGrace: HerdrChatMissGraceController
  labelFn?: (
    address: string,
    labels: Record<string, string>,
  ) => Promise<unknown>
  persistedSessionLabels: Set<string>
  onBindingResolved?: (
    terminal: import('../../shared/herdr.ts').HerdrTerminal,
    binding: SessionBinding,
  ) => void
  onClearLivePreview: (address: string) => void
  onTouchCache: (address: string, entry: TranscriptCacheEntry) => void
  onEnsureWatchedIfDesired: (
    terminal: import('../../shared/herdr.ts').HerdrTerminal,
    binding: SessionBinding,
    state: HerdrTranscriptState<Message>,
  ) => void
  transformEmitState?: (
    address: string,
    bindingKey: string,
    state: HerdrTranscriptState<Message>,
  ) => HerdrTranscriptState<Message>
  onEmitIfChanged: (state: HerdrTranscriptState<Message>) => void
  onSyncLivePreview: (address: string) => void
  onExpireRefresh: () => void
}): Promise<void> {
  const initialCached = input.getCached(input.address)
  const manual = input.getManual(input.address)
  const expectedManualKey = manualBindingKeyOf(manual)
  const result = await executeBackgroundRefresh({
    expectedBindingKey: input.expectedBindingKey,
    terminal: input.findTerminal(input.address),
    cached: initialCached,
    manual,
    allowRebind: input.allowRebind,
    io: input.io,
    pageSize: input.pageSize,
    fetchVelaMessages: input.fetchVelaMessages,
    getSessionTitle: input.getSessionTitle,
    isAborted: input.isStopped,
    getCurrentCached: () => input.getCached(input.address),
  })
  const latestTerminal = input.findTerminal(input.address)
  if (
    !result ||
    !latestTerminal ||
    input.isStopped() ||
    input.hasInFlightRefresh(input.address) ||
    input.getCached(input.address) !== initialCached ||
    manualBindingKeyOf(input.getManual(input.address)) !== expectedManualKey
  ) {
    return
  }
  if (result.bindingChanged) {
    initialCached?.reader?.invalidatePrefetch()
    input.onClearLivePreview(input.address)
    input.onBindingResolved?.(latestTerminal, result.binding)
    persistAutoSessionLabel({
      terminal: latestTerminal,
      binding: result.binding,
      labelFn: input.labelFn as Parameters<
        typeof persistAutoSessionLabel
      >[0]['labelFn'],
      persisted: input.persistedSessionLabels,
    })
  }
  const nextState = resolveLoadedStateWithMissGrace({
    address: input.address,
    terminal: latestTerminal,
    loadedState: result.state,
    prevCached: initialCached,
    missGrace: input.missGrace,
    restoreCached: (cached) => input.onTouchCache(input.address, cached),
    onExpireRefresh: input.onExpireRefresh,
  })
  if (nextState !== result.state) return
  input.onTouchCache(input.address, result.entry)
  input.onEnsureWatchedIfDesired(latestTerminal, result.binding, result.state)
  const view = input.transformEmitState
    ? input.transformEmitState(
        input.address,
        result.entry.bindingKey,
        result.state,
      )
    : result.state
  input.onEmitIfChanged(
    result.bindingChanged ? view : { ...view, backgroundRefresh: true },
  )
  input.onSyncLivePreview(input.address)
}

function resolveMissingTerminalWithMissGrace(input: {
  address: string
  prevCached: TranscriptCacheEntry | undefined
  missGrace: HerdrChatMissGraceController
  isDisposed: () => boolean
  isPresentNow: () => boolean
  unwatch: () => void
  emitMissing: (state: HerdrTranscriptState<Message>) => void
}): HerdrTranscriptState<Message> {
  const held = input.missGrace.holdOrExpire({
    address: input.address,
    reason: 'terminal_not_found',
    hasValidContent: isPopulatedTranscriptState(input.prevCached?.state),
    onExpire: (reason) => {
      if (input.isDisposed() || input.isPresentNow()) return
      input.unwatch()
      input.emitMissing(unboundTranscriptState(input.address, reason))
    },
  })
  if (held && input.prevCached) return input.prevCached.state
  input.unwatch()
  return unboundTranscriptState(input.address, 'terminal_not_found')
}

/** Loads transcript state for `address` with `chatMissGrace` missing/empty-page protection. */
export async function executeGuardedTranscriptLoad(input: {
  address: string
  watchMode: 'start' | 'refresh' | 'none'
  forceRebind: boolean
  isDisposed: () => boolean
  findTerminal: (
    address: string,
  ) => import('../../shared/herdr.ts').HerdrTerminal | undefined
  prevCached: TranscriptCacheEntry | undefined
  manual: ManualBinding | undefined
  io: TranscriptIO
  labelFn?: (
    address: string,
    labels: Record<string, string>,
  ) => Promise<unknown>
  persistedSessionLabels: Set<string>
  missGrace: HerdrChatMissGraceController
  onBindingResolved?: (
    terminal: import('../../shared/herdr.ts').HerdrTerminal,
    binding: SessionBinding,
  ) => void
  loadForBinding: (
    terminal: import('../../shared/herdr.ts').HerdrTerminal,
    binding: SessionBinding,
  ) => Promise<HerdrTranscriptState<Message>>
  restoreCached: (cached: TranscriptCacheEntry) => void
  onExpireRefresh: () => void
  unwatch: () => void
  emitMissing: (state: HerdrTranscriptState<Message>) => void
  onEnsureWatched: (
    terminal: import('../../shared/herdr.ts').HerdrTerminal,
    binding: SessionBinding,
    state: HerdrTranscriptState<Message>,
  ) => void
}): Promise<HerdrTranscriptState<Message>> {
  if (input.isDisposed())
    return unboundTranscriptState(input.address, 'disposed')
  const terminal = input.findTerminal(input.address)
  if (!terminal) {
    return resolveMissingTerminalWithMissGrace({
      address: input.address,
      prevCached: input.prevCached,
      missGrace: input.missGrace,
      isDisposed: input.isDisposed,
      isPresentNow: () => Boolean(input.findTerminal(input.address)),
      unwatch: input.unwatch,
      emitMissing: input.emitMissing,
    })
  }
  const { binding, reused } = await resolveBindingForLoad({
    terminal,
    cached: input.prevCached,
    manual: input.manual,
    watchMode: input.watchMode,
    forceRebind: input.forceRebind,
    io: input.io,
    labelFn: input.labelFn as Parameters<
      typeof resolveBindingForLoad
    >[0]['labelFn'],
    persisted: input.persistedSessionLabels,
  })
  if (!reused) input.onBindingResolved?.(terminal, binding)
  const state = await input.loadForBinding(terminal, binding)
  const guarded = resolveLoadedStateWithMissGrace({
    address: input.address,
    terminal,
    loadedState: state,
    prevCached: input.prevCached,
    missGrace: input.missGrace,
    restoreCached: input.restoreCached,
    onExpireRefresh: input.onExpireRefresh,
  })
  input.onEnsureWatched(terminal, binding, guarded)
  return guarded
}

/** Single-flight watched refresh runner with queued force-rebind coalescing. */
export async function runWatchedTranscriptRefresh(input: {
  address: string
  forceRebind: boolean
  isActive: () => boolean
  inFlight: Set<string>
  queued: Map<string, boolean>
  load: (forceRebind: boolean) => Promise<HerdrTranscriptState<Message>>
  onEmit: (state: HerdrTranscriptState<Message>) => void
  onSyncLivePreview: () => void
  onSyncRemotePoll: () => void
}): Promise<void> {
  if (!input.isActive()) return
  if (input.inFlight.has(input.address)) {
    const prev = input.queued.get(input.address) ?? false
    input.queued.set(input.address, prev || input.forceRebind)
    return
  }
  input.inFlight.add(input.address)
  try {
    const state = await input.load(input.forceRebind)
    if (input.isActive()) {
      input.onEmit(state)
      input.onSyncLivePreview()
    }
  } catch {
    // Errors are surfaced inside HerdrTranscriptState.error.
  } finally {
    input.inFlight.delete(input.address)
    const queuedForceRebind = input.queued.get(input.address)
    if (
      queuedForceRebind !== undefined &&
      input.queued.delete(input.address) &&
      input.isActive()
    ) {
      void runWatchedTranscriptRefresh({
        ...input,
        forceRebind: queuedForceRebind,
      })
    } else {
      input.onSyncRemotePoll()
    }
  }
}
