/**
 * Pure single-path HTTP-like request handler for `vela-artifact://<token>/...`.
 * Kept free of runtime `electron` imports so unit tests exercise the exact
 * handler installed by `protocol.ts`.
 */

import {
  ARTIFACT_SCHEME,
  isHtmlMime,
  isOfficeOrZipArtifactPath,
  OFFICE_ZIP_MAX_COMPRESSED_BYTES,
} from '../../shared/artifacts.ts'
import { validateRelativePath } from '../workspace-inspector/resolve.ts'
import { buildArtifactHeaders, injectArtifactBridge } from './csp.ts'
import {
  buildCompileErrorModule,
  buildJsxErrorHtml,
  buildJsxRuntimeHtml,
  isJsxArtifactPath,
  isTranspilableModulePath,
  transformJsxSource,
} from './jsx-transform.ts'
import {
  OfficeZipError,
  renderOfficeOrZipPreviewHtml,
} from './office-zip-preview.ts'
import { type ArtifactRegistry, isValidArtifactToken } from './registry.ts'
import {
  ARTIFACT_VENDOR_MIME,
  ARTIFACT_VENDOR_PREFIX,
  type ArtifactVendorLoader,
  ArtifactVendorUnavailableError,
  createArtifactVendorLoader,
  resolveArtifactVendorFilename,
} from './vendor.ts'
import {
  ArtifactProxyError,
  type ArtifactWorkspaceProxy,
} from './workspace-proxy.ts'

const STRICT_ERROR_POLICY = { allowNetwork: false } as const
const SCHEME_PREFIX = `${ARTIFACT_SCHEME}://`
/** Hardcoded Chromium built-in PDF Viewer extension ID (`extension_misc::kPdfExtensionId`). */
const CHROMIUM_PDF_VIEWER_EXTENSION_ID = 'mhjfbmdgcfjbbpaeojofohoefgiehjai'
const CHROMIUM_PDF_VIEWER_STREAM_PATH_RE =
  /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
  mainDir?: string
  vendorLoader?: ArtifactVendorLoader
}

export type FrameNavigationInput = {
  url: string
  isMainFrame: boolean
  isInitiatedByMainFrame: boolean
  frameUrl?: string | null
  initiatorUrl?: string | null
  /** Non-main-frame parent URL when the navigating frame is a nested grandchild iframe. */
  parentFrameUrl?: string | null
  /** Non-main-frame grandparent URL (for example the `vela-artifact://` frame hosting Chromium's PDF viewer). */
  grandparentFrameUrl?: string | null
}

export type FrameNavigationPolicyOptions = {
  allowOpenArtifactsFrame?: (input: FrameNavigationInput) => boolean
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

function parseChromiumPdfExtensionUrl(rawUrl: string): URL | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (
    parsed.protocol !== 'chrome-extension:' ||
    parsed.hostname.toLowerCase() !== CHROMIUM_PDF_VIEWER_EXTENSION_ID ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    return null
  }
  return parsed
}

function isChromiumPdfViewerIndexUrl(url: string | null | undefined): boolean {
  if (!url) return false
  const parsed = parseChromiumPdfExtensionUrl(url)
  return parsed !== null && parsed.pathname === '/index.html'
}

/**
 * Authorizes Chromium's built-in OOPIF PDF Viewer internal `<embed>` stream
 * frame navigation (`chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/<uuid>`)
 * ONLY when initiated directly by Chromium's PDF Viewer extension page inside a
 * valid `vela-artifact://<token>/...` host frame.
 */
export function isChromiumPdfViewerSubframeNavigation(
  input: FrameNavigationInput,
): boolean {
  if (input.isMainFrame) return false
  const target = parseChromiumPdfExtensionUrl(input.url)
  if (!target) return false
  if (
    target.search !== '' ||
    target.hash !== '' ||
    !CHROMIUM_PDF_VIEWER_STREAM_PATH_RE.test(target.pathname)
  ) {
    return false
  }
  if (!isEmptyOrBlankFrameUrl(input.frameUrl)) return false
  if (!isChromiumPdfViewerIndexUrl(input.initiatorUrl)) return false
  if (!isChromiumPdfViewerIndexUrl(input.parentFrameUrl)) return false
  if (!input.grandparentFrameUrl) return false
  const host = parseAllowedFrameUrl(input.grandparentFrameUrl)
  return host !== null && host.kind === 'vela-artifact'
}

/**
 * Confinement policy for Electron `will-frame-navigate` events on subframes.
 * Prevents untrusted `vela-artifact://` frames from navigating to loopback
 * services (`http://127.0.0.1:*`), other artifact tokens, or external origins,
 * while permitting Chromium's built-in PDF Viewer internal stream frame inside
 * `vela-artifact://` PDFs and optionally delegating nested Open Artifacts Shell
 * frames (`*.type.localhost`) to the live daemon's `embedOrigins()` allowlist.
 */
export function shouldAllowFrameNavigation(
  input: FrameNavigationInput,
  options?: FrameNavigationPolicyOptions,
): boolean {
  if (input.isMainFrame) return false
  const target = parseAllowedFrameUrl(input.url)
  if (!target) {
    if (isChromiumPdfViewerSubframeNavigation(input)) return true
    return options?.allowOpenArtifactsFrame?.(input) === true
  }

  if (input.isInitiatedByMainFrame) {
    return true
  }

  // Subframe-initiated or initiator-less (redirect / meta-refresh) navigation
  // may only stay strictly same-origin within its own artifact token or loopback origin
  // (unless explicitly authorized by the live Open Artifacts embedOrigins policy).
  if (target.kind === 'about-blank') return false

  const hasFrame = !isEmptyOrBlankFrameUrl(input.frameUrl)
  const hasInitiator = !isEmptyOrBlankFrameUrl(input.initiatorUrl)
  const hasParent = !isEmptyOrBlankFrameUrl(input.parentFrameUrl)
  if (!hasFrame && !hasInitiator && !hasParent) return false

  const originsToCheck = [
    ...(hasFrame ? [input.frameUrl!] : []),
    ...(hasInitiator ? [input.initiatorUrl!] : []),
    ...(hasParent ? [input.parentFrameUrl!] : []),
  ]
  const sameOriginAllowed = originsToCheck.every((raw) => {
    const parsed = parseAllowedFrameUrl(raw)
    return (
      parsed !== null &&
      parsed.kind === target.kind &&
      parsed.origin === target.origin
    )
  })
  if (sameOriginAllowed) return true

  return options?.allowOpenArtifactsFrame?.(input) === true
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
  | {
      ok: true
      token: string
      relPath: string | null
      isModuleRequest: boolean
    }
  | { ok: false; status: number; message: string }

function encodeArtifactPath(relPath: string): string {
  return relPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function encodeUtf8Bytes(text: string): Uint8Array {
  const buf = Buffer.from(text, 'utf8')
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function parseRawArtifactUrl(rawUrl: string): ParsedArtifactUrl {
  if (!rawUrl.toLowerCase().startsWith(SCHEME_PREFIX)) {
    // i18n-ignore: internal vela-artifact:// protocol validation status text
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
    // i18n-ignore: internal vela-artifact:// protocol validation status text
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
          // i18n-ignore: internal vela-artifact:// protocol validation status text
          message: 'Forbidden empty path segment',
        }
      }
      if (/%(?:2f|5c|00)/i.test(rawSeg) || rawSeg.includes('\\')) {
        return {
          ok: false,
          status: 403,
          // i18n-ignore: internal vela-artifact:// protocol validation status text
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
          // i18n-ignore: internal vela-artifact:// protocol validation status text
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
          // i18n-ignore: internal vela-artifact:// protocol validation status text
          message: 'Path traversal is forbidden in artifact URLs',
        }
      }
    }
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    // i18n-ignore: internal vela-artifact:// protocol validation status text
    return { ok: false, status: 400, message: 'Malformed artifact URL' }
  }
  if (
    parsed.protocol !== `${ARTIFACT_SCHEME}:` ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    // i18n-ignore: internal vela-artifact:// protocol validation status text
    return { ok: false, status: 404, message: 'Invalid artifact URL' }
  }

  const token = parsed.hostname.toLowerCase()
  if (!isValidArtifactToken(token)) {
    // i18n-ignore: internal vela-artifact:// protocol validation status text
    return { ok: false, status: 404, message: 'Unknown artifact token' }
  }

  const isModuleRequest = parsed.searchParams.get('vela-module') === '1'
  if (parsed.pathname === '/' || parsed.pathname === '') {
    return { ok: true, token, relPath: null, isModuleRequest }
  }

  const decodedSegments: string[] = []
  for (const seg of parsed.pathname.slice(1).split('/')) {
    try {
      decodedSegments.push(decodeURIComponent(seg))
    } catch {
      return {
        ok: false,
        status: 400,
        // i18n-ignore: internal vela-artifact:// protocol validation status text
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
      // i18n-ignore: internal vela-artifact:// protocol validation status text
      message: 'Path traversal is forbidden in artifact URLs',
    }
  }

  return { ok: true, token, relPath, isModuleRequest }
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
  const vendorLoader =
    options.vendorLoader ??
    createArtifactVendorLoader({ mainDir: options.mainDir })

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

    const policy =
      entry.mode === 'mcp-app'
        ? { allowNetwork: entry.allowNetwork, mcpAppCsp: entry.mcpAppCsp }
        : {
            allowNetwork: entry.allowNetwork,
            ...(entry.mode === 'inline' && entry.allowedFrameOrigin
              ? { allowedFrameOrigin: entry.allowedFrameOrigin }
              : {}),
          }
    const relPath = parsed.relPath ?? entry.entryPath

    // Serve fixed offline ESM vendor modules from the strict allowlist before
    // consulting inline assets or workspace files (prevents shadowing or traversal).
    if (
      relPath === ARTIFACT_VENDOR_PREFIX.slice(0, -1) ||
      relPath.startsWith(ARTIFACT_VENDOR_PREFIX)
    ) {
      const vendorFile = resolveArtifactVendorFilename(relPath)
      if (!vendorFile) {
        return makeTextResponse(
          404,
          `Unknown artifact vendor module: ${relPath}`,
          method,
        )
      }
      try {
        const vendorBytes = vendorLoader.load(vendorFile)
        const headers = buildArtifactHeaders({
          contentType: ARTIFACT_VENDOR_MIME,
          policy,
          contentLength: vendorBytes.byteLength,
        })
        if (method === 'HEAD') {
          return new Response(null, { status: 200, headers })
        }
        return new Response(new Uint8Array(vendorBytes), {
          status: 200,
          headers,
        })
      } catch (error) {
        if (error instanceof ArtifactVendorUnavailableError) {
          return makeTextResponse(503, error.message, method)
        }
        return makeTextResponse(
          500,
          'Internal error loading artifact vendor module',
          method,
        )
      }
    }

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
    } else if (entry.mode === 'mcp-app') {
      if (relPath !== entry.entryPath) {
        return makeTextResponse(
          404,
          `Artifact asset not found: ${relPath}`,
          method,
        )
      }
      bytes = entry.bytes
      mime = entry.mime
    } else {
      try {
        const isOfficeEntry =
          relPath === entry.entryPath && isOfficeOrZipArtifactPath(relPath)
        const result = await workspaceProxy.readAsset(entry.target, relPath, {
          mimeOverride:
            relPath === entry.entryPath ? entry.mimeOverride : undefined,
          ...(isOfficeEntry
            ? { maxBytes: OFFICE_ZIP_MAX_COMPRESSED_BYTES }
            : {}),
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

    // Parse offline Office (`.xlsx`/`.docx`/`.pptx`) & `.zip` entries using
    // strictly built-in `node:zlib` into a sandboxed HTML preview document.
    if (relPath === entry.entryPath && isOfficeOrZipArtifactPath(relPath)) {
      try {
        const html = renderOfficeOrZipPreviewHtml(bytes, relPath, entry.title)
        bytes = encodeUtf8Bytes(html)
        mime = 'text/html; charset=utf-8'
      } catch (error) {
        if (error instanceof OfficeZipError) {
          return makeTextResponse(error.status, error.message, method)
        }
        return makeTextResponse(
          422,
          'Could not parse Office or archive file for preview',
          method,
        )
      }
    }

    // Compile standalone JSX/TSX entries into an offline React HTML shell, or
    // transpile `?vela-module=1` / subresource `.jsx`/`.tsx`/`.ts` modules to ESM.
    if (
      relPath === entry.entryPath &&
      isJsxArtifactPath(relPath) &&
      !parsed.isModuleRequest
    ) {
      const source = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      ).toString('utf8')
      const compiled = transformJsxSource(source, relPath)
      const html = compiled.ok
        ? buildJsxRuntimeHtml({
            title: entry.title,
            moduleUrl: `/${encodeArtifactPath(relPath)}?vela-module=1`,
          })
        : buildJsxErrorHtml({ ...compiled, title: entry.title })
      bytes = encodeUtf8Bytes(html)
      mime = 'text/html; charset=utf-8'
    } else if (
      (parsed.isModuleRequest && isTranspilableModulePath(relPath)) ||
      (relPath !== entry.entryPath && isTranspilableModulePath(relPath))
    ) {
      const source = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      ).toString('utf8')
      const compiled = transformJsxSource(source, relPath)
      bytes = encodeUtf8Bytes(
        compiled.ok ? compiled.code : buildCompileErrorModule(compiled),
      )
      mime = ARTIFACT_VENDOR_MIME
    }

    let bodyBytes: Uint8Array = bytes
    if (
      isHtmlMime(mime) &&
      entry.mode !== 'mcp-app' &&
      !(entry.mode === 'inline' && entry.skipBridgeInjection)
    ) {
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
    return new Response(new Uint8Array(bodyBytes), { status: 200, headers })
  }
}
