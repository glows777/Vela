/**
 * Electron-free Usage stats & Live Quotas orchestrator (`UsageService`).
 *
 * Shared identically by Electron main IPC (`window.vela.usage`) and headless
 * Mobile Bridge (`scope: 'usage'`) over one `HostServiceRouter`.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  UsagePreferences,
  UsageQuotasResponse,
  UsageRefreshResult,
  UsageRemoteHostMeta,
  UsageStatsQuery,
  UsageStatsResponse,
} from '../../shared/usage.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import type { ProjectRuntime } from '../projects/runtime.ts'
import {
  buildUsageStatsResponse,
  heatmapQueryStartTsMs,
  resolvePeriodWindow,
} from './aggregate.ts'
import { AgyWorkspaceResolver } from './agy-workspace-resolver.ts'
import { UsagePricer } from './pricing.ts'
import { ProjectRootsCache } from './project-roots.ts'
import { UsageQuotasService, type UsageQuotasServiceOptions } from './quotas.ts'
import { type RemoteKnownMachine, RemoteUsageSyncer } from './remote-sync.ts'
import { scanLocalUsage } from './scanner.ts'
import { recordAuxUsage, resolveUsageDbPath, UsageStore } from './store.ts'
import type {
  AuxUsageInput,
  ProjectSlugResolver,
  RemoteMachineExec,
} from './types.ts'

const LAST_SYNC_MS_KEY = 'last_sync_ms'
const REMOTE_CATCHUP_DELAY_MS = 500
const REMOTE_CATCHUP_MAX_ROUNDS = 60
const BACKFILL_BATCH_UPDATES = 200
const BACKFILL_MAX_BATCHES_PER_REFRESH = 25

export type UsageServiceOptions = {
  dbPath?: string
  userDataDir?: string
  homeDir?: string
  agyDataDir?: string
  velaAgentDir?: string
  herdrRuntime?: Pick<HerdrRuntime, 'client'>
  getProjectRuntime?: () => ProjectRuntime | undefined
  resolveProjectSlug?: ProjectSlugResolver
  remoteExec?: RemoteMachineExec
  getConnectedHosts?: () => string[]
  getKnownMachines?: () => RemoteKnownMachine[] | null
  quotasOptions?: UsageQuotasServiceOptions
  remoteCooldownMs?: number
  remoteTimeoutSec?: number
  remoteTimeBudgetSec?: number
  remoteMaxFileDeltaBytes?: number
  remoteCatchUpDelayMs?: number
  remoteCatchUpMaxRounds?: number
  maxRemoteEventsPerHost?: number
  timeZone?: string
  now?: () => number
}

export class UsageService {
  readonly store: UsageStore
  private readonly explicitHomeDir?: string
  private readonly homeDir: string
  private readonly agyDataDir?: string
  private readonly velaAgentDir: string
  private readonly pricer: UsagePricer
  private readonly quotas: UsageQuotasService
  private readonly remoteSyncer: RemoteUsageSyncer | null
  private readonly projectRoots: ProjectRootsCache
  private readonly agyWorkspaceResolver: AgyWorkspaceResolver
  private readonly timeZone?: string
  private readonly now: () => number
  private readonly remoteCatchUpDelayMs: number
  private readonly remoteCatchUpMaxRounds: number

  private lastScannedFiles = 0
  private activeRefresh: {
    promise: Promise<UsageRefreshResult>
    includeRemote: boolean
    forceRemote: boolean
  } | null = null
  private pendingRemote: { forceRemote: boolean } | null = null
  private catchUpTimer: ReturnType<typeof setTimeout> | null = null
  private catchUpInFlight: Promise<void> | null = null
  private catchUpRounds = 0
  private disposed = false

  constructor(options: UsageServiceOptions = {}) {
    this.now = options.now ?? Date.now
    this.remoteCatchUpDelayMs =
      options.remoteCatchUpDelayMs ?? REMOTE_CATCHUP_DELAY_MS
    this.remoteCatchUpMaxRounds =
      options.remoteCatchUpMaxRounds ?? REMOTE_CATCHUP_MAX_ROUNDS
    this.explicitHomeDir = options.homeDir
    this.homeDir = options.homeDir ?? homedir()
    this.agyDataDir = options.agyDataDir
    this.velaAgentDir =
      options.velaAgentDir?.trim() ||
      (options.homeDir === undefined
        ? process.env.VELA_AGENT_DIR?.trim()
        : '') ||
      join(this.homeDir, '.vela')
    this.timeZone = options.timeZone
    this.projectRoots = new ProjectRootsCache(
      options.getProjectRuntime,
      options.resolveProjectSlug,
      this.now,
      this.velaAgentDir,
    )
    this.agyWorkspaceResolver = new AgyWorkspaceResolver({
      homeDir: this.explicitHomeDir,
      agyDataDir: this.agyDataDir,
      now: this.now,
    })

    const dbPath =
      options.dbPath ??
      resolveUsageDbPath(options.userDataDir ?? this.velaAgentDir)
    this.store = new UsageStore(dbPath)
    this.pricer = new UsagePricer({ agentDir: this.velaAgentDir })
    this.quotas = new UsageQuotasService({
      homeDir: this.homeDir,
      now: this.now,
      ...options.quotasOptions,
    })

    const herdrClient = options.herdrRuntime?.client
    const remoteExec: RemoteMachineExec | null =
      options.remoteExec ??
      (herdrClient ? (input) => herdrClient.machineExec(input) : null)
    const getConnectedHosts =
      options.getConnectedHosts ??
      (herdrClient
        ? () => {
            const snap = herdrClient.getSnapshot()
            if (snap.connection !== 'connected') return []
            return snap.machines
              .filter((m) => m.state === 'connected')
              .map((m) => m.name)
          }
        : () => [])
    const getKnownMachines =
      options.getKnownMachines ??
      (herdrClient
        ? () => {
            const snap = herdrClient.getSnapshot()
            if (snap.connection !== 'connected') return null
            return snap.machines.map((m) => ({
              name: m.name,
              state: m.state,
              why: m.why,
            }))
          }
        : undefined)

    this.remoteSyncer = remoteExec
      ? new RemoteUsageSyncer({
          exec: remoteExec,
          getConnectedHosts,
          getKnownMachines,
          resolveProjectSlug: (cwd, host) => this.resolveProject(cwd, host),
          cooldownMs: options.remoteCooldownMs,
          timeoutSec: options.remoteTimeoutSec,
          timeBudgetSec: options.remoteTimeBudgetSec,
          maxFileDeltaBytes: options.remoteMaxFileDeltaBytes,
          maxEventsPerHost: options.maxRemoteEventsPerHost,
          now: this.now,
        })
      : null
  }

  private assertUsable(): void {
    if (this.disposed) {
      throw new Error('UsageService is disposed')
    }
  }

  private resolveProject(
    cwd: string | null | undefined,
    host = 'local',
  ): string | null {
    return this.projectRoots.resolve(cwd, host)
  }

  private getLastSyncMs(): number | null {
    const raw = this.store.getMeta(LAST_SYNC_MS_KEY)
    if (!raw) return null
    const num = Number(raw)
    return Number.isFinite(num) && num > 0 ? Math.trunc(num) : null
  }

  private cancelRemoteCatchUp(): void {
    if (this.catchUpTimer !== null) {
      clearTimeout(this.catchUpTimer)
      this.catchUpTimer = null
    }
  }

  private hasSyncingRemoteHosts(): boolean {
    return this.store
      .getRemoteHostStatuses()
      .some((host) => host.status === 'syncing')
  }

  private scheduleRemoteCatchUp(): void {
    if (
      this.disposed ||
      !this.remoteSyncer ||
      this.catchUpTimer !== null ||
      this.catchUpInFlight !== null
    ) {
      return
    }
    if (this.catchUpRounds >= this.remoteCatchUpMaxRounds) {
      this.pauseRemainingSyncingHosts()
      return
    }
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null
      if (this.disposed || this.activeRefresh || !this.remoteSyncer) return
      this.catchUpRounds += 1
      const syncer = this.remoteSyncer
      let run: Promise<void> | null = null
      run = (async () => {
        try {
          const res = await syncer.syncAll(this.store, {
            force: false,
            onlySyncing: true,
            isDisposed: () => this.disposed,
          })
          if (this.disposed) return
          if (res.addedEvents > 0 || res.hosts.length > 0) {
            this.store.setMeta(LAST_SYNC_MS_KEY, String(Math.trunc(this.now())))
          }
          if (res.hasMore && !this.disposed && !this.activeRefresh) {
            if (this.catchUpInFlight === run) this.catchUpInFlight = null
            this.scheduleRemoteCatchUp()
            return
          }
        } catch {
          // Best-effort catch-up; errors are persisted per-host in remote_hosts_json.
        } finally {
          if (this.catchUpInFlight === run) this.catchUpInFlight = null
        }
      })()
      this.catchUpInFlight = run
    }, this.remoteCatchUpDelayMs)
    this.catchUpTimer.unref?.()
  }

  private pauseRemainingSyncingHosts(): void {
    const current = this.store.getRemoteHostStatuses()
    let changed = false
    const next = current.map((host) => {
      if (host.status !== 'syncing') return host
      changed = true
      return {
        ...host,
        status: 'timeout' as const,
        error: `Paused background catch-up after ${this.remoteCatchUpMaxRounds} batches; click Refresh to continue`,
      }
    })
    if (changed) this.store.setRemoteHostStatuses(next)
  }

  async refresh(options?: {
    includeRemote?: boolean
    forceRemote?: boolean
  }): Promise<UsageRefreshResult> {
    this.assertUsable()
    const includeRemote = options?.includeRemote !== false
    const forceRemote = options?.forceRemote === true
    if (includeRemote) {
      this.cancelRemoteCatchUp()
      this.catchUpRounds = 0
    }

    if (this.activeRefresh) {
      const needsUpgrade =
        (includeRemote && !this.activeRefresh.includeRemote) ||
        (includeRemote && forceRemote && !this.activeRefresh.forceRemote)
      if (!needsUpgrade) return this.activeRefresh.promise

      this.pendingRemote = {
        forceRemote: Boolean(this.pendingRemote?.forceRemote || forceRemote),
      }
      let firstResult: UsageRefreshResult
      try {
        firstResult = await this.activeRefresh.promise
      } catch (err) {
        this.pendingRemote = null
        throw err
      }
      if (this.disposed) return firstResult
      const pending = this.pendingRemote
      if (pending) {
        this.pendingRemote = null
        return this.refresh({
          includeRemote: true,
          forceRemote: pending.forceRemote,
        })
      }
      return this.activeRefresh ? this.activeRefresh.promise : firstResult
    }

    const entry: {
      promise: Promise<UsageRefreshResult>
      includeRemote: boolean
      forceRemote: boolean
    } = {
      promise: Promise.resolve({} as UsageRefreshResult),
      includeRemote,
      forceRemote,
    }
    const promise = this.performRefresh({ includeRemote, forceRemote }).finally(
      () => {
        if (this.activeRefresh === entry) this.activeRefresh = null
        if (
          !this.disposed &&
          !this.pendingRemote &&
          this.hasSyncingRemoteHosts()
        ) {
          this.scheduleRemoteCatchUp()
        }
      },
    )
    entry.promise = promise
    this.activeRefresh = entry
    return promise
  }

  private disposedRefreshResult(
    startedMs: number,
    local?: {
      scannedFiles: number
      addedEvents: number
      velaAddedEvents: number
    },
  ): UsageRefreshResult {
    return {
      syncedAtMs: Math.trunc(this.now()),
      scannedFiles: local?.scannedFiles ?? 0,
      addedEvents: local?.addedEvents ?? 0,
      velaAddedEvents: local?.velaAddedEvents ?? 0,
      remoteHosts: [],
      durationMs: Math.max(0, Math.trunc(this.now() - startedMs)),
    }
  }

  private async performRefresh(options: {
    includeRemote: boolean
    forceRemote: boolean
  }): Promise<UsageRefreshResult> {
    const startedMs = this.now()
    const isDisposed = () => this.disposed
    await this.projectRoots.ensureFresh(true)
    if (this.disposed) return this.disposedRefreshResult(startedMs)

    this.agyWorkspaceResolver.refresh()

    const local = await scanLocalUsage(this.store, {
      homeDir: this.explicitHomeDir,
      agyDataDir: this.agyDataDir,
      velaAgentDir: this.velaAgentDir,
      agyWorkspaceResolver: this.agyWorkspaceResolver,
      resolveProjectSlug: (cwd, host) => this.resolveProject(cwd, host),
      resolveProjectMatch: (cwd, host) =>
        this.projectRoots.resolveMatch(cwd, host),
      isDisposed,
      now: this.now,
    })

    if (this.disposed) return this.disposedRefreshResult(startedMs, local)

    for (let batch = 0; batch < BACKFILL_MAX_BATCHES_PER_REFRESH; batch++) {
      if (this.disposed) return this.disposedRefreshResult(startedMs, local)
      const bf = this.store.backfillLocalAttribution({
        resolveAgyWorkspaces: (convId) =>
          this.agyWorkspaceResolver.resolveWorkspaces(convId),
        hasAgyWorkspaces: () => this.agyWorkspaceResolver.hasEntries(),
        resolveProjectMatch: (cwd, host) =>
          this.projectRoots.resolveMatch(cwd, host),
        hasProjectRoots: () => this.projectRoots.hasAttributionSource(),
        maxUpdatesPerPhase: BACKFILL_BATCH_UPDATES,
        isDisposed,
      })
      if (!bf.hasMore) break
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    if (this.disposed) return this.disposedRefreshResult(startedMs, local)

    let remoteHosts: UsageRemoteHostMeta[] = this.store.getRemoteHostStatuses()
    let remoteAdded = 0
    if (options.includeRemote && this.remoteSyncer) {
      if (this.catchUpInFlight) {
        try {
          await this.catchUpInFlight
        } catch {
          // Ignore settled catch-up error before running fresh sync.
        }
      }
      if (this.disposed) return this.disposedRefreshResult(startedMs, local)
      const remote = await this.remoteSyncer.syncAll(this.store, {
        force: options.forceRemote,
        isDisposed,
      })
      remoteHosts = remote.hosts
      remoteAdded = remote.addedEvents
    }

    const syncedAtMs = Math.trunc(this.now())
    if (!this.disposed) {
      this.store.setMeta(LAST_SYNC_MS_KEY, String(syncedAtMs))
      this.lastScannedFiles = local.scannedFiles
    }

    return {
      syncedAtMs,
      scannedFiles: local.scannedFiles,
      addedEvents: local.addedEvents + remoteAdded,
      velaAddedEvents: local.velaAddedEvents,
      remoteHosts,
      durationMs: Math.max(0, Math.trunc(this.now() - startedMs)),
    }
  }

  async getStats(query: UsageStatsQuery = {}): Promise<UsageStatsResponse> {
    this.assertUsable()
    if (this.getLastSyncMs() === null) {
      await this.refresh({ includeRemote: false })
    } else {
      await this.projectRoots.ensureFresh(false)
    }
    this.assertUsable()

    const nowMs = this.now()
    const period = query.period ?? 'month'
    const window = resolvePeriodWindow(period, query.date, nowMs, this.timeZone)

    const baseFilter = {
      ...(query.engine ? { engine: query.engine } : {}),
      ...(query.host ? { host: query.host } : {}),
      ...(query.model ? { model: query.model } : {}),
    }

    const periodEvents = this.store.queryEvents({
      ...baseFilter,
      ...(window.queryStartTsMs !== undefined
        ? { startTsMs: window.queryStartTsMs }
        : {}),
      ...(window.queryEndTsMs !== undefined
        ? { endTsMs: window.queryEndTsMs }
        : {}),
    })

    const heatmapEvents = this.store.queryEvents({
      ...baseFilter,
      startTsMs: heatmapQueryStartTsMs(nowMs),
      endTsMs: nowMs + 26 * 60 * 60 * 1000,
    })

    const includedEngines = this.store.getIncludedEngines()
    if (!this.activeRefresh && this.hasSyncingRemoteHosts()) {
      this.scheduleRemoteCatchUp()
    }
    const remoteHosts = this.store.getRemoteHostStatuses()
    const filters = this.store.getDistinctFilters()

    return buildUsageStatsResponse({
      query,
      periodEvents,
      heatmapEvents,
      includedEngines,
      pricer: this.pricer,
      filters,
      remoteHosts,
      resolveProjectSlug: (cwd, host) => this.resolveProject(cwd, host),
      syncMeta: {
        lastSyncMs: this.getLastSyncMs(),
        scanning:
          this.activeRefresh !== null ||
          this.catchUpInFlight !== null ||
          this.catchUpTimer !== null,
        scannedFiles: this.lastScannedFiles,
        totalEvents: this.store.getTotalEventCount(),
        remoteHosts,
      },
      nowMs,
      timeZone: this.timeZone,
    })
  }

  getQuotas(options?: { force?: boolean }): Promise<UsageQuotasResponse> {
    this.assertUsable()
    return this.quotas.getQuotas(options)
  }

  getPreferences(): UsagePreferences {
    this.assertUsable()
    return { includedEngines: this.store.getIncludedEngines() }
  }

  setIncludedEngines(
    includedEngines: Record<string, boolean>,
  ): UsagePreferences {
    this.assertUsable()
    return { includedEngines: this.store.setIncludedEngines(includedEngines) }
  }

  recordAuxUsage(input: AuxUsageInput): string {
    this.assertUsable()
    return recordAuxUsage(this.store, input)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelRemoteCatchUp()
    this.store.close()
  }
}

export function createUsageService(
  options?: UsageServiceOptions,
): UsageService {
  return new UsageService(options)
}
