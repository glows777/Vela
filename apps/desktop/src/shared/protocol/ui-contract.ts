/**
 * Zod v4 RPC contract for Host Intelligent UI (`scope: "ui"`):
 * - `compile` (`exposure: 'bridge'`): stateless streaming JSX/TS compiler shared by Mobile Bridge.
 * - `render`, `dispatch`, `dispose`, `disposeScope` (`exposure: 'local-electron-only'`):
 *   sandboxed QuickJS pool operations routed through Electron main's single shared pool.
 *
 * Imported only by `main/`, `bridge/`, `shared/protocol/`, and
 * `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import {
  INTELLIGENT_UI_REQUEST,
  VELA_UI_LIMITS,
} from '../intelligent-ui/types.ts'
import { defineRpcContract, type InferContractParamsUnion } from './contract.ts'

const MAX_ID_LENGTH = 200
const MAX_HANDLER_ID_LENGTH = 64
const MAX_DISPATCH_ARGS = 16

const NonEmptyIdSchema = (field: string, maxLength: number) =>
  z
    .string({
      error: `Invalid Intelligent UI ${field}: expected non-empty string`,
    })
    .refine((value) => value.trim().length > 0, {
      message: `Invalid Intelligent UI ${field}: expected non-empty string`,
    })
    .max(maxLength, {
      message: `Invalid Intelligent UI ${field}: exceeds maximum length of ${maxLength}`,
    })

export const uiRpcContract = defineRpcContract({
  scope: 'ui',
  channel: INTELLIGENT_UI_REQUEST,
  label: 'ui',
  methods: {
    compile: {
      exposure: 'bridge' as const,
      preload: 'custom' as const,
      params: z.object({
        method: z.literal('compile'),
        source: z.string({ error: 'ui.compile source must be a string' }),
        streaming: z
          .boolean({ error: 'ui.compile streaming must be a boolean' })
          .optional()
          .meta({
            'x-swift-type': 'Bool',
            'x-swift-optional': false,
            'x-swift-default': 'false',
          }),
        includeRuntime: z
          .boolean({ error: 'ui.compile includeRuntime must be a boolean' })
          .optional()
          .meta({
            'x-swift-type': 'Bool',
            'x-swift-optional': false,
            'x-swift-default': 'false',
            'x-swift-omit-when': 'false',
          }),
        mode: z
          .enum(['fenced', 'mdx'], {
            error: "ui.compile mode must be 'fenced' or 'mdx'",
          })
          .optional()
          .meta({
            'x-swift-type': 'VelaProtocol.VelaUiCompileMode',
            'x-swift-optional': false,
            'x-swift-default': '.fenced',
            'x-swift-omit-when': '.fenced',
          }),
        ptySoftWrap: z
          .boolean({ error: 'ui.compile ptySoftWrap must be a boolean' })
          .optional()
          .meta({
            'x-swift-type': 'Bool',
            'x-swift-optional': false,
            'x-swift-default': 'false',
            'x-swift-omit-when': 'false',
          }),
      }),
      result: z.unknown(),
    },
    render: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('render'),
        input: z.object(
          {
            instanceId: NonEmptyIdSchema('instanceId', MAX_ID_LENGTH),
            scope: NonEmptyIdSchema('scope', MAX_ID_LENGTH),
            source: z
              .string({
                error: 'Invalid Intelligent UI source: expected string',
              })
              .max(VELA_UI_LIMITS.maxSourceBytes, {
                message: 'Invalid Intelligent UI source: exceeds byte limit',
              }),
            streaming: z.boolean({
              error: 'Invalid Intelligent UI streaming flag: expected boolean',
            }),
            mode: z
              .enum(['fenced', 'mdx'], {
                error:
                  'Invalid Intelligent UI compile mode: expected "fenced" or "mdx"',
              })
              .optional(),
            ptySoftWrap: z
              .boolean({
                error:
                  'Invalid Intelligent UI ptySoftWrap flag: expected boolean',
              })
              .optional(),
          },
          { error: 'Invalid Intelligent UI render input' },
        ),
      }),
      result: z.unknown(),
    },
    dispatch: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('dispatch'),
        input: z.object(
          {
            instanceId: NonEmptyIdSchema('instanceId', MAX_ID_LENGTH),
            handlerId: NonEmptyIdSchema('handlerId', MAX_HANDLER_ID_LENGTH),
            args: z
              .array(z.unknown(), {
                error: `Invalid Intelligent UI dispatch args: expected array of at most ${MAX_DISPATCH_ARGS} items`,
              })
              .max(MAX_DISPATCH_ARGS, {
                message: `Invalid Intelligent UI dispatch args: expected array of at most ${MAX_DISPATCH_ARGS} items`,
              })
              .optional(),
          },
          { error: 'Invalid Intelligent UI dispatch input' },
        ),
      }),
      result: z.unknown(),
    },
    dispose: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('dispose'),
        instanceId: NonEmptyIdSchema('instanceId', MAX_ID_LENGTH),
      }),
      result: z.boolean(),
    },
    disposeScope: {
      exposure: 'local-electron-only' as const,
      params: z.object({
        method: z.literal('disposeScope'),
        scope: NonEmptyIdSchema('scope', MAX_ID_LENGTH),
      }),
      result: z.number(),
    },
  },
})

export type UiContractRequest = InferContractParamsUnion<
  typeof uiRpcContract.methods
>
