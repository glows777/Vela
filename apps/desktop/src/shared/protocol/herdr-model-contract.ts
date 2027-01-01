/**
 * Model, effort, and execution-mode RPC contract subdomain for Herdr.
 */

import { z } from 'zod'
import type { RoutedRpcMethodMap } from './contract.ts'
import {
  HerdrModelChangeInputSchema,
  HerdrModelChangeSchema,
  identifierString,
  MAX_TERMINAL_LENGTH,
  PROTOCOL_C0_C1_CONTROL_CHARS_RE,
} from './herdr-input-schemas.ts'
import {
  HerdrModelChangeErrorCodeSchema,
  HerdrModelChangeResultSchema,
  HerdrModelStateSchema,
} from './herdr-wire-schemas.ts'
import { type HerdrRoutingPolicy, routeByTerminal } from './routing.ts'

export const HERDR_MODEL_METHODS = {
  getModelControl: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('terminal', 'terminal-field'),
    params: z.object({
      method: z.literal('getModelControl'),
      terminal: identifierString(
        'terminal',
        MAX_TERMINAL_LENGTH,
        PROTOCOL_C0_C1_CONTROL_CHARS_RE,
      ),
      refresh: z
        .boolean({ error: 'refresh must be a boolean' })
        .optional()
        .meta({
          'x-swift-type': 'Bool',
          'x-swift-optional': false,
          'x-swift-default': 'false',
          'x-swift-omit-when': 'false',
        }),
    }),
    result: HerdrModelStateSchema.nullable(),
  },
  applyModelChange: {
    exposure: 'bridge' as const,
    routing: routeByTerminal('input.terminal', 'state-terminal-field'),
    swift: { unlabeledFirstParam: true },
    params: z.object({
      method: z.literal('applyModelChange'),
      input: HerdrModelChangeInputSchema,
    }),
    result: HerdrModelChangeResultSchema,
  },
} satisfies RoutedRpcMethodMap<HerdrRoutingPolicy>

export const HERDR_MODEL_MODELS = {
  HerdrModelState: HerdrModelStateSchema,
  HerdrModelChange: HerdrModelChangeSchema,
  HerdrModelChangeErrorCode: HerdrModelChangeErrorCodeSchema,
  HerdrModelChangeInput: HerdrModelChangeInputSchema,
  HerdrModelChangeResult: HerdrModelChangeResultSchema,
}
