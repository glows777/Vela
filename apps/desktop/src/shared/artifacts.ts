/**
 * Shared serializable contract, MIME helpers, and IPC channel definitions for
 * Vela Desktop Artifacts (`vela-artifact://` sandbox + multi-source registry).
 */

import type { WorkspaceInspectorTarget } from './workspace-inspector.ts'

export const ARTIFACTS_REQUEST = 'vela:artifacts:request'
export const ARTIFACT_SCHEME = 'vela-artifact'
export const ARTIFACT_BRIDGE_SOURCE = 'vela-artifact-bridge'

const ARTIFACT_TOKEN_RE = /^[0-9a-f]{32}$/

/** Validates a 128-bit lowercase hex artifact token. */
export function isValidArtifactToken(value: unknown): value is string {
  return typeof value === 'string' && ARTIFACT_TOKEN_RE.test(value)
}

/** Hard single-response byte cap across local, remote, and inline artifacts (8 MiB). */
export const ARTIFACT_MAX_BYTES = 8 * 1024 * 1024

/** Maximum compressed byte size accepted for offline Office & ZIP artifact inspection (25 MiB). */
export const OFFICE_ZIP_MAX_COMPRESSED_BYTES = 25 * 1024 * 1024

export const ARTIFACT_INLINE_LANGUAGES = [
  'mermaid',
  'svg',
  'html',
  'jsx',
  'tsx',
] as const

export type ArtifactInlineLanguage = (typeof ARTIFACT_INLINE_LANGUAGES)[number]

export type McpUiCsp = {
  connectDomains?: string[]
  resourceDomains?: string[]
  frameDomains?: string[]
  baseUriDomains?: string[]
}

export type ArtifactSource =
  | {
      kind: 'inline'
      messageId: string
      blockIndex: number
      language: ArtifactInlineLanguage
    }
  | {
      kind: 'inline-binary'
      id: string
      entryPath: string
      mime: string
    }
  | {
      kind: 'workspace'
      target: WorkspaceInspectorTarget
      path: string
      mime: string
    }
  | {
      kind: 'open-artifacts'
      url: string
      artifactId: string
      oaType: string
    }
  | {
      kind: 'mcp-app'
      server: string
      tool: string
      resourceUri: string
      csp?: McpUiCsp
    }

export type ArtifactKind =
  | 'html'
  | 'svg'
  | 'markdown'
  | 'mermaid'
  | 'jsx'
  | 'image'
  | 'pdf'
  | 'spreadsheet'
  | 'document'
  | 'presentation'
  | 'archive'
  | 'open-artifacts'
  | 'mcp-app'

export type ArtifactNetworkPolicy = {
  allowNetwork: boolean
  mcpAppCsp?: McpUiCsp
  /** Main-process-only exact child `vela-artifact://` origin permitted in read-only MCP App pop-out hosts. */
  allowedFrameOrigin?: string
}

export type ArtifactSessionHandle = {
  token: string
  scope: string
  url: string
  origin: string
  kind: ArtifactKind
  title: string
  mime: string
  allowNetwork: boolean
  source: ArtifactSource
  createdAt: number
  updatedAt: number
}

export type ArtifactRecord = {
  id: string
  scope: string
  title: string
  kind: ArtifactKind
  source: ArtifactSource
  handle?: ArtifactSessionHandle
  createdAt: number
  updatedAt: number
}

export type ArtifactRegisterInput =
  | {
      scope: string
      title?: string
      source: Extract<ArtifactSource, { kind: 'inline' }>
      content: string
      mime?: string
      assets?: Record<string, string>
      allowNetwork?: boolean
    }
  | {
      scope: string
      title?: string
      source: Extract<ArtifactSource, { kind: 'inline-binary' }>
      dataBase64: string
      allowNetwork?: boolean
    }
  | {
      scope: string
      title?: string
      source: {
        kind: 'workspace'
        target: WorkspaceInspectorTarget
        path: string
        mime?: string
      }
      allowNetwork?: boolean
    }

export type ArtifactUpdateInput = {
  token: string
  content?: string
  title?: string
  mime?: string
  assets?: Record<string, string>
}

export type ArtifactBridgeEvent =
  | {
      source: typeof ARTIFACT_BRIDGE_SOURCE
      token: string
      type: 'error'
      message: string
      filename?: string
      lineno?: number
      colno?: number
      stack?: string
    }
  | {
      source: typeof ARTIFACT_BRIDGE_SOURCE
      token: string
      type: 'pick'
      selector: string
      textExcerpt: string
      rect: { x: number; y: number; width: number; height: number }
    }
  | {
      source: typeof ARTIFACT_BRIDGE_SOURCE
      token: string
      type: 'pick-rect'
      rect: { x: number; y: number; width: number; height: number }
    }

export type ArtifactHostCommand =
  | {
      source: typeof ARTIFACT_BRIDGE_SOURCE
      type: 'theme'
      appearance: 'light' | 'dark'
      tokens: Record<string, string>
    }
  | {
      source: typeof ARTIFACT_BRIDGE_SOURCE
      type: 'pick-mode'
      enabled: boolean
    }

type ArtifactSaveFileInput =
  | {
      token: string
      suggestedName?: string
    }
  | {
      suggestedName: string
      dataBase64: string
      mime?: string
    }
  | {
      suggestedName: string
      text: string
      mime?: string
    }

export type ArtifactSaveFileResult = {
  saved: boolean
  path?: string
}

type ArtifactCopyImageInput =
  | {
      pngBase64: string
    }
  | {
      token: string
    }

type ArtifactPopoutUrlInput = {
  scope: string
  artifactId: string
  url: string
  title?: string
}

type ArtifactMcpAppPopoutInput = {
  token: string
  title?: string
  theme?: 'light' | 'dark'
  toolArguments?: Record<string, unknown>
  toolResult?: unknown
}

export type ArtifactRequest =
  | { method: 'register'; input: ArtifactRegisterInput }
  | { method: 'update'; input: ArtifactUpdateInput }
  | { method: 'setNetwork'; token: string; allowNetwork: boolean }
  | { method: 'revoke'; token: string }
  | { method: 'revokeScope'; scope: string }
  | { method: 'list'; scope?: string }
  | { method: 'openPopout'; token: string; title?: string }
  | { method: 'openPopoutUrl'; input: ArtifactPopoutUrlInput }
  | { method: 'openMcpAppPopout'; input: ArtifactMcpAppPopoutInput }
  | { method: 'openInBrowser'; token: string }
  | { method: 'readText'; token: string }
  | { method: 'saveFile'; input: ArtifactSaveFileInput }
  | { method: 'copyImage'; input: ArtifactCopyImageInput }

export interface ArtifactBridge {
  register(input: ArtifactRegisterInput): Promise<ArtifactSessionHandle>
  update(input: ArtifactUpdateInput): Promise<ArtifactSessionHandle>
  setNetwork(
    token: string,
    allowNetwork: boolean,
  ): Promise<ArtifactSessionHandle>
  revoke(token: string): Promise<boolean>
  revokeScope(scope: string): Promise<number>
  list(scope?: string): Promise<ArtifactSessionHandle[]>
  openPopout(token: string, title?: string): Promise<boolean>
  openPopoutUrl(input: ArtifactPopoutUrlInput): Promise<boolean>
  openMcpAppPopout(input: ArtifactMcpAppPopoutInput): Promise<boolean>
  openInBrowser(token: string): Promise<boolean>
  readText(token: string): Promise<string>
  saveFile(input: ArtifactSaveFileInput): Promise<ArtifactSaveFileResult>
  copyImage(input: ArtifactCopyImageInput): Promise<boolean>
}

const PREVIEWABLE_EXTENSION_TO_KIND: Readonly<Record<string, ArtifactKind>> = {
  html: 'html',
  htm: 'html',
  svg: 'svg',
  md: 'markdown',
  markdown: 'markdown',
  mmd: 'mermaid',
  mermaid: 'mermaid',
  jsx: 'jsx',
  tsx: 'jsx',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  gif: 'image',
  avif: 'image',
  ico: 'image',
  bmp: 'image',
  pdf: 'pdf',
  xlsx: 'spreadsheet',
  docx: 'document',
  pptx: 'presentation',
  zip: 'archive',
}

export const ARTIFACT_MIME_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  svg: 'image/svg+xml',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  mmd: 'text/plain; charset=utf-8',
  mermaid: 'text/plain; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  zip: 'application/zip',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  jsx: 'text/plain; charset=utf-8',
  tsx: 'text/plain; charset=utf-8',
  ts: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
}

const SAFE_ARTIFACT_MIME_SET: ReadonlySet<string> = new Set([
  ...Object.values(ARTIFACT_MIME_TYPES),
  'text/html',
  'text/markdown',
  'text/plain',
  'text/css',
  'text/javascript',
  'application/json',
  'application/xml',
  'application/octet-stream',
])

const INLINE_LANGUAGE_META: Readonly<
  Record<
    ArtifactInlineLanguage,
    { kind: ArtifactKind; mime: string; entryPath: string }
  >
> = {
  html: {
    kind: 'html',
    mime: 'text/html; charset=utf-8',
    entryPath: 'index.html',
  },
  svg: {
    kind: 'svg',
    mime: 'image/svg+xml',
    entryPath: 'index.svg',
  },
  mermaid: {
    kind: 'mermaid',
    mime: 'text/plain; charset=utf-8',
    entryPath: 'index.mmd',
  },
  jsx: {
    kind: 'jsx',
    mime: 'text/plain; charset=utf-8',
    entryPath: 'index.jsx',
  },
  tsx: {
    kind: 'jsx',
    mime: 'text/plain; charset=utf-8',
    entryPath: 'index.tsx',
  },
}

function extractExtension(filePath: string): string {
  const clean = filePath.split(/[?#]/, 1)[0] ?? ''
  const slashIdx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === base.length - 1) return ''
  return base.slice(dotIdx + 1).toLowerCase()
}

/** Returns the top-level previewable ArtifactKind for a file path, or null when code-only. */
export function detectPreviewableKind(filePath: string): ArtifactKind | null {
  const ext = extractExtension(filePath)
  if (!ext) return null
  return PREVIEWABLE_EXTENSION_TO_KIND[ext] ?? null
}

export const ARTIFACT_MIME_ALLOWED_SAVE_EXTS: Readonly<
  Record<string, readonly string[]>
> = {
  'image/png': ['png'],
  'image/svg+xml': ['svg'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
  'image/gif': ['gif'],
  'image/avif': ['avif'],
  'image/bmp': ['bmp'],
  'image/x-icon': ['ico'],
  'text/html': ['html', 'htm'],
  'text/markdown': ['md', 'markdown'],
  'text/plain': ['txt', 'mmd', 'mermaid', 'jsx', 'tsx', 'ts'],
  'application/pdf': ['pdf'],
  'application/zip': ['zip'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': [
    'docx',
  ],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': [
    'pptx',
  ],
  'application/json': ['json', 'map'],
  'text/css': ['css'],
  'text/javascript': ['js', 'mjs', 'cjs'],
  'application/xml': ['xml'],
  'application/octet-stream': ['bin'],
}

export type FilesPreviewKind =
  | 'html'
  | 'svg'
  | 'markdown'
  | 'mermaid'
  | 'image'
  | 'pdf'
  | 'spreadsheet'
  | 'document'
  | 'presentation'
  | 'archive'

/** True when `kind` is an offline Office/ZIP preview rendered to sandboxed HTML via built-in `node:zlib`. */
export function isOfficeOrZipArtifactKind(
  kind: ArtifactKind | FilesPreviewKind | null | undefined,
): boolean {
  return (
    kind === 'spreadsheet' ||
    kind === 'document' ||
    kind === 'presentation' ||
    kind === 'archive'
  )
}

/** True when `filePath` is a `.zip`, `.xlsx`, `.docx`, or `.pptx` offline preview target. */
export function isOfficeOrZipArtifactPath(filePath: string): boolean {
  return isOfficeOrZipArtifactKind(detectPreviewableKind(filePath))
}

/** Returns the rich preview kind supported in `FilesPanel` `[Preview | Code]`, or null for code-only files. */
export function detectFilesPreviewKind(
  filePath: string,
): FilesPreviewKind | null {
  const kind = detectPreviewableKind(filePath)
  if (
    kind === 'html' ||
    kind === 'svg' ||
    kind === 'markdown' ||
    kind === 'mermaid' ||
    kind === 'image' ||
    kind === 'pdf' ||
    kind === 'spreadsheet' ||
    kind === 'document' ||
    kind === 'presentation' ||
    kind === 'archive'
  ) {
    return kind
  }
  return null
}

/** Maps a file path to its strict safe MIME type, defaulting to application/octet-stream. */
export function getArtifactMimeType(filePath: string): string {
  const ext = extractExtension(filePath)
  if (!ext) return 'application/octet-stream'
  return ARTIFACT_MIME_TYPES[ext] ?? 'application/octet-stream'
}

/** Validates that a MIME string belongs to the safe artifact MIME allowlist (prevents header/MIME injection). */
export function isAllowedArtifactMime(mime: string): boolean {
  const normalized = mime
    .trim()
    .toLowerCase()
    .replace(/\s*;\s*/g, '; ')
  return SAFE_ARTIFACT_MIME_SET.has(normalized)
}

const INLINE_BINARY_ARTIFACT_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/x-icon',
  'image/bmp',
  'application/pdf',
  'application/zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
])

export type InlineBinaryArtifactKind =
  | 'image'
  | 'pdf'
  | 'spreadsheet'
  | 'document'
  | 'presentation'
  | 'archive'

/** True when a MIME string is an exact, parameter-free binary previewable MIME allowed for `inline-binary` registration. */
export function isAllowedInlineBinaryArtifactMime(mime: string): boolean {
  return INLINE_BINARY_ARTIFACT_MIMES.has(mime.trim().toLowerCase())
}

/** Validates an `inline-binary` entry path against its exact MIME type and allowed extension. */
export function resolveInlineBinaryArtifactKind(
  entryPath: string,
  mime: string,
): InlineBinaryArtifactKind {
  if (entryPath.includes('?') || entryPath.includes('#')) {
    throw new TypeError(
      `inline-binary entryPath "${entryPath}" must not contain query or fragment characters`,
    )
  }
  const normalized = mime.trim().toLowerCase()
  if (!INLINE_BINARY_ARTIFACT_MIMES.has(normalized)) {
    throw new TypeError(`Unsupported inline-binary artifact MIME type: ${mime}`)
  }
  const ext = extractExtension(entryPath)
  const allowedExts = ARTIFACT_MIME_ALLOWED_SAVE_EXTS[normalized]
  if (!ext || !allowedExts?.includes(ext)) {
    throw new TypeError(
      `inline-binary entryPath "${entryPath}" does not match MIME type ${normalized}`,
    )
  }
  if (normalized === 'application/pdf') return 'pdf'
  if (normalized === 'application/zip') return 'archive'
  if (
    normalized ===
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ) {
    return 'spreadsheet'
  }
  if (
    normalized ===
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return 'document'
  }
  if (
    normalized ===
    'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  ) {
    return 'presentation'
  }
  return 'image'
}

/** ISO 32000-1 §7.5.2 allows `%PDF-` anywhere within the first 1,024 bytes. */
export const PDF_HEADER_SEARCH_BYTES = 1024

/** True when `bytes` begins with a valid ZIP magic signature (`PK\x03\x04`, `PK\x05\x06`, or `PK\x07\x08`). */
export function hasZipMagicSignatureBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    return false
  }
  const b2 = bytes[2]
  const b3 = bytes[3]
  return (
    (b2 === 0x03 && b3 === 0x04) ||
    (b2 === 0x05 && b3 === 0x06) ||
    (b2 === 0x07 && b3 === 0x08)
  )
}

function matchesSignatureAt(
  bytes: Uint8Array,
  offset: number,
  signature: readonly number[],
): boolean {
  if (bytes.byteLength < offset + signature.length) return false
  for (let i = 0; i < signature.length; i++) {
    if (bytes[offset + i] !== signature[i]) return false
  }
  return true
}

/** True when `%PDF-` appears within the first 1,024 bytes. */
function hasPdfHeaderSignatureBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, PDF_HEADER_SEARCH_BYTES)
  for (let i = 0; i <= limit - 5; i++) {
    if (matchesSignatureAt(bytes, i, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
      return true
    }
  }
  return false
}

/** Validates raster image magic headers for exact parameter-free `image/*` MIMEs. */
function hasRasterImageSignatureBytes(
  mime: string,
  bytes: Uint8Array,
): boolean {
  switch (mime.trim().toLowerCase()) {
    case 'image/png':
      return matchesSignatureAt(
        bytes,
        0,
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      )
    case 'image/jpeg':
      return matchesSignatureAt(bytes, 0, [0xff, 0xd8, 0xff])
    case 'image/gif':
      return (
        matchesSignatureAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
        matchesSignatureAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
      )
    case 'image/webp':
      return (
        matchesSignatureAt(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
        matchesSignatureAt(bytes, 8, [0x57, 0x45, 0x42, 0x50])
      )
    case 'image/bmp':
      return matchesSignatureAt(bytes, 0, [0x42, 0x4d])
    case 'image/x-icon':
      return (
        matchesSignatureAt(bytes, 0, [0x00, 0x00, 0x01, 0x00]) ||
        matchesSignatureAt(bytes, 0, [0x00, 0x00, 0x02, 0x00])
      )
    case 'image/avif':
      return (
        bytes.byteLength >= 12 &&
        matchesSignatureAt(bytes, 4, [0x66, 0x74, 0x79, 0x70])
      )
    default:
      return false
  }
}

/** Enforces strict binary magic-byte headers for `inline-binary` artifacts. */
export function assertInlineBinaryPayloadHeader(
  kind: InlineBinaryArtifactKind,
  mime: string,
  bytes: Uint8Array,
  label?: string,
): void {
  const target = label ? `"${label}"` : mime
  if (kind === 'pdf') {
    if (!hasPdfHeaderSignatureBytes(bytes)) {
      throw new TypeError(
        `Could not preview PDF ${target}: the file does not contain a valid PDF header.`,
      )
    }
    return
  }
  if (isOfficeOrZipArtifactKind(kind)) {
    if (!hasZipMagicSignatureBytes(bytes)) {
      throw new TypeError(
        `Could not preview ${kind} ${target}: the file does not start with a valid ZIP header.`,
      )
    }
    return
  }
  if (!hasRasterImageSignatureBytes(mime, bytes)) {
    throw new TypeError(
      `Could not preview image ${target}: the file header does not match ${mime}.`,
    )
  }
}

const TEXT_READABLE_ARTIFACT_MIMES: ReadonlySet<string> = new Set([
  'image/svg+xml',
  'text/html',
  'text/markdown',
  'text/plain',
  'text/css',
  'text/javascript',
  'application/json',
  'application/xml',
])

/** True when an artifact MIME essence is UTF-8 text or SVG (safe for `readText`). */
export function isTextReadableArtifactMime(mime: string): boolean {
  const essence = (mime.split(';', 1)[0] ?? '').trim().toLowerCase()
  return TEXT_READABLE_ARTIFACT_MIMES.has(essence)
}

/** True when the MIME essence is `text/html` (the only content type eligible for bridge script injection). */
export function isHtmlMime(mime: string): boolean {
  return (mime.split(';', 1)[0] ?? '').trim().toLowerCase() === 'text/html'
}

/** Returns the canonical kind, MIME, and entry filename for an inline code artifact. */
export function getInlineLanguageMeta(language: ArtifactInlineLanguage): {
  kind: ArtifactKind
  mime: string
  entryPath: string
} {
  return INLINE_LANGUAGE_META[language]
}
