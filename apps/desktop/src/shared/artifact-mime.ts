/**
 * Pure zero-dependency Artifact MIME allowlists, token validation, and binary
 * header verification helpers shared by `shared/artifacts.ts` and
 * `shared/protocol/artifacts-input-schemas.ts` with zero circular dependencies.
 */

const ARTIFACT_TOKEN_RE = /^[0-9a-f]{32}$/

/** Validates a 128-bit lowercase hex artifact token. */
export function isValidArtifactToken(value: unknown): value is string {
  return typeof value === 'string' && ARTIFACT_TOKEN_RE.test(value)
}

/** Hard single-response byte cap across local, remote, and inline artifacts (8 MiB). */
export const ARTIFACT_MAX_BYTES = 8 * 1024 * 1024

export const ARTIFACT_INLINE_LANGUAGES = [
  'mermaid',
  'svg',
  'html',
  'jsx',
  'tsx',
] as const

export type ArtifactInlineLanguage = (typeof ARTIFACT_INLINE_LANGUAGES)[number]

export type InlineBinaryArtifactKind =
  | 'image'
  | 'pdf'
  | 'spreadsheet'
  | 'document'
  | 'presentation'
  | 'archive'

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

export function extractArtifactExtension(filePath: string): string {
  const clean = filePath.split(/[?#]/, 1)[0] ?? ''
  const slashIdx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === base.length - 1) return ''
  return base.slice(dotIdx + 1).toLowerCase()
}

/** Validates that a MIME string belongs to the safe artifact MIME allowlist (prevents header/MIME injection). */
export function isAllowedArtifactMime(mime: string): boolean {
  const normalized = mime
    .trim()
    .toLowerCase()
    .replace(/\s*;\s*/g, '; ')
  return SAFE_ARTIFACT_MIME_SET.has(normalized)
}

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
  const ext = extractArtifactExtension(entryPath)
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
