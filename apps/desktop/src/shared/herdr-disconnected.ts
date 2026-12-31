/**
 * Pure leaf types for Herdr abnormal bare-shell agent exit detection
 * (`DisconnectedInfo`) and one-click session reconnect.
 */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_OPS_REWIND_MODELS } from './protocol/herdr-ops-rewind-contract.ts'

type M = InferModelMap<typeof HERDR_OPS_REWIND_MODELS>

export type HerdrDisconnectedInfo = M['HerdrDisconnectedInfo']

type HerdrReconnectDisconnectedResultOf<TTerminal = unknown> =
  | {
      reconnected: true
      terminal: TTerminal
      mode: M['HerdrReconnectDisconnectedMode']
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
