/**
 * Main-process Active Background Subagents & Teammates `Working` Keep-Alive
 * service across `claude`, `pi`, `agy`, and `codex`.
 *
 * Mirrors `HerdrOngoingService` with mtime+size transcript caching, 2s sidecar
 * recheck throttling, and a 3s settle timer while active so idle/done parent
 * sessions stay surfaced as working and protected from auto-sleep while
 * background subagents run, then settle cleanly as soon as they finish.
 */

import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  type HerdrActiveSubagentsState,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { sameHerdrActiveSubagentsState } from '../../shared/herdr-subagent.ts'
import type { HerdrClient } from './client.ts'
import { isTranscriptEngine } from './parsers/normalize.ts'
import type { SessionBinding, TranscriptEngine } from './parsers/types.ts'
import { readLocalBoundedNoFollow } from './safe-fs.ts'
import {
  filterLivePendingSubagents,
  type PendingSubagentRecord,
  parsePendingSubagents,
} from './subagent-active-detect.ts'

const DEFAULT_ACTIVE_RECHECK_MS = 3_000
const SIDE_CHECK_THROTTLE_MS = 2_000
const BINDING_CACHE_TTL_MS = 30_000
const PARENT_TAIL_READ_BYTES = 512 * 1024
const MAX_CACHE_ENTRIES = 256

type FileSubagentCache = {
  filePath: string
  mtimeMs: number
  size: number
  pending: PendingSubagentRecord[]
  checkedAtMs: number
  state: HerdrActiveSubagentsState | null
  lastUsedMs: number
}

type HerdrActiveSubagentsClient = Pick<
  HerdrClient,
  'getSnapshot' | 'setActiveSubagents'
>

export type HerdrActiveSubagentsServiceOptions = {
  client: HerdrActiveSubagentsClient
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  getCachedBinding?: (address: string) => SessionBinding | null
  homeDir?: string
  agyDataDir?: string
  env?: Record<string, string | undefined>
  activeRecheckMs?: number
  now?: () => number
}

function detectCandidateEngine(
  terminal: HerdrTerminal,
): TranscriptEngine | null {
  const labelEngine = terminal.labels['vela.session']?.split(':')[0]
  const candidates = [
    terminal.engine,
    terminal.status?.app,
    terminal.foreground?.name,
    labelEngine,
  ]
  for (const raw of candidates) {
    const norm = normalizeHerdrEngine(raw)
    if (norm && isTranscriptEngine(norm)) return norm
  }
  return null
}

function isProtectedFromPromotion(
  terminal: HerdrTerminal,
  snapshot: HerdrSnapshot,
): boolean {
  if (terminal.state !== 'live' || terminal.machine !== null) return true
  if (snapshot.sleeping?.[terminal.address]) return true
  if (snapshot.snoozed?.[terminal.address]) return true
  const st = terminal.status?.state
  if (st === 'blocked' || st === 'error') return true
  return false
}

export class HerdrActiveSubagentsService {
  private readonly opts: HerdrActiveSubagentsServiceOptions
  private readonly now: () => number
  private readonly homeDir: string
  private readonly agyDataDir?: string
  private readonly codexHome?: string
  private readonly activeRecheckMs: number

  private readonly current = new Map<string, HerdrActiveSubagentsState>()
  private readonly fileCache = new Map<string, FileSubagentCache>()
  private readonly bindingCache = new Map<
    string,
    { sig: string; binding: SessionBinding | null; atMs: number }
  >()
  private readonly prevTurnKey = new Map<string, string>()
  private readonly inFlight = new Map<string, Promise<boolean>>()
  private recheckTimer: ReturnType<typeof setTimeout> | undefined
  private paused = false
  private disposed = false

  constructor(options: HerdrActiveSubagentsServiceOptions) {
    this.opts = options
    this.now = options.now ?? (() => Date.now())
    this.homeDir = options.homeDir ?? homedir()
    this.agyDataDir =
      options.agyDataDir ?? options.env?.ANTIGRAVITY_APP_DATA_DIR
    this.codexHome = options.env?.CODEX_HOME?.trim() || undefined
    this.activeRecheckMs = Math.max(
      100,
      options.activeRecheckMs ?? DEFAULT_ACTIVE_RECHECK_MS,
    )
  }

  getSnapshot(): Record<string, HerdrActiveSubagentsState> {
    const out: Record<string, HerdrActiveSubagentsState> = {}
    for (const [addr, state] of this.current) {
      out[addr] = state
    }
    return out
  }

  getForTerminal(address: string): HerdrActiveSubagentsState | undefined {
    return this.current.get(address)
  }

  /** Fast synchronous check used by `HerdrSleepService` and `ProjectSleepPolicy`. */
  hasActiveSubagents(address: string): boolean {
    return (this.current.get(address)?.count ?? 0) > 0
  }

  /**
   * Authoritative async refresh for a single terminal before auto-sleep or
   * turn-completion notification commits.
   */
  async checkHasActiveSubagentsFresh(address: string): Promise<boolean> {
    if (this.disposed) return false
    const existing = this.inFlight.get(address)
    if (existing) return existing
    const run = this.runFreshCheck(address).finally(() => {
      if (this.inFlight.get(address) === run) this.inFlight.delete(address)
    })
    this.inFlight.set(address, run)
    return run
  }

  private async runFreshCheck(address: string): Promise<boolean> {
    const snapshot = this.opts.client.getSnapshot()
    const terminal = snapshot.terminals.find((t) => t.address === address)
    if (!terminal || isProtectedFromPromotion(terminal, snapshot)) {
      this.applySingleUpdate(address, null)
      return false
    }
    const next = await this.evaluateTerminal(terminal, { forceSideCheck: true })
    this.applySingleUpdate(address, next)
    return (next?.count ?? 0) > 0
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    if (paused) {
      this.clearRecheckTimer()
    } else if (!this.disposed && this.current.size > 0) {
      this.scheduleRecheck()
    }
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || this.paused) return
    if (snapshot.connection !== 'connected') {
      this.resetOnDisconnect()
      return
    }

    const liveAddrs = new Set<string>()
    const queue: HerdrTerminal[] = []
    let publishNeeded = false

    for (const terminal of snapshot.terminals) {
      if (terminal.state !== 'live' || terminal.machine !== null) continue
      const addr = terminal.address
      liveAddrs.add(addr)

      if (isProtectedFromPromotion(terminal, snapshot)) {
        if (this.current.delete(addr)) publishNeeded = true
        continue
      }

      const turnKey = `${terminal.turn}|${terminal.status?.state ?? ''}|${terminal.status_ms ?? 0}`
      if (this.prevTurnKey.get(addr) !== turnKey) {
        this.prevTurnKey.set(addr, turnKey)
        if (terminal.status?.state !== 'working') queue.push(terminal)
      }
    }

    for (const addr of [...this.current.keys()]) {
      if (liveAddrs.has(addr)) continue
      this.dropTerminalCaches(addr)
      publishNeeded = true
    }
    if (publishNeeded) this.publish()

    for (const terminal of queue) {
      void this.refreshTerminal(terminal, false).catch(() => {})
    }
    this.syncRecheckTimer()
  }

  private resetOnDisconnect(): void {
    if (this.current.size > 0) {
      this.current.clear()
      this.publish()
    }
    this.prevTurnKey.clear()
    this.clearRecheckTimer()
  }

  private dropTerminalCaches(addr: string): void {
    this.current.delete(addr)
    this.prevTurnKey.delete(addr)
    this.fileCache.delete(addr)
    this.bindingCache.delete(addr)
  }

  async refreshActive(): Promise<void> {
    if (this.disposed || this.paused) return
    const snapshot = this.opts.client.getSnapshot()
    if (snapshot.connection !== 'connected') return
    const byAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
    for (const addr of [...this.current.keys()]) {
      if (this.disposed) break
      const terminal = byAddr.get(addr)
      if (!terminal || isProtectedFromPromotion(terminal, snapshot)) {
        this.applySingleUpdate(addr, null)
        continue
      }
      await this.refreshTerminal(terminal, true)
    }
    this.syncRecheckTimer()
  }

  forgetTerminal(address: string): void {
    this.fileCache.delete(address)
    this.bindingCache.delete(address)
    this.prevTurnKey.delete(address)
    if (this.current.delete(address)) {
      this.publish()
    }
    this.syncRecheckTimer()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearRecheckTimer()
    this.current.clear()
    this.fileCache.clear()
    this.bindingCache.clear()
    this.prevTurnKey.clear()
    this.inFlight.clear()
  }

  private async refreshTerminal(
    terminal: HerdrTerminal,
    forceSideCheck: boolean,
  ): Promise<void> {
    if (this.disposed) return
    const next = await this.evaluateTerminal(terminal, { forceSideCheck })
    if (this.disposed) return
    this.applySingleUpdate(terminal.address, next)
    this.syncRecheckTimer()
  }

  private async resolveCachedBinding(
    terminal: HerdrTerminal,
    nowMs: number,
  ): Promise<SessionBinding | null> {
    const direct = this.opts.getCachedBinding?.(terminal.address)
    if (direct) return direct
    if (!this.opts.resolveActiveBinding) return null
    const key = [
      terminal.labels['vela.session'] ?? '',
      terminal.foreground?.pid ?? terminal.pid ?? '',
      terminal.turn,
    ].join('|')
    const hit = this.bindingCache.get(terminal.address)
    if (hit && hit.sig === key && nowMs - hit.atMs < BINDING_CACHE_TTL_MS) {
      return hit.binding
    }
    const resolved = await this.opts
      .resolveActiveBinding(terminal.address)
      .catch(() => null)
    const next = resolved?.binding ?? null
    this.bindingCache.set(terminal.address, {
      sig: key,
      binding: next,
      atMs: nowMs,
    })
    return next
  }

  private async evaluateTerminal(
    terminal: HerdrTerminal,
    options: { forceSideCheck: boolean },
  ): Promise<HerdrActiveSubagentsState | null> {
    const engine = detectCandidateEngine(terminal)
    if (!engine) return null

    const nowMs = this.now()
    const binding = await this.resolveCachedBinding(terminal, nowMs)
    if (binding?.kind !== 'file' || binding.engine !== engine) {
      return null
    }

    const st = lstatSync(binding.path, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return null
    }

    const mt = st.mtimeMs
    const sz = st.size
    let cache = this.fileCache.get(terminal.address)
    const fileChanged =
      !cache ||
      cache.filePath !== binding.path ||
      cache.mtimeMs !== mt ||
      cache.size !== sz

    if (fileChanged) {
      const rawTail = readLocalBoundedNoFollow(
        binding.path,
        PARENT_TAIL_READ_BYTES,
        { fromTail: true },
      )
      const lines = rawTail
        ? rawTail.split(/\r?\n/).filter((l) => l.trim().length > 0)
        : []
      const pending = parsePendingSubagents(engine, lines, mt)
      cache = {
        filePath: binding.path,
        mtimeMs: mt,
        size: sz,
        pending,
        checkedAtMs: 0,
        state: null,
        lastUsedMs: nowMs,
      }
      this.fileCache.set(terminal.address, cache)
      this.trimFileCache()
    }

    cache!.lastUsedMs = nowMs
    if (cache!.pending.length === 0) {
      cache!.state = null
      return null
    }

    if (
      fileChanged ||
      options.forceSideCheck ||
      nowMs - cache!.checkedAtMs >= SIDE_CHECK_THROTTLE_MS
    ) {
      cache!.checkedAtMs = nowMs
      const entries = filterLivePendingSubagents({
        engine,
        sessionFile: binding.path,
        pending: cache!.pending,
        nowMs,
        homeDir: this.homeDir,
        agyDataDir: this.agyDataDir,
        codexHome: this.codexHome,
      })
      cache!.state =
        entries.length > 0
          ? {
              count: entries.length,
              entries,
              checkedAtMs: Math.round(nowMs),
            }
          : null
    }

    return cache!.state
  }

  private applySingleUpdate(
    address: string,
    next: HerdrActiveSubagentsState | null,
  ): void {
    const prev = this.current.get(address)
    if (!next && !prev) return
    if (next && prev && sameHerdrActiveSubagentsState(prev, next)) return
    if (next) this.current.set(address, next)
    else this.current.delete(address)
    this.publish()
  }

  private publish(): void {
    if (this.disposed) return
    this.opts.client.setActiveSubagents(this.getSnapshot())
  }

  private syncRecheckTimer(): void {
    if (this.disposed || this.paused || this.current.size === 0) {
      this.clearRecheckTimer()
      return
    }
    this.scheduleRecheck()
  }

  private scheduleRecheck(): void {
    if (this.recheckTimer !== undefined) return
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined
      if (!this.disposed && !this.paused && this.current.size > 0) {
        void this.refreshActive().catch(() => {})
      }
    }, this.activeRecheckMs)
    this.recheckTimer.unref?.()
  }

  private clearRecheckTimer(): void {
    if (this.recheckTimer !== undefined) {
      clearTimeout(this.recheckTimer)
      this.recheckTimer = undefined
    }
  }

  private trimFileCache(): void {
    if (this.fileCache.size <= MAX_CACHE_ENTRIES) return
    const ordered = [...this.fileCache.entries()].sort(
      (a, b) => a[1].lastUsedMs - b[1].lastUsedMs,
    )
    const drop = this.fileCache.size - MAX_CACHE_ENTRIES
    for (let i = 0; i < drop; i++) {
      this.fileCache.delete(ordered[i]![0])
    }
  }
}
