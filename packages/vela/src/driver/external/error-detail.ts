import { stripVTControlCharacters } from 'node:util'
import type { ZodError } from 'zod'

const MAX_ERROR_DETAIL = 200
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

const KNOWN_AUTH_SCHEME =
  '(?:bearer|basic|token|apikey|api[_-]key|oauth|digest|negotiate|hoba|mutual|vapid|aws4-hmac-sha256|ssws)'
const AUTH_HEADER_RE = new RegExp(
  `(["']?\\b(?:proxy-)?authorization["']?\\s*[:=]\\s*)(?:(["']?${KNOWN_AUTH_SCHEME}\\s+)(?:${QUOTED_VALUE}|(${HEADER_VALUE})(["']?))|${QUOTED_VALUE}|(${HEADER_VALUE})(?:\\s+(?:${QUOTED_VALUE}|(${HEADER_VALUE})))?(["']?))`,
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
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@?#]+@/gi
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

function redactQuotedOrBare(
  match: string,
  prefix: string,
  single: string | undefined,
  singleClose: string | undefined,
  double: string | undefined,
  doubleClose: string | undefined,
  bare?: string,
  bareClose?: string,
): string {
  if (single !== undefined || double !== undefined) {
    const isSingle = single !== undefined
    const val = isSingle ? single : double
    if (val === REDACTED) return match
    return `${prefix}${isSingle ? "'" : '"'}${REDACTED}${isSingle ? (singleClose ?? '') : (doubleClose ?? '')}`
  }
  return bare === REDACTED ? match : `${prefix}${REDACTED}${bareClose ?? ''}`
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
 * Bounded fallback scrubber for unknown/unclassified wire error excerpts (<= 200 chars).
 * Redacts credentials, tokens, authorization headers, and explicit caller secrets.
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
    for (const secret of secrets
      .filter((s): s is string => Boolean(s))
      .sort((a, b) => b.length - a.length)) {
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
    .replace(
      AUTH_HEADER_RE,
      (
        m,
        head,
        scheme,
        s1,
        sc1,
        d1,
        dc1,
        b1,
        bc1,
        s2,
        sc2,
        d2,
        dc2,
        b2,
        s3,
        _sc3,
        d3,
        _dc3,
        b3,
        bc2,
      ) => {
        if (scheme !== undefined)
          return redactQuotedOrBare(
            m,
            `${head}${scheme}`,
            s1,
            sc1,
            d1,
            dc1,
            b1,
            bc1,
          )
        if (s2 !== undefined || d2 !== undefined)
          return redactQuotedOrBare(m, head, s2, sc2, d2, dc2)
        if (b3 !== undefined || s3 !== undefined || d3 !== undefined)
          return `${head}${REDACTED}${bc2 ?? ''}`
        return redactQuotedOrBare(
          m,
          head,
          undefined,
          undefined,
          undefined,
          undefined,
          b2,
          bc2,
        )
      },
    )
    .replace(COOKIE_HEADER_RE, (m, p, v, s) =>
      v === REDACTED ? m : `${p}${REDACTED}${s}`,
    )
    .replace(API_KEY_HEADER_RE, redactQuotedOrBare)
    .replace(BEARER_RE, (m, scheme: string, v: string) =>
      v === REDACTED ? m : `${scheme} ${REDACTED}`,
    )
    .replace(URL_USERINFO_RE, '$1[redacted]@')
    .replace(KEY_VALUE_RE, (m, q, k, ak, sep, asep, s, sc, d, dc, b, bc) => {
      const prefix = `${q}${k}${ak}${sep}${asep}`
      if (
        s === undefined &&
        d === undefined &&
        sep === ':' &&
        !(q && ak.startsWith(q)) &&
        SAFE_STATUS_KEY.test(k) &&
        SAFE_STATUS_WORDS.has((b ?? '').toLowerCase())
      )
        return m
      return redactQuotedOrBare(m, prefix, s, sc, d, dc, b, bc)
    })
    .replace(QUOTED_KEY_VALUE_RE, redactQuotedOrBare)
    .replace(QUERY_KEY_RE, (m, p: string, v: string) =>
      v === REDACTED ? m : `${p}${REDACTED}`,
    )
    .replace(JSON_KEY_RE, '$1[redacted]$2')
    .replace(KNOWN_TOKEN_RE, REDACTED)
  return text ? truncate(text, maxLength) : undefined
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
  return unique.length
    ? sanitizeErrorDetail(unique.join('; '), secrets, maxLength)
    : undefined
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
