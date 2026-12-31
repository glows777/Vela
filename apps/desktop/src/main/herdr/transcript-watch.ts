/**
 * Local `fs.watch`, remote working-poll timers, debounce/nudge scheduling,
 * watch-set lifecycle (`TranscriptWatchRegistry`), `chatMissGrace` controller,
 * and cache helpers.
 */

import { type FSWatcher, watch as fsWatch } from 'node:fs'
import { dirname } from 'node:path'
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
import type { SessionBinding } from './parsers/types.ts'
import { createClientIO } from './transcript-store/io.ts'
import {
  bindingKeyOf,
  failedBindingState,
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

function closeWatchEntry(e: WatchEntry): void {
  for (const k of [
    'debounceTimer',
    'remoteTimer',
    'pendingTimer',
    'prefetchTimer',
  ] as const) {
    if (e[k]) clearTimeout(e[k])
    e[k] = undefined
  }
  e.prefetchReader = undefined
  for (const t of e.nudgeTimers ?? []) clearTimeout(t)
  e.nudgeTimers = undefined
  e.watcher?.close()
}

export function scheduleSendNudgeTimers(input: {
  entry: WatchEntry
  delaysMs: readonly [number, number]
  getMessages: () => readonly Message[] | undefined
  isActive: () => boolean
  onRefresh: () => void
}): void {
  const { entry, delaysMs, getMessages, isActive, onRefresh } = input
  const users = () =>
    (getMessages() ?? []).reduce((n, m) => n + (m.role === 'user' ? 1 : 0), 0)
  const before = users()
  for (const t of entry.nudgeTimers ?? []) clearTimeout(t)
  const timers: ReturnType<typeof setTimeout>[] = []
  const drop = (t: ReturnType<typeof setTimeout>) => {
    const i = timers.indexOf(t)
    if (i >= 0) timers.splice(i, 1)
    if (!timers.length && entry.nudgeTimers === timers)
      entry.nudgeTimers = undefined
  }
  const fast = setTimeout(() => {
    drop(fast)
    if (isActive()) onRefresh()
  }, delaysMs[0])
  const follow = setTimeout(() => {
    drop(follow)
    if (isActive() && users() <= before) onRefresh()
  }, delaysMs[1])
  timers.push(fast, follow)
  entry.nudgeTimers = timers
}

function syncLocalWatcher(
  e: WatchEntry,
  path: string | undefined,
  onChange: () => void,
): void {
  const reset = () => {
    e.watcher?.close()
    e.watcher = e.watchedPath = undefined
    e.watchingFile = false
  }
  if (!path) {
    if (e.watcher || e.watchedPath) reset()
    return
  }
  if (e.watchedPath === path && e.watchingFile) return
  try {
    const w = fsWatch(path, onChange)
    e.watcher?.close()
    e.watcher = w
    e.watchedPath = path
    e.watchingFile = true
    w.on('error', reset)
    return
  } catch {}
  const dir = dirname(path)
  if (e.watcher && !e.watchingFile && e.watchedPath === dir) return
  reset()
  try {
    const w = fsWatch(dir, onChange)
    e.watcher = w
    e.watchedPath = dir
    w.on('error', reset)
  } catch {}
}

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

export class TranscriptWatchRegistry {
  readonly watched = new Map<string, WatchEntry>()
  readonly desired = new Set<string>()
  readonly pausedAddresses = new Set<string>()
  readonly inFlightRefreshes = new Set<string>()
  readonly queuedRefreshes = new Map<string, boolean>()
  private readonly watchGen = new Map<string, number>()

  constructor(
    private readonly cfg: {
      isDisposed: () => boolean
      isStopped: () => boolean
      pendingPollMs: number
      remoteWorkingPollMs: number
      onRefresh: (address: string) => void
    },
  ) {}

  markDesired(a: string): number {
    this.desired.add(a)
    return this.bumpGen(a)
  }

  bumpGen(a: string): number {
    const next = (this.watchGen.get(a) ?? 0) + 1
    this.watchGen.set(a, next)
    return next
  }

  isStillDesired(a: string, gen?: number): boolean {
    return (
      !this.cfg.isDisposed() &&
      this.desired.has(a) &&
      (gen === undefined || this.watchGen.get(a) === gen)
    )
  }

  isActive(a: string): boolean {
    return !this.cfg.isStopped() && this.watched.has(a)
  }

  syncEntry(
    terminal: HerdrTerminal,
    binding: SessionBinding,
    state: HerdrTranscriptState<Message>,
    isLocal: boolean,
  ): void {
    const a = terminal.address
    const sig = terminalBindingSignature(terminal)
    let e = this.watched.get(a)
    if (e) {
      e.lastTurn = terminal.turn
      e.lastBindingSig = sig
    } else {
      e = {
        address: a,
        watchingFile: false,
        lastRemoteFetchMs: Date.now(),
        lastTurn: terminal.turn,
        lastBindingSig: sig,
      }
      this.watched.set(a, e)
    }
    syncLocalWatcher(
      e,
      binding.kind === 'file' && isLocal ? binding.path : undefined,
      () => this.scheduleLocalRefresh(a),
    )
    const shouldPoll =
      terminal.state !== 'finished' &&
      !state.error &&
      (binding.kind === 'pending' ||
        (binding.kind === 'vela-rpc' && !state.messages.length) ||
        (binding.kind === 'file' &&
          (state.totalLines === 0 || (isLocal && !e.watchingFile))))
    if (shouldPoll && !e.pendingTimer) {
      e.pendingTimer = setTimeout(() => {
        e.pendingTimer = undefined
        this.cfg.onRefresh(a)
      }, this.cfg.pendingPollMs)
      e.pendingTimer.unref?.()
    } else if (!shouldPoll && e.pendingTimer) {
      clearTimeout(e.pendingTimer)
      e.pendingTimer = undefined
    }
  }

  scheduleLocalRefresh(a: string): void {
    const e = this.watched.get(a)
    if (!e || this.cfg.isStopped()) return
    if (e.debounceTimer) clearTimeout(e.debounceTimer)
    e.debounceTimer = setTimeout(() => {
      e.debounceTimer = undefined
      this.cfg.onRefresh(a)
    }, LOCAL_WATCH_DEBOUNCE_MS)
  }

  scheduleEarlierPrefetch(
    a: string,
    cached:
      | {
          binding: SessionBinding
          reader?: {
            shouldPrefetchEarlier(): boolean
            prefetchEarlier(): Promise<void>
          }
          state: { hasEarlier: boolean }
        }
      | undefined,
    delayMs: number,
    isStillValid: (r: object) => boolean,
  ): void {
    if (this.cfg.isStopped()) return
    const e = this.watched.get(a)
    const reader = cached?.binding.kind === 'file' ? cached.reader : undefined
    if (
      !e ||
      !reader ||
      !cached?.state.hasEarlier ||
      !reader.shouldPrefetchEarlier()
    )
      return
    if (e.prefetchTimer) {
      if (e.prefetchReader === reader && delayMs > 0) return
      clearTimeout(e.prefetchTimer)
    }
    e.prefetchReader = reader
    e.prefetchTimer = setTimeout(() => {
      e.prefetchTimer = e.prefetchReader = undefined
      if (isStillValid(reader)) void reader.prefetchEarlier()
    }, delayMs)
  }

  syncRemoteWorkingPoll(
    a: string,
    t: HerdrTerminal | undefined,
    kind: SessionBinding['kind'] | undefined,
    isLocal: boolean,
    allowImmediate: boolean,
    markCompleted = false,
  ): void {
    if (this.cfg.isStopped()) return
    const e = this.watched.get(a)
    if (!e) return
    if (markCompleted) e.lastRemoteFetchMs = Date.now()
    const needs = Boolean(
      t?.state === 'live' &&
        t.status?.state === 'working' &&
        (kind === 'vela-rpc' ||
          (kind === 'file' && (!isLocal || !e.watchingFile))),
    )
    if (!needs) {
      if (e.remoteTimer) clearTimeout(e.remoteTimer)
      e.remoteTimer = undefined
      return
    }
    if (this.inFlightRefreshes.has(a)) return
    const elapsed = Date.now() - e.lastRemoteFetchMs
    if (allowImmediate && elapsed >= this.cfg.remoteWorkingPollMs) {
      e.lastRemoteFetchMs = Date.now()
      this.cfg.onRefresh(a)
    } else if (!e.remoteTimer) {
      e.remoteTimer = setTimeout(
        () => {
          e.remoteTimer = undefined
          e.lastRemoteFetchMs = Date.now()
          this.cfg.onRefresh(a)
        },
        Math.max(10, this.cfg.remoteWorkingPollMs - elapsed),
      )
      e.remoteTimer.unref?.()
    }
  }

  unwatch(a: string, onClear: (a: string) => void): void {
    this.desired.delete(a)
    this.bumpGen(a)
    this.pausedAddresses.delete(a)
    this.queuedRefreshes.delete(a)
    onClear(a)
    const e = this.watched.get(a)
    if (!e) return
    this.watched.delete(a)
    closeWatchEntry(e)
  }

  unwatchAll(onClear: (a: string) => void): void {
    for (const a of new Set([
      ...this.desired,
      ...this.pausedAddresses,
      ...this.watched.keys(),
    ])) {
      this.unwatch(a, onClear)
    }
    this.desired.clear()
    this.pausedAddresses.clear()
    this.queuedRefreshes.clear()
  }

  suspendAll(): void {
    this.queuedRefreshes.clear()
    for (const a of this.desired) this.pausedAddresses.add(a)
    for (const [a, e] of [...this.watched.entries()]) {
      this.watched.delete(a)
      closeWatchEntry(e)
    }
  }

  clearAll(): void {
    this.watchGen.clear()
    this.inFlightRefreshes.clear()
    this.queuedRefreshes.clear()
    this.desired.clear()
    this.pausedAddresses.clear()
    this.watched.clear()
  }
}

type MissEntry = {
  sinceMs: number
  timer?: ReturnType<typeof setTimeout>
  lastReason: string
}

export const isPopulatedTranscriptState = (
  s: HerdrTranscriptState<Message> | undefined,
): s is HerdrTranscriptState<Message> =>
  Boolean(
    s &&
      (s.messages.length > 0 ||
        s.binding.kind === 'file' ||
        s.binding.kind === 'vela-rpc'),
  )

function isTransientMiss(
  s: HerdrTranscriptState<Message>,
  t?: Pick<HerdrTerminal, 'foreground' | 'labels'>,
): string | null {
  if (s.binding.kind === 'unbound') {
    const r = s.binding.reason || 'unbound'
    return r === 'shell_terminal' &&
      t &&
      (t.foreground === null || Boolean(t.labels['vela.session']))
      ? 'pane_not_found'
      : r
  }
  return s.error ? 'read_failed' : s.messages.length === 0 ? 'empty_page' : null
}

/** `10s` `chatMissGrace` disconnect anti-blanking controller. */
export class HerdrChatMissGraceController {
  private readonly graceMs: number
  private readonly now: () => number
  private readonly active = new Map<string, MissEntry>()
  private readonly closed = new Set<string>()
  private disposed = false

  constructor(options?: { graceMs?: number; now?: () => number }) {
    this.graceMs = Math.max(0, options?.graceMs ?? CHAT_MISS_GRACE_MS)
    this.now = options?.now ?? (() => Date.now())
  }

  markExplicitlyClosed(a: string): void {
    this.closed.add(a)
    this.clear(a)
  }
  clearExplicitlyClosed = (a: string) => void this.closed.delete(a)
  hasPendingMiss = (a: string) => this.active.has(a)

  clear(a: string): void {
    const e = this.active.get(a)
    if (!e) return
    if (e.timer) clearTimeout(e.timer)
    this.active.delete(a)
  }

  holdOrExpire(
    a: string,
    reason: string,
    hasValidContent: boolean,
    onExpire: (reason: string) => void,
  ): boolean {
    if (this.disposed) return false
    const existing = this.active.get(a)
    const d = evaluateChatMissGrace({
      hasValidContent,
      explicitlyClosed: this.closed.has(a),
      reason,
      missSinceMs: existing?.sinceMs ?? null,
      nowMs: this.now(),
      graceMs: this.graceMs,
    })
    if (!d.keep) {
      this.clear(a)
      return false
    }
    const entry = existing ?? { sinceMs: d.missSinceMs, lastReason: reason }
    entry.lastReason = reason
    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        if (this.disposed || this.active.get(a) !== entry) return
        this.active.delete(a)
        onExpire(entry.lastReason)
      }, d.remainingMs)
      entry.timer.unref?.()
    }
    this.active.set(a, entry)
    return true
  }

  dispose(): void {
    this.disposed = true
    for (const e of this.active.values()) if (e.timer) clearTimeout(e.timer)
    this.active.clear()
    this.closed.clear()
  }
}

export function resolveLoadedStateWithMissGrace<
  TCached extends { state: HerdrTranscriptState<Message> },
>(
  a: string,
  t: Pick<HerdrTerminal, 'foreground' | 'labels'> | undefined,
  loaded: HerdrTranscriptState<Message>,
  prev: TCached | undefined,
  missGrace: HerdrChatMissGraceController,
  restore: (c: TCached) => void,
  onExpire: () => void,
): HerdrTranscriptState<Message> {
  const reason = isTransientMiss(loaded, t)
  if (
    reason &&
    prev &&
    isPopulatedTranscriptState(prev.state) &&
    missGrace.holdOrExpire(a, reason, true, onExpire)
  ) {
    restore(prev)
    return prev.state
  }
  if (!reason) missGrace.clear(a)
  return loaded
}

export function reconcileWatchedWithMissGrace(
  snapshot: HerdrSnapshot,
  watched: Map<string, WatchEntry>,
  missGrace: HerdrChatMissGraceController,
  cbs: {
    getCachedState: (a: string) => HerdrTranscriptState<Message> | undefined
    isPresentNow: (a: string) => boolean
    unwatchAndEmitMissing: (a: string, reason: string) => void
    onRefresh: (a: string, forceRebind: boolean) => void
    onSyncLivePreview: (a: string) => void
    onSyncRemotePoll: (a: string) => void
  },
): void {
  const holdMissing = (a: string, reason: string) =>
    missGrace.holdOrExpire(
      a,
      reason,
      isPopulatedTranscriptState(cbs.getCachedState(a)),
      (r) => {
        if (!cbs.isPresentNow(a)) cbs.unwatchAndEmitMissing(a, r)
      },
    )
  if (snapshot.connection !== 'connected') {
    for (const a of [...watched.keys()]) {
      if (!holdMissing(a, 'disconnected'))
        cbs.unwatchAndEmitMissing(a, 'terminal_not_found')
    }
    return
  }
  for (const t of snapshot.terminals) missGrace.clearExplicitlyClosed(t.address)
  if (!watched.size) return
  const byAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
  for (const [a, e] of [...watched.entries()]) {
    const t = byAddr.get(a)
    if (!t) {
      if (!holdMissing(a, 'terminal_not_found'))
        cbs.unwatchAndEmitMissing(a, 'terminal_not_found')
      continue
    }
    const sig = terminalBindingSignature(t)
    const changed = sig !== e.lastBindingSig || t.turn !== e.lastTurn
    e.lastBindingSig = sig
    e.lastTurn = t.turn
    if (changed || missGrace.hasPendingMiss(a)) {
      missGrace.clear(a)
      cbs.onRefresh(a, true)
    }
    cbs.onSyncLivePreview(a)
    if (!changed) cbs.onSyncRemotePoll(a)
  }
}
