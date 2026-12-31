/** Main-process Herdr transcript service. */

import { homedir } from 'node:os'
import type { StreamDeltaEvent } from '@glows777/vela'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrLivePreview,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptCandidate,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { type LocalVelaCandidatesLister, listCandidates } from './binding.ts'
import { CodexSessionResetTracker } from './codex-left-session.ts'
import {
  handleTranscriptNotifySent,
  prepareManualTranscriptBind,
} from './codex-session-reset.ts'
import {
  buildLivePreviewContext,
  dispatchLocalVelaSessionChanged,
  dispatchLocalVelaStreamDelta,
} from './live-preview-context.ts'
import {
  createTranscriptLiveStreamHub,
  type HerdrLiveStreamHub,
} from './live-stream-hub.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import {
  invalidateRemoteMachineLook,
  syncRemoteLookInvalidation,
} from './remote-look.ts'
import type {
  HerdrSlashEchoTracker,
  PreSendSlashEchoSnapshot,
} from './slash-echo.ts'
import {
  buildCommittedTranscriptMeta,
  createServiceSlashEchoTracker,
  type HerdrTranscriptServiceOptions,
  type InFlightEarlierEntry,
  loadTranscriptForBinding,
  resolveActiveTerminalBinding,
  resolveTranscriptTimingOptions,
  resumePausedWatchedAddresses,
  runServiceGetTranscript,
  runServiceLoadEarlier,
  type TranscriptCacheEntry,
} from './transcript-load.ts'
import {
  executeGuardedTranscriptLoad,
  HerdrChatMissGraceController,
  reconcileWatchedWithMissGrace,
  runBackgroundTranscriptRefresh,
  runWatchedTranscriptRefresh,
} from './transcript-miss-grace.ts'
import { createClientIO } from './transcript-store/io.ts'
import {
  manualBindingKeyOf,
  type ResolvedActiveBinding,
  stateSignature,
  terminalBindingSignature,
  toBindingTerminal,
  unboundTranscriptState,
} from './transcript-store/state.ts'
import {
  clearCollections,
  invalidateCachedPrefetches,
  TranscriptWatchRegistry,
  touchTranscriptCache,
} from './transcript-watch.ts'
import type { VelaMessagesFetcher } from './vela-remote.ts'

export type { HerdrTranscriptServiceOptions, VelaMessagesFetcher }

const MAX_CACHE_ENTRIES = 32
type TranscriptState = HerdrTranscriptState<Message>
type TranscriptListener = (s: TranscriptState) => void
type LivePreviewListener = (p: HerdrLivePreview) => void

export class HerdrTranscriptService {
  private readonly client: HerdrTranscriptServiceOptions['client']
  private readonly labelFn?: HerdrTranscriptServiceOptions['client']['label']
  private readonly fetchVelaMessages?: VelaMessagesFetcher
  private readonly listLocalVelaCandidates?: LocalVelaCandidatesLister
  private readonly io: TranscriptIO
  private readonly pageSize?: number
  private readonly timing: ReturnType<typeof resolveTranscriptTimingOptions>
  private readonly onBindingResolved?: HerdrTranscriptServiceOptions['onBindingResolved']
  private readonly getSessionTitle?: HerdrTranscriptServiceOptions['getSessionTitle']
  private readonly cache = new Map<string, TranscriptCacheEntry>()
  private readonly manualBindings = new Map<string, ManualBinding>()
  private readonly watches = new TranscriptWatchRegistry()
  private readonly backgroundRefreshes = new Set<string>()
  private readonly inFlightLoads = new Map<string, Promise<TranscriptState>>()
  private readonly inFlightVelaEarlier = new Map<string, InFlightEarlierEntry>()
  private readonly persistedSessionLabels = new Set<string>()
  private readonly lastEmittedSig = new Map<string, string>()
  private readonly remoteProcessSig = new Map<string, string>()
  private readonly listeners = new Set<TranscriptListener>()
  private readonly livePreviewListeners = new Set<LivePreviewListener>()
  private readonly liveStreamHub: HerdrLiveStreamHub
  private readonly missGrace: HerdrChatMissGraceController
  private readonly slashEcho: HerdrSlashEchoTracker
  private readonly codexResets = new CodexSessionResetTracker()
  private readonly unsubscribeClient: () => void
  private paused = false
  private disposed = false

  constructor(options: HerdrTranscriptServiceOptions) {
    this.client = options.client
    this.labelFn = options.client.label?.bind(options.client)
    this.fetchVelaMessages = options.fetchVelaMessages
    this.listLocalVelaCandidates = options.listLocalVelaCandidates
    this.pageSize = options.pageSize
    this.timing = resolveTranscriptTimingOptions(options)
    this.onBindingResolved = options.onBindingResolved
    this.getSessionTitle = options.getSessionTitle
    const homeDir = this.timing.homeDir || homedir()
    const baseIo =
      options.io ??
      createClientIO(options.client, homeDir, this.timing.agyDataDir)
    this.io = {
      ...baseIo,
      getCodexLeftSession: (a) =>
        this.codexResets.get(a) ?? baseIo.getCodexLeftSession?.(a),
    }
    this.liveStreamHub = createTranscriptLiveStreamHub({
      client: options.client,
      findTerminal: (a) => this.findTerminal(a),
      isStopped: () => this.disposed || this.paused,
      getContext: (a) => this.livePreviewContext(a),
      onPreview: (p) => {
        for (const listener of this.livePreviewListeners) listener(p)
      },
      onSettlingRefresh: (a) => this.refreshIfWatched(a),
      localSettlingTtlMs: options.livePreviewSettlingTtlMs,
    })
    this.missGrace = new HerdrChatMissGraceController({
      graceMs: options.missGraceMs,
      now: options.now,
    })
    this.slashEcho = createServiceSlashEchoTracker({
      readScreen: (a) => this.io.readScreen?.(a) ?? Promise.resolve(null),
      getCached: (a) => this.cache.get(a),
      isActive: () => !this.disposed && !this.paused,
      emit: (s) => this.emitIfChanged(s),
      waitMs: options.slashEchoWaitMs,
    })
    syncRemoteLookInvalidation(
      this.io,
      this.remoteProcessSig,
      this.client.getSnapshot(),
    )
    this.unsubscribeClient = this.client.subscribe((s) =>
      this.handleSnapshot(s),
    )
  }

  /** Marks a terminal explicitly removed/closed so `chatMissGrace` clears immediately. */
  markTerminalClosed(address: string): void {
    this.codexResets.clear(address)
    this.missGrace.markExplicitlyClosed(address)
    if (!this.watches.watched.has(address)) return
    this.unwatch(address)
    this.emitIfChanged(unboundTranscriptState(address, 'terminal_not_found'))
  }

  hasPendingMissGrace(address: string): boolean {
    return this.missGrace.hasPendingMiss(address)
  }

  onUpdate(fn: TranscriptListener): () => void {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  onLivePreview(fn: LivePreviewListener): () => void {
    this.livePreviewListeners.add(fn)
    return () => void this.livePreviewListeners.delete(fn)
  }

  getTranscript(
    address: string,
    watch = false,
    fresh = false,
  ): Promise<TranscriptState> {
    return runServiceGetTranscript({
      address,
      watch,
      fresh,
      isDisposed: () => this.disposed,
      markDesiredWatch: () => this.watches.markDesired(address),
      isWatchStillDesired: (gen) =>
        this.watches.isStillDesired(address, this.disposed, gen),
      isWatched: () => this.watches.watched.has(address),
      findTerminal: () => this.findTerminal(address),
      getCached: () => this.cache.get(address),
      getManual: () => this.manualBindings.get(address),
      inFlightLoads: this.inFlightLoads,
      lastEmittedSig: this.lastEmittedSig,
      applyEcho: (e, s) => this.applyEcho(address, e, s),
      ensureWatched: (t, b, s) => this.ensureWatched(t, b, s),
      touchCache: (e) => this.touchCache(address, e),
      refreshCachedInBackground: (k, r) =>
        void this.refreshCachedInBackground(address, k, r),
      loadFresh: (m, g, r) => this.loadTranscript(address, m, g, r),
    })
  }

  loadEarlier(address: string): Promise<TranscriptState> {
    const cached = this.cache.get(address)
    if (!cached) {
      return this.getTranscript(address, this.watches.watched.has(address))
    }
    return runServiceLoadEarlier({
      address,
      cached,
      terminal: this.findTerminal(address),
      io: this.io,
      fetchVelaMessages: this.fetchVelaMessages,
      inFlightVelaEarlier: this.inFlightVelaEarlier,
      isDisposed: () => this.disposed,
      getCurrent: () => this.cache.get(address),
      touchCache: (e) => this.touchCache(address, e),
      applyEcho: (e, s) => this.applyEcho(address, e, s),
      emitIfChanged: (s) => this.emitIfChanged(s),
      schedulePrefetchNow: () => this.scheduleEarlierPrefetch(address, 0),
    })
  }

  async listCandidates(address: string): Promise<HerdrTranscriptCandidate[]> {
    const terminal = this.findTerminal(address)
    if (!terminal) return []
    return listCandidates(toBindingTerminal(terminal), this.io, undefined, {
      listLocalVelaCandidates: this.listLocalVelaCandidates,
    })
  }

  getCachedBinding(address: string): SessionBinding | null {
    const t = this.findTerminal(address)
    const c = this.cache.get(address)
    return t && c && c.bindingSig === terminalBindingSignature(t)
      ? c.binding
      : null
  }

  async resolveActiveBinding(
    address: string,
  ): Promise<ResolvedActiveBinding | null> {
    if (this.disposed) return null
    const terminal = this.findTerminal(address)
    if (!terminal) return null
    return resolveActiveTerminalBinding({
      terminal,
      cached: this.cache.get(address),
      manual: this.manualBindings.get(address),
      io: this.io,
      labelFn: this.labelFn,
      persisted: this.persistedSessionLabels,
    })
  }

  async bindTranscript(
    address: string,
    sessionId: string,
    path: string,
  ): Promise<TranscriptState> {
    prepareManualTranscriptBind({
      address,
      terminal: this.findTerminal(address),
      sessionId,
      path,
      io: this.io,
      codexResets: this.codexResets,
      manualBindings: this.manualBindings,
      cache: this.cache,
      inFlightLoads: this.inFlightLoads,
      inFlightVelaEarlier: this.inFlightVelaEarlier,
      clearTransient: (a) => this.clearTransient(a),
    })
    const state = await this.getTranscript(
      address,
      this.watches.desired.has(address),
    )
    this.emit(state)
    return state
  }

  /** Schedules a 2.5s terminal screen-echo fallback after sending a non-JSONL slash command. */
  scheduleSlashEcho(address: string, pre: PreSendSlashEchoSnapshot): void {
    if (!this.disposed) this.slashEcho.schedule(address, pre)
  }

  /** Nudges an actively watched terminal after `terminal.send` (and unbinds stale Codex rollouts on `/new` or `/clear`). */
  notifySent(address: string, sentText?: string): void {
    if (this.disposed) return
    handleTranscriptNotifySent({
      address,
      sentText,
      paused: this.paused,
      terminal: this.findTerminal(address),
      codexResets: this.codexResets,
      io: this.io,
      cache: this.cache,
      manualBindings: this.manualBindings,
      persistedSessionLabels: this.persistedSessionLabels,
      inFlightLoads: this.inFlightLoads,
      watched: this.watches.watched,
      delaysMs: this.timing.sendNudgeDelaysMs,
      isActive: () =>
        this.watches.isActive(address, this.disposed, this.paused),
      clearTransient: (a) => {
        this.missGrace.clear(a)
        this.clearTransient(a)
      },
      onLiveStreamNotifySent: (a) => this.liveStreamHub.notifySent(a),
      labelFn: this.labelFn,
      onRefresh: () => void this.refreshWatched(address, true),
    })
  }

  /** Pipes live local `vela daemon` stream deltas into `HERDR_LIVE_PREVIEW` for watched terminals. */
  notifyVelaStreamDelta(delta: StreamDeltaEvent): void {
    if (this.disposed || this.paused) return
    dispatchLocalVelaStreamDelta({ delta, ...this.velaDispatchBase() })
  }

  /** Triggers a debounced refresh for any watched local `vela-rpc` terminal bound to `sessionId`. */
  notifyVelaSessionChanged(sessionId: string): void {
    if (this.disposed || this.paused || !sessionId) return
    dispatchLocalVelaSessionChanged({
      sessionId,
      ...this.velaDispatchBase(),
      onRefresh: (a) => this.scheduleLocalRefresh(a),
    })
  }

  unwatch(address: string): void {
    this.watches.unwatch(address, (a) => this.clearWatchedAddress(a))
  }

  unwatchAll(): void {
    this.watches.unwatchAll((a) => this.clearWatchedAddress(a))
  }

  /** Suspend active watchers while windows are hidden, and resume them on reopen. */
  setPaused(paused: boolean): void {
    if (this.disposed) return
    this.paused = paused
    this.liveStreamHub.setPaused(paused)
    if (paused) {
      invalidateCachedPrefetches(this.cache.values())
      this.watches.suspendAll()
      return
    }
    resumePausedWatchedAddresses({
      pausedAddresses: this.watches.pausedAddresses,
      desiredWatched: this.watches.desired,
      bumpWatchGen: (a) => this.watches.bumpGen(a),
      isValidGen: (a, gen) =>
        !this.paused && this.watches.isStillDesired(a, this.disposed, gen),
      load: (a, gen) => this.loadTranscript(a, 'start', gen),
      emit: (s) => this.emitIfChanged(s),
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.missGrace.dispose()
    this.unsubscribeClient()
    invalidateRemoteMachineLook(this.io)
    this.liveStreamHub.dispose()
    this.slashEcho.dispose()
    this.codexResets.clearAll()
    this.unwatchAll()
    invalidateCachedPrefetches(this.cache.values())
    this.watches.clearAll()
    clearCollections([
      this.cache,
      this.manualBindings,
      this.backgroundRefreshes,
      this.inFlightLoads,
      this.inFlightVelaEarlier,
      this.persistedSessionLabels,
      this.lastEmittedSig,
      this.remoteProcessSig,
      this.livePreviewListeners,
      this.listeners,
    ])
  }

  private clearWatchedAddress(address: string): void {
    this.missGrace.clear(address)
    this.liveStreamHub.unwatch(address)
    this.slashEcho.clearTerminal(address)
    this.cache.get(address)?.reader?.invalidatePrefetch()
  }

  private clearTransient(address: string): void {
    this.liveStreamHub.clear(address)
    this.slashEcho.clearTerminal(address)
  }

  private sharedLoadDeps() {
    return {
      findTerminal: (a: string) => this.findTerminal(a),
      io: this.io,
      labelFn: this.labelFn,
      persistedSessionLabels: this.persistedSessionLabels,
      missGrace: this.missGrace,
      onBindingResolved: this.onBindingResolved,
    }
  }

  private velaDispatchBase() {
    return {
      watchedAddresses: this.watches.watched.keys(),
      getCached: (a: string) => this.cache.get(a),
      findTerminal: (a: string) => this.findTerminal(a),
      isLocal: (m: string | null) => this.io.isLocal(m),
      hub: this.liveStreamHub,
    }
  }

  private loadTranscript(
    address: string,
    watchMode: 'start' | 'refresh' | 'none',
    expectedWatchGen?: number,
    forceRebind = true,
  ): Promise<TranscriptState> {
    return executeGuardedTranscriptLoad({
      ...this.sharedLoadDeps(),
      address,
      watchMode,
      forceRebind,
      isDisposed: () => this.disposed,
      prevCached: this.cache.get(address),
      manual: this.manualBindings.get(address),
      loadForBinding: (t, b) => this.loadForBinding(t, b),
      restoreCached: (c) => this.touchCache(address, c),
      onExpireRefresh: () => this.refreshIfWatched(address, true),
      unwatch: () => this.unwatch(address),
      emitMissing: (s) => this.emitIfChanged(s),
      onEnsureWatched: (terminal, binding, guarded) => {
        const ok = this.watches.isStillDesired(
          address,
          this.disposed,
          expectedWatchGen,
        )
        if (
          (watchMode === 'start' && ok) ||
          (watchMode === 'refresh' &&
            ok &&
            this.watches.isActive(address, this.disposed, this.paused))
        ) {
          this.ensureWatched(
            terminal,
            binding,
            guarded,
            watchMode === 'refresh',
          )
        }
      },
    })
  }

  private refreshIfWatched(address: string, forceRebind = false): void {
    if (this.watches.isActive(address, this.disposed, this.paused)) {
      void this.refreshWatched(address, forceRebind)
    }
  }

  private async refreshCachedInBackground(
    address: string,
    expectedBindingKey: string,
    allowRebind: boolean,
  ): Promise<void> {
    if (this.disposed || this.paused || this.backgroundRefreshes.has(address))
      return
    this.backgroundRefreshes.add(address)
    try {
      await runBackgroundTranscriptRefresh({
        ...this.sharedLoadDeps(),
        address,
        expectedBindingKey,
        allowRebind,
        getCached: (a) => this.cache.get(a),
        getManual: (a) => this.manualBindings.get(a),
        pageSize: this.pageSize,
        fetchVelaMessages: this.fetchVelaMessages,
        getSessionTitle: this.getSessionTitle,
        isStopped: () => this.disposed || this.paused,
        hasInFlightRefresh: (a) => this.watches.inFlightRefreshes.has(a),
        onClearLivePreview: (a) => this.clearTransient(a),
        onTouchCache: (a, entry) => this.touchCache(a, entry),
        onEnsureWatchedIfDesired: (t, b, s) => {
          if (
            this.watches.desired.has(address) &&
            this.watches.watched.has(address)
          ) {
            this.ensureWatched(t, b, s, true)
          }
        },
        transformEmitState: (a, bindingKey, s) =>
          this.applyEcho(a, { bindingKey }, s),
        onEmitIfChanged: (s) => this.emitIfChanged(s),
        onSyncLivePreview: (a) => this.liveStreamHub.sync(a),
        onExpireRefresh: () => this.refreshIfWatched(address, true),
      })
    } catch {
      // Foreground loads surface errors.
    } finally {
      this.backgroundRefreshes.delete(address)
    }
  }

  private findTerminal(address: string): HerdrTerminal | undefined {
    return this.client
      .getSnapshot()
      .terminals.find((t) => t.address === address)
  }

  private async loadForBinding(
    terminal: HerdrTerminal,
    binding: SessionBinding,
  ): Promise<TranscriptState> {
    const address = terminal.address
    const loaded = await loadTranscriptForBinding({
      terminal,
      binding,
      cached: this.cache.get(address),
      getCached: () => this.cache.get(address),
      manualKey: manualBindingKeyOf(this.manualBindings.get(address)),
      io: this.io,
      pageSize: this.pageSize,
      fetchVelaMessages: this.fetchVelaMessages,
      getSessionTitle: this.getSessionTitle,
    })
    this.touchCache(address, loaded.entry)
    return this.applyEcho(address, loaded.entry, loaded.state)
  }

  private applyEcho(
    address: string,
    entry: Pick<TranscriptCacheEntry, 'bindingKey' | 'workspaceCwd'>,
    state: TranscriptState,
  ): TranscriptState {
    const cwd =
      entry.workspaceCwd ??
      this.cache.get(address)?.workspaceCwd ??
      this.findTerminal(address)?.cwd
    return this.slashEcho.applyToState(address, entry.bindingKey, state, cwd)
  }

  private ensureWatched(
    terminal: HerdrTerminal,
    binding: SessionBinding,
    state: TranscriptState,
    deferLivePreviewSync = false,
  ): void {
    const address = terminal.address
    if (this.disposed || !this.watches.desired.has(address)) return
    if (this.paused) {
      this.watches.pausedAddresses.add(address)
      return
    }
    this.watches.syncEntry({
      terminal,
      binding,
      state,
      isLocal: this.io.isLocal(terminal.machine),
      pendingPollMs: this.timing.pendingPollMs,
      onLocalChange: () => this.scheduleLocalRefresh(address),
      onPoll: () => void this.refreshWatched(address),
    })
    if (binding.kind === 'file' && state.hasEarlier) {
      this.scheduleEarlierPrefetch(address, this.timing.prefetchDelayMs)
    }
    this.syncRemoteWorkingPoll(address, false)
    if (!deferLivePreviewSync) this.liveStreamHub.sync(address)
  }

  private scheduleEarlierPrefetch(address: string, delayMs: number): void {
    this.watches.scheduleEarlierPrefetch({
      address,
      stopped: this.disposed || this.paused,
      cached: this.cache.get(address),
      delayMs,
      isStillValid: (r) =>
        this.watches.isActive(address, this.disposed, this.paused) &&
        this.cache.get(address)?.reader === r,
    })
  }

  private scheduleLocalRefresh(address: string): void {
    this.watches.scheduleLocalRefresh(
      address,
      this.disposed || this.paused,
      () => void this.refreshWatched(address),
    )
  }

  private handleSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    syncRemoteLookInvalidation(this.io, this.remoteProcessSig, snapshot)
    if (this.paused) return
    reconcileWatchedWithMissGrace({
      snapshot,
      watched: this.watches.watched,
      missGrace: this.missGrace,
      getCachedState: (a) => this.cache.get(a)?.state,
      isPresentNow: (a) => Boolean(this.findTerminal(a)),
      unwatchAndEmitMissing: (a, r) => {
        if (!this.disposed) {
          this.unwatch(a)
          this.emitIfChanged(unboundTranscriptState(a, r))
        }
      },
      onRefresh: (a, f) => void this.refreshWatched(a, f),
      onSyncLivePreview: (a) => this.liveStreamHub.sync(a),
      onSyncRemotePoll: (a) => this.syncRemoteWorkingPoll(a, true),
    })
  }

  private syncRemoteWorkingPoll(
    address: string,
    allowImmediate: boolean,
    markCompleted = false,
  ): void {
    const terminal = this.findTerminal(address)
    this.watches.syncRemoteWorkingPoll({
      address,
      stopped: this.disposed || this.paused,
      terminal,
      bindingKind: this.cache.get(address)?.binding.kind,
      isLocal: terminal ? this.io.isLocal(terminal.machine) : true,
      throttleMs: this.timing.remoteWorkingPollMs,
      allowImmediate,
      markCompleted,
      onRefresh: () => void this.refreshWatched(address),
    })
  }

  private refreshWatched(address: string, forceRebind = false): Promise<void> {
    return runWatchedTranscriptRefresh({
      address,
      forceRebind,
      isActive: () =>
        this.watches.isActive(address, this.disposed, this.paused),
      inFlight: this.watches.inFlightRefreshes,
      queued: this.watches.queuedRefreshes,
      load: (r) => this.loadTranscript(address, 'refresh', undefined, r),
      onEmit: (s) => this.emitIfChanged(s),
      onSyncLivePreview: () => this.liveStreamHub.sync(address),
      onSyncRemotePoll: () => this.syncRemoteWorkingPoll(address, false, true),
    })
  }

  private emitIfChanged(state: TranscriptState): void {
    const sig = stateSignature(state)
    if (this.lastEmittedSig.get(state.terminal) === sig) return
    this.lastEmittedSig.set(state.terminal, sig)
    this.emit(state)
    this.liveStreamHub.notifyTranscriptCommitted(
      state.terminal,
      buildCommittedTranscriptMeta(state),
    )
  }

  private touchCache(address: string, entry: TranscriptCacheEntry): void {
    touchTranscriptCache(
      this.cache,
      this.lastEmittedSig,
      address,
      entry,
      MAX_CACHE_ENTRIES,
    )
  }

  private livePreviewContext(address: string) {
    const c = this.cache.get(address)
    return buildLivePreviewContext({
      terminal: this.findTerminal(address),
      binding: c?.binding,
      state: c?.state,
      watched: this.watches.watched.has(address),
    })
  }

  private emit(state: TranscriptState): void {
    for (const l of this.listeners) l(state)
  }
}
