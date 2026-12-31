/**
 * Shared serializable contract, MIME helpers, and IPC channel definitions for
 * Vela Desktop Artifacts (`vela-artifact://` sandbox + multi-source registry).
 */

import {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_MIME_ALLOWED_SAVE_EXTS,
  ARTIFACT_MIME_TYPES,
  type ArtifactInlineLanguage,
  extractArtifactExtension,
  type InlineBinaryArtifactKind,
  isAllowedArtifactMime,
  isAllowedInlineBinaryArtifactMime,
  isValidArtifactToken,
  resolveInlineBinaryArtifactKind,
} from './artifact-mime.ts'
import type { artifactsRpcContract } from './protocol/artifacts-contract.ts'
import type { InferContractParamsUnion } from './protocol/contract.ts'
import { ARTIFACTS_REQUEST } from './protocol/methods.ts'
import type { WorkspaceInspectorTarget } from './workspace-inspector.ts'

export {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_MIME_ALLOWED_SAVE_EXTS,
  ARTIFACT_MIME_TYPES,
  ARTIFACTS_REQUEST,
  type ArtifactInlineLanguage,
  type InlineBinaryArtifactKind,
  isAllowedArtifactMime,
  isAllowedInlineBinaryArtifactMime,
  isValidArtifactToken,
  resolveInlineBinaryArtifactKind,
}

export const ARTIFACT_SCHEME = 'vela-artifact'
export const ARTIFACT_BRIDGE_SOURCE = 'vela-artifact-bridge'

/** Maximum compressed byte size accepted for offline Office & ZIP artifact inspection (25 MiB). */
export const OFFICE_ZIP_MAX_COMPRESSED_BYTES = 25 * 1024 * 1024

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

export type ArtifactRequest = InferContractParamsUnion<
  typeof artifactsRpcContract.methods
>

export type ArtifactRegisterInput = Extract<
  ArtifactRequest,
  { method: 'register' }
>['input']

export type ArtifactUpdateInput = Extract<
  ArtifactRequest,
  { method: 'update' }
>['input']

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

type ArtifactSaveFileInput = Extract<
  ArtifactRequest,
  { method: 'saveFile' }
>['input']

export type ArtifactSaveFileResult = {
  saved: boolean
  path?: string
}

type ArtifactCopyImageInput = Extract<
  ArtifactRequest,
  { method: 'copyImage' }
>['input']

type ArtifactPopoutUrlInput = Extract<
  ArtifactRequest,
  { method: 'openPopoutUrl' }
>['input']

type ArtifactMcpAppPopoutInput = Extract<
  ArtifactRequest,
  { method: 'openMcpAppPopout' }
>['input']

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

/** Returns the top-level previewable ArtifactKind for a file path, or null when code-only. */
export function detectPreviewableKind(filePath: string): ArtifactKind | null {
  const ext = extractArtifactExtension(filePath)
  if (!ext) return null
  return PREVIEWABLE_EXTENSION_TO_KIND[ext] ?? null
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
  const ext = extractArtifactExtension(filePath)
  if (!ext) return 'application/octet-stream'
  return ARTIFACT_MIME_TYPES[ext] ?? 'application/octet-stream'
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
