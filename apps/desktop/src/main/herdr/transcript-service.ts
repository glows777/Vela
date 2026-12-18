/**
 * Main-process Herdr transcript service.
 * Adapts `HerdrClient` + local `fs` to `TranscriptIO`, enforces zero background/idle reads,
 * watches only actively viewed terminals, polls `pending`/empty watched chats until ready,
 * and serves local `vela` CLI sessions via daemon RPC.
 */

import { homedir } from 'node:os'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptCandidate,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { listCandidates, resolveSessionBinding } from './binding.ts'
import type { HerdrClient } from './client.ts'
import {
  assertUnderAllowedRoot,
  detectTerminalEngine,
  isTranscriptEngine,
  isValidSessionId,
} from './parsers/normalize.ts'
import type {
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import {
  createTranscriptTailReader,
  type TranscriptTailReader,
} from './transcript-tail.ts'
import {
  bindingKeyOf,
  closeWatchEntry,
  countTranscriptUserMessages,
  createClientIO,
  emptyBindingState,
  failedBindingState,
  invalidateCachedPrefetches,
  loadVelaRpcEarlierState,
  loadVelaRpcState,
  needsStartupPoll,
  parsedToTranscriptState,
  persistAutoSessionLabel,
  type ResolvedActiveBinding,
  scheduleEarlierPrefetchTimer,
  scheduleSendNudgeTimers,
  stateSignature,
  syncLocalWatcher,
  terminalBindingSignature,
  toBindingTerminal,
  unboundTranscriptState,
  type VelaMessagesFetcher,
  type WatchEntry,
} from './transcript-watch.ts'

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
  }
  fetchVelaMessages?: VelaMessagesFetcher
  homeDir?: string
  agyDataDir?: string
  pageSize?: number
  pendingPollMs?: number
  prefetchDelayMs?: number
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
  state: HerdrTranscriptState<Message>
}

export class HerdrTranscriptService {
  private readonly client: HerdrTranscriptServiceOptions['client']
  private readonly fetchVelaMessages?: VelaMessagesFetcher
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
  private readonly unsubscribeClient: () => void
  private paused = false
  private disposed = false

  constructor(options: HerdrTranscriptServiceOptions) {
    this.client = options.client
    this.fetchVelaMessages = options.fetchVelaMessages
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
        cached.binding.kind !== 'unbound' &&
        cached.binding.kind !== 'pending' &&
        !cached.state.error &&
        cached.bindingSig === terminalBindingSignature(terminal) &&
        cached.manualKey === this.manualBindingKey(address)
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
      this.ensureWatched(terminal, binding, state)
    }
    return state
  }

  async loadEarlier(address: string): Promise<HerdrTranscriptState<Message>> {
    const cached = this.cache.get(address)
    if (!cached) return this.getTranscript(address, this.watched.has(address))

    if (cached.binding.kind === 'file' && cached.reader) {
      try {
        const parsed = await cached.reader.loadEarlier()
        const base = parsedToTranscriptState(address, cached.binding, parsed)
        const state = cached.state.sessionTitle
          ? { ...base, sessionTitle: cached.state.sessionTitle }
          : base
        if (this.disposed || this.cache.get(address) !== cached) {
          return this.cache.get(address)?.state ?? state
        }
        cached.state = state
        this.touchCache(address, cached)
        this.emitIfChanged(state)
        if (state.hasEarlier) this.scheduleEarlierPrefetch(address, 0)
        return state
      } catch (error) {
        if (this.disposed || this.cache.get(address) !== cached) {
          return this.cache.get(address)?.state ?? cached.state
        }
        return {
          ...cached.state,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }

    if (
      cached.binding.kind === 'vela-rpc' &&
      this.fetchVelaMessages &&
      cached.prevCursor
    ) {
      const loaded = await loadVelaRpcEarlierState({
        address,
        binding: cached.binding,
        prevCursor: cached.prevCursor,
        currentMessages: cached.state.messages,
        fetchVelaMessages: this.fetchVelaMessages,
      })
      const state = cached.state.sessionTitle
        ? { ...loaded.state, sessionTitle: cached.state.sessionTitle }
        : loaded.state
      if (this.disposed || this.cache.get(address) !== cached) {
        return this.cache.get(address)?.state ?? state
      }
      cached.prevCursor = loaded.prevCursor
      cached.state = state
      this.touchCache(address, cached)
      this.emitIfChanged(state)
      return state
    }

    return cached.state
  }

  async listCandidates(address: string): Promise<HerdrTranscriptCandidate[]> {
    const terminal = this.findTerminal(address)
    if (!terminal) return []
    return listCandidates(toBindingTerminal(terminal), this.io)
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
      cached.manualKey === this.manualBindingKey(address)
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
    const terminal = this.findTerminal(address)
    if (!terminal) {
      throw new Error(`Herdr terminal not found: ${address}`)
    }
    const engine = detectTerminalEngine(toBindingTerminal(terminal))
    if (!isTranscriptEngine(engine)) {
      throw new Error(`Cannot bind transcript for engine: ${engine}`)
    }
    if (!isValidSessionId(sessionId)) {
      throw new TypeError(`Invalid transcript sessionId: ${sessionId}`)
    }
    assertUnderAllowedRoot(engine, path, this.io.homeDir, {
      agyDataDir: this.io.isLocal(terminal.machine)
        ? this.io.agyDataDir
        : undefined,
      verifyLocal: this.io.isLocal(terminal.machine),
    })

    this.manualBindings.set(address, { engine, sessionId, path })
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

  unwatch(address: string): void {
    this.desiredWatched.delete(address)
    this.bumpWatchGen(address)
    this.pausedAddresses.delete(address)
    this.queuedRefreshes.delete(address)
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
    if (paused) {
      this.queuedRefreshes.clear()
      invalidateCachedPrefetches(this.cache.values())
      for (const address of this.desiredWatched) {
        this.pausedAddresses.add(address)
      }
      for (const address of [...this.watched.keys()]) {
        const entry = this.watched.get(address)
        if (!entry) continue
        this.watched.delete(address)
        closeWatchEntry(entry)
      }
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

  private manualBindingKey(address: string): string | null {
    const manual = this.manualBindings.get(address)
    if (!manual) return null
    return `${manual.engine}:${manual.sessionId}:${manual.path ?? ''}`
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
          this.ensureWatched(terminal, cached.binding, next)
        }
        this.emitIfChanged(next)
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

  private touchCache(address: string, entry: CacheEntry): void {
    this.cache.delete(address)
    this.cache.set(address, entry)
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.get(oldest)?.reader?.invalidatePrefetch()
      this.cache.delete(oldest)
      this.lastEmittedSig.delete(oldest)
    }
  }

  private async loadForBinding(
    terminal: HerdrTerminal,
    binding: SessionBinding,
  ): Promise<HerdrTranscriptState<Message>> {
    const address = terminal.address
    const key = bindingKeyOf(binding)
    const bindingSig = terminalBindingSignature(terminal)
    const manualKey = this.manualBindingKey(address)
    const cached = this.cache.get(address)
    if (cached && cached.bindingKey !== key) {
      cached.reader?.invalidatePrefetch()
    }

    const save = (
      state: HerdrTranscriptState<Message>,
      extra?: Pick<CacheEntry, 'reader' | 'prevCursor'>,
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
        binding,
        fetchVelaMessages: this.fetchVelaMessages,
        cachedState: cached?.state,
      })
      return save(loaded.state, { prevCursor: loaded.prevCursor })
    }

    const reuse =
      cached && cached.bindingKey === key && cached.reader !== undefined
    const reader = reuse
      ? cached.reader!
      : createTranscriptTailReader({
          binding,
          on: terminal.machine,
          io: this.io,
          ...(this.pageSize ? { pageSize: this.pageSize } : {}),
        })

    try {
      const parsed = reuse ? await reader.tail() : await reader.open()
      return save(parsedToTranscriptState(address, binding, parsed), { reader })
    } catch (error) {
      return save(failedBindingState(address, binding, cached?.state, error), {
        reader,
      })
    }
  }

  private ensureWatched(
    terminal: HerdrTerminal,
    binding: SessionBinding,
    state: HerdrTranscriptState<Message>,
  ): void {
    const address = terminal.address
    if (this.disposed || !this.desiredWatched.has(address)) return
    if (this.paused) {
      this.pausedAddresses.add(address)
      return
    }
    let entry = this.watched.get(address)
    if (!entry) {
      entry = {
        address,
        watchingFile: false,
        lastRemoteFetchMs: Date.now(),
        lastTurn: terminal.turn,
        lastBindingSig: terminalBindingSignature(terminal),
      }
      this.watched.set(address, entry)
    } else {
      entry.lastTurn = terminal.turn
      entry.lastBindingSig = terminalBindingSignature(terminal)
    }

    const isLocal = this.io.isLocal(terminal.machine)
    const desiredPath =
      binding.kind === 'file' && isLocal ? binding.path : undefined

    syncLocalWatcher(entry, desiredPath, () => {
      this.scheduleLocalRefresh(address)
    })

    const shouldPoll = needsStartupPoll({
      terminal,
      binding,
      state,
      entry,
      isLocal,
    })
    if (shouldPoll) {
      if (!entry.pendingTimer) {
        entry.pendingTimer = setTimeout(() => {
          entry.pendingTimer = undefined
          void this.refreshWatched(address)
        }, this.pendingPollMs)
      }
    } else if (entry.pendingTimer) {
      clearTimeout(entry.pendingTimer)
      entry.pendingTimer = undefined
    }

    if (binding.kind === 'file' && state.hasEarlier) {
      this.scheduleEarlierPrefetch(address, this.prefetchDelayMs)
    }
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
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = undefined
      void this.refreshWatched(address)
    }, LOCAL_WATCH_DEBOUNCE_MS)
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
        continue
      }

      // Remote terminals and vela-rpc lack local fs.watch; throttle refreshes while working.
      const needsPoll =
        working &&
        (!this.io.isLocal(terminal.machine) ||
          this.cache.get(address)?.binding.kind === 'vela-rpc' ||
          !entry.watchingFile)
      if (!needsPoll) continue

      const elapsed = Date.now() - entry.lastRemoteFetchMs
      if (elapsed >= REMOTE_WORKING_THROTTLE_MS) {
        entry.lastRemoteFetchMs = Date.now()
        void this.refreshWatched(address)
      } else if (!entry.remoteTimer) {
        entry.remoteTimer = setTimeout(() => {
          entry.remoteTimer = undefined
          entry.lastRemoteFetchMs = Date.now()
          void this.refreshWatched(address)
        }, REMOTE_WORKING_THROTTLE_MS - elapsed)
      }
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
  }

  private emit(state: HerdrTranscriptState<Message>): void {
    for (const listener of this.listeners) {
      listener(state)
    }
  }
}
