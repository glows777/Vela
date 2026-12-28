/**
 * Pure leaf types and structural equality helpers for Herdr abnormal bare-shell
 * agent exit detection (`DisconnectedInfo`) and one-click session reconnect.
 *
 * Kept strictly import-free so `shared/herdr.ts`, `shared/herdr-snapshot-equal.ts`,
 * `shared/herdr-snapshot-delta.ts`, projectors, main services, and renderer share
 * an acyclic type graph.
 */

export type HerdrDisconnectedInfo = {
  /** Normalized coding agent engine id (`codex`, `claude`, `pi`, `agy`, `vela`, `omp`, etc.). */
  agent: string
  /** Validated resumable session id when known from exit banner or terminal identity. */
  sessionId?: string
  /** Safe canonical display resume command (never shell-evaluated raw). */
  command?: string
  /** Concise human-readable disconnect/exit reason. */
  reason: string
  /** Epoch timestamp (ms) when the bare-shell disconnect was detected. */
  detectedAtMs?: number
}

type HerdrReconnectDisconnectedMode = 'in-place' | 'relaunch' | 'reused'

type HerdrReconnectDisconnectedResultOf<TTerminal = unknown> =
  | {
      reconnected: true
      terminal: TTerminal
      mode: HerdrReconnectDisconnectedMode
    }
  | {
      reconnected: false
      reason: string
    }

export interface HerdrDisconnectedBridge<TTerminal = unknown> {
  reconnectDisconnected?(
    terminal: string,
  ): Promise<HerdrReconnectDisconnectedResultOf<TTerminal>>
}

export function sameHerdrDisconnectedInfo(
  a: HerdrDisconnectedInfo,
  b: HerdrDisconnectedInfo,
): boolean {
  if (a === b) return true
  return (
    a.agent === b.agent &&
    a.sessionId === b.sessionId &&
    a.command === b.command &&
    a.reason === b.reason &&
    a.detectedAtMs === b.detectedAtMs
  )
}
