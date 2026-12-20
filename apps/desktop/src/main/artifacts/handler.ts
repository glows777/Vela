/**
 * Pure single-path HTTP-like request handler for `vela-artifact://<token>/...`.
 * Kept free of runtime `electron` imports so unit tests exercise the exact
 * handler installed by `protocol.ts`.
 */

import { ARTIFACT_SCHEME, isHtmlMime } from '../../shared/artifacts.ts'
import { validateRelativePath } from '../workspace-inspector/resolve.ts'
import { buildArtifactHeaders, injectArtifactBridge } from './csp.ts'
import { type ArtifactRegistry, isValidArtifactToken } from './registry.ts'
import {
  ArtifactProxyError,
  type ArtifactWorkspaceProxy,
} from './workspace-proxy.ts'

const STRICT_ERROR_POLICY = { allowNetwork: false } as const
const SCHEME_PREFIX = `${ARTIFACT_SCHEME}://`

export type ArtifactRequestLike = {
  method: string
  url: string
}

export type ArtifactProtocolSession = {
  protocol: {
    handle(
      scheme: string,
      handler: (request: Request) => Promise<Response>,
    ): void
    unhandle(scheme: string): void
  }
}

export type ArtifactProtocolController = {
  dispose(): void
}

export type ArtifactProtocolOptions = {
  getParentOrigin?: () => string | undefined
}

export type FrameNavigationInput = {
  url: string
  isMainFrame: boolean
  isInitiatedByMainFrame: boolean
  frameUrl?: string | null
  initiatorUrl?: string | null
}

type ParsedFrameOrigin =
  | { kind: 'about-blank' }
  | { kind: 'vela-artifact'; origin: string }
  | { kind: 'loopback'; origin: string }

function parseAllowedFrameUrl(rawUrl: string): ParsedFrameOrigin | null {
  if (rawUrl === 'about:blank') return { kind: 'about-blank' }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.username !== '' || parsed.password !== '') return null
  if (parsed.protocol === `${ARTIFACT_SCHEME}:`) {
    if (parsed.port !== '') return null
    const token = parsed.hostname.toLowerCase()
    if (!isValidArtifactToken(token)) return null
    return { kind: 'vela-artifact', origin: `${ARTIFACT_SCHEME}://${token}` }
  }
  if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') {
    return { kind: 'loopback', origin: parsed.origin }
  }
  return null
}

function isEmptyOrBlankFrameUrl(url: string | null | undefined): boolean {
  return !url || url === 'about:blank'
}

/**
 * Confinement policy for Electron `will-frame-navigate` events on subframes.
 * Prevents untrusted `vela-artifact://` frames from navigating to loopback
 * services (`http://127.0.0.1:*`), other artifact tokens, or external origins.
 */
export function shouldAllowFrameNavigation(
  input: FrameNavigationInput,
): boolean {
  if (input.isMainFrame) return false
  const target = parseAllowedFrameUrl(input.url)
  if (!target) return false

  if (input.isInitiatedByMainFrame) {
    return true
  }

  // Subframe-initiated or initiator-less (redirect / meta-refresh) navigation
  // may only stay strictly same-origin within its own artifact token or loopback origin.
  if (target.kind === 'about-blank') return false

  const hasFrame = !isEmptyOrBlankFrameUrl(input.frameUrl)
  const hasInitiator = !isEmptyOrBlankFrameUrl(input.initiatorUrl)
  if (!hasFrame && !hasInitiator) return false

  if (hasFrame) {
    const frameOrigin = parseAllowedFrameUrl(input.frameUrl!)
    if (
      !frameOrigin ||
      frameOrigin.kind !== target.kind ||
      frameOrigin.origin !== target.origin
    ) {
      return false
    }
  }

  if (hasInitiator) {
    const initiatorOrigin = parseAllowedFrameUrl(input.initiatorUrl!)
    if (
      !initiatorOrigin ||
      initiatorOrigin.kind !== target.kind ||
      initiatorOrigin.origin !== target.origin
    ) {
      return false
    }
  }

  return true
}

function makeTextResponse(
  status: number,
  body: string,
  method: string,
  policy: { allowNetwork: boolean } = STRICT_ERROR_POLICY,
  extra?: Record<string, string>,
): Response {
  const encoded = Buffer.from(body, 'utf8')
  const headers = buildArtifactHeaders({
    contentType: 'text/plain; charset=utf-8',
    policy,
    contentLength: encoded.byteLength,
    extra,
  })
  return new Response(method === 'HEAD' ? null : encoded, { status, headers })
}

type ParsedArtifactUrl =
  | { ok: true; token: string; relPath: string | null }
  | { ok: false; status: number; message: string }

function parseRawArtifactUrl(rawUrl: string): ParsedArtifactUrl {
  if (!rawUrl.toLowerCase().startsWith(SCHEME_PREFIX)) {
    return { ok: false, status: 400, message: 'Unsupported scheme' }
  }
  const rest = rawUrl.slice(SCHEME_PREFIX.length)
  const delimMatch = /[/?#]/.exec(rest)
  const delimIdx = delimMatch ? delimMatch.index : -1
  const rawAuthority = delimIdx >= 0 ? rest.slice(0, delimIdx) : rest
  const rawAfterAuthority =
    delimIdx >= 0 && rest[delimIdx] === '/' ? rest.slice(delimIdx) : '/'
  const rawPathOnly = rawAfterAuthority.split(/[?#]/, 1)[0] ?? '/'

  if (
    rawAuthority.includes('@') ||
    rawAuthority.includes(':') ||
    rawAuthority.includes('\\')
  ) {
    return { ok: false, status: 404, message: 'Invalid artifact authority' }
  }

  // Inspect raw segments BEFORE `new URL()` normalization so literal `..` and
  // percent-encoded traversal (`%2e%2e`, `%2f`, `%5c`, `%00`) are rejected loudly.
  if (rawPathOnly !== '/' && rawPathOnly !== '') {
    const rawSegments = rawPathOnly.slice(1).split('/')
    for (const rawSeg of rawSegments) {
      if (rawSeg === '') {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden empty path segment',
        }
      }
      if (/%(?:2f|5c|00)/i.test(rawSeg) || rawSeg.includes('\\')) {
        return {
          ok: false,
          status: 403,
          message: 'Forbidden encoded separator or NUL in artifact path',
        }
      }
      let decoded: string
      try {
        decoded = decodeURIComponent(rawSeg)
      } catch {
        return {
          ok: false,
          status: 400,
          message: 'Malformed percent-encoding in artifact path',
        }
      }
      if (
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('\0')
      ) {
        return {
          ok: false,
          status: 403,
          message: 'Path traversal is forbidden in artifact URLs',
        }
      }
    }
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, status: 400, message: 'Malformed artifact URL' }
  }
  if (
    parsed.protocol !== `${ARTIFACT_SCHEME}:` ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    return { ok: false, status: 404, message: 'Invalid artifact URL' }
  }

  const token = parsed.hostname.toLowerCase()
  if (!isValidArtifactToken(token)) {
    return { ok: false, status: 404, message: 'Unknown artifact token' }
  }

  if (parsed.pathname === '/' || parsed.pathname === '') {
    return { ok: true, token, relPath: null }
  }

  const decodedSegments: string[] = []
  for (const seg of parsed.pathname.slice(1).split('/')) {
    try {
      decodedSegments.push(decodeURIComponent(seg))
    } catch {
      return {
        ok: false,
        status: 400,
        message: 'Malformed percent-encoding in artifact path',
      }
    }
  }
  const relPath = decodedSegments.join('/')
  try {
    validateRelativePath(relPath, 'artifact path')
  } catch {
    return {
      ok: false,
      status: 403,
      message: 'Path traversal is forbidden in artifact URLs',
    }
  }

  return { ok: true, token, relPath }
}

/**
 * Builds the single-path request handler for `vela-artifact://`.
 * Every response (success, large payload, or error) carries the exact same
 * strict CSP, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`.
 */
export function createArtifactRequestHandler(
  registry: ArtifactRegistry,
  workspaceProxy: ArtifactWorkspaceProxy,
  options: ArtifactProtocolOptions = {},
): (request: ArtifactRequestLike) => Promise<Response> {
  return async (request: ArtifactRequestLike): Promise<Response> => {
    const method = (request.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return makeTextResponse(
        405,
        `Method ${method} not allowed`,
        method,
        STRICT_ERROR_POLICY,
        { Allow: 'GET, HEAD' },
      )
    }

    const parsed = parseRawArtifactUrl(request.url)
    if (!parsed.ok) {
      return makeTextResponse(parsed.status, parsed.message, method)
    }

    const entry = registry.get(parsed.token)
    if (!entry) {
      return makeTextResponse(404, 'Unknown artifact token', method)
    }

    const policy = { allowNetwork: entry.allowNetwork }
    const relPath = parsed.relPath ?? entry.entryPath

    let bytes: Uint8Array
    let mime: string

    if (entry.mode === 'inline') {
      if (relPath === entry.entryPath) {
        bytes = entry.bytes
        mime = entry.mime
      } else {
        const asset = entry.assets.get(relPath)
        if (!asset) {
          return makeTextResponse(
            404,
            `Artifact asset not found: ${relPath}`,
            method,
          )
        }
        bytes = asset.bytes
        mime = asset.mime
      }
    } else {
      try {
        const result = await workspaceProxy.readAsset(entry.target, relPath, {
          mimeOverride:
            relPath === entry.entryPath ? entry.mimeOverride : undefined,
        })
        bytes = result.bytes
        mime = result.mime
      } catch (error) {
        if (error instanceof ArtifactProxyError) {
          return makeTextResponse(error.status, error.message, method)
        }
        return makeTextResponse(
          500,
          'Internal error reading artifact asset',
          method,
        )
      }
    }

    let bodyBytes: Uint8Array = bytes
    if (isHtmlMime(mime)) {
      const html = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      ).toString('utf8')
      const injected = injectArtifactBridge(html, {
        token: entry.token,
        parentOrigin: options.getParentOrigin?.(),
      })
      const encoded = Buffer.from(injected, 'utf8')
      bodyBytes = new Uint8Array(
        encoded.buffer,
        encoded.byteOffset,
        encoded.byteLength,
      )
    }

    const headers = buildArtifactHeaders({
      contentType: mime,
      policy,
      contentLength: bodyBytes.byteLength,
    })

    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers })
    }
    const payload = Buffer.from(
      bodyBytes.buffer,
      bodyBytes.byteOffset,
      bodyBytes.byteLength,
    )
    return new Response(payload, { status: 200, headers })
  }
}
