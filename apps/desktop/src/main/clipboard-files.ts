/**
 * OS clipboard file-path reader for Finder / file-manager paste (`Cmd+C` -> `Cmd+V`)
 * across both Herdr and native Vela chats.
 *
 * Pure Node testable via an injectable Electron 45 `Clipboard` surface; validates every
 * resolved local file path strictly through `readBoundedRegularFile` before constructing
 * inline `ComposerAttachment` payloads.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  attachmentMimeType,
  isImageMimeType,
} from '../shared/attachment-mime.ts'
import type { ComposerAttachment } from '../shared/bridge.ts'
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_TOTAL_ATTACHMENT_BYTES,
  readBoundedRegularFile,
} from './runtime-attachments.ts'

const MAC_PLUTIL_BIN = '/usr/bin/plutil'
const PLUTIL_TIMEOUT_MS = 1_500

export const OS_CLIPBOARD_NS_FILENAMES =
  'electron application/osclipboard;format="NSFilenamesPboardType"'
export const OS_CLIPBOARD_PUBLIC_FILE_URL =
  'electron application/osclipboard;format="public.file-url"'
export const OS_CLIPBOARD_FILE_NAME_W =
  'electron application/osclipboard;format="FileNameW"'
export const CLIPBOARD_URI_LIST = 'text/uri-list'

export type ClipboardItemLike = {
  readonly types: readonly string[]
  getType(type: string): Promise<Blob | unknown>
}

export type ClipboardReaderLike = {
  has(mimetype: string): Promise<boolean>
  read(): Promise<readonly ClipboardItemLike[]>
}

const XML_ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(
    /&(?:amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g,
    (entity) => {
      if (entity in XML_ENTITIES) return XML_ENTITIES[entity]!
      if (entity.startsWith('&#x') || entity.startsWith('&#X')) {
        const cp = Number.parseInt(entity.slice(3, -1), 16)
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : entity
      }
      if (entity.startsWith('&#')) {
        const cp = Number.parseInt(entity.slice(2, -1), 10)
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : entity
      }
      return entity
    },
  )
}

/** Parses macOS `NSFilenamesPboardType` XML plist `<array><string>...</string></array>` payloads. */
export function parseMacFilenamesXmlPlist(xml: string): string[] {
  const paths: string[] = []
  const re = /<string>([\s\S]*?)<\/string>/gi
  for (const match of xml.matchAll(re)) {
    const value = decodeXmlEntities(match[1] ?? '').trim()
    if (value && !value.includes('\0') && isAbsolute(value)) {
      paths.push(value)
    }
  }
  return paths
}

function parseFileUrlLine(raw: string): string | null {
  const trimmed = raw.trim().replace(/\0+$/g, '')
  if (!trimmed || trimmed.startsWith('#')) return null
  if (!trimmed.toLowerCase().startsWith('file://')) return null
  // Skip macOS opaque `file:///.file/id=...` bookmark refs that cannot be resolved via POSIX path.
  if (/^file:\/\/\/\.file\/id=/i.test(trimmed)) return null
  try {
    const filePath = fileURLToPath(trimmed)
    if (!filePath || filePath.includes('\0') || !isAbsolute(filePath)) {
      return null
    }
    return filePath
  } catch {
    return null
  }
}

/** Parses newline-delimited `file://` URI lists (`public.file-url` or `text/uri-list`). */
export function parseFileUriList(raw: string): string[] {
  const out: string[] = []
  for (const line of raw.replace(/\r\n?/g, '\n').split('\n')) {
    const resolved = parseFileUrlLine(line)
    if (resolved) out.push(resolved)
  }
  return out
}

function convertBinaryPlistToXml(buf: Buffer): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile(
      MAC_PLUTIL_BIN,
      ['-convert', 'xml1', '-o', '-', '-'],
      { timeout: PLUTIL_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout))
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(buf)
  })
}

async function decodeMacFilenamesPlist(
  buf: Buffer,
  convertBinary: (
    data: Buffer,
  ) => Promise<string | null> = convertBinaryPlistToXml,
): Promise<string[]> {
  if (buf.byteLength === 0) return []
  const isBinary =
    buf.byteLength >= 6 && buf.subarray(0, 6).toString('ascii') === 'bplist'
  if (isBinary) {
    const xml = await convertBinary(buf)
    return xml ? parseMacFilenamesXmlPlist(xml) : []
  }
  return parseMacFilenamesXmlPlist(buf.toString('utf8'))
}

function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const filePath of paths) {
    if (!filePath || seen.has(filePath)) continue
    seen.add(filePath)
    out.push(filePath)
  }
  return out
}

async function readItemBuffers(
  items: readonly ClipboardItemLike[],
  format: string,
): Promise<Buffer[]> {
  const out: Buffer[] = []
  for (const item of items) {
    if (!item.types.includes(format)) continue
    try {
      const value = await item.getType(format)
      if (value instanceof Blob) {
        out.push(Buffer.from(await value.arrayBuffer()))
      } else if (
        value &&
        typeof value === 'object' &&
        'arrayBuffer' in value &&
        typeof (value as { arrayBuffer: unknown }).arrayBuffer === 'function'
      ) {
        const ab = await (
          value as { arrayBuffer(): Promise<ArrayBuffer> }
        ).arrayBuffer()
        out.push(Buffer.from(ab))
      } else if (typeof value === 'string') {
        out.push(Buffer.from(value, 'utf8'))
      }
    } catch {
      // Ignore unreadable individual clipboard items and continue scanning.
    }
  }
  return out
}

function candidateFormatsForPlatform(platform: NodeJS.Platform): string[] {
  if (platform === 'darwin') {
    return [
      OS_CLIPBOARD_NS_FILENAMES,
      OS_CLIPBOARD_PUBLIC_FILE_URL,
      CLIPBOARD_URI_LIST,
    ]
  }
  if (platform === 'win32') {
    return [OS_CLIPBOARD_FILE_NAME_W, CLIPBOARD_URI_LIST]
  }
  return [CLIPBOARD_URI_LIST]
}

/**
 * Probes whether the OS clipboard currently holds at least one resolvable local file reference.
 * Fast-paths via `clipboard.has(...)` so plain-text pastes avoid `clipboard.read()`, and
 * verifies parsed `file://`/POSIX paths so copied `https://` URLs never hijack text paste.
 */
export async function hasClipboardFiles(
  cb: ClipboardReaderLike,
  options?: {
    platform?: NodeJS.Platform
    convertBinaryPlist?: (buf: Buffer) => Promise<string | null>
  },
): Promise<boolean> {
  const platform = options?.platform ?? process.platform
  try {
    let anyCandidate = false
    for (const fmt of candidateFormatsForPlatform(platform)) {
      if (await cb.has(fmt)) {
        anyCandidate = true
        break
      }
    }
    if (!anyCandidate) return false
    const paths = await readClipboardFilePaths(cb, options)
    return paths.length > 0
  } catch {
    return false
  }
}

/** Extracts validated absolute local file paths from the OS clipboard (Finder, file managers). */
export async function readClipboardFilePaths(
  cb: ClipboardReaderLike,
  options?: {
    platform?: NodeJS.Platform
    convertBinaryPlist?: (buf: Buffer) => Promise<string | null>
  },
): Promise<string[]> {
  const platform = options?.platform ?? process.platform
  let items: readonly ClipboardItemLike[]
  try {
    items = await cb.read()
  } catch {
    return []
  }
  if (items.length === 0) return []

  if (platform === 'darwin') {
    const plistBuffers = await readItemBuffers(items, OS_CLIPBOARD_NS_FILENAMES)
    if (plistBuffers.length > 0) {
      const fromPlists: string[] = []
      for (const buf of plistBuffers) {
        fromPlists.push(
          ...(await decodeMacFilenamesPlist(buf, options?.convertBinaryPlist)),
        )
      }
      if (fromPlists.length > 0) return dedupePaths(fromPlists)
    }

    const fileUrlBuffers = await readItemBuffers(
      items,
      OS_CLIPBOARD_PUBLIC_FILE_URL,
    )
    if (fileUrlBuffers.length > 0) {
      const fromUrls = fileUrlBuffers.flatMap((buf) =>
        parseFileUriList(buf.toString('utf8')),
      )
      if (fromUrls.length > 0) return dedupePaths(fromUrls)
    }
  }

  if (platform === 'win32') {
    const winBuffers = await readItemBuffers(items, OS_CLIPBOARD_FILE_NAME_W)
    const fromWin: string[] = []
    for (const buf of winBuffers) {
      const raw = buf.toString('ucs2').replace(/\0+$/g, '')
      if (raw && !raw.includes('\0') && isAbsolute(raw)) fromWin.push(raw)
    }
    if (fromWin.length > 0) return dedupePaths(fromWin)
  }

  const uriBuffers = await readItemBuffers(items, CLIPBOARD_URI_LIST)
  if (uriBuffers.length > 0) {
    return dedupePaths(
      uriBuffers.flatMap((buf) => parseFileUriList(buf.toString('utf8'))),
    )
  }
  return []
}

/**
 * Validates OS-clipboard local file paths and reads bounded inline `ComposerAttachment` payloads
 * so pasted Finder files (including non-images like `.pdf`, `.ts`, `.md`, `.json`, `.zip`) work
 * identically across both Herdr (`terminal.put`) and native Vela sessions.
 */
export async function readClipboardAttachmentsFromPaths(
  paths: readonly string[],
): Promise<ComposerAttachment[]> {
  const unique = dedupePaths(paths)
  if (unique.length === 0) return []
  if (unique.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(
      `Too many pasted files (${unique.length}). Up to ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message`,
    )
  }

  const out: ComposerAttachment[] = []
  let totalBytes = 0
  for (const filePath of unique) {
    if (!isAbsolute(filePath) || filePath.includes('\0')) {
      throw new Error(`Invalid clipboard file path: ${filePath}`)
    }
    const name = basename(filePath) || 'attachment'
    const canonicalPath = await realpath(filePath)
    const info = await stat(canonicalPath)
    if (!info.isFile()) {
      throw new Error(`"${name}" is not a regular file`)
    }
    const remainingTotal = MAX_TOTAL_ATTACHMENT_BYTES - totalBytes
    const maxForFile = Math.min(MAX_ATTACHMENT_BYTES, remainingTotal)
    const sizeError =
      remainingTotal < MAX_ATTACHMENT_BYTES
        ? `Total attachment size exceeds the ${MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024)} MiB per-message limit`
        : `"${name}" exceeds the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB attachment limit`
    const bytes = await readBoundedRegularFile(
      canonicalPath,
      maxForFile,
      `"${name}"`,
      sizeError,
    )
    totalBytes += bytes.byteLength
    const mimeType = attachmentMimeType(name)
    out.push({
      id: randomUUID(),
      name,
      ...(mimeType ? { mimeType } : {}),
      size: bytes.byteLength,
      isImage: isImageMimeType(mimeType),
      dataBase64: bytes.toString('base64'),
    })
  }
  return out
}

export async function readClipboardAttachments(
  cb: ClipboardReaderLike,
  options?: {
    platform?: NodeJS.Platform
    convertBinaryPlist?: (buf: Buffer) => Promise<string | null>
  },
): Promise<ComposerAttachment[]> {
  const paths = await readClipboardFilePaths(cb, options)
  if (paths.length === 0) return []
  return readClipboardAttachmentsFromPaths(paths)
}
