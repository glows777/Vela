/**
 * Zod v4 RPC contract for Host Intelligent UI compilation (`scope: "ui"`).
 * Imported only by `main/`, `bridge/`, `shared/protocol/`, and
 * `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { defineRpcContract, type InferContractParamsUnion } from './contract.ts'

export const uiRpcContract = defineRpcContract({
  scope: 'ui',
  channel: 'ui',
  label: 'ui',
  methods: {
    compile: {
      exposure: 'bridge' as const,
      params: z.object({
        method: z.literal('compile'),
        source: z.string({ error: 'ui.compile source must be a string' }),
        streaming: z
          .boolean({ error: 'ui.compile streaming must be a boolean' })
          .optional(),
        includeRuntime: z
          .boolean({ error: 'ui.compile includeRuntime must be a boolean' })
          .optional(),
        mode: z
          .enum(['fenced', 'mdx'], {
            error: "ui.compile mode must be 'fenced' or 'mdx'",
          })
          .optional(),
        ptySoftWrap: z
          .boolean({ error: 'ui.compile ptySoftWrap must be a boolean' })
          .optional(),
      }),
      result: z.unknown(),
    },
  },
})

export type UiContractRequest = InferContractParamsUnion<
  typeof uiRpcContract.methods
>
