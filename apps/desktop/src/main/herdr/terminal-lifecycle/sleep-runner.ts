/**
 * Shared sleep/wake execution runner, activity ledger, in-flight coalescing,
 * periodic sweep scheduling, and pre-sleep guard evaluation shared by both
 * `HerdrSleepService` and `ProjectSleepPolicy`.
 */

import type {
  HerdrKeysResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../../../shared/herdr.ts'
import { buildResumedEngineArgv } from '../../../shared/herdr-ops.ts'
import {
  isRestingTerminal,
  posixShellQuote,
  resolveRestorableShellArgv,
  type ShellRestClient,
  wakeRestingShell,
} from '../shell-rest.ts'
import { buildNonResizingAttachOptions } from '../submit-guard.ts'
import type { ManagedTrustPolicy } from '../worktree-trust.ts'
import {
  buildRelaunchLabels,
  type StoredSleepRecord,
  validateSafeLocalPiPath,
} from './sleep-records.ts'
import type { ManagedTerminalSpawnFn } from './types.ts'

export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Shared per-terminal activity timestamp ledger used by both `HerdrSleepService`
 * and `ProjectSleepPolicy` so idle computation never drifts between runtimes.
 */
export class SleepActivityLedger {
  private readonly lastActiveMs = new Map<string, number>()

  touch(address: string, atMs: number): void {
    this.lastActiveMs.set(address, atMs)
  }

  get(address: string): number {
    return this.lastActiveMs.get(address) ?? 0
  }

  getReadonlyMap(): ReadonlyMap<string, number> {
    return this.lastActiveMs
  }

  forget(address: string): void {
    this.lastActiveMs.delete(address)
  }

  clear(): void {
    this.lastActiveMs.clear()
  }

  observeSnapshot(
    snapshot: HerdrSnapshot,
    nowMs: number,
    options?: {
      filter?: (terminal: HerdrTerminal) => boolean
      includeOngoingAsActive?: boolean
    },
  ): Map<string, HerdrTerminal> {
    const byAddr = new Map<string, HerdrTerminal>()
    for (const t of snapshot.terminals) {
      byAddr.set(t.address, t)
      if (options?.filter && !options.filter(t)) continue
      const observed = Math.max(t.status_ms ?? 0, t.created_ms ?? 0)
      const prev = this.lastActiveMs.get(t.address) ?? 0
      const active =
        t.status?.state === 'working' ||
        t.status?.state === 'blocked' ||
        (snapshot.activeSubagents?.[t.address]?.count ?? 0) > 0 ||
        (options?.includeOngoingAsActive === true &&
          (t.status?.state === 'error' ||
            snapshot.ongoing?.[t.address]?.blocksAutoSleep === true))
      if (active) {
        this.lastActiveMs.set(t.address, Math.max(prev, nowMs))
      } else if (observed > prev) {
        this.lastActiveMs.set(t.address, observed)
      }
    }
    return byAddr
  }
}

/** Coalesces concurrent keyed async operations (wakes, sleeps) with leak-free cleanup. */
export class CoalescedOpTracker<T> {
  private readonly ops = new Map<string, Promise<T>>()

  has(key: string): boolean {
    return this.ops.has(key)
  }

  get(key: string): Promise<T> | undefined {
    return this.ops.get(key)
  }

  run(key: string, factory: () => Promise<T>): Promise<T> {
    const existing = this.ops.get(key)
    if (existing) return existing
    const task = factory().finally(() => {
      if (this.ops.get(key) === task) this.ops.delete(key)
    })
    this.ops.set(key, task)
    return task
  }

  clear(): void {
    this.ops.clear()
  }
}

/** Shared interval sweep lifecycle with pause, dispose, and re-entrancy protection. */
export class PeriodicSweepController {
  private timer: ReturnType<typeof setInterval> | undefined
  private running = false
  private paused = false
  private disposed = false

  isPaused(): boolean {
    return this.paused
  }

  isDisposed(): boolean {
    return this.disposed
  }

  setPaused(paused: boolean): void {
    this.paused = paused
  }

  start(intervalMs: number, onTick: () => Promise<unknown>): void {
    if (this.disposed || this.timer !== undefined || intervalMs <= 0) return
    this.timer = setInterval(() => {
      if (!this.disposed && !this.paused) void onTick().catch(() => {})
    }, intervalMs)
    this.timer.unref?.()
  }

  async runExclusive<T>(fallback: T, work: () => Promise<T>): Promise<T> {
    if (this.disposed || this.paused || this.running) return fallback
    this.running = true
    try {
      return await work()
    } finally {
      this.running = false
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }
}

export function resolveSleepProcessRoots(terminal: HerdrTerminal): number[] {
  const fgPid = terminal.foreground?.pid
  if (fgPid && terminal.pid && fgPid !== terminal.pid) return [fgPid]
  return [fgPid, terminal.pid].filter(
    (pid): pid is number => typeof pid === 'number' && pid > 0,
  )
}

export function isTerminalAutoSleepBlocked(
  addr: string,
  snapshot: HerdrSnapshot,
  guards: {
    isViewed?: (address: string) => boolean
    hasDraftOrTyping?: (address: string) => boolean
    hasQueuedMessages?: (address: string) => boolean
    isOngoing?: (address: string) => boolean
    hasActiveSubagents?: (address: string) => boolean
    isSnoozeWakeImminent?: (address: string) => boolean
  },
): boolean {
  return Boolean(
    snapshot.disconnected?.[addr] ||
      guards.isViewed?.(addr) ||
      guards.hasDraftOrTyping?.(addr) ||
      guards.hasQueuedMessages?.(addr) ||
      guards.isOngoing?.(addr) ||
      snapshot.ongoing?.[addr]?.blocksAutoSleep ||
      guards.hasActiveSubagents?.(addr) ||
      (snapshot.activeSubagents?.[addr]?.count ?? 0) > 0 ||
      guards.isSnoozeWakeImminent?.(addr) ||
      snapshot.queues?.[addr]?.items.length,
  )
}

/**
 * Shared non-manual auto-sleep guard checking ongoing `/goal`/`/loop` work and
 * active background subagents/teammates (both snapshot and fresh disk check).
 */
async function checkAutoSleepGuardReason(input: {
  address: string
  snapshot: Pick<HerdrSnapshot, 'ongoing' | 'activeSubagents'>
  isOngoing?: (address: string) => boolean
  checkOngoingBeforeSleep?: (address: string) => Promise<boolean>
  hasActiveSubagents?: (address: string) => boolean
  checkActiveSubagentsBeforeSleep?: (address: string) => Promise<boolean>
}): Promise<'ongoing_work' | 'active_subagents' | null> {
  const { address, snapshot } = input
  if (
    input.isOngoing?.(address) ||
    snapshot.ongoing?.[address]?.blocksAutoSleep ||
    (await input.checkOngoingBeforeSleep?.(address).catch(() => false))
  ) {
    return 'ongoing_work'
  }
  if (
    input.hasActiveSubagents?.(address) ||
    (snapshot.activeSubagents?.[address]?.count ?? 0) > 0 ||
    (await input.checkActiveSubagentsBeforeSleep?.(address).catch(() => false))
  ) {
    return 'active_subagents'
  }
  return null
}

/**
 * Shared pre-sleep safety gate shared by `HerdrSleepService` and
 * `ProjectSleepPolicy`: checks live busy state, viewed tab, ongoing work,
 * active subagents, snooze wake imminence, and pending message queues.
 */
export async function evaluateSleepPreconditions(input: {
  address: string
  terminal: HerdrTerminal | null | undefined
  snapshot: HerdrSnapshot
  manual?: boolean
  isViewed?: (address: string) => boolean
  hasQueuedMessages?: (address: string) => boolean
  isOngoing?: (address: string) => boolean
  checkOngoingBeforeSleep?: (address: string) => Promise<boolean>
  hasActiveSubagents?: (address: string) => boolean
  checkActiveSubagentsBeforeSleep?: (address: string) => Promise<boolean>
  isSnoozeWakeImminent?: (address: string) => boolean
}): Promise<string | null> {
  const { address, terminal, snapshot } = input
  const st = terminal?.state === 'live' ? terminal.status?.state : undefined
  if (st === 'working' || st === 'blocked' || st === 'error') {
    return 'busy'
  }
  if (!input.manual) {
    if (input.isViewed?.(address)) return 'viewed'
    const guardReason = await checkAutoSleepGuardReason({
      address,
      snapshot,
      isOngoing: input.isOngoing,
      checkOngoingBeforeSleep: input.checkOngoingBeforeSleep,
      hasActiveSubagents: input.hasActiveSubagents,
      checkActiveSubagentsBeforeSleep: input.checkActiveSubagentsBeforeSleep,
    })
    if (guardReason) return guardReason
    if (input.isSnoozeWakeImminent?.(address)) return 'snooze_imminent'
  }
  if (
    input.hasQueuedMessages?.(address) ||
    snapshot.queues?.[address]?.items.length
  ) {
    return 'queued_messages'
  }
  return null
}

function signalProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
  override?: (pid: number, signal: NodeJS.Signals) => void,
): void {
  if (override) {
    override(pid, signal)
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // Process already exited.
    }
  }
}

export async function quitAgentGracefully(input: {
  client: {
    get(address: string): Promise<HerdrTerminal>
    kill(address: string): Promise<HerdrTerminal>
    keys(address: string, keys: string[]): Promise<HerdrKeysResult>
  }
  terminal: HerdrTerminal
  shellHosted: boolean
  graceMs: number
  pollMs: number
  sleep: (ms: number) => Promise<void>
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
}): Promise<'shell-in-place' | 'relaunch-tab' | null> {
  const { client, terminal, shellHosted, graceMs, pollMs, sleep } = input
  const address = terminal.address

  const checkExited = async (): Promise<
    'shell-in-place' | 'relaunch-tab' | null
  > => {
    try {
      const now = await client.get(address)
      if (now.state !== 'live') return 'relaunch-tab'
      if (
        resolveRestorableShellArgv(now) !== null &&
        (now.pid === null ||
          now.foreground?.pid === undefined ||
          now.foreground.pid === now.pid)
      ) {
        return 'shell-in-place'
      }
      return null
    } catch {
      return null
    }
  }

  const waitExited = async (
    windowMs: number,
  ): Promise<'shell-in-place' | 'relaunch-tab' | null> => {
    for (let waited = 0; waited < windowMs; waited += pollMs) {
      const res = await checkExited()
      if (res) return res
      await sleep(pollMs)
    }
    return checkExited()
  }

  const sendKey = (key: string) => client.keys(address, [key]).catch(() => {})

  await sendKey('esc')
  await sleep(Math.min(300, pollMs * 2))
  await sendKey('ctrl+c')
  await sleep(Math.min(200, pollMs))
  await sendKey('ctrl+c')
  const first = await waitExited(Math.floor(graceMs / 2))
  if (first) return first

  await sendKey('ctrl+c')
  await sleep(Math.min(200, pollMs))
  await sendKey('ctrl+c')
  const second = await waitExited(Math.floor(graceMs / 2))
  if (second) return second

  const fgPid = terminal.foreground?.pid
  if (shellHosted && fgPid && fgPid !== terminal.pid) {
    signalProcessGroup(fgPid, 'SIGTERM', input.killProcessGroup)
    const afterTerm = await waitExited(Math.max(500, Math.floor(graceMs / 2)))
    if (afterTerm) return afterTerm
    signalProcessGroup(fgPid, 'SIGKILL', input.killProcessGroup)
    return waitExited(Math.max(500, Math.floor(graceMs / 2)))
  }

  await client.kill(address).catch(() => {})
  return waitExited(Math.max(500, Math.floor(graceMs / 2)))
}

async function wakeShellInPlace(input: {
  client: ShellRestClient
  address: string
  current: HerdrTerminal
  rec: StoredSleepRecord
  resumeArgv: readonly string[]
  timeoutMs: number
  pollMs: number
  sleep: (ms: number) => Promise<void>
}): Promise<HerdrWakeTerminalResult> {
  const { client, address, rec, resumeArgv, timeoutMs, pollMs, sleep } = input
  let current = input.current

  if (isRestingTerminal(current)) {
    const shellWake = await wakeRestingShell(client, address, {
      pollMs,
      sleep,
    })
    if (shellWake.wasResting && !shellWake.restored) {
      return {
        woken: false,
        reason: shellWake.reason ?? 'shell_wake_failed',
      }
    }
    rec.resting = false
    current = await client.get(address)
  }

  const handle = await client.attach(
    buildNonResizingAttachOptions(address, current),
    { onData: () => {} },
  )
  try {
    if (
      rec.cwd &&
      current.foreground?.cwd &&
      current.foreground.cwd !== rec.cwd
    ) {
      handle.write(
        ` cd -- ${posixShellQuote(rec.cwd)}\r`,
        handle.automaticInput,
      )
      await sleep(Math.min(150, pollMs))
    }
    handle.write(
      ` ${resumeArgv.map(posixShellQuote).join(' ')}\r`,
      handle.automaticInput,
    )
  } finally {
    await handle.close()
  }

  let wokenTerminal = current
  let resumed = false
  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    await sleep(pollMs)
    try {
      const polled = await client.get(address)
      wokenTerminal = polled
      if (
        polled.state === 'live' &&
        !isRestingTerminal(polled) &&
        resolveRestorableShellArgv(polled) === null
      ) {
        resumed = true
        break
      }
    } catch {
      // Continue until timeout.
    }
  }

  if (!resumed) {
    return { woken: false, reason: 'wake_timeout' }
  }
  return { woken: true, terminal: wokenTerminal }
}

export async function restEligibleSleepingShells(params: {
  records: Iterable<StoredSleepRecord>
  lastActiveMs: ReadonlyMap<string, number>
  restCheckedMs: Map<string, number>
  nowMs: number
  restIdleMs: number
  restRecheckMs: number
  maxPerSweep: number
  shouldStop: () => boolean
  isBusy: (address: string) => boolean
  isProtected: (address: string) => boolean
  restTerminal: (
    address: string,
    isProtected: (addr: string) => boolean,
  ) => Promise<{ rested: boolean }>
  onRested: (rec: StoredSleepRecord) => void
}): Promise<number> {
  let rested = 0
  for (const rec of [...params.records]) {
    if (params.shouldStop() || rested >= params.maxPerSweep) break
    if (!rec.asleep || rec.resting || rec.mode !== 'shell-in-place') continue
    if (params.isBusy(rec.address)) continue
    const lastUse = Math.max(
      rec.sleptAtMs,
      params.lastActiveMs.get(rec.address) ?? 0,
    )
    if (params.nowMs - lastUse < params.restIdleMs) continue
    const lastCheck = params.restCheckedMs.get(rec.address)
    if (
      lastCheck !== undefined &&
      params.nowMs - lastCheck < params.restRecheckMs
    ) {
      continue
    }
    params.restCheckedMs.set(rec.address, params.nowMs)
    const outcome = await params.restTerminal(rec.address, params.isProtected)
    if (outcome.rested) {
      rec.resting = true
      rested += 1
      params.onRested(rec)
    }
  }
  return rested
}

export async function reclaimSelectedSleepingTabs(params: {
  picks: readonly string[]
  markTerminalClosed?: (address: string) => void
  kill: (address: string) => Promise<unknown>
  rm: (address: string) => Promise<unknown>
  onReclaimed: (address: string) => void
}): Promise<number> {
  let freed = 0
  for (const addr of params.picks) {
    try {
      params.markTerminalClosed?.(addr)
      await params.kill(addr).catch(() => {})
      await params.rm(addr)
      params.onReclaimed(addr)
      freed += 1
    } catch {
      // Continue reclaiming remaining candidates without overcounting failed removes.
    }
  }
  return freed
}

export async function executeSleepingRecordWake(params: {
  address: string
  rec: StoredSleepRecord
  homeDir: string
  pollMs: number
  wakeReadyTimeoutMs: number
  injectHostContext?: boolean
  env?: Record<string, string>
  labels?: Record<string, string>
  managedTrustPolicy?: ManagedTrustPolicy
  transformResumeArgv?: (
    argv: readonly string[],
    agent: StoredSleepRecord['agent'],
  ) => string[]
  sleep: (ms: number) => Promise<void>
  client: ShellRestClient & {
    getSnapshot(): HerdrSnapshot
    rm(address: string): Promise<void>
  }
  launchTerminal: ManagedTerminalSpawnFn
  prepareShellWakeArgv?: (
    rec: StoredSleepRecord,
    resumeArgv: readonly string[],
    managedTrustPolicy?: ManagedTrustPolicy,
  ) => Promise<string[]>
  markTerminalClosed?: (address: string) => void
}): Promise<
  | { woken: true; terminal: HerdrTerminal; relaunchedFrom?: string }
  | { woken: false; reason: string }
> {
  const { address, rec } = params
  const safePiPath =
    rec.agent === 'pi'
      ? validateSafeLocalPiPath(rec.path, params.homeDir)
      : undefined
  const rawResumeArgv = buildResumedEngineArgv(
    rec.agent,
    rec.sessionId,
    rec.allowedFlags,
    safePiPath,
  )
  const resumeArgv = params.transformResumeArgv
    ? params.transformResumeArgv(rawResumeArgv, rec.agent)
    : rawResumeArgv
  const current =
    (await params.client.get(address).catch(() => undefined)) ??
    params.client.getSnapshot().terminals.find((t) => t.address === address)
  if (rec.mode === 'shell-in-place' && current?.state === 'live') {
    const effectiveResumeArgv = params.prepareShellWakeArgv
      ? await params
          .prepareShellWakeArgv(rec, resumeArgv, params.managedTrustPolicy)
          .catch(() => resumeArgv)
      : resumeArgv
    const outcome = await wakeShellInPlace({
      client: params.client,
      address,
      current,
      rec,
      resumeArgv: effectiveResumeArgv,
      timeoutMs: params.wakeReadyTimeoutMs,
      pollMs: params.pollMs,
      sleep: params.sleep,
    })
    return outcome.woken ? { woken: true, terminal: outcome.terminal } : outcome
  }
  const labels = {
    ...buildRelaunchLabels(rec, safePiPath),
    ...params.labels,
  }
  const spawned = await params.launchTerminal(
    {
      argv: resumeArgv,
      keep: true,
      labels,
      ...(rec.cwd ? { cwd: rec.cwd } : {}),
      ...(rec.spaceId ? { spaceId: rec.spaceId } : {}),
      ...(params.env ? { env: params.env } : {}),
      ...(params.injectHostContext !== undefined
        ? { injectHostContext: params.injectHostContext }
        : {}),
    },
    params.managedTrustPolicy
      ? { managedTrustPolicy: params.managedTrustPolicy }
      : undefined,
  )
  if (spawned.address !== address && current && current.state !== 'live') {
    params.markTerminalClosed?.(address)
    await params.client.rm(address).catch(() => {})
  }
  return {
    woken: true,
    terminal: spawned,
    ...(spawned.address !== address ? { relaunchedFrom: address } : {}),
  }
}
