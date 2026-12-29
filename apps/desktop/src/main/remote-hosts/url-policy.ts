/**
 * Fail-closed outbound URL policy, `vela://pair?...` URI parser, and secret
 * redaction helpers for cross-machine Remote Host Bridge connections.
 *
 * Security invariants:
 * - Only `https://` (TLS) OR `http://` targeting Tailscale CGNAT `100.64.0.0/10`
 *   or loopback (`127.0.0.1`, `localhost`, `::1`, `[::1]`) is allowed.
 * - Hard-rejects plaintext public/LAN HTTP/WS, embedded credentials, control
 *   characters, backslashes, and query/fragment smuggling on base URLs.
 * - Strips Bearer tokens, `token=` query params, JSON `"token"` values, and
 *   known secret strings before any error or log text leaves the transport layer.
 */

import { isTailscaleIpv4 } from '../../bridge/auth.ts'
import { normalizeBridgeBaseUrl } from '../../bridge/pair-model.ts'
import type { ParsedPairingUri } from './types.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars before URL parsing
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars and whitespace in auth tokens
const INVALID_TOKEN_CHARS_RE = /[\x00-\x20\x7f]/
const MAX_URL_LENGTH = 2048
const MAX_HOST_NAME_LENGTH = 128
const MAX_TOKEN_LENGTH = 512

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

const BEARER_SECRET_RE = /\bBearer\s+[^\s"',;)]+/gi
const TOKEN_QUERY_RE = /([?&]token=)[^&\s"'#)]+/gi
const JSON_TOKEN_FIELD_RE = /(["']token["']\s*:\s*["'])[^"'\s,}]*["']?/gi
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi

/** Returns true when `hostname` is an explicit local loopback host. */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.trim().toLowerCase())
}

/**
 * Redacts Bearer tokens, `token=` query parameters, embedded URL userinfo,
 * JSON `"token"` fields, and any caller-supplied explicit secrets.
 */
export function redactBridgeSecrets(
  text: string,
  knownSecrets?: readonly (string | null | undefined)[],
): string {
  let out = text
  if (knownSecrets) {
    for (const secret of knownSecrets) {
      if (!secret) continue
      const trimmed = secret.trim()
      if (!trimmed) continue
      out = out.replaceAll(trimmed, '[REDACTED]')
      const encoded = encodeURIComponent(trimmed)
      if (encoded !== trimmed) {
        out = out.replaceAll(encoded, '[REDACTED]')
      }
    }
  }
  out = out.replace(BEARER_SECRET_RE, 'Bearer [REDACTED]')
  out = out.replace(TOKEN_QUERY_RE, '$1[REDACTED]')
  out = out.replace(JSON_TOKEN_FIELD_RE, (match, prefix: string) => {
    const quote = prefix.endsWith("'") ? "'" : '"'
    const hadClosing = match.length > prefix.length && match.endsWith(quote)
    return `${prefix}[REDACTED]${hadClosing ? quote : ''}`
  })
  out = out.replace(URL_USERINFO_RE, '$1[REDACTED]@')
  return out
}

export function formatSanitizedBridgeError(
  error: unknown,
  knownSecrets?: readonly (string | null | undefined)[],
): string {
  const raw = error instanceof Error ? error.message : String(error)
  return redactBridgeSecrets(raw, knownSecrets)
}

export function sanitizeBridgeError(
  error: unknown,
  knownSecrets?: readonly (string | null | undefined)[],
): Error {
  const message = formatSanitizedBridgeError(error, knownSecrets)
  if (error instanceof Error) {
    const sanitized = new Error(message)
    sanitized.name = error.name
    return sanitized
  }
  return new Error(message)
}

function assertCleanRawUrl(rawUrl: string, label: string): string {
  if (typeof rawUrl !== 'string') {
    throw new TypeError(`${label} must be a string.`)
  }
  if (CONTROL_CHARS_RE.test(rawUrl)) {
    throw new TypeError(`${label} must not contain control characters.`)
  }
  if (rawUrl.includes('\\')) {
    throw new TypeError(`${label} must not contain backslashes.`)
  }
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new TypeError(`${label} must not be empty.`)
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    throw new TypeError(`${label} exceeds maximum length of ${MAX_URL_LENGTH}.`)
  }
  return trimmed
}

function assertAllowedPlaintextHost(hostname: string, protocol: string): void {
  const normalizedHost = hostname.trim().toLowerCase()
  if (isLoopbackHost(normalizedHost) || isTailscaleIpv4(normalizedHost)) {
    return
  }
  throw new TypeError(
    `Refusing plaintext ${protocol}// remote Host Bridge URL for host "${normalizedHost}". Use https:// (TLS) or bind to a Tailscale 100.64.0.0/10 IPv4 or loopback address.`,
  )
}

/**
 * Validates and normalizes an outbound Remote Host Bridge base URL.
 * Allows ONLY `https://` OR `http://` targeting Tailscale CGNAT `100.64.0.0/10`
 * or loopback (`127.0.0.1`, `localhost`, `::1`).
 */
export function assertAllowedRemoteBridgeBaseUrl(rawUrl: string): string {
  const trimmed = assertCleanRawUrl(rawUrl, 'Remote Host Bridge URL')

  let preParsed: URL
  try {
    preParsed = new URL(trimmed)
  } catch {
    throw new TypeError(
      `Invalid Remote Host Bridge URL: "${redactBridgeSecrets(trimmed)}"`,
    )
  }

  if (preParsed.protocol !== 'https:' && preParsed.protocol !== 'http:') {
    throw new TypeError(
      `Remote Host Bridge URL must use https:// or http://, got "${preParsed.protocol}"`,
    )
  }
  if (!preParsed.hostname) {
    throw new TypeError('Remote Host Bridge URL is missing a host.')
  }
  if (preParsed.username || preParsed.password) {
    throw new TypeError(
      'Remote Host Bridge URL must not include embedded credentials.',
    )
  }
  if (preParsed.search || preParsed.hash) {
    throw new TypeError(
      'Remote Host Bridge base URL must not include query parameters or fragments.',
    )
  }

  let normalized: string
  try {
    normalized = normalizeBridgeBaseUrl(trimmed)
  } catch (error) {
    throw new TypeError(formatSanitizedBridgeError(error))
  }

  const parsed = new URL(normalized)
  if (parsed.protocol === 'http:') {
    assertAllowedPlaintextHost(parsed.hostname, 'http:')
  }
  return normalized
}

/**
 * Validates a WebSocket URL (`wss://` or `ws://`) against the exact same
 * fail-closed transport policy as `assertAllowedRemoteBridgeBaseUrl`.
 */
export function assertAllowedRemoteBridgeWebSocketUrl(
  rawWsUrl: string,
): string {
  const trimmed = assertCleanRawUrl(rawWsUrl, 'Remote Host Bridge WS URL')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new TypeError(
      `Invalid Remote Host Bridge WS URL: "${redactBridgeSecrets(trimmed)}"`,
    )
  }
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new TypeError(
      `Remote Host Bridge WS URL must use wss:// or ws://, got "${parsed.protocol}"`,
    )
  }
  if (!parsed.hostname) {
    throw new TypeError('Remote Host Bridge WS URL is missing a host.')
  }
  if (parsed.username || parsed.password) {
    throw new TypeError(
      'Remote Host Bridge WS URL must not include embedded credentials.',
    )
  }
  if (parsed.searchParams.has('token')) {
    throw new TypeError(
      'Remote Host Bridge WS URL must not carry bearer tokens in query parameters.',
    )
  }
  if (parsed.protocol === 'ws:') {
    assertAllowedPlaintextHost(parsed.hostname, 'ws:')
  }
  return parsed.toString()
}

/** Converts a validated Bridge HTTP(S) base URL to its `/v1/ws` WebSocket URL. */
export function toBridgeWebSocketUrl(
  baseUrl: string,
  options?: { delta?: boolean },
): string {
  const normalizedBase = assertAllowedRemoteBridgeBaseUrl(baseUrl)
  const parsed = new URL(normalizedBase)
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  const basePath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = `${basePath}/v1/ws`
  parsed.search = options?.delta === false ? '' : '?delta=1'
  parsed.hash = ''
  return assertAllowedRemoteBridgeWebSocketUrl(parsed.toString())
}

/** Validates a Host Bridge Bearer token (non-empty, printable, no whitespace). */
export function assertValidBridgeToken(rawToken: string): string {
  if (typeof rawToken !== 'string') {
    throw new TypeError('Remote Host Bridge token must be a string.')
  }
  const trimmed = rawToken.trim()
  if (!trimmed) {
    throw new TypeError('Remote Host Bridge token must not be empty.')
  }
  if (trimmed.length > MAX_TOKEN_LENGTH) {
    throw new TypeError(
      `Remote Host Bridge token exceeds maximum length of ${MAX_TOKEN_LENGTH}.`,
    )
  }
  if (INVALID_TOKEN_CHARS_RE.test(trimmed)) {
    throw new TypeError(
      'Remote Host Bridge token must not contain whitespace or control characters.',
    )
  }
  return trimmed
}

/**
 * Parses and validates a `vela://pair?url=<encoded>&token=<token>&name=<encoded>`
 * pairing URI, enforcing the fail-closed outbound URL policy on `url`.
 */
export function parsePairingUri(rawUri: string): ParsedPairingUri {
  const trimmed = assertCleanRawUrl(rawUri, 'Pairing URI')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new TypeError(
      `Invalid pairing URI: "${redactBridgeSecrets(trimmed)}"`,
    )
  }
  if (parsed.protocol !== 'vela:') {
    throw new TypeError(
      `Pairing URI must use vela:// protocol, got "${parsed.protocol}"`,
    )
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('Pairing URI must not include embedded credentials.')
  }
  if (
    parsed.hostname.toLowerCase() !== 'pair' ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    const route = `${parsed.hostname}${parsed.pathname}`.replace(/\/+$/, '')
    throw new TypeError(
      `Unsupported pairing URI route "vela://${route}"; expected "vela://pair".`,
    )
  }

  const rawUrl = parsed.searchParams.get('url')
  if (!rawUrl) {
    throw new TypeError('Pairing URI is missing required "url" parameter.')
  }
  const rawToken = parsed.searchParams.get('token')
  if (!rawToken) {
    throw new TypeError('Pairing URI is missing required "token" parameter.')
  }

  const baseUrl = assertAllowedRemoteBridgeBaseUrl(rawUrl)
  const token = assertValidBridgeToken(rawToken)
  const rawName = parsed.searchParams.get('name') ?? ''
  if (CONTROL_CHARS_RE.test(rawName)) {
    throw new TypeError('Pairing URI "name" must not contain control chars.')
  }
  const name = (rawName.trim() || new URL(baseUrl).hostname).slice(
    0,
    MAX_HOST_NAME_LENGTH,
  )

  return { baseUrl, token, name }
}
