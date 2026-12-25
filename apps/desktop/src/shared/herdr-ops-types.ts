/**
 * Pure leaf protocol/state types for Herdr Slice C3 operations:
 * Idle Auto-Sleep, macOS PTY headroom, and controlled transport auto-retry.
 *
 * Kept strictly dependency-free so `shared/herdr.ts`, `shared/herdr-ops.ts`,
 * `shared/herdr-snapshot-delta.ts`, and `shared/herdr-snapshot-equal.ts`
 * share a single acyclic type graph.
 */

export type HerdrSleepState = {
  agent: string
  sessionId: string
  sleptAtMs: number
  resting: boolean
  cwd?: string | null
  title?: string | null
}

export type HerdrSleepTerminalResult =
  | { slept: true; state: HerdrSleepState }
  | { slept: false; reason: string }

export type HerdrPtyHeadroom = {
  used: number
  max: number
  free: number
  reserve: number
  low: boolean
}

export type HerdrTransportRetryState = {
  attempt: number
  maxAttempts: number
  nextRetryAtMs: number | null
  error: string
  exhausted: boolean
}

export type HerdrWakeTerminalResult<TTerminal = unknown> =
  | { woken: true; terminal: TTerminal }
  | { woken: false; reason: string }

export type HerdrOpsRequest =
  | { method: 'sleepTerminal'; terminal: string }
  | { method: 'wakeTerminal'; terminal: string }
  | { method: 'setDraftTerminals'; terminals: string[] }

export interface HerdrOpsBridge<TTerminal = unknown> {
  sleepTerminal?(terminal: string): Promise<HerdrSleepTerminalResult>
  wakeTerminal?(terminal: string): Promise<HerdrWakeTerminalResult<TTerminal>>
  setDraftTerminals?(terminals: string[]): Promise<void>
}
