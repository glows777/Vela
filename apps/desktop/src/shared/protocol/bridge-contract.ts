/**
 * Zod v4 contract and wire schemas for the Vela Host Bridge (`/v1/health`, `/v1/ws`).
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import {
  HerdrConnectionStateSchema,
  isPlainRecord,
  PROTOCOL_CONTROL_CHARS_RE,
  timestampMs,
} from './common.ts'
import { defineRpcContract, type InferContractParamsUnion } from './contract.ts'
import {
  type BridgeRequestScope,
  BridgeRpcError,
  LOCAL_ONLY_HOST_SCOPES,
} from './methods.ts'

export const BRIDGE_DEFAULT_HOST = '127.0.0.1'
export const BRIDGE_DEFAULT_PORT = 4747
/** Allows 8 MiB raw `terminal.put` payloads encoded as base64 plus JSON envelope overhead. */
export const BRIDGE_MAX_JSON_BYTES = 16 * 1024 * 1024

const MAX_REQUEST_ID_LENGTH = 128
const MAX_URL_LENGTH = 2048
const MAX_GROUP_LENGTH = 128
const MAX_SECRET_LENGTH = 512

const BridgeErrorCodeSchema = z
  .enum([
    'unauthorized',
    'invalid_request',
    'not_configured',
    'herdr_error',
    'internal_error',
  ])
  .meta({ id: 'BridgeErrorCode' })

const BridgeErrorPayloadSchema = z
  .object({
    code: BridgeErrorCodeSchema,
    message: z.string(),
    status: z.number().int().optional(),
    conflictCode: z.string().optional(),
    p2pCode: z.string().optional(),
    reason: z.string().optional(),
  })
  .meta({ id: 'BridgeErrorPayload' })

const BridgeHealthResponseSchema = z
  .object({
    ok: z.literal(true),
    bridgeVersion: z.string(),
    serverId: z.string(),
    serverName: z.string(),
    coreVersion: z.string().nullable(),
    coreName: z.string().nullable(),
    connection: HerdrConnectionStateSchema,
  })
  .meta({ id: 'BridgeHealthResponse' })

const BridgeInfoSchema = z
  .object({
    bridgeVersion: z.string(),
    serverId: z.string(),
    serverName: z.string(),
    coreVersion: z.string().nullable(),
    coreName: z.string().nullable(),
    connection: HerdrConnectionStateSchema,
    velaDaemonConnected: z.boolean(),
    connectedClients: z.number().int(),
    uptimeMs: timestampMs(),
  })
  .meta({ id: 'BridgeInfo' })

const BridgeNotificationSettingsSchema = z
  .object({
    barkEnabled: z.boolean(),
    barkUrl: z.string().nullable(),
    barkGroup: z.string().nullable(),
    larkEnabled: z.boolean(),
    larkWebhookUrl: z.string().nullable(),
    larkWebhookSecret: z.string().nullable().optional(),
    notifyOnBlocked: z.boolean(),
    notifyOnTurnComplete: z.boolean(),
  })
  .meta({ id: 'BridgeNotificationSettings' })

const BridgeNotificationChannelSchema = z
  .enum(['bark', 'lark'])
  .meta({ id: 'BridgeNotificationChannel' })

const BridgeTestNotificationTargetSchema = z
  .enum(['bark', 'lark', 'all'])
  .meta({ id: 'BridgeTestNotificationTarget' })

const BridgeTestNotificationErrorSchema = z
  .object({
    channel: BridgeNotificationChannelSchema,
    message: z.string(),
  })
  .meta({ id: 'BridgeTestNotificationError' })

const BridgeTestNotificationResultSchema = z
  .object({
    ok: z.boolean(),
    delivered: z.array(BridgeNotificationChannelSchema),
    errors: z.array(BridgeTestNotificationErrorSchema),
  })
  .meta({ id: 'BridgeTestNotificationResult' })

const BridgeRequestScopeSchema = z
  .enum([
    'herdr',
    'workspace',
    'bridge',
    'ui',
    'projects',
    'usage',
    'models',
    'artifacts',
    'openArtifacts',
  ])
  .meta({ id: 'BridgeRequestScope' })

export type BridgeErrorPayload = z.infer<typeof BridgeErrorPayloadSchema>
export type BridgeHealthResponse = z.infer<typeof BridgeHealthResponseSchema>
export type BridgeInfo = z.infer<typeof BridgeInfoSchema>
export type BridgeNotificationSettings = z.infer<
  typeof BridgeNotificationSettingsSchema
>
export type BridgeNotificationChannel = z.infer<
  typeof BridgeNotificationChannelSchema
>
export type BridgeTestNotificationTarget = z.infer<
  typeof BridgeTestNotificationTargetSchema
>
export type BridgeTestNotificationResult = z.infer<
  typeof BridgeTestNotificationResultSchema
>

export type BridgeClientFrame =
  | {
      type: 'req'
      id: string
      scope: BridgeRequestScope
      payload: unknown
    }
  | {
      type: 'attachControl'
      payload: unknown
    }
  | { type: 'ping' }
  | { type: 'pong' }

function optionalPrintableStringSchema(field: string, maxLength: number) {
  return z
    .unknown()
    .transform((value, ctx): string | null | undefined => {
      if (value === undefined) return undefined
      if (value === null) return null
      if (typeof value !== 'string') {
        ctx.addIssue({
          code: 'custom',
          message: `${field} must be a string or null`,
        })
        return z.NEVER
      }
      const trimmed = value.trim()
      if (trimmed.length === 0) return null
      if (
        trimmed.length > maxLength ||
        PROTOCOL_CONTROL_CHARS_RE.test(trimmed)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `${field} must be <= ${maxLength} printable characters`,
        })
        return z.NEVER
      }
      return trimmed
    })
    .optional()
}

function optionalWebhookUrlSchema(field: string) {
  return optionalPrintableStringSchema(field, MAX_URL_LENGTH).transform(
    (trimmed, ctx): string | null | undefined => {
      if (trimmed === undefined || trimmed === null) return trimmed
      let parsed: URL
      try {
        parsed = new URL(trimmed)
      } catch {
        ctx.addIssue({
          code: 'custom',
          message: `${field} must be a valid http:// or https:// URL`,
        })
        return z.NEVER
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        ctx.addIssue({
          code: 'custom',
          message: `${field} must use https:// or http://`,
        })
        return z.NEVER
      }
      if (!parsed.hostname) {
        ctx.addIssue({
          code: 'custom',
          message: `${field} must include a host`,
        })
        return z.NEVER
      }
      if (parsed.username || parsed.password) {
        ctx.addIssue({
          code: 'custom',
          message: `${field} must not include embedded credentials`,
        })
        return z.NEVER
      }
      return trimmed
    },
  )
}

const optionalGroupSchema = optionalPrintableStringSchema(
  'barkGroup',
  MAX_GROUP_LENGTH,
)

function optionalSecretSchema(field: string) {
  return optionalPrintableStringSchema(field, MAX_SECRET_LENGTH)
}

function optionalBooleanField(field: string) {
  return z
    .boolean({
      error: `${field} must be a boolean`,
    })
    .optional()
}

const BridgeNotificationSettingsPatchSchema = z
  .object({
    barkEnabled: optionalBooleanField('barkEnabled'),
    barkUrl: optionalWebhookUrlSchema('barkUrl'),
    barkGroup: optionalGroupSchema,
    larkEnabled: optionalBooleanField('larkEnabled'),
    larkWebhookUrl: optionalWebhookUrlSchema('larkWebhookUrl'),
    larkWebhookSecret: optionalSecretSchema('larkWebhookSecret'),
    notifyOnBlocked: optionalBooleanField('notifyOnBlocked'),
    notifyOnTurnComplete: optionalBooleanField('notifyOnTurnComplete'),
  })
  .meta({ id: 'BridgeNotificationSettingsPatch' })

export function isValidBridgeRequestId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_REQUEST_ID_LENGTH &&
    !PROTOCOL_CONTROL_CHARS_RE.test(value)
  )
}

const BridgeRequestIdSchema = z.string().superRefine((value, ctx) => {
  if (!isValidBridgeRequestId(value)) {
    ctx.addIssue({
      code: 'custom',
      message: `Request id must be 1..${MAX_REQUEST_ID_LENGTH} printable characters`,
    })
  }
})

const BridgeRecordPayloadSchema = z.custom<Record<string, unknown>>(
  (val) => isPlainRecord(val),
  { message: 'payload must be a JSON object' },
)

const BridgeClientReqFrameSchema = z.object({
  type: z.literal('req'),
  id: z.unknown().superRefine((val, ctx) => {
    if (typeof val !== 'string') {
      ctx.addIssue({ code: 'custom', message: 'Request id must be a string' })
      return
    }
    const check = BridgeRequestIdSchema.safeParse(val)
    if (!check.success) {
      ctx.addIssue({
        code: 'custom',
        message: check.error.issues[0]!.message,
      })
    }
  }),
  scope: z.unknown().superRefine((val, ctx) => {
    if (!BridgeRequestScopeSchema.safeParse(val).success) {
      ctx.addIssue({
        code: 'custom',
        message: `Unsupported request scope: ${String(val)}`,
      })
    }
  }),
  payload: BridgeRecordPayloadSchema,
})

const BridgeClientAttachControlFrameSchema = z.object({
  type: z.literal('attachControl'),
  payload: z.custom<Record<string, unknown>>((val) => isPlainRecord(val), {
    message: 'attachControl payload must be an object',
  }),
})

const UTF8_ENCODER = new TextEncoder()

export function parseBridgeClientFrameFromRaw(raw: string): BridgeClientFrame {
  if (UTF8_ENCODER.encode(raw).byteLength > BRIDGE_MAX_JSON_BYTES) {
    throw new BridgeRpcError(
      'invalid_request',
      `Message exceeds ${BRIDGE_MAX_JSON_BYTES}-byte limit`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new BridgeRpcError('invalid_request', `Malformed JSON: ${detail}`)
  }
  if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') {
    throw new BridgeRpcError(
      'invalid_request',
      'Client frame must be a JSON object with a string type',
    )
  }
  switch (parsed.type) {
    case 'ping':
      return { type: 'ping' }
    case 'pong':
      return { type: 'pong' }
    case 'attachControl': {
      const result = BridgeClientAttachControlFrameSchema.safeParse(parsed)
      if (!result.success) {
        throw new BridgeRpcError(
          'invalid_request',
          result.error.issues[0]?.message ??
            'attachControl payload must be an object',
        )
      }
      return { type: 'attachControl', payload: result.data.payload }
    }
    case 'req': {
      if (
        typeof parsed.scope === 'string' &&
        (LOCAL_ONLY_HOST_SCOPES as readonly string[]).includes(parsed.scope)
      ) {
        throw new BridgeRpcError(
          'unauthorized',
          `Scope '${parsed.scope}' is restricted to local-electron-only`,
        )
      }
      const result = BridgeClientReqFrameSchema.safeParse(parsed)
      if (!result.success) {
        const first = result.error.issues[0]
        const message =
          first?.path[0] === 'payload'
            ? 'Request payload must be a JSON object'
            : (first?.message ?? 'Invalid request frame')
        throw new BridgeRpcError('invalid_request', message)
      }
      return {
        type: 'req',
        id: result.data.id as string,
        scope: result.data.scope as BridgeRequestScope,
        payload: result.data.payload,
      }
    }
    default:
      throw new BridgeRpcError(
        'invalid_request',
        `Unsupported client frame type: ${parsed.type}`,
      )
  }
}

export function validateBridgeNotificationSettingsPatch(
  value: unknown,
): Partial<BridgeNotificationSettings> {
  if (!isPlainRecord(value)) {
    throw new BridgeRpcError(
      'invalid_request',
      'saveNotificationSettings patch must be an object',
    )
  }
  const parsed = BridgeNotificationSettingsPatchSchema.safeParse(value)
  if (!parsed.success) {
    throw new BridgeRpcError(
      'invalid_request',
      parsed.error.issues[0]?.message ?? 'Invalid notification settings patch',
    )
  }
  const out: Partial<BridgeNotificationSettings> = {}
  if (parsed.data.barkEnabled !== undefined) {
    out.barkEnabled = parsed.data.barkEnabled
  }
  if (parsed.data.barkUrl !== undefined) {
    out.barkUrl = parsed.data.barkUrl
  }
  if (parsed.data.barkGroup !== undefined) {
    out.barkGroup = parsed.data.barkGroup
  }
  if (parsed.data.larkEnabled !== undefined) {
    out.larkEnabled = parsed.data.larkEnabled
  }
  if (parsed.data.larkWebhookUrl !== undefined) {
    out.larkWebhookUrl = parsed.data.larkWebhookUrl
  }
  if (parsed.data.larkWebhookSecret !== undefined) {
    out.larkWebhookSecret = parsed.data.larkWebhookSecret
  }
  if (parsed.data.notifyOnBlocked !== undefined) {
    out.notifyOnBlocked = parsed.data.notifyOnBlocked
  }
  if (parsed.data.notifyOnTurnComplete !== undefined) {
    out.notifyOnTurnComplete = parsed.data.notifyOnTurnComplete
  }
  return out
}

function validateBridgeTestNotificationTarget(
  value: unknown,
): BridgeTestNotificationTarget {
  if (value === undefined) return 'all'
  const parsed = BridgeTestNotificationTargetSchema.safeParse(value)
  if (!parsed.success) {
    throw new BridgeRpcError(
      'invalid_request',
      `Unsupported notification channel: ${String(value)}`,
    )
  }
  return parsed.data
}

export const bridgeRpcContract = defineRpcContract({
  scope: 'bridge',
  channel: 'bridge',
  label: 'bridge',
  methods: {
    getBridgeInfo: {
      exposure: 'bridge' as const,
      params: z.object({ method: z.literal('getBridgeInfo') }),
      result: BridgeInfoSchema,
    },
    getNotificationSettings: {
      exposure: 'bridge' as const,
      params: z.object({ method: z.literal('getNotificationSettings') }),
      result: BridgeNotificationSettingsSchema,
    },
    saveNotificationSettings: {
      exposure: 'bridge' as const,
      swift: { unlabeledFirstParam: true },
      params: z.object({
        method: z.literal('saveNotificationSettings'),
        patch: z
          .unknown()
          .transform((val, ctx) => {
            try {
              return validateBridgeNotificationSettingsPatch(val)
            } catch (error) {
              ctx.addIssue({
                code: 'custom',
                message: error instanceof Error ? error.message : String(error),
              })
              return z.NEVER
            }
          })
          .meta({
            'x-swift-type': 'VelaProtocol.BridgeNotificationSettingsPatch',
            'x-swift-optional': false,
          }),
      }),
      result: BridgeNotificationSettingsSchema,
    },
    testNotification: {
      exposure: 'bridge' as const,
      swift: { timeoutSeconds: 30 },
      params: z.object({
        method: z.literal('testNotification'),
        channel: z
          .unknown()
          .optional()
          .transform((val, ctx) => {
            try {
              return validateBridgeTestNotificationTarget(val)
            } catch (error) {
              ctx.addIssue({
                code: 'custom',
                message: error instanceof Error ? error.message : String(error),
              })
              return z.NEVER
            }
          })
          .meta({
            'x-swift-type': 'VelaProtocol.BridgeNotificationChannel?',
            'x-swift-optional': true,
            'x-swift-default': 'nil',
          }),
      }),
      result: BridgeTestNotificationResultSchema,
    },
  },
  models: {
    BridgeErrorCode: BridgeErrorCodeSchema,
    BridgeErrorPayload: BridgeErrorPayloadSchema,
    BridgeHealthResponse: BridgeHealthResponseSchema,
    BridgeInfo: BridgeInfoSchema,
    BridgeNotificationSettings: BridgeNotificationSettingsSchema,
    BridgeNotificationChannel: BridgeNotificationChannelSchema,
    BridgeTestNotificationTarget: BridgeTestNotificationTargetSchema,
    BridgeTestNotificationResult: BridgeTestNotificationResultSchema,
    BridgeRequestScope: BridgeRequestScopeSchema,
  },
})

export type BridgeContractRequest = InferContractParamsUnion<
  typeof bridgeRpcContract.methods
>
