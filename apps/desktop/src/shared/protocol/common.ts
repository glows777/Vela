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

export function isValidGitRef(raw: string): boolean {
  const trimmed = raw.trim()
  return !(
    !trimmed ||
    trimmed.length > 256 ||
    PROTOCOL_CONTROL_CHARS_RE.test(trimmed) ||
    /\s/.test(trimmed) ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    /[~^:?*[\\]/.test(trimmed) ||
    trimmed.split('/').some((seg) => seg === '.' || seg.endsWith('.lock'))
  )
}

export const HerdrConnectionStateSchema = z
  .enum(HERDR_CONNECTION_STATES)
  .meta({ id: 'HerdrConnectionState' })
