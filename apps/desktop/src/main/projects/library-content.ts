/**
 * File classification (UI Library Type filter + MIME), content-based binary/UTF-8
 * detection, bounded upload source reading, and paginated chunked file reads.
 */

import { constants as fsConstants } from 'node:fs'
import { open } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import type {
  LibraryArtifactProvenance,
  LibraryFileCategory,
  LibraryReadFileResult,
} from '../../shared/projects.ts'
import { assertNonEmptyString } from './store-schemas.ts'

const HEADER_PROBE_BYTES = 8192

const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx'])
const JSON_EXTS = new Set(['.json', '.jsonl', '.ndjson', '.jsonc'])
const CODE_BASENAMES = new Set([
  'dockerfile',
  'makefile',
  'cmakelists.txt',
  'justfile',
  'rakefile',
  'gemfile',
])

const IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
}

const CODE_MIME: Readonly<Record<string, string>> = {
  '.ts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.js': 'text/javascript',
  '.jsx': 'text/jsx',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.py': 'text/x-python',
  '.rs': 'text/x-rust',
  '.go': 'text/x-go',
  '.java': 'text/x-java',
  '.kt': 'text/x-kotlin',
  '.swift': 'text/x-swift',
  '.c': 'text/x-c',
  '.cc': 'text/x-c++',
  '.cpp': 'text/x-c++',
  '.h': 'text/x-c',
  '.hpp': 'text/x-c++',
  '.cs': 'text/x-csharp',
  '.rb': 'text/x-ruby',
  '.php': 'text/x-php',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  '.zsh': 'text/x-shellscript',
  '.sql': 'application/sql',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.less': 'text/x-less',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.ini': 'text/plain',
  '.conf': 'text/plain',
  '.graphql': 'application/graphql',
  '.proto': 'text/x-protobuf',
  '.vue': 'text/x-vue',
  '.svelte': 'text/x-svelte',
  '.dockerfile': 'text/x-dockerfile',
}

const OTHER_TEXT_MIME: Readonly<Record<string, string>> = {
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.log': 'text/plain',
  '.env': 'text/plain',
}

const OTHER_BINARY_MIME: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.bin': 'application/octet-stream',
}

export type LibraryFileClassification = {
  mimeType: string
  category: LibraryFileCategory
  binaryByExtension: boolean
}

export function makeErrnoError(
  message: string,
  code: string,
): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

export function classifyLibraryFile(
  filename: string,
): LibraryFileClassification {
  const lowerName = filename.toLowerCase()
  const ext = extname(lowerName)
  if (MARKDOWN_EXTS.has(ext)) {
    return {
      mimeType: 'text/markdown',
      category: 'markdown',
      binaryByExtension: false,
    }
  }
  if (JSON_EXTS.has(ext)) {
    return {
      mimeType: 'application/json',
      category: 'json',
      binaryByExtension: false,
    }
  }
  if (Object.hasOwn(IMAGE_MIME, ext)) {
    const mimeType = IMAGE_MIME[ext]!
    return {
      mimeType,
      category: 'image',
      binaryByExtension: mimeType !== 'image/svg+xml',
    }
  }
  if (Object.hasOwn(CODE_MIME, ext)) {
    return {
      mimeType: CODE_MIME[ext]!,
      category: 'code',
      binaryByExtension: false,
    }
  }
  if (CODE_BASENAMES.has(lowerName)) {
    return {
      mimeType: 'text/plain',
      category: 'code',
      binaryByExtension: false,
    }
  }
  if (Object.hasOwn(OTHER_TEXT_MIME, ext)) {
    return {
      mimeType: OTHER_TEXT_MIME[ext]!,
      category: 'other',
      binaryByExtension: false,
    }
  }
  if (Object.hasOwn(OTHER_BINARY_MIME, ext)) {
    return {
      mimeType: OTHER_BINARY_MIME[ext]!,
      category: 'other',
      binaryByExtension: true,
    }
  }
  return {
    mimeType: 'application/octet-stream',
    category: 'other',
    binaryByExtension: false,
  }
}

function detectBinaryContent(
  sample: Uint8Array,
  binaryByExtension: boolean,
): boolean {
  if (binaryByExtension) return true
  const limit = Math.min(sample.length, 8192)
  if (limit === 0) return false
  let suspiciousControls = 0
  for (let i = 0; i < limit; i++) {
    const byte = sample[i]!
    if (byte === 0) return true
    if ((byte > 0 && byte < 0x08) || (byte >= 0x0e && byte < 0x20)) {
      suspiciousControls++
    }
  }
  return suspiciousControls / limit > 0.05
}

/**
 * Trims up to 3 trailing bytes of an incomplete multi-byte UTF-8 sequence when
 * more bytes follow so paginated UTF-8 reads concatenate without replacement chars.
 */
function trimIncompleteUtf8Tail(
  chunk: Uint8Array,
  hasMore: boolean,
): Uint8Array {
  if (!hasMore || chunk.length === 0) return chunk
  let contCount = 0
  let i = chunk.length - 1
  while (i >= 0 && contCount < 3 && (chunk[i]! & 0xc0) === 0x80) {
    contCount++
    i--
  }
  if (i < 0) return chunk
  const lead = chunk[i]!
  let expectedLen = 1
  if ((lead & 0x80) === 0) expectedLen = 1
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4
  else return chunk

  const actualLen = contCount + 1
  if (actualLen < expectedLen && chunk.length > actualLen) {
    return chunk.subarray(0, chunk.length - actualLen)
  }
  return chunk
}

async function readExactRange(
  handle: Awaited<ReturnType<typeof open>>,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array(0)
  const buf = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(
      buf,
      filled,
      length - filled,
      offset + filled,
    )
    if (bytesRead <= 0) break
    filled += bytesRead
  }
  return buf.subarray(0, filled)
}

export async function readUploadSourceBounded(
  rawSourcePath: string,
  maxBytes: number,
): Promise<Buffer> {
  const sourcePath = assertNonEmptyString(rawSourcePath, 'sourcePath')
  const resolvedSource = resolve(sourcePath)
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(resolvedSource, flags)
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error(
        `Cannot upload non-regular file "${sourcePath}": expected a regular file.`,
      )
    }
    if (info.size > maxBytes) {
      throw new Error(
        `File "${sourcePath}" exceeds maximum library file size of ${maxBytes} bytes (got ${info.size}).`,
      )
    }
    const probe = await readExactRange(handle, 0, maxBytes + 1)
    if (probe.length > maxBytes) {
      throw new Error(
        `File "${sourcePath}" grew beyond maximum library file size of ${maxBytes} bytes while reading.`,
      )
    }
    return Buffer.from(probe.buffer, probe.byteOffset, probe.byteLength)
  } finally {
    await handle?.close().catch(() => {})
  }
}

export function extractProvenanceFields(
  provenance: LibraryArtifactProvenance | undefined,
): Partial<
  Pick<
    LibraryArtifactProvenance,
    'sourceThreadId' | 'sourceThreadTitle' | 'description' | 'createdAt'
  >
> {
  if (!provenance) return {}
  return {
    sourceThreadId: provenance.sourceThreadId,
    ...(provenance.sourceThreadTitle !== undefined
      ? { sourceThreadTitle: provenance.sourceThreadTitle }
      : {}),
    ...(provenance.description !== undefined
      ? { description: provenance.description }
      : {}),
    createdAt: provenance.createdAt,
  }
}

export async function readLibraryFileChunk(params: {
  fileAbsPath: string
  displayPath: string
  fileName: string
  source: 'managed' | 'linked'
  linkedFolderId?: string
  provenance?: LibraryArtifactProvenance
  offset: number
  maxBytes: number
}): Promise<LibraryReadFileResult> {
  const {
    fileAbsPath,
    displayPath,
    fileName,
    source,
    linkedFolderId,
    provenance,
    offset,
    maxBytes,
  } = params

  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(fileAbsPath, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      throw makeErrnoError(
        `Library file not found: "${displayPath}".`,
        'ENOENT',
      )
    }
    if (code === 'ELOOP') {
      throw new Error(
        `Refusing to follow symbolic link while reading "${displayPath}".`,
      )
    }
    throw error
  }

  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error(`Cannot read non-regular file "${displayPath}".`)
    }
    if (source === 'managed' && info.nlink > 1) {
      throw new Error(
        `Refusing to read hard-linked file inside project library: "${displayPath}".`,
      )
    }

    const totalBytes = info.size
    const toRead = Math.min(maxBytes, Math.max(0, totalBytes - offset))
    const rawChunk = await readExactRange(handle, offset, toRead)
    const classified = classifyLibraryFile(fileName)

    let isBinary = classified.binaryByExtension
    if (!isBinary && totalBytes > 0) {
      const probeLen = Math.min(HEADER_PROBE_BYTES, totalBytes)
      const header =
        offset === 0 && rawChunk.length >= probeLen
          ? rawChunk.subarray(0, probeLen)
          : await readExactRange(handle, 0, probeLen)
      isBinary = detectBinaryContent(header, false)
    }

    const rawHasMore = offset + rawChunk.length < totalBytes
    const finalChunk = isBinary
      ? rawChunk
      : trimIncompleteUtf8Tail(rawChunk, rawHasMore)
    const bytesRead = finalChunk.length
    const nextOffset = Math.min(totalBytes, offset + bytesRead)
    const hasMore = nextOffset < totalBytes
    const buf = Buffer.from(
      finalChunk.buffer,
      finalChunk.byteOffset,
      finalChunk.byteLength,
    )
    const mimeType = isBinary
      ? classified.mimeType === 'text/plain'
        ? 'application/octet-stream'
        : classified.mimeType
      : classified.mimeType === 'application/octet-stream'
        ? 'text/plain'
        : classified.mimeType

    return {
      path: displayPath,
      name: fileName,
      source,
      ...(linkedFolderId !== undefined ? { linkedFolderId } : {}),
      mimeType,
      isBinary,
      encoding: isBinary ? 'base64' : 'utf8',
      content: isBinary ? buf.toString('base64') : buf.toString('utf8'),
      offset,
      bytesRead,
      totalBytes,
      nextOffset,
      hasMore,
      truncated: hasMore,
      updatedAt: Math.trunc(info.mtimeMs),
      ...extractProvenanceFields(provenance),
    }
  } finally {
    await handle.close().catch(() => {})
  }
}
