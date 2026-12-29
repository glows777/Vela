/**
 * Watch, signature, and `TranscriptIO` helpers for `HerdrTranscriptService`.
 */

import { type FSWatcher, watch as fsWatch } from 'node:fs'
import { dirname } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import {
  HERDR_GUI_LAUNCH_LABEL,
  type HerdrContextUsage,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrTranscriptBinding,
  type HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { withCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'
import type { HerdrClient } from './client.ts'
import { readLocalFileNoFollow } from './parsers/normalize.ts'
import type {
  BindingTerminal,
  ManualBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'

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
  return withCanonicalTurns({
    terminal: address,
    binding: { kind: 'unbound', engine: 'unknown', reason },
    messages: [],
    hasEarlier: false,
    totalLines: 0,
  })
}

export function emptyBindingState(
  address: string,
  binding: SessionBinding,
  error?: string,
): HerdrTranscriptState<Message> {
  return withCanonicalTurns({
    terminal: address,
    binding: toPublicBinding(binding),
    messages: [],
    hasEarlier: false,
    totalLines: 0,
    ...(error ? { error } : {}),
  })
}

export function failedBindingState(
  address: string,
  binding: SessionBinding,
  cached: HerdrTranscriptState<Message> | undefined,
  error: unknown,
): HerdrTranscriptState<Message> {
  return withCanonicalTurns({
    terminal: address,
    binding: toPublicBinding(binding),
    messages: cached?.messages ?? [],
    ...pickTranscriptMeta(cached),
    ...(cached?.sessionTitle ? { sessionTitle: cached.sessionTitle } : {}),
    hasEarlier: cached?.hasEarlier ?? false,
    totalLines: cached?.totalLines ?? 0,
    error: error instanceof Error ? error.message : String(error),
  })
}

function countTranscriptUserMessages(
  messages: readonly Message[] | undefined,
): number {
  if (!messages?.length) return 0
  let count = 0
  for (const msg of messages) {
    if (msg.role === 'user') count += 1
  }
  return count
}

export type TranscriptIdMode = 'byte' | 'line'

export type ResolvedActiveBinding = {
  terminal: HerdrTerminal
  binding: SessionBinding
  homeDir: string
  agyDataDir?: string
  idMode?: TranscriptIdMode
}

export function buildResolvedActiveBinding(
  terminal: HerdrTerminal,
  binding: SessionBinding,
  cached:
    | { bindingKey: string; reader?: { getIdMode(): TranscriptIdMode } }
    | undefined,
  io: Pick<TranscriptIO, 'homeDir' | 'agyDataDir' | 'isLocal'>,
): ResolvedActiveBinding {
  let idMode: TranscriptIdMode | undefined
  if (binding.kind === 'file') {
    idMode = io.isLocal(terminal.machine) ? 'byte' : 'line'
    if (cached?.reader && cached.bindingKey === bindingKeyOf(binding)) {
      idMode = cached.reader.getIdMode()
    }
  }
  return {
    terminal,
    binding,
    homeDir: io.homeDir,
    ...(io.agyDataDir ? { agyDataDir: io.agyDataDir } : {}),
    ...(idMode ? { idMode } : {}),
  }
}

export function toBindingTerminal(terminal: HerdrTerminal): BindingTerminal {
  return {
    address: terminal.address,
    machine: terminal.machine,
    cwd: terminal.cwd,
    argv: terminal.argv,
    state: terminal.state,
    title: terminal.title,
    created_ms: terminal.created_ms,
    pid: terminal.pid,
    foreground: terminal.foreground,
    labels: terminal.labels,
    status: terminal.status,
    records: terminal.records,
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

const LEADING_TITLE_SPINNER_RE = /^[\u2800-\u28ff✳✻✽✶✢·•⏳\s]+/

function normalizeBindingTitle(raw: string | undefined): string | null {
  if (!raw) return null
  const stripped = raw.replace(LEADING_TITLE_SPINNER_RE, '').trim()
  return stripped || null
}

export function terminalBindingSignature(terminal: HerdrTerminal): string {
  const fg = terminal.foreground
  return JSON.stringify([
    terminal.machine,
    terminal.cwd,
    terminal.state,
    terminal.engine ?? null,
    terminal.pid ?? null,
    fg?.pid ?? null,
    fg?.name ?? null,
    fg?.cwd ?? null,
    terminal.status?.app ?? null,
    normalizeBindingTitle(terminal.title),
    normalizeBindingTitle(terminal.status?.title),
    terminal.labels['vela.session'] ?? null,
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] ?? null,
    terminal.labels['alma.session'] ?? null,
    terminal.labels['pi.session_file'] ?? null,
    terminal.labels['herdr.resume'] ?? null,
    terminal.labels['hc.resume'] ?? null,
    terminal.labels['vela.keep_resume'] ?? null,
    terminal.records?.['7577']?.msg ?? null,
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
  client: Pick<HerdrClient, 'fileRead' | 'machineExec'> & {
    getSnapshot?: HerdrClient['getSnapshot']
    readScreen?: HerdrClient['readScreen']
  },
  homeDir: string,
  agyDataDir?: string,
  codexHome?: string,
): TranscriptIO {
  return {
    homeDir,
    ...(agyDataDir ? { agyDataDir } : {}),
    ...(codexHome ? { codexHome } : {}),
    remoteLookKey: client,
    isLocal: (on) => on === null,
    ...(client.getSnapshot
      ? {
          isSleepingTerminal(address: string) {
            return Boolean(client.getSnapshot!().sleeping?.[address])
          },
          getDisconnectedInfo(address: string) {
            return client.getSnapshot!().disconnected?.[address]
          },
          listRemoteTerminals(on: string) {
            return client.getSnapshot!()
              .terminals.filter((t) => t.machine === on && t.state === 'live')
              .map(toBindingTerminal)
          },
        }
      : {}),
    ...(client.readScreen
      ? {
          async readScreen(terminal: string) {
            try {
              const res = await client.readScreen!(terminal)
              return res.text
            } catch {
              return null
            }
          },
        }
      : {}),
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

export function parsedToTranscriptState(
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
  workspaceCwd?: string,
): HerdrTranscriptState<Message> {
  return withCanonicalTurns(
    {
      terminal: address,
      binding: toPublicBinding(binding),
      messages: parsed.messages,
      ...pickTranscriptMeta(parsed),
      hasEarlier: parsed.hasEarlier,
      totalLines: parsed.totalLines,
    },
    workspaceCwd ? { workspaceCwd } : undefined,
  )
}

export function invalidateCachedPrefetches(
  entries: Iterable<{ reader?: { invalidatePrefetch(): void } }>,
): void {
  for (const entry of entries) {
    entry.reader?.invalidatePrefetch()
  }
}

export function clearCollections(
  collections: readonly { clear(): void }[],
): void {
  for (const item of collections) item.clear()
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
      entry.pendingTimer.unref?.()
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

/** Schedules throttled remote/fallback transcript polling while a watched terminal is `working`. */
function scheduleThrottledRemoteRefresh(
  entry: WatchEntry,
  throttleMs: number,
  onRefresh: () => void,
  options?: {
    needsPoll?: boolean
    inFlight?: boolean
    allowImmediate?: boolean
  },
): void {
  if (options?.needsPoll === false) {
    if (entry.remoteTimer) {
      clearTimeout(entry.remoteTimer)
      entry.remoteTimer = undefined
    }
    return
  }
  if (options?.inFlight) return
  const elapsed = Date.now() - entry.lastRemoteFetchMs
  const allowImmediate = options?.allowImmediate ?? true
  if (allowImmediate && elapsed >= throttleMs) {
    entry.lastRemoteFetchMs = Date.now()
    onRefresh()
  } else if (!entry.remoteTimer) {
    entry.remoteTimer = setTimeout(
      () => {
        entry.remoteTimer = undefined
        entry.lastRemoteFetchMs = Date.now()
        onRefresh()
      },
      Math.max(10, throttleMs - elapsed),
    )
    entry.remoteTimer.unref?.()
  }
}

/** Keeps a remote / non-`fs.watch` working terminal refreshing continuously without piling up RPCs. */
export function syncRemoteWorkingTimer(input: {
  entry: WatchEntry | undefined
  terminal: HerdrTerminal | undefined
  bindingKind: SessionBinding['kind'] | undefined
  isLocal: boolean
  inFlight: boolean
  throttleMs: number
  allowImmediate: boolean
  markCompleted?: boolean
  onRefresh: () => void
}): void {
  const { entry, terminal } = input
  if (!entry) return
  if (input.markCompleted) entry.lastRemoteFetchMs = Date.now()
  const needsPoll = Boolean(
    terminal &&
      terminal.state === 'live' &&
      terminal.status?.state === 'working' &&
      (input.bindingKind === 'vela-rpc' ||
        (input.bindingKind === 'file' &&
          (!input.isLocal || !entry.watchingFile))),
  )
  scheduleThrottledRemoteRefresh(entry, input.throttleMs, input.onRefresh, {
    needsPoll,
    inFlight: input.inFlight,
    allowImmediate: input.allowImmediate,
  })
}

function scheduleEarlierPrefetchTimer(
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

export function scheduleSendNudgeTimers(input: {
  entry: WatchEntry
  delaysMs: readonly [number, number]
  getMessages: () => readonly Message[] | undefined
  isActive: () => boolean
  onRefresh: () => void
}): void {
  const { entry, delaysMs, getMessages, isActive, onRefresh } = input
  const beforeUsers = countTranscriptUserMessages(getMessages())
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
    if (isActive()) onRefresh()
  }, delaysMs[0])
  const followUpTimer = setTimeout(() => {
    remove(followUpTimer)
    if (
      isActive() &&
      countTranscriptUserMessages(getMessages()) <= beforeUsers
    ) {
      onRefresh()
    }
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

/** Schedules background prefetching for an active file-backed transcript reader when eligible. */
export function maybeScheduleEarlierPrefetch(input: {
  entry: WatchEntry | undefined
  cached:
    | {
        binding: SessionBinding
        reader?: {
          shouldPrefetchEarlier(): boolean
          prefetchEarlier(): Promise<void>
        }
        state: { hasEarlier: boolean }
      }
    | undefined
  delayMs: number
  isStillValid: (reader: object) => boolean
}): void {
  const { entry, cached, delayMs, isStillValid } = input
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
    if (isStillValid(reader)) void reader.prefetchEarlier()
  })
}

/** Reconciles watched terminal entries against a fresh `HerdrSnapshot`. */
export function reconcileWatchedSnapshot(input: {
  snapshot: HerdrSnapshot
  watched: Map<string, WatchEntry>
  onMissing: (address: string) => void
  onBindingOrTurnChanged: (address: string) => void
  onSteady: (address: string) => void
}): void {
  const byAddress = new Map(
    input.snapshot.terminals.map((item) => [item.address, item]),
  )
  for (const [address, entry] of [...input.watched.entries()]) {
    const terminal = byAddress.get(address)
    if (!terminal) {
      input.onMissing(address)
      continue
    }
    const sig = terminalBindingSignature(terminal)
    const changed =
      sig !== entry.lastBindingSig || terminal.turn !== entry.lastTurn
    entry.lastBindingSig = sig
    entry.lastTurn = terminal.turn
    if (changed) input.onBindingOrTurnChanged(address)
    else input.onSteady(address)
  }
}
