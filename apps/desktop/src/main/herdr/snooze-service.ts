/**
 * Main-process Rate-Limit `Snoozed` Auto-Resume service for Herdr terminals.
 *
 * Persists active snoozes and incident/backoff dedup state atomically at
 * `<userDataDir>/herdr-snoozed.json` (zero Core `vela.db` writes), parses
 * multi-engine rate-limit notices across transcript + live PTY screens,
 * schedules wakes at `resetAt + 30s` or tiered `[5m, 15m, 30m]` backoff
 * (max 3 auto attempts) with a `60s` bounce guard, dismisses Claude's limit
 * menu with `Esc`, wakes sleeping terminals, and submits a gentle `"continue"`
 * nudge while suppressing noisy error/blocked HUD & mobile push alerts.
 */

import type {
  HerdrSnapshot,
  HerdrSnoozeState,
  HerdrSnoozeTerminalInput,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import { deliverTerminalPrompt } from './commands.ts'
import { closeMention, shouldCloseMentionForAddress } from './slash-commands.ts'
import {
  type ParsedRateLimit,
  parseTerminalStatusRateLimit,
} from './snooze-parse.ts'
import {
  type AutoRunMark,
  buildPersistedSnoozeDoc,
  captureSuspendedWorkingSnooze,
  checkBlockedScreenIsRateLimit,
  computeSnoozeSchedule,
  type IncidentMark,
  isDismissedIncident,
  isSnoozeInBounceGuard,
  loadPersistedSnoozeDoc,
  MAX_SNOOZED_ENTRIES,
  migrateSnoozeAddressMarks,
  normalizeSnoozeDetail,
  performSnoozeWake,
  probeRateLimitForTerminal,
  resolveSnoozeStorePath,
  resolveSuspendedWorkingSnooze,
  SNOOZE_STATE_TTL_MS,
  type StoredSnoozeItem,
  type SuspendedWorkingSnooze,
  savePersistedSnoozeDoc,
  toPublicSnoozeState,
} from './snooze-store.ts'

export const SNOOZE_RESET_MARGIN_MS = 30_000
export const SNOOZE_UNKNOWN_BACKOFF_MS = [
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
] as const
export const SNOOZE_BOUNCE_GUARD_MS = 60_000
const SNOOZE_EXPIRED_GRACE_MS = 60_000
const SNOOZE_MAX_WAIT_MS = 35 * 24 * 60 * 60_000
const MAX_TIMER_DELAY_MS = 60_000
const DEFAULT_RESUME_PROMPT = 'continue'

export type HerdrSnoozeClient = Pick<
  HerdrClient,
  'getSnapshot' | 'get' | 'send' | 'keys' | 'readScreen' | 'setSnoozed'
>

export type HerdrSnoozeServiceOptions = {
  client: HerdrSnoozeClient
  userDataDir?: string
  readLatestAssistantText?: (address: string) => Promise<string | null>
  ensureAwakeForSend?: (address: string) => Promise<string>
  reconnectDisconnectedTerminal?: (address: string) => Promise<string | null>
  resumeFinishedTerminal?: (address: string) => Promise<string | null>
  deliverPrompt?: (address: string, text: string) => Promise<unknown>
  notifySent?: (address: string) => void
  onSnoozed?: (address: string) => void
  isEnabled?: () => boolean
  backoffMs?: readonly number[]
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export type HerdrSnoozeServiceLike = Pick<
  HerdrSnoozeService,
  'snoozeTerminal' | 'resumeSnoozedNow' | 'cancelSnooze'
>

export class HerdrSnoozeService {
  private readonly client: HerdrSnoozeClient
  private readonly filePath: string
  private readonly opts: HerdrSnoozeServiceOptions
  private readonly backoffMs: readonly number[]
  private readonly now: () => number
  private readonly deliver: (address: string, text: string) => Promise<unknown>
  private readonly items: Map<string, StoredSnoozeItem>
  private readonly dismissed: Map<string, IncidentMark>
  private readonly fired: Map<string, IncidentMark>
  private readonly autoRuns: Map<string, AutoRunMark>
  private readonly prevStatus = new Map<string, string>()
  private readonly evaluatedSig = new Map<string, string>()
  private readonly snoozedBlockedSig = new Map<string, string>()
  private readonly suspendedOnWorking = new Map<
    string,
    SuspendedWorkingSnooze
  >()
  private readonly inFlightEvaluations = new Map<string, Promise<void>>()
  private readonly inFlightWakes = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private publishing = false
  private disposed = false

  constructor(options: HerdrSnoozeServiceOptions) {
    this.opts = options
    this.client = options.client
    this.filePath = resolveSnoozeStorePath(options.userDataDir)
    this.now = options.now ?? (() => Date.now())
    this.backoffMs =
      options.backoffMs && options.backoffMs.length > 0
        ? options.backoffMs
        : SNOOZE_UNKNOWN_BACKOFF_MS
    this.deliver =
      options.deliverPrompt ??
      (async (address, text) => {
        const wireText = shouldCloseMentionForAddress(this.client, address)
          ? closeMention(text)
          : text
        await deliverTerminalPrompt(this.client, address, wireText)
      })

    const loaded = loadPersistedSnoozeDoc(this.filePath, this.now())
    this.items = loaded.items
    this.dismissed = loaded.dismissed
    this.fired = loaded.fired
    this.autoRuns = loaded.autoRuns
    if (loaded.dirty) this.persist()
    if (this.items.size > 0) {
      this.publish()
      this.armTimer()
    }
  }

  getSnapshot(): Record<string, HerdrSnoozeState> {
    const out: Record<string, HerdrSnoozeState> = {}
    for (const [addr, item] of this.items) {
      out[addr] = toPublicSnoozeState(item)
    }
    return out
  }

  isSnoozed(address: string): boolean {
    return this.items.has(address)
  }

  /** True when a snoozed terminal is scheduled to wake within `windowMs`. */
  isWakeImminent(address: string, windowMs = 5 * 60_000): boolean {
    const item = this.items.get(address)
    if (!item || item.lastError) return false
    return item.resumeAtMs - this.now() <= windowMs
  }

  /**
   * Awaits any in-flight rate-limit evaluation for `address` (bounded by
   * `timeoutMs`) so notification controllers do not race async screen probes.
   */
  async awaitPendingEvaluation(
    address: string,
    timeoutMs = 350,
  ): Promise<boolean> {
    const pending = this.inFlightEvaluations.get(address)
    if (pending) {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.max(0, timeoutMs))
          t.unref?.()
        }),
      ]).catch(() => {})
    }
    return this.isSnoozed(address)
  }

  /** Manually snoozes a terminal until `untilMs` (with optional resume prompt). */
  snoozeTerminal(input: HerdrSnoozeTerminalInput): HerdrSnoozeState {
    if (this.disposed) {
      throw new Error('Herdr snooze service is disposed')
    }
    const nowMs = this.now()
    const targetMs = Math.max(nowMs + 1_000, Math.round(input.untilMs))
    if (
      !this.items.has(input.terminal) &&
      this.items.size >= MAX_SNOOZED_ENTRIES
    ) {
      throw new RangeError(
        `Too many snoozed terminals (maximum ${MAX_SNOOZED_ENTRIES})`,
      )
    }
    const prompt = input.prompt?.trim() || undefined
    const item: StoredSnoozeItem = {
      terminal: input.terminal,
      resumeAtMs: targetMs,
      snoozedAtMs: nowMs,
      reason: 'manual',
      auto: false,
      ...(prompt ? { prompt } : {}),
    }
    this.items.set(input.terminal, item)
    this.snoozedBlockedSig.delete(input.terminal)
    this.suspendedOnWorking.delete(input.terminal)
    this.dismissed.delete(input.terminal)
    this.fired.delete(input.terminal)
    this.autoRuns.delete(input.terminal)
    this.persist()
    this.publish()
    this.armTimer()
    this.opts.onSnoozed?.(input.terminal)
    return toPublicSnoozeState(item)
  }

  /**
   * Immediately wakes a snoozed terminal: clears the snooze entry, marks any
   * rate-limit incident dismissed, wakes sleeping terminals, dismisses Claude's
   * limit menu via `Esc` if open, and sends the resume prompt (when applicable).
   */
  async resumeSnoozedNow(terminal: string): Promise<boolean> {
    if (this.disposed || this.inFlightWakes.has(terminal)) return false
    this.suspendedOnWorking.delete(terminal)
    const existing = this.clearSnoozeEntry(terminal, true)
    if (!existing) return false

    const shouldPrompt =
      existing.reason !== 'manual' || Boolean(existing.prompt?.trim())
    const prompt = existing.prompt?.trim() || DEFAULT_RESUME_PROMPT
    await this.wakeTerminal(terminal, shouldPrompt ? prompt : null)
    return true
  }

  /** Cancels an active snooze and remembers its incident so it does not re-arm. */
  cancelSnooze(terminal: string): boolean {
    if (this.disposed) return false
    this.suspendedOnWorking.delete(terminal)
    return this.clearSnoozeEntry(terminal, true, true) !== null
  }

  /** Clears active snooze when the user manually sends input to `terminal`. */
  cancelOnManualInput(terminal: string): void {
    if (this.disposed) return
    this.suspendedOnWorking.delete(terminal)
    this.clearSnoozeEntry(terminal, false)
  }

  private clearSnoozeEntry(
    terminal: string,
    clearAutoState: boolean,
    userCancelled = false,
  ): StoredSnoozeItem | null {
    const existing = this.items.get(terminal)
    if (!existing) return null
    this.items.delete(terminal)
    this.snoozedBlockedSig.delete(terminal)
    if (existing.incidentKey) {
      const detail = normalizeSnoozeDetail(existing.detail)
      this.dismissed.set(terminal, {
        key: existing.incidentKey,
        atMs: this.now(),
        ...(detail ? { detail } : {}),
        ...(userCancelled ? { userCancelled: true } : {}),
      })
    }
    if (clearAutoState) {
      this.fired.delete(terminal)
      this.autoRuns.delete(terminal)
    }
    this.persist()
    this.publish()
    this.armTimer()
    return existing
  }

  /** Cancels pending snooze on `working`; suspends auto snooze/cancellation across <10s flickers unless waking or in bounce guard. */
  cancelBecauseWorking(terminal: string): void {
    if (this.disposed) return
    const nowMs = this.now()
    const existingAutoRun = this.autoRuns.get(terminal)
    const inBounceGuard = isSnoozeInBounceGuard(
      nowMs,
      this.fired.get(terminal),
      existingAutoRun,
      SNOOZE_BOUNCE_GUARD_MS,
    )
    if (this.inFlightWakes.has(terminal) || inBounceGuard) {
      this.suspendedOnWorking.delete(terminal)
    } else {
      const captured = captureSuspendedWorkingSnooze(
        nowMs,
        this.items.get(terminal),
        this.dismissed.get(terminal),
        existingAutoRun,
      )
      if (captured) this.suspendedOnWorking.set(terminal, captured)
    }
    const hadItem = this.items.delete(terminal)
    this.snoozedBlockedSig.delete(terminal)

    let changed = hadItem
    if (this.dismissed.delete(terminal)) changed = true
    if (this.fired.delete(terminal)) changed = true
    if (!inBounceGuard && this.autoRuns.delete(terminal)) changed = true
    if (changed) this.persist()
    if (hadItem) {
      this.publish()
      this.armTimer()
    }
  }

  /**
   * Directly arms an automatic usage-limit snooze from a parsed limit incident
   * (enforcing billing exclusion, incident dedup, `ResetAt+30s`, `[5m,15m,30m]`
   * max-3 backoff, and `60s` bounce-guard escalation).
   */
  observeRateLimit(
    terminal: string,
    limit: ParsedRateLimit,
    meta?: { turn?: number; statusMs?: number },
  ): HerdrSnoozeState | null {
    if (this.disposed) return null
    if (this.opts.isEnabled?.() === false) return null
    if (limit.billingQuotaWithoutReset) return null

    const existing = this.items.get(terminal)
    if (existing) return toPublicSnoozeState(existing)
    if (this.items.size >= MAX_SNOOZED_ENTRIES) return null

    const nowMs = this.now()
    const cutoff = nowMs - SNOOZE_STATE_TTL_MS
    const incKey = limit.incidentKey
    const normMsg = normalizeSnoozeDetail(limit.message)

    // Restore active snooze / user cancellation across <10s background `working -> error` flickers.
    const suspended = this.suspendedOnWorking.get(terminal)
    if (suspended) {
      this.suspendedOnWorking.delete(terminal)
      const outcome = resolveSuspendedWorkingSnooze(
        suspended,
        limit.message,
        nowMs,
        cutoff,
      )
      if (outcome.kind === 'dismissed') {
        this.dismissed.set(terminal, outcome.mark)
        this.persist()
        return null
      }
      if (outcome.kind === 'restore') {
        this.items.set(terminal, outcome.item)
        if (outcome.autoRun) this.autoRuns.set(terminal, outcome.autoRun)
        this.persist()
        this.publish()
        this.armTimer()
        this.opts.onSnoozed?.(terminal)
        return toPublicSnoozeState(outcome.item)
      }
    }

    if (incKey) {
      if (
        isDismissedIncident(
          this.dismissed.get(terminal),
          incKey,
          normMsg,
          cutoff,
        )
      ) {
        return null
      }
      const fir = this.fired.get(terminal)
      const isNewPostWakeEvent =
        fir !== undefined &&
        ((fir.turn !== undefined &&
          meta?.turn !== undefined &&
          meta.turn !== fir.turn) ||
          (meta?.statusMs !== undefined && meta.statusMs > fir.atMs))
      if (fir && fir.key === incKey && fir.atMs > cutoff && !isNewPostWakeEvent)
        return null
    }

    const prevRun = this.autoRuns.get(terminal)
    const runCount = prevRun && prevRun.atMs > cutoff ? prevRun.count : 0
    const lastFireAt = Math.max(
      this.fired.get(terminal)?.atMs ?? 0,
      prevRun?.atMs ?? 0,
    )
    const rapidBounce =
      lastFireAt > 0 &&
      nowMs >= lastFireAt &&
      nowMs - lastFireAt < SNOOZE_BOUNCE_GUARD_MS

    const schedule = computeSnoozeSchedule({
      resetAtMs: limit.resetAtMs,
      nowMs,
      rapidBounce,
      runCount,
      backoffMs: this.backoffMs,
      resetMarginMs: SNOOZE_RESET_MARGIN_MS,
      expiredGraceMs: SNOOZE_EXPIRED_GRACE_MS,
      maxWaitMs: SNOOZE_MAX_WAIT_MS,
    })
    if (!schedule) return null

    const item: StoredSnoozeItem = {
      terminal,
      resumeAtMs: Math.round(schedule.resumeAtMs),
      snoozedAtMs: nowMs,
      reason: 'usage_limit',
      auto: true,
      prompt: DEFAULT_RESUME_PROMPT,
      detail: limit.message,
      ...(limit.windowKind ? { windowKind: limit.windowKind } : {}),
      ...(schedule.attempt !== undefined ? { attempt: schedule.attempt } : {}),
      ...(schedule.maxAttempts !== undefined
        ? { maxAttempts: schedule.maxAttempts }
        : {}),
      ...(incKey ? { incidentKey: incKey } : {}),
    }
    this.items.set(terminal, item)
    this.persist()
    this.publish()
    this.armTimer()
    this.opts.onSnoozed?.(terminal)
    return toPublicSnoozeState(item)
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || this.publishing) return
    if (snapshot.connection !== 'connected') return

    const liveOrSleeping = new Set<string>(Object.keys(snapshot.sleeping ?? {}))
    for (const t of snapshot.terminals) {
      if (t.state === 'live') {
        liveOrSleeping.add(t.address)
      }
    }

    let pruned = false
    for (const addr of [...this.items.keys()]) {
      if (!liveOrSleeping.has(addr) && !this.inFlightWakes.has(addr)) {
        this.items.delete(addr)
        pruned = true
      }
    }
    if (pruned) {
      this.persist()
      this.publish()
    }

    for (const terminal of snapshot.terminals) {
      const addr = terminal.address
      if (terminal.state !== 'live') {
        this.prevStatus.delete(addr)
        this.evaluatedSig.delete(addr)
        this.suspendedOnWorking.delete(addr)
        continue
      }
      const prev = this.prevStatus.get(addr) ?? ''
      const next = terminal.status?.state ?? ''
      this.prevStatus.set(addr, next)

      if (next === 'working') {
        this.cancelBecauseWorking(addr)
        continue
      }
      if (next === 'done' || next === 'idle') {
        this.suspendedOnWorking.delete(addr)
      }

      if (this.items.has(addr)) {
        if (next === 'blocked' && !this.inFlightWakes.has(addr)) {
          const bSig = `${terminal.turn}:blocked:${terminal.status_ms ?? 0}`
          if (
            this.snoozedBlockedSig.get(addr) !== bSig &&
            !parseTerminalStatusRateLimit(terminal.status, this.now())
          ) {
            this.snoozedBlockedSig.set(addr, bSig)
            this.enqueueEvaluation(addr, () =>
              this.probeSnoozedBlocked(terminal, bSig),
            )
          }
        } else {
          this.snoozedBlockedSig.delete(addr)
        }
        continue
      }

      // Fast synchronous check on status.msg/title so notification suppression has 0ms race.
      const directLimit = parseTerminalStatusRateLimit(
        terminal.status,
        this.now(),
      )
      if (directLimit) {
        this.observeRateLimit(addr, directLimit, {
          turn: terminal.turn,
          statusMs: terminal.status_ms ?? undefined,
        })
        continue
      }

      const stoppedFromWorking =
        prev === 'working' &&
        (next === 'done' ||
          next === 'idle' ||
          next === 'error' ||
          next === 'blocked')
      const enteredErrorOrBlocked =
        (next === 'error' || next === 'blocked') && prev !== next
      if (!stoppedFromWorking && !enteredErrorOrBlocked) continue

      const sig = `${terminal.turn}:${next}:${terminal.status_ms ?? 0}`
      if (this.evaluatedSig.get(addr) === sig) continue
      this.evaluatedSig.set(addr, sig)
      this.enqueueEvaluation(addr, () =>
        this.probeTerminalForRateLimit(terminal),
      )
    }

    this.checkDue()
    this.armTimer()
  }

  forgetTerminal(address: string): void {
    this.prevStatus.delete(address)
    this.evaluatedSig.delete(address)
    this.snoozedBlockedSig.delete(address)
    this.suspendedOnWorking.delete(address)
    const hadItem = this.items.delete(address)
    const hadMeta =
      this.dismissed.delete(address) ||
      this.fired.delete(address) ||
      this.autoRuns.delete(address)
    if (hadItem || hadMeta) this.persist()
    if (hadItem) {
      this.publish()
      this.armTimer()
    }
  }

  checkDue(): void {
    if (this.disposed || this.items.size === 0) return
    const snapshot = this.client.getSnapshot()
    if (snapshot.connection !== 'connected') return
    const nowMs = this.now()
    for (const item of [...this.items.values()]) {
      if (item.lastError || item.resumeAtMs > nowMs) continue
      if (this.inFlightWakes.has(item.terminal)) continue
      void this.fireEntry(item)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.inFlightWakes.clear()
    this.inFlightEvaluations.clear()
    this.prevStatus.clear()
    this.evaluatedSig.clear()
    this.snoozedBlockedSig.clear()
    this.suspendedOnWorking.clear()
  }

  private enqueueEvaluation(addr: string, run: () => Promise<void>): void {
    const prev = this.inFlightEvaluations.get(addr)
    const task = (prev ? prev.catch(() => {}).then(run) : run()).finally(() => {
      if (this.inFlightEvaluations.get(addr) === task) {
        this.inFlightEvaluations.delete(addr)
      }
    })
    this.inFlightEvaluations.set(addr, task)
  }

  private async probeSnoozedBlocked(
    terminal: HerdrTerminal,
    sig: string,
  ): Promise<void> {
    const addr = terminal.address
    if (
      this.disposed ||
      !this.items.has(addr) ||
      this.inFlightWakes.has(addr)
    ) {
      return
    }
    const isRateLimit = await checkBlockedScreenIsRateLimit({
      terminal,
      nowMs: this.now(),
      readScreen: (a) => this.client.readScreen(a),
    })
    if (this.disposed) return
    if (isRateLimit === null) {
      if (this.snoozedBlockedSig.get(addr) === sig) {
        this.snoozedBlockedSig.delete(addr)
      }
      return
    }
    if (isRateLimit || !this.items.has(addr) || this.inFlightWakes.has(addr)) {
      return
    }
    const latest = this.client
      .getSnapshot()
      .terminals.find((t) => t.address === addr)
    if (latest?.state !== 'live' || latest.status?.state !== 'blocked') return
    if (parseTerminalStatusRateLimit(latest.status, this.now())) return
    this.items.delete(addr)
    this.snoozedBlockedSig.delete(addr)
    this.suspendedOnWorking.delete(addr)
    this.persist()
    this.publish()
    this.armTimer()
  }

  private async probeTerminalForRateLimit(
    terminal: HerdrTerminal,
  ): Promise<void> {
    if (this.disposed || this.opts.isEnabled?.() === false) return
    const addr = terminal.address
    const detected = await probeRateLimitForTerminal({
      terminal,
      nowMs: this.now(),
      readScreen: (a) => this.client.readScreen(a),
      readLatestAssistantText: this.opts.readLatestAssistantText,
    })
    if (this.disposed || !detected) return
    const latest = this.client
      .getSnapshot()
      .terminals.find((t) => t.address === addr)
    if (
      latest?.state !== 'live' ||
      latest.turn !== terminal.turn ||
      latest.status?.state === 'working'
    ) {
      return
    }
    const armed = this.observeRateLimit(addr, detected, {
      turn: latest.turn,
      statusMs: latest.status_ms ?? undefined,
    })
    if (armed && latest.status?.state === 'blocked') {
      this.snoozedBlockedSig.set(
        addr,
        `${latest.turn}:blocked:${latest.status_ms ?? 0}`,
      )
    }
  }

  private async fireEntry(item: StoredSnoozeItem): Promise<void> {
    const addr = item.terminal
    if (this.disposed || this.inFlightWakes.has(addr)) return
    const current = this.items.get(addr)
    if (!current || current.snoozedAtMs !== item.snoozedAtMs) return

    this.inFlightWakes.add(addr)
    this.suspendedOnWorking.delete(addr)
    const nowMs = this.now()
    const snapshot = this.client.getSnapshot()
    const liveTerm = snapshot.terminals.find((t) => t.address === addr)

    // Record fired + auto-run count immediately so bounce guard is armed.
    if (item.incidentKey) {
      this.fired.set(addr, {
        key: item.incidentKey,
        atMs: nowMs,
        ...(liveTerm ? { turn: liveTerm.turn } : {}),
      })
    }
    if (item.auto) {
      const prev = this.autoRuns.get(addr)
      const count =
        prev && nowMs - prev.atMs < SNOOZE_STATE_TTL_MS ? prev.count : 0
      this.autoRuns.set(addr, { count: count + 1, atMs: nowMs })
    }

    try {
      if (liveTerm?.state === 'live' && liveTerm.status?.state === 'working') {
        this.items.delete(addr)
        this.persist()
        this.publish()
        return
      }

      const shouldPrompt =
        item.reason !== 'manual' || Boolean(item.prompt?.trim())
      const prompt = item.prompt?.trim() || DEFAULT_RESUME_PROMPT
      const targetAddr = await this.wakeTerminal(
        addr,
        shouldPrompt ? prompt : null,
      )
      if (this.disposed) return
      migrateSnoozeAddressMarks(addr, targetAddr, this.fired, this.autoRuns)
      const after = this.items.get(addr)
      if (after && after.snoozedAtMs === item.snoozedAtMs) {
        this.items.delete(addr)
        this.persist()
        this.publish()
      }
    } catch (error) {
      if (this.disposed) return
      const after = this.items.get(addr)
      if (after && after.snoozedAtMs === item.snoozedAtMs) {
        const message =
          error instanceof Error ? error.message : String(error ?? 'Wake error')
        this.items.set(addr, { ...after, lastError: message })
        this.persist()
        this.publish()
      }
    } finally {
      this.inFlightWakes.delete(addr)
      if (!this.disposed) this.armTimer()
    }
  }

  private wakeTerminal(
    address: string,
    prompt: string | null,
  ): Promise<string> {
    return performSnoozeWake({
      address,
      prompt,
      getSnapshot: () => this.client.getSnapshot(),
      readScreen: (a) => this.client.readScreen(a),
      sendEscape: async (a) => {
        await this.client.keys(a, ['Escape'])
      },
      deliver: (a, text) => this.deliver(a, text),
      ensureAwakeForSend: this.opts.ensureAwakeForSend,
      reconnectDisconnectedTerminal: this.opts.reconnectDisconnectedTerminal,
      resumeFinishedTerminal: this.opts.resumeFinishedTerminal,
      notifySent: this.opts.notifySent,
      sleep: this.opts.sleep,
    })
  }

  private nextWakeDelayMs(nowMs: number): number | null {
    let minDelay: number | null = null
    for (const item of this.items.values()) {
      if (item.lastError || this.inFlightWakes.has(item.terminal)) continue
      const remaining = Math.max(10, item.resumeAtMs - nowMs)
      if (minDelay === null || remaining < minDelay) minDelay = remaining
    }
    return minDelay === null ? null : Math.min(MAX_TIMER_DELAY_MS, minDelay)
  }

  private armTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.disposed || this.items.size === 0) return
    const delay = this.nextWakeDelayMs(this.now())
    if (delay === null) return
    const handle = setTimeout(() => {
      if (this.timer === handle) this.timer = undefined
      this.checkDue()
      this.armTimer()
    }, delay)
    handle.unref?.()
    this.timer = handle
  }

  private persist(): void {
    const doc = buildPersistedSnoozeDoc(
      this.items,
      this.dismissed,
      this.fired,
      this.autoRuns,
      this.now(),
    )
    try {
      savePersistedSnoozeDoc(this.filePath, doc)
    } catch (error) {
      console.error(
        `Could not persist snoozed state at ${this.filePath}:`,
        error,
      )
    }
  }

  private publish(): void {
    if (this.disposed) return
    this.publishing = true
    try {
      this.client.setSnoozed(this.getSnapshot())
    } finally {
      this.publishing = false
    }
  }
}
