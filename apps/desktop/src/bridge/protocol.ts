/**
 * Locked wire-protocol types, boundary validators, and canonical error mapping
 * for the Vela Host Bridge (`/v1/health`, `/v1/ws`).
 * Mirrors `apps/mobile/Packages/VelaMobile/Sources/VelaProtocol/BridgeModels.swift`.
 */

import { HcReplyError } from '../main/herdr/client.ts'
import { isRecord } from '../main/herdr/model.ts'
import { ProjectConflictError } from '../main/projects/approval-lock.ts'
import { ProjectP2PError } from '../main/projects/p2p-delivery.ts'
import {
  BRIDGE_DEFAULT_HOST,
  BRIDGE_DEFAULT_PORT,
  BRIDGE_MAX_JSON_BYTES,
  type BridgeClientFrame,
  type BridgeErrorPayload,
  type BridgeHealthResponse,
  type BridgeInfo,
  type BridgeNotificationChannel,
  type BridgeNotificationSettings,
  type BridgeTestNotificationResult,
  type BridgeTestNotificationTarget,
  isValidBridgeRequestId,
  parseBridgeClientFrameFromRaw,
  validateBridgeNotificationSettingsPatch,
} from '../shared/protocol/bridge-contract.ts'
import {
  type BridgeRequestScope,
  BridgeRpcError,
} from '../shared/protocol/methods.ts'

export {
  BRIDGE_DEFAULT_HOST,
  BRIDGE_DEFAULT_PORT,
  BRIDGE_MAX_JSON_BYTES,
  type BridgeClientFrame,
  type BridgeErrorPayload,
  type BridgeHealthResponse,
  type BridgeInfo,
  type BridgeNotificationChannel,
  type BridgeNotificationSettings,
  type BridgeRequestScope,
  BridgeRpcError,
  type BridgeTestNotificationResult,
  type BridgeTestNotificationTarget,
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

export function toBridgeErrorPayload(error: unknown): BridgeErrorPayload {
  if (error instanceof BridgeRpcError) {
    return { code: error.code, message: error.message }
  }
  if (error instanceof ProjectConflictError) {
    return {
      code: 'invalid_request',
      message: error.message,
      status: 409,
      conflictCode: error.code,
      reason: error.reason,
    }
  }
  if (error instanceof ProjectP2PError) {
    return {
      code: error.bridgeErrorCode,
      message: error.message,
      status: error.statusCode,
      p2pCode: error.code,
    }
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
  return isValidBridgeRequestId(parsed.id) ? parsed.id : null
}

export function parseBridgeClientFrame(raw: string): BridgeClientFrame {
  return parseBridgeClientFrameFromRaw(raw)
}

export function validateNotificationSettingsPatch(
  value: unknown,
): BridgeNotificationSettingsPatch {
  return validateBridgeNotificationSettingsPatch(value)
}
