/**
 * Pure leaf types and countdown formatting for Herdr Rate-Limit `Snoozed`
 * auto-resume and `/goal`/`/loop` ongoing awareness.
 *
 * Kept strictly import-free so `shared/herdr.ts`, `shared/herdr-snapshot-delta.ts`,
 * main services, and renderer share an acyclic graph.
 */

type HerdrSnoozeReason = 'usage_limit' | 'manual'

export type HerdrUsageLimitWindow =
  | 'five_hour'
  | 'session'
  | 'daily'
  | 'weekly'
  | 'monthly'

export type HerdrSnoozeState = {
  terminal: string
  /** Target epoch timestamp (ms) when the terminal auto-resumes or wakes. */
  resumeAtMs: number
  /** Epoch timestamp (ms) when the snooze was armed. */
  snoozedAtMs: number
  reason: HerdrSnoozeReason
  /** True when automatically armed on a rate/usage limit. */
  auto: boolean
  /** Optional resume nudge prompt (e.g. "continue"; omitted for silent manual snooze). */
  prompt?: string
  /** Short excerpt of the triggering rate-limit notice, if any. */
  detail?: string
  /** Parsed quota window kind when detected. */
  windowKind?: HerdrUsageLimitWindow
  /** Current automatic retry attempt (1..maxAttempts) for unknown-reset backoff. */
  attempt?: number
  /** Maximum automatic retry attempts when reset time is unknown. */
  maxAttempts?: number
  /** Last wake/resume delivery error, surfaced loudly when auto-resume fails. */
  lastError?: string
}

export type HerdrSnoozeTerminalInput = {
  terminal: string
  untilMs: number
  prompt?: string
}

export type HerdrOngoingGoalStatus =
  | 'active'
  | 'met'
  | 'failed'
  | 'paused'
  | 'blocked'
  | 'usage_limited'
  | 'budget_limited'
  | 'complete'

export type HerdrOngoingGoalCheck = {
  atMs: number
  met: boolean
  reason: string
}

export type HerdrOngoingGoal = {
  objective: string
  status: HerdrOngoingGoalStatus
  sinceMs: number
  updatedAtMs: number
  checks?: number
  lastCheck?: HerdrOngoingGoalCheck
  tokenBudget?: number
  tokensUsed?: number
  timeUsedSeconds?: number
}

export type HerdrOngoingLoop = {
  prompt: string
  everySeconds?: number
  cron?: string
  nextAtMs?: number
  runs?: number
  sinceMs: number
  lastAtMs?: number
}

export type HerdrOngoingState = {
  goal?: HerdrOngoingGoal
  loop?: HerdrOngoingLoop
  /** True while autonomous `/goal` or `/loop` work must block idle Auto-Sleep. */
  blocksAutoSleep: boolean
}

export interface HerdrSnoozeBridge {
  snoozeTerminal?(input: HerdrSnoozeTerminalInput): Promise<HerdrSnoozeState>
  resumeSnoozedNow?(terminal: string): Promise<boolean>
  cancelSnooze?(terminal: string): Promise<boolean>
}

export type SnoozeCountdownParts =
  | { kind: 'soon' }
  | { kind: 'seconds'; seconds: number }
  | { kind: 'minutes'; minutes: number }
  | { kind: 'hours'; hours: number; minutes: number }
  | { kind: 'days'; days: number; hours: number }

/**
 * Splits a snooze remaining duration into display parts matching quiet
 * `tabular-nums` formatting (`2h 15m`, `45m`, `32s`, `1d 3h`, `soon`).
 */
export function splitSnoozeCountdown(
  resumeAtMs: number,
  nowMs: number,
): SnoozeCountdownParts {
  const diffMs = resumeAtMs - nowMs
  if (!Number.isFinite(diffMs) || diffMs <= 0) return { kind: 'soon' }
  if (diffMs < 60_000) {
    return {
      kind: 'seconds',
      seconds: Math.max(1, Math.round(diffMs / 1_000)),
    }
  }
  const totalMinutes = Math.floor((diffMs + 30_000) / 60_000)
  if (totalMinutes < 60) {
    return { kind: 'minutes', minutes: totalMinutes }
  }
  const totalHours = Math.floor(totalMinutes / 60)
  const remMinutes = totalMinutes % 60
  if (totalHours < 24) {
    return { kind: 'hours', hours: totalHours, minutes: remMinutes }
  }
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return { kind: 'days', days, hours: remHours }
}

/** Returns the refresh tick interval (ms) needed to keep live countdowns crisp without churn. */
export function snoozeCountdownTickMs(
  resumeAtMs: number,
  nowMs: number,
): number {
  const diffMs = resumeAtMs - nowMs
  if (diffMs <= 2 * 60_000) return 1_000
  return 15_000
}
