/**
 * Main-process Herdr transcript service.
 * Adapts `HerdrClient` + local `fs` to `TranscriptIO`, enforces zero background/idle reads,
 * watches only actively viewed terminals, polls `pending`/empty watched chats until ready,
 * and serves local/remote `vela` CLI sessions via daemon RPC or `vela sessions read`.
 */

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
  executeLoadEarlier,
  type HerdrTranscriptServiceOptions,
  type InFlightEarlierEntry,
  loadTranscriptForBinding,
  resolveActiveTerminalBinding,
  resolveBindingForLoad,
  resolveTranscriptTimingOptions,
  resumePausedWatchedAddresses,
  type TranscriptCacheEntry,
  validateManualBinding,
} from './transcript-load.ts'
import {
  HerdrChatMissGraceController,
  reconcileWatchedWithMissGrace,
  resolveLoadedStateWithMissGrace,
  resolveMissingTerminalWithMissGrace,
  runBackgroundTranscriptRefresh,
  runWatchedTranscriptRefresh,
} from './transcript-miss-grace.ts'
import {
  clearCollections,
  closeWatchEntry,
  createClientIO,
  invalidateCachedPrefetches,
  isReusableTranscriptCache,
  manualBindingKeyOf,
  maybeScheduleEarlierPrefetch,
  type ResolvedActiveBinding,
  scheduleDebouncedRefresh,
  scheduleSendNudgeTimers,
  stateSignature,
  suspendWatchedEntries,
  syncRemoteWorkingTimer,
  syncWatchedEntry,
  terminalBindingSignature,
  toBindingTerminal,
  touchTranscriptCache,
  unboundTranscriptState,
  type WatchEntry,
} from './transcript-watch.ts'
import type { VelaMessagesFetcher } from './vela-remote.ts'

export type { HerdrTranscriptServiceOptions, VelaMessagesFetcher }

const MAX_CACHE_ENTRIES = 32
const LOCAL_WATCH_DEBOUNCE_MS = 50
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
  private readonly watched = new Map<string, WatchEntry>()
  private readonly desiredWatched = new Set<string>()
  private readonly watchGen = new Map<string, number>()
  private readonly pausedAddresses = new Set<string>()
  private readonly backgroundRefreshes = new Set<string>()
  private readonly inFlightLoads = new Map<string, Promise<TranscriptState>>()
  private readonly inFlightVelaEarlier = new Map<string, InFlightEarlierEntry>()
  private readonly inFlightRefreshes = new Set<string>()
  private readonly queuedRefreshes = new Map<string, boolean>()
  private readonly persistedSessionLabels = new Set<string>()
  private readonly lastEmittedSig = new Map<string, string>()
  private readonly remoteProcessSig = new Map<string, string>()
  private readonly listeners = new Set<TranscriptListener>()
  private readonly livePreviewListeners = new Set<LivePreviewListener>()
  private readonly liveStreamHub: HerdrLiveStreamHub
  private readonly missGrace: HerdrChatMissGraceController
  private readonly slashEcho: HerdrSlashEchoTracker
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
    this.io =
      options.io ??
      createClientIO(options.client, homeDir, this.timing.agyDataDir)
    this.liveStreamHub = createTranscriptLiveStreamHub({
      client: options.client,
      findTerminal: (address) => this.findTerminal(address),
      isStopped: () => this.disposed || this.paused,
      getContext: (address) => this.livePreviewContext(address),
      onPreview: (p) => {
        for (const listener of this.livePreviewListeners) listener(p)
      },
      onSettlingRefresh: (address) => this.refreshIfWatched(address),
      localSettlingTtlMs: options.livePreviewSettlingTtlMs,
    })
    this.missGrace = new HerdrChatMissGraceController({
      graceMs: options.missGraceMs,
      now: options.now,
    })
    this.slashEcho = createServiceSlashEchoTracker({
      readScreen: (address) =>
        this.io.readScreen?.(address) ?? Promise.resolve(null),
      getCached: (address) => this.cache.get(address),
      isActive: () => !this.disposed && !this.paused,
      emit: (state) => this.emitIfChanged(state),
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
    this.missGrace.markExplicitlyClosed(address)
    if (!this.watched.has(address)) return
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

  async getTranscript(
    address: string,
    watch = false,
    fresh = false,
  ): Promise<TranscriptState> {
    let expectedWatchGen: number | undefined
    if (watch && !this.disposed) {
      this.desiredWatched.add(address)
      expectedWatchGen = this.bumpWatchGen(address)
    }
    if (!this.disposed && !fresh) {
      const terminal = this.findTerminal(address)
      const cached = this.cache.get(address)
      if (
        terminal &&
        cached &&
        isReusableTranscriptCache(
          terminal,
          cached,
          this.manualBindings.get(address),
        )
      ) {
        const viewState = this.applyEcho(address, cached, cached.state)
        if (watch) {
          this.ensureWatched(terminal, cached.binding, cached.state)
          this.lastEmittedSig.set(address, stateSignature(viewState))
        }
        this.touchCache(address, cached)
        void this.refreshCachedInBackground(
          address,
          cached.bindingKey,
          watch || this.watched.has(address),
        )
        return viewState
      }
    }
    const existingLoad = !fresh ? this.inFlightLoads.get(address) : undefined
    if (existingLoad) {
      const state = await existingLoad
      if (watch && this.isWatchStillDesired(address, expectedWatchGen)) {
        const terminal = this.findTerminal(address)
        const cached = this.cache.get(address)
        if (terminal && cached) {
          this.ensureWatched(terminal, cached.binding, state)
        }
      }
      if (watch) this.lastEmittedSig.set(address, stateSignature(state))
      return state
    }
    const promise = this.loadTranscript(
      address,
      watch ? 'start' : 'none',
      expectedWatchGen,
      watch || !fresh,
    )
    this.inFlightLoads.set(address, promise)
    try {
      const state = await promise
      if (watch) this.lastEmittedSig.set(address, stateSignature(state))
      return state
    } finally {
      if (this.inFlightLoads.get(address) === promise) {
        this.inFlightLoads.delete(address)
      }
    }
  }

  private isWatchStillDesired(address: string, gen?: number): boolean {
    return (
      !this.disposed &&
      this.desiredWatched.has(address) &&
      (gen === undefined || this.watchGen.get(address) === gen)
    )
  }

  private async loadTranscript(
    address: string,
    watchMode: 'start' | 'refresh' | 'none',
    expectedWatchGen?: number,
    forceRebind = true,
  ): Promise<TranscriptState> {
    if (this.disposed) return unboundTranscriptState(address, 'disposed')
    const prevCached = this.cache.get(address)
    const terminal = this.findTerminal(address)
    if (!terminal) {
      return resolveMissingTerminalWithMissGrace({
        address,
        prevCached,
        missGrace: this.missGrace,
        isDisposed: () => this.disposed,
        isPresentNow: () => Boolean(this.findTerminal(address)),
        unwatch: () => this.unwatch(address),
        emitMissing: (state) => this.emitIfChanged(state),
      })
    }

    const { binding, reused } = await resolveBindingForLoad({
      terminal,
      cached: prevCached,
      manual: this.manualBindings.get(address),
      watchMode,
      forceRebind,
      io: this.io,
      labelFn: this.labelFn,
      persisted: this.persistedSessionLabels,
    })
    if (!reused) this.onBindingResolved?.(terminal, binding)

    const state = await this.loadForBinding(terminal, binding)
    const guarded = resolveLoadedStateWithMissGrace({
      address,
      terminal,
      loadedState: state,
      prevCached,
      missGrace: this.missGrace,
      restoreCached: (cached) => this.touchCache(address, cached),
      onExpireRefresh: () => this.refreshIfWatched(address, true),
    })
    const stillDesired = this.isWatchStillDesired(address, expectedWatchGen)
    if (
      (watchMode === 'start' && stillDesired) ||
      (watchMode === 'refresh' &&
        stillDesired &&
        !this.paused &&
        this.watched.has(address))
    ) {
      this.ensureWatched(terminal, binding, guarded, watchMode === 'refresh')
    }
    return guarded
  }

  private refreshIfWatched(address: string, forceRebind = false): void {
    if (!this.disposed && !this.paused && this.watched.has(address)) {
      void this.refreshWatched(address, forceRebind)
    }
  }

  async loadEarlier(address: string): Promise<TranscriptState> {
    const cached = this.cache.get(address)
    if (!cached) return this.getTranscript(address, this.watched.has(address))
    const isVela = cached.binding.kind === 'vela-rpc'
    const existing = isVela ? this.inFlightVelaEarlier.get(address) : undefined
    if (existing?.bindingKey === cached.bindingKey) return existing.promise
    const promise = executeLoadEarlier({
      address,
      cached,
      terminal: this.findTerminal(address),
      io: this.io,
      fetchVelaMessages: this.fetchVelaMessages,
      isDisposed: () => this.disposed,
      getCurrent: () => this.cache.get(address),
    }).then((result) => {
      if (this.disposed || !result.committed || !result.entry) {
        return result.state
      }
      this.touchCache(address, result.entry)
      const viewState = this.applyEcho(address, result.entry, result.state)
      this.emitIfChanged(viewState)
      if (result.scheduleFilePrefetch) this.scheduleEarlierPrefetch(address, 0)
      return viewState
    })
    if (!isVela) return promise
    const entry = { bindingKey: cached.bindingKey, promise }
    this.inFlightVelaEarlier.set(address, entry)
    return promise.finally(() => {
      if (this.inFlightVelaEarlier.get(address) === entry) {
        this.inFlightVelaEarlier.delete(address)
      }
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
    const terminal = this.findTerminal(address)
    const manual = validateManualBinding({
      address,
      terminal,
      sessionId,
      path,
      io: this.io,
    })
    if (terminal?.machine) {
      invalidateRemoteMachineLook(this.io, terminal.machine)
    }
    this.manualBindings.set(address, manual)
    this.liveStreamHub.clear(address)
    this.slashEcho.clearTerminal(address)
    this.cache.get(address)?.reader?.invalidatePrefetch()
    this.cache.delete(address)
    this.inFlightLoads.delete(address)
    this.inFlightVelaEarlier.delete(address)
    const state = await this.getTranscript(
      address,
      this.desiredWatched.has(address),
    )
    this.emit(state)
    return state
  }

  /** Schedules a 2.5s terminal screen-echo fallback after sending a non-JSONL slash command. */
  scheduleSlashEcho(address: string, pre: PreSendSlashEchoSnapshot): void {
    if (!this.disposed) this.slashEcho.schedule(address, pre)
  }

  /** Nudges an actively watched terminal after `terminal.send` so the persisted turn surfaces faster. */
  notifySent(address: string): void {
    if (this.disposed || this.paused) return
    const entry = this.watched.get(address)
    if (!entry) return
    this.liveStreamHub.notifySent(address)
    scheduleSendNudgeTimers({
      entry,
      delaysMs: this.timing.sendNudgeDelaysMs,
      getMessages: () => this.cache.get(address)?.state.messages,
      isActive: () =>
        !this.disposed && !this.paused && this.watched.has(address),
      onRefresh: () => void this.refreshWatched(address),
    })
  }

  private velaDispatchBase() {
    return {
      watchedAddresses: this.watched.keys(),
      getCached: (a: string) => this.cache.get(a),
      findTerminal: (a: string) => this.findTerminal(a),
      isLocal: (m: string | null) => this.io.isLocal(m),
      hub: this.liveStreamHub,
    }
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
    this.missGrace.clear(address)
    this.desiredWatched.delete(address)
    this.bumpWatchGen(address)
    this.pausedAddresses.delete(address)
    this.queuedRefreshes.delete(address)
    this.liveStreamHub.unwatch(address)
    this.slashEcho.clearTerminal(address)
    this.cache.get(address)?.reader?.invalidatePrefetch()
    const entry = this.watched.get(address)
    if (!entry) return
    this.watched.delete(address)
    closeWatchEntry(entry)
  }

  unwatchAll(): void {
    for (const address of new Set([
      ...this.desiredWatched,
      ...this.pausedAddresses,
      ...this.watched.keys(),
    ])) {
      this.unwatch(address)
    }
    this.desiredWatched.clear()
    this.pausedAddresses.clear()
    this.queuedRefreshes.clear()
  }

  /** Suspend active watchers while windows are hidden, and resume them on reopen. */
  setPaused(paused: boolean): void {
    if (this.disposed) return
    this.paused = paused
    this.liveStreamHub.setPaused(paused)
    if (paused) {
      this.queuedRefreshes.clear()
      invalidateCachedPrefetches(this.cache.values())
      suspendWatchedEntries(
        this.watched,
        this.desiredWatched,
        this.pausedAddresses,
      )
      return
    }
    resumePausedWatchedAddresses({
      pausedAddresses: this.pausedAddresses,
      desiredWatched: this.desiredWatched,
      bumpWatchGen: (address) => this.bumpWatchGen(address),
      isValidGen: (address, gen) =>
        !this.disposed &&
        !this.paused &&
        this.desiredWatched.has(address) &&
        this.watchGen.get(address) === gen,
      load: (address, gen) => this.loadTranscript(address, 'start', gen),
      emit: (state) => this.emitIfChanged(state),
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
    this.unwatchAll()
    invalidateCachedPrefetches(this.cache.values())
    clearCollections([
      this.watchGen,
      this.cache,
      this.manualBindings,
      this.backgroundRefreshes,
      this.inFlightLoads,
      this.inFlightVelaEarlier,
      this.inFlightRefreshes,
      this.queuedRefreshes,
      this.persistedSessionLabels,
      this.lastEmittedSig,
      this.remoteProcessSig,
      this.livePreviewListeners,
      this.listeners,
    ])
  }

  private bumpWatchGen(address: string): number {
    const next = (this.watchGen.get(address) ?? 0) + 1
    this.watchGen.set(address, next)
    return next
  }

  private async refreshCachedInBackground(
    address: string,
    expectedBindingKey: string,
    allowRebind: boolean,
  ): Promise<void> {
    if (this.disposed || this.paused || this.backgroundRefreshes.has(address)) {
      return
    }
    this.backgroundRefreshes.add(address)
    try {
      await runBackgroundTranscriptRefresh({
        address,
        expectedBindingKey,
        allowRebind,
        findTerminal: (a) => this.findTerminal(a),
        getCached: (a) => this.cache.get(a),
        getManual: (a) => this.manualBindings.get(a),
        io: this.io,
        pageSize: this.pageSize,
        fetchVelaMessages: this.fetchVelaMessages,
        getSessionTitle: this.getSessionTitle,
        isStopped: () => this.disposed || this.paused,
        hasInFlightRefresh: (a) => this.inFlightRefreshes.has(a),
        missGrace: this.missGrace,
        labelFn: this.labelFn,
        persistedSessionLabels: this.persistedSessionLabels,
        onBindingResolved: this.onBindingResolved,
        onClearLivePreview: (a) => {
          this.liveStreamHub.clear(a)
          this.slashEcho.clearTerminal(a)
        },
        onTouchCache: (a, entry) => this.touchCache(a, entry),
        onEnsureWatchedIfDesired: (terminal, binding, state) => {
          if (this.desiredWatched.has(address) && this.watched.has(address)) {
            this.ensureWatched(terminal, binding, state, true)
          }
        },
        transformEmitState: (a, bindingKey, state) =>
          this.applyEcho(a, { bindingKey }, state),
        onEmitIfChanged: (state) => this.emitIfChanged(state),
        onSyncLivePreview: (a) => this.liveStreamHub.sync(a),
        onExpireRefresh: () => this.refreshIfWatched(address, true),
      })
    } catch {
      // Errors surface on foreground loads.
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
    if (this.disposed || !this.desiredWatched.has(address)) return
    if (this.paused) {
      this.pausedAddresses.add(address)
      return
    }
    syncWatchedEntry({
      watched: this.watched,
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
    if (this.disposed || this.paused) return
    maybeScheduleEarlierPrefetch({
      entry: this.watched.get(address),
      cached: this.cache.get(address),
      delayMs,
      isStillValid: (reader) =>
        !this.disposed &&
        !this.paused &&
        this.watched.has(address) &&
        this.cache.get(address)?.reader === reader,
    })
  }

  private scheduleLocalRefresh(address: string): void {
    const entry = this.watched.get(address)
    if (!entry || this.disposed || this.paused) return
    scheduleDebouncedRefresh(entry, LOCAL_WATCH_DEBOUNCE_MS, () => {
      void this.refreshWatched(address)
    })
  }

  private handleSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    syncRemoteLookInvalidation(this.io, this.remoteProcessSig, snapshot)
    if (this.paused) return
    reconcileWatchedWithMissGrace({
      snapshot,
      watched: this.watched,
      missGrace: this.missGrace,
      getCachedState: (address) => this.cache.get(address)?.state,
      isPresentNow: (address) => Boolean(this.findTerminal(address)),
      unwatchAndEmitMissing: (address, reason) => {
        if (this.disposed) return
        this.unwatch(address)
        this.emitIfChanged(unboundTranscriptState(address, reason))
      },
      onRefresh: (address, forceRebind) => {
        void this.refreshWatched(address, forceRebind)
      },
      onSyncLivePreview: (address) => this.liveStreamHub.sync(address),
      onSyncRemotePoll: (address) => this.syncRemoteWorkingPoll(address, true),
    })
  }

  private syncRemoteWorkingPoll(
    address: string,
    allowImmediate: boolean,
    markCompleted = false,
  ): void {
    if (this.disposed || this.paused) return
    const terminal = this.findTerminal(address)
    syncRemoteWorkingTimer({
      entry: this.watched.get(address),
      terminal,
      bindingKind: this.cache.get(address)?.binding.kind,
      isLocal: terminal ? this.io.isLocal(terminal.machine) : true,
      inFlight: this.inFlightRefreshes.has(address),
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
        !this.disposed && !this.paused && this.watched.has(address),
      inFlight: this.inFlightRefreshes,
      queued: this.queuedRefreshes,
      load: (rebind) =>
        this.loadTranscript(address, 'refresh', undefined, rebind),
      onEmit: (state) => this.emitIfChanged(state),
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
    const cached = this.cache.get(address)
    return buildLivePreviewContext({
      terminal: this.findTerminal(address),
      binding: cached?.binding,
      state: cached?.state,
      watched: this.watched.has(address),
    })
  }

  private emit(state: TranscriptState): void {
    for (const listener of this.listeners) listener(state)
  }
}
