/**
 * Main-process Herdr transcript service.
 * Adapts `HerdrClient` + local `fs` to `TranscriptIO`, enforces zero background/idle reads,
 * watches only actively viewed terminals, polls `pending`/empty watched chats until ready,
 * and serves local/remote `vela` CLI sessions via daemon RPC or `vela sessions read`.
 */

import { homedir } from 'node:os'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrLivePreview,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptCandidate,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  type LocalVelaCandidatesLister,
  listCandidates,
  resolveSessionBinding,
} from './binding.ts'
import type { HerdrClient } from './client.ts'
import {
  buildLivePreviewContext,
  extractLastTurnPrompts,
  HerdrLivePreviewPoller,
  isTranscriptAwaitingReply,
} from './live-preview-poller.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import type { TranscriptTailReader } from './transcript-tail.ts'
import {
  bindingKeyOf,
  closeWatchEntry,
  countTranscriptUserMessages,
  createClientIO,
  emptyBindingState,
  invalidateCachedPrefetches,
  isReusableTranscriptCache,
  loadEarlierCachedPage,
  loadFileTranscriptState,
  manualBindingKeyOf,
  persistAutoSessionLabel,
  type ResolvedActiveBinding,
  scheduleDebouncedRefresh,
  scheduleEarlierPrefetchTimer,
  scheduleSendNudgeTimers,
  scheduleThrottledRemoteRefresh,
  stateSignature,
  suspendWatchedEntries,
  syncWatchedEntry,
  terminalBindingSignature,
  toBindingTerminal,
  touchTranscriptCache,
  unboundTranscriptState,
  validateManualBinding,
  type WatchEntry,
} from './transcript-watch.ts'
import {
  loadVelaRpcState,
  type RemoteVelaToolRow,
  type VelaMessagesFetcher,
} from './vela-remote.ts'

export type { VelaMessagesFetcher }

const MAX_CACHE_ENTRIES = 16
const LOCAL_WATCH_DEBOUNCE_MS = 150
const REMOTE_WORKING_THROTTLE_MS = 1200
const DEFAULT_PENDING_POLL_MS = 800
const DEFAULT_PREFETCH_DELAY_MS = 80
const DEFAULT_SEND_NUDGE_DELAYS_MS: readonly [number, number] = [350, 1200]

export type HerdrTranscriptServiceOptions = {
  client: Pick<
    HerdrClient,
    'getSnapshot' | 'subscribe' | 'fileRead' | 'machineExec'
  > & {
    label?: HerdrClient['label']
    readScreen?: HerdrClient['readScreen']
  }
  fetchVelaMessages?: VelaMessagesFetcher
  listLocalVelaCandidates?: LocalVelaCandidatesLister
  homeDir?: string
  agyDataDir?: string
  pageSize?: number
  pendingPollMs?: number
  prefetchDelayMs?: number
  livePreviewPollMs?: number
  livePreviewSettlingTtlMs?: number
  sendNudgeDelaysMs?: readonly [number, number]
  onBindingResolved?: (terminal: HerdrTerminal, binding: SessionBinding) => void
  getSessionTitle?: (address: string) => string | undefined
  io?: TranscriptIO
}

type CacheEntry = {
  bindingKey: string
  bindingSig: string
  manualKey: string | null
  binding: SessionBinding
  reader?: TranscriptTailReader
  prevCursor?: string
  pendingRemoteToolRows?: RemoteVelaToolRow[]
  state: HerdrTranscriptState<Message>
}

export class HerdrTranscriptService {
  private readonly client: HerdrTranscriptServiceOptions['client']
  private readonly fetchVelaMessages?: VelaMessagesFetcher
  private readonly listLocalVelaCandidates?: LocalVelaCandidatesLister
  private readonly io: TranscriptIO
  private readonly pageSize?: number
  private readonly pendingPollMs: number
  private readonly prefetchDelayMs: number
  private readonly sendNudgeDelaysMs: readonly [number, number]
  private readonly onBindingResolved?: HerdrTranscriptServiceOptions['onBindingResolved']
  private readonly getSessionTitle?: HerdrTranscriptServiceOptions['getSessionTitle']
  private readonly cache = new Map<string, CacheEntry>()
  private readonly manualBindings = new Map<string, ManualBinding>()
  private readonly watched = new Map<string, WatchEntry>()
  private readonly desiredWatched = new Set<string>()
  private readonly watchGen = new Map<string, number>()
  private readonly pausedAddresses = new Set<string>()
  private readonly backgroundRefreshes = new Set<string>()
  private readonly inFlightRefreshes = new Set<string>()
  private readonly queuedRefreshes = new Set<string>()
  private readonly persistedSessionLabels = new Set<string>()
  private readonly lastEmittedSig = new Map<string, string>()
  private readonly listeners = new Set<
    (state: HerdrTranscriptState<Message>) => void
  >()
  private readonly livePreviewListeners = new Set<
    (preview: HerdrLivePreview) => void
  >()
  private readonly livePreviewPoller?: HerdrLivePreviewPoller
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
    if (typeof options.client.readScreen === 'function') {
      this.livePreviewPoller = new HerdrLivePreviewPoller({
        readScreen: options.client.readScreen.bind(options.client),
        getContext: (address) => this.livePreviewContext(address),
        onPreview: (p) => {
          for (const listener of this.livePreviewListeners) listener(p)
        },
        onSettlingRefresh: (address) => {
          if (!this.disposed && !this.paused && this.watched.has(address)) {
            void this.refreshWatched(address)
          }
        },
        pollIntervalMs: options.livePreviewPollMs,
        localSettlingTtlMs: options.livePreviewSettlingTtlMs,
      })
    }
    this.unsubscribeClient = this.client.subscribe((snapshot) => {
      this.handleSnapshot(snapshot)
    })
  }

  onUpdate(
    listener: (state: HerdrTranscriptState<Message>) => void,
  ): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  onLivePreview(listener: (preview: HerdrLivePreview) => void): () => void {
    this.livePreviewListeners.add(listener)
    return () => {
      this.livePreviewListeners.delete(listener)
    }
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
        }
        this.touchCache(address, cached)
        this.lastEmittedSig.set(address, stateSignature(cached.state))
        void this.refreshCachedInBackground(address, cached.bindingKey)
        return cached.state
      }
    }
    const state = await this.loadTranscript(
      address,
      watch ? 'start' : 'none',
      expectedWatchGen,
    )
    this.lastEmittedSig.set(address, stateSignature(state))
    return state
  }

  private async loadTranscript(
    address: string,
    watchMode: 'start' | 'refresh' | 'none',
    expectedWatchGen?: number,
  ): Promise<HerdrTranscriptState<Message>> {
    if (this.disposed) return unboundTranscriptState(address, 'disposed')
    const terminal = this.findTerminal(address)
    if (!terminal) {
      this.unwatch(address)
      return unboundTranscriptState(address, 'terminal_not_found')
    }

    const binding = await resolveSessionBinding({
      terminal: toBindingTerminal(terminal),
      io: this.io,
      manual: this.manualBindings.get(address) ?? null,
    })
    this.onBindingResolved?.(terminal, binding)

    const state = await this.loadForBinding(terminal, binding)
    persistAutoSessionLabel({
      terminal,
      binding,
      labelFn: this.client.label?.bind(this.client),
      persisted: this.persistedSessionLabels,
    })
    const stillDesired =
      !this.disposed &&
      this.desiredWatched.has(address) &&
      (expectedWatchGen === undefined ||
        this.watchGen.get(address) === expectedWatchGen)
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
    const page = await loadEarlierCachedPage({
      address,
      terminal: this.findTerminal(address),
      binding: cached.binding,
      reader: cached.reader,
      prevCursor: cached.prevCursor,
      pendingRemoteToolRows: cached.pendingRemoteToolRows,
      currentState: cached.state,
      io: this.io,
      fetchVelaMessages: this.fetchVelaMessages,
    })
    if (page.kind === 'none') return cached.state
    if (this.disposed || this.cache.get(address) !== cached) {
      return this.cache.get(address)?.state ?? page.state
    }
    if (page.failed) return page.state
    if (page.kind === 'vela-rpc') {
      cached.prevCursor = page.prevCursor
      cached.pendingRemoteToolRows = page.pendingRemoteToolRows
    }
    cached.state = page.state
    this.touchCache(address, cached)
    this.emitIfChanged(page.state)
    if (page.kind === 'file' && page.state.hasEarlier) {
      this.scheduleEarlierPrefetch(address, 0)
    }
    return page.state
  }

  async listCandidates(address: string): Promise<HerdrTranscriptCandidate[]> {
    const terminal = this.findTerminal(address)
    if (!terminal) return []
    return listCandidates(toBindingTerminal(terminal), this.io, undefined, {
      listLocalVelaCandidates: this.listLocalVelaCandidates,
    })
  }

  async resolveActiveBinding(
    address: string,
  ): Promise<ResolvedActiveBinding | null> {
    if (this.disposed) return null
    const terminal = this.findTerminal(address)
    if (!terminal) return null
    const cached = this.cache.get(address)
    const reuse =
      cached?.binding.kind === 'file' &&
      cached.bindingSig === terminalBindingSignature(terminal) &&
      cached.manualKey === manualBindingKeyOf(this.manualBindings.get(address))
    const binding = reuse
      ? cached.binding
      : await resolveSessionBinding({
          terminal: toBindingTerminal(terminal),
          io: this.io,
          manual: this.manualBindings.get(address) ?? null,
        })
    return {
      terminal,
      binding,
      homeDir: this.io.homeDir,
      ...(this.io.agyDataDir ? { agyDataDir: this.io.agyDataDir } : {}),
    }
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
    this.cache.get(address)?.reader?.invalidatePrefetch()
    this.cache.delete(address)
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
    this.livePreviewPoller?.sync(address)
    const beforeUsers = countTranscriptUserMessages(
      this.cache.get(address)?.state.messages,
    )
    scheduleSendNudgeTimers(
      entry,
      this.sendNudgeDelaysMs,
      () => {
        if (!this.disposed && !this.paused && this.watched.has(address)) {
          void this.refreshWatched(address)
        }
      },
      () => {
        if (this.disposed || this.paused || !this.watched.has(address)) return
        const nowUsers = countTranscriptUserMessages(
          this.cache.get(address)?.state.messages,
        )
        if (nowUsers <= beforeUsers) void this.refreshWatched(address)
      },
    )
  }

  /** Triggers a debounced refresh for any watched local `vela-rpc` terminal bound to `sessionId`. */
  notifyVelaSessionChanged(sessionId: string): void {
    if (this.disposed || this.paused || !sessionId) return
    for (const address of this.watched.keys()) {
      const cached = this.cache.get(address)
      if (
        cached?.binding.kind !== 'vela-rpc' ||
        cached.binding.sessionId !== sessionId
      ) {
        continue
      }
      const terminal = this.findTerminal(address)
      if (!terminal || !this.io.isLocal(terminal.machine)) continue
      this.scheduleLocalRefresh(address)
    }
  }

  unwatch(address: string): void {
    this.desiredWatched.delete(address)
    this.bumpWatchGen(address)
    this.pausedAddresses.delete(address)
    this.queuedRefreshes.delete(address)
    this.livePreviewPoller?.unwatch(address)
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
    this.livePreviewListeners.clear()
    this.unwatchAll()
    this.watchGen.clear()
    invalidateCachedPrefetches(this.cache.values())
    this.cache.clear()
    this.manualBindings.clear()
    this.backgroundRefreshes.clear()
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
  ): Promise<void> {
    if (this.disposed || this.backgroundRefreshes.has(address)) return
    this.backgroundRefreshes.add(address)
    try {
      const terminal = this.findTerminal(address)
      const cached = this.cache.get(address)
      if (
        !terminal ||
        !cached ||
        cached.bindingKey !== expectedBindingKey ||
        cached.binding.kind === 'unbound' ||
        cached.binding.kind === 'pending'
      ) {
        return
      }
      const next = await this.loadForBinding(terminal, cached.binding)
      if (
        !this.disposed &&
        this.cache.get(address)?.bindingKey === expectedBindingKey
      ) {
        if (
          !this.paused &&
          this.desiredWatched.has(address) &&
          this.watched.has(address)
        ) {
          this.ensureWatched(terminal, cached.binding, next, true)
        }
        this.emitIfChanged({ ...next, backgroundRefresh: true })
        this.livePreviewPoller?.sync(address)
      }
    } catch {
      // Background refresh failures are surfaced in HerdrTranscriptState.error when loaded.
    } finally {
      this.backgroundRefreshes.delete(address)
    }
  }

  private findTerminal(address: string): HerdrTerminal | undefined {
    return this.client
      .getSnapshot()
      .terminals.find((item) => item.address === address)
  }

  private async loadForBinding(
    terminal: HerdrTerminal,
    binding: SessionBinding,
  ): Promise<HerdrTranscriptState<Message>> {
    const address = terminal.address
    const key = bindingKeyOf(binding)
    const bindingSig = terminalBindingSignature(terminal)
    const manualKey = manualBindingKeyOf(this.manualBindings.get(address))
    const cached = this.cache.get(address)
    if (cached && cached.bindingKey !== key) {
      cached.reader?.invalidatePrefetch()
    }

    const save = (
      state: HerdrTranscriptState<Message>,
      extra?: Pick<
        CacheEntry,
        'reader' | 'prevCursor' | 'pendingRemoteToolRows'
      >,
    ): HerdrTranscriptState<Message> => {
      const sessionTitle = this.getSessionTitle?.(address)
      const enriched =
        sessionTitle && !state.sessionTitle ? { ...state, sessionTitle } : state
      this.touchCache(address, {
        bindingKey: key,
        bindingSig,
        manualKey,
        binding,
        ...extra,
        state: enriched,
      })
      return enriched
    }

    if (binding.kind === 'unbound' || binding.kind === 'pending') {
      return save(emptyBindingState(address, binding))
    }

    if (binding.kind === 'vela-rpc') {
      const loaded = await loadVelaRpcState({
        address,
        terminal,
        binding,
        io: this.io,
        fetchVelaMessages: this.fetchVelaMessages,
        cachedState: cached?.state,
      })
      return save(loaded.state, {
        prevCursor: loaded.prevCursor,
        pendingRemoteToolRows: loaded.pendingRemoteToolRows,
      })
    }

    const loaded = await loadFileTranscriptState({
      address,
      terminal,
      binding,
      cachedReader:
        cached && cached.bindingKey === key ? cached.reader : undefined,
      cachedState: cached?.state,
      io: this.io,
      pageSize: this.pageSize,
    })
    return save(loaded.state, { reader: loaded.reader })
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
    if (!deferLivePreviewSync) this.livePreviewPoller?.sync(address)
  }

  private scheduleEarlierPrefetch(address: string, delayMs: number): void {
    if (this.disposed || this.paused) return
    const entry = this.watched.get(address)
    const cached = this.cache.get(address)
    const reader = cached?.binding.kind === 'file' ? cached.reader : undefined
    if (
      !entry ||
      !reader ||
      !cached?.state.hasEarlier ||
      !reader.shouldPrefetchEarlier()
    ) {
      return
    }
    scheduleEarlierPrefetchTimer(entry, reader, delayMs, () => {
      if (
        this.disposed ||
        this.paused ||
        !this.watched.has(address) ||
        this.cache.get(address)?.reader !== reader
      ) {
        return
      }
      void reader.prefetchEarlier()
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
    const byAddress = new Map(
      snapshot.terminals.map((item) => [item.address, item]),
    )

    for (const [address, entry] of [...this.watched.entries()]) {
      const terminal = byAddress.get(address)
      if (!terminal) {
        this.unwatch(address)
        this.emitIfChanged(
          unboundTranscriptState(address, 'terminal_not_found'),
        )
        continue
      }

      const sig = terminalBindingSignature(terminal)
      const bindingChanged = sig !== entry.lastBindingSig
      const turnChanged = terminal.turn !== entry.lastTurn
      const working = terminal.status?.state === 'working'

      entry.lastBindingSig = sig
      entry.lastTurn = terminal.turn

      if (bindingChanged || turnChanged) {
        void this.refreshWatched(address)
        this.livePreviewPoller?.sync(address)
        continue
      }

      this.livePreviewPoller?.sync(address)

      // Remote terminals and vela-rpc lack local fs.watch; throttle refreshes while working.
      const needsPoll =
        working &&
        (!this.io.isLocal(terminal.machine) ||
          this.cache.get(address)?.binding.kind === 'vela-rpc' ||
          !entry.watchingFile)
      if (!needsPoll) continue

      scheduleThrottledRemoteRefresh(entry, REMOTE_WORKING_THROTTLE_MS, () => {
        void this.refreshWatched(address)
      })
    }
  }

  private async refreshWatched(address: string): Promise<void> {
    if (this.disposed || this.paused || !this.watched.has(address)) return
    if (this.inFlightRefreshes.has(address)) {
      this.queuedRefreshes.add(address)
      return
    }
    this.inFlightRefreshes.add(address)
    try {
      const state = await this.loadTranscript(address, 'refresh')
      if (!this.disposed && !this.paused && this.watched.has(address)) {
        this.emitIfChanged(state)
        this.livePreviewPoller?.sync(address)
      }
    } catch {
      // Errors are surfaced inside HerdrTranscriptState.error.
    } finally {
      this.inFlightRefreshes.delete(address)
      if (
        this.queuedRefreshes.delete(address) &&
        !this.disposed &&
        !this.paused &&
        this.watched.has(address)
      ) {
        void this.refreshWatched(address)
      }
    }
  }

  private emitIfChanged(state: HerdrTranscriptState<Message>): void {
    const sig = stateSignature(state)
    if (this.lastEmittedSig.get(state.terminal) === sig) return
    this.lastEmittedSig.set(state.terminal, sig)
    this.emit(state)
    const { lastAssistantText } = extractLastTurnPrompts(state.messages)
    this.livePreviewPoller?.notifyTranscriptCommitted(state.terminal, {
      totalLines: state.totalLines,
      lastMessageId: state.messages.at(-1)?.id ?? null,
      awaitingReply: isTranscriptAwaitingReply(state),
      lastAssistantText,
    })
  }

  private touchCache(address: string, entry: CacheEntry): void {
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
