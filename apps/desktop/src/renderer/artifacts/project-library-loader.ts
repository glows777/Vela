/**
 * Pure chunked Project Library reader and sandbox registration payload builder
 * for `'project-library'` `SessionArtifactItem`s (local & remote hosts).
 */

import {
  ARTIFACT_MAX_BYTES,
  type ArtifactInlineLanguage,
  type ArtifactRegisterInput,
  assertInlineBinaryPayloadHeader,
  getArtifactMimeType,
  getInlineLanguageMeta,
  isAllowedArtifactMime,
  isAllowedInlineBinaryArtifactMime,
  isOfficeOrZipArtifactKind,
  PDF_HEADER_SEARCH_BYTES,
  resolveInlineBinaryArtifactKind,
} from '../../shared/artifacts.ts'
import { basenamePosix } from '../../shared/display-projection/artifact-classify.ts'
import {
  LIBRARY_LINKED_PATH_PREFIX,
  LIBRARY_MAX_READ_CHUNK_BYTES,
} from '../../shared/projects.ts'
import { readProjectLibraryFile } from '../projects/projects-resources-actions.ts'
import type {
  SessionArtifactItem,
  SessionArtifactSource,
} from './artifact-types.ts'

const BINARY_CHUNK_MAX_BYTES = Math.floor(LIBRARY_MAX_READ_CHUNK_BYTES / 3) * 3

function decodeBase64HeaderBytes(
  dataBase64: string,
  maxBytes: number,
): Uint8Array {
  const maxPrefixChars = Math.min(
    dataBase64.length,
    Math.ceil(maxBytes / 3) * 4,
  )
  const alignedChars = Math.floor(maxPrefixChars / 4) * 4
  if (alignedChars < 4) return new Uint8Array(0)
  try {
    return decodeBase64ToBytes(dataBase64.slice(0, alignedChars))
  } catch {
    return new Uint8Array(0)
  }
}

type ProjectLibraryArtifactSource = Extract<
  SessionArtifactSource,
  { kind: 'project-library' }
>

export type ProjectLibraryFileReader = typeof readProjectLibraryFile

type LoadedProjectLibraryContent =
  | {
      encoding: 'utf8'
      text: string
      mime: string
      totalBytes: number
    }
  | {
      encoding: 'base64'
      dataBase64: string
      mime: string
      totalBytes: number
    }

function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function concatBase64Chunks(chunks: readonly string[]): string {
  if (chunks.length === 0) return ''
  if (chunks.length === 1) return chunks[0]!
  const arrays = chunks.map(decodeBase64ToBytes)
  let total = 0
  for (const arr of arrays) total += arr.byteLength
  const merged = new Uint8Array(total)
  let offset = 0
  for (const arr of arrays) {
    merged.set(arr, offset)
    offset += arr.byteLength
  }
  return encodeBytesToBase64(merged)
}

function buildBoundedLibraryArtifactId(
  projectKey: string,
  relPath: string,
): string {
  const raw = `proj-lib:${projectKey}:${relPath}`.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII controls from synthetic artifact IDs
    /[\x00-\x1f\x7f]/g,
    '_',
  )
  if (raw.length <= 256) return raw
  let hash = 0x811c9dc5
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  const suffix = `:${(hash >>> 0).toString(16).padStart(8, '0')}`
  return `${raw.slice(0, 256 - suffix.length)}${suffix}`
}

/**
 * Loads a local or remote Project Library file in bounded chunks up to
 * `ARTIFACT_MAX_BYTES`, preserving exact UTF-8 text or safely concatenated base64 bytes.
 */
export async function loadProjectLibraryArtifactContent(
  source: ProjectLibraryArtifactSource,
  kind: SessionArtifactItem['kind'],
  readFile: ProjectLibraryFileReader = readProjectLibraryFile,
): Promise<LoadedProjectLibraryContent> {
  const explicitLinkedId =
    source.linkedFolderId &&
    !source.path.startsWith(`${LIBRARY_LINKED_PATH_PREFIX}/`)
      ? source.linkedFolderId
      : undefined
  const maxBytes =
    kind === 'image' || kind === 'pdf' || isOfficeOrZipArtifactKind(kind)
      ? BINARY_CHUNK_MAX_BYTES
      : LIBRARY_MAX_READ_CHUNK_BYTES

  let offset = 0
  let totalBytes = 0
  let accumulatedBytes = 0
  let encoding: 'utf8' | 'base64' | null = null
  let reportedMime = ''
  const chunks: string[] = []

  while (true) {
    const res = await readFile(source.projectKey, source.path, {
      offset,
      maxBytes,
      ...(explicitLinkedId ? { linkedFolderId: explicitLinkedId } : {}),
    })
    if (res.totalBytes > ARTIFACT_MAX_BYTES) {
      throw new RangeError(
        `Project Library artifact "${source.path}" (${res.totalBytes} bytes) exceeds the ${ARTIFACT_MAX_BYTES}-byte preview limit.`,
      )
    }
    if (encoding === null) {
      encoding = res.encoding
      reportedMime = res.mimeType
      totalBytes = res.totalBytes
    } else if (res.encoding !== encoding) {
      throw new Error(
        `Inconsistent encoding while reading Project Library file "${source.path}".`,
      )
    }
    accumulatedBytes += res.bytesRead
    if (accumulatedBytes > ARTIFACT_MAX_BYTES) {
      throw new RangeError(
        `Project Library artifact "${source.path}" grew beyond the ${ARTIFACT_MAX_BYTES}-byte preview limit.`,
      )
    }
    chunks.push(res.content)
    if (!res.hasMore) break
    if (res.nextOffset <= offset) {
      throw new Error(
        `Failed to advance while reading Project Library file "${source.path}".`,
      )
    }
    offset = res.nextOffset
  }

  const resolvedMime =
    reportedMime && isAllowedArtifactMime(reportedMime)
      ? reportedMime
      : source.mime && isAllowedArtifactMime(source.mime)
        ? source.mime
        : getArtifactMimeType(source.path)

  if (encoding === 'base64') {
    return {
      encoding: 'base64',
      dataBase64: concatBase64Chunks(chunks),
      mime: resolvedMime,
      totalBytes,
    }
  }
  return {
    encoding: 'utf8',
    text: chunks.join(''),
    mime: resolvedMime,
    totalBytes,
  }
}

/**
 * Builds a main-process `vela.artifacts.register` payload for a loaded
 * `'project-library'` artifact (`inline` for HTML/JSX/TSX/SVG, `inline-binary`
 * for raster images and PDFs), or `null` for non-framed kinds (`markdown`, `mermaid`).
 */
export function buildProjectLibraryRegisterInput(
  scope: string,
  item: SessionArtifactItem,
  loaded: LoadedProjectLibraryContent,
): ArtifactRegisterInput | null {
  if (item.source.kind !== 'project-library') return null
  const { projectKey, path } = item.source
  if (item.kind === 'html' || item.kind === 'jsx' || item.kind === 'svg') {
    if (loaded.encoding !== 'utf8') {
      throw new Error(
        `Cannot preview binary Project Library file "${path}" as ${item.kind}.`,
      )
    }
    const language: ArtifactInlineLanguage =
      item.kind === 'html'
        ? 'html'
        : item.kind === 'svg'
          ? 'svg'
          : item.codeLanguage === 'tsx' || path.toLowerCase().endsWith('.tsx')
            ? 'tsx'
            : 'jsx'
    return {
      scope,
      title: item.title,
      source: {
        kind: 'inline',
        messageId: buildBoundedLibraryArtifactId(projectKey, path),
        blockIndex: 0,
        language,
      },
      content: loaded.text,
      mime: getInlineLanguageMeta(language).mime,
    }
  }
  if (
    item.kind === 'image' ||
    item.kind === 'pdf' ||
    isOfficeOrZipArtifactKind(item.kind)
  ) {
    if (loaded.encoding !== 'base64' || !loaded.dataBase64) {
      throw new Error(
        `Project Library file "${path}" is empty or cannot be previewed as ${item.kind}.`,
      )
    }
    const entryPath = basenamePosix(path)
    const fallbackMime = getArtifactMimeType(entryPath)
    const normalizedLoadedMime = loaded.mime.trim().toLowerCase()
    let mime = fallbackMime
    if (isAllowedInlineBinaryArtifactMime(normalizedLoadedMime)) {
      try {
        resolveInlineBinaryArtifactKind(entryPath, normalizedLoadedMime)
        mime = normalizedLoadedMime
      } catch {
        // Fall back to extension-derived MIME when reported MIME does not match entryPath.
      }
    }
    const resolvedKind = resolveInlineBinaryArtifactKind(entryPath, mime)
    const headerBytes = decodeBase64HeaderBytes(
      loaded.dataBase64,
      resolvedKind === 'pdf' ? PDF_HEADER_SEARCH_BYTES : 16,
    )
    assertInlineBinaryPayloadHeader(resolvedKind, mime, headerBytes, path)
    return {
      scope,
      title: item.title,
      source: {
        kind: 'inline-binary',
        id: buildBoundedLibraryArtifactId(projectKey, path),
        entryPath,
        mime,
      },
      dataBase64: loaded.dataBase64,
    }
  }
  return null
}
