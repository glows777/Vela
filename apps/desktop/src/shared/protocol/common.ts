/**
 * Shared Zod v4 schema primitives and leaf wire types used across host contracts.
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { z } from 'zod'
import { HERDR_CONNECTION_STATES } from './methods.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control characters in protocol strings
export const PROTOCOL_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

const DEFAULT_MAX_IDENTIFIER_LENGTH = 256
const DEFAULT_MAX_RELATIVE_PATH_LENGTH = 4096
const UTF8_ENCODER = new TextEncoder()

/** Returns UTF-8 byte length without relying on Node-only `Buffer` globals. */
export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength
}

/**
 * Parses a tagged union by dispatching on `discriminator` with explicit
 * missing/unsupported error messages while preserving branch validation issues.
 */
export function taggedUnionSchema<T>(options: {
  getTag: (raw: unknown) => string | null
  missingError: string
  unsupportedError: (tag: string) => string
  branches: Readonly<Record<string, z.ZodType<T>>>
}): z.ZodType<T> {
  return z.unknown().transform((raw, ctx): T => {
    const tag = options.getTag(raw)
    if (tag === null) {
      ctx.addIssue({ code: 'custom', message: options.missingError })
      return z.NEVER
    }
    const branch = Object.hasOwn(options.branches, tag)
      ? options.branches[tag]
      : undefined
    if (!branch) {
      ctx.addIssue({ code: 'custom', message: options.unsupportedError(tag) })
      return z.NEVER
    }
    const parsed = branch.safeParse(raw)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: 'custom',
          message: issue.message,
          path: issue.path,
        })
      }
      return z.NEVER
    }
    return parsed.data
  })
}

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function boundedStringSchema(
  label: string,
  maxLen = DEFAULT_MAX_IDENTIFIER_LENGTH,
  options?: { allowEmpty?: boolean },
) {
  const allowEmpty = options?.allowEmpty ?? false
  return z
    .string({ error: `${label} must be a string` })
    .superRefine((val, ctx) => {
      if ((!allowEmpty && val.length === 0) || val.length > maxLen) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} must be ${allowEmpty ? 0 : 1}..${maxLen} characters`,
        })
        return
      }
      if (PROTOCOL_CONTROL_CHARS_RE.test(val)) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} contains forbidden control characters`,
        })
      }
    })
}

export function identifierSchema(
  label: string,
  maxLen = DEFAULT_MAX_IDENTIFIER_LENGTH,
) {
  return boundedStringSchema(label, maxLen)
}

export function relativePathSchema(
  label = 'path',
  maxLen = DEFAULT_MAX_RELATIVE_PATH_LENGTH,
) {
  return z
    .string({ error: `${label} must be a string` })
    .superRefine((raw, ctx) => {
      if (raw.length === 0 || raw.length > maxLen) {
        ctx.addIssue({
          code: 'custom',
          message: `${label} must be 1..${maxLen} characters`,
        })
        return
      }
      if (PROTOCOL_CONTROL_CHARS_RE.test(raw) || raw.includes('\\')) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid ${label}: contains forbidden characters`,
        })
        return
      }
      if (raw.startsWith('/')) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid ${label}: absolute paths are not allowed`,
        })
        return
      }
      const segments = raw.split('/')
      for (const segment of segments) {
        if (segment === '' || segment === '.' || segment === '..') {
          ctx.addIssue({
            code: 'custom',
            message: `Invalid ${label}: path traversal or empty segment`,
          })
          return
        }
      }
    })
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

/**
 * Branded integer millisecond timestamp schema. Emits JSON Schema `format: "int64"`
 * so Swift protocol codegen emits `Int64` automatically without a manual field table.
 */
export function timestampMs(options?: {
  error?: string
  min?: number
  minError?: string
}) {
  const base = options?.error
    ? z.number({ error: options.error }).int({ error: options.error })
    : z.number().int()
  const bounded =
    options?.min !== undefined
      ? base.min(
          options.min,
          options.minError ? { error: options.minError } : undefined,
        )
      : base
  return bounded.meta({ format: 'int64' })
}

/** Shared Swift case names for boolean `ok` discriminated-union results. */
export const OK_ERROR_SWIFT_CASES = {
  true: 'ok',
  false: 'error',
} as const
