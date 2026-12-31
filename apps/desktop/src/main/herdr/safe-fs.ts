/**
 * Shared path-containment and symlink-safe bounded file reading helpers for `main/herdr`.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import path from 'node:path'

/** Returns true when `candidate` is a strict descendant of `root` (never equal or outside). */
export function isStrictlyInside(
  root: string,
  candidate: string,
  pathImpl: Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'> = path,
): boolean {
  const rel = pathImpl.relative(root, candidate)
  return (
    Boolean(rel) &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${pathImpl.sep}`) &&
    !pathImpl.isAbsolute(rel)
  )
}

export type ReadLocalBoundedOptions = {
  /** Read from the end of the file (dropping a leading partial line when truncated). */
  fromTail?: boolean
  /** Return `null` instead of `''` when the regular file is empty. */
  emptyAsNull?: boolean
  /** Return `null` when the file size exceeds `maxBytes`. */
  rejectOversize?: boolean
}

/**
 * Reads up to `maxBytes` from a regular local file without following symlinks or
 * blocking on FIFOs (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`).
 */
export function readLocalBoundedNoFollow(
  filePath: string,
  maxBytes: number,
  options?: ReadLocalBoundedOptions,
): string | null {
  if (!filePath || filePath.includes('\0') || maxBytes <= 0) return null
  const fromTail = options?.fromTail ?? false
  const emptyAsNull = options?.emptyAsNull ?? false
  const rejectOversize = options?.rejectOversize ?? false
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  let fd: number
  try {
    fd = openSync(filePath, flags)
  } catch {
    return null
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return null
    if (rejectOversize && info.size > maxBytes) return null
    if (info.size <= 0) return emptyAsNull ? null : ''
    const start = fromTail ? Math.max(0, info.size - maxBytes) : 0
    const toRead = fromTail ? info.size - start : Math.min(info.size, maxBytes)
    if (toRead <= 0) return emptyAsNull ? null : ''
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, start + offset)
      if (n <= 0) break
      offset += n
    }
    const text = buf.subarray(0, offset).toString('utf8')
    if (!fromTail || start === 0) return text
    const firstNewline = text.indexOf('\n')
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}
