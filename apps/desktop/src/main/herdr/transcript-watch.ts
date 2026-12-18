/**
 * Watch, signature, and `TranscriptIO` helpers for `HerdrTranscriptService`.
 */

import { type FSWatcher, watch as fsWatch } from 'node:fs'
import { dirname } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrContextUsage,
  type HerdrTerminal,
  type HerdrTranscriptBinding,
  type HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import {
  assertUnderAllowedRoot,
  detectTerminalEngine,
  isTranscriptEngine,
  isValidSessionId,
  isValidVelaSessionId,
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
import {
  loadVelaRpcEarlierState,
  type RemoteVelaToolRow,
  type VelaMessagesFetcher,
} from './vela-remote.ts'

export type WatchEntry = {
  address: string
  watcher?: FSWatcher
  watchedPath?: string
  watchingFile: boolean
  debounceTimer?: ReturnType<typeof setTimeout>
  remoteTimer?: ReturnType<typeof setTimeout>
  pendingTimer?: ReturnType<typeof setTimeout>
  prefetchTimer?: ReturnType<typeof setTimeout>
  prefetchReader?: unknown
  nudgeTimers?: ReturnType<typeof setTimeout>[]
  lastRemoteFetchMs: number
  lastTurn: number
  lastBindingSig: string
}

export function unboundTranscriptState(
  address: string,
  reason: string,
): HerdrTranscriptState<Message> {
  return {
    terminal: address,
    binding: { kind: 'unbound', engine: 'unknown', reason },
    messages: [],
    hasEarlier: false,
    totalLines: 0,
  }
}

export function emptyBindingState(
  address: string,
  binding: SessionBinding,
  error?: string,
): HerdrTranscriptState<Message> {
  return {
    terminal: address,
    binding: toPublicBinding(binding),
    messages: [],
    hasEarlier: false,
    totalLines: 0,
    ...(error ? { error } : {}),
  }
}

export function failedBindingState(
  address: string,
  binding: SessionBinding,
  cached: HerdrTranscriptState<Message> | undefined,
  error: unknown,
): HerdrTranscriptState<Message> {
  return {
    terminal: address,
    binding: toPublicBinding(binding),
    messages: cached?.messages ?? [],
    ...pickTranscriptMeta(cached),
    ...(cached?.sessionTitle ? { sessionTitle: cached.sessionTitle } : {}),
    hasEarlier: cached?.hasEarlier ?? false,
    totalLines: cached?.totalLines ?? 0,
    error: error instanceof Error ? error.message : String(error),
  }
}

export function countTranscriptUserMessages(
  messages: readonly Message[] | undefined,
): number {
  if (!messages?.length) return 0
  let count = 0
  for (const msg of messages) {
    if (msg.role === 'user') count += 1
  }
  return count
}

export type ResolvedActiveBinding = {
  terminal: HerdrTerminal
  binding: SessionBinding
  homeDir: string
  agyDataDir?: string
}

export function toBindingTerminal(terminal: HerdrTerminal): BindingTerminal {
  return {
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

export function bindingKeyOf(binding: SessionBinding): string {
  if (binding.kind === 'file') {
    return `file:${binding.engine}:${binding.sessionId}:${binding.path}:${binding.source}`
  }
  if (binding.kind === 'vela-rpc') {
    return `vela:${binding.sessionId}:${binding.source}`
  }
  if (binding.kind === 'pending') {
    return `pending:${binding.engine}:${binding.sessionId ?? ''}:${binding.reason}`
  }
  return `unbound:${binding.engine}:${binding.reason}`
}

export function terminalBindingSignature(terminal: HerdrTerminal): string {
  const fg = terminal.foreground
  return JSON.stringify([
    terminal.machine,
    terminal.cwd,
    terminal.state,
    terminal.pid ?? null,
    fg?.pid ?? null,
    fg?.name ?? null,
    fg?.cwd ?? null,
    terminal.status?.app ?? null,
    terminal.labels['vela.session'] ?? null,
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] ?? null,
    terminal.labels['alma.session'] ?? null,
    terminal.labels['pi.session_file'] ?? null,
  ])
}

function pickTranscriptMeta(source?: {
  model?: string
  effort?: string
  permissionMode?: string
  contextUsage?: HerdrContextUsage
}): {
  model?: string
  effort?: string
  permissionMode?: string
  contextUsage?: HerdrContextUsage
} {
  if (!source) return {}
  return {
    ...(source.model ? { model: source.model } : {}),
    ...(source.effort ? { effort: source.effort } : {}),
    ...(source.permissionMode ? { permissionMode: source.permissionMode } : {}),
    ...(source.contextUsage ? { contextUsage: source.contextUsage } : {}),
  }
}

export function stateSignature(state: HerdrTranscriptState<Message>): string {
  const last = state.messages.at(-1)
  return JSON.stringify([
    state.binding,
    state.model ?? null,
    state.sessionTitle ?? null,
    state.effort ?? null,
    state.permissionMode ?? null,
    state.contextUsage?.usedTokens ?? null,
    state.contextUsage?.maxTokens ?? null,
    state.contextUsage?.percent ?? null,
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

export function createClientIO(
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

function clearWatchTimers(entry: WatchEntry): void {
  if (entry.debounceTimer) {
    clearTimeout(entry.debounceTimer)
    entry.debounceTimer = undefined
  }
  if (entry.remoteTimer) {
    clearTimeout(entry.remoteTimer)
    entry.remoteTimer = undefined
  }
  if (entry.pendingTimer) {
    clearTimeout(entry.pendingTimer)
    entry.pendingTimer = undefined
  }
  if (entry.prefetchTimer) {
    clearTimeout(entry.prefetchTimer)
    entry.prefetchTimer = undefined
  }
  entry.prefetchReader = undefined
  if (entry.nudgeTimers?.length) {
    for (const timer of entry.nudgeTimers) clearTimeout(timer)
    entry.nudgeTimers = undefined
  }
}

export function closeWatchEntry(entry: WatchEntry): void {
  clearWatchTimers(entry)
  entry.watcher?.close()
}

function parsedToTranscriptState(
  address: string,
  binding: SessionBinding,
  parsed: {
    messages: Message[]
    model?: string
    effort?: string
    permissionMode?: string
    contextUsage?: HerdrContextUsage
    hasEarlier: boolean
    totalLines: number
  },
): HerdrTranscriptState<Message> {
  return {
    terminal: address,
    binding: toPublicBinding(binding),
    messages: parsed.messages,
    ...pickTranscriptMeta(parsed),
    hasEarlier: parsed.hasEarlier,
    totalLines: parsed.totalLines,
  }
}

export function invalidateCachedPrefetches(
  entries: Iterable<{ reader?: { invalidatePrefetch(): void } }>,
): void {
  for (const entry of entries) {
    entry.reader?.invalidatePrefetch()
  }
}

export async function loadFileTranscriptState(input: {
  address: string
  terminal: HerdrTerminal
  binding: Extract<SessionBinding, { kind: 'file' }>
  cachedReader?: TranscriptTailReader
  cachedState?: HerdrTranscriptState<Message>
  io: TranscriptIO
  pageSize?: number
}): Promise<{
  state: HerdrTranscriptState<Message>
  reader: TranscriptTailReader
}> {
  const reader =
    input.cachedReader ??
    createTranscriptTailReader({
      binding: input.binding,
      on: input.terminal.machine,
      io: input.io,
      ...(input.pageSize ? { pageSize: input.pageSize } : {}),
    })
  try {
    const parsed = input.cachedReader
      ? await reader.tail()
      : await reader.open()
    return {
      state: parsedToTranscriptState(input.address, input.binding, parsed),
      reader,
    }
  } catch (error) {
    return {
      state: failedBindingState(
        input.address,
        input.binding,
        input.cachedState,
        error,
      ),
      reader,
    }
  }
}

export function syncWatchedEntry(input: {
  watched: Map<string, WatchEntry>
  terminal: HerdrTerminal
  binding: SessionBinding
  state: HerdrTranscriptState<Message>
  isLocal: boolean
  pendingPollMs: number
  onLocalChange: () => void
  onPoll: () => void
}): void {
  const entry = upsertWatchEntry(input.watched, input.terminal)
  const desiredPath =
    input.binding.kind === 'file' && input.isLocal
      ? input.binding.path
      : undefined
  syncLocalWatcher(entry, desiredPath, input.onLocalChange)
  const shouldPoll = needsStartupPoll({
    terminal: input.terminal,
    binding: input.binding,
    state: input.state,
    entry,
    isLocal: input.isLocal,
  })
  syncPendingPollTimer(entry, shouldPoll, input.pendingPollMs, input.onPoll)
}

function upsertWatchEntry(
  watched: Map<string, WatchEntry>,
  terminal: HerdrTerminal,
): WatchEntry {
  const sig = terminalBindingSignature(terminal)
  const existing = watched.get(terminal.address)
  if (existing) {
    existing.lastTurn = terminal.turn
    existing.lastBindingSig = sig
    return existing
  }
  const created: WatchEntry = {
    address: terminal.address,
    watchingFile: false,
    lastRemoteFetchMs: Date.now(),
    lastTurn: terminal.turn,
    lastBindingSig: sig,
  }
  watched.set(terminal.address, created)
  return created
}

function syncPendingPollTimer(
  entry: WatchEntry,
  shouldPoll: boolean,
  delayMs: number,
  onPoll: () => void,
): void {
  if (shouldPoll) {
    if (!entry.pendingTimer) {
      entry.pendingTimer = setTimeout(() => {
        entry.pendingTimer = undefined
        onPoll()
      }, delayMs)
    }
    return
  }
  if (entry.pendingTimer) {
    clearTimeout(entry.pendingTimer)
    entry.pendingTimer = undefined
  }
}

export function isReusableTranscriptCache(
  terminal: HerdrTerminal | undefined,
  cached:
    | {
        binding: SessionBinding
        bindingSig: string
        manualKey: string | null
        state: HerdrTranscriptState<Message>
      }
    | undefined,
  manual: ManualBinding | undefined,
): boolean {
  return Boolean(
    terminal &&
      cached &&
      cached.binding.kind !== 'unbound' &&
      cached.binding.kind !== 'pending' &&
      !cached.state.error &&
      cached.bindingSig === terminalBindingSignature(terminal) &&
      cached.manualKey === manualBindingKeyOf(manual),
  )
}

export function scheduleDebouncedRefresh(
  entry: WatchEntry,
  delayMs: number,
  onRefresh: () => void,
): void {
  if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
  entry.debounceTimer = setTimeout(() => {
    entry.debounceTimer = undefined
    onRefresh()
  }, delayMs)
}

export function scheduleThrottledRemoteRefresh(
  entry: WatchEntry,
  throttleMs: number,
  onRefresh: () => void,
): void {
  const elapsed = Date.now() - entry.lastRemoteFetchMs
  if (elapsed >= throttleMs) {
    entry.lastRemoteFetchMs = Date.now()
    onRefresh()
  } else if (!entry.remoteTimer) {
    entry.remoteTimer = setTimeout(() => {
      entry.remoteTimer = undefined
      entry.lastRemoteFetchMs = Date.now()
      onRefresh()
    }, throttleMs - elapsed)
  }
}

export function scheduleEarlierPrefetchTimer(
  entry: WatchEntry,
  reader: unknown,
  delayMs: number,
  onPrefetch: () => void,
): void {
  if (entry.prefetchTimer) {
    if (entry.prefetchReader === reader && delayMs > 0) return
    clearTimeout(entry.prefetchTimer)
    entry.prefetchTimer = undefined
    entry.prefetchReader = undefined
  }
  entry.prefetchReader = reader
  entry.prefetchTimer = setTimeout(() => {
    entry.prefetchTimer = undefined
    entry.prefetchReader = undefined
    onPrefetch()
  }, delayMs)
}

export function scheduleSendNudgeTimers(
  entry: WatchEntry,
  delaysMs: readonly [number, number],
  onFast: () => void,
  onFollowUp: () => void,
): void {
  if (entry.nudgeTimers?.length) {
    for (const timer of entry.nudgeTimers) clearTimeout(timer)
  }
  const timers: ReturnType<typeof setTimeout>[] = []
  const remove = (timer: ReturnType<typeof setTimeout>) => {
    const idx = timers.indexOf(timer)
    if (idx >= 0) timers.splice(idx, 1)
    if (timers.length === 0 && entry.nudgeTimers === timers) {
      entry.nudgeTimers = undefined
    }
  }
  const fastTimer = setTimeout(() => {
    remove(fastTimer)
    onFast()
  }, delaysMs[0])
  const followUpTimer = setTimeout(() => {
    remove(followUpTimer)
    onFollowUp()
  }, delaysMs[1])
  timers.push(fastTimer, followUpTimer)
  entry.nudgeTimers = timers
}

/**
 * Attach or upgrade a local `fs.watch` handle for `desiredPath`.
 * When `desiredPath` does not exist yet, watches its parent directory if present
 * and leaves `watchingFile = false` so the next refresh upgrades to the file itself.
 */
function syncLocalWatcher(
  entry: WatchEntry,
  desiredPath: string | undefined,
  onLocalChange: () => void,
): void {
  if (!desiredPath) {
    if (entry.watcher || entry.watchedPath) {
      entry.watcher?.close()
      entry.watcher = undefined
      entry.watchedPath = undefined
      entry.watchingFile = false
    }
    return
  }

  if (entry.watchedPath === desiredPath && entry.watchingFile) return

  const resetOnError = () => {
    entry.watcher?.close()
    entry.watcher = undefined
    entry.watchedPath = undefined
    entry.watchingFile = false
  }

  try {
    const fileWatcher = fsWatch(desiredPath, onLocalChange)
    entry.watcher?.close()
    entry.watcher = fileWatcher
    entry.watchedPath = desiredPath
    entry.watchingFile = true
    fileWatcher.on('error', resetOnError)
    return
  } catch {
    // File does not exist yet; fall back to parent directory if present.
  }

  const parentDir = dirname(desiredPath)
  if (entry.watcher && !entry.watchingFile && entry.watchedPath === parentDir) {
    return
  }

  entry.watcher?.close()
  entry.watcher = undefined
  entry.watchedPath = undefined
  entry.watchingFile = false

  try {
    const dirWatcher = fsWatch(parentDir, onLocalChange)
    entry.watcher = dirWatcher
    entry.watchedPath = parentDir
    entry.watchingFile = false
    dirWatcher.on('error', resetOnError)
  } catch {
    // Neither file nor parent dir exists yet (e.g. brand new project dir); watched poll will pick it up.
  }
}

/** True while an actively viewed terminal still awaits its initial transcript file or first message. */
function needsStartupPoll(input: {
  terminal: HerdrTerminal
  binding: SessionBinding
  state: HerdrTranscriptState<Message>
  entry: WatchEntry
  isLocal: boolean
}): boolean {
  const { terminal, binding, state, entry, isLocal } = input
  if (terminal.state === 'finished' || state.error) return false
  if (binding.kind === 'pending') return true
  if (binding.kind === 'vela-rpc') return state.messages.length === 0
  if (binding.kind === 'file') {
    if (state.totalLines === 0) return true
    if (isLocal && !entry.watchingFile) return true
  }
  return false
}

/** Best-effort persist `vela.session` once when a GUI-launched `codex`/`agy` terminal binds via FD/lock. */
export function persistAutoSessionLabel(input: {
  terminal: HerdrTerminal
  binding: SessionBinding
  labelFn?: HerdrClient['label']
  persisted: Set<string>
}): void {
  const { terminal, binding, labelFn, persisted } = input
  if (
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] !== '1' ||
    terminal.labels['vela.session'] ||
    binding.kind !== 'file' ||
    (binding.engine !== 'codex' && binding.engine !== 'agy') ||
    (binding.source !== 'pid' && binding.source !== 'lock') ||
    typeof labelFn !== 'function'
  ) {
    return
  }
  const key = `${terminal.address}:${binding.engine}:${binding.sessionId}`
  if (persisted.has(key)) return
  persisted.add(key)
  void labelFn(terminal.address, {
    'vela.session': `${binding.engine}:id:${binding.sessionId}`,
  }).catch(() => {
    persisted.delete(key)
  })
}

export function manualBindingKeyOf(
  manual: ManualBinding | undefined,
): string | null {
  return manual
    ? `${manual.engine}:${manual.sessionId}:${manual.path ?? ''}`
    : null
}

/** LRU touch + eviction helper shared by `HerdrTranscriptService`. */
export function touchTranscriptCache<
  T extends { reader?: { invalidatePrefetch(): void } },
>(
  cache: Map<string, T>,
  lastEmittedSig: Map<string, string>,
  address: string,
  entry: T,
  maxEntries: number,
): void {
  cache.delete(address)
  cache.set(address, entry)
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.get(oldest)?.reader?.invalidatePrefetch()
    cache.delete(oldest)
    lastEmittedSig.delete(oldest)
  }
}

/** Validates and builds a manual transcript binding under the engine's allowed root. */
export function validateManualBinding(input: {
  address: string
  terminal: HerdrTerminal | undefined
  sessionId: string
  path: string
  io: TranscriptIO
}): ManualBinding {
  const { address, terminal, sessionId, path, io } = input
  if (!terminal) throw new Error(`Herdr terminal not found: ${address}`)
  const engine = detectTerminalEngine(toBindingTerminal(terminal))
  if (engine !== 'vela' && !isTranscriptEngine(engine)) {
    throw new Error(`Cannot bind transcript for engine: ${engine}`)
  }
  if (engine === 'vela') {
    if (!isValidVelaSessionId(sessionId)) {
      throw new TypeError(`Invalid transcript sessionId: ${sessionId}`)
    }
    if (path && path !== sessionId) {
      throw new TypeError(`Invalid transcript path for vela: ${path}`)
    }
    return { engine: 'vela', sessionId }
  }
  if (!isValidSessionId(sessionId)) {
    throw new TypeError(`Invalid transcript sessionId: ${sessionId}`)
  }
  assertUnderAllowedRoot(engine, path, io.homeDir, {
    agyDataDir: io.isLocal(terminal.machine) ? io.agyDataDir : undefined,
    verifyLocal: io.isLocal(terminal.machine),
  })
  return { engine, sessionId, path }
}

/** Loads an older page for a cached `file` or `vela-rpc` transcript binding. */
export async function loadEarlierCachedPage(input: {
  address: string
  terminal?: HerdrTerminal
  binding: SessionBinding
  reader?: TranscriptTailReader
  prevCursor?: string
  pendingRemoteToolRows?: readonly RemoteVelaToolRow[]
  currentState: HerdrTranscriptState<Message>
  io: TranscriptIO
  fetchVelaMessages?: VelaMessagesFetcher
}): Promise<{
  kind: 'file' | 'vela-rpc' | 'none'
  state: HerdrTranscriptState<Message>
  prevCursor?: string
  pendingRemoteToolRows?: RemoteVelaToolRow[]
  failed?: boolean
}> {
  const {
    address,
    terminal,
    binding,
    reader,
    prevCursor,
    pendingRemoteToolRows,
    currentState,
    io,
    fetchVelaMessages,
  } = input
  if (binding.kind === 'file' && reader) {
    try {
      const parsed = await reader.loadEarlier()
      const base = parsedToTranscriptState(address, binding, parsed)
      const state = currentState.sessionTitle
        ? { ...base, sessionTitle: currentState.sessionTitle }
        : base
      return { kind: 'file', state }
    } catch (error) {
      return {
        kind: 'file',
        failed: true,
        state: {
          ...currentState,
          error: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
  if (binding.kind === 'vela-rpc' && prevCursor && terminal) {
    try {
      const loaded = await loadVelaRpcEarlierState({
        address,
        terminal,
        binding,
        prevCursor,
        cached: currentState,
        pendingRemoteToolRows,
        io,
        fetchVelaMessages,
      })
      return {
        kind: 'vela-rpc',
        state: loaded.state,
        prevCursor: loaded.prevCursor,
        pendingRemoteToolRows: loaded.pendingRemoteToolRows,
      }
    } catch (error) {
      return {
        kind: 'vela-rpc',
        failed: true,
        state: {
          ...currentState,
          error: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
  return { kind: 'none', state: currentState }
}

/** Suspends all active `WatchEntry` handles into `pausedAddresses` while windows are hidden. */
export function suspendWatchedEntries(
  watched: Map<string, WatchEntry>,
  desiredWatched: ReadonlySet<string>,
  pausedAddresses: Set<string>,
): void {
  for (const address of desiredWatched) pausedAddresses.add(address)
  for (const [address, entry] of [...watched.entries()]) {
    watched.delete(address)
    closeWatchEntry(entry)
  }
}
