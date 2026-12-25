/**
 * Strict workspace path-containment and symlink-rejection guards shared across
 * Herdr shadow-git checkpoints and engine-native file restores.
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isStrictlyInside } from './safe-fs.ts'

export const MAX_PREVIEW_FILES = 20
export const MAX_PREVIEW_FILE_BYTES = 256 * 1024
export const MAX_DIFF_ROWS_PER_FILE = 120

export class WorkspaceContainmentError extends Error {
  readonly code = 'unsafe_path' as const
  readonly rawPath: string

  constructor(rawPath: string, message: string) {
    super(message)
    this.name = 'WorkspaceContainmentError'
    this.rawPath = rawPath
  }
}

export type SafeWorkspacePath = {
  absPath: string
  relPath: string
  realRoot: string
}

/**
 * Validates that `rawPath` lies strictly inside `workspaceRoot`, contains no NUL
 * or backslash escapes, and traverses zero symbolic links.
 */
export function resolveSafeWorkspacePath(
  workspaceRoot: string,
  rawPath: string,
): SafeWorkspacePath {
  if (!workspaceRoot || workspaceRoot.includes('\0')) {
    throw new WorkspaceContainmentError(
      rawPath,
      'Invalid workspace root directory',
    )
  }
  const rootStat = lstatSync(workspaceRoot, { throwIfNoEntry: false })
  if (!rootStat?.isDirectory()) {
    throw new WorkspaceContainmentError(
      rawPath,
      'Workspace root does not exist or is not a directory',
    )
  }
  const realRoot = realpathSync(workspaceRoot)

  if (!rawPath?.trim()) {
    throw new WorkspaceContainmentError(rawPath, 'File path must not be empty')
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new WorkspaceContainmentError(
      rawPath,
      `Unsafe file path rejected: ${rawPath}`,
    )
  }
  if (rawPath.split('/').some((segment) => segment === '..')) {
    throw new WorkspaceContainmentError(
      rawPath,
      `Path traversal outside workspace root is forbidden: ${rawPath}`,
    )
  }

  const normalizedRoot = resolve(workspaceRoot)
  const candidate = isAbsolute(rawPath)
    ? resolve(rawPath)
    : resolve(normalizedRoot, rawPath)

  // Support macOS `/var` -> `/private/var` aliasing when callers pass either form.
  let logicalBase = normalizedRoot
  let effectiveCandidate = candidate
  if (!isStrictlyInside(normalizedRoot, candidate)) {
    if (isStrictlyInside(realRoot, candidate)) {
      logicalBase = realRoot
      effectiveCandidate = candidate
    } else {
      throw new WorkspaceContainmentError(
        rawPath,
        `File path escapes workspace root: ${rawPath}`,
      )
    }
  }

  const relNative = relative(logicalBase, effectiveCandidate)
  if (!relNative || relNative === '.' || relNative.startsWith('..')) {
    throw new WorkspaceContainmentError(
      rawPath,
      `File path escapes workspace root: ${rawPath}`,
    )
  }

  const segments = relNative.split(sep).filter(Boolean)
  let current = realRoot
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    if (segment === '.' || segment === '..') {
      throw new WorkspaceContainmentError(
        rawPath,
        `Path traversal outside workspace root is forbidden: ${rawPath}`,
      )
    }
    current = join(current, segment)
    const entry = lstatSync(current, { throwIfNoEntry: false })
    if (!entry) break
    if (entry.isSymbolicLink()) {
      throw new WorkspaceContainmentError(
        rawPath,
        `Refusing to follow symbolic link inside workspace: ${rawPath}`,
      )
    }
    const isFinal = i === segments.length - 1
    if (!isFinal && !entry.isDirectory()) {
      throw new WorkspaceContainmentError(
        rawPath,
        `Parent path is not a directory: ${rawPath}`,
      )
    }
    if (isFinal && !entry.isFile()) {
      throw new WorkspaceContainmentError(
        rawPath,
        `Target path is not a regular file: ${rawPath}`,
      )
    }
    const realEntry = realpathSync(current)
    if (!isStrictlyInside(realRoot, realEntry)) {
      throw new WorkspaceContainmentError(
        rawPath,
        `Resolved realpath escapes workspace root: ${rawPath}`,
      )
    }
  }

  return {
    absPath: join(realRoot, ...segments),
    relPath: segments.join('/'),
    realRoot,
  }
}

/** Validates that a plain backup filename lies strictly inside `backupRoot` with zero symlinks. */
export function resolveSafeBackupFile(
  backupRoot: string,
  backupFileName: string,
): string {
  if (
    !backupFileName ||
    backupFileName.includes('\0') ||
    backupFileName.includes('/') ||
    backupFileName.includes('\\') ||
    backupFileName === '.' ||
    backupFileName === '..'
  ) {
    throw new WorkspaceContainmentError(
      backupFileName,
      `Invalid backup file name: ${backupFileName}`,
    )
  }
  const rootStat = lstatSync(backupRoot, { throwIfNoEntry: false })
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkspaceContainmentError(
      backupFileName,
      'Backup directory is missing or unsafe',
    )
  }
  const realRoot = realpathSync(backupRoot)
  const absPath = join(realRoot, backupFileName)
  if (!isStrictlyInside(realRoot, absPath)) {
    throw new WorkspaceContainmentError(
      backupFileName,
      `Backup file escapes backup directory: ${backupFileName}`,
    )
  }
  const fileStat = lstatSync(absPath, { throwIfNoEntry: false })
  if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new WorkspaceContainmentError(
      backupFileName,
      `Backup file is missing or not a regular file: ${backupFileName}`,
    )
  }
  if (!isStrictlyInside(realRoot, realpathSync(absPath))) {
    throw new WorkspaceContainmentError(
      backupFileName,
      `Backup file realpath escapes backup directory: ${backupFileName}`,
    )
  }
  return absPath
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192)
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

/**
 * Atomically writes `data` to `absPath` via an exclusive no-follow sibling temp
 * file, optionally rejecting symlinks or non-regular files at the destination.
 */
export function writeFileAtomicNoFollow(
  absPath: string,
  data: Buffer,
  options?: { rejectSymlinkTarget?: boolean },
): void {
  mkdirSync(dirname(absPath), { recursive: true })
  if (options?.rejectSymlinkTarget) {
    const existing = lstatSync(absPath, { throwIfNoEntry: false })
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new WorkspaceContainmentError(
        absPath,
        `Refusing to overwrite symlink or non-regular file: ${absPath}`,
      )
    }
  }
  const tmp = `${absPath}.vela-tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(tmp, flags, 0o644)
  try {
    writeFileSync(fd, data)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, absPath)
}
