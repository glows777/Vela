/**
 * Main-process Herdr transcript service.
 * Adapts `HerdrClient` + local `fs` to `TranscriptIO`, enforces zero background/idle reads,
 * watches only actively viewed terminals, and serves local `vela` CLI sessions via daemon RPC.
 */

import { type FSWatcher, watch as fsWatch } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptBinding,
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
  readLocalFileNoFollow,
} from './parsers/normalize.ts'
import type {
  BindingTerminal,
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import {
  createTranscriptTailReader,
  type TranscriptTailReader,
} from './transcript-tail.ts'

const MAX_CACHE_ENTRIES = 16
const LOCAL_WATCH_DEBOUNCE_MS = 150
const REMOTE_WORKING_THROTTLE_MS = 1200
const VELA_RPC_PAGE_LIMIT = 80

export type VelaMessagesFetcher = (input: {
  sessionId: string
  before?: string
  recent?: boolean
  limit?: number
}) => Promise<{ messages: Message[]; prevCursor?: string }>

export type HerdrTranscriptServiceOptions = {
  client: Pick<
    HerdrClient,
    'getSnapshot' | 'subscribe' | 'fileRead' | 'machineExec'
  >
  fetchVelaMessages?: VelaMessagesFetcher
  homeDir?: string
  agyDataDir?: string
  pageSize?: number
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

type WatchEntry = {
  address: string
  watcher?: FSWatcher
  watchedPath?: string
  debounceTimer?: ReturnType<typeof setTimeout>
  remoteTimer?: ReturnType<typeof setTimeout>
  lastRemoteFetchMs: number
  lastTurn: number
  lastBindingSig: string
}

function toBindingTerminal(terminal: HerdrTerminal): BindingTerminal {
  return {
    address: terminal.address,
    machine: terminal.machine,
    cwd: terminal.cwd,
    argv: terminal.argv,
    foreground: terminal.foreground,
    labels: terminal.labels,
    status: terminal.status,
    turn: terminal.turn,
  }
}

function toPublicBinding(binding: SessionBinding): HerdrTranscriptBinding {
  if (binding.kind === 'file') {
    return {
      kind: 'file',
      engine: binding.engine,
      sessionId: binding.sessionId,
      source: binding.source,
    }
  }
  return binding
}

function bindingKeyOf(binding: SessionBinding): string {
  if (binding.kind === 'file') {
    return `file:${binding.engine}:${binding.sessionId}:${binding.path}:${binding.source}`
  }
  if (binding.kind === 'vela-rpc') {
    return `vela:${binding.sessionId}:${binding.source}`
  }
  return `unbound:${binding.engine}:${binding.reason}`
}

function terminalBindingSignature(terminal: HerdrTerminal): string {
  const fg = terminal.foreground
  return JSON.stringify([
    terminal.machine,
    terminal.cwd,
    fg?.pid ?? null,
    fg?.name ?? null,
    fg?.cwd ?? null,
    terminal.status?.app ?? null,
    terminal.labels['vela.session'] ?? null,
    terminal.labels['alma.session'] ?? null,
    terminal.labels['pi.session_file'] ?? null,
  ])
}

function stateSignature(state: HerdrTranscriptState<Message>): string {
  const last = state.messages.at(-1)
  return JSON.stringify([
    state.binding,
    state.model ?? null,
    state.hasEarlier,
    state.totalLines,
    state.messages.length,
    last?.id ?? null,
    last?.text.length ?? 0,
    last?.tools?.length ?? 0,
    last?.tools?.at(-1)?.status ?? null,
    state.error ?? null,
  ])
}

function createClientIO(
  client: Pick<HerdrClient, 'fileRead' | 'machineExec'>,
  homeDir: string,
  agyDataDir?: string,
): TranscriptIO {
  return {
    homeDir,
    ...(agyDataDir ? { agyDataDir } : {}),
    isLocal: (on) => on === null,
    async readLines({ on, path, offset, limit }) {
      return client.fileRead({
        ...(on !== null ? { on } : {}),
        path,
        offset,
        limit,
      })
    },
    async readLocalFile(filePath, maxBytes) {
      return readLocalFileNoFollow(filePath, maxBytes)
    },
    async exec({ on, argv, cwd, timeout }) {
      const res = await client.machineExec({
        ...(on !== null ? { on } : {}),
        argv,
        ...(cwd ? { cwd } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
      })
      return {
        code: res.code,
        stdout: res.stdout,
        stderr: res.stderr,
        timedOut: res.timed_out,
        truncated: res.truncated,
      }
    },
  }
}

export class HerdrTranscriptService {
  private readonly client: HerdrTranscriptServiceOptions['client']
  private readonly fetchVelaMessages?: VelaMessagesFetcher
  private readonly io: TranscriptIO
  private readonly pageSize?: number
  private readonly cache = new Map<string, CacheEntry>()
  private readonly manualBindings = new Map<string, ManualBinding>()
  private readonly watched = new Map<string, WatchEntry>()
  private readonly pausedAddresses = new Set<string>()
  private readonly backgroundRefreshes = new Set<string>()
  private readonly lastEmittedSig = new Map<string, string>()
  private readonly listeners = new Set<
    (state: HerdrTranscriptState<Message>) => void
  >()
  private readonly unsubscribeClient: () => void
  private disposed = false

  constructor(options: HerdrTranscriptServiceOptions) {
    this.client = options.client
    this.fetchVelaMessages = options.fetchVelaMessages
    this.pageSize = options.pageSize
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
  ): Promise<HerdrTranscriptState<Message>> {
    if (!this.disposed) {
      const terminal = this.findTerminal(address)
      const cached = this.cache.get(address)
      if (
        terminal &&
        cached &&
        cached.binding.kind !== 'unbound' &&
        !cached.state.error &&
        cached.bindingSig === terminalBindingSignature(terminal) &&
        cached.manualKey === this.manualBindingKey(address)
      ) {
        if (watch) {
          this.ensureWatched(terminal, cached.binding)
        }
        this.touchCache(address, cached)
        this.lastEmittedSig.set(address, stateSignature(cached.state))
        void this.refreshCachedInBackground(address, cached.bindingKey)
        return cached.state
      }
    }
    const state = await this.loadTranscript(address, watch)
    this.lastEmittedSig.set(address, stateSignature(state))
    return state
  }

  private async loadTranscript(
    address: string,
    watch: boolean,
  ): Promise<HerdrTranscriptState<Message>> {
    if (this.disposed) {
      return {
        terminal: address,
        binding: { kind: 'unbound', engine: 'unknown', reason: 'disposed' },
        messages: [],
        hasEarlier: false,
        totalLines: 0,
      }
    }
    const terminal = this.findTerminal(address)
    if (!terminal) {
      this.unwatch(address)
      return {
        terminal: address,
        binding: {
          kind: 'unbound',
          engine: 'unknown',
          reason: 'terminal_not_found',
        },
        messages: [],
        hasEarlier: false,
        totalLines: 0,
      }
    }

    const binding = await resolveSessionBinding({
      terminal: toBindingTerminal(terminal),
      io: this.io,
      manual: this.manualBindings.get(address) ?? null,
    })

    const state = await this.loadForBinding(terminal, binding)
    if (watch) {
      this.ensureWatched(terminal, binding)
    }
    return state
  }

  async loadEarlier(address: string): Promise<HerdrTranscriptState<Message>> {
    const cached = this.cache.get(address)
    if (!cached) return this.getTranscript(address, this.watched.has(address))

    if (cached.binding.kind === 'file' && cached.reader) {
      try {
        const parsed = await cached.reader.loadEarlier()
        const state: HerdrTranscriptState<Message> = {
          terminal: address,
          binding: toPublicBinding(cached.binding),
          messages: parsed.messages,
          ...(parsed.model ? { model: parsed.model } : {}),
          hasEarlier: parsed.hasEarlier,
          totalLines: parsed.totalLines,
        }
        cached.state = state
        this.touchCache(address, cached)
        this.emitIfChanged(state)
        return state
      } catch (error) {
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
      const page = await this.fetchVelaMessages({
        sessionId: cached.binding.sessionId,
        before: cached.prevCursor,
        limit: VELA_RPC_PAGE_LIMIT,
      })
      const existingIds = new Set(cached.state.messages.map((m) => m.id))
      const older = page.messages.filter((m) => !existingIds.has(m.id))
      const merged = [...older, ...cached.state.messages]
      cached.prevCursor = page.prevCursor
      const state: HerdrTranscriptState<Message> = {
        terminal: address,
        binding: toPublicBinding(cached.binding),
        messages: merged,
        hasEarlier: Boolean(page.prevCursor),
        totalLines: merged.length,
      }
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
    this.cache.delete(address)
    const state = await this.getTranscript(address, this.watched.has(address))
    this.emit(state)
    return state
  }

  unwatch(address: string): void {
    this.pausedAddresses.delete(address)
    const entry = this.watched.get(address)
    if (!entry) return
    this.watched.delete(address)
    this.clearWatchTimers(entry)
    entry.watcher?.close()
  }

  unwatchAll(): void {
    this.pausedAddresses.clear()
    for (const address of [...this.watched.keys()]) {
      this.unwatch(address)
    }
  }

  /** Suspend active watchers while windows are hidden, and resume them on reopen. */
  setPaused(paused: boolean): void {
    if (this.disposed) return
    if (paused) {
      for (const address of [...this.watched.keys()]) {
        this.pausedAddresses.add(address)
        const entry = this.watched.get(address)
        if (!entry) continue
        this.watched.delete(address)
        this.clearWatchTimers(entry)
        entry.watcher?.close()
      }
      return
    }
    const toResume = [...this.pausedAddresses]
    this.pausedAddresses.clear()
    for (const address of toResume) {
      void this.loadTranscript(address, true)
        .then((state) => {
          this.emitIfChanged(state)
        })
        .catch(() => {})
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeClient()
    this.unwatchAll()
    this.cache.clear()
    this.manualBindings.clear()
    this.backgroundRefreshes.clear()
    this.lastEmittedSig.clear()
    this.listeners.clear()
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
        cached.binding.kind === 'unbound'
      ) {
        return
      }
      const next = await this.loadForBinding(terminal, cached.binding)
      if (
        !this.disposed &&
        this.cache.get(address)?.bindingKey === expectedBindingKey
      ) {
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

    const save = (
      state: HerdrTranscriptState<Message>,
      extra?: Pick<CacheEntry, 'reader' | 'prevCursor'>,
    ): HerdrTranscriptState<Message> => {
      this.touchCache(address, {
        bindingKey: key,
        bindingSig,
        manualKey,
        binding,
        ...extra,
        state,
      })
      return state
    }

    if (binding.kind === 'unbound') {
      return save({
        terminal: address,
        binding,
        messages: [],
        hasEarlier: false,
        totalLines: 0,
      })
    }

    if (binding.kind === 'vela-rpc') {
      if (!this.fetchVelaMessages) {
        return save({
          terminal: address,
          binding: toPublicBinding(binding),
          messages: [],
          hasEarlier: false,
          totalLines: 0,
          error: 'Vela daemon is unavailable',
        })
      }
      try {
        const page = await this.fetchVelaMessages({
          sessionId: binding.sessionId,
          recent: true,
          limit: VELA_RPC_PAGE_LIMIT,
        })
        return save(
          {
            terminal: address,
            binding: toPublicBinding(binding),
            messages: page.messages,
            hasEarlier: Boolean(page.prevCursor),
            totalLines: page.messages.length,
          },
          { prevCursor: page.prevCursor },
        )
      } catch (error) {
        return save({
          terminal: address,
          binding: toPublicBinding(binding),
          messages: cached?.state.messages ?? [],
          hasEarlier: cached?.state.hasEarlier ?? false,
          totalLines: cached?.state.totalLines ?? 0,
          error: error instanceof Error ? error.message : String(error),
        })
      }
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
      return save(
        {
          terminal: address,
          binding: toPublicBinding(binding),
          messages: parsed.messages,
          ...(parsed.model ? { model: parsed.model } : {}),
          hasEarlier: parsed.hasEarlier,
          totalLines: parsed.totalLines,
        },
        { reader },
      )
    } catch (error) {
      return save(
        {
          terminal: address,
          binding: toPublicBinding(binding),
          messages: cached?.state.messages ?? [],
          ...(cached?.state.model ? { model: cached.state.model } : {}),
          hasEarlier: cached?.state.hasEarlier ?? false,
          totalLines: cached?.state.totalLines ?? 0,
          error: error instanceof Error ? error.message : String(error),
        },
        { reader },
      )
    }
  }

  private ensureWatched(
    terminal: HerdrTerminal,
    binding: SessionBinding,
  ): void {
    const address = terminal.address
    let entry = this.watched.get(address)
    if (!entry) {
      entry = {
        address,
        lastRemoteFetchMs: Date.now(),
        lastTurn: terminal.turn,
        lastBindingSig: terminalBindingSignature(terminal),
      }
      this.watched.set(address, entry)
    } else {
      entry.lastTurn = terminal.turn
      entry.lastBindingSig = terminalBindingSignature(terminal)
    }

    const desiredPath =
      binding.kind === 'file' && this.io.isLocal(terminal.machine)
        ? binding.path
        : undefined

    if (entry.watchedPath === desiredPath) return
    entry.watcher?.close()
    entry.watcher = undefined
    entry.watchedPath = desiredPath
    if (!desiredPath) return

    try {
      entry.watcher = fsWatch(desiredPath, () => {
        this.scheduleLocalRefresh(address)
      })
      entry.watcher.on('error', () => {
        entry?.watcher?.close()
        if (entry) {
          entry.watcher = undefined
          entry.watchedPath = undefined
        }
      })
    } catch {
      // Fresh files (e.g. pi before first reply) may not exist yet; watch parent dir if present.
      try {
        entry.watcher = fsWatch(dirname(desiredPath), () => {
          this.scheduleLocalRefresh(address)
        })
        entry.watcher.on('error', () => {
          entry?.watcher?.close()
          if (entry) {
            entry.watcher = undefined
            entry.watchedPath = undefined
          }
        })
      } catch {
        entry.watchedPath = undefined
      }
    }
  }

  private scheduleLocalRefresh(address: string): void {
    const entry = this.watched.get(address)
    if (!entry || this.disposed) return
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = undefined
      void this.refreshWatched(address)
    }, LOCAL_WATCH_DEBOUNCE_MS)
  }

  private handleSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || this.watched.size === 0) return
    const byAddress = new Map(
      snapshot.terminals.map((item) => [item.address, item]),
    )

    for (const [address, entry] of [...this.watched.entries()]) {
      const terminal = byAddress.get(address)
      if (!terminal) {
        this.unwatch(address)
        this.emitIfChanged({
          terminal: address,
          binding: {
            kind: 'unbound',
            engine: 'unknown',
            reason: 'terminal_not_found',
          },
          messages: [],
          hasEarlier: false,
          totalLines: 0,
        })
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
          !entry.watcher)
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
    if (this.disposed || !this.watched.has(address)) return
    try {
      const state = await this.loadTranscript(address, true)
      this.emitIfChanged(state)
    } catch {
      // Errors are surfaced inside HerdrTranscriptState.error.
    }
  }

  private clearWatchTimers(entry: WatchEntry): void {
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer)
      entry.debounceTimer = undefined
    }
    if (entry.remoteTimer) {
      clearTimeout(entry.remoteTimer)
      entry.remoteTimer = undefined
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
