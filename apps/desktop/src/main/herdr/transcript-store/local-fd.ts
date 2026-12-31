/**
 * Symlink-safe, regular-file-verified local file descriptor primitives shared
 * by `transcript-byte-io.ts`, `transcript-linescan.ts`, `zstd.ts`, and `io.ts`.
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
import { TAIL_FINGERPRINT_BYTES } from './types.ts'

export const LOCAL_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

export function readExactSync(
  fd: number,
  target: Buffer,
  position: number | null,
  length: number,
): number {
  let filled = 0
  while (filled < length) {
    const n = readSync(
      fd,
      target,
      filled,
      length - filled,
      position === null ? null : position + filled,
    )
    if (n <= 0) break
    filled += n
  }
  return filled
}

export function readLocalFingerprintBuf(
  fd: number,
  endByte: number,
): { buf: Buffer; bytesRead: number } {
  if (endByte <= 0) return { buf: Buffer.alloc(0), bytesRead: 0 }
  const len = Math.min(TAIL_FINGERPRINT_BYTES, endByte)
  const buf = Buffer.allocUnsafe(len)
  const got = readExactSync(fd, buf, endByte - len, len)
  return { buf: buf.subarray(0, got), bytesRead: got }
}

export function readLocalFingerprintSync(fd: number, endByte: number) {
  const { buf, bytesRead } = readLocalFingerprintBuf(fd, endByte)
  return { hex: buf.toString('hex'), bytesRead }
}

export function assertSafeRegularStat(filePath: string, stat: Stats): void {
  if (!stat.isFile())
    throw new Error(`Transcript is not a regular file: ${filePath}`)
  if (stat.nlink !== 1)
    throw new Error(
      `Refusing to read transcript with multiple hard links: ${filePath}`,
    )
}

const isMissingErrno = (err: unknown) => {
  const code = (err as NodeJS.ErrnoException)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Opens `safePath` with `O_NOFOLLOW`, verifies regular file + `nlink === 1` + dev/ino parity. */
export function withLocalRegularFd<T>(
  safePath: string,
  fn: (fd: number, st: Stats) => T,
): T | null {
  let lst: Stats
  try {
    lst = lstatSync(safePath)
  } catch (err) {
    if (isMissingErrno(err)) return null
    throw err
  }
  if (lst.isSymbolicLink())
    throw new Error(`Transcript is not a regular file: ${safePath}`)
  assertSafeRegularStat(safePath, lst)
  let fd: number
  try {
    fd = openSync(safePath, LOCAL_OPEN_FLAGS)
  } catch (err) {
    if (isMissingErrno(err)) return null
    throw err
  }
  try {
    const fst = fstatSync(fd)
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino)
      throw new Error(`Transcript changed during open: ${safePath}`)
    assertSafeRegularStat(safePath, fst)
    return fn(fd, fst)
  } finally {
    closeSync(fd)
  }
}
