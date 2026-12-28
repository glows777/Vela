/**
 * Idle Auto-Sleep, Seamless Auto-Wake, Shell Resting, and PTY Headroom sweep
 * orchestrator for local Herdr agent terminals.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  HerdrAttachHandle,
  HerdrAttachOptions,
  HerdrKeysResult,
  HerdrPtyHeadroom,
  HerdrReadResult,
  HerdrRunInput,
  HerdrSleepState,
  HerdrSleepTerminalResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import {
  buildResumedEngineArgv,
  computePtysToFree,
  DEFAULT_AUTO_SLEEP_MINUTES,
  PTY_RECLAIM_MAX_PER_SWEEP,
} from '../../shared/herdr-ops.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
} from '../../shared/projects.ts'
import type { SessionBinding } from './parsers/types.ts'
import {
  type PtyUsageSample,
  readPtyUsage,
  selectReclaimableSleepingTabs,
} from './pty-headroom.ts'
import {
  DEFAULT_REST_STATIC_WAIT_MS,
  findActiveAgentBackgroundWork,
  hasBlockingAgentPrompt,
  isRestingTerminal,
  listProcessTable,
  resolveRestorableShellArgv,
  restShellTerminal,
} from './shell-rest.ts'
import {
  buildRelaunchLabels,
  buildSleepDraftRecord,
  detectResumableEngine,
  isTerminalAutoSleepBlocked,
  loadPersistedSleepRecords,
  quitAgentGracefully,
  resolveSleepProcessRoots,
  resolveSleepSessionRef,
  type StoredSleepRecord,
  savePersistedSleepRecords,
  toPublicSleepState,
  validateSafeLocalPiPath,
  wakeShellInPlace,
} from './sleep-helpers.ts'

export type { StoredSleepRecord }

const MAX_SLEEP_PER_SWEEP = 4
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

type HerdrSleepClient = {
  getSnapshot(): HerdrSnapshot
  get(address: string): Promise<HerdrTerminal>
  kill(address: string): Promise<HerdrTerminal>
  rm(address: string): Promise<void>
  keys(address: string, keys: string[]): Promise<HerdrKeysResult>
  readScreen(address: string): Promise<HerdrReadResult>
  label?(address: string, labels: Record<string, string>): Promise<unknown>
  attach(
    opts: HerdrAttachOptions,
    handlers: { onData: (data: Uint8Array) => void },
  ): Promise<HerdrAttachHandle>
  setSleeping(next: Readonly<Record<string, HerdrSleepState>>): void
  setPtyHeadroom(headroom: HerdrPtyHeadroom | undefined): void
}

export type HerdrSleepServiceOptions = {
  client: HerdrSleepClient
  launchTerminal: (input: HerdrRunInput) => Promise<HerdrTerminal>
  resolveActiveBinding?: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  markTerminalClosed?: (address: string) => void
  isViewed?: (address: string) => boolean
  hasDraftOrTyping?: (address: string) => boolean
  hasQueuedMessages?: (address: string) => boolean
  isOngoing?: (address: string) => boolean
  checkOngoingBeforeSleep?: (address: string) => Promise<boolean>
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

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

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
  private readonly lastActiveMs = new Map<string, number>()
  private readonly sleepBusyUntilMs = new Map<string, number>()
  private readonly missingSinceMs = new Map<string, number>()
  private readonly restCheckedMs = new Map<string, number>()
  private readonly sleepOps = new Map<string, Promise<void>>()
  private readonly wakeOps = new Map<string, Promise<HerdrWakeTerminalResult>>()
  private readonly relaunchAliases = new Map<
    string,
    { target: string; expiresAtMs: number }
  >()

  private sweepTimer: ReturnType<typeof setInterval> | undefined
  private sweeping = false
  private reclaiming = false
  private paused = false
  private disposed = false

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

    const intervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS
    if (intervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        if (!this.disposed && !this.paused) void this.sweep().catch(() => {})
      }, intervalMs)
      this.sweepTimer.unref?.()
    }
  }

  isSleeping(address: string): boolean {
    return this.records.get(address)?.asleep === true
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
    this.lastActiveMs.set(address, this.now())
  }

  setPaused(paused: boolean): void {
    this.paused = paused
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || snapshot.connection !== 'connected') return
    const nowMs = this.now()
    this.pruneExpiredAliases(nowMs)
    const byAddr = new Map<string, HerdrTerminal>()
    for (const t of snapshot.terminals) {
      byAddr.set(t.address, t)
      const observed = Math.max(t.status_ms ?? 0, t.created_ms ?? 0)
      const prev = this.lastActiveMs.get(t.address) ?? 0
      if (t.status?.state === 'working' || t.status?.state === 'blocked') {
        this.lastActiveMs.set(t.address, Math.max(prev, nowMs))
      } else if (observed > prev) {
        this.lastActiveMs.set(t.address, observed)
      }
    }

    let changed = false
    for (const [address, rec] of [...this.records]) {
      const terminal = byAddr.get(address)
      if (!terminal) {
        const since = this.missingSinceMs.get(address) ?? nowMs
        this.missingSinceMs.set(address, since)
        if (nowMs - since >= SLEEP_PRUNE_MISSING_MS) {
          this.records.delete(address)
          this.missingSinceMs.delete(address)
          this.restCheckedMs.delete(address)
          changed = true
        }
        continue
      }
      this.missingSinceMs.delete(address)
      if (
        !rec.asleep ||
        this.sleepOps.has(address) ||
        this.wakeOps.has(address)
      )
        continue
      const nowResting = isRestingTerminal(terminal)
      if (nowResting !== rec.resting) {
        rec.resting = nowResting
        changed = true
      }
      if (
        rec.mode === 'shell-in-place' &&
        terminal.state === 'live' &&
        !nowResting &&
        terminal.foreground &&
        resolveRestorableShellArgv(terminal) === null
      ) {
        this.records.delete(address)
        this.restCheckedMs.delete(address)
        this.lastActiveMs.set(address, nowMs)
        changed = true
      }
    }

    if (changed) {
      this.persist()
      this.publishSleeping()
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

    const candidates: Array<{ terminal: HerdrTerminal; lastActive: number }> =
      []
    for (const terminal of snapshot.terminals) {
      if (terminal.machine !== null || terminal.state !== 'live') continue
      // Project-owned terminals (Main + workers) are governed solely by `ProjectSleepPolicy`.
      if (terminal.labels[PROJECT_LABEL_KEY]?.trim()) continue
      const addr = terminal.address
      if (
        this.records.has(addr) ||
        this.sleepOps.has(addr) ||
        this.wakeOps.has(addr)
      )
        continue
      const busyUntil = this.sleepBusyUntilMs.get(addr)
      if (busyUntil !== undefined && nowMs < busyUntil) continue
      const st = terminal.status?.state
      if (st === 'working' || st === 'blocked' || st === 'error') continue
      if (isTerminalAutoSleepBlocked(addr, snapshot, this.opts)) continue
      if (!detectResumableEngine(terminal)) continue
      const lastActive = Math.max(
        this.lastActiveMs.get(addr) ?? 0,
        terminal.status_ms ?? 0,
        terminal.created_ms ?? 0,
      )
      if (lastActive <= 0 || nowMs - lastActive < idleMs) continue
      candidates.push({ terminal, lastActive })
    }

    candidates.sort((a, b) =>
      a.lastActive !== b.lastActive
        ? a.lastActive - b.lastActive
        : a.terminal.address.localeCompare(b.terminal.address),
    )
    return candidates.slice(0, maxPerSweep).map((item) => item.terminal)
  }

  async sleepTerminal(
    address: string,
    options?: { manual?: boolean },
  ): Promise<HerdrSleepTerminalResult> {
    if (this.disposed) return { slept: false, reason: 'disposed' }
    const existing = this.records.get(address)
    if (existing?.asleep) {
      return { slept: true, state: toPublicSleepState(existing) }
    }
    if (this.sleepOps.has(address) || this.wakeOps.has(address)) {
      return { slept: false, reason: 'busy' }
    }

    const snapshot = this.opts.client.getSnapshot()
    let terminal: HerdrTerminal | undefined
    try {
      terminal = await this.opts.client.get(address)
    } catch {
      terminal = snapshot.terminals.find((t) => t.address === address)
    }
    if (!terminal) return { slept: false, reason: 'not_found' }
    if (terminal.machine !== null) return { slept: false, reason: 'remote' }
    if (terminal.state !== 'live') return { slept: false, reason: 'not_live' }
    if (
      !options?.manual &&
      terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main'
    ) {
      return { slept: false, reason: 'project_main' }
    }
    const st = terminal.status?.state
    if (st === 'working' || st === 'blocked' || st === 'error') {
      return { slept: false, reason: 'busy' }
    }
    if (!options?.manual) {
      if (this.opts.isViewed?.(address))
        return { slept: false, reason: 'viewed' }
      if (
        this.opts.isOngoing?.(address) ||
        snapshot.ongoing?.[address]?.blocksAutoSleep ||
        (await this.opts.checkOngoingBeforeSleep?.(address).catch(() => false))
      ) {
        return { slept: false, reason: 'ongoing_work' }
      }
      if (this.opts.isSnoozeWakeImminent?.(address))
        return { slept: false, reason: 'snooze_imminent' }
    }
    if (
      this.opts.hasQueuedMessages?.(address) ||
      snapshot.queues?.[address]?.items.length
    ) {
      return { slept: false, reason: 'queued_messages' }
    }

    const ref = await resolveSleepSessionRef(
      terminal,
      this.opts.resolveActiveBinding,
      this.opts.client.label?.bind(this.opts.client),
    )
    if (!ref) return { slept: false, reason: 'no_session' }

    try {
      const screen = await this.opts.client.readScreen(address)
      if (hasBlockingAgentPrompt(screen.text)) {
        return { slept: false, reason: 'awaiting_prompt' }
      }
    } catch {
      // Status already confirmed not blocked.
    }

    if (this.platform !== 'win32') {
      const roots = resolveSleepProcessRoots(terminal)
      if (roots.length > 0) {
        const procs = await listProcessTable(this.opts.psRunner)
        if (!procs && !options?.manual) {
          return { slept: false, reason: 'process_check_unavailable' }
        }
        if (
          procs &&
          findActiveAgentBackgroundWork(procs, roots, 30).length > 0
        ) {
          this.sleepBusyUntilMs.set(
            address,
            this.now() + SLEEP_BUSY_COOLDOWN_MS,
          )
          return { slept: false, reason: 'background_work_active' }
        }
      }
    }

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

    let release!: () => void
    const opPromise = new Promise<void>((resolve) => {
      release = resolve
    })
    this.sleepOps.set(address, opPromise)

    try {
      const mode = await quitAgentGracefully({
        client: this.opts.client,
        terminal,
        shellHosted,
        graceMs: this.opts.quitGraceMs ?? DEFAULT_QUIT_GRACE_MS,
        pollMs: this.pollMs,
        sleep: this.sleepFn,
        killProcessGroup: this.opts.killProcessGroup,
      })
      if (!mode) {
        this.records.delete(address)
        return { slept: false, reason: 'quit_timeout' }
      }
      draftRecord.mode = mode
      draftRecord.asleep = true
      draftRecord.sleptAtMs = this.now()
      this.sleepBusyUntilMs.delete(address)
      this.persist()
      this.publishSleeping()
      return { slept: true, state: toPublicSleepState(draftRecord) }
    } catch {
      this.records.delete(address)
      return { slept: false, reason: 'quit_failed' }
    } finally {
      if (this.sleepOps.get(address) === opPromise) {
        this.sleepOps.delete(address)
      }
      release()
    }
  }

  async wakeTerminal(
    address: string,
    options?: { env?: Record<string, string> },
  ): Promise<HerdrWakeTerminalResult> {
    if (this.disposed) return { woken: false, reason: 'disposed' }
    const existingWake = this.wakeOps.get(address)
    if (existingWake) return existingWake

    const task = this.runWake(address, options)
    this.wakeOps.set(address, task)
    try {
      return await task
    } finally {
      if (this.wakeOps.get(address) === task) this.wakeOps.delete(address)
    }
  }

  resolveLiveAlias(address: string): string {
    const nowMs = this.now()
    const visited = new Set<string>([address])
    let current = address
    while (true) {
      const entry = this.relaunchAliases.get(current)
      if (!entry) break
      if (nowMs >= entry.expiresAtMs) {
        this.relaunchAliases.delete(current)
        break
      }
      if (visited.has(entry.target)) break
      visited.add(entry.target)
      current = entry.target
    }
    if (current !== address) {
      const live = this.opts.client
        .getSnapshot()
        .terminals.find((t) => t.address === current)
      if (live && live.state !== 'live') {
        this.relaunchAliases.delete(address)
        return address
      }
    }
    return current
  }

  async ensureAwakeForSend(address: string): Promise<string> {
    const aliased = this.resolveLiveAlias(address)
    if (aliased !== address) {
      this.touchActivity(aliased)
      return aliased
    }
    if (!this.isSleeping(address) && !this.sleepOps.has(address)) {
      this.touchActivity(address)
      return address
    }
    const result = await this.wakeTerminal(address)
    if (!result.woken) {
      throw new Error(
        `Could not wake sleeping terminal ${address}: ${result.reason}`,
      )
    }
    this.touchActivity(result.terminal.address)
    return result.terminal.address
  }

  async reclaimIdleSleepingPtys(
    need: number,
    _reason: string,
  ): Promise<number> {
    if (this.disposed || need <= 0 || this.reclaiming) return 0
    this.reclaiming = true
    try {
      const snapshot = this.opts.client.getSnapshot()
      const picks = selectReclaimableSleepingTabs({
        snapshot,
        sleeping: [...this.records.values()].map((rec) => ({
          address: rec.address,
          sleptAtMs: rec.sleptAtMs,
          lastActiveMs: this.lastActiveMs.get(rec.address) ?? rec.sleptAtMs,
          asleep: rec.asleep,
        })),
        need,
        maxPerSweep: PTY_RECLAIM_MAX_PER_SWEEP,
        isViewed: (addr) => this.opts.isViewed?.(addr) === true,
        hasDraftOrTyping: (addr) =>
          this.opts.hasDraftOrTyping?.(addr) === true ||
          this.opts.hasQueuedMessages?.(addr) === true,
        isBusyOp: (addr) => this.sleepOps.has(addr) || this.wakeOps.has(addr),
      })

      let freed = 0
      for (const addr of picks) {
        try {
          this.opts.markTerminalClosed?.(addr)
          await this.opts.client.kill(addr).catch(() => {})
          await this.opts.client.rm(addr)
          this.records.delete(addr)
          this.restCheckedMs.delete(addr)
          this.missingSinceMs.delete(addr)
          freed += 1
        } catch {
          // Continue reclaiming remaining candidates without overcounting failed removes.
        }
      }
      if (freed > 0) {
        this.persist()
        this.publishSleeping()
      }
      return freed
    } finally {
      this.reclaiming = false
    }
  }

  async sweep(): Promise<{
    slept: number
    rested: number
    reclaimedPtys: number
    headroom: HerdrPtyHeadroom | null
  }> {
    if (this.disposed || this.paused || this.sweeping) {
      return { slept: 0, rested: 0, reclaimedPtys: 0, headroom: null }
    }
    const snapshot = this.opts.client.getSnapshot()
    if (snapshot.connection !== 'connected') {
      return { slept: 0, rested: 0, reclaimedPtys: 0, headroom: null }
    }

    this.sweeping = true
    try {
      let slept = 0
      for (const terminal of this.pickSleepableTerminals(snapshot)) {
        if (this.disposed || this.paused) break
        const res = await this.sleepTerminal(terminal.address)
        if (res.slept) slept += 1
      }

      let rested = 0
      const nowMs = this.now()
      const restIdleMs = this.opts.restIdleMs ?? DEFAULT_REST_IDLE_MS
      const restRecheckMs = this.opts.restRecheckMs ?? DEFAULT_REST_RECHECK_MS
      for (const rec of [...this.records.values()]) {
        if (this.disposed || this.paused || rested >= MAX_REST_PER_SWEEP) break
        if (!rec.asleep || rec.resting || rec.mode !== 'shell-in-place')
          continue
        if (this.sleepOps.has(rec.address) || this.wakeOps.has(rec.address)) {
          continue
        }
        const lastUse = Math.max(
          rec.sleptAtMs,
          this.lastActiveMs.get(rec.address) ?? 0,
        )
        if (nowMs - lastUse < restIdleMs) continue
        const lastCheck = this.restCheckedMs.get(rec.address)
        if (lastCheck !== undefined && nowMs - lastCheck < restRecheckMs) {
          continue
        }
        this.restCheckedMs.set(rec.address, nowMs)
        const outcome = await restShellTerminal(this.opts.client, rec.address, {
          scriptDir: this.stateDir,
          isProtected: (addr) =>
            this.opts.isViewed?.(addr) === true ||
            this.opts.hasDraftOrTyping?.(addr) === true ||
            this.wakeOps.has(addr),
          staticWaitMs:
            this.opts.restStaticWaitMs ?? DEFAULT_REST_STATIC_WAIT_MS,
          pollMs: this.pollMs,
          platform: this.platform,
          psRunner: this.opts.psRunner,
          sleep: this.sleepFn,
        })
        if (outcome.rested) {
          rec.resting = true
          rested += 1
          this.persist()
          this.publishSleeping()
        }
      }

      let reclaimedPtys = 0
      let headroom: HerdrPtyHeadroom | null = null
      const usage = await (this.opts.readPtyUsage ?? readPtyUsage)().catch(
        () => null,
      )
      if (usage) {
        headroom = usage.headroom
        this.opts.client.setPtyHeadroom(headroom)
        const need = computePtysToFree(usage.used, usage.max)
        if (need > 0) {
          reclaimedPtys = await this.reclaimIdleSleepingPtys(
            need,
            `${usage.used} of ${usage.max} ptys in use`,
          )
        }
      }
      return { slept, rested, reclaimedPtys, headroom }
    } finally {
      this.sweeping = false
    }
  }

  forgetTerminal(address: string): void {
    const existed = this.records.delete(address)
    this.lastActiveMs.delete(address)
    this.sleepBusyUntilMs.delete(address)
    this.missingSinceMs.delete(address)
    this.restCheckedMs.delete(address)
    this.relaunchAliases.delete(address)
    for (const [oldAddr, entry] of [...this.relaunchAliases]) {
      if (entry.target === address) this.relaunchAliases.delete(oldAddr)
    }
    if (existed) {
      this.persist()
      this.publishSleeping()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.sweepTimer !== undefined) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = undefined
    }
    this.records.clear()
    this.lastActiveMs.clear()
    this.sleepBusyUntilMs.clear()
    this.missingSinceMs.clear()
    this.restCheckedMs.clear()
    this.sleepOps.clear()
    this.wakeOps.clear()
    this.relaunchAliases.clear()
  }

  private pruneExpiredAliases(nowMs: number): void {
    for (const [oldAddr, entry] of [...this.relaunchAliases]) {
      if (nowMs >= entry.expiresAtMs) this.relaunchAliases.delete(oldAddr)
    }
  }

  private async runWake(
    address: string,
    options?: { env?: Record<string, string> },
  ): Promise<HerdrWakeTerminalResult> {
    const pendingSleep = this.sleepOps.get(address)
    if (pendingSleep) await pendingSleep

    const rec = this.records.get(address)
    if (!rec?.asleep) {
      const targetAddr = this.resolveLiveAlias(address)
      let existing = this.opts.client
        .getSnapshot()
        .terminals.find((t) => t.address === targetAddr)
      if (!existing && targetAddr !== address) {
        existing = await this.opts.client.get(targetAddr).catch(() => undefined)
      }
      return existing && existing.state === 'live'
        ? { woken: true, terminal: existing }
        : { woken: false, reason: 'not_sleeping' }
    }

    const safePiPath =
      rec.agent === 'pi'
        ? validateSafeLocalPiPath(rec.path, this.homeDir)
        : undefined
    const resumeArgv = buildResumedEngineArgv(
      rec.agent,
      rec.sessionId,
      rec.allowedFlags,
      safePiPath,
    )

    let current: HerdrTerminal | undefined
    try {
      current = await this.opts.client.get(address)
    } catch {
      current = this.opts.client
        .getSnapshot()
        .terminals.find((t) => t.address === address)
    }

    if (rec.mode === 'shell-in-place' && current && current.state === 'live') {
      const outcome = await wakeShellInPlace({
        client: this.opts.client,
        address,
        current,
        rec,
        resumeArgv,
        timeoutMs:
          this.opts.wakeReadyTimeoutMs ?? DEFAULT_WAKE_READY_TIMEOUT_MS,
        pollMs: this.pollMs,
        sleep: this.sleepFn,
      })
      if (!outcome.woken) return outcome
      this.records.delete(address)
      this.restCheckedMs.delete(address)
      this.lastActiveMs.set(address, this.now())
      this.persist()
      this.publishSleeping()
      return outcome
    }

    const labels = buildRelaunchLabels(rec, safePiPath)
    const injectHostContext = this.opts.getInjectHostContext?.()
    const spawned = await this.opts.launchTerminal({
      argv: resumeArgv,
      keep: true,
      labels,
      ...(rec.cwd ? { cwd: rec.cwd } : {}),
      ...(rec.spaceId ? { spaceId: rec.spaceId } : {}),
      ...(options?.env ? { env: options.env } : {}),
      ...(injectHostContext !== undefined ? { injectHostContext } : {}),
    })

    this.records.delete(address)
    this.restCheckedMs.delete(address)
    this.lastActiveMs.set(spawned.address, this.now())
    if (spawned.address !== address) {
      this.relaunchAliases.set(address, {
        target: spawned.address,
        expiresAtMs: this.now() + RELAUNCH_ALIAS_TTL_MS,
      })
      this.opts.onRelaunched?.(address, spawned.address)
      if (current && current.state !== 'live') {
        this.opts.markTerminalClosed?.(address)
        await this.opts.client.rm(address).catch(() => {})
      }
    }
    this.persist()
    this.publishSleeping()
    return { woken: true, terminal: spawned }
  }

  private persist(): void {
    savePersistedSleepRecords(this.persistPath, this.records.values())
  }

  private publishSleeping(): void {
    if (this.disposed) return
    this.opts.client.setSleeping(this.getSleepingSnapshot())
  }
}
