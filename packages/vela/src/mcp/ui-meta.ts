/**
 * SEP-1865 MCP Apps metadata extraction and `ui://` resource validation.
 * Pure helpers used by MCP tool conversion, connection resource reads, and host bridges.
 */

import type { ReadResourceResult } from '@modelcontextprotocol/sdk/types.js'

export const MCP_UI_RESOURCE_SCHEME = 'ui://'
export const MCP_UI_MAX_RESOURCE_BYTES = 4 * 1024 * 1024

const MAX_UI_URI_LENGTH = 2048
const MAX_CSP_DOMAINS_PER_DIRECTIVE = 32
const MAX_CSP_DOMAIN_LENGTH = 256
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in URIs and MIME headers
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const WHITESPACE_RE = /\s/

type McpUiVisibility = 'model' | 'app'

interface McpUiCspMeta {
  connectDomains?: string[]
  resourceDomains?: string[]
  frameDomains?: string[]
  baseUriDomains?: string[]
}

export interface McpUiMeta {
  resourceUri?: string
  csp?: McpUiCspMeta
  visibility?: McpUiVisibility[]
  prefersBorder?: boolean
}

export interface McpUiResourceContent {
  uri: string
  mimeType: string
  html: string
  byteLength: number
  ui?: McpUiMeta
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validates a SEP-1865 `ui://` resource URI, rejecting other schemes, credentials, and traversal. */
export function isValidMcpUiUri(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (
    value.length <= MCP_UI_RESOURCE_SCHEME.length ||
    value.length > MAX_UI_URI_LENGTH
  ) {
    return false
  }
  if (!value.startsWith(MCP_UI_RESOURCE_SCHEME)) return false
  if (CONTROL_CHARS_RE.test(value) || WHITESPACE_RE.test(value)) return false
  if (value.includes('\\')) return false

  // Inspect raw authority + path BEFORE `new URL()` normalizes `..` / `.`.
  const afterScheme = value.slice(MCP_UI_RESOURCE_SCHEME.length)
  const pathPart = afterScheme.split(/[?#]/, 1)[0] ?? ''
  if (/%(?:2f|5c|00)/i.test(pathPart)) return false
  const slashIdx = pathPart.indexOf('/')
  const rawAuthority = slashIdx >= 0 ? pathPart.slice(0, slashIdx) : pathPart
  if (rawAuthority.includes('@')) return false
  const rawPath = slashIdx >= 0 ? pathPart.slice(slashIdx + 1) : ''
  if (rawPath.length > 0) {
    for (const rawSeg of rawPath.split('/')) {
      if (!rawSeg) continue
      let decoded: string
      try {
        decoded = decodeURIComponent(rawSeg)
      } catch {
        return false
      }
      if (
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('\0')
      ) {
        return false
      }
    }
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'ui:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.hostname.length === 0 && parsed.pathname.length <= 1) return false

  return true
}

/**
 * Strictly allowlists SEP-1865 MCP App HTML MIME types:
 * `text/html` and `text/html;profile=mcp-app` (with optional `charset=utf-8`).
 */
export function isAllowedMcpUiMimeType(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (
    value.length === 0 ||
    value.length > 128 ||
    CONTROL_CHARS_RE.test(value)
  ) {
    return false
  }
  const parts = value
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (parts.length === 0) return false
  if (parts[0]!.toLowerCase() !== 'text/html') return false

  const seenParams = new Set<string>()
  for (const param of parts.slice(1)) {
    const eq = param.indexOf('=')
    if (eq <= 0) return false
    const key = param.slice(0, eq).trim().toLowerCase()
    const rawVal = param.slice(eq + 1).trim()
    const unquoted =
      rawVal.length >= 2 &&
      ((rawVal.startsWith('"') && rawVal.endsWith('"')) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'")))
        ? rawVal.slice(1, -1).trim()
        : rawVal
    const val = unquoted.toLowerCase()
    if (seenParams.has(key)) return false
    seenParams.add(key)
    if (key === 'profile' && val === 'mcp-app') continue
    if (key === 'charset' && val === 'utf-8') continue
    return false
  }
  return true
}

function sanitizeDomainList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_CSP_DOMAIN_LENGTH ||
      CONTROL_CHARS_RE.test(trimmed)
    ) {
      continue
    }
    if (!out.includes(trimmed)) out.push(trimmed)
    if (out.length >= MAX_CSP_DOMAINS_PER_DIRECTIVE) break
  }
  return out.length > 0 ? out : undefined
}

function extractCspMeta(value: unknown): McpUiCspMeta | undefined {
  if (!isPlainObject(value)) return undefined
  const connectDomains = sanitizeDomainList(value.connectDomains)
  const resourceDomains = sanitizeDomainList(value.resourceDomains)
  const frameDomains = sanitizeDomainList(value.frameDomains)
  const baseUriDomains = sanitizeDomainList(value.baseUriDomains)
  const csp: McpUiCspMeta = {
    ...(connectDomains ? { connectDomains } : {}),
    ...(resourceDomains ? { resourceDomains } : {}),
    ...(frameDomains ? { frameDomains } : {}),
    ...(baseUriDomains ? { baseUriDomains } : {}),
  }
  return Object.keys(csp).length > 0 ? csp : undefined
}

function extractVisibility(value: unknown): McpUiVisibility[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const out: McpUiVisibility[] = []
  for (const item of value) {
    if (item !== 'model' && item !== 'app') return undefined
    if (!out.includes(item)) out.push(item)
  }
  return out.length > 0 ? out : undefined
}

/**
 * Extracts validated SEP-1865 `_meta.ui` metadata (or deprecated flat `_meta['ui/resourceUri']`),
 * discarding all non-UI `_meta` keys and invalid values.
 */
export function extractMcpUiMeta(rawMeta: unknown): McpUiMeta | undefined {
  if (!isPlainObject(rawMeta)) return undefined
  const nested = isPlainObject(rawMeta.ui) ? rawMeta.ui : undefined
  const rawUri = nested?.resourceUri ?? rawMeta['ui/resourceUri']
  const resourceUri = isValidMcpUiUri(rawUri) ? rawUri : undefined
  const csp = nested ? extractCspMeta(nested.csp) : undefined
  const visibility = nested ? extractVisibility(nested.visibility) : undefined
  const prefersBorder =
    nested && typeof nested.prefersBorder === 'boolean'
      ? nested.prefersBorder
      : undefined

  const ui: McpUiMeta = {
    ...(resourceUri !== undefined ? { resourceUri } : {}),
    ...(csp !== undefined ? { csp } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
    ...(prefersBorder !== undefined ? { prefersBorder } : {}),
  }
  return Object.keys(ui).length > 0 ? ui : undefined
}

/** Merges tool-level and per-result SEP-1865 UI metadata (`override` wins per field). */
export function mergeMcpUiMeta(
  base?: McpUiMeta,
  override?: McpUiMeta,
): McpUiMeta | undefined {
  if (!base) return override
  if (!override) return base
  const mergedCsp: McpUiCspMeta | undefined =
    base.csp || override.csp
      ? {
          ...(base.csp ?? {}),
          ...(override.csp ?? {}),
        }
      : undefined
  const merged: McpUiMeta = {
    ...(base.resourceUri !== undefined
      ? { resourceUri: base.resourceUri }
      : {}),
    ...(override.resourceUri !== undefined
      ? { resourceUri: override.resourceUri }
      : {}),
    ...(mergedCsp ? { csp: mergedCsp } : {}),
    ...(base.visibility !== undefined ? { visibility: base.visibility } : {}),
    ...(override.visibility !== undefined
      ? { visibility: override.visibility }
      : {}),
    ...(base.prefersBorder !== undefined
      ? { prefersBorder: base.prefersBorder }
      : {}),
    ...(override.prefersBorder !== undefined
      ? { prefersBorder: override.prefersBorder }
      : {}),
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

/** True when a tool explicitly declares SEP-1865 app-only visibility (hidden from the model). */
export function isMcpToolAppOnly(ui?: McpUiMeta): boolean {
  return Boolean(
    ui?.visibility?.includes('app') && !ui.visibility.includes('model'),
  )
}

function estimateBase64Bytes(base64: string): number {
  const cleaned = base64.replace(/\s+/g, '')
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  return Math.floor((cleaned.length * 3) / 4) - padding
}

/**
 * Validates and decodes an MCP `resources/read` response for a `ui://` MCP App resource.
 * Strictly enforces `ui://` URI, HTML/MCP-App MIME type, and the 4 MiB byte ceiling.
 */
export function parseMcpUiResourceResult(
  requestedUri: string,
  result: ReadResourceResult,
): McpUiResourceContent {
  if (!isValidMcpUiUri(requestedUri)) {
    throw new TypeError(
      `Invalid MCP UI resource URI "${requestedUri}": must use ui:// scheme`,
    )
  }
  if (!Array.isArray(result.contents) || result.contents.length === 0) {
    throw new Error(`MCP UI resource "${requestedUri}" returned empty contents`)
  }
  const item =
    result.contents.find((entry) => entry.uri === requestedUri) ??
    result.contents[0]!

  if (!isValidMcpUiUri(item.uri)) {
    throw new TypeError(
      `MCP UI resource response returned disallowed URI "${String(item.uri)}"`,
    )
  }
  if (!isAllowedMcpUiMimeType(item.mimeType)) {
    throw new TypeError(
      `MCP UI resource "${item.uri}" returned unsupported MIME type "${String(item.mimeType ?? '')}"`,
    )
  }

  let html: string
  let byteLength: number
  if ('text' in item && typeof item.text === 'string') {
    byteLength = Buffer.byteLength(item.text, 'utf8')
    if (byteLength > MCP_UI_MAX_RESOURCE_BYTES) {
      throw new RangeError(
        `MCP UI resource "${item.uri}" (${byteLength} bytes) exceeds ${MCP_UI_MAX_RESOURCE_BYTES}-byte limit`,
      )
    }
    html = item.text
  } else if ('blob' in item && typeof item.blob === 'string') {
    const estimated = estimateBase64Bytes(item.blob)
    if (estimated > MCP_UI_MAX_RESOURCE_BYTES) {
      throw new RangeError(
        `MCP UI resource "${item.uri}" (~${estimated} bytes) exceeds ${MCP_UI_MAX_RESOURCE_BYTES}-byte limit`,
      )
    }
    const decoded = Buffer.from(item.blob, 'base64')
    byteLength = decoded.byteLength
    if (byteLength > MCP_UI_MAX_RESOURCE_BYTES) {
      throw new RangeError(
        `MCP UI resource "${item.uri}" (${byteLength} bytes) exceeds ${MCP_UI_MAX_RESOURCE_BYTES}-byte limit`,
      )
    }
    html = decoded.toString('utf8')
  } else {
    throw new TypeError(
      `MCP UI resource "${item.uri}" must contain text or base64 blob HTML content`,
    )
  }

  const ui = mergeMcpUiMeta(
    extractMcpUiMeta(result._meta),
    extractMcpUiMeta(item._meta),
  )

  return {
    uri: item.uri,
    mimeType: item.mimeType,
    html,
    byteLength,
    ...(ui ? { ui } : {}),
  }
}
