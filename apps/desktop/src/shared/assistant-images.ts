/**
 * Pure local/file assistant Markdown image target parsing and internal sentinel
 * encoding shared across Electron `main` and `renderer` (zero Node/Electron/React imports).
 */

import { isPreviewableRasterImageName } from './herdr-attachments.ts'

export type ParsedAssistantImagePath = {
  path: string
  name: string
}

const MAX_ASSISTANT_IMAGE_PATH_LENGTH = 4096
const MAX_ASSISTANT_IMAGE_NAME_LENGTH = 255
const ASSISTANT_IMAGE_SENTINEL_PREFIX = 'vela-local-img:'
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0/DEL control chars in image paths
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const FILE_SCHEME_RE = /^file:/i
const RAW_DOT_SEGMENT_RE = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i
const ENCODED_UNSAFE_RE = /%(?:00|2f|5c)/i

function parseLocalFileUrl(rawUrl: string): string | null {
  if (
    rawUrl.includes('\\') ||
    rawUrl.includes('?') ||
    rawUrl.includes('#') ||
    ENCODED_UNSAFE_RE.test(rawUrl)
  ) {
    return null
  }
  // Reject dot segments BEFORE WHATWG `new URL(...)` normalizes `..` or `%2e%2e` away.
  const withoutScheme = rawUrl.replace(FILE_SCHEME_RE, '')
  const rawPathPart = withoutScheme.startsWith('//')
    ? withoutScheme.slice(2).replace(/^[^/?#]*/, '')
    : withoutScheme
  if (RAW_DOT_SEGMENT_RE.test(rawPathPart)) return null

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'file:') return null
  if (url.username || url.password || url.port || url.search || url.hash) {
    return null
  }
  const host = url.hostname.toLowerCase()
  if (host !== '' && host !== 'localhost') return null
  try {
    return decodeURIComponent(url.pathname)
  } catch {
    return null
  }
}

function validateNormalizedPath(
  normalized: string,
): ParsedAssistantImagePath | null {
  if (
    !normalized ||
    normalized.length > MAX_ASSISTANT_IMAGE_PATH_LENGTH ||
    CONTROL_CHARS_RE.test(normalized) ||
    normalized.includes('\\')
  ) {
    return null
  }
  const isAbs = normalized.startsWith('/') && !normalized.startsWith('//')
  const isHomeRel = normalized.startsWith('~/') && !normalized.startsWith('~//')
  if ((!isAbs && !isHomeRel) || normalized.endsWith('/')) return null

  const segments = normalized.split('/')
  if (segments.includes('..') || segments.includes('.')) return null

  const name = segments.at(-1) ?? ''
  if (
    !name ||
    name.length > MAX_ASSISTANT_IMAGE_NAME_LENGTH ||
    !isPreviewableRasterImageName(name)
  ) {
    return null
  }
  return { path: normalized, name }
}

/**
 * Validates and normalizes an assistant image path received over IPC (raw `/abs`, `~/rel`,
 * or `file:///...` / `file://localhost/...`). Decodes `file://` URLs once and never
 * double-decodes literal `%` characters in raw filesystem paths.
 */
export function parseAssistantImagePath(
  rawPath: string,
): ParsedAssistantImagePath | null {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.length > MAX_ASSISTANT_IMAGE_PATH_LENGTH ||
    CONTROL_CHARS_RE.test(rawPath)
  ) {
    return null
  }
  if (FILE_SCHEME_RE.test(rawPath)) {
    const decoded = parseLocalFileUrl(rawPath)
    return decoded ? validateNormalizedPath(decoded) : null
  }
  return validateNormalizedPath(rawPath)
}

/**
 * Parses a Markdown `img[src]` or `a[href]` destination into a safe local/file raster
 * image path. Decodes CommonMark percent-encoding (spaces, CJK, etc.) on `file://`,
 * `/abs`, and `~/rel` targets while rejecting query/hash suffixes, traversal, and non-raster files.
 */
export function parseAssistantImageMarkdownTarget(
  rawUrl: string,
): ParsedAssistantImagePath | null {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_ASSISTANT_IMAGE_PATH_LENGTH ||
    CONTROL_CHARS_RE.test(rawUrl)
  ) {
    return null
  }
  if (FILE_SCHEME_RE.test(rawUrl)) {
    const decoded = parseLocalFileUrl(rawUrl)
    return decoded ? validateNormalizedPath(decoded) : null
  }
  if (rawUrl.includes('?') || rawUrl.includes('#')) return null
  if (ENCODED_UNSAFE_RE.test(rawUrl) || RAW_DOT_SEGMENT_RE.test(rawUrl)) {
    return null
  }
  const isAbs = rawUrl.startsWith('/') && !rawUrl.startsWith('//')
  const isHomeRel = rawUrl.startsWith('~/') && !rawUrl.startsWith('~//')
  if (!isAbs && !isHomeRel) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(rawUrl)
  } catch {
    return null
  }
  return validateNormalizedPath(decoded)
}

/** Encodes a validated assistant image path into an internal renderer-only Markdown sentinel. */
export function encodeAssistantImageSentinel(normalizedPath: string): string {
  return `${ASSISTANT_IMAGE_SENTINEL_PREFIX}${encodeURIComponent(normalizedPath)}`
}

/** Decodes and re-validates an internal assistant image sentinel; returns `null` for all other strings. */
export function decodeAssistantImageSentinel(
  value: string | undefined,
): string | null {
  if (
    typeof value !== 'string' ||
    !value.startsWith(ASSISTANT_IMAGE_SENTINEL_PREFIX)
  ) {
    return null
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(
      value.slice(ASSISTANT_IMAGE_SENTINEL_PREFIX.length),
    )
  } catch {
    return null
  }
  return parseAssistantImagePath(decoded)?.path ?? null
}
