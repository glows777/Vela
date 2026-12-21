/**
 * Locked wire-protocol types, boundary validators, and canonical error mapping
 * for the Vela Host Bridge (`/v1/health`, `/v1/ws`).
 * Mirrors `apps/mobile/Packages/VelaMobile/Sources/VelaProtocol/BridgeModels.swift`.
 */

import { HcReplyError } from '../main/herdr/client.ts'
import { isRecord } from '../main/herdr/model.ts'
import type { HerdrConnectionState } from '../shared/herdr.ts'

export const BRIDGE_DEFAULT_HOST = '127.0.0.1'
export const BRIDGE_DEFAULT_PORT = 4747
/** Allows 8 MiB raw `terminal.put` payloads encoded as base64 plus JSON envelope overhead. */
export const BRIDGE_MAX_JSON_BYTES = 16 * 1024 * 1024

const MAX_REQUEST_ID_LENGTH = 128
const MAX_URL_LENGTH = 2048
const MAX_GROUP_LENGTH = 128
const MAX_SECRET_LENGTH = 512
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in protocol strings
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

export type BridgeErrorCode =
  | 'unauthorized'
  | 'invalid_request'
  | 'not_configured'
  | 'herdr_error'
  | 'internal_error'

export type BridgeErrorPayload = {
  code: BridgeErrorCode
  message: string
}

export type BridgeHealthResponse = {
  ok: true
  bridgeVersion: string
  serverId: string
  serverName: string
  coreVersion: string | null
  coreName: string | null
  connection: HerdrConnectionState
}

export type BridgeInfo = {
  bridgeVersion: string
  serverId: string
  serverName: string
  coreVersion: string | null
  coreName: string | null
  connection: HerdrConnectionState
  velaDaemonConnected: boolean
  connectedClients: number
  uptimeMs: number
}

export type BridgeNotificationSettings = {
  barkEnabled: boolean
  barkUrl: string | null
  barkGroup: string | null
  larkEnabled: boolean
  larkWebhookUrl: string | null
  larkWebhookSecret?: string | null
  notifyOnBlocked: boolean
  notifyOnTurnComplete: boolean
}

export type BridgeNotificationSettingsPatch =
  Partial<BridgeNotificationSettings>

export function sanitizeNotificationSettingsForWire(
  settings: BridgeNotificationSettings,
): Omit<BridgeNotificationSettings, 'larkWebhookSecret'> {
  return {
    barkEnabled: settings.barkEnabled,
    barkUrl: settings.barkUrl,
    barkGroup: settings.barkGroup,
    larkEnabled: settings.larkEnabled,
    larkWebhookUrl: settings.larkWebhookUrl,
    notifyOnBlocked: settings.notifyOnBlocked,
    notifyOnTurnComplete: settings.notifyOnTurnComplete,
  }
}

export const DEFAULT_BRIDGE_NOTIFICATION_SETTINGS: BridgeNotificationSettings =
  {
    barkEnabled: false,
    barkUrl: null,
    barkGroup: 'Vela',
    larkEnabled: false,
    larkWebhookUrl: null,
    notifyOnBlocked: true,
    notifyOnTurnComplete: true,
  }

export type BridgeNotificationChannel = 'bark' | 'lark'

export type BridgeTestNotificationTarget = BridgeNotificationChannel | 'all'

export type BridgeTestNotificationResult = {
  ok: boolean
  delivered: BridgeNotificationChannel[]
  errors: Array<{ channel: BridgeNotificationChannel; message: string }>
}

export type BridgeRequestScope = 'herdr' | 'workspace' | 'bridge' | 'ui'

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

export class BridgeRpcError extends Error {
  readonly code: BridgeErrorCode

  constructor(code: BridgeErrorCode, message: string) {
    super(message)
    this.name = 'BridgeRpcError'
    this.code = code
  }
}

export function toBridgeErrorPayload(error: unknown): BridgeErrorPayload {
  if (error instanceof BridgeRpcError) {
    return { code: error.code, message: error.message }
  }
  if (error instanceof HcReplyError) {
    return { code: 'herdr_error', message: error.message }
  }
  if (
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof SyntaxError
  ) {
    return { code: 'invalid_request', message: error.message }
  }
  if (error instanceof Error) {
    return {
      code: 'internal_error',
      message: error.message || 'Internal bridge error',
    }
  }
  return { code: 'internal_error', message: String(error) }
}

function isValidRequestId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_REQUEST_ID_LENGTH &&
    !CONTROL_CHARS_RE.test(value)
  )
}

function assertRequestId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BridgeRpcError('invalid_request', 'Request id must be a string')
  }
  if (!isValidRequestId(value)) {
    throw new BridgeRpcError(
      'invalid_request',
      `Request id must be 1..${MAX_REQUEST_ID_LENGTH} printable characters`,
    )
  }
  return value
}

/**
 * Best-effort extraction of a valid request `id` from a malformed `type === "req"`
 * JSON frame so the server can fail fast with a correlated `invalid_request` response.
 */
export function extractClientRequestId(raw: string): string | null {
  if (Buffer.byteLength(raw, 'utf8') > BRIDGE_MAX_JSON_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.type !== 'req') return null
  return isValidRequestId(parsed.id) ? parsed.id : null
}

function assertScope(value: unknown): BridgeRequestScope {
  if (
    value === 'herdr' ||
    value === 'workspace' ||
    value === 'bridge' ||
    value === 'ui'
  ) {
    return value
  }
  throw new BridgeRpcError(
    'invalid_request',
    `Unsupported request scope: ${String(value)}`,
  )
}

export function parseBridgeClientFrame(raw: string): BridgeClientFrame {
  if (Buffer.byteLength(raw, 'utf8') > BRIDGE_MAX_JSON_BYTES) {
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
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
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
    case 'attachControl':
      if (!isRecord(parsed.payload)) {
        throw new BridgeRpcError(
          'invalid_request',
          'attachControl payload must be an object',
        )
      }
      return { type: 'attachControl', payload: parsed.payload }
    case 'req': {
      const id = assertRequestId(parsed.id)
      const scope = assertScope(parsed.scope)
      if (!isRecord(parsed.payload)) {
        throw new BridgeRpcError(
          'invalid_request',
          'Request payload must be a JSON object',
        )
      }
      return { type: 'req', id, scope, payload: parsed.payload }
    }
    default:
      throw new BridgeRpcError(
        'invalid_request',
        `Unsupported client frame type: ${parsed.type}`,
      )
  }
}

function validateOptionalWebhookUrl(
  value: unknown,
  field: string,
): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new BridgeRpcError(
      'invalid_request',
      `${field} must be a string or null`,
    )
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > MAX_URL_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
    throw new BridgeRpcError(
      'invalid_request',
      `${field} must be <= ${MAX_URL_LENGTH} printable characters`,
    )
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new BridgeRpcError(
      'invalid_request',
      `${field} must be a valid http:// or https:// URL`,
    )
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BridgeRpcError(
      'invalid_request',
      `${field} must use https:// or http://`,
    )
  }
  if (!parsed.hostname) {
    throw new BridgeRpcError('invalid_request', `${field} must include a host`)
  }
  if (parsed.username || parsed.password) {
    throw new BridgeRpcError(
      'invalid_request',
      `${field} must not include embedded credentials`,
    )
  }
  return trimmed
}

function validateOptionalGroup(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new BridgeRpcError(
      'invalid_request',
      'barkGroup must be a string or null',
    )
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > MAX_GROUP_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
    throw new BridgeRpcError(
      'invalid_request',
      `barkGroup must be <= ${MAX_GROUP_LENGTH} printable characters`,
    )
  }
  return trimmed
}

function validateOptionalSecret(
  value: unknown,
  field: string,
): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new BridgeRpcError(
      'invalid_request',
      `${field} must be a string or null`,
    )
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > MAX_SECRET_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
    throw new BridgeRpcError(
      'invalid_request',
      `${field} must be <= ${MAX_SECRET_LENGTH} printable characters`,
    )
  }
  return trimmed
}

function assertOptionalBool(
  value: unknown,
  field: string,
): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new BridgeRpcError('invalid_request', `${field} must be a boolean`)
  }
  return value
}

export function validateNotificationSettingsPatch(
  value: unknown,
): BridgeNotificationSettingsPatch {
  if (!isRecord(value)) {
    throw new BridgeRpcError(
      'invalid_request',
      'saveNotificationSettings patch must be an object',
    )
  }
  const out: BridgeNotificationSettingsPatch = {}
  const barkEnabled = assertOptionalBool(value.barkEnabled, 'barkEnabled')
  if (barkEnabled !== undefined) out.barkEnabled = barkEnabled
  const barkUrl = validateOptionalWebhookUrl(value.barkUrl, 'barkUrl')
  if (barkUrl !== undefined) out.barkUrl = barkUrl
  const barkGroup = validateOptionalGroup(value.barkGroup)
  if (barkGroup !== undefined) out.barkGroup = barkGroup
  const larkEnabled = assertOptionalBool(value.larkEnabled, 'larkEnabled')
  if (larkEnabled !== undefined) out.larkEnabled = larkEnabled
  const larkWebhookUrl = validateOptionalWebhookUrl(
    value.larkWebhookUrl,
    'larkWebhookUrl',
  )
  if (larkWebhookUrl !== undefined) out.larkWebhookUrl = larkWebhookUrl
  const larkWebhookSecret = validateOptionalSecret(
    value.larkWebhookSecret,
    'larkWebhookSecret',
  )
  if (larkWebhookSecret !== undefined) {
    out.larkWebhookSecret = larkWebhookSecret
  }
  const notifyOnBlocked = assertOptionalBool(
    value.notifyOnBlocked,
    'notifyOnBlocked',
  )
  if (notifyOnBlocked !== undefined) out.notifyOnBlocked = notifyOnBlocked
  const notifyOnTurnComplete = assertOptionalBool(
    value.notifyOnTurnComplete,
    'notifyOnTurnComplete',
  )
  if (notifyOnTurnComplete !== undefined) {
    out.notifyOnTurnComplete = notifyOnTurnComplete
  }
  return out
}

export function validateTestNotificationTarget(
  value: unknown,
): BridgeTestNotificationTarget {
  if (value === undefined) return 'all'
  if (value === 'bark' || value === 'lark' || value === 'all') {
    return value
  }
  throw new BridgeRpcError(
    'invalid_request',
    `Unsupported notification channel: ${String(value)}`,
  )
}
