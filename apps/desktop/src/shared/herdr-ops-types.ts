/**
 * Pure leaf protocol/state types for Herdr Slice C3 operations:
 * Idle Auto-Sleep, macOS PTY headroom, and controlled transport auto-retry.
 */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_CORE_MODELS } from './protocol/herdr-core-contract.ts'
import type { HERDR_OPS_REWIND_MODELS } from './protocol/herdr-ops-rewind-contract.ts'

type CoreM = InferModelMap<typeof HERDR_CORE_MODELS>
type OpsM = InferModelMap<typeof HERDR_OPS_REWIND_MODELS>

export type HerdrSleepState = OpsM['HerdrSleepState']
export type HerdrSleepTerminalResult = OpsM['HerdrSleepTerminalResult']
export type HerdrPtyHeadroom = CoreM['HerdrPtyHeadroom']
export type HerdrTransportRetryState = CoreM['HerdrTransportRetryState']

export type HerdrWakeTerminalResult<TTerminal = unknown> =
  | { woken: true; terminal: TTerminal }
  | Extract<OpsM['HerdrWakeTerminalResult'], { woken: false }>

export interface HerdrOpsBridge<TTerminal = unknown> {
  sleepTerminal?(terminal: string): Promise<HerdrSleepTerminalResult>
  wakeTerminal?(terminal: string): Promise<HerdrWakeTerminalResult<TTerminal>>
  setDraftTerminals?(terminals: string[]): Promise<void>
}
