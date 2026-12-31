/**
 * Local `fs.watch`, remote working-poll timers, debounce/nudge scheduling,
 * watch-set lifecycle (`TranscriptWatchRegistry`), and cache/snapshot
 * reconciliation helpers for `HerdrTranscriptService`.
 */

import { type FSWatcher, watch as fsWatch } from 'node:fs'
import { dirname } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { SessionBinding } from './parsers/types.ts'
import { createClientIO } from './transcript-store/io.ts'
import {
  bindingKeyOf,
  failedBindingState,
  manualBindingKeyOf,
  type ResolvedActiveBinding,
  stateSignature,
  type TranscriptIdMode,
  terminalBindingSignature,
  toBindingTerminal,
  unboundTranscriptState,
} from './transcript-store/state.ts'

export {
  bindingKeyOf,
  createClientIO,
  failedBindingState,
  manualBindingKeyOf,
  type ResolvedActiveBinding,
  stateSignature,
  type TranscriptIdMode,
  terminalBindingSignature,
  toBindingTerminal,
  unboundTranscriptState,
}

const LOCAL_WATCH_DEBOUNCE_MS = 50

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

function closeWatchEntry(entry: WatchEntry): void {
  clearWatchTimers(entry)
  entry.watcher?.close()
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

function scheduleDebouncedRefresh(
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
    // Neither file nor parent dir exists yet; watched poll will pick it up.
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

/**
 * Owns watched terminal handles, generation counters, pause/resume suspension,
 * debounced local refresh timers, remote working polls, and earlier-page prefetch timers.
 */
export class TranscriptWatchRegistry {
  readonly watched = new Map<string, WatchEntry>()
  readonly desired = new Set<string>()
  readonly pausedAddresses = new Set<string>()
  readonly inFlightRefreshes = new Set<string>()
  readonly queuedRefreshes = new Map<string, boolean>()
  private readonly watchGen = new Map<string, number>()

  markDesired(address: string): number {
    this.desired.add(address)
    return this.bumpGen(address)
  }

  bumpGen(address: string): number {
    const next = (this.watchGen.get(address) ?? 0) + 1
    this.watchGen.set(address, next)
    return next
  }

  isStillDesired(address: string, disposed: boolean, gen?: number): boolean {
    return (
      !disposed &&
      this.desired.has(address) &&
      (gen === undefined || this.watchGen.get(address) === gen)
    )
  }

  isActive(address: string, disposed: boolean, paused: boolean): boolean {
    return !disposed && !paused && this.watched.has(address)
  }

  syncEntry(input: {
    terminal: HerdrTerminal
    binding: SessionBinding
    state: HerdrTranscriptState<Message>
    isLocal: boolean
    pendingPollMs: number
    onLocalChange: () => void
    onPoll: () => void
  }): void {
    const entry = upsertWatchEntry(this.watched, input.terminal)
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

  scheduleLocalRefresh(
    address: string,
    stopped: boolean,
    onRefresh: () => void,
  ): void {
    const entry = this.watched.get(address)
    if (!entry || stopped) return
    scheduleDebouncedRefresh(entry, LOCAL_WATCH_DEBOUNCE_MS, onRefresh)
  }

  scheduleEarlierPrefetch(input: {
    address: string
    stopped: boolean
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
    if (input.stopped) return
    const entry = this.watched.get(input.address)
    const reader =
      input.cached?.binding.kind === 'file' ? input.cached.reader : undefined
    if (
      !entry ||
      !reader ||
      !input.cached?.state.hasEarlier ||
      !reader.shouldPrefetchEarlier()
    ) {
      return
    }
    scheduleEarlierPrefetchTimer(entry, reader, input.delayMs, () => {
      if (input.isStillValid(reader)) void reader.prefetchEarlier()
    })
  }

  syncRemoteWorkingPoll(input: {
    address: string
    stopped: boolean
    terminal: HerdrTerminal | undefined
    bindingKind: SessionBinding['kind'] | undefined
    isLocal: boolean
    throttleMs: number
    allowImmediate: boolean
    markCompleted?: boolean
    onRefresh: () => void
  }): void {
    if (input.stopped) return
    const entry = this.watched.get(input.address)
    if (!entry) return
    if (input.markCompleted) entry.lastRemoteFetchMs = Date.now()
    const needsPoll = Boolean(
      input.terminal &&
        input.terminal.state === 'live' &&
        input.terminal.status?.state === 'working' &&
        (input.bindingKind === 'vela-rpc' ||
          (input.bindingKind === 'file' &&
            (!input.isLocal || !entry.watchingFile))),
    )
    scheduleThrottledRemoteRefresh(entry, input.throttleMs, input.onRefresh, {
      needsPoll,
      inFlight: this.inFlightRefreshes.has(input.address),
      allowImmediate: input.allowImmediate,
    })
  }

  unwatch(address: string, onClear: (address: string) => void): void {
    this.desired.delete(address)
    this.bumpGen(address)
    this.pausedAddresses.delete(address)
    this.queuedRefreshes.delete(address)
    onClear(address)
    const entry = this.watched.get(address)
    if (!entry) return
    this.watched.delete(address)
    closeWatchEntry(entry)
  }

  unwatchAll(onClear: (address: string) => void): void {
    for (const address of new Set([
      ...this.desired,
      ...this.pausedAddresses,
      ...this.watched.keys(),
    ])) {
      this.unwatch(address, onClear)
    }
    this.desired.clear()
    this.pausedAddresses.clear()
    this.queuedRefreshes.clear()
  }

  suspendAll(): void {
    this.queuedRefreshes.clear()
    for (const address of this.desired) this.pausedAddresses.add(address)
    for (const [address, entry] of [...this.watched.entries()]) {
      this.watched.delete(address)
      closeWatchEntry(entry)
    }
  }

  clearAll(): void {
    clearCollections([
      this.watchGen,
      this.inFlightRefreshes,
      this.queuedRefreshes,
      this.desired,
      this.pausedAddresses,
      this.watched,
    ])
  }
}
