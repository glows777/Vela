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
  createTranscriptLivePreviewPoller,
  type HerdrLivePreviewPoller,
} from './live-preview-poller.ts'
import {
  dispatchLocalVelaSessionChanged,
  dispatchLocalVelaStreamDelta,
  LocalVelaLivePreviewBridge,
} from './live-preview-vela.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import {
  buildCommittedTranscriptMeta,
  executeBackgroundRefresh,
  executeLoadEarlier,
  type HerdrTranscriptServiceOptions,
  type InFlightEarlierEntry,
  loadTranscriptForBinding,
  persistAutoSessionLabel,
  resolveActiveTerminalBinding,
  resolveBindingForLoad,
  type TranscriptCacheEntry,
  validateManualBinding,
} from './transcript-load.ts'
import {
  closeWatchEntry,
  createClientIO,
  invalidateCachedPrefetches,
  isReusableTranscriptCache,
  manualBindingKeyOf,
  maybeScheduleEarlierPrefetch,
  type ResolvedActiveBinding,
  reconcileWatchedSnapshot,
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
const REMOTE_WORKING_THROTTLE_MS = 1200
const DEFAULT_PENDING_POLL_MS = 800
const DEFAULT_PREFETCH_DELAY_MS = 80
const DEFAULT_SEND_NUDGE_DELAYS_MS: readonly [number, number] = [350, 1200]

export class HerdrTranscriptService {
  private readonly client: HerdrTranscriptServiceOptions['client']
  private readonly fetchVelaMessages?: VelaMessagesFetcher
  private readonly listLocalVelaCandidates?: LocalVelaCandidatesLister
  private readonly io: TranscriptIO
  private readonly pageSize?: number
  private readonly pendingPollMs: number
  private readonly remoteWorkingPollMs: number
  private readonly prefetchDelayMs: number
  private readonly sendNudgeDelaysMs: readonly [number, number]
  private readonly onBindingResolved?: HerdrTranscriptServiceOptions['onBindingResolved']
  private readonly getSessionTitle?: HerdrTranscriptServiceOptions['getSessionTitle']
  private readonly cache = new Map<string, TranscriptCacheEntry>()
  private readonly manualBindings = new Map<string, ManualBinding>()
  private readonly watched = new Map<string, WatchEntry>()
  private readonly desiredWatched = new Set<string>()
  private readonly watchGen = new Map<string, number>()
  private readonly pausedAddresses = new Set<string>()
  private readonly backgroundRefreshes = new Set<string>()
  private readonly inFlightLoads = new Map<
    string,
    Promise<HerdrTranscriptState<Message>>
  >()
  private readonly inFlightVelaEarlier = new Map<string, InFlightEarlierEntry>()
  private readonly inFlightRefreshes = new Set<string>()
  private readonly queuedRefreshes = new Map<string, boolean>()
  private readonly persistedSessionLabels = new Set<string>()
  private readonly lastEmittedSig = new Map<string, string>()
  private readonly listeners = new Set<
    (s: HerdrTranscriptState<Message>) => void
  >()
  private readonly livePreviewListeners = new Set<
    (p: HerdrLivePreview) => void
  >()
  private readonly livePreviewPoller?: HerdrLivePreviewPoller
  private readonly localVelaPreview: LocalVelaLivePreviewBridge
  private readonly unsubscribeClient: () => void
  private paused = false
  private disposed = false

  constructor(options: HerdrTranscriptServiceOptions) {
    this.client = options.client
    this.fetchVelaMessages = options.fetchVelaMessages
    this.listLocalVelaCandidates = options.listLocalVelaCandidates
    this.pageSize = options.pageSize
    this.pendingPollMs = Math.max(
      20,
      options.pendingPollMs ?? DEFAULT_PENDING_POLL_MS,
    )
    this.remoteWorkingPollMs = Math.max(
      20,
      options.remoteWorkingPollMs ?? REMOTE_WORKING_THROTTLE_MS,
    )
    this.prefetchDelayMs = Math.max(
      0,
      options.prefetchDelayMs ?? DEFAULT_PREFETCH_DELAY_MS,
    )
    this.sendNudgeDelaysMs =
      options.sendNudgeDelaysMs ?? DEFAULT_SEND_NUDGE_DELAYS_MS
    this.onBindingResolved = options.onBindingResolved
    this.getSessionTitle = options.getSessionTitle
    const homeDir = options.homeDir ?? homedir()
    const agyDataDir =
      options.agyDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR
    this.io = options.io ?? createClientIO(options.client, homeDir, agyDataDir)
    const emitLivePreview = (p: HerdrLivePreview) => {
      for (const listener of this.livePreviewListeners) listener(p)
    }
    const triggerSettlingRefresh = (address: string) => {
      if (!this.disposed && !this.paused && this.watched.has(address)) {
        void this.refreshWatched(address)
      }
    }
    const preview = createTranscriptLivePreviewPoller({
      client: options.client,
      findTerminal: (address) => this.findTerminal(address),
      isStopped: () => this.disposed || this.paused,
      getContext: (address) => this.livePreviewContext(address),
      onPreview: emitLivePreview,
      onSettlingRefresh: triggerSettlingRefresh,
      pollIntervalMs: options.livePreviewPollMs,
      styledPollIntervalMs: options.livePreviewStyledPollMs,
      localSettlingTtlMs: options.livePreviewSettlingTtlMs,
    })
    this.livePreviewPoller = preview.poller
    this.localVelaPreview = new LocalVelaLivePreviewBridge({
      onPreview: emitLivePreview,
      onSettlingRefresh: triggerSettlingRefresh,
      settlingTtlMs: options.livePreviewSettlingTtlMs,
    })
    this.unsubscribeClient = this.client.subscribe((snapshot) => {
      this.handleSnapshot(snapshot)
    })
  }

  onUpdate(fn: (s: HerdrTranscriptState<Message>) => void): () => void {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  onLivePreview(fn: (p: HerdrLivePreview) => void): () => void {
    this.livePreviewListeners.add(fn)
    return () => void this.livePreviewListeners.delete(fn)
  }

  async getTranscript(
    address: string,
    watch = false,
    fresh = false,
  ): Promise<HerdrTranscriptState<Message>> {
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
        if (watch) {
          this.ensureWatched(terminal, cached.binding, cached.state)
          this.lastEmittedSig.set(address, stateSignature(cached.state))
        }
        this.touchCache(address, cached)
        void this.refreshCachedInBackground(
          address,
          cached.bindingKey,
          watch || this.watched.has(address),
        )
        return cached.state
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
  ): Promise<HerdrTranscriptState<Message>> {
    if (this.disposed) return unboundTranscriptState(address, 'disposed')
    const terminal = this.findTerminal(address)
    if (!terminal) {
      this.unwatch(address)
      return unboundTranscriptState(address, 'terminal_not_found')
    }

    const { binding, reused } = await resolveBindingForLoad({
      terminal,
      cached: this.cache.get(address),
      manual: this.manualBindings.get(address),
      watchMode,
      forceRebind,
      io: this.io,
    })
    if (!reused) this.onBindingResolved?.(terminal, binding)

    const state = await this.loadForBinding(terminal, binding)
    persistAutoSessionLabel({
      terminal,
      binding,
      labelFn: this.client.label?.bind(this.client),
      persisted: this.persistedSessionLabels,
    })
    const stillDesired = this.isWatchStillDesired(address, expectedWatchGen)
    if (
      (watchMode === 'start' && stillDesired) ||
      (watchMode === 'refresh' &&
        stillDesired &&
        !this.paused &&
        this.watched.has(address))
    ) {
      this.ensureWatched(terminal, binding, state, watchMode === 'refresh')
    }
    return state
  }

  async loadEarlier(address: string): Promise<HerdrTranscriptState<Message>> {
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
      this.emitIfChanged(result.state)
      if (result.scheduleFilePrefetch) this.scheduleEarlierPrefetch(address, 0)
      return result.state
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
    })
  }

  async bindTranscript(
    address: string,
    sessionId: string,
    path: string,
  ): Promise<HerdrTranscriptState<Message>> {
    const manual = validateManualBinding({
      address,
      terminal: this.findTerminal(address),
      sessionId,
      path,
      io: this.io,
    })
    this.manualBindings.set(address, manual)
    this.livePreviewPoller?.clear(address)
    this.localVelaPreview.clear(address)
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

  /** Nudges an actively watched terminal after `terminal.send` so the persisted turn surfaces faster. */
  notifySent(address: string): void {
    if (this.disposed || this.paused) return
    const entry = this.watched.get(address)
    if (!entry) return
    this.livePreviewPoller?.clear(address)
    this.localVelaPreview.clear(address)
    this.livePreviewPoller?.sync(address)
    scheduleSendNudgeTimers({
      entry,
      delaysMs: this.sendNudgeDelaysMs,
      getMessages: () => this.cache.get(address)?.state.messages,
      isActive: () =>
        !this.disposed && !this.paused && this.watched.has(address),
      onRefresh: () => void this.refreshWatched(address),
    })
  }

  /** Pipes live local `vela daemon` stream deltas into `HERDR_LIVE_PREVIEW` for watched terminals. */
  notifyVelaStreamDelta(delta: StreamDeltaEvent): void {
    if (this.disposed || this.paused) return
    dispatchLocalVelaStreamDelta({
      delta,
      watchedAddresses: this.watched.keys(),
      getCached: (a) => this.cache.get(a),
      findTerminal: (a) => this.findTerminal(a),
      isLocal: (m) => this.io.isLocal(m),
      bridge: this.localVelaPreview,
    })
  }

  /** Triggers a debounced refresh for any watched local `vela-rpc` terminal bound to `sessionId`. */
  notifyVelaSessionChanged(sessionId: string): void {
    if (this.disposed || this.paused || !sessionId) return
    dispatchLocalVelaSessionChanged({
      sessionId,
      watchedAddresses: this.watched.keys(),
      getCached: (a) => this.cache.get(a),
      findTerminal: (a) => this.findTerminal(a),
      isLocal: (m) => this.io.isLocal(m),
      bridge: this.localVelaPreview,
      onRefresh: (a) => this.scheduleLocalRefresh(a),
    })
  }

  unwatch(address: string): void {
    this.desiredWatched.delete(address)
    this.bumpWatchGen(address)
    this.pausedAddresses.delete(address)
    this.queuedRefreshes.delete(address)
    this.livePreviewPoller?.unwatch(address)
    this.localVelaPreview.clear(address)
    this.cache.get(address)?.reader?.invalidatePrefetch()
    const entry = this.watched.get(address)
    if (!entry) return
    this.watched.delete(address)
    closeWatchEntry(entry)
  }

  unwatchAll(): void {
    const all = new Set([
      ...this.desiredWatched,
      ...this.pausedAddresses,
      ...this.watched.keys(),
    ])
    for (const address of all) {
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
    this.livePreviewPoller?.setPaused(paused)
    this.localVelaPreview.setPaused(paused)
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
    const toResume = [...this.pausedAddresses].filter((address) =>
      this.desiredWatched.has(address),
    )
    this.pausedAddresses.clear()
    for (const address of toResume) {
      const gen = this.bumpWatchGen(address)
      void this.loadTranscript(address, 'start', gen)
        .then((state) => {
          if (
            !this.disposed &&
            !this.paused &&
            this.desiredWatched.has(address) &&
            this.watchGen.get(address) === gen
          ) {
            this.emitIfChanged(state)
          }
        })
        .catch(() => {})
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeClient()
    this.livePreviewPoller?.dispose()
    this.localVelaPreview.dispose()
    this.livePreviewListeners.clear()
    this.unwatchAll()
    this.watchGen.clear()
    invalidateCachedPrefetches(this.cache.values())
    this.cache.clear()
    this.manualBindings.clear()
    this.backgroundRefreshes.clear()
    this.inFlightLoads.clear()
    this.inFlightVelaEarlier.clear()
    this.inFlightRefreshes.clear()
    this.queuedRefreshes.clear()
    this.persistedSessionLabels.clear()
    this.lastEmittedSig.clear()
    this.listeners.clear()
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
      const initialCached = this.cache.get(address)
      const manual = this.manualBindings.get(address)
      const expectedManualKey = manualBindingKeyOf(manual)
      const result = await executeBackgroundRefresh({
        expectedBindingKey,
        terminal: this.findTerminal(address),
        cached: initialCached,
        manual,
        allowRebind,
        io: this.io,
        pageSize: this.pageSize,
        fetchVelaMessages: this.fetchVelaMessages,
        getSessionTitle: this.getSessionTitle,
        isAborted: () => this.disposed || this.paused,
        getCurrentCached: () => this.cache.get(address),
      })
      const latestTerminal = this.findTerminal(address)
      if (
        !result ||
        !latestTerminal ||
        this.disposed ||
        this.paused ||
        this.inFlightRefreshes.has(address) ||
        this.cache.get(address) !== initialCached ||
        manualBindingKeyOf(this.manualBindings.get(address)) !==
          expectedManualKey
      ) {
        return
      }
      if (result.bindingChanged) {
        initialCached?.reader?.invalidatePrefetch()
        this.livePreviewPoller?.clear(address)
        this.localVelaPreview.clear(address)
        this.onBindingResolved?.(latestTerminal, result.binding)
        persistAutoSessionLabel({
          terminal: latestTerminal,
          binding: result.binding,
          labelFn: this.client.label?.bind(this.client),
          persisted: this.persistedSessionLabels,
        })
      }
      this.touchCache(address, result.entry)
      if (this.desiredWatched.has(address) && this.watched.has(address)) {
        this.ensureWatched(latestTerminal, result.binding, result.state, true)
      }
      this.emitIfChanged(
        result.bindingChanged
          ? result.state
          : { ...result.state, backgroundRefresh: true },
      )
      this.livePreviewPoller?.sync(address)
    } catch {
      // Background refresh failures are surfaced in HerdrTranscriptState.error when loaded.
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
  ): Promise<HerdrTranscriptState<Message>> {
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
    return loaded.state
  }

  private ensureWatched(
    terminal: HerdrTerminal,
    binding: SessionBinding,
    state: HerdrTranscriptState<Message>,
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
      pendingPollMs: this.pendingPollMs,
      onLocalChange: () => this.scheduleLocalRefresh(address),
      onPoll: () => void this.refreshWatched(address),
    })

    if (binding.kind === 'file' && state.hasEarlier) {
      this.scheduleEarlierPrefetch(address, this.prefetchDelayMs)
    }
    this.syncRemoteWorkingPoll(address, false)
    if (!deferLivePreviewSync) this.livePreviewPoller?.sync(address)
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
    if (this.disposed || this.paused || this.watched.size === 0) return
    reconcileWatchedSnapshot({
      snapshot,
      watched: this.watched,
      onMissing: (address) => {
        this.unwatch(address)
        this.emitIfChanged(
          unboundTranscriptState(address, 'terminal_not_found'),
        )
      },
      onSyncLocalVela: (address, terminal) => {
        this.localVelaPreview.syncTerminal(
          address,
          terminal.state,
          terminal.status?.state ?? null,
        )
      },
      onBindingOrTurnChanged: (address) => {
        void this.refreshWatched(address, true)
        this.livePreviewPoller?.sync(address)
      },
      onSteady: (address) => {
        this.livePreviewPoller?.sync(address)
        this.syncRemoteWorkingPoll(address, true)
      },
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
      throttleMs: this.remoteWorkingPollMs,
      allowImmediate,
      markCompleted,
      onRefresh: () => {
        void this.refreshWatched(address)
      },
    })
  }

  private async refreshWatched(
    address: string,
    forceRebind = false,
  ): Promise<void> {
    if (this.disposed || this.paused || !this.watched.has(address)) return
    if (this.inFlightRefreshes.has(address)) {
      const prev = this.queuedRefreshes.get(address) ?? false
      this.queuedRefreshes.set(address, prev || forceRebind)
      return
    }
    this.inFlightRefreshes.add(address)
    try {
      const state = await this.loadTranscript(
        address,
        'refresh',
        undefined,
        forceRebind,
      )
      if (!this.disposed && !this.paused && this.watched.has(address)) {
        this.emitIfChanged(state)
        this.livePreviewPoller?.sync(address)
      }
    } catch {
      // Errors are surfaced inside HerdrTranscriptState.error.
    } finally {
      this.inFlightRefreshes.delete(address)
      const queuedForceRebind = this.queuedRefreshes.get(address)
      if (
        queuedForceRebind !== undefined &&
        this.queuedRefreshes.delete(address) &&
        !this.disposed &&
        !this.paused &&
        this.watched.has(address)
      ) {
        void this.refreshWatched(address, queuedForceRebind)
      } else {
        this.syncRemoteWorkingPoll(address, false, true)
      }
    }
  }

  private emitIfChanged(state: HerdrTranscriptState<Message>): void {
    const sig = stateSignature(state)
    if (this.lastEmittedSig.get(state.terminal) === sig) return
    this.lastEmittedSig.set(state.terminal, sig)
    this.emit(state)
    const committed = buildCommittedTranscriptMeta(state)
    this.livePreviewPoller?.notifyTranscriptCommitted(state.terminal, committed)
    this.localVelaPreview.notifyTranscriptCommitted(state.terminal, committed)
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

  private emit(state: HerdrTranscriptState<Message>): void {
    for (const listener of this.listeners) listener(state)
  }
}
