/**
 * Shared sleep/wake execution helpers (snapshot reconciliation, idle candidate
 * selection, prompt/process safety checks, PTY headroom reclamation, non-sleeping
 * wake resolution, and uniform sleep-backend adaptation) shared by
 * `HerdrSleepService` and `ProjectSleepPolicy`.
 */

import type {
  HerdrPtyHeadroom,
  HerdrRunInput,
  HerdrSleepTerminalResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrWakeTerminalResult,
} from '../../../shared/herdr.ts'
import {
  computePtysToFree,
  PTY_RECLAIM_MAX_PER_SWEEP,
} from '../../../shared/herdr-ops.ts'
import type { ResumableEngineId } from '../../../shared/herdr-resume.ts'
import {
  type PtyUsageSample,
  readPtyUsage,
  selectReclaimableSleepingTabs,
} from '../pty-headroom.ts'
import {
  findActiveAgentBackgroundWork,
  hasBlockingAgentPrompt,
  isRestingTerminal,
  listProcessTable,
  resolveRestorableShellArgv,
} from '../shell-rest.ts'
import {
  type HerdrSleepClient,
  type StoredSleepRecord,
  toPublicSleepState,
} from './sleep-records.ts'
import {
  quitAgentGracefully,
  reclaimSelectedSleepingTabs,
  resolveSleepProcessRoots,
  type SleepActivityLedger,
} from './sleep-runner.ts'
import type {
  ManagedTerminalLifecycle,
  ManagedTerminalWakeOptions,
} from './types.ts'

export type UniformSleepBackend = {
  isSleeping(address: string): boolean
  sleepTerminal(
    address: string,
    options?: { manual?: boolean },
  ): Promise<HerdrSleepTerminalResult>
  wakeTerminal(
    address: string,
    options?: ManagedTerminalWakeOptions,
  ): Promise<HerdrWakeTerminalResult>
  ensureAwakeForSend?(address: string): Promise<string>
  touchActivity?(address: string): void
  forgetTerminal?(address: string): void
}

/** Normalizes either `ManagedTerminalLifecycle` or a legacy sleep service adapter. */
export function normalizeSleepBackend(
  lifecycle: ManagedTerminalLifecycle | null | undefined,
  sleepService: UniformSleepBackend | null | undefined,
): UniformSleepBackend | null {
  if (lifecycle) {
    return {
      isSleeping: (address) => lifecycle.isSleeping(address),
      sleepTerminal: (address, opts) => lifecycle.sleep(address, opts),
      wakeTerminal: (address, opts) => lifecycle.wake(address, opts),
      ensureAwakeForSend: (address) => lifecycle.ensureAwakeForSend(address),
      touchActivity: (address) => lifecycle.touchActivity(address),
      forgetTerminal: (address) => lifecycle.forgetTerminal(address),
    }
  }
  return sleepService ?? null
}

/**
 * Selects up to `maxPerSweep` idle candidates sorted oldest-activity-first
 * (breaking ties deterministically by terminal address).
 */
export function selectOldestIdleCandidates<T>(params: {
  items: Iterable<T>
  nowMs: number
  idleMs: number
  maxPerSweep: number
  getCandidate: (item: T) => { address: string; lastActive: number } | null
}): T[] {
  if (params.idleMs < 0 || params.maxPerSweep <= 0) return []
  const candidates: Array<{ item: T; address: string; lastActive: number }> = []
  for (const item of params.items) {
    const info = params.getCandidate(item)
    if (!info || info.lastActive <= 0) continue
    if (params.nowMs - info.lastActive < params.idleMs) continue
    candidates.push({
      item,
      address: info.address,
      lastActive: info.lastActive,
    })
  }
  candidates.sort((a, b) =>
    a.lastActive !== b.lastActive
      ? a.lastActive - b.lastActive
      : a.address.localeCompare(b.address),
  )
  return candidates.slice(0, params.maxPerSweep).map((c) => c.item)
}

/**
 * Reconciles persisted sleeping records against a fresh snapshot: prunes
 * terminals missing beyond `pruneMissingMs`, syncs shell resting state, and
 * clears `shell-in-place` records when a user manually restarted an agent.
 */
export function reconcileSleepingRecordsWithSnapshot(params: {
  records: Map<string, StoredSleepRecord>
  byAddr: ReadonlyMap<string, HerdrTerminal>
  missingSinceMs: Map<string, number>
  restCheckedMs: Map<string, number>
  activity: SleepActivityLedger
  nowMs: number
  pruneMissingMs: number
  isBusy: (address: string) => boolean
}): boolean {
  const {
    records,
    byAddr,
    missingSinceMs,
    restCheckedMs,
    activity,
    nowMs,
    pruneMissingMs,
    isBusy,
  } = params
  let changed = false
  for (const [address, rec] of [...records]) {
    const terminal = byAddr.get(address)
    if (!terminal) {
      const since = missingSinceMs.get(address) ?? nowMs
      missingSinceMs.set(address, since)
      if (nowMs - since >= pruneMissingMs) {
        records.delete(address)
        missingSinceMs.delete(address)
        restCheckedMs.delete(address)
        changed = true
      }
      continue
    }
    missingSinceMs.delete(address)
    if (!rec.asleep || isBusy(address)) continue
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
      records.delete(address)
      restCheckedMs.delete(address)
      activity.touch(address, nowMs)
      changed = true
    }
  }
  return changed
}

/**
 * Verifies screen prompt & POSIX background process safety immediately before
 * sending quit signals to an idle local agent terminal.
 */
export async function checkSleepScreenAndBackgroundWork(params: {
  client: Pick<HerdrSleepClient, 'readScreen'>
  address: string
  terminal: HerdrTerminal
  platform: NodeJS.Platform
  manual?: boolean
  psRunner?: () => Promise<string>
  onBackgroundWorkBusy: () => void
}): Promise<string | null> {
  try {
    const screen = await params.client.readScreen(params.address)
    if (hasBlockingAgentPrompt(screen.text)) return 'awaiting_prompt'
  } catch {
    // Status already confirmed not blocked.
  }

  if (params.platform !== 'win32') {
    const roots = resolveSleepProcessRoots(params.terminal)
    if (roots.length > 0) {
      const procs = await listProcessTable(params.psRunner)
      if (!procs && !params.manual) return 'process_check_unavailable'
      if (procs && findActiveAgentBackgroundWork(procs, roots, 30).length > 0) {
        params.onBackgroundWorkBusy()
        return 'background_work_active'
      }
    }
  }
  return null
}

/** Resolves a wake call against a terminal that is not (or no longer) recorded as sleeping. */
export async function resolveNonSleepingWakeTarget(params: {
  address: string
  resolvedAlias: string
  client: Pick<HerdrSleepClient, 'getSnapshot' | 'get'>
}): Promise<HerdrWakeTerminalResult> {
  const snap = params.client.getSnapshot().terminals
  const existing =
    snap.find((t) => t.address === params.resolvedAlias) ??
    (params.resolvedAlias !== params.address
      ? await params.client.get(params.resolvedAlias).catch(() => undefined)
      : undefined)
  return existing?.state === 'live'
    ? { woken: true, terminal: existing }
    : { woken: false, reason: 'not_sleeping' }
}

/** Executes either sleep-service PTY hibernation or 0-PTY reclamation for a terminal. */
export async function executeBackendOrZeroPtySleep(params: {
  address: string
  terminal: HerdrTerminal | null
  isRemote: boolean
  backend: UniformSleepBackend | null
  manualBackendSleep: boolean
  reclaimZeroPty: boolean
  reclaimTerminal: () => Promise<string | null>
}): Promise<
  | { ok: true; mode: 'sleep_service' | 'zero_pty' }
  | { ok: false; reason: string }
> {
  const { terminal, isRemote, backend } = params
  if (terminal?.state === 'live' && !isRemote && backend) {
    const res = await backend.sleepTerminal(params.address, {
      manual: params.manualBackendSleep,
    })
    return res.slept
      ? { ok: true, mode: 'sleep_service' }
      : { ok: false, reason: res.reason }
  }
  if (terminal?.state === 'live' && !params.reclaimZeroPty) {
    return { ok: false, reason: 'sleep_service_unavailable' }
  }
  if (terminal && params.reclaimZeroPty) {
    const reclaimErr = await params.reclaimTerminal()
    if (reclaimErr) return { ok: false, reason: reclaimErr }
  }
  return { ok: true, mode: 'zero_pty' }
}

/** Selects and reclaims the oldest eligible sleeping PTYs up to `need`. */
export async function reclaimSleepingTabsWithHeadroom(params: {
  snapshot: HerdrSnapshot
  records: Iterable<StoredSleepRecord>
  activity: SleepActivityLedger
  need: number
  isViewed: (address: string) => boolean
  hasDraftOrTyping: (address: string) => boolean
  isBusyOp: (address: string) => boolean
  markTerminalClosed?: (address: string) => void
  kill: (address: string) => Promise<unknown>
  rm: (address: string) => Promise<unknown>
  onReclaimed: (address: string) => void
}): Promise<number> {
  const picks = selectReclaimableSleepingTabs({
    snapshot: params.snapshot,
    sleeping: [...params.records].map((rec) => ({
      address: rec.address,
      sleptAtMs: rec.sleptAtMs,
      lastActiveMs: params.activity.get(rec.address) || rec.sleptAtMs,
      asleep: rec.asleep,
    })),
    need: params.need,
    maxPerSweep: PTY_RECLAIM_MAX_PER_SWEEP,
    isViewed: params.isViewed,
    hasDraftOrTyping: params.hasDraftOrTyping,
    isBusyOp: params.isBusyOp,
  })
  return await reclaimSelectedSleepingTabs({
    picks,
    markTerminalClosed: params.markTerminalClosed,
    kill: params.kill,
    rm: params.rm,
    onReclaimed: params.onReclaimed,
  })
}

/** Reads host PTY headroom, publishes it to Herdr, and reclaims idle tabs if needed. */
export async function runPtyHeadroomReclaimSweep(params: {
  readPtyUsage?: () => Promise<PtyUsageSample | null>
  setPtyHeadroom: (headroom: HerdrPtyHeadroom) => void
  reclaim: (need: number, reason: string) => Promise<number>
}): Promise<{ reclaimedPtys: number; headroom: HerdrPtyHeadroom | null }> {
  const usage = await (params.readPtyUsage ?? readPtyUsage)().catch(() => null)
  if (!usage) return { reclaimedPtys: 0, headroom: null }
  params.setPtyHeadroom(usage.headroom)
  const need = computePtysToFree(usage.used, usage.max)
  const reclaimedPtys =
    need > 0
      ? await params.reclaim(need, `${usage.used} of ${usage.max} ptys in use`)
      : 0
  return { reclaimedPtys, headroom: usage.headroom }
}

/** Runs graceful agent quit and commits or rolls back the draft sleep record. */
export async function executeLocalAgentQuitAndCommit(params: {
  client: Pick<HerdrSleepClient, 'get' | 'kill' | 'keys'>
  terminal: HerdrTerminal
  draftRecord: StoredSleepRecord
  shellHosted: boolean
  graceMs: number
  pollMs: number
  sleep: (ms: number) => Promise<void>
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void
  now: () => number
  onCommitted: () => void
  onAborted: () => void
}): Promise<HerdrSleepTerminalResult> {
  try {
    const mode = await quitAgentGracefully({
      client: params.client,
      terminal: params.terminal,
      shellHosted: params.shellHosted,
      graceMs: params.graceMs,
      pollMs: params.pollMs,
      sleep: params.sleep,
      killProcessGroup: params.killProcessGroup,
    })
    if (!mode) {
      params.onAborted()
      return { slept: false, reason: 'quit_timeout' }
    }
    params.draftRecord.mode = mode
    params.draftRecord.asleep = true
    params.draftRecord.sleptAtMs = params.now()
    params.onCommitted()
    return { slept: true, state: toPublicSleepState(params.draftRecord) }
  } catch {
    params.onAborted()
    return { slept: false, reason: 'quit_failed' }
  }
}

/** Revokes stale credentials, runs `action`, and rolls back on failure or error. */
export async function runWithRollback<T>(params: {
  rollback: () => void
  action: () => Promise<T>
  shouldRollbackResult?: (result: T) => boolean
}): Promise<T> {
  params.rollback()
  try {
    const result = await params.action()
    if (params.shouldRollbackResult?.(result)) params.rollback()
    return result
  } catch (error) {
    params.rollback()
    throw error
  }
}

/**
 * Wakes a sleeping terminal through `backend`, refreshing env + optional resume
 * argv transform with automatic credential rollback on failure and best-effort
 * post-wake relabeling.
 */
export async function wakeSleepingTerminalWithEnv<TBundle>(params: {
  address: string
  backend: UniformSleepBackend
  rollback: () => void
  labels?: Record<string, string>
  prepareEnv: () => Promise<{
    env: Record<string, string>
    bundle: TBundle | null
  }>
  attachBundleToArgv?: (
    argv: readonly string[],
    agent: ResumableEngineId,
    bundle: TBundle,
  ) => string[]
  afterWake?: (terminal: HerdrTerminal) => Promise<HerdrTerminal>
}): Promise<HerdrWakeTerminalResult> {
  const wakeRes = await runWithRollback({
    rollback: params.rollback,
    shouldRollbackResult: (res) => !res.woken,
    action: async () => {
      const { env, bundle } = await params.prepareEnv()
      const wakeOpts: ManagedTerminalWakeOptions = {
        env,
        ...(params.labels ? { labels: params.labels } : {}),
        ...(bundle && params.attachBundleToArgv
          ? {
              transformResumeArgv: (
                argv: readonly string[],
                agent: ResumableEngineId,
              ) => params.attachBundleToArgv!(argv, agent, bundle),
            }
          : {}),
      }
      return await params.backend.wakeTerminal(params.address, wakeOpts)
    },
  })
  if (!wakeRes.woken) return wakeRes
  const terminal = params.afterWake
    ? await params.afterWake(wakeRes.terminal)
    : wakeRes.terminal
  return { woken: true, terminal }
}

/** Runs a bounded sequential sweep over idle targets, partitioning successes and skips. */
export async function runBoundedSleepSweep<
  TItem,
  TOutcome extends { slept: boolean },
>(params: {
  items: Iterable<TItem>
  maxSleep: number
  shouldStop: () => boolean
  attempt: (item: TItem) => Promise<TOutcome>
}): Promise<{
  slept: Extract<TOutcome, { slept: true }>[]
  skipped: Array<{ item: TItem; outcome: Extract<TOutcome, { slept: false }> }>
}> {
  const slept: Extract<TOutcome, { slept: true }>[] = []
  const skipped: Array<{
    item: TItem
    outcome: Extract<TOutcome, { slept: false }>
  }> = []
  for (const item of params.items) {
    if (params.shouldStop() || slept.length >= params.maxSleep) break
    const outcome = await params.attempt(item)
    if (outcome.slept) {
      slept.push(outcome as Extract<TOutcome, { slept: true }>)
    } else {
      skipped.push({
        item,
        outcome: outcome as Extract<TOutcome, { slept: false }>,
      })
    }
  }
  return { slept, skipped }
}

/** Runs a delegated wake (when present and not `shell-in-place`) or falls back to local wake. */
export async function runDelegatedOrLocalWake(params: {
  address: string
  pendingSleep: Promise<unknown> | undefined
  isShellInPlace: () => boolean
  delegate: (address: string) => Promise<HerdrWakeTerminalResult | null>
  onDelegatedWoken: (address: string) => void
  runLocalWake: () => Promise<HerdrWakeTerminalResult>
}): Promise<HerdrWakeTerminalResult> {
  if (params.pendingSleep) await params.pendingSleep
  if (params.isShellInPlace()) return await params.runLocalWake()
  const delegated = await params.delegate(params.address)
  if (delegated !== null) {
    if (delegated.woken) params.onDelegatedWoken(delegated.terminal.address)
    return delegated
  }
  return await params.runLocalWake()
}

/** Launches through `ManagedTerminalLifecycle` when mounted without custom launch overrides. */
export function launchViaLifecycleOrFallback(params: {
  lifecycle: ManagedTerminalLifecycle | null
  useLifecycle: boolean
  runInput: HerdrRunInput
  managedTrustPolicy?: Parameters<ManagedTerminalLifecycle['launch']>[1]
  fallback: () => Promise<HerdrTerminal>
}): Promise<HerdrTerminal> {
  if (params.lifecycle && params.useLifecycle) {
    return params.lifecycle.launch(params.runInput, params.managedTrustPolicy)
  }
  return params.fallback()
}

type PendingWakeOverlayEntry = {
  readonly sourceAddress: string
  readonly sourceTerminal: HerdrTerminal | null
  readonly fallbackLabels: Record<string, string>
  wokenTerminal: HerdrTerminal | null
}

/**
 * Bridges the brief async gap between `launchTerminal` / `setSleeping` and `hc`
 * event-stream delivery of `terminal.created` so snapshot reconciliation never
 * falsely treats a waking or just-woken terminal as disappeared and revokes its
 * freshly minted credentials.
 */
export class PendingWakeOverlayTracker {
  private readonly entries = new Map<string, PendingWakeOverlayEntry>()

  begin(
    key: string,
    sourceAddress: string,
    sourceTerminal: HerdrTerminal | null,
    fallbackLabels: Record<string, string>,
  ): void {
    this.entries.set(key, {
      sourceAddress,
      sourceTerminal,
      fallbackLabels,
      wokenTerminal: null,
    })
  }

  markWoken(key: string, terminal: HerdrTerminal): void {
    const entry = this.entries.get(key)
    if (entry) entry.wokenTerminal = terminal
  }

  abort(key: string): void {
    this.entries.delete(key)
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.entries.size === 0) return
    const byAddr = new Map(snapshot.terminals.map((t) => [t.address, t]))
    for (const [key, entry] of [...this.entries]) {
      if (!entry.wokenTerminal) continue
      const live = byAddr.get(entry.wokenTerminal.address)
      if (live && live.state === 'live') {
        this.entries.delete(key)
      }
    }
  }

  augmentSnapshot(snapshot: HerdrSnapshot): HerdrSnapshot {
    if (this.entries.size === 0) return snapshot
    let terminals: HerdrTerminal[] | null = null
    let sleeping: Record<
      string,
      NonNullable<HerdrSnapshot['sleeping']>[string]
    > | null = null
    const existingAddrs = new Set(snapshot.terminals.map((t) => t.address))

    for (const [key, entry] of [...this.entries]) {
      if (entry.wokenTerminal) {
        if (existingAddrs.has(entry.wokenTerminal.address)) {
          this.entries.delete(key)
          continue
        }
        terminals ??= [...snapshot.terminals]
        terminals.push({
          ...entry.wokenTerminal,
          labels: { ...entry.fallbackLabels, ...entry.wokenTerminal.labels },
        })
        existingAddrs.add(entry.wokenTerminal.address)
        continue
      }
      if (!snapshot.sleeping?.[entry.sourceAddress]) {
        sleeping ??= { ...(snapshot.sleeping ?? {}) }
        sleeping[entry.sourceAddress] = {
          agent: 'claude',
          sessionId: 'waking',
          sleptAtMs: 0,
          resting: false,
        }
      }
      if (entry.sourceTerminal && !existingAddrs.has(entry.sourceAddress)) {
        terminals ??= [...snapshot.terminals]
        terminals.push({
          ...entry.sourceTerminal,
          labels: { ...entry.fallbackLabels, ...entry.sourceTerminal.labels },
        })
        existingAddrs.add(entry.sourceAddress)
      }
    }

    if (!terminals && !sleeping) return snapshot
    return {
      ...snapshot,
      ...(terminals ? { terminals } : {}),
      ...(sleeping ? { sleeping } : {}),
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
