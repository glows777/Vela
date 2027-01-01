/**
 * Main-process `/goal` & `/loop` Ongoing Autonomous Work service across all 5
 * Herdr engines (`claude`, `codex`, `agy`, `pi`, `vela`).
 *
 * Delegates all engine-specific detection to `HerdrEngineAdapter.ongoing` while
 * providing incremental file-offset transcript scanning, TTL-cached live PTY
 * screen reads, and binding cache lookup.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  type HerdrOngoingState,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  isHerdrEngineId,
  requireHerdrEngineAdapter,
} from './adapters/registry.ts'
import type {
  HerdrEngineAdapter,
  OngoingFileScanner,
} from './adapters/types.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrOverlayPatch } from './client-snapshot.ts'
import { MAX_ONGOING_LINE_BYTES } from './ongoing-cron.ts'
import type { SessionBinding } from './parsers/types.ts'
import {
  type ManagedTerminalLifecycle,
  publishTerminalFacet,
} from './terminal-lifecycle/index.ts'

const DEFAULT_POLL_INTERVAL_MS = 15_000
const SCREEN_CACHE_TTL_MS = 5_000
const SCREEN_CACHE_PRUNE_MS = 60_000
const MAX_SCAN_ENTRIES = 512
const READ_CHUNK_BYTES = 256 * 1024

type FileScanEntry = {
  offset: number
  partialChunks: Buffer[]
  partialBytes: number
  skippingOversizedLine: boolean
  lastUsedMs: number
  state: unknown
}

export type HerdrOngoingClient = Pick<
  HerdrClient,
  'getSnapshot' | 'readScreen'
> & {
  setOverlays?: (patch: HerdrOverlayPatch) => void
  setOngoing?: (next: Readonly<Record<string, HerdrOngoingState>>) => void
}

export type HerdrOngoingServiceOptions = {
  client: HerdrOngoingClient
  lifecycle?: Pick<ManagedTerminalLifecycle, 'replaceFacetMap'>
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  getCachedBinding?: (address: string) => SessionBinding | null
  homeDir?: string
  env?: Record<string, string | undefined>
  velaAgentDir?: string
  pollIntervalMs?: number
  now?: () => number
}

function foldLineBuffer<TState>(
  state: TState,
  lineBuf: Buffer,
  scanner: OngoingFileScanner<TState>,
  nowMs: number,
): void {
  if (lineBuf.length === 0 || lineBuf.length > MAX_ONGOING_LINE_BYTES) return
  if (scanner.shouldParseLine && !scanner.shouldParseLine(lineBuf, state)) {
    return
  }
  const line = lineBuf.toString('utf8')
  if (line.trim()) scanner.foldLine(state, line, nowMs)
}

function resolveTerminalAdapter(
  terminal: HerdrTerminal,
): HerdrEngineAdapter | null {
  for (const raw of [
    terminal.engine,
    terminal.status?.app,
    terminal.foreground?.name,
    terminal.labels['vela.session']?.split(':')[0],
  ]) {
    const norm = normalizeHerdrEngine(raw)
    if (norm && isHerdrEngineId(norm)) return requireHerdrEngineAdapter(norm)
  }
  return null
}

export class HerdrOngoingService {
  private readonly opts: HerdrOngoingServiceOptions
  private readonly scans = new Map<string, FileScanEntry>()
  private readonly screenCache = new Map<
    string,
    { atMs: number; value: unknown }
  >()
  private readonly bindingCache = new Map<
    string,
    { sig: string; binding: SessionBinding | null; atMs: number }
  >()
  private readonly current = new Map<string, HerdrOngoingState>()
  private readonly prevTurnKey = new Map<string, string>()
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private refreshing = false
  private paused = false
  private disposed = false

  constructor(options: HerdrOngoingServiceOptions) {
    this.opts = options
    const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    if (pollMs > 0) {
      this.pollTimer = setInterval(() => {
        if (!this.disposed && !this.paused) {
          void this.refreshAll().catch(() => {})
        }
      }, pollMs)
      this.pollTimer.unref?.()
    }
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }

  getSnapshot(): Record<string, HerdrOngoingState> {
    return Object.fromEntries(this.current)
  }

  getForTerminal(address: string): HerdrOngoingState | undefined {
    return this.current.get(address)
  }

  /** Fast synchronous check used by `HerdrSleepService.pickSleepableTerminals`. */
  isOngoing(address: string): boolean {
    return this.current.get(address)?.blocksAutoSleep === true
  }

  /** Authoritative async refresh for a single terminal right before auto-sleep. */
  async checkIsOngoingFresh(address: string): Promise<boolean> {
    if (this.disposed) return false
    const terminal = this.opts.client
      .getSnapshot()
      .terminals.find((t) => t.address === address)
    if (terminal?.state !== 'live' || terminal.machine !== null) return false
    const next = await this.evaluateTerminal(terminal, true)
    this.applySingleUpdate(address, next)
    return next?.blocksAutoSleep === true
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    if (!paused && !this.disposed) void this.refreshAll().catch(() => {})
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || this.paused) return
    if (snapshot.connection !== 'connected') {
      if (this.current.size > 0) {
        this.current.clear()
        this.publish()
      }
      this.prevTurnKey.clear()
      return
    }

    const liveAddrs = new Set<string>()
    const toRefresh: HerdrTerminal[] = []
    for (const terminal of snapshot.terminals) {
      if (terminal.state !== 'live' || terminal.machine !== null) continue
      liveAddrs.add(terminal.address)
      const sig = `${terminal.turn}:${terminal.status?.state ?? ''}:${terminal.status_ms ?? 0}`
      if (this.prevTurnKey.get(terminal.address) !== sig) {
        this.prevTurnKey.set(terminal.address, sig)
        if (terminal.status?.state !== 'working') toRefresh.push(terminal)
      }
    }

    let pruned = false
    for (const addr of [...this.current.keys()]) {
      if (!liveAddrs.has(addr)) {
        this.dropTerminalCaches(addr, false)
        pruned = true
      }
    }
    if (pruned) this.publish()

    for (const terminal of toRefresh) {
      void this.refreshTerminal(terminal).catch(() => {})
    }
  }

  async refreshAll(): Promise<Record<string, HerdrOngoingState>> {
    if (this.disposed || this.refreshing) return this.getSnapshot()
    const snapshot = this.opts.client.getSnapshot()
    if (snapshot.connection !== 'connected') return this.getSnapshot()

    this.refreshing = true
    try {
      const nextMap = new Map<string, HerdrOngoingState>()
      for (const terminal of snapshot.terminals) {
        if (this.disposed) break
        if (terminal.state !== 'live' || terminal.machine !== null) continue
        const state = await this.evaluateTerminal(terminal, true)
        if (state) nextMap.set(terminal.address, state)
      }
      if (!this.disposed) this.replaceAll(nextMap)
      return this.getSnapshot()
    } finally {
      this.refreshing = false
    }
  }

  forgetTerminal(address: string): void {
    if (this.dropTerminalCaches(address, true)) this.publish()
  }

  private dropTerminalCaches(address: string, dropBinding: boolean): boolean {
    this.screenCache.delete(address)
    if (dropBinding) this.bindingCache.delete(address)
    this.prevTurnKey.delete(address)
    return this.current.delete(address)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    this.scans.clear()
    this.screenCache.clear()
    this.bindingCache.clear()
    this.current.clear()
    this.prevTurnKey.clear()
  }

  private async refreshTerminal(terminal: HerdrTerminal): Promise<void> {
    if (this.disposed) return
    const next = await this.evaluateTerminal(terminal, true)
    if (!this.disposed) this.applySingleUpdate(terminal.address, next)
  }

  private async evaluateTerminal(
    terminal: HerdrTerminal,
    allowResolve: boolean,
  ): Promise<HerdrOngoingState | null> {
    const adapter = resolveTerminalAdapter(terminal)
    if (!adapter?.ongoing) return null

    const nowMs = this.now()
    let binding: SessionBinding | null =
      this.opts.getCachedBinding?.(terminal.address) ?? null
    if (!binding && allowResolve && this.opts.resolveActiveBinding) {
      const bindSig = `${terminal.labels['vela.session'] ?? ''}:${terminal.foreground?.pid ?? terminal.pid ?? ''}:${terminal.turn}`
      const cachedBind = this.bindingCache.get(terminal.address)
      if (
        cachedBind &&
        cachedBind.sig === bindSig &&
        nowMs - cachedBind.atMs < 30_000
      ) {
        binding = cachedBind.binding
      } else {
        const resolved = await this.opts
          .resolveActiveBinding(terminal.address)
          .catch(() => null)
        binding = resolved?.binding ?? null
        this.bindingCache.set(terminal.address, {
          sig: bindSig,
          binding,
          atMs: nowMs,
        })
      }
    }

    return adapter.ongoing.evaluate({
      terminal,
      binding,
      nowMs,
      homeDir: this.opts.homeDir ?? homedir(),
      env: this.opts.env ?? process.env,
      velaAgentDir: this.opts.velaAgentDir,
      scanFile: (filePath, scanner) =>
        this.scanIncremental(adapter.id, filePath, scanner, nowMs),
      readScreenCached: (address, parse, fallback) =>
        this.readScreenCached(address, parse, fallback, nowMs),
    })
  }

  private async readScreenCached<TResult>(
    address: string,
    parse: (text: string) => TResult,
    fallback: TResult,
    nowMs: number,
  ): Promise<TResult> {
    const cached = this.screenCache.get(address)
    if (cached && nowMs - cached.atMs < SCREEN_CACHE_TTL_MS) {
      return cached.value as TResult
    }
    let value = fallback
    try {
      const res = await this.opts.client.readScreen(address)
      if (res?.text) value = parse(res.text)
    } catch {
      // Fall back safely so transcript markers still protect against auto-sleep.
    }
    this.screenCache.set(address, { atMs: nowMs, value })
    for (const [id, entry] of [...this.screenCache]) {
      if (nowMs - entry.atMs >= SCREEN_CACHE_PRUNE_MS) {
        this.screenCache.delete(id)
      }
    }
    return value
  }

  private scanIncremental<TState>(
    engineId: string,
    filePath: string,
    scanner: OngoingFileScanner<TState>,
    nowMs: number,
  ): TState | null {
    let size: number
    try {
      const st = statSync(filePath)
      if (!st.isFile()) return null
      size = st.size
    } catch {
      return null
    }

    const key = `${engineId}:${filePath}`
    let entry = this.scans.get(key)
    if (!entry || size < entry.offset) {
      entry = {
        offset: 0,
        partialChunks: [],
        partialBytes: 0,
        skippingOversizedLine: false,
        lastUsedMs: nowMs,
        state: scanner.createState(),
      }
      this.scans.set(key, entry)
    }
    entry.lastUsedMs = nowMs

    if (size > entry.offset) {
      let fd: number | undefined
      try {
        fd = openSync(filePath, 'r')
        const buf = Buffer.allocUnsafe(
          Math.min(READ_CHUNK_BYTES, size - entry.offset),
        )
        let pos = entry.offset
        while (pos < size) {
          const bytesRead = readSync(
            fd,
            buf,
            0,
            Math.min(buf.length, size - pos),
            pos,
          )
          if (bytesRead <= 0) break
          pos += bytesRead
          const slice = buf.subarray(0, bytesRead)
          let lineStart = 0
          while (lineStart < slice.length) {
            const nlIdx = slice.indexOf(0x0a, lineStart)
            if (entry.skippingOversizedLine) {
              if (nlIdx < 0) break
              entry.skippingOversizedLine = false
              lineStart = nlIdx + 1
              continue
            }
            const segEnd = nlIdx < 0 ? slice.length : nlIdx
            const segLen = segEnd - lineStart
            if (entry.partialBytes + segLen > MAX_ONGOING_LINE_BYTES) {
              entry.partialChunks = []
              entry.partialBytes = 0
              if (nlIdx < 0) {
                entry.skippingOversizedLine = true
                break
              }
              lineStart = nlIdx + 1
              continue
            }
            if (nlIdx < 0) {
              entry.partialChunks.push(
                Buffer.from(slice.subarray(lineStart, segEnd)),
              )
              entry.partialBytes += segLen
              break
            }
            const lineBuf =
              entry.partialChunks.length === 0
                ? slice.subarray(lineStart, nlIdx)
                : Buffer.concat(
                    [...entry.partialChunks, slice.subarray(lineStart, nlIdx)],
                    entry.partialBytes + segLen,
                  )
            entry.partialChunks = []
            entry.partialBytes = 0
            foldLineBuffer(entry.state as TState, lineBuf, scanner, nowMs)
            lineStart = nlIdx + 1
          }
        }
        entry.offset = pos
      } catch {
        return entry.state as TState
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd)
          } catch {
            // Ignore close error.
          }
        }
      }
    }

    if (this.scans.size > MAX_SCAN_ENTRIES) {
      const ordered = [...this.scans.entries()].sort(
        (a, b) => a[1].lastUsedMs - b[1].lastUsedMs,
      )
      for (let i = 0; i < this.scans.size - MAX_SCAN_ENTRIES; i++) {
        this.scans.delete(ordered[i]![0])
      }
    }
    return entry.state as TState
  }

  private applySingleUpdate(
    address: string,
    next: HerdrOngoingState | null,
  ): void {
    if (!next && !this.current.has(address)) return
    if (next) this.current.set(address, next)
    else this.current.delete(address)
    this.publish()
  }

  private replaceAll(nextMap: Map<string, HerdrOngoingState>): void {
    if (this.current.size === 0 && nextMap.size === 0) return
    this.current.clear()
    for (const [k, v] of nextMap) this.current.set(k, v)
    this.publish()
  }

  private publish(): void {
    if (this.disposed) return
    publishTerminalFacet('ongoing', this.getSnapshot(), {
      lifecycle: this.opts.lifecycle,
      setOverlays: this.opts.client.setOverlays?.bind(this.opts.client),
      legacySetter: this.opts.client.setOngoing?.bind(this.opts.client),
    })
  }
}
