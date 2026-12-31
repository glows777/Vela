/**
 * Zero-dependency offline ZIP container reader built strictly on Node's built-in
 * `node:zlib` (`inflateRawSync`).
 *
 * Security invariants:
 * - Max compressed input size: 25 MiB
 * - Max total decompressed output across an archive: 32 MiB (enforced both on
 *   declared headers and on real native `inflateRawSync({ maxOutputLength })` bytes)
 * - Max archive entry count: 2,000
 * - Max compression ratio guard (`100:1` above 64 KiB) rejecting zip bombs
 * - Strict path normalization rejecting `..`, leading `/`, Windows drives, and NUL/controls
 */

import { inflateRawSync } from 'node:zlib'
import {
  hasZipMagicSignatureBytes,
  OFFICE_ZIP_MAX_COMPRESSED_BYTES,
} from '../../shared/artifacts.ts'

export { OFFICE_ZIP_MAX_COMPRESSED_BYTES }

const OFFICE_ZIP_MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024
const OFFICE_ZIP_MAX_ENTRY_COUNT = 2_000
const OFFICE_ZIP_MAX_COMPRESSION_RATIO = 100
const OFFICE_ZIP_RATIO_FLOOR_BYTES = 64 * 1024
const OFFICE_ZIP_MAX_SINGLE_ENTRY_BYTES = 16 * 1024 * 1024

const EOCD_SIG = 0x06054b50
const ZIP64_LOC_SIG = 0x07064b50
const ZIP64_EOCD_SIG = 0x06064b50
const CD_ENTRY_SIG = 0x02014b50
const LOCAL_HEADER_SIG = 0x04034b50
const MAX_ZIP_COMMENT_BYTES = 65_535
const METHOD_STORE = 0
const METHOD_DEFLATE = 8
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/C1 control chars and NUL in ZIP entry paths
const UNSAFE_PATH_CHARS_RE = /[\x00-\x1f\x7f]/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/

export class OfficeZipError extends Error {
  readonly status: number
  readonly code:
    | 'invalid_zip'
    | 'size_limit'
    | 'entry_limit'
    | 'zip_bomb'
    | 'path_traversal'
    | 'unsupported_compression'
    | 'encrypted'

  constructor(status: number, code: OfficeZipError['code'], message: string) {
    super(message)
    this.name = 'OfficeZipError'
    this.status = status
    this.code = code
  }
}

type ZipEntryRecord = {
  path: string
  isDir: boolean
  method: number
  encrypted: boolean
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

export type ParsedZipArchive = {
  entries: ZipEntryRecord[]
  byPath: Map<string, ZipEntryRecord>
  totalCompressed: number
  totalUncompressed: number
  readEntry(entryPath: string, maxBytes?: number): Uint8Array | null
  readEntryText(entryPath: string, maxBytes?: number): string | null
}

/** Validates and normalizes a ZIP member path, rejecting traversal (`..`), absolute paths, drives, and control bytes. */
export function normalizeZipEntryPath(rawName: string): {
  path: string
  isDir: boolean
} {
  if (!rawName || UNSAFE_PATH_CHARS_RE.test(rawName)) {
    throw new OfficeZipError(
      400,
      'path_traversal',
      'Archive contains an empty or control-character entry path',
    )
  }
  const slashNorm = rawName.replaceAll('\\', '/')
  if (slashNorm.startsWith('/') || WINDOWS_DRIVE_RE.test(slashNorm)) {
    throw new OfficeZipError(
      400,
      'path_traversal',
      `Archive entry path must be relative: ${rawName}`,
    )
  }
  const isDir = slashNorm.endsWith('/')
  const rawSegments = slashNorm.split('/')
  const cleanSegments: string[] = []
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!
    if (seg === '') {
      if (i === rawSegments.length - 1 && isDir) continue
      throw new OfficeZipError(
        400,
        'path_traversal',
        `Archive entry contains empty path segment: ${rawName}`,
      )
    }
    if (seg === '..') {
      throw new OfficeZipError(
        400,
        'path_traversal',
        `Archive entry escapes root via path traversal: ${rawName}`,
      )
    }
    if (seg === '.') continue
    cleanSegments.push(seg)
  }
  if (cleanSegments.length === 0) {
    throw new OfficeZipError(
      400,
      'path_traversal',
      `Archive entry resolves to empty path: ${rawName}`,
    )
  }
  return { path: cleanSegments.join('/'), isDir }
}

function assertCompressionRatio(
  compressedSize: number,
  uncompressedSize: number,
  method: number,
  entryPath: string,
): void {
  if (method !== METHOD_STORE && compressedSize === 0 && uncompressedSize > 0) {
    throw new OfficeZipError(
      422,
      'zip_bomb',
      `Suspicious zero-compressed-size entry rejected: ${entryPath}`,
    )
  }
  if (
    uncompressedSize > OFFICE_ZIP_RATIO_FLOOR_BYTES &&
    compressedSize > 0 &&
    uncompressedSize / compressedSize > OFFICE_ZIP_MAX_COMPRESSION_RATIO
  ) {
    throw new OfficeZipError(
      422,
      'zip_bomb',
      `Archive entry exceeds maximum safe compression ratio (${OFFICE_ZIP_MAX_COMPRESSION_RATIO}x): ${entryPath}`,
    )
  }
}

function readUInt64AsSafeNumber(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true)
  const hi = view.getUint32(offset + 4, true)
  const value = hi * 0x1_0000_0000 + lo
  if (!Number.isSafeInteger(value)) {
    throw new OfficeZipError(
      413,
      'size_limit',
      'Archive ZIP64 integer exceeds safe bounds',
    )
  }
  return value
}

function findEocdOffset(view: DataView, byteLength: number): number {
  if (byteLength < 22) {
    throw new OfficeZipError(
      400,
      'invalid_zip',
      'Archive is truncated or not a valid ZIP file',
    )
  }
  const minPos = Math.max(0, byteLength - 22 - MAX_ZIP_COMMENT_BYTES)
  for (let pos = byteLength - 22; pos >= minPos; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true)
      if (pos + 22 + commentLen === byteLength) return pos
    }
  }
  throw new OfficeZipError(
    400,
    'invalid_zip',
    'Missing ZIP End of Central Directory record',
  )
}

function resolveCentralDirectoryBounds(
  view: DataView,
  byteLength: number,
  eocdPos: number,
): { entryCount: number; cdOffset: number; cdSize: number } {
  let entryCount = view.getUint16(eocdPos + 10, true)
  let cdSize = view.getUint32(eocdPos + 12, true)
  let cdOffset = view.getUint32(eocdPos + 16, true)

  if (
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    const locPos = eocdPos - 20
    if (locPos < 0 || view.getUint32(locPos, true) !== ZIP64_LOC_SIG) {
      throw new OfficeZipError(
        400,
        'invalid_zip',
        'Invalid or truncated ZIP64 locator',
      )
    }
    const z64Pos = readUInt64AsSafeNumber(view, locPos + 8)
    if (
      z64Pos + 56 > byteLength ||
      view.getUint32(z64Pos, true) !== ZIP64_EOCD_SIG
    ) {
      throw new OfficeZipError(
        400,
        'invalid_zip',
        'Invalid or truncated ZIP64 End of Central Directory',
      )
    }
    entryCount = readUInt64AsSafeNumber(view, z64Pos + 32)
    cdSize = readUInt64AsSafeNumber(view, z64Pos + 40)
    cdOffset = readUInt64AsSafeNumber(view, z64Pos + 48)
  }

  if (entryCount > OFFICE_ZIP_MAX_ENTRY_COUNT) {
    throw new OfficeZipError(
      413,
      'entry_limit',
      `Archive contains ${entryCount} entries, exceeding the ${OFFICE_ZIP_MAX_ENTRY_COUNT}-entry limit`,
    )
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > byteLength) {
    throw new OfficeZipError(
      400,
      'invalid_zip',
      'Archive Central Directory extends past end of file',
    )
  }
  return { entryCount, cdOffset, cdSize }
}

function readZip64ExtraFields(
  view: DataView,
  extraOffset: number,
  extraLen: number,
  values: {
    uncompressedSize: number
    compressedSize: number
    localHeaderOffset: number
  },
): void {
  let cursor = extraOffset
  const end = extraOffset + extraLen
  while (cursor + 4 <= end) {
    const headerId = view.getUint16(cursor, true)
    const dataSize = view.getUint16(cursor + 2, true)
    cursor += 4
    if (cursor + dataSize > end) break
    if (headerId === 0x0001) {
      let field = cursor
      if (
        values.uncompressedSize === 0xffffffff &&
        field + 8 <= cursor + dataSize
      ) {
        values.uncompressedSize = readUInt64AsSafeNumber(view, field)
        field += 8
      }
      if (
        values.compressedSize === 0xffffffff &&
        field + 8 <= cursor + dataSize
      ) {
        values.compressedSize = readUInt64AsSafeNumber(view, field)
        field += 8
      }
      if (
        values.localHeaderOffset === 0xffffffff &&
        field + 8 <= cursor + dataSize
      ) {
        values.localHeaderOffset = readUInt64AsSafeNumber(view, field)
      }
      return
    }
    cursor += dataSize
  }
}

/**
 * Parses a ZIP buffer's Central Directory and returns a bounded on-demand entry reader
 * enforcing compressed size, decompressed budget, entry count, ratio, and path safety.
 */
export function openZipArchive(
  rawBytes: Uint8Array,
  limits?: {
    maxCompressedBytes?: number
    maxDecompressedBytes?: number
    maxEntryCount?: number
  },
): ParsedZipArchive {
  const maxCompressed =
    limits?.maxCompressedBytes ?? OFFICE_ZIP_MAX_COMPRESSED_BYTES
  const maxDecompressed =
    limits?.maxDecompressedBytes ?? OFFICE_ZIP_MAX_DECOMPRESSED_BYTES
  const maxEntries = limits?.maxEntryCount ?? OFFICE_ZIP_MAX_ENTRY_COUNT

  if (rawBytes.byteLength > maxCompressed) {
    throw new OfficeZipError(
      413,
      'size_limit',
      `Archive exceeds maximum compressed size of ${maxCompressed} bytes`,
    )
  }
  if (!hasZipMagicSignatureBytes(rawBytes)) {
    throw new OfficeZipError(
      400,
      'invalid_zip',
      'Archive does not start with a valid ZIP magic signature',
    )
  }

  const buf = Buffer.from(
    rawBytes.buffer,
    rawBytes.byteOffset,
    rawBytes.byteLength,
  )
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const eocdPos = findEocdOffset(view, buf.byteLength)
  const { entryCount, cdOffset, cdSize } = resolveCentralDirectoryBounds(
    view,
    buf.byteLength,
    eocdPos,
  )
  if (entryCount > maxEntries) {
    throw new OfficeZipError(
      413,
      'entry_limit',
      `Archive contains ${entryCount} entries, exceeding the ${maxEntries}-entry limit`,
    )
  }

  const entries: ZipEntryRecord[] = []
  const byPath = new Map<string, ZipEntryRecord>()
  let cursor = cdOffset
  const cdEnd = cdOffset + cdSize
  let declaredTotalDecompressed = 0

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdEnd || view.getUint32(cursor, true) !== CD_ENTRY_SIG) {
      throw new OfficeZipError(
        400,
        'invalid_zip',
        'Corrupted Central Directory entry header',
      )
    }
    const gpFlag = view.getUint16(cursor + 8, true)
    const method = view.getUint16(cursor + 10, true)
    const sizes = {
      compressedSize: view.getUint32(cursor + 20, true),
      uncompressedSize: view.getUint32(cursor + 24, true),
      localHeaderOffset: view.getUint32(cursor + 42, true),
    }
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const nameStart = cursor + 46
    const extraStart = nameStart + nameLen
    const nextCursor = extraStart + extraLen + commentLen
    if (nextCursor > cdEnd) {
      throw new OfficeZipError(
        400,
        'invalid_zip',
        'Central Directory entry extends past Central Directory end',
      )
    }

    const rawName = buf
      .subarray(nameStart, nameStart + nameLen)
      .toString((gpFlag & 0x0800) !== 0 ? 'utf8' : 'latin1')
    if (
      sizes.compressedSize === 0xffffffff ||
      sizes.uncompressedSize === 0xffffffff ||
      sizes.localHeaderOffset === 0xffffffff
    ) {
      readZip64ExtraFields(view, extraStart, extraLen, sizes)
    }

    const normalized = normalizeZipEntryPath(rawName)
    if (!normalized.isDir) {
      if (sizes.uncompressedSize > OFFICE_ZIP_MAX_SINGLE_ENTRY_BYTES) {
        throw new OfficeZipError(
          413,
          'size_limit',
          `Archive entry exceeds single-file limit: ${normalized.path}`,
        )
      }
      assertCompressionRatio(
        sizes.compressedSize,
        sizes.uncompressedSize,
        method,
        normalized.path,
      )
      declaredTotalDecompressed += sizes.uncompressedSize
      if (declaredTotalDecompressed > maxDecompressed) {
        throw new OfficeZipError(
          413,
          'zip_bomb',
          `Archive total decompressed size exceeds ${maxDecompressed}-byte limit`,
        )
      }
    }

    const record: ZipEntryRecord = {
      path: normalized.path,
      isDir: normalized.isDir,
      method,
      encrypted: (gpFlag & 0x0001) !== 0,
      compressedSize: sizes.compressedSize,
      uncompressedSize: sizes.uncompressedSize,
      localHeaderOffset: sizes.localHeaderOffset,
    }
    entries.push(record)
    if (!record.isDir) {
      byPath.set(record.path, record)
      byPath.set(record.path.toLowerCase(), record)
    }
    cursor = nextCursor
  }

  let actualDecompressedTotal = 0

  const extractEntry = (
    entry: ZipEntryRecord,
    maxEntryBytes?: number,
  ): Uint8Array => {
    if (entry.isDir) return new Uint8Array(0)
    if (entry.encrypted) {
      throw new OfficeZipError(
        422,
        'encrypted',
        `Encrypted archive entry cannot be previewed: ${entry.path}`,
      )
    }
    const localPos = entry.localHeaderOffset
    if (
      localPos + 30 > buf.byteLength ||
      view.getUint32(localPos, true) !== LOCAL_HEADER_SIG
    ) {
      throw new OfficeZipError(
        400,
        'invalid_zip',
        `Invalid local file header for ${entry.path}`,
      )
    }
    const localNameLen = view.getUint16(localPos + 26, true)
    const localExtraLen = view.getUint16(localPos + 28, true)
    const dataStart = localPos + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + entry.compressedSize
    if (dataStart < 0 || dataEnd > buf.byteLength) {
      throw new OfficeZipError(
        400,
        'invalid_zip',
        `Archive entry payload truncated: ${entry.path}`,
      )
    }

    const remainingBudget = maxDecompressed - actualDecompressedTotal
    const entryCap = maxEntryBytes ?? OFFICE_ZIP_MAX_SINGLE_ENTRY_BYTES
    const allowedMax = Math.min(remainingBudget, entryCap)
    const compressedSlice = buf.subarray(dataStart, dataEnd)
    let out: Uint8Array

    if (entry.method === METHOD_STORE) {
      if (compressedSlice.byteLength === 0 && remainingBudget >= 0) {
        out = new Uint8Array(0)
      } else if (
        remainingBudget <= 0 ||
        compressedSlice.byteLength > remainingBudget
      ) {
        throw new OfficeZipError(
          413,
          'zip_bomb',
          `Archive decompressed output exceeded ${maxDecompressed}-byte budget`,
        )
      } else if (compressedSlice.byteLength > allowedMax) {
        throw new OfficeZipError(
          413,
          'size_limit',
          `Archive entry exceeds allowed size budget: ${entry.path}`,
        )
      } else {
        out = new Uint8Array(
          compressedSlice.buffer,
          compressedSlice.byteOffset,
          compressedSlice.byteLength,
        )
      }
    } else if (entry.method === METHOD_DEFLATE) {
      if (allowedMax <= 0) {
        throw new OfficeZipError(
          413,
          'zip_bomb',
          `Archive decompressed output exceeded ${maxDecompressed}-byte budget`,
        )
      }
      try {
        const inflated = inflateRawSync(compressedSlice, {
          maxOutputLength: allowedMax,
        })
        out = new Uint8Array(
          inflated.buffer,
          inflated.byteOffset,
          inflated.byteLength,
        )
      } catch (error) {
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? String((error as { code?: unknown }).code)
            : ''
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new OfficeZipError(
            413,
            'zip_bomb',
            `Decompressed payload for ${entry.path} exceeded safe memory budget`,
          )
        }
        throw new OfficeZipError(
          400,
          'invalid_zip',
          `Failed to inflate archive entry ${entry.path}`,
        )
      }
    } else {
      throw new OfficeZipError(
        422,
        'unsupported_compression',
        `Unsupported ZIP compression method (${entry.method}) for ${entry.path}`,
      )
    }

    assertCompressionRatio(
      compressedSlice.byteLength,
      out.byteLength,
      entry.method,
      entry.path,
    )
    actualDecompressedTotal += out.byteLength
    if (actualDecompressedTotal > maxDecompressed) {
      throw new OfficeZipError(
        413,
        'zip_bomb',
        `Archive total decompressed output exceeded ${maxDecompressed}-byte limit`,
      )
    }
    return out
  }

  return {
    entries,
    byPath,
    totalCompressed: buf.byteLength,
    totalUncompressed: declaredTotalDecompressed,
    readEntry(entryPath: string, maxBytes?: number): Uint8Array | null {
      const clean = entryPath.replace(/^\/+/, '')
      const entry = byPath.get(clean) ?? byPath.get(clean.toLowerCase())
      if (!entry) return null
      return extractEntry(entry, maxBytes)
    },
    readEntryText(entryPath: string, maxBytes?: number): string | null {
      const data = this.readEntry(entryPath, maxBytes)
      if (!data) return null
      return Buffer.from(
        data.buffer,
        data.byteOffset,
        data.byteLength,
      ).toString('utf8')
    },
  }
}
