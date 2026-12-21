/**
 * Shared Zod v4 schema primitives and leaf wire types used across host contracts.
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { HERDR_CONNECTION_STATES } from './methods.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control characters in protocol strings
export const PROTOCOL_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const HerdrConnectionStateSchema = z
  .enum(HERDR_CONNECTION_STATES)
  .meta({ id: 'HerdrConnectionState' })
