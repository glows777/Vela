/**
 * Direct read-only local `vela.db` + `<agentDir>/blobs/` output image loader.
 *
 * Serves assistant images and image-valued tool results for local `vela`
 * transcripts with ZERO `vela daemon` process, strict active-branch scoping,
 * canonical `<agentDir>/blobs/` path containment (`O_NOFOLLOW`), exact byte
 * length & SHA-256 verification, and bounded 480px LRU thumbnail caching.
 */

import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachment-mime.ts'
import type { ReadOutputImageInput } from '../../shared/images.ts'
import {
  decodeImageBytes,
  imageData,
  rasterDataUrl,
  record,
} from '../image-data.ts'
import {
  isOutputImagePart,
  resultParts,
  verifiesDeliveredImage,
} from '../output-image-parts.ts'
import type { ImageThumbnailCache } from './image-cache.ts'
import { asRecord, isValidVelaSessionId } from './parsers/normalize.ts'
import {
  ACTIVE_BRANCH_CTE,
  type RawMessageRow,
  rawRowToBridgedMessage,
  safeJsonParse,
  withReadonlyVelaDb,
} from './vela-direct-read.ts'

type RawBlobRow = {
  id: string
  session_id: string | null
  message_id: string | null
  direction: string
  size_bytes: number
  sha256: string
  storage_path: string
}

const OPEN_NOFOLLOW_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

function isValidIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isInsideRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

function readContainedBlobBytes(
  agentDir: string,
  storagePath: string,
  expectedSize: number,
  expectedSha256: string,
): Buffer | undefined {
  let blobsRoot: string
  try {
    blobsRoot = realpathSync(join(agentDir, 'blobs'))
  } catch {
    return undefined
  }
  const absTarget = resolve(storagePath)
  let parentReal: string
  try {
    parentReal = realpathSync(dirname(absTarget))
  } catch {
    return undefined
  }
  const leaf = basename(absTarget)
  if (!leaf || leaf === '.' || leaf === '..') return undefined
  const containedPath = join(parentReal, leaf)
  if (!isInsideRoot(blobsRoot, containedPath)) return undefined

  let fd: number | undefined
  try {
    fd = openSync(containedPath, OPEN_NOFOLLOW_FLAGS)
    const st = fstatSync(fd)
    if (
      !st.isFile() ||
      st.size <= 0 ||
      st.size > MAX_ATTACHMENT_BYTES ||
      st.size !== expectedSize
    ) {
      return undefined
    }
    const bytes = readFileSync(fd)
    if (bytes.length !== expectedSize) return undefined
    if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
      return undefined
    }
    return bytes
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors on read-only file descriptors.
      }
    }
  }
}

type ResolvedVelaImagePayload =
  | { kind: 'cached'; url: string }
  | { kind: 'raw'; bytes: Buffer; cacheKey: string | null }

function readOutboundBlobPayload(
  db: DatabaseSync,
  agentDir: string,
  sessionId: string,
  blobId: string,
  messageId: string | undefined,
  thumbnail: boolean,
  imageCache?: ImageThumbnailCache,
): ResolvedVelaImagePayload | undefined {
  const blob = db
    .prepare(
      `SELECT id, session_id, message_id, direction, size_bytes, sha256, storage_path
       FROM blobs WHERE id = ?`,
    )
    .get(blobId) as RawBlobRow | undefined
  if (
    !blob ||
    blob.id !== blobId ||
    blob.session_id !== sessionId ||
    blob.direction !== 'outbound' ||
    (blob.message_id !== null && blob.message_id !== messageId) ||
    blob.size_bytes <= 0 ||
    blob.size_bytes > MAX_ATTACHMENT_BYTES
  ) {
    return undefined
  }
  const cacheKey = thumbnail
    ? `vela-out-blob\0${sessionId}\0${blob.id}\0${blob.sha256}`
    : null
  const cached = imageCache?.get(cacheKey)
  if (cached) return { kind: 'cached', url: cached }

  const bytes = readContainedBlobBytes(
    agentDir,
    blob.storage_path,
    blob.size_bytes,
    blob.sha256,
  )
  if (!bytes) return undefined
  return { kind: 'raw', bytes, cacheKey }
}

function resolveImagePartPayload(
  db: DatabaseSync,
  agentDir: string,
  sessionId: string,
  part: unknown,
  messageId: string | undefined,
  thumbnail: boolean,
  imageCache?: ImageThumbnailCache,
): ResolvedVelaImagePayload | undefined {
  if (!isOutputImagePart(part)) return undefined
  const entry = record(part)
  if (entry?.type === 'image-ref') {
    if (typeof entry.blobId !== 'string' || !entry.blobId) return undefined
    return readOutboundBlobPayload(
      db,
      agentDir,
      sessionId,
      entry.blobId,
      messageId,
      thumbnail,
      imageCache,
    )
  }
  const bytes = decodeImageBytes(imageData(entry))
  if (!bytes) return undefined
  const cacheKey = thumbnail
    ? `vela-out-inline\0${createHash('sha256').update(bytes).digest('hex')}\0${bytes.length}`
    : null
  const cached = imageCache?.get(cacheKey)
  if (cached) return { kind: 'cached', url: cached }
  return { kind: 'raw', bytes, cacheKey }
}

/** Reads an authorized local `vela` transcript output image directly from `vela.db` / `blobs/`. */
export async function readLocalVelaOutputImage(
  agentDir: string,
  input: ReadOutputImageInput,
  imageCache?: ImageThumbnailCache,
): Promise<string | undefined> {
  if (
    !input ||
    typeof input.sessionId !== 'string' ||
    !isValidVelaSessionId(input.sessionId) ||
    !record(input.ref)
  ) {
    return undefined
  }
  const { sessionId, ref } = input
  const thumbnail = input.thumbnail === true

  let resolved: ResolvedVelaImagePayload | undefined
  try {
    resolved = withReadonlyVelaDb(agentDir, (db) => {
      if (ref.kind === 'delivered') {
        if (
          typeof ref.messageId !== 'string' ||
          !ref.messageId ||
          typeof ref.blobId !== 'string' ||
          !ref.blobId ||
          typeof ref.proof !== 'string' ||
          !verifiesDeliveredImage(sessionId, ref)
        ) {
          return undefined
        }
        return readOutboundBlobPayload(
          db,
          agentDir,
          sessionId,
          ref.blobId,
          ref.messageId,
          thumbnail,
          imageCache,
        )
      }

      if (ref.kind === 'event') {
        if (!isValidIndex(ref.item) || !isValidIndex(ref.seq) || ref.seq === 0)
          return undefined
        const row = db
          .prepare(
            `SELECT seq, type, payload_json
             FROM events
             WHERE session_id = ? AND seq = ? AND type = 'tool_finished'
             LIMIT 1`,
          )
          .get(sessionId, ref.seq) as
          | { seq: number; type: string; payload_json: string }
          | undefined
        if (!row) return undefined
        const payload = asRecord(safeJsonParse(row.payload_json))
        if (
          !payload ||
          payload.runId !== ref.runId ||
          payload.toolCallId !== ref.callId
        ) {
          return undefined
        }
        const toolName =
          typeof payload.toolName === 'string' ? payload.toolName : undefined
        return resolveImagePartPayload(
          db,
          agentDir,
          sessionId,
          resultParts(payload.result, toolName)[ref.item],
          undefined,
          thumbnail,
          imageCache,
        )
      }

      if (
        (ref.kind !== 'message' && ref.kind !== 'native') ||
        typeof ref.messageId !== 'string' ||
        !ref.messageId
      ) {
        return undefined
      }

      const row = db
        .prepare(
          `${ACTIVE_BRANCH_CTE}
           SELECT m.id, m.session_id, m.run_id, m.seq, m.kind, m.role, m.content_json,
                  m.details_json, m.input_tokens, m.output_tokens, m.cache_read_tokens,
                  m.cache_write_tokens, m.created_at
           FROM branch
           JOIN vela_messages m ON m.session_id = ? AND m.id = branch.id
           WHERE m.id = ?
           LIMIT 1`,
        )
        .get(sessionId, sessionId, sessionId, ref.messageId) as
        | RawMessageRow
        | undefined
      if (!row) return undefined
      const msg = rawRowToBridgedMessage(row)

      if (ref.kind === 'native') {
        if (msg.role !== 'assistant' || !isValidIndex(ref.item))
          return undefined
        const tools = record(msg.details)?.tools
        const tool = Array.isArray(tools)
          ? tools.find((entry) => record(entry)?.id === ref.callId)
          : undefined
        const toolRec = record(tool)
        if (!toolRec) return undefined
        const name = typeof toolRec.name === 'string' ? toolRec.name : undefined
        return resolveImagePartPayload(
          db,
          agentDir,
          sessionId,
          resultParts(toolRec.output ?? toolRec.content, name)[ref.item],
          msg.id,
          thumbnail,
          imageCache,
        )
      }

      if (!isValidIndex(ref.part) || !Array.isArray(msg.content)) {
        return undefined
      }
      const part = record(msg.content[ref.part])
      if (!part) return undefined
      if (ref.item === undefined && msg.role === 'assistant') {
        return resolveImagePartPayload(
          db,
          agentDir,
          sessionId,
          part,
          msg.id,
          thumbnail,
          imageCache,
        )
      }
      if (
        isValidIndex(ref.item) &&
        (msg.role === 'tool' || msg.role === 'assistant') &&
        part.type === 'tool_result' &&
        part.toolCallId === ref.callId
      ) {
        return resolveImagePartPayload(
          db,
          agentDir,
          sessionId,
          resultParts(part.output)[ref.item],
          msg.id,
          thumbnail,
          imageCache,
        )
      }
      return undefined
    })
  } catch {
    return undefined
  }

  if (!resolved) return undefined
  if (resolved.kind === 'cached') return resolved.url
  if (imageCache) {
    return await imageCache.encodeAndCache(
      resolved.bytes,
      thumbnail,
      resolved.cacheKey,
    )
  }
  return rasterDataUrl(resolved.bytes)
}
