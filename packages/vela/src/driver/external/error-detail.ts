import { stripVTControlCharacters } from 'node:util'
import type { ZodError } from 'zod'

const MAX_ERROR_DETAIL = 300
const MAX_SCAN_LENGTH = 8192
const MAX_ZOD_SUMMARY = 120
const MAX_ZOD_ISSUES = 3
const SAFE_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/
const REDACTED = '[redacted]'

// Disjoint alternatives keep matching linear while consuming a whole `[redacted]`
// marker so subsequent passes do not re-redact up to the closing `]`.
const HEADER_VALUE =
  '(?:\\[redacted\\]|\\[(?!redacted\\])|[^\\s,;)\'"}\\[\\]])+'
const KV_VALUE = '(?:\\[redacted\\]|\\[(?!redacted\\])|[^\\s&;,)\'"}\\[\\]])+'
// Disjoint escape-aware units (`\x` or trailing `\` at `$` vs non-quote/backslash)
// keep matching linear and cover escaped quotes plus truncated/unclosed values.
const QUOTED_VALUE =
  '\'((?:\\\\(?:[\\s\\S]|$)|[^\'\\\\])+)(\'|$)|"((?:\\\\(?:[\\s\\S]|$)|[^"\\\\])+)("|$)'
const SECRET_KEYS = [
  'api[_-]?key',
  'access[_-]?key',
  'secret[_-]?key',
  'access[_-]?token',
  'refresh[_-]?token',
  'id[_-]?token',
  'auth[_-]?token',
  'session[_-]?token',
  'client[_-]?secret',
  'private[_-]?key',
  'credential',
  'secret',
  'token',
  'password',
  'passwd',
].join('|')
const SAFE_STATUS_KEY = /(?:^|[_-])(?:token|secret)$/i
const SAFE_STATUS_WORDS = new Set([
  'expired',
  'invalid',
  'invalid_client',
  'invalid_grant',
  'invalid_token',
  'missing',
  'required',
  'revoked',
])

const AUTH_HEADER_RE = new RegExp(
  `(["']?\\b(?:proxy-)?authorization["']?\\s*[:=]\\s*(?:["']?(?:bearer|basic|token)\\s+)?)(?:${QUOTED_VALUE}|(${HEADER_VALUE})(["']?))`,
  'gi',
)
const COOKIE_HEADER_RE = new RegExp(
  `(["']?\\b(?:set-)?cookie["']?\\s*[:=]\\s*["']?)(${HEADER_VALUE}(?:\\s*;\\s*[A-Za-z0-9_.-]+=${HEADER_VALUE})*)(["']?)`,
  'gi',
)
const API_KEY_HEADER_RE = new RegExp(
  `(["']?\\b(?:x-api-key|x-auth-token|x-goog-api-key)["']?\\s*[:=]\\s*)(?:${QUOTED_VALUE}|(${HEADER_VALUE})(["']?))`,
  'gi',
)
const BEARER_RE = new RegExp(
  `\\b(bearer)\\s+(?!token\\b|auth(?:entication|orization)?\\b)(${HEADER_VALUE})`,
  'gi',
)
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@:]+(?::[^/\s@]+)?@/gi
const KEY_VALUE_RE = new RegExp(
  `(["']?)(?<![a-z0-9_-])((?:[a-z0-9_-]*[_-])?(?:${SECRET_KEYS}))(["']?\\s*)([:=])(\\s*)(?:${QUOTED_VALUE}|(${KV_VALUE})(["']?))`,
  'gi',
)
const QUOTED_KEY_VALUE_RE = new RegExp(
  `((?<![a-z0-9_-])(?:[a-z0-9_-]*[_-])?(?:${SECRET_KEYS})\\s+)(?:${QUOTED_VALUE})`,
  'gi',
)
const QUERY_KEY_RE = new RegExp(`((?:^|[\\s?&,(])key=)(${KV_VALUE})`, 'gi')
const JSON_KEY_RE = /(["']key["']\s*:\s*["'])[^"']*(["'])/gi
const KNOWN_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g

function redactWrapped(
  match: string,
  prefix: string,
  value: string,
  suffix: string,
): string {
  return value === REDACTED ? match : `${prefix}${REDACTED}${suffix}`
}

function redactQuoted(
  match: string,
  prefix: string,
  single: string | undefined,
  singleClose: string | undefined,
  double: string | undefined,
  doubleClose: string | undefined,
): string {
  const isSingle = single !== undefined
  const value = isSingle ? single : double
  if (value === REDACTED) return match
  const quote = isSingle ? "'" : '"'
  const close = isSingle ? (singleClose ?? '') : (doubleClose ?? '')
  return `${prefix}${quote}${REDACTED}${close}`
}

function redactQuotedOrWrapped(
  match: string,
  prefix: string,
  single: string | undefined,
  singleClose: string | undefined,
  double: string | undefined,
  doubleClose: string | undefined,
  bare: string | undefined,
  bareClose: string | undefined,
): string {
  return single !== undefined || double !== undefined
    ? redactQuoted(match, prefix, single, singleClose, double, doubleClose)
    : redactWrapped(match, prefix, bare ?? '', bareClose ?? '')
}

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
    const ordered = secrets
      .filter((secret): secret is string => Boolean(secret))
      .sort((a, b) => b.length - a.length)
    for (const secret of ordered) {
      const escaped = JSON.stringify(secret).slice(1, -1)
      const doubleEscaped = JSON.stringify(escaped).slice(1, -1)
      if (doubleEscaped !== escaped)
        text = text.replaceAll(doubleEscaped, REDACTED)
      if (escaped !== secret) text = text.replaceAll(escaped, REDACTED)
      text = text.replaceAll(secret, REDACTED)
    }
  }
  text = stripVTControlCharacters(text)
    .replace(/[\p{Cc}\uFFF9-\uFFFB]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(AUTH_HEADER_RE, redactQuotedOrWrapped)
    .replace(COOKIE_HEADER_RE, redactWrapped)
    .replace(API_KEY_HEADER_RE, redactQuotedOrWrapped)
    .replace(BEARER_RE, (match, scheme: string, value: string) =>
      value === REDACTED ? match : `${scheme} ${REDACTED}`,
    )
    .replace(URL_USERINFO_RE, '$1[redacted]@')
    .replace(
      KEY_VALUE_RE,
      (
        match,
        keyQuote: string,
        key: string,
        afterKey: string,
        sep: string,
        afterSep: string,
        single: string | undefined,
        singleClose: string | undefined,
        double: string | undefined,
        doubleClose: string | undefined,
        bare: string | undefined,
        bareClose: string | undefined,
      ) => {
        const prefix = `${keyQuote}${key}${afterKey}${sep}${afterSep}`
        if (single !== undefined || double !== undefined)
          return redactQuoted(
            match,
            prefix,
            single,
            singleClose,
            double,
            doubleClose,
          )
        const value = bare ?? ''
        if (value === REDACTED) return match
        const keyQuoted = Boolean(keyQuote && afterKey.startsWith(keyQuote))
        if (
          sep === ':' &&
          !keyQuoted &&
          SAFE_STATUS_KEY.test(key) &&
          SAFE_STATUS_WORDS.has(value.toLowerCase())
        )
          return match
        return `${prefix}${REDACTED}${bareClose ?? ''}`
      },
    )
    .replace(QUOTED_KEY_VALUE_RE, redactQuoted)
    .replace(QUERY_KEY_RE, (match, prefix: string, value: string) =>
      value === REDACTED ? match : `${prefix}${REDACTED}`,
    )
    .replace(JSON_KEY_RE, '$1[redacted]$2')
    .replace(KNOWN_TOKEN_RE, REDACTED)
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
