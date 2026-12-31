/**
 * Symlink-safe, regular-file-verified local file descriptor primitives shared
 * by `transcript-byte-io.ts`, `transcript-store/zstd.ts`, and `transcript-store/io.ts`.
 * Strictly Electron-free and cycle-free.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from 'node:fs'

/** Reads up to `length` bytes from `fd` starting at `position` (or current offset when null). */
export function readExactSync(
  fd: number,
  target: Buffer,
  position: number | null,
  length: number,
): number {
  let filled = 0
  while (filled < length) {
    const pos = position === null ? null : position + filled
    const n = readSync(fd, target, filled, length - filled, pos)
    if (n <= 0) break
    filled += n
  }
  return filled
}

/**
 * Opens a local path with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verifies regular
 * file + `nlink === 1` + `fstat` dev/ino parity against `lstat`, and invokes `fn`.
 * Returns `null` when missing (`ENOENT` / `ENOTDIR`), throws on policy violation.
 */
export function withLocalRegularFd<T>(
  safePath: string,
  fn: (fd: number, st: Stats) => T,
): T | null {
  let lst: Stats
  try {
    lst = lstatSync(safePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Transcript is not a regular file: ${safePath}`)
  }
  if (lst.nlink !== 1) {
    throw new Error(
      `Refusing to read transcript with multiple hard links: ${safePath}`,
    )
  }
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  let fd: number
  try {
    fd = openSync(safePath, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
  try {
    const fst = fstatSync(fd)
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      throw new Error(`Transcript changed during open: ${safePath}`)
    }
    if (fst.nlink !== 1) {
      throw new Error(
        `Refusing to read transcript with multiple hard links: ${safePath}`,
      )
    }
    return fn(fd, fst)
  } finally {
    closeSync(fd)
  }
}
