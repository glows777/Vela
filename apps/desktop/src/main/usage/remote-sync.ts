/**
 * 1-RTT SSH incremental usage scanner over `hc exec --on <host>`.
 *
 * Uses argv-only invocation (`['python3', '-c', SCRIPT]` with JSON spec over
 * `stdin`, zero shell interpolation), enforces symlink rejection and
 * `O_NOFOLLOW` on remote hosts, caches per-host 60s cooldowns with a 15s RPC
 * timeout and 3s remote scan budget, and degrades cleanly on offline,
 * timed-out, or missing-python hosts without blocking local usage data.
 */

import type {
  UsageRemoteHostMeta,
  UsageTrackedEngine,
} from '../../shared/usage.ts'
import { isPythonUnavailable } from '../herdr/remote-probe/exec.ts'
import { REMOTE_USAGE_PYTHON_SCRIPT } from './remote-sync-script.ts'
import type { UsageStore } from './store.ts'
import type {
  FileWatermark,
  NormalizedUsageEvent,
  ProjectSlugResolver,
  RemoteMachineExec,
} from './types.ts'

const REMOTE_SYNC_TIMEOUT_SEC = 15
const REMOTE_TIME_BUDGET_SEC = 3
const REMOTE_SYNC_COOLDOWN_MS = 60_000
const REMOTE_MAX_FILE_DELTA_BYTES = 4 * 1024 * 1024
const REMOTE_MAX_EVENTS_PER_HOST = 2_000
const OFFLINE_ERROR_RE =
  /offline|disconnected|unreachable|connection\s+refused|\bssh\b|not\s+connected/i
const TIMEOUT_ERROR_RE = /timed?\s*out/i

function classifyRemoteFailure(
  code: number | null,
  stderr: string,
  timedOut?: boolean,
): 'no_python' | 'timeout' | 'offline' | 'error' {
  if (isPythonUnavailable(code, stderr)) return 'no_python'
  if (timedOut && code === null) return 'timeout'
  if (OFFLINE_ERROR_RE.test(stderr)) return 'offline'
  if (timedOut || TIMEOUT_ERROR_RE.test(stderr)) return 'timeout'
  return 'error'
}

export type RemoteKnownMachine = {
  name: string
  state: string
  why?: string | null
}

export type RemoteUsageSyncOptions = {
  exec: RemoteMachineExec
  getConnectedHosts: () => string[]
  getKnownMachines?: () => RemoteKnownMachine[] | null
  resolveProjectSlug?: ProjectSlugResolver
  cooldownMs?: number
  timeoutSec?: number
  timeBudgetSec?: number
  maxFileDeltaBytes?: number
  maxEventsPerHost?: number
  now?: () => number
}

export class RemoteUsageSyncer {
  private readonly exec: RemoteMachineExec
  private readonly getConnectedHosts: () => string[]
  private readonly getKnownMachines?: () => RemoteKnownMachine[] | null
  private readonly resolveProjectSlug?: ProjectSlugResolver
  private readonly cooldownMs: number
  private readonly timeoutSec: number
  private readonly timeBudgetSec: number
  private readonly maxFileDeltaBytes: number
  private readonly maxEventsPerHost: number
  private readonly now: () => number
  private readonly lastAttemptMs = new Map<string, number>()

  constructor(options: RemoteUsageSyncOptions) {
    this.exec = options.exec
    this.getConnectedHosts = options.getConnectedHosts
    this.getKnownMachines = options.getKnownMachines
    this.resolveProjectSlug = options.resolveProjectSlug
    this.cooldownMs = options.cooldownMs ?? REMOTE_SYNC_COOLDOWN_MS
    this.timeoutSec = options.timeoutSec ?? REMOTE_SYNC_TIMEOUT_SEC
    this.timeBudgetSec = options.timeBudgetSec ?? REMOTE_TIME_BUDGET_SEC
    this.maxFileDeltaBytes =
      options.maxFileDeltaBytes ?? REMOTE_MAX_FILE_DELTA_BYTES
    this.maxEventsPerHost =
      options.maxEventsPerHost ?? REMOTE_MAX_EVENTS_PER_HOST
    this.now = options.now ?? Date.now
  }

  async syncAll(
    store: UsageStore,
    options?: {
      force?: boolean
      onlySyncing?: boolean
      isDisposed?: () => boolean
    },
  ): Promise<{
    hosts: UsageRemoteHostMeta[]
    addedEvents: number
    hasMore: boolean
  }> {
    const isDisposed = options?.isDisposed
    if (isDisposed?.()) return { hosts: [], addedEvents: 0, hasMore: false }
    const connectedHosts = [...new Set(this.getConnectedHosts())].filter(
      (h) => h && h !== 'local',
    )
    const prevByHost = new Map(
      store.getRemoteHostStatuses().map((entry) => [entry.host, entry]),
    )
    const connectedSet = new Set(connectedHosts)
    let stateChanged = false
    if (this.getKnownMachines) {
      const known = this.getKnownMachines()
      if (known === null) {
        this.lastAttemptMs.clear()
        for (const [host, prev] of prevByHost) {
          if (prev.status === 'syncing') {
            prevByHost.set(host, {
              host,
              status: 'offline',
              syncedAtMs: prev.syncedAtMs ?? null,
              error: 'herdr-core disconnected',
            })
            stateChanged = true
          }
        }
      } else {
        const activeNames = new Set(connectedHosts)
        for (const machine of known) {
          if (!machine.name || machine.name === 'local') continue
          activeNames.add(machine.name)
          if (
            machine.state !== 'connected' &&
            !connectedSet.has(machine.name)
          ) {
            const prev = prevByHost.get(machine.name)
            const nextErr = machine.why || undefined
            if (prev?.status !== 'offline' || prev.error !== nextErr) {
              prevByHost.set(machine.name, {
                host: machine.name,
                status: 'offline',
                syncedAtMs: prev?.syncedAtMs ?? null,
                ...(nextErr ? { error: nextErr } : {}),
              })
              stateChanged = true
            }
            this.lastAttemptMs.delete(machine.name)
          }
        }
        for (const host of [...prevByHost.keys()]) {
          if (!activeNames.has(host)) {
            prevByHost.delete(host)
            this.lastAttemptMs.delete(host)
            stateChanged = true
          }
        }
      }
    }

    const hosts = options?.onlySyncing
      ? connectedHosts.filter(
          (host) => prevByHost.get(host)?.status === 'syncing',
        )
      : connectedHosts

    if (hosts.length === 0) {
      const merged = [...prevByHost.values()].sort((a, b) =>
        a.host.localeCompare(b.host),
      )
      if (stateChanged) store.setRemoteHostStatuses(merged)
      return { hosts: merged, addedEvents: 0, hasMore: false }
    }

    let addedEvents = 0
    let hasMore = false
    const settled = await Promise.allSettled(
      hosts.map((host) =>
        this.syncHost(
          host,
          store,
          prevByHost.get(host),
          options?.force === true,
          isDisposed,
        ),
      ),
    )

    if (isDisposed?.()) return { hosts: [], addedEvents: 0, hasMore: false }

    for (let i = 0; i < hosts.length; i++) {
      const host = hosts[i]!
      const outcome = settled[i]!
      if (outcome.status === 'fulfilled') {
        prevByHost.set(host, outcome.value.meta)
        addedEvents += outcome.value.addedEvents
        if (outcome.value.hasMore) hasMore = true
      } else {
        const msg =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason)
        prevByHost.set(host, {
          host,
          status: classifyRemoteFailure(null, msg, false),
          syncedAtMs: prevByHost.get(host)?.syncedAtMs ?? null,
          error: msg,
        })
      }
    }

    const merged = [...prevByHost.values()].sort((a, b) =>
      a.host.localeCompare(b.host),
    )
    store.setRemoteHostStatuses(merged)
    return { hosts: merged, addedEvents, hasMore }
  }

  private async syncHost(
    host: string,
    store: UsageStore,
    prevMeta: UsageRemoteHostMeta | undefined,
    force: boolean,
    isDisposed?: () => boolean,
  ): Promise<{
    meta: UsageRemoteHostMeta
    addedEvents: number
    hasMore: boolean
  }> {
    const ts = this.now()
    const lastAttempt = this.lastAttemptMs.get(host)
    if (
      !force &&
      prevMeta?.status !== 'syncing' &&
      lastAttempt !== undefined &&
      ts - lastAttempt < this.cooldownMs &&
      prevMeta
    ) {
      return { meta: prevMeta, addedEvents: 0, hasMore: false }
    }
    this.lastAttemptMs.set(host, ts)

    if (isDisposed?.()) {
      return {
        meta: prevMeta ?? { host, status: 'offline', syncedAtMs: null },
        addedEvents: 0,
        hasMore: false,
      }
    }

    const existingWms = store.listWatermarks(host)
    const wmSpec: Record<string, unknown> = {}
    for (const [key, wm] of existingWms) {
      wmSpec[key] = {
        ino: wm.inode,
        mtime_ms: wm.mtimeMs,
        size: wm.sizeBytes,
        offset: wm.byteOffset,
        last_model: wm.lastModel,
        last_total_json: wm.lastTotalJson,
      }
    }

    const velaRowidKey = `remote_vela_rowid:${host}`
    const velaInoKey = `remote_vela_ino:${host}`
    const specJson = JSON.stringify({
      watermarks: wmSpec,
      velaLastRowid: Number(store.getMeta(velaRowidKey) ?? '0') || 0,
      velaIno: Number(store.getMeta(velaInoKey) ?? '0') || 0,
      maxFileDeltaBytes: this.maxFileDeltaBytes,
      maxEvents: this.maxEventsPerHost,
      timeBudgetSec: this.timeBudgetSec,
    })

    let res: Awaited<ReturnType<RemoteMachineExec>>
    try {
      res = await this.exec({
        on: host,
        argv: ['python3', '-c', REMOTE_USAGE_PYTHON_SCRIPT],
        input: specJson,
        timeout: this.timeoutSec,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return {
        meta: {
          host,
          status: classifyRemoteFailure(null, msg, false),
          syncedAtMs: prevMeta?.syncedAtMs ?? null,
          error: msg,
        },
        addedEvents: 0,
        hasMore: false,
      }
    }

    if (isDisposed?.()) {
      return {
        meta: prevMeta ?? { host, status: 'offline', syncedAtMs: null },
        addedEvents: 0,
        hasMore: false,
      }
    }

    const timedOut = Boolean(res.timed_out || res.timedOut)
    if (timedOut || res.code !== 0) {
      return {
        meta: {
          host,
          status: classifyRemoteFailure(res.code, res.stderr, timedOut),
          syncedAtMs: prevMeta?.syncedAtMs ?? null,
          error:
            res.stderr.trim() ||
            (timedOut
              ? `Timed out after ${this.timeoutSec}s`
              : `Exited with code ${String(res.code)}`),
        },
        addedEvents: 0,
        hasMore: false,
      }
    }

    if (res.truncated === true) {
      return {
        meta: {
          host,
          status: 'error',
          syncedAtMs: prevMeta?.syncedAtMs ?? null,
          error: 'Remote usage scanner output truncated; watermarks unchanged',
        },
        addedEvents: 0,
        hasMore: false,
      }
    }

    let parsed: {
      events?: Array<Record<string, unknown>>
      watermarks?: Array<Record<string, unknown>>
      resetFiles?: Array<{ engine?: string; filePath?: string }>
      purgeCodexFallback?: Array<{ filePath?: string }>
      velaMeta?: { ino?: number; lastRowid?: number; reset?: boolean } | null
      velaError?: string | null
      zstdError?: string | null
      hasMore?: boolean
    }
    try {
      parsed = JSON.parse(res.stdout) as typeof parsed
    } catch {
      return {
        meta: {
          host,
          status: 'error',
          syncedAtMs: prevMeta?.syncedAtMs ?? null,
          error: 'Malformed JSON output from remote usage scanner',
        },
        addedEvents: 0,
        hasMore: false,
      }
    }

    if (parsed.velaMeta?.reset) {
      store.deleteEventsByHostEngine(host, 'vela')
    }

    const events: NormalizedUsageEvent[] = []
    for (const raw of parsed.events ?? []) {
      const id = typeof raw.id === 'string' ? raw.id : ''
      const engine = typeof raw.engine === 'string' ? raw.engine : ''
      if (
        !id ||
        (engine !== 'claude' &&
          engine !== 'codex' &&
          engine !== 'agy' &&
          engine !== 'pi' &&
          engine !== 'vela')
      ) {
        continue
      }
      const cwd = typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : null
      events.push({
        id: `${host}:${id}`,
        host,
        engine,
        sourceKind:
          typeof raw.sourceKind === 'string' ? raw.sourceKind : 'main',
        sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : 'remote',
        filePath: typeof raw.filePath === 'string' ? raw.filePath : null,
        cwd,
        projectSlug: this.resolveProjectSlug?.(cwd, host) ?? null,
        model:
          typeof raw.model === 'string' && raw.model ? raw.model : 'unknown',
        tsMs:
          typeof raw.tsMs === 'number' && Number.isFinite(raw.tsMs)
            ? raw.tsMs
            : ts,
        inputTokens: typeof raw.inputTokens === 'number' ? raw.inputTokens : 0,
        outputTokens:
          typeof raw.outputTokens === 'number' ? raw.outputTokens : 0,
        cacheReadTokens:
          typeof raw.cacheReadTokens === 'number' ? raw.cacheReadTokens : 0,
        cacheWriteTokens:
          typeof raw.cacheWriteTokens === 'number' ? raw.cacheWriteTokens : 0,
        reasoningTokens:
          typeof raw.reasoningTokens === 'number' ? raw.reasoningTokens : 0,
        costUsdRaw:
          typeof raw.costUsdRaw === 'number' && Number.isFinite(raw.costUsdRaw)
            ? raw.costUsdRaw
            : null,
      })
    }

    const watermarks: FileWatermark[] = []
    for (const raw of parsed.watermarks ?? []) {
      const engine = raw.engine
      const filePath = raw.filePath
      if (
        typeof filePath !== 'string' ||
        (engine !== 'claude' &&
          engine !== 'codex' &&
          engine !== 'agy' &&
          engine !== 'pi')
      ) {
        continue
      }
      watermarks.push({
        host,
        engine,
        filePath,
        inode: typeof raw.ino === 'number' ? raw.ino : 0,
        mtimeMs: typeof raw.mtime_ms === 'number' ? raw.mtime_ms : 0,
        sizeBytes: typeof raw.size === 'number' ? raw.size : 0,
        byteOffset: typeof raw.offset === 'number' ? raw.offset : 0,
        lastModel: typeof raw.last_model === 'string' ? raw.last_model : null,
        lastTotalJson:
          typeof raw.last_total_json === 'string' ? raw.last_total_json : null,
        updatedAt: ts,
      })
    }

    const resetFiles: Array<{
      host: string
      engine: UsageTrackedEngine
      filePath: string
    }> = []
    for (const item of parsed.resetFiles ?? []) {
      if (
        typeof item.filePath === 'string' &&
        (item.engine === 'claude' ||
          item.engine === 'codex' ||
          item.engine === 'agy' ||
          item.engine === 'pi')
      ) {
        resetFiles.push({ host, engine: item.engine, filePath: item.filePath })
      }
    }

    const purgeCodexFallbackFiles: Array<{ host: string; filePath: string }> =
      []
    for (const item of parsed.purgeCodexFallback ?? []) {
      if (typeof item.filePath === 'string' && item.filePath) {
        purgeCodexFallbackFiles.push({ host, filePath: item.filePath })
      }
    }

    if (isDisposed?.()) {
      return {
        meta: prevMeta ?? { host, status: 'offline', syncedAtMs: null },
        addedEvents: 0,
        hasMore: false,
      }
    }

    store.applyBatchDeltas({
      events,
      watermarks,
      resetFiles,
      purgeCodexFallbackFiles,
    })

    if (parsed.velaMeta) {
      if (typeof parsed.velaMeta.lastRowid === 'number') {
        store.setMeta(
          velaRowidKey,
          String(Math.trunc(parsed.velaMeta.lastRowid)),
        )
      }
      if (typeof parsed.velaMeta.ino === 'number') {
        store.setMeta(velaInoKey, String(Math.trunc(parsed.velaMeta.ino)))
      }
    }

    if (typeof parsed.velaError === 'string' && parsed.velaError.trim()) {
      return {
        meta: {
          host,
          status: 'error',
          syncedAtMs: prevMeta?.syncedAtMs ?? null,
          error: `Failed to sync remote vela.db: ${parsed.velaError.trim()}`,
        },
        addedEvents: events.length,
        hasMore: false,
      }
    }

    const hasMore = parsed.hasMore === true
    if (hasMore) {
      this.lastAttemptMs.delete(host)
    }

    if (
      !hasMore &&
      typeof parsed.zstdError === 'string' &&
      parsed.zstdError.trim()
    ) {
      return {
        meta: {
          host,
          status: 'error',
          syncedAtMs: prevMeta?.syncedAtMs ?? null,
          error: `Failed to sync compressed transcript: ${parsed.zstdError.trim()}`,
        },
        addedEvents: events.length,
        hasMore: false,
      }
    }

    return {
      meta: { host, status: hasMore ? 'syncing' : 'ok', syncedAtMs: ts },
      addedEvents: events.length,
      hasMore,
    }
  }
}
