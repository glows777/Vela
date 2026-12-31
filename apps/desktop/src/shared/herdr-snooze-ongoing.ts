/**
 * Pure leaf types and countdown formatting for Herdr Rate-Limit `Snoozed`
 * auto-resume and `/goal`/`/loop` ongoing awareness.
 *
 * Kept strictly import-free so `shared/herdr.ts`, `shared/herdr-snapshot-delta.ts`,
 * main services, and renderer share an acyclic graph.
 */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_SNOOZE_MODELS } from './protocol/herdr-snooze-ongoing-schemas.ts'

type M = InferModelMap<typeof HERDR_SNOOZE_MODELS>

export type HerdrUsageLimitWindow = M['HerdrUsageLimitWindow']
export type HerdrSnoozeState = M['HerdrSnoozeState']
export type HerdrSnoozeTerminalInput = M['HerdrSnoozeTerminalInput']
export type HerdrOngoingGoalStatus = M['HerdrOngoingGoalStatus']
export type HerdrOngoingGoalCheck = M['HerdrOngoingGoalCheck']
export type HerdrOngoingGoal = M['HerdrOngoingGoal']
export type HerdrOngoingLoop = M['HerdrOngoingLoop']
export type HerdrOngoingState = M['HerdrOngoingState']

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
