import { stripVTControlCharacters } from 'node:util'
import type { ZodError } from 'zod'

const MAX_ERROR_DETAIL = 300
const MAX_SCAN_LENGTH = 8192
const MAX_ZOD_SUMMARY = 120
const MAX_ZOD_ISSUES = 3
const SAFE_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  let end = Math.max(0, maxLength - 1)
  if (end > 0) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return `${text.slice(0, end).trimEnd()}…`
}

/**
 * Normalizes an upstream driver error snippet into a bounded single-line string
 * while redacting credentials, tokens, authorization headers and known secrets.
 */
export function sanitizeErrorDetail(
  value: unknown,
  secrets?: readonly (string | undefined)[],
  maxLength = MAX_ERROR_DETAIL,
): string | undefined {
  if (typeof value !== 'string') return undefined
  const scanLimit = Math.max(MAX_SCAN_LENGTH, maxLength * 4)
  let text = value.length > scanLimit ? value.slice(0, scanLimit) : value
  if (secrets) {
    for (const secret of secrets) {
      if (!secret) continue
      const escaped = JSON.stringify(secret).slice(1, -1)
      if (escaped !== secret) text = text.replaceAll(escaped, '[redacted]')
      text = text.replaceAll(secret, '[redacted]')
    }
  }
  text = stripVTControlCharacters(text)
    .replace(/[\p{Cc}\uFFF9-\uFFFB]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(
      /(["']?\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s,;)'"}\]]+(["']?)/gi,
      '$1[redacted]$2',
    )
    .replace(
      /(["']?\b(?:set-)?cookie["']?\s*[:=]\s*["']?)[^\s,;)'"}\]]+(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s,;)'"}\]]+)*(["']?)/gi,
      '$1[redacted]$2',
    )
    .replace(
      /(["']?\b(?:x-api-key|x-auth-token|x-goog-api-key)["']?\s*[:=]\s*["']?)[^\s,;)'"}\]]+(["']?)/gi,
      '$1[redacted]$2',
    )
    .replace(
      /\b(bearer)\s+(?!token\b|auth(?:entication|orization)?\b)[^\s,;)'"}\]]+/gi,
      '$1 [redacted]',
    )
    .replace(
      /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@:]+(?::[^/\s@]+)?@/gi,
      '$1[redacted]@',
    )
    .replace(
      /(["']?\b(?:[a-z0-9_-]*[_-])?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|secret|token|password|passwd)["']?\s*[:=]\s*["']?)[^\s&;,)'"}\]]+(["']?)/gi,
      '$1[redacted]$2',
    )
    .replace(/((?:^|[\s?&,(])key=)[^\s&;,)'"}\]]+/gi, '$1[redacted]')
    .replace(/(["']key["']\s*:\s*["'])[^"']*(["'])/gi, '$1[redacted]$2')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
      '[redacted]',
    )
  if (!text) return undefined
  return truncate(text, maxLength)
}

function collectErrorParts(value: unknown, depth = 0): string[] {
  if (depth > 3 || value == null) return []
  if (typeof value === 'string') return [value]
  if (Array.isArray(value))
    return value.flatMap((item) => collectErrorParts(item, depth + 1))
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    return [
      ...collectErrorParts(record.message, depth + 1),
      ...collectErrorParts(record.error, depth + 1),
      ...collectErrorParts(record.additionalDetails, depth + 1),
    ]
  }
  return []
}

export function extractErrorDetail(
  value: unknown,
  secrets?: readonly (string | undefined)[],
  maxLength = MAX_ERROR_DETAIL,
): string | undefined {
  const unique = [
    ...new Set(
      collectErrorParts(value)
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ]
  if (!unique.length) return undefined
  return sanitizeErrorDetail(unique.join('; '), secrets, maxLength)
}

export function formatErrorMap(
  value: unknown,
  secrets?: readonly (string | undefined)[],
): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined
  const entries: string[] = []
  for (const [key, item] of Object.entries(value)) {
    const detail = extractErrorDetail(item, secrets)
    if (detail) entries.push(`${key}: ${detail}`)
  }
  return entries.length
    ? sanitizeErrorDetail(entries.join('; '), secrets)
    : undefined
}

/** Formats a Zod validation error into a concise field-level summary without echoing values. */
export function zodErrorMessage(
  prefix: string,
  error: ZodError,
  suffix?: string,
): string {
  const fields = error.issues.slice(0, MAX_ZOD_ISSUES).map((issue) => {
    const path = issue.path
      .map((segment) =>
        typeof segment === 'number'
          ? `[${segment}]`
          : typeof segment === 'string' && SAFE_SEGMENT.test(segment)
            ? segment
            : '<key>',
      )
      .join('.')
      .replaceAll('.[', '[')
    return path ? `${path}: ${issue.code}` : issue.code
  })
  const summary = sanitizeErrorDetail(
    [...new Set(fields)].join(', '),
    undefined,
    MAX_ZOD_SUMMARY,
  )
  const head = summary ? `${prefix} (${summary})` : prefix
  return suffix ? `${head}. ${suffix}` : head
}
