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

import {
  type HerdrSnapshot,
  type HerdrSnoozeState,
  type HerdrSnoozeTerminalInput,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import { deliverTerminalPrompt } from './commands.ts'
import { closeClaudeLimitMenu, isClaudeLimitMenuOpen } from './limit-menu.ts'
import { closeMention, shouldCloseMentionForAddress } from './slash-commands.ts'
import {
  type ParsedRateLimit,
  parseRateLimitText,
  parseScreenRateLimit,
} from './snooze-parse.ts'
import {
  type AutoRunMark,
  type IncidentMark,
  loadPersistedSnoozeDoc,
  MAX_SNOOZED_ENTRIES,
  type PersistedSnoozeDoc,
  resolveSnoozeStorePath,
  SNOOZE_STATE_TTL_MS,
  type StoredSnoozeItem,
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
    const existing = this.clearSnoozeEntry(terminal, true)
    if (!existing) return false

    const shouldPrompt =
      existing.reason !== 'manual' || Boolean(existing.prompt?.trim())
    const prompt = existing.prompt?.trim() || DEFAULT_RESUME_PROMPT
    await this.performWake(terminal, shouldPrompt ? prompt : null)
    return true
  }

  /** Cancels an active snooze and remembers its incident so it does not re-arm. */
  cancelSnooze(terminal: string): boolean {
    if (this.disposed) return false
    return this.clearSnoozeEntry(terminal, true) !== null
  }

  /** Clears active snooze when the user manually sends input to `terminal`. */
  cancelOnManualInput(terminal: string): void {
    if (this.disposed) return
    this.clearSnoozeEntry(terminal, false)
  }

  private clearSnoozeEntry(
    terminal: string,
    clearAutoState: boolean,
  ): StoredSnoozeItem | null {
    const existing = this.items.get(terminal)
    if (!existing) return null
    this.items.delete(terminal)
    if (existing.incidentKey) {
      this.dismissed.set(terminal, {
        key: existing.incidentKey,
        atMs: this.now(),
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

  /**
   * Cancels any pending snooze when `terminal` resumes `working`.
   * Clears stale pre-wake `fired`/`dismissed` markers so genuine post-wake
   * failures (even with an identical error string) are never swallowed, while
   * preserving `autoRuns` during the `60s` bounce-guard window so rapid
   * `working -> rate_limit` bounces escalate `[5m, 15m, 30m]` backoff cleanly.
   */
  cancelBecauseWorking(terminal: string): void {
    if (this.disposed) return
    const nowMs = this.now()
    const hadItem = this.items.delete(terminal)
    const lastFireAt = Math.max(
      this.fired.get(terminal)?.atMs ?? 0,
      this.autoRuns.get(terminal)?.atMs ?? 0,
    )
    const inBounceGuard =
      lastFireAt > 0 &&
      nowMs >= lastFireAt &&
      nowMs - lastFireAt < SNOOZE_BOUNCE_GUARD_MS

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

    if (incKey) {
      const dis = this.dismissed.get(terminal)
      if (dis && dis.key === incKey && dis.atMs > cutoff) return null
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

    let resumeAtMs: number
    let attempt: number | undefined
    let maxAttempts: number | undefined

    const maxAttemptsCap = this.backoffMs.length
    const pickBackoff = (): number | null => {
      if (runCount >= maxAttemptsCap) return null
      const idx = Math.min(runCount, maxAttemptsCap - 1)
      attempt = runCount + 1
      maxAttempts = maxAttemptsCap
      return nowMs + this.backoffMs[idx]!
    }

    if (rapidBounce) {
      // Agent hit another rate limit within 60s of auto-resume: escalate backoff, never tight-loop.
      const nextMs = pickBackoff()
      if (nextMs === null) return null
      resumeAtMs = nextMs
    } else if (
      limit.resetAtMs !== null &&
      limit.resetAtMs > nowMs &&
      limit.resetAtMs - nowMs <= SNOOZE_MAX_WAIT_MS
    ) {
      resumeAtMs = limit.resetAtMs + SNOOZE_RESET_MARGIN_MS
    } else if (
      limit.resetAtMs !== null &&
      limit.resetAtMs <= nowMs - SNOOZE_EXPIRED_GRACE_MS
    ) {
      // Reset timestamp already passed beyond clock-skew grace: stale notice, do not loop.
      return null
    } else if (
      limit.resetAtMs !== null &&
      limit.resetAtMs > nowMs - SNOOZE_EXPIRED_GRACE_MS &&
      limit.resetAtMs <= nowMs
    ) {
      resumeAtMs = nowMs + SNOOZE_RESET_MARGIN_MS
    } else {
      const nextMs = pickBackoff()
      if (nextMs === null) return null
      resumeAtMs = nextMs
    }

    const item: StoredSnoozeItem = {
      terminal,
      resumeAtMs: Math.round(resumeAtMs),
      snoozedAtMs: nowMs,
      reason: 'usage_limit',
      auto: true,
      prompt: DEFAULT_RESUME_PROMPT,
      detail: limit.message,
      ...(limit.windowKind ? { windowKind: limit.windowKind } : {}),
      ...(attempt !== undefined ? { attempt } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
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
        continue
      }
      const prev = this.prevStatus.get(addr) ?? ''
      const next = terminal.status?.state ?? ''
      this.prevStatus.set(addr, next)

      if (next === 'working') {
        this.cancelBecauseWorking(addr)
        continue
      }

      if (this.items.has(addr)) continue

      // Fast synchronous check on status.msg/title so notification suppression has 0ms race.
      const statusText = [terminal.status?.msg, terminal.status?.title]
        .filter((part): part is string => Boolean(part?.trim()))
        .join(' — ')
      if (statusText) {
        const directLimit = parseRateLimitText(
          statusText,
          this.now(),
          next === 'error' || next === 'blocked',
        )
        if (directLimit) {
          this.observeRateLimit(addr, directLimit, {
            turn: terminal.turn,
            statusMs: terminal.status_ms ?? undefined,
          })
          continue
        }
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
      this.scheduleAsyncProbe(terminal)
    }

    this.checkDue()
    this.armTimer()
  }

  forgetTerminal(address: string): void {
    this.prevStatus.delete(address)
    this.evaluatedSig.delete(address)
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
  }

  private scheduleAsyncProbe(terminal: HerdrTerminal): void {
    const addr = terminal.address
    if (this.inFlightEvaluations.has(addr)) return
    const task = this.probeTerminalForRateLimit(terminal).finally(() => {
      if (this.inFlightEvaluations.get(addr) === task) {
        this.inFlightEvaluations.delete(addr)
      }
    })
    this.inFlightEvaluations.set(addr, task)
  }

  private async probeTerminalForRateLimit(
    terminal: HerdrTerminal,
  ): Promise<void> {
    if (this.disposed || this.opts.isEnabled?.() === false) return
    const addr = terminal.address
    const nowMs = this.now()

    let detected: ParsedRateLimit | null = null
    try {
      const screenRes = await this.client.readScreen(addr)
      if (this.disposed) return
      if (screenRes?.text) {
        detected = parseScreenRateLimit(screenRes.text, nowMs)
      }
    } catch {
      // Fall through to transcript check.
    }

    if (!detected && this.opts.readLatestAssistantText) {
      const text = await this.opts
        .readLatestAssistantText(addr)
        .catch(() => null)
      if (this.disposed) return
      if (text) {
        detected = parseRateLimitText(
          text,
          nowMs,
          terminal.status?.state === 'error',
        )
      }
    }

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
    this.observeRateLimit(addr, detected, {
      turn: latest.turn,
      statusMs: latest.status_ms ?? undefined,
    })
  }

  private async fireEntry(item: StoredSnoozeItem): Promise<void> {
    const addr = item.terminal
    if (this.disposed || this.inFlightWakes.has(addr)) return
    const current = this.items.get(addr)
    if (!current || current.snoozedAtMs !== item.snoozedAtMs) return

    this.inFlightWakes.add(addr)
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
      const targetAddr = await this.performWake(
        addr,
        shouldPrompt ? prompt : null,
      )
      if (this.disposed) return
      if (targetAddr !== addr) {
        const firedMark = this.fired.get(addr)
        if (firedMark) {
          this.fired.delete(addr)
          this.fired.set(targetAddr, firedMark)
        }
        const runMark = this.autoRuns.get(addr)
        if (runMark) {
          this.autoRuns.delete(addr)
          this.autoRuns.set(targetAddr, runMark)
        }
      }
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

  private async performWake(
    address: string,
    prompt: string | null,
  ): Promise<string> {
    let targetAddr = address
    if (this.opts.ensureAwakeForSend) {
      targetAddr = await this.opts.ensureAwakeForSend(address)
    }
    const snap = this.client.getSnapshot()
    const snapTerm = snap.terminals.find((t) => t.address === targetAddr)
    if (snap.disconnected?.[targetAddr]) {
      if (!this.opts.reconnectDisconnectedTerminal) {
        throw new Error(
          `Cannot auto-resume disconnected terminal ${targetAddr}: reconnect unavailable`,
        )
      }
      const reconnected =
        await this.opts.reconnectDisconnectedTerminal(targetAddr)
      if (!reconnected) {
        throw new Error(
          `Could not reconnect disconnected terminal ${targetAddr} before resuming`,
        )
      }
      targetAddr = reconnected
    } else if (
      snapTerm &&
      snapTerm.state !== 'live' &&
      this.opts.resumeFinishedTerminal
    ) {
      const resumed = await this.opts.resumeFinishedTerminal(targetAddr)
      if (resumed) targetAddr = resumed
    }

    if (!prompt) return targetAddr

    const targetTerm = this.client
      .getSnapshot()
      .terminals.find((t) => t.address === targetAddr)
    const engine = normalizeHerdrEngine(
      targetTerm?.engine ??
        targetTerm?.status?.app ??
        targetTerm?.foreground?.name,
    )

    if (engine === 'claude') {
      const screenRes = await this.client
        .readScreen(targetAddr)
        .catch(() => null)
      if (screenRes?.text && isClaudeLimitMenuOpen(screenRes.text)) {
        await closeClaudeLimitMenu(
          {
            readScreen: async () =>
              (await this.client.readScreen(targetAddr).catch(() => null))
                ?.text ?? null,
            sendEsc: async () => {
              await this.client.keys(targetAddr, ['Escape'])
            },
            sleep: this.opts.sleep,
          },
          screenRes.text,
        )
      }
    }

    await this.deliver(targetAddr, prompt)
    this.opts.notifySent?.(targetAddr)
    return targetAddr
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
    const nowMs = this.now()
    const cutoff = nowMs - SNOOZE_STATE_TTL_MS
    for (const [k, v] of [...this.dismissed]) {
      if (v.atMs <= cutoff) this.dismissed.delete(k)
    }
    for (const [k, v] of [...this.fired]) {
      if (v.atMs <= cutoff) this.fired.delete(k)
    }
    for (const [k, v] of [...this.autoRuns]) {
      if (v.atMs <= cutoff) this.autoRuns.delete(k)
    }
    const doc: PersistedSnoozeDoc = {
      items: [...this.items.values()],
      ...(this.dismissed.size > 0
        ? { dismissed: Object.fromEntries(this.dismissed) }
        : {}),
      ...(this.fired.size > 0 ? { fired: Object.fromEntries(this.fired) } : {}),
      ...(this.autoRuns.size > 0
        ? { autoRuns: Object.fromEntries(this.autoRuns) }
        : {}),
    }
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
