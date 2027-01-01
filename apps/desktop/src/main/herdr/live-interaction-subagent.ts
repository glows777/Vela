/**
 * Demand-driven watcher for actively inspected subagent details (sidechain
 * JSONL transcripts via `HerdrSubagentTranscriptService` and child PTY tails
 * via `HerdrClient.readScreen` + `stripSubagentAnsi`). Strictly Electron-free.
 *
 * Multiple clients inspecting the same `(terminal, subagentId)` share a single
 * in-flight read and a single 2000ms refresh timer; unwatching or closing all
 * clients stops polling immediately.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrReadResult,
  HerdrSnapshot,
  HerdrSubagentDetailState,
  HerdrWatchSubagentInput,
} from '../../shared/herdr.ts'
import { stripSubagentAnsi } from '../../shared/herdr-subagent-projection.ts'
import { isEqualJson } from '../../shared/structural-reconcile.ts'
import type { HerdrSubagentTranscriptServiceLike } from './subagent-transcript.ts'

const DEFAULT_SUBAGENT_POLL_INTERVAL_MS = 2_000
const ARCHIVED_PREFIX = 'archived:'

type SubagentWatchEntry = {
  key: string
  terminal: string
  subagentId: string
  toolUseId?: string
  childTerminal?: string
  limit?: number
  clients: Set<number>
  state: HerdrSubagentDetailState<Message> | null
  inFlight: Promise<HerdrSubagentDetailState<Message>> | null
  timer: ReturnType<typeof setTimeout> | null
  gen: number
}

export type LiveSubagentWatcherOptions = {
  getSnapshot: () => HerdrSnapshot
  readScreen: (terminal: string) => Promise<HerdrReadResult>
  subagentTranscriptService?: HerdrSubagentTranscriptServiceLike
  onDetailChanged: (terminal: string) => void
  onRefreshParentTranscript?: (terminal: string) => void
  pollIntervalMs?: number
  now?: () => number
}

function entryKey(terminal: string, subagentId: string): string {
  return `${terminal}\0${subagentId}`
}

function detailSemanticallyEqual(
  a: HerdrSubagentDetailState<Message> | null,
  b: HerdrSubagentDetailState<Message>,
): boolean {
  if (!a) return false
  return (
    a.loading === b.loading &&
    a.error === b.error &&
    a.childScreenText === b.childScreenText &&
    a.toolUseId === b.toolUseId &&
    a.childTerminal === b.childTerminal &&
    isEqualJson(a.transcript ?? null, b.transcript ?? null)
  )
}

export class LiveSubagentWatcher {
  private readonly opts: LiveSubagentWatcherOptions
  private readonly pollIntervalMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, SubagentWatchEntry>()
  private paused = false
  private disposed = false

  constructor(options: LiveSubagentWatcherOptions) {
    this.opts = options
    this.pollIntervalMs = Math.max(
      50,
      options.pollIntervalMs ?? DEFAULT_SUBAGENT_POLL_INTERVAL_MS,
    )
    this.now = options.now ?? (() => Date.now())
  }

  async watch(
    clientId: number,
    input: HerdrWatchSubagentInput,
  ): Promise<HerdrSubagentDetailState<Message>> {
    if (this.disposed) {
      return {
        terminal: input.terminal,
        subagentId: input.subagentId,
        ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
        ...(input.childTerminal ? { childTerminal: input.childTerminal } : {}),
        loading: false,
        updatedAtMs: this.now(),
      }
    }
    const key = entryKey(input.terminal, input.subagentId)
    let entry = this.entries.get(key)
    const targetChanged =
      entry !== undefined &&
      (entry.toolUseId !== input.toolUseId ||
        entry.childTerminal !== input.childTerminal ||
        entry.limit !== input.limit)
    if (!entry) {
      entry = {
        key,
        terminal: input.terminal,
        subagentId: input.subagentId,
        ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
        ...(input.childTerminal ? { childTerminal: input.childTerminal } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        clients: new Set(),
        state: null,
        inFlight: null,
        timer: null,
        gen: 0,
      }
      this.entries.set(key, entry)
    } else if (targetChanged) {
      this.clearTimer(entry)
      entry.gen += 1
      entry.toolUseId = input.toolUseId
      entry.childTerminal = input.childTerminal
      entry.limit = input.limit
      entry.state = null
      entry.inFlight = null
    }
    entry.clients.add(clientId)

    if (!entry.childTerminal && !entry.toolUseId) {
      const empty: HerdrSubagentDetailState<Message> = {
        terminal: entry.terminal,
        subagentId: entry.subagentId,
        loading: false,
        updatedAtMs: this.now(),
      }
      entry.state = empty
      return empty
    }

    if (entry.state && !entry.state.loading) {
      this.scheduleNextIfNeeded(entry)
      return entry.state
    }
    if (entry.inFlight) {
      return await entry.inFlight
    }
    return await this.runFetch(entry, false)
  }

  unwatch(clientId: number, terminal: string, subagentId?: string): boolean {
    let changed = false
    for (const entry of [...this.entries.values()]) {
      if (entry.terminal !== terminal) continue
      if (subagentId !== undefined && entry.subagentId !== subagentId) continue
      if (!entry.clients.delete(clientId)) continue
      if (entry.clients.size === 0) {
        this.deleteEntry(entry)
        changed = true
      }
    }
    return changed
  }

  disconnectClient(clientId: number): string[] {
    const affected = new Set<string>()
    for (const entry of [...this.entries.values()]) {
      if (!entry.clients.delete(clientId)) continue
      if (entry.clients.size === 0) {
        affected.add(entry.terminal)
        this.deleteEntry(entry)
      }
    }
    return [...affected]
  }

  forgetTerminal(address: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.terminal === address || entry.childTerminal === address) {
        this.deleteEntry(entry)
      }
    }
  }

  observeSnapshot(): void {
    if (this.disposed || this.paused) return
    for (const entry of [...this.entries.values()]) {
      if (entry.clients.size === 0 || entry.inFlight) continue
      if (entry.childTerminal) {
        const child = this.opts
          .getSnapshot()
          .terminals.find((t) => t.address === entry.childTerminal)
        if (child?.state === 'live' && child.status?.state === 'working') {
          this.scheduleNextIfNeeded(entry)
        }
      }
    }
  }

  getDetailsForTerminal(
    terminal: string,
  ): Record<string, HerdrSubagentDetailState<Message>> | undefined {
    let map: Record<string, HerdrSubagentDetailState<Message>> | undefined
    for (const entry of this.entries.values()) {
      if (entry.terminal !== terminal || !entry.state) continue
      map ??= {}
      map[entry.subagentId] = entry.state
    }
    return map
  }

  hasWatchersForTerminal(terminal: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.terminal === terminal && entry.clients.size > 0) return true
    }
    return false
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    if (paused) {
      for (const entry of this.entries.values()) this.clearTimer(entry)
      return
    }
    if (this.disposed) return
    for (const entry of [...this.entries.values()]) {
      if (entry.clients.size === 0) continue
      if (this.shouldContinuePolling(entry)) {
        this.scheduleNextIfNeeded(entry)
      }
    }
  }

  getActiveTimerCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.timer !== null) count += 1
    }
    return count
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) {
      this.clearTimer(entry)
      entry.gen += 1
      entry.clients.clear()
    }
    this.entries.clear()
  }

  private runFetch(
    entry: SubagentWatchEntry,
    emitOnChange: boolean,
  ): Promise<HerdrSubagentDetailState<Message>> {
    this.clearTimer(entry)
    const gen = ++entry.gen
    const promise = this.executeFetch(entry, gen, emitOnChange).finally(() => {
      if (entry.inFlight === promise) entry.inFlight = null
    })
    entry.inFlight = promise
    return promise
  }

  private async executeFetch(
    entry: SubagentWatchEntry,
    gen: number,
    emitOnChange: boolean,
  ): Promise<HerdrSubagentDetailState<Message>> {
    const prevState = entry.state
    let nextState: HerdrSubagentDetailState<Message>

    if (entry.childTerminal) {
      try {
        const res = await this.opts.readScreen(entry.childTerminal)
        const text =
          res.plainText !== undefined
            ? res.plainText
            : stripSubagentAnsi(res.text)
        nextState = {
          terminal: entry.terminal,
          subagentId: entry.subagentId,
          childTerminal: entry.childTerminal,
          loading: false,
          childScreenText: text,
          error: null,
          updatedAtMs: this.now(),
        }
      } catch (cause) {
        nextState = {
          terminal: entry.terminal,
          subagentId: entry.subagentId,
          childTerminal: entry.childTerminal,
          loading: false,
          childScreenText: prevState?.childScreenText ?? null,
          error: cause instanceof Error ? cause.message : String(cause),
          updatedAtMs: this.now(),
        }
      }
    } else if (entry.toolUseId) {
      const svc = this.opts.subagentTranscriptService
      if (!svc) {
        nextState = {
          terminal: entry.terminal,
          subagentId: entry.subagentId,
          toolUseId: entry.toolUseId,
          loading: false,
          transcript: {
            status: 'unsupported',
            toolUseId: entry.toolUseId,
            finished: true,
            messages: [],
            totalLines: 0,
            hasEarlier: false,
          },
          error: null,
          updatedAtMs: this.now(),
        }
      } else {
        try {
          const transcript = await svc.getSubagentTranscript({
            terminal: entry.terminal,
            toolUseId: entry.toolUseId,
            ...(entry.limit !== undefined ? { limit: entry.limit } : {}),
          })
          nextState = {
            terminal: entry.terminal,
            subagentId: entry.subagentId,
            toolUseId: entry.toolUseId,
            loading: false,
            transcript,
            error: transcript.error ?? null,
            updatedAtMs: this.now(),
          }
        } catch (cause) {
          const msg = cause instanceof Error ? cause.message : String(cause)
          nextState = {
            terminal: entry.terminal,
            subagentId: entry.subagentId,
            toolUseId: entry.toolUseId,
            loading: false,
            transcript: {
              status: 'error',
              toolUseId: entry.toolUseId,
              finished: true,
              messages: [],
              totalLines: 0,
              hasEarlier: false,
              error: msg,
            },
            error: msg,
            updatedAtMs: this.now(),
          }
        }
      }
    } else {
      nextState = {
        terminal: entry.terminal,
        subagentId: entry.subagentId,
        loading: false,
        updatedAtMs: this.now(),
      }
    }

    if (
      this.disposed ||
      entry.gen !== gen ||
      this.entries.get(entry.key) !== entry
    ) {
      return nextState
    }

    const changed = !detailSemanticallyEqual(prevState, nextState)
    entry.state = nextState

    const wasUnfinished = prevState?.transcript?.finished === false
    const nowFinished = nextState.transcript?.finished === true
    const keepPolling = this.shouldContinuePolling(entry)
    if (
      entry.toolUseId &&
      !entry.terminal.startsWith(ARCHIVED_PREFIX) &&
      (keepPolling || (wasUnfinished && nowFinished))
    ) {
      this.opts.onRefreshParentTranscript?.(entry.terminal)
    }

    if (emitOnChange && changed) {
      this.opts.onDetailChanged(entry.terminal)
    }
    if (keepPolling) {
      this.scheduleNextIfNeeded(entry)
    }
    return nextState
  }

  private shouldContinuePolling(entry: SubagentWatchEntry): boolean {
    if (this.disposed || this.paused || entry.clients.size === 0) return false
    if (entry.terminal.startsWith(ARCHIVED_PREFIX)) return false
    const snap = this.opts.getSnapshot()
    if (entry.childTerminal) {
      const child = snap.terminals.find(
        (t) => t.address === entry.childTerminal,
      )
      return child?.state === 'live' && child.status?.state === 'working'
    }
    const transcript = entry.state?.transcript
    if (!transcript) return false
    if (transcript.finished) return false
    if (transcript.status === 'ready') return true
    if (transcript.status === 'missing') {
      const parent = snap.terminals.find((t) => t.address === entry.terminal)
      return parent?.state === 'live'
    }
    return false
  }

  private scheduleNextIfNeeded(entry: SubagentWatchEntry): void {
    if (entry.timer !== null || !this.shouldContinuePolling(entry)) return
    const expectedGen = entry.gen
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (
        this.disposed ||
        this.paused ||
        entry.gen !== expectedGen ||
        entry.clients.size === 0
      ) {
        return
      }
      void this.runFetch(entry, true).catch(() => {})
    }, this.pollIntervalMs)
    entry.timer.unref?.()
  }

  private clearTimer(entry: SubagentWatchEntry): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
  }

  private deleteEntry(entry: SubagentWatchEntry): void {
    this.clearTimer(entry)
    entry.gen += 1
    entry.clients.clear()
    this.entries.delete(entry.key)
  }
}
