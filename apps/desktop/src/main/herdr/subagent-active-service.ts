/**
 * Main-process Active Background Subagents & Teammates `Working` Keep-Alive
 * service across `claude`, `pi`, `agy`, and `codex`.
 *
 * Mirrors `HerdrOngoingService` with mtime+size transcript caching, 2s sidecar
 * recheck throttling, and a 3s settle timer while active so idle/done parent
 * sessions stay surfaced as working and protected from auto-sleep while
 * background subagents run, then settle cleanly as soon as they finish.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import {
  type HerdrActiveSubagentsState,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { isEqualJson } from '../../shared/structural-reconcile.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrOverlayPatch } from './client-snapshot.ts'
import { isTranscriptEngine } from './parsers/normalize.ts'
import type { SessionBinding, TranscriptEngine } from './parsers/types.ts'
import {
  createPendingSubagentFoldState,
  discoverUnfinishedClaudeSidecars,
  filterLivePendingSubagents,
  foldPendingSubagentLine,
  type PendingSubagentFoldState,
  type PendingSubagentRecord,
  snapshotPendingSubagents,
} from './subagent-active-detect.ts'
import { parseJsonObj } from './subagent-active-liveness.ts'
import {
  type ManagedTerminalLifecycle,
  publishTerminalFacet,
} from './terminal-lifecycle/index.ts'

const DEFAULT_ACTIVE_RECHECK_MS = 3_000
const SIDE_CHECK_THROTTLE_MS = 2_000
const BINDING_CACHE_TTL_MS = 30_000
const READ_CHUNK_BYTES = 256 * 1024
const COLD_START_MAX_BYTES = 32 * 1024 * 1024
const MAX_CACHE_ENTRIES = 256

type FileSubagentCache = {
  filePath: string
  engine: TranscriptEngine
  ino: number
  mtimeMs: number
  size: number
  byteOffset: number
  remainder: string
  needsMidLineSkip: boolean
  truncatedColdStart: boolean
  fold: PendingSubagentFoldState
  pending: PendingSubagentRecord[]
  checkedAtMs: number
  state: HerdrActiveSubagentsState | null
  lastUsedMs: number
}

type HerdrActiveSubagentsClient = Pick<HerdrClient, 'getSnapshot'> & {
  setOverlays?: (patch: HerdrOverlayPatch) => void
  setActiveSubagents?: (
    next: Readonly<Record<string, HerdrActiveSubagentsState>>,
  ) => void
}

export type HerdrActiveSubagentsServiceOptions = {
  client: HerdrActiveSubagentsClient
  lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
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
      return
    }
    if (this.disposed) return
    this.prevTurnKey.clear()
    this.observeSnapshot(this.opts.client.getSnapshot(), {
      forceSideCheck: true,
    })
  }

  observeSnapshot(
    snapshot: HerdrSnapshot,
    options?: { forceSideCheck?: boolean },
  ): void {
    if (this.disposed || this.paused) return
    if (snapshot.connection !== 'connected') {
      this.resetOnDisconnect()
      return
    }

    const forceSideCheck = options?.forceSideCheck === true
    const liveAddrs = new Set<string>()
    const queue: HerdrTerminal[] = []
    let publishNeeded = false

    for (const terminal of snapshot.terminals) {
      if (terminal.state !== 'live' || terminal.machine !== null) continue
      const addr = terminal.address
      liveAddrs.add(addr)

      if (isProtectedFromPromotion(terminal, snapshot)) {
        this.prevTurnKey.delete(addr)
        if (this.current.delete(addr)) publishNeeded = true
        continue
      }

      const turnKey = `${terminal.turn}|${terminal.status?.state ?? ''}|${terminal.status_ms ?? 0}`
      if (
        this.prevTurnKey.get(addr) !== turnKey ||
        (forceSideCheck && this.current.has(addr))
      ) {
        this.prevTurnKey.set(addr, turnKey)
        if (terminal.status?.state !== 'working' || this.current.has(addr)) {
          queue.push(terminal)
        }
      }
    }

    for (const addr of [...this.current.keys()]) {
      if (liveAddrs.has(addr)) continue
      this.dropTerminalCaches(addr)
      publishNeeded = true
    }
    if (publishNeeded) this.publish()

    for (const terminal of queue) {
      void this.refreshTerminal(terminal, forceSideCheck).catch(() => {})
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
    const ino = st.ino
    let cache = this.fileCache.get(terminal.address)
    const needsReset =
      !cache ||
      cache.filePath !== binding.path ||
      cache.engine !== engine ||
      cache.ino !== ino ||
      sz < cache.byteOffset
    const fileChanged =
      needsReset || cache!.mtimeMs !== mt || cache!.size !== sz

    if (needsReset) {
      const startOffset =
        sz > COLD_START_MAX_BYTES ? sz - COLD_START_MAX_BYTES : 0
      cache = {
        filePath: binding.path,
        engine,
        ino,
        mtimeMs: mt,
        size: sz,
        byteOffset: startOffset,
        remainder: '',
        needsMidLineSkip: startOffset > 0,
        truncatedColdStart: startOffset > 0,
        fold: createPendingSubagentFoldState(engine),
        pending: [],
        checkedAtMs: 0,
        state: null,
        lastUsedMs: nowMs,
      }
      this.fileCache.set(terminal.address, cache)
      this.trimFileCache()
    }

    if (fileChanged) {
      this.advanceIncrementalFold(cache!, sz, mt)
      cache!.mtimeMs = mt
      cache!.size = sz
      let pending = snapshotPendingSubagents(cache!.fold)
      if (engine === 'claude' && cache!.truncatedColdStart) {
        const sidecars = discoverUnfinishedClaudeSidecars(binding.path, nowMs)
        if (sidecars.length > 0) {
          const seenCalls = new Set(
            pending.map((p) => p.callId).filter(Boolean),
          )
          const seenAgents = new Set(
            pending.map((p) => p.agentId).filter(Boolean),
          )
          for (const sc of sidecars) {
            if (sc.callId && seenCalls.has(sc.callId)) continue
            if (sc.agentId && seenAgents.has(sc.agentId)) continue
            pending = [...pending, sc]
          }
        }
      }
      cache!.pending = pending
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
    if (next && prev && isEqualJson(prev, next)) return
    if (next) this.current.set(address, next)
    else this.current.delete(address)
    this.publish()
  }

  private publish(): void {
    if (this.disposed) return
    publishTerminalFacet('activeSubagents', this.getSnapshot(), {
      lifecycle: this.opts.lifecycle,
      setOverlays: this.opts.client.setOverlays?.bind(this.opts.client),
      legacySetter: this.opts.client.setActiveSubagents?.bind(this.opts.client),
    })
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

  private advanceIncrementalFold(
    cache: FileSubagentCache,
    targetSize: number,
    fallbackMs: number,
  ): void {
    if (targetSize <= cache.byteOffset) return
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
    let fd: number | undefined
    try {
      fd = openSync(cache.filePath, flags)
      const fst = fstatSync(fd)
      if (!fst.isFile()) return
      const endPos = Math.min(targetSize, fst.size)
      if (endPos <= cache.byteOffset) return

      const buf = Buffer.allocUnsafe(
        Math.min(READ_CHUNK_BYTES, endPos - cache.byteOffset),
      )
      const decoder = new StringDecoder('utf8')
      let pos = cache.byteOffset

      while (pos < endPos) {
        const want = Math.min(buf.length, endPos - pos)
        const n = readSync(fd, buf, 0, want, pos)
        if (n <= 0) break
        pos += n
        const chunkText = cache.remainder + decoder.write(buf.subarray(0, n))
        const parts = chunkText.split(/\r?\n/)
        cache.remainder = parts.pop() ?? ''
        for (let i = 0; i < parts.length; i++) {
          if (cache.needsMidLineSkip) {
            cache.needsMidLineSkip = false
            continue
          }
          const line = parts[i]!
          if (line.trim()) {
            foldPendingSubagentLine(cache.fold, line, fallbackMs)
          }
        }
      }
      const trailing = decoder.end()
      if (trailing) cache.remainder += trailing
      if (
        !cache.needsMidLineSkip &&
        cache.remainder.trim() &&
        pos >= fst.size
      ) {
        // Complete JSONL lines without trailing newline (flushed tail) fold once valid JSON.
        const trimmed = cache.remainder.trim()
        if (
          trimmed.startsWith('{') &&
          trimmed.endsWith('}') &&
          parseJsonObj(trimmed) !== null
        ) {
          foldPendingSubagentLine(cache.fold, trimmed, fallbackMs)
          cache.remainder = ''
        }
      }
      cache.byteOffset = pos
    } catch {
      // File may have been rotated/deleted mid-read; next snapshot resets cleanly.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close errors.
        }
      }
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
