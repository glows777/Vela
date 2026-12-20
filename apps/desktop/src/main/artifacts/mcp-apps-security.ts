/**
 * Fail-closed security validation and pure IPC request dispatcher for SEP-1865 MCP Apps.
 * Kept free of Electron imports so unit tests verify every security boundary directly.
 */

import type {
  McpUiMeta,
  McpUiResourceContent,
} from '@glows777/vela/internal/mcp/ui-meta'
import type { McpUiCsp } from '../../shared/artifacts.ts'
import type {
  McpAppCallToolResponse,
  McpAppCspPolicy,
  McpAppHandle,
  McpAppToolResult,
} from '../../shared/mcp-apps.ts'
import type { ArtifactRegistry } from './registry.ts'

const MCP_UI_RESOURCE_SCHEME = 'ui://'
const MCP_UI_MAX_RESOURCE_BYTES = 4 * 1024 * 1024
const MAX_UI_URI_LENGTH = 2048
const MAX_IDENTIFIER_LENGTH = 256
const MAX_TITLE_LENGTH = 256
const MAX_CWD_LENGTH = 2048
const MAX_EXTERNAL_URL_LENGTH = 4096
const MAX_TOOL_ARGS_BYTES = 1024 * 1024
const MAX_CSP_DOMAINS_PER_DIRECTIVE = 32
const MAX_CSP_DOMAIN_LENGTH = 256
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII controls in IPC strings and URLs
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const WHITESPACE_RE = /\s/
const CSP_FORBIDDEN_CHARS_RE = /[\s;,'"*\\]/
const IPV4_LOOPBACK_RE = /^127(?:\.\d{1,3}){3}$/

function isValidMcpUiUri(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length <= MCP_UI_RESOURCE_SCHEME.length ||
    value.length > MAX_UI_URI_LENGTH ||
    !value.startsWith(MCP_UI_RESOURCE_SCHEME) ||
    CONTROL_CHARS_RE.test(value) ||
    WHITESPACE_RE.test(value) ||
    value.includes('\\')
  ) {
    return false
  }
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
  return (
    parsed.protocol === 'ui:' &&
    parsed.username === '' &&
    parsed.password === '' &&
    (parsed.hostname.length > 0 || parsed.pathname.length > 1)
  )
}

function isAllowedMcpUiMimeType(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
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
  if (parts.length === 0 || parts[0]!.toLowerCase() !== 'text/html') {
    return false
  }
  const seen = new Set<string>()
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
    if (seen.has(key)) return false
    seen.add(key)
    if (key === 'profile' && val === 'mcp-app') continue
    if (key === 'charset' && val === 'utf-8') continue
    return false
  }
  return true
}

export interface McpAppsBackend {
  readUiResource(
    server: string,
    uri: string,
    options?: { cwd?: string; signal?: AbortSignal },
  ): Promise<McpUiResourceContent>
  getToolInfo(
    server: string,
    tool: string,
    options?: { cwd?: string },
  ): Promise<{ readOnly: boolean; ui?: McpUiMeta } | undefined>
  callServerTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    options?: { cwd?: string; signal?: AbortSignal },
  ): Promise<McpAppToolResult>
  dispose?(): Promise<void>
}

export interface McpAppsDispatchDeps {
  registry: ArtifactRegistry
  backend: McpAppsBackend
  openExternalUrl: (url: string) => Promise<void>
  resolveSessionCwd?: (sessionId: string) => Promise<string | undefined>
  /** Explicit loopback origins (e.g. `http://127.0.0.1:4321`) permitted in MCP App CSP. Empty by default. */
  allowLoopbackOrigins?: readonly string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertIdentifier(
  value: unknown,
  label: string,
  maxLen = MAX_IDENTIFIER_LENGTH,
): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`)
  }
  if (value.length === 0 || value.length > maxLen) {
    throw new RangeError(`${label} must be 1..${maxLen} characters`)
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new TypeError(`${label} contains forbidden control characters`)
  }
  return value
}

function assertOptionalString(
  value: unknown,
  label: string,
  maxLen: number,
): string | undefined {
  if (value === undefined) return undefined
  return assertIdentifier(value, label, maxLen)
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '')
  const unbracketed =
    lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
  return (
    unbracketed === 'localhost' ||
    unbracketed.endsWith('.localhost') ||
    unbracketed === '0.0.0.0' ||
    unbracketed === '::1' ||
    unbracketed === '::' ||
    unbracketed === '0:0:0:0:0:0:0:1' ||
    unbracketed === '0:0:0:0:0:0:0:0' ||
    unbracketed.startsWith('::ffff:7f') ||
    unbracketed.startsWith('::ffff:127.') ||
    unbracketed === '::ffff:0:0' ||
    unbracketed === '::ffff:0.0.0.0' ||
    IPV4_LOOPBACK_RE.test(unbracketed)
  )
}

function normalizeLoopbackAllowlist(
  origins: readonly string[] | undefined,
): Set<string> {
  const set = new Set<string>()
  if (!origins) return set
  for (const raw of origins) {
    if (
      typeof raw !== 'string' ||
      raw.length === 0 ||
      raw.length > MAX_CSP_DOMAIN_LENGTH ||
      CONTROL_CHARS_RE.test(raw) ||
      CSP_FORBIDDEN_CHARS_RE.test(raw)
    ) {
      throw new TypeError(`Invalid allowLoopbackOrigins entry: ${String(raw)}`)
    }
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      throw new TypeError(`Invalid allowLoopbackOrigins URL: ${raw}`)
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.origin !== raw ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      !isLoopbackHostname(parsed.hostname)
    ) {
      throw new TypeError(
        `allowLoopbackOrigins entry must be a canonical loopback origin: ${raw}`,
      )
    }
    set.add(parsed.origin)
  }
  return set
}

function validateOriginEntry(
  raw: unknown,
  directive: string,
  allowLoopbackSet: ReadonlySet<string>,
): string {
  if (typeof raw !== 'string') {
    throw new TypeError(`MCP App CSP ${directive} entries must be strings`)
  }
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_CSP_DOMAIN_LENGTH ||
    CONTROL_CHARS_RE.test(trimmed) ||
    CSP_FORBIDDEN_CHARS_RE.test(trimmed)
  ) {
    throw new TypeError(
      `Disallowed MCP App CSP token in ${directive}: ${JSON.stringify(raw)}`,
    )
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new TypeError(
      `Invalid MCP App CSP origin in ${directive}: ${JSON.stringify(raw)}`,
    )
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new TypeError(
      `MCP App CSP origin in ${directive} must not include credentials`,
    )
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new TypeError(
      `MCP App CSP origin in ${directive} must not include query or fragment`,
    )
  }
  if (
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    (trimmed !== parsed.origin && trimmed !== `${parsed.origin}/`)
  ) {
    throw new TypeError(
      `MCP App CSP origin in ${directive} must be an origin without path: ${trimmed}`,
    )
  }

  if (parsed.protocol === 'https:') {
    if (
      isLoopbackHostname(parsed.hostname) &&
      !allowLoopbackSet.has(parsed.origin)
    ) {
      throw new TypeError(
        `Loopback origin is forbidden in MCP App CSP ${directive}: ${parsed.origin}`,
      )
    }
    return parsed.origin
  }

  if (parsed.protocol === 'http:') {
    if (
      isLoopbackHostname(parsed.hostname) &&
      allowLoopbackSet.has(parsed.origin)
    ) {
      return parsed.origin
    }
    throw new TypeError(
      `Insecure http:// origin is forbidden in MCP App CSP ${directive}: ${parsed.origin}`,
    )
  }

  throw new TypeError(
    `Unsupported protocol in MCP App CSP ${directive}: ${parsed.protocol}`,
  )
}

function validateDirectiveList(
  entries: unknown,
  directive: string,
  allowLoopbackSet: ReadonlySet<string>,
): string[] {
  if (entries === undefined) return []
  if (!Array.isArray(entries)) {
    throw new TypeError(`MCP App CSP ${directive} must be an array of origins`)
  }
  if (entries.length > MAX_CSP_DOMAINS_PER_DIRECTIVE) {
    throw new RangeError(
      `MCP App CSP ${directive} exceeds ${MAX_CSP_DOMAINS_PER_DIRECTIVE} entries`,
    )
  }
  const out: string[] = []
  for (const entry of entries) {
    const normalized = validateOriginEntry(entry, directive, allowLoopbackSet)
    if (!out.includes(normalized)) out.push(normalized)
  }
  return out
}

/** Validates a SEP-1865 `ui://` resource URI at the Desktop IPC boundary. */
export function validateMcpAppUiUri(value: unknown): string {
  if (!isValidMcpUiUri(value)) {
    throw new TypeError(
      `Invalid MCP App resource URI "${String(value)}": must use ui:// scheme`,
    )
  }
  return value
}

/**
 * Strictly validates SEP-1865 `_meta.ui.csp` domain lists.
 * Allows ONLY canonical `https:` non-loopback origins by default; rejects wildcards (`*`),
 * non-HTTPS schemes (`javascript:`, `file:`, `data:`, `http:`), and loopback origins unless
 * explicitly listed in `options.allowLoopbackOrigins`.
 */
export function validateMcpAppCsp(
  rawCsp: McpUiCsp | undefined,
  options?: { allowLoopbackOrigins?: readonly string[] },
): McpAppCspPolicy {
  const allowLoopbackSet = normalizeLoopbackAllowlist(
    options?.allowLoopbackOrigins,
  )
  if (!rawCsp) {
    return {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    }
  }
  return {
    connectDomains: validateDirectiveList(
      rawCsp.connectDomains,
      'connectDomains',
      allowLoopbackSet,
    ),
    resourceDomains: validateDirectiveList(
      rawCsp.resourceDomains,
      'resourceDomains',
      allowLoopbackSet,
    ),
    frameDomains: validateDirectiveList(
      rawCsp.frameDomains,
      'frameDomains',
      allowLoopbackSet,
    ),
    baseUriDomains: validateDirectiveList(
      rawCsp.baseUriDomains,
      'baseUriDomains',
      allowLoopbackSet,
    ),
  }
}

/** Strictly validates an external link URL requested by an MCP App (`http:`/`https:` only). */
export function validateMcpAppExternalUrl(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError('External link URL must be a string')
  }
  const trimmed = value.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_EXTERNAL_URL_LENGTH ||
    CONTROL_CHARS_RE.test(trimmed)
  ) {
    throw new TypeError('Invalid external link URL')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new TypeError(`Malformed external link URL: ${trimmed}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError(`Disallowed external link protocol: ${parsed.protocol}`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new TypeError('External link URL must not contain credentials')
  }
  return parsed.href
}

function assertToolArguments(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!isPlainObject(value)) {
    throw new TypeError('tool arguments must be a plain JSON object')
  }
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    throw new TypeError('tool arguments must be JSON-serializable')
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_ARGS_BYTES) {
    throw new RangeError(
      `tool arguments exceed ${MAX_TOOL_ARGS_BYTES}-byte limit`,
    )
  }
  return JSON.parse(serialized) as Record<string, unknown>
}

function mergeAuthoritativeCsp(
  toolCsp?: McpUiCsp,
  resourceCsp?: McpUiCsp,
): McpUiCsp | undefined {
  if (!toolCsp && !resourceCsp) return undefined
  return {
    ...(toolCsp ?? {}),
    ...(resourceCsp ?? {}),
  }
}

function sanitizeToolResult(raw: McpAppToolResult): McpAppToolResult {
  const safeContent = Array.isArray(raw.content)
    ? raw.content
        .filter(
          (block) => isPlainObject(block) && typeof block.type === 'string',
        )
        .map((block) => JSON.parse(JSON.stringify(block)))
    : []
  const structured =
    raw.structuredContent !== undefined && isPlainObject(raw.structuredContent)
      ? (JSON.parse(JSON.stringify(raw.structuredContent)) as Record<
          string,
          unknown
        >)
      : undefined
  return {
    content: safeContent,
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    ...(raw.isError === true ? { isError: true } : {}),
  }
}

async function resolveCwd(
  input: { cwd?: string; sessionId?: string },
  deps: McpAppsDispatchDeps,
): Promise<string | undefined> {
  if (input.sessionId && deps.resolveSessionCwd) {
    return (await deps.resolveSessionCwd(input.sessionId)) || undefined
  }
  return input.cwd
}

/** Validates and executes one SEP-1865 MCP Apps IPC request. */
export async function dispatchMcpAppsRequest(
  request: unknown,
  deps: McpAppsDispatchDeps,
): Promise<unknown> {
  if (!isPlainObject(request) || typeof request.method !== 'string') {
    throw new TypeError('Invalid MCP Apps IPC request')
  }

  switch (request.method) {
    case 'fetchUiResource': {
      if (!isPlainObject(request.input)) {
        throw new TypeError('fetchUiResource input must be an object')
      }
      const scope = assertIdentifier(request.input.scope, 'scope')
      const server = assertIdentifier(request.input.server, 'server')
      const tool = assertIdentifier(request.input.tool, 'tool')
      const resourceUri = validateMcpAppUiUri(request.input.resourceUri)
      const title = assertOptionalString(
        request.input.title,
        'title',
        MAX_TITLE_LENGTH,
      )
      const sessionId = assertOptionalString(
        request.input.sessionId,
        'sessionId',
        MAX_IDENTIFIER_LENGTH,
      )
      const explicitCwd = assertOptionalString(
        request.input.cwd,
        'cwd',
        MAX_CWD_LENGTH,
      )
      const cwd = await resolveCwd({ cwd: explicitCwd, sessionId }, deps)

      const resource = await deps.backend.readUiResource(server, resourceUri, {
        ...(cwd ? { cwd } : {}),
      })
      validateMcpAppUiUri(resource.uri)
      if (!isAllowedMcpUiMimeType(resource.mimeType)) {
        throw new TypeError(
          `Disallowed MCP App resource MIME type: ${resource.mimeType}`,
        )
      }
      const htmlBytes = Buffer.byteLength(resource.html, 'utf8')
      if (htmlBytes > MCP_UI_MAX_RESOURCE_BYTES) {
        throw new RangeError(
          `MCP App resource HTML (${htmlBytes} bytes) exceeds ${MCP_UI_MAX_RESOURCE_BYTES}-byte limit`,
        )
      }

      const toolInfo = await deps.backend
        .getToolInfo(server, tool, { ...(cwd ? { cwd } : {}) })
        .catch(() => undefined)
      // CSP is sourced exclusively from authoritative MCP server metadata (never from renderer IPC).
      const authoritativeCsp = mergeAuthoritativeCsp(
        toolInfo?.ui?.csp,
        resource.ui?.csp,
      )
      const validatedCsp = validateMcpAppCsp(authoritativeCsp, {
        allowLoopbackOrigins: deps.allowLoopbackOrigins,
      })
      const prefersBorder =
        resource.ui?.prefersBorder ?? toolInfo?.ui?.prefersBorder

      const artifact = deps.registry.registerMcpApp({
        scope,
        ...(title !== undefined ? { title } : {}),
        source: {
          kind: 'mcp-app',
          server,
          tool,
          resourceUri: resource.uri,
          csp: validatedCsp,
        },
        html: resource.html,
        csp: validatedCsp,
      })

      const handle: McpAppHandle = {
        artifact,
        server,
        tool,
        resourceUri: resource.uri,
        mimeType: resource.mimeType,
        csp: validatedCsp,
        ...(prefersBorder !== undefined ? { prefersBorder } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      }
      return handle
    }

    case 'callServerTool': {
      if (!isPlainObject(request.input)) {
        throw new TypeError('callServerTool input must be an object')
      }
      const server = assertIdentifier(request.input.server, 'server')
      const tool = assertIdentifier(request.input.tool, 'tool')
      const args = assertToolArguments(request.input.arguments)
      if (
        request.input.approved !== undefined &&
        typeof request.input.approved !== 'boolean'
      ) {
        throw new TypeError('approved must be a boolean')
      }
      const approved = request.input.approved === true
      const sessionId = assertOptionalString(
        request.input.sessionId,
        'sessionId',
        MAX_IDENTIFIER_LENGTH,
      )
      const explicitCwd = assertOptionalString(
        request.input.cwd,
        'cwd',
        MAX_CWD_LENGTH,
      )
      const cwd = await resolveCwd({ cwd: explicitCwd, sessionId }, deps)

      const toolInfo = await deps.backend.getToolInfo(server, tool, {
        ...(cwd ? { cwd } : {}),
      })
      if (!toolInfo) {
        const missing: McpAppCallToolResponse = {
          ok: false,
          kind: 'error',
          message: `Unknown MCP tool "${tool}" on server "${server}"`,
        }
        return missing
      }
      if (toolInfo.ui?.visibility && !toolInfo.ui.visibility.includes('app')) {
        const forbidden: McpAppCallToolResponse = {
          ok: false,
          kind: 'error',
          message: `MCP tool "${server}/${tool}" is not callable by MCP Apps`,
        }
        return forbidden
      }
      if (!toolInfo.readOnly && !approved) {
        const pending: McpAppCallToolResponse = {
          ok: false,
          kind: 'approval_required',
          server,
          tool,
          reason: `Tool "${server}/${tool}" may modify state (readOnlyHint is not true) and requires explicit user confirmation.`,
        }
        return pending
      }

      const result = await deps.backend.callServerTool(server, tool, args, {
        ...(cwd ? { cwd } : {}),
      })
      const response: McpAppCallToolResponse = {
        ok: true,
        result: sanitizeToolResult(result),
      }
      return response
    }

    case 'openExternalLink': {
      if (!isPlainObject(request.input)) {
        throw new TypeError('openExternalLink input must be an object')
      }
      const url = validateMcpAppExternalUrl(request.input.url)
      await deps.openExternalUrl(url)
      return { ok: true as const }
    }

    default:
      throw new Error(`Unsupported MCP Apps IPC method: ${request.method}`)
  }
}
