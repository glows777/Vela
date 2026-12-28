/**
 * Pure leaf types, structural equality helpers, and countdown formatting for
 * Herdr Rate-Limit `Snoozed` auto-resume and `/goal`/`/loop` ongoing awareness.
 *
 * Kept strictly import-free so `shared/herdr.ts`, `shared/herdr-snapshot-equal.ts`,
 * `shared/herdr-snapshot-delta.ts`, main services, and renderer share an acyclic graph.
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

export function sameHerdrSnoozeState(
  a: HerdrSnoozeState,
  b: HerdrSnoozeState,
): boolean {
  if (a === b) return true
  return (
    a.terminal === b.terminal &&
    a.resumeAtMs === b.resumeAtMs &&
    a.snoozedAtMs === b.snoozedAtMs &&
    a.reason === b.reason &&
    a.auto === b.auto &&
    a.prompt === b.prompt &&
    a.detail === b.detail &&
    a.windowKind === b.windowKind &&
    a.attempt === b.attempt &&
    a.maxAttempts === b.maxAttempts &&
    a.lastError === b.lastError
  )
}

function sameGoalCheck(
  a: HerdrOngoingGoalCheck | undefined,
  b: HerdrOngoingGoalCheck | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.atMs === b.atMs && a.met === b.met && a.reason === b.reason
}

function sameOngoingGoal(
  a: HerdrOngoingGoal | undefined,
  b: HerdrOngoingGoal | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.objective === b.objective &&
    a.status === b.status &&
    a.sinceMs === b.sinceMs &&
    a.updatedAtMs === b.updatedAtMs &&
    a.checks === b.checks &&
    sameGoalCheck(a.lastCheck, b.lastCheck) &&
    a.tokenBudget === b.tokenBudget &&
    a.tokensUsed === b.tokensUsed &&
    a.timeUsedSeconds === b.timeUsedSeconds
  )
}

function sameOngoingLoop(
  a: HerdrOngoingLoop | undefined,
  b: HerdrOngoingLoop | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.prompt === b.prompt &&
    a.everySeconds === b.everySeconds &&
    a.cron === b.cron &&
    a.nextAtMs === b.nextAtMs &&
    a.runs === b.runs &&
    a.sinceMs === b.sinceMs &&
    a.lastAtMs === b.lastAtMs
  )
}

export function sameHerdrOngoingState(
  a: HerdrOngoingState,
  b: HerdrOngoingState,
): boolean {
  if (a === b) return true
  return (
    a.blocksAutoSleep === b.blocksAutoSleep &&
    sameOngoingGoal(a.goal, b.goal) &&
    sameOngoingLoop(a.loop, b.loop)
  )
}
