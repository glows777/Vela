/**
 * Main-process `/goal` & `/loop` Ongoing Autonomous Work service across all 5
 * Herdr engines (`claude`, `codex`, `agy`, `pi`, `vela`).
 *
 * Uses incremental file-offset transcript scanning (reading only appended bytes),
 * read-only `node:sqlite` queries for Codex `goals_1.sqlite` and local `vela.db`
 * session events, and a 5s-TTL cached live PTY screen check for Antigravity
 * (`agy`) cron task panels. Exposes `isOngoing(address)` and
 * `checkIsOngoingFresh(address)` so `HerdrSleepService` never auto-sleeps active
 * autonomous schedules while they wait for their next trigger.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  type HerdrOngoingState,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import { MAX_ONGOING_LINE_BYTES } from './ongoing-cron.ts'
import {
  type AgyOngoingFoldState,
  type ClaudeOngoingFoldState,
  type CodexOngoingFoldState,
  createAgyOngoingFoldState,
  createClaudeOngoingFoldState,
  createCodexOngoingFoldState,
  createPiOngoingFoldState,
  evaluateAgyOngoing,
  evaluateClaudeOngoing,
  evaluateCodexOngoing,
  evaluatePiOngoing,
  evaluateVelaOngoing,
  foldAgyOngoingLine,
  foldClaudeOngoingLine,
  foldCodexOngoingLine,
  foldPiOngoingLine,
  type PiOngoingFoldState,
  parseAgyScreenCrons,
  readCodexGoalFromSqlite,
  resolveCodexHomeFromRollout,
  shouldParseClaudeOngoingLine,
} from './ongoing-detect.ts'
import type { SessionBinding } from './parsers/types.ts'
import { withReadonlyVelaDb } from './vela-direct-read.ts'

const DEFAULT_POLL_INTERVAL_MS = 15_000
const AGY_SCREEN_TTL_MS = 5_000
const AGY_SCREEN_PRUNE_MS = 60_000
const MAX_SCAN_ENTRIES = 512
const READ_CHUNK_BYTES = 256 * 1024

type ScanKind = 'claude' | 'codex' | 'agy' | 'pi'

type ScanLineBuffer = {
  offset: number
  partialChunks: Buffer[]
  partialBytes: number
  skippingOversizedLine: boolean
  lastUsedMs: number
}

type FileScanEntry =
  | (ScanLineBuffer & {
      kind: 'claude'
      state: ClaudeOngoingFoldState
    })
  | (ScanLineBuffer & {
      kind: 'codex'
      state: CodexOngoingFoldState
    })
  | (ScanLineBuffer & {
      kind: 'agy'
      state: AgyOngoingFoldState
    })
  | (ScanLineBuffer & {
      kind: 'pi'
      state: PiOngoingFoldState
    })

type AgyScreenCacheEntry = {
  atMs: number
  count: number
  known: boolean
}

export type HerdrOngoingClient = Pick<
  HerdrClient,
  'getSnapshot' | 'readScreen' | 'setOngoing'
>

export type HerdrOngoingServiceOptions = {
  client: HerdrOngoingClient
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

function createFreshScanEntry(kind: ScanKind, nowMs: number): FileScanEntry {
  const base: ScanLineBuffer = {
    offset: 0,
    partialChunks: [],
    partialBytes: 0,
    skippingOversizedLine: false,
    lastUsedMs: nowMs,
  }
  switch (kind) {
    case 'claude':
      return {
        ...base,
        kind,
        state: createClaudeOngoingFoldState(),
      }
    case 'codex':
      return {
        ...base,
        kind,
        state: createCodexOngoingFoldState(),
      }
    case 'agy':
      return {
        ...base,
        kind,
        state: createAgyOngoingFoldState(),
      }
    case 'pi':
      return {
        ...base,
        kind,
        state: createPiOngoingFoldState(),
      }
  }
}

function foldLineBufferForEntry(
  entry: FileScanEntry,
  lineBuf: Buffer,
  nowMs: number,
): void {
  if (lineBuf.length === 0 || lineBuf.length > MAX_ONGOING_LINE_BYTES) return
  if (
    entry.kind === 'claude' &&
    !shouldParseClaudeOngoingLine(lineBuf, entry.state.pending)
  ) {
    return
  }
  const line = lineBuf.toString('utf8')
  if (!line.trim()) return
  switch (entry.kind) {
    case 'claude':
      foldClaudeOngoingLine(entry.state, line, nowMs)
      break
    case 'codex':
      foldCodexOngoingLine(entry.state, line, nowMs)
      break
    case 'agy':
      foldAgyOngoingLine(entry.state, line, nowMs)
      break
    case 'pi':
      foldPiOngoingLine(entry.state, line, nowMs)
      break
  }
}

function readVelaSessionEvents(
  agentDir: string,
  sessionId: string,
): Array<{ type: string; payloadJson: string; createdAt: string }> {
  try {
    return (
      withReadonlyVelaDb(agentDir, (db) => {
        const rows = db
          .prepare(
            "SELECT type, payload_json, created_at FROM events WHERE session_id = ? AND type IN ('mode_change', 'loop_scheduled', 'cron_scheduled', 'loop_cancelled', 'cron_cancelled') ORDER BY seq ASC",
          )
          .all(sessionId) as Array<{
          type?: unknown
          payload_json?: unknown
          created_at?: unknown
        }>
        return rows
          .filter((r) => typeof r.type === 'string')
          .map((r) => ({
            type: r.type as string,
            payloadJson:
              typeof r.payload_json === 'string' ? r.payload_json : '{}',
            createdAt: typeof r.created_at === 'string' ? r.created_at : '',
          }))
      }) ?? []
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.error(
        `[HerdrOngoingService] Failed reading Vela events for session ${sessionId}:`,
        error,
      )
    }
    return []
  }
}

export class HerdrOngoingService {
  private readonly opts: HerdrOngoingServiceOptions
  private readonly now: () => number
  private readonly homeDir: string
  private readonly env: Record<string, string | undefined>
  private readonly scans = new Map<string, FileScanEntry>()
  private readonly agyScreens = new Map<string, AgyScreenCacheEntry>()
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
    this.now = options.now ?? (() => Date.now())
    this.homeDir = options.homeDir ?? homedir()
    this.env = options.env ?? process.env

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

  getSnapshot(): Record<string, HerdrOngoingState> {
    const out: Record<string, HerdrOngoingState> = {}
    for (const [addr, state] of this.current) {
      out[addr] = state
    }
    return out
  }

  getForTerminal(address: string): HerdrOngoingState | undefined {
    return this.current.get(address)
  }

  /** Fast synchronous check used by `HerdrSleepService.pickSleepableTerminals`. */
  isOngoing(address: string): boolean {
    return this.current.get(address)?.blocksAutoSleep === true
  }

  /**
   * Authoritative async refresh for a single terminal right before
   * `HerdrSleepService.sleepTerminal` commits to sleeping it.
   */
  async checkIsOngoingFresh(address: string): Promise<boolean> {
    if (this.disposed) return false
    const snapshot = this.opts.client.getSnapshot()
    const terminal = snapshot.terminals.find((t) => t.address === address)
    if (terminal?.state !== 'live' || terminal.machine !== null) {
      return false
    }
    const next = await this.evaluateTerminal(terminal, { allowResolve: true })
    this.applySingleUpdate(address, next)
    return next?.blocksAutoSleep === true
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    if (!paused && !this.disposed) {
      void this.refreshAll().catch(() => {})
    }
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
      const prevSig = this.prevTurnKey.get(terminal.address)
      if (prevSig !== sig) {
        this.prevTurnKey.set(terminal.address, sig)
        if (terminal.status?.state !== 'working') {
          toRefresh.push(terminal)
        }
      }
    }

    let pruned = false
    for (const addr of [...this.current.keys()]) {
      if (!liveAddrs.has(addr)) {
        this.current.delete(addr)
        this.agyScreens.delete(addr)
        this.prevTurnKey.delete(addr)
        pruned = true
      }
    }
    if (pruned) this.publish()

    if (toRefresh.length > 0) {
      for (const terminal of toRefresh) {
        void this.refreshTerminal(terminal).catch(() => {})
      }
    }
  }

  async refreshAll(): Promise<Record<string, HerdrOngoingState>> {
    if (this.disposed || this.refreshing) return this.getSnapshot()
    const snapshot = this.opts.client.getSnapshot()
    if (snapshot.connection !== 'connected') return this.getSnapshot()

    this.refreshing = true
    try {
      const nextMap = new Map<string, HerdrOngoingState>()
      const liveLocal = snapshot.terminals.filter(
        (t) => t.state === 'live' && t.machine === null,
      )
      for (const terminal of liveLocal) {
        if (this.disposed) break
        const state = await this.evaluateTerminal(terminal, {
          allowResolve: true,
        })
        if (state) nextMap.set(terminal.address, state)
      }
      if (!this.disposed) {
        this.replaceAll(nextMap)
      }
      return this.getSnapshot()
    } finally {
      this.refreshing = false
    }
  }

  forgetTerminal(address: string): void {
    this.agyScreens.delete(address)
    this.bindingCache.delete(address)
    this.prevTurnKey.delete(address)
    if (this.current.delete(address)) {
      this.publish()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    this.scans.clear()
    this.agyScreens.clear()
    this.bindingCache.clear()
    this.current.clear()
    this.prevTurnKey.clear()
  }

  private async refreshTerminal(terminal: HerdrTerminal): Promise<void> {
    if (this.disposed) return
    const next = await this.evaluateTerminal(terminal, { allowResolve: true })
    if (this.disposed) return
    this.applySingleUpdate(terminal.address, next)
  }

  private async evaluateTerminal(
    terminal: HerdrTerminal,
    options: { allowResolve: boolean },
  ): Promise<HerdrOngoingState | null> {
    const labelEngine = terminal.labels['vela.session']?.split(':')[0]
    const candidates = [
      terminal.engine,
      terminal.status?.app,
      terminal.foreground?.name,
      labelEngine,
    ]
    let engine: 'claude' | 'codex' | 'agy' | 'pi' | 'vela' | null = null
    for (const raw of candidates) {
      const norm = normalizeHerdrEngine(raw)
      if (
        norm === 'claude' ||
        norm === 'codex' ||
        norm === 'agy' ||
        norm === 'pi' ||
        norm === 'vela'
      ) {
        engine = norm
        break
      }
    }
    if (!engine) return null

    const nowMs = this.now()
    let binding: SessionBinding | null =
      this.opts.getCachedBinding?.(terminal.address) ?? null
    if (!binding && options.allowResolve && this.opts.resolveActiveBinding) {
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

    if (engine === 'vela') {
      const sessionId =
        binding?.kind === 'vela-rpc' ? binding.sessionId : undefined
      const events =
        sessionId && this.opts.velaAgentDir
          ? readVelaSessionEvents(this.opts.velaAgentDir, sessionId)
          : []
      return evaluateVelaOngoing({ events, terminal, nowMs })
    }

    if (binding?.kind !== 'file') {
      // Fallback for Codex if thread UUID is known via vela.session label even before transcript watch.
      if (engine === 'codex') {
        const label = terminal.labels['vela.session'] ?? ''
        const m = /^codex:id:([A-Za-z0-9._-]+)$/.exec(label)
        if (m?.[1]) {
          const codexHome = resolveCodexHomeFromRollout(
            undefined,
            this.env.CODEX_HOME,
            this.homeDir,
          )
          if (codexHome) {
            const sqlRes = readCodexGoalFromSqlite(codexHome, m[1])
            if (sqlRes.available) {
              return evaluateCodexOngoing(sqlRes.goal, nowMs)
            }
          }
        }
      }
      return null
    }

    if (engine === 'codex') {
      const codexHome = resolveCodexHomeFromRollout(
        binding.path,
        this.env.CODEX_HOME,
        this.homeDir,
      )
      if (codexHome) {
        const sqlRes = readCodexGoalFromSqlite(codexHome, binding.sessionId)
        if (sqlRes.available) {
          return evaluateCodexOngoing(sqlRes.goal, nowMs)
        }
      }
      const entry = this.scanIncremental('codex', binding.path, nowMs)
      if (entry?.kind !== 'codex' || !entry.state.status) return null
      return evaluateCodexOngoing(
        {
          objective: entry.state.objective ?? '',
          status: entry.state.status,
          sinceMs: entry.state.atMs,
          updatedAtMs: entry.state.atMs,
        },
        nowMs,
      )
    }

    if (engine === 'claude') {
      const entry = this.scanIncremental('claude', binding.path, nowMs)
      return entry && entry.kind === 'claude'
        ? evaluateClaudeOngoing(entry.state, nowMs)
        : null
    }

    if (engine === 'pi') {
      const entry = this.scanIncremental('pi', binding.path, nowMs)
      return entry && entry.kind === 'pi'
        ? evaluatePiOngoing(entry.state, nowMs)
        : null
    }

    // engine === 'agy'
    const entry = this.scanIncremental('agy', binding.path, nowMs)
    if (entry?.kind !== 'agy' || entry.state.crons.size === 0) {
      return null
    }
    const screenCheck = await this.readAgyScreenCached(terminal.address, nowMs)
    return evaluateAgyOngoing(entry.state, screenCheck, nowMs)
  }

  private async readAgyScreenCached(
    address: string,
    nowMs: number,
  ): Promise<{ count: number; known: boolean }> {
    const cached = this.agyScreens.get(address)
    if (cached && nowMs - cached.atMs < AGY_SCREEN_TTL_MS) {
      return { count: cached.count, known: cached.known }
    }
    let count = 0
    let known = false
    try {
      const res = await this.opts.client.readScreen(address)
      if (res?.text) {
        const parsed = parseAgyScreenCrons(res.text)
        count = parsed.count
        known = parsed.known
      }
    } catch {
      // Leave known = false so transcript crons still protect against auto-sleep.
    }
    this.agyScreens.set(address, { atMs: nowMs, count, known })
    for (const [id, entry] of [...this.agyScreens]) {
      if (nowMs - entry.atMs >= AGY_SCREEN_PRUNE_MS) {
        this.agyScreens.delete(id)
      }
    }
    return { count, known }
  }

  private scanIncremental(
    kind: ScanKind,
    filePath: string,
    nowMs: number,
  ): FileScanEntry | null {
    let size: number
    try {
      const st = statSync(filePath)
      if (!st.isFile()) return null
      size = st.size
    } catch {
      return null
    }

    const key = `${kind}:${filePath}`
    let entry = this.scans.get(key)
    if (!entry || size < entry.offset) {
      entry = createFreshScanEntry(kind, nowMs)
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
          const toRead = Math.min(buf.length, size - pos)
          const bytesRead = readSync(fd, buf, 0, toRead, pos)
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
            foldLineBufferForEntry(entry, lineBuf, nowMs)
            lineStart = nlIdx + 1
          }
        }
        entry.offset = pos
      } catch {
        return entry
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

    this.trimScanCache()
    return entry
  }

  private trimScanCache(): void {
    if (this.scans.size <= MAX_SCAN_ENTRIES) return
    const ordered = [...this.scans.entries()].sort(
      (a, b) => a[1].lastUsedMs - b[1].lastUsedMs,
    )
    const removeCount = this.scans.size - MAX_SCAN_ENTRIES
    for (let i = 0; i < removeCount; i++) {
      this.scans.delete(ordered[i]![0])
    }
  }

  private applySingleUpdate(
    address: string,
    next: HerdrOngoingState | null,
  ): void {
    const prev = this.current.get(address)
    if (!next && !prev) return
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
    this.opts.client.setOngoing(this.getSnapshot())
  }
}
