/**
 * Symlink-safe (`O_NOFOLLOW`) streaming JSONL read, O(1) tail timestamp read,
 * and atomic `O_APPEND` write primitives for `ProjectChannelStore`.
 */

import { constants as fsConstants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ProjectMessage } from '../../shared/projects.ts'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  withPathQueue,
} from './atomic-fs.ts'
import { parseChannelJsonlLine } from './channel-store-schemas.ts'
import { assertContainedPath } from './paths.ts'

const STREAM_CHUNK_BYTES = 256 * 1024

async function openRegularReadOnlyNoFollow(
  filePath: string,
  rootBoundary: string,
): Promise<{
  handle: Awaited<ReturnType<typeof open>>
  size: number
} | null> {
  assertContainedPath(rootBoundary, filePath)
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(filePath, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') {
      throw new Error(`Refusing to follow symbolic link at ${filePath}.`)
    }
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new Error(`Expected regular file at ${filePath}.`)
    }
    if (info.nlink > 1) {
      throw new Error(`Refusing hard-linked file at ${filePath}.`)
    }
    return { handle, size: info.size }
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}

/**
 * Streams and parses a JSONL message log in bounded 256 KiB chunks with no
 * whole-file size cliff, enforcing `O_NOFOLLOW`, regular-file, and hardlink checks.
 */
export async function readJsonlMessagesStream(
  filePath: string,
  rootBoundary: string,
): Promise<ProjectMessage[]> {
  const opened = await openRegularReadOnlyNoFollow(filePath, rootBoundary)
  if (!opened) return []
  const { handle } = opened
  try {
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
    const decoder = new TextDecoder('utf-8')
    const messages: ProjectMessage[] = []
    let carry = ''
    let lineNumber = 0
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null)
      if (bytesRead <= 0) break
      const text =
        carry + decoder.decode(buf.subarray(0, bytesRead), { stream: true })
      const parts = text.split('\n')
      carry = parts.pop() ?? ''
      for (const line of parts) {
        lineNumber++
        const msg = parseChannelJsonlLine(line, filePath, lineNumber)
        if (msg) messages.push(msg)
      }
    }
    carry += decoder.decode()
    if (carry.trim()) {
      lineNumber++
      const msg = parseChannelJsonlLine(carry, filePath, lineNumber)
      if (msg) messages.push(msg)
    }
    return messages
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Reads the timestamp of the last message in a JSONL log in O(1) via a 256 KiB
 * tail read (falling back to streaming scan only if a single line exceeds 256 KiB).
 */
export async function readLastMessageTimestampTail(
  filePath: string,
  rootBoundary: string,
): Promise<number> {
  const opened = await openRegularReadOnlyNoFollow(filePath, rootBoundary)
  if (!opened) return 0
  const { handle, size } = opened
  if (size <= 0) {
    await handle.close().catch(() => {})
    return 0
  }
  let tailOverflow = false
  try {
    const readLen = Math.min(size, STREAM_CHUNK_BYTES)
    const offset = size - readLen
    const buf = Buffer.allocUnsafe(readLen)
    let filled = 0
    while (filled < readLen) {
      const { bytesRead } = await handle.read(
        buf,
        filled,
        readLen - filled,
        offset + filled,
      )
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    const text = buf.subarray(0, filled).toString('utf8')
    const lines = text.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i]!.trim()
      if (!trimmed) continue
      if (offset > 0 && i === 0) {
        tailOverflow = true
        break
      }
      try {
        const parsed = JSON.parse(trimmed) as { timestamp?: unknown }
        if (
          parsed &&
          typeof parsed.timestamp === 'number' &&
          Number.isFinite(parsed.timestamp) &&
          parsed.timestamp >= 0
        ) {
          return parsed.timestamp
        }
      } catch {
        tailOverflow = true
      }
      break
    }
  } finally {
    await handle.close().catch(() => {})
  }
  if (!tailOverflow) return 0
  const all = await readJsonlMessagesStream(filePath, rootBoundary)
  return all.length > 0 ? all[all.length - 1]!.timestamp : 0
}

/** Appends a single JSONL line atomically (`O_APPEND | O_NOFOLLOW`, `0600` perms, `fsync`). */
export async function appendJsonlLineLocked(
  filePath: string,
  line: string,
  rootBoundary: string,
): Promise<void> {
  await withPathQueue(filePath, async () => {
    assertContainedPath(rootBoundary, filePath)
    await ensurePrivateDir(dirname(filePath), {
      rootBoundary,
      mode: PRIVATE_DIR_MODE,
    })
    const existing = await lstat(filePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new Error(`Refusing to append to symbolic link at ${filePath}.`)
      }
      if (!existing.isFile()) {
        throw new Error(
          `Refusing to append to non-regular file at ${filePath}.`,
        )
      }
      if (existing.nlink > 1) {
        throw new Error(
          `Refusing to append to hard-linked file at ${filePath}.`,
        )
      }
    }

    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_APPEND |
      (fsConstants.O_NOFOLLOW ?? 0)
    const buffer = Buffer.from(line, 'utf8')
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(filePath, flags, PRIVATE_FILE_MODE)
      const info = await handle.stat()
      if (!info.isFile()) {
        throw new Error(`Expected regular file at ${filePath}.`)
      }
      if (info.nlink > 1) {
        throw new Error(`Refusing hard-linked file at ${filePath}.`)
      }
      let offset = 0
      while (offset < buffer.length) {
        const written = await handle.write(
          buffer,
          offset,
          buffer.length - offset,
        )
        if (written.bytesWritten <= 0) {
          throw new Error(`Short write while appending to ${filePath}.`)
        }
        offset += written.bytesWritten
      }
      await handle.chmod(PRIVATE_FILE_MODE)
      await handle.sync()
    } finally {
      await handle?.close().catch(() => {})
    }
  })
}
