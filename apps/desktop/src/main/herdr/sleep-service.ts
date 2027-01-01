/**
 * Idle Auto-Sleep, Seamless Auto-Wake, Shell Resting, and PTY Headroom sweep
 * policy for local Herdr agent terminals, backed by the shared
 * `terminal-lifecycle` sleep/wake runner.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  HERDR_SLEEPING_LABEL,
  type HerdrPtyHeadroom,
  type HerdrSleepState,
  type HerdrSleepTerminalResult,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import { DEFAULT_AUTO_SLEEP_MINUTES } from '../../shared/herdr-ops.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
} from '../../shared/projects.ts'
import type { SessionBinding } from './parsers/types.ts'
import type { PtyUsageSample } from './pty-headroom.ts'
import { DEFAULT_REST_STATIC_WAIT_MS, restShellTerminal } from './shell-rest.ts'
import {
  isStartupGuardedEngine,
  markTerminalAgentStarted,
} from './startup-readiness.ts'
import {
  buildSleepDraftRecord,
  CoalescedOpTracker,
  checkSleepScreenAndBackgroundWork,
  defaultSleep,
  detectResumableEngine,
  evaluateSleepPreconditions,
  executeLocalAgentQuitAndCommit,
  executeSleepingRecordWake,
  type HerdrSleepClient,
  isTerminalAutoSleepBlocked,
  loadPersistedSleepRecords,
  type ManagedTerminalLifecycle,
  type ManagedTerminalSpawnFn,
  type ManagedTerminalWakeOptions,
  PeriodicSweepController,
  publishTerminalFacet,
  reclaimSleepingTabsWithHeadroom,
  reconcileSleepingRecordsWithSnapshot,
  resolveNonSleepingWakeTarget,
  resolveRelaunchAliasTarget,
  resolveSleepSessionRef,
  resolveTerminalSnapshotOrGet,
  restEligibleSleepingShells,
  runBoundedSleepSweep,
  runDelegatedOrLocalWake,
  runPtyHeadroomReclaimSweep,
  SleepActivityLedger,
  type StoredSleepRecord,
  savePersistedSleepRecords,
  selectOldestIdleCandidates,
  toPublicSleepState,
} from './terminal-lifecycle/index.ts'
import type { ManagedTrustPolicy } from './worktree-trust.ts'

export type { StoredSleepRecord }

const MAX_SLEEP_PER_SWEEP = 4
const NO_BACKOFF_SLEEP_REASONS = new Set([
  'disposed',
  'ongoing_work',
  'active_subagents',
  'viewed',
  'snooze_imminent',
  'queued_messages',
])
const MAX_REST_PER_SWEEP = 8
const DEFAULT_SWEEP_INTERVAL_MS = 60_000
const DEFAULT_REST_IDLE_MS = 30 * 60_000
const DEFAULT_REST_RECHECK_MS = 30 * 60_000
const SLEEP_BUSY_COOLDOWN_MS = 10 * 60_000
const SLEEP_PRUNE_MISSING_MS = 5 * 60_000
const DEFAULT_QUIT_GRACE_MS = 4_000
const DEFAULT_WAKE_READY_TIMEOUT_MS = 15_000
const RELAUNCH_ALIAS_TTL_MS = 60_000
const POLL_STEP_MS = 150
const SLEEP_FILE_NAME = 'herdr-sleeping.json'

export type HerdrSleepServiceOptions = {
  client: HerdrSleepClient
  lifecycle?: Pick<
    ManagedTerminalLifecycle,
    | 'getTerminal'
    | 'getPhase'
    | 'getLastActiveAtMs'
    | 'replaceFacetMap'
    | 'migrateTerminal'
    | 'resolveLiveAlias'
  >
  launchTerminal: ManagedTerminalSpawnFn
  prepareShellWakeArgv?: (
    rec: StoredSleepRecord,
    resumeArgv: readonly string[],
    managedTrustPolicy?: ManagedTrustPolicy,
  ) => Promise<string[]>
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  markTerminalClosed?: (address: string) => void
  isViewed?: (address: string) => boolean
  hasDraftOrTyping?: (address: string) => boolean
  hasQueuedMessages?: (address: string) => boolean
  isOngoing?: (address: string) => boolean
  checkOngoingBeforeSleep?: (address: string) => Promise<boolean>
  hasActiveSubagents?: (address: string) => boolean
  checkActiveSubagentsBeforeSleep?: (address: string) => Promise<boolean>
  isSnoozeWakeImminent?: (address: string) => boolean
  getAutoSleepMinutes?: () => number
  getInjectHostContext?: () => boolean
  onRelaunched?: (oldAddress: string, newAddress: string) => void
  stateDir?: string
  homeDir?: string
  sweepIntervalMs?: number
  restIdleMs?: number
  restRecheckMs?: number
  restStaticWaitMs?: number
  quitGraceMs?: number
  wakeReadyTimeoutMs?: number
  pollMs?: number
  platform?: NodeJS.Platform
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  psRunner?: () => Promise<string>
  readPtyUsage?: () => Promise<PtyUsageSample | null>
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
}

export class HerdrSleepService {
  private readonly opts: HerdrSleepServiceOptions
  private readonly now: () => number
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly homeDir: string
  private readonly stateDir: string
  private readonly persistPath: string | null
  private readonly platform: NodeJS.Platform
  private readonly pollMs: number

  private readonly records = new Map<string, StoredSleepRecord>()
  private readonly activity = new SleepActivityLedger()
  private readonly sweeper = new PeriodicSweepController()
  private readonly sleepBusyUntilMs = new Map<string, number>()
  private readonly missingSinceMs = new Map<string, number>()
  private readonly restCheckedMs = new Map<string, number>()
  private readonly sleepOps = new CoalescedOpTracker<HerdrSleepTerminalResult>()
  private readonly wakeOps = new CoalescedOpTracker<HerdrWakeTerminalResult>()
  private readonly delegatedWakeOps =
    new CoalescedOpTracker<HerdrWakeTerminalResult>()
  private readonly relaunchAliases = new Map<
    string,
    { target: string; expiresAtMs: number }
  >()
  private wakeDelegate:
    | ((address: string) => Promise<HerdrWakeTerminalResult | null>)
    | null = null
  private reclaiming = false

  constructor(options: HerdrSleepServiceOptions) {
    this.opts = options
    this.now = options.now ?? (() => Date.now())
    this.sleepFn = options.sleep ?? defaultSleep
    this.homeDir = options.homeDir ?? homedir()
    this.stateDir =
      options.stateDir ?? join(this.homeDir, '.local', 'state', 'vela', 'herdr')
    this.persistPath = options.stateDir
      ? join(options.stateDir, SLEEP_FILE_NAME)
      : null
    this.platform = options.platform ?? process.platform
    this.pollMs = Math.max(10, options.pollMs ?? POLL_STEP_MS)

    for (const rec of loadPersistedSleepRecords(this.persistPath)) {
      this.records.set(rec.address, rec)
    }
    if (this.records.size > 0) this.publishSleeping()
    this.sweeper.start(
      options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS,
      () => this.sweep(),
    )
  }

  isSleeping(address: string): boolean {
    return this.records.get(address)?.asleep === true
  }

  /** True when `address` is asleep OR actively transitioning through sleep/wake. */
  isSleepingOrBusy(address: string): boolean {
    return (
      this.records.get(address)?.asleep === true ||
      this.sleepOps.has(address) ||
      this.isWakeBusy(address)
    )
  }

  getRecord(address: string): StoredSleepRecord | undefined {
    return this.records.get(address)
  }

  getSleepingSnapshot(): Record<string, HerdrSleepState> {
    const out: Record<string, HerdrSleepState> = {}
    for (const [address, rec] of this.records) {
      if (rec.asleep) out[address] = toPublicSleepState(rec)
    }
    return out
  }

  touchActivity(address: string): void {
    this.activity.touch(address, this.now())
  }

  setPaused(paused: boolean): void {
    this.sweeper.setPaused(paused)
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.sweeper.isDisposed() || snapshot.connection !== 'connected') return
    const nowMs = this.now()
    for (const [oldAddr, entry] of [...this.relaunchAliases]) {
      if (nowMs >= entry.expiresAtMs) this.relaunchAliases.delete(oldAddr)
    }
    const byAddr = this.activity.observeSnapshot(snapshot, nowMs)
    const changed = reconcileSleepingRecordsWithSnapshot({
      records: this.records,
      byAddr,
      missingSinceMs: this.missingSinceMs,
      restCheckedMs: this.restCheckedMs,
      activity: this.activity,
      nowMs,
      pruneMissingMs: SLEEP_PRUNE_MISSING_MS,
      isBusy: (addr) => this.sleepOps.has(addr) || this.isWakeBusy(addr),
      onWokenExternally: (addr) => {
        void this.opts.client
          .label?.(addr, { [HERDR_SLEEPING_LABEL]: '' })
          .catch(() => {})
      },
    })
    if (changed) this.persistAndPublish()
  }

  private effectiveAutoSleepGuards() {
    const lifecycle = this.opts.lifecycle
    if (!lifecycle) return this.opts
    return {
      isViewed: this.opts.isViewed,
      hasDraftOrTyping: this.opts.hasDraftOrTyping,
      hasQueuedMessages:
        this.opts.hasQueuedMessages ??
        ((address: string) =>
          Boolean(lifecycle.getTerminal(address)?.queue?.items.length)),
      isOngoing:
        this.opts.isOngoing ??
        ((address: string) =>
          lifecycle.getTerminal(address)?.ongoing?.blocksAutoSleep === true),
      checkOngoingBeforeSleep: this.opts.checkOngoingBeforeSleep,
      hasActiveSubagents:
        this.opts.hasActiveSubagents ??
        ((address: string) =>
          (lifecycle.getTerminal(address)?.activeSubagents?.count ?? 0) > 0),
      checkActiveSubagentsBeforeSleep:
        this.opts.checkActiveSubagentsBeforeSleep,
      isSnoozeWakeImminent:
        this.opts.isSnoozeWakeImminent ??
        ((address: string) => {
          const snooze = lifecycle.getTerminal(address)?.snooze
          if (!snooze || snooze.lastError) return false
          return snooze.resumeAtMs - this.now() <= 5 * 60_000
        }),
    }
  }

  pickSleepableTerminals(
    snapshot: HerdrSnapshot,
    nowMs = this.now(),
    idleMsOverride?: number,
    maxPerSweep = MAX_SLEEP_PER_SWEEP,
  ): HerdrTerminal[] {
    const minutes =
      this.opts.getAutoSleepMinutes?.() ?? DEFAULT_AUTO_SLEEP_MINUTES
    const idleMs =
      idleMsOverride !== undefined ? idleMsOverride : minutes * 60_000
    if (idleMs <= 0 || snapshot.connection !== 'connected') return []
    const guards = this.effectiveAutoSleepGuards()
    return selectOldestIdleCandidates({
      items: snapshot.terminals,
      nowMs,
      idleMs,
      maxPerSweep,
      getCandidate: (terminal) => {
        if (terminal.machine !== null || terminal.state !== 'live') return null
        // Project-owned terminals (Main + workers) are governed solely by `ProjectSleepPolicy`.
        if (terminal.labels[PROJECT_LABEL_KEY]?.trim()) return null
        const addr = terminal.address
        if (this.records.has(addr) || this.isSleepingOrBusy(addr)) return null
        if (this.opts.lifecycle?.getPhase(addr) === 'bare_shell') return null
        const busyUntil = this.sleepBusyUntilMs.get(addr)
        if (busyUntil !== undefined && nowMs < busyUntil) return null
        const st = terminal.status?.state
        if (st === 'working' || st === 'blocked' || st === 'error') return null
        if (isTerminalAutoSleepBlocked(addr, snapshot, guards)) return null
        if (!detectResumableEngine(terminal)) return null
        return {
          address: addr,
          lastActive: Math.max(
            this.activity.get(addr),
            this.opts.lifecycle?.getLastActiveAtMs(addr) ?? 0,
            terminal.status_ms ?? 0,
            terminal.created_ms ?? 0,
          ),
        }
      },
    })
  }

  async sleepTerminal(
    address: string,
    options?: { manual?: boolean },
  ): Promise<HerdrSleepTerminalResult> {
    if (this.sweeper.isDisposed()) return { slept: false, reason: 'disposed' }
    const existing = this.records.get(address)
    if (existing?.asleep) {
      return { slept: true, state: toPublicSleepState(existing) }
    }
    if (this.sleepOps.has(address) || this.isWakeBusy(address)) {
      return { slept: false, reason: 'busy' }
    }

    return await this.sleepOps.run(address, async () => {
      const outcome = await this.attemptSleep(address, options)
      if (
        !outcome.slept &&
        !NO_BACKOFF_SLEEP_REASONS.has(outcome.reason) &&
        !this.sweeper.isDisposed()
      ) {
        this.sleepBusyUntilMs.set(address, this.now() + SLEEP_BUSY_COOLDOWN_MS)
      }
      return outcome
    })
  }

  private async attemptSleep(
    address: string,
    options?: { manual?: boolean },
  ): Promise<HerdrSleepTerminalResult> {
    const snapshot = this.opts.client.getSnapshot()
    const terminal = await resolveTerminalSnapshotOrGet(
      this.opts.client,
      address,
      { preferLiveGet: true, snapshot },
    )
    if (!terminal) return { slept: false, reason: 'not_found' }
    if (terminal.machine !== null) return { slept: false, reason: 'remote' }
    if (terminal.state !== 'live') return { slept: false, reason: 'not_live' }
    if (
      snapshot.disconnected?.[address] ||
      this.opts.lifecycle?.getPhase(address) === 'bare_shell'
    ) {
      return { slept: false, reason: 'disconnected' }
    }
    if (
      !options?.manual &&
      terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main'
    ) {
      return { slept: false, reason: 'project_main' }
    }

    const preconditionError = await evaluateSleepPreconditions({
      ...this.effectiveAutoSleepGuards(),
      address,
      terminal,
      snapshot,
      manual: options?.manual,
    })
    if (preconditionError) return { slept: false, reason: preconditionError }

    const ref = await resolveSleepSessionRef(
      terminal,
      this.opts.resolveActiveBinding,
      this.opts.client.label?.bind(this.opts.client),
    )
    if (!ref) return { slept: false, reason: 'no_session' }

    const safetyError = await checkSleepScreenAndBackgroundWork({
      client: this.opts.client,
      address,
      terminal,
      platform: this.platform,
      manual: options?.manual,
      psRunner: this.opts.psRunner,
      onBackgroundWorkBusy: () => {
        this.sleepBusyUntilMs.set(address, this.now() + SLEEP_BUSY_COOLDOWN_MS)
      },
    })
    if (safetyError) return { slept: false, reason: safetyError }
    if (this.sweeper.isDisposed()) return { slept: false, reason: 'disposed' }

    const shellHosted =
      terminal.pid !== null &&
      terminal.foreground?.pid !== undefined &&
      terminal.foreground.pid !== terminal.pid
    const draftRecord = buildSleepDraftRecord({
      address,
      terminal,
      snapshot,
      ref,
      shellHosted,
      nowMs: this.now(),
    })
    this.records.set(address, draftRecord)

    return await executeLocalAgentQuitAndCommit({
      client: this.opts.client,
      terminal,
      draftRecord,
      shellHosted,
      graceMs: this.opts.quitGraceMs ?? DEFAULT_QUIT_GRACE_MS,
      pollMs: this.pollMs,
      sleep: this.sleepFn,
      killProcessGroup: this.opts.killProcessGroup,
      now: this.now,
      onCommitted: () => {
        this.sleepBusyUntilMs.delete(address)
        this.persistAndPublish()
        void this.opts.client
          .label?.(address, { [HERDR_SLEEPING_LABEL]: '1' })
          .catch(() => {})
      },
      onAborted: () => {
        this.records.delete(address)
      },
    })
  }

  private isWakeBusy(address: string): boolean {
    return this.wakeOps.has(address) || this.delegatedWakeOps.has(address)
  }

  setWakeDelegate(
    delegate:
      | ((address: string) => Promise<HerdrWakeTerminalResult | null>)
      | null,
  ): void {
    this.wakeDelegate = delegate
  }

  async wakeTerminal(
    address: string,
    options?: ManagedTerminalWakeOptions,
  ): Promise<HerdrWakeTerminalResult> {
    if (this.sweeper.isDisposed()) return { woken: false, reason: 'disposed' }
    const runLocalWake = () =>
      this.wakeOps.run(address, () => this.runWake(address, options))
    if (!options?.env && this.wakeDelegate) {
      const delegate = this.wakeDelegate
      return await this.delegatedWakeOps.run(address, () =>
        runDelegatedOrLocalWake({
          address,
          pendingSleep: this.sleepOps.get(address),
          isShellInPlace: () =>
            this.records.get(address)?.mode === 'shell-in-place',
          delegate,
          onDelegatedWoken: (addr) =>
            markTerminalAgentStarted(addr, this.now()),
          runLocalWake,
        }),
      )
    }
    return await runLocalWake()
  }

  resolveLiveAlias(address: string): string {
    const fromLifecycle = this.opts.lifecycle?.resolveLiveAlias(address)
    if (fromLifecycle && fromLifecycle !== address) return fromLifecycle
    return resolveRelaunchAliasTarget(
      this.relaunchAliases,
      address,
      this.now(),
      this.opts.client.getSnapshot().terminals,
    )
  }

  async ensureAwakeForSend(address: string): Promise<string> {
    const aliased = this.resolveLiveAlias(address)
    if (aliased !== address) {
      this.touchActivity(aliased)
      return aliased
    }
    if (!this.isSleepingOrBusy(address)) {
      this.touchActivity(address)
      return address
    }
    const result = await this.wakeTerminal(address)
    if (!result.woken)
      throw new Error(
        `Could not wake sleeping terminal ${address}: ${result.reason}`,
      )
    this.touchActivity(result.terminal.address)
    return result.terminal.address
  }

  async reclaimIdleSleepingPtys(
    need: number,
    _reason: string,
  ): Promise<number> {
    if (this.sweeper.isDisposed() || need <= 0 || this.reclaiming) return 0
    this.reclaiming = true
    try {
      const freed = await reclaimSleepingTabsWithHeadroom({
        snapshot: this.opts.client.getSnapshot(),
        records: this.records.values(),
        activity: this.activity,
        need,
        isViewed: (addr) => this.opts.isViewed?.(addr) === true,
        hasDraftOrTyping: (addr) =>
          this.opts.hasDraftOrTyping?.(addr) === true ||
          this.opts.hasQueuedMessages?.(addr) === true,
        isBusyOp: (addr) => this.sleepOps.has(addr) || this.isWakeBusy(addr),
        markTerminalClosed: this.opts.markTerminalClosed,
        kill: (addr) => this.opts.client.kill(addr),
        rm: (addr) => this.opts.client.rm(addr),
        onReclaimed: (addr) => {
          this.records.delete(addr)
          this.restCheckedMs.delete(addr)
          this.missingSinceMs.delete(addr)
        },
      })
      if (freed > 0) this.persistAndPublish()
      return freed
    } finally {
      this.reclaiming = false
    }
  }

  sweep(): Promise<{
    slept: number
    rested: number
    reclaimedPtys: number
    headroom: HerdrPtyHeadroom | null
  }> {
    const empty = { slept: 0, rested: 0, reclaimedPtys: 0, headroom: null }
    return this.sweeper.runExclusive(empty, async () => {
      const snapshot = this.opts.client.getSnapshot()
      if (snapshot.connection !== 'connected') return empty

      const { slept } = await runBoundedSleepSweep({
        items: this.pickSleepableTerminals(snapshot),
        maxSleep: MAX_SLEEP_PER_SWEEP,
        shouldStop: () => this.sweeper.isDisposed() || this.sweeper.isPaused(),
        attempt: (terminal) => this.sleepTerminal(terminal.address),
      })

      const rested = await restEligibleSleepingShells({
        records: this.records.values(),
        lastActiveMs: this.activity.getReadonlyMap(),
        restCheckedMs: this.restCheckedMs,
        nowMs: this.now(),
        restIdleMs: this.opts.restIdleMs ?? DEFAULT_REST_IDLE_MS,
        restRecheckMs: this.opts.restRecheckMs ?? DEFAULT_REST_RECHECK_MS,
        maxPerSweep: MAX_REST_PER_SWEEP,
        shouldStop: () => this.sweeper.isDisposed() || this.sweeper.isPaused(),
        isBusy: (addr) => this.sleepOps.has(addr) || this.isWakeBusy(addr),
        isProtected: (addr) =>
          this.opts.isViewed?.(addr) === true ||
          this.opts.hasDraftOrTyping?.(addr) === true ||
          this.isWakeBusy(addr),
        restTerminal: (addr, isProtected) =>
          restShellTerminal(this.opts.client, addr, {
            scriptDir: this.stateDir,
            isProtected,
            staticWaitMs:
              this.opts.restStaticWaitMs ?? DEFAULT_REST_STATIC_WAIT_MS,
            pollMs: this.pollMs,
            platform: this.platform,
            psRunner: this.opts.psRunner,
            sleep: this.sleepFn,
          }),
        onRested: () => this.persistAndPublish(),
      })

      const { reclaimedPtys, headroom } = await runPtyHeadroomReclaimSweep({
        readPtyUsage: this.opts.readPtyUsage,
        setPtyHeadroom: (h) => {
          if (this.opts.client.setOverlays) {
            this.opts.client.setOverlays({ ptyHeadroom: h })
          } else {
            this.opts.client.setPtyHeadroom?.(h)
          }
        },
        reclaim: (need, reason) => this.reclaimIdleSleepingPtys(need, reason),
      })
      return { slept: slept.length, rested, reclaimedPtys, headroom }
    })
  }

  forgetTerminal(address: string): void {
    const existed = this.records.delete(address)
    this.activity.forget(address)
    this.sleepBusyUntilMs.delete(address)
    this.missingSinceMs.delete(address)
    this.restCheckedMs.delete(address)
    this.relaunchAliases.delete(address)
    for (const [oldAddr, entry] of [...this.relaunchAliases]) {
      if (entry.target === address) this.relaunchAliases.delete(oldAddr)
    }
    if (existed) this.persistAndPublish()
  }

  onTerminalMigrated(oldAddress: string, newAddress: string): void {
    if (oldAddress === newAddress) return
    const existed = this.records.delete(oldAddress)
    this.activity.forget(oldAddress)
    this.sleepBusyUntilMs.delete(oldAddress)
    this.missingSinceMs.delete(oldAddress)
    this.restCheckedMs.delete(oldAddress)
    this.activity.touch(newAddress, this.now())
    if (existed) this.persistAndPublish()
  }

  dispose(): void {
    if (this.sweeper.isDisposed()) return
    this.sweeper.dispose()
    this.records.clear()
    this.activity.clear()
    this.sleepBusyUntilMs.clear()
    this.missingSinceMs.clear()
    this.restCheckedMs.clear()
    this.sleepOps.clear()
    this.wakeOps.clear()
    this.delegatedWakeOps.clear()
    this.relaunchAliases.clear()
    this.wakeDelegate = null
  }

  private async runWake(
    address: string,
    options?: ManagedTerminalWakeOptions,
  ): Promise<HerdrWakeTerminalResult> {
    const pendingSleep = this.sleepOps.get(address)
    if (pendingSleep) await pendingSleep
    const rec = this.records.get(address)
    if (!rec?.asleep) {
      return resolveNonSleepingWakeTarget({
        address,
        resolvedAlias: this.resolveLiveAlias(address),
        client: this.opts.client,
      })
    }
    const outcome = await executeSleepingRecordWake({
      address,
      rec,
      homeDir: this.homeDir,
      pollMs: this.pollMs,
      wakeReadyTimeoutMs:
        this.opts.wakeReadyTimeoutMs ?? DEFAULT_WAKE_READY_TIMEOUT_MS,
      injectHostContext: this.opts.getInjectHostContext?.(),
      env: options?.env,
      labels: options?.labels,
      managedTrustPolicy: options?.managedTrustPolicy,
      transformResumeArgv: options?.transformResumeArgv,
      sleep: this.sleepFn,
      client: this.opts.client,
      launchTerminal: this.opts.launchTerminal,
      prepareShellWakeArgv: this.opts.prepareShellWakeArgv,
      markTerminalClosed: this.opts.markTerminalClosed,
    })
    if (!outcome.woken) return outcome
    this.records.delete(address)
    this.restCheckedMs.delete(address)
    this.activity.touch(outcome.terminal.address, this.now())
    if (outcome.relaunchedFrom) {
      if (this.opts.lifecycle) {
        this.opts.lifecycle.migrateTerminal(
          outcome.relaunchedFrom,
          outcome.terminal.address,
          'sleep_wake',
        )
      } else {
        this.relaunchAliases.set(outcome.relaunchedFrom, {
          target: outcome.terminal.address,
          expiresAtMs: this.now() + RELAUNCH_ALIAS_TTL_MS,
        })
        this.opts.onRelaunched?.(
          outcome.relaunchedFrom,
          outcome.terminal.address,
        )
      }
    }
    this.persistAndPublish()
    if (
      outcome.terminal.address === address ||
      outcome.terminal.labels[HERDR_SLEEPING_LABEL]
    ) {
      void this.opts.client
        .label?.(outcome.terminal.address, { [HERDR_SLEEPING_LABEL]: '' })
        .catch(() => {})
    }
    if (isStartupGuardedEngine(rec.agent)) {
      markTerminalAgentStarted(outcome.terminal.address, this.now())
    }
    return { woken: true, terminal: outcome.terminal }
  }

  private persistAndPublish(): void {
    savePersistedSleepRecords(this.persistPath, this.records.values())
    this.publishSleeping()
  }

  private publishSleeping(): void {
    if (this.sweeper.isDisposed()) return
    publishTerminalFacet('sleep', this.getSleepingSnapshot(), {
      lifecycle: this.opts.lifecycle,
      setOverlays: this.opts.client.setOverlays?.bind(this.opts.client),
      legacySetter: this.opts.client.setSleeping?.bind(this.opts.client),
    })
  }
}
