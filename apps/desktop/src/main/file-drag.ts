/**
 * Strict main-frame-only native file drag-out helper (`webContents.startDrag`).
 * Validates that every dragged path is an absolute, existing regular file on
 * this local machine inside allowed local workspace/project/Vela/attachment
 * roots, rejecting remote paths, directories, special files, and symlink escapes.
 *
 * Kept Electron-import-free so unit tests verify every security boundary cleanly.
 */

import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'
import { parseHerdrAttachmentPath } from '../shared/herdr-attachments.ts'
import {
  isAllowedRevealPath,
  partitionExtraOpenFolderRoots,
} from './desktop-maintenance.ts'
import { resolveLocalHerdrAttachmentTarget } from './herdr/image-cache.ts'

/** Valid 16x16 subtle paper-outline PNG fallback so `startDrag` always has a non-empty icon. */
export const FALLBACK_FILE_DRAG_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAKElEQVR4nGNgoBbIyyv+TwrGasCPH7++EoNHDRgNg+GeDvIoyUzkAgBqJD9HgWJX0wAAAABJRU5ErkJggg=='

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control characters in file paths
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

export type ValidateLocalDragFileOptions = {
  /** Base Vela data directory (e.g. `~/.vela`) plus any pinned/project/Herdr local roots. */
  agentDir: string
  extraLocalRoots?: readonly string[]
  /** Optional active `herdr-core` socket path for validating local uploaded attachments. */
  herdrSocketPath?: string | null
  home?: string
  env?: Record<string, string | undefined>
}

type LocalDragValidationResult =
  | { ok: true; path: string }
  | { ok: false; reason: string }

function fail(reason: string): LocalDragValidationResult {
  return { ok: false, reason }
}

function isAllowedDragRootMatch(
  candidatePath: string,
  allowedRoots: readonly string[],
  options: ValidateLocalDragFileOptions,
): boolean {
  if (isAllowedRevealPath(candidatePath, allowedRoots)) return true
  const parsedAttachment = parseHerdrAttachmentPath(candidatePath)
  if (!parsedAttachment) return false
  const env = options.env ?? process.env
  const home = options.home ?? (env.HOME || env.USERPROFILE || homedir())
  const resolvedAttachment = resolveLocalHerdrAttachmentTarget(
    options.herdrSocketPath ?? null,
    parsedAttachment,
    home,
    env,
  )
  if (!resolvedAttachment) return false
  try {
    return realpathSync(resolvedAttachment) === realpathSync(candidatePath)
  } catch {
    return false
  }
}

/**
 * Validates that `rawPath` is an absolute path to an existing regular local file
 * within allowed local roots, rejecting directories, remote paths, nonexistent
 * paths, special files (FIFOs/sockets/devices), and symlinks escaping allowed roots.
 */
export function validateLocalDragFilePath(
  rawPath: unknown,
  options: ValidateLocalDragFileOptions,
): LocalDragValidationResult {
  if (typeof rawPath !== 'string') {
    return fail('Drag file path must be a string')
  }
  const trimmed = rawPath.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) {
    return fail('Drag file path is empty or contains invalid characters')
  }
  if (URL_SCHEME_RE.test(trimmed) || !isAbsolute(trimmed)) {
    return fail('Drag file path must be an absolute local filesystem path')
  }

  const normalized = resolve(trimmed)
  let linkStat: ReturnType<typeof lstatSync>
  try {
    linkStat = lstatSync(normalized)
  } catch {
    return fail('File does not exist on this computer')
  }

  const extra = partitionExtraOpenFolderRoots(options.extraLocalRoots)
  const allowedRoots = [options.agentDir, ...extra.prefixRoots]

  if (linkStat.isSymbolicLink()) {
    let realTarget: string
    let targetStat: ReturnType<typeof statSync>
    try {
      realTarget = realpathSync(normalized)
      targetStat = statSync(realTarget)
    } catch {
      return fail('Symlink target does not exist on this computer')
    }
    if (!targetStat.isFile()) {
      return fail('Only regular files can be dragged out')
    }
    if (
      !isAllowedRevealPath(dirname(normalized), allowedRoots) ||
      !isAllowedRevealPath(realTarget, allowedRoots)
    ) {
      return fail('Cannot drag a symlink that escapes allowed local folders')
    }
    return { ok: true, path: realTarget }
  }

  if (!linkStat.isFile()) {
    return fail('Only regular files can be dragged out')
  }

  let realPath: string
  let realStat: ReturnType<typeof statSync>
  try {
    realPath = realpathSync(normalized)
    realStat = statSync(realPath)
  } catch {
    return fail('File is no longer accessible on this computer')
  }
  if (!realStat.isFile()) {
    return fail('Only regular files can be dragged out')
  }

  if (
    !isAllowedDragRootMatch(normalized, allowedRoots, options) &&
    !isAllowedDragRootMatch(realPath, allowedRoots, options)
  ) {
    return fail(
      'Cannot drag a file outside allowed local project or workspace folders',
    )
  }

  return { ok: true, path: realPath }
}

export type FileDragSenderLike = {
  isDestroyed(): boolean
  startDrag(item: { file: string; icon: unknown }): void
}

type FileDragIpcEventLike<TSender extends FileDragSenderLike> = {
  sender: TSender
  senderFrame: unknown
}

export type FileDragIpcLike<TSender extends FileDragSenderLike> = {
  on(
    channel: string,
    listener: (event: FileDragIpcEventLike<TSender>, payload: unknown) => void,
  ): void
  removeListener(
    channel: string,
    listener: (event: FileDragIpcEventLike<TSender>, payload: unknown) => void,
  ): void
}

/**
 * Attaches the main-frame-only `START_FILE_DRAG` listener to `ipcMain`.
 * Invalid paths or unauthorized frames are rejected cleanly without calling `startDrag`.
 */
export function attachFileDragIpcListener<
  TSender extends FileDragSenderLike,
>(options: {
  channel: string
  ipc: FileDragIpcLike<TSender>
  isAuthorized: (sender: TSender, senderFrame: unknown) => boolean
  getValidationOptions: () => ValidateLocalDragFileOptions
  getDragIcon: (filePath: string) => unknown
}): () => void {
  const onStartDrag = (
    event: FileDragIpcEventLike<TSender>,
    payload: unknown,
  ) => {
    if (!options.isAuthorized(event.sender, event.senderFrame)) return
    if (event.sender.isDestroyed()) return
    const validated = validateLocalDragFilePath(
      payload,
      options.getValidationOptions(),
    )
    if (!validated.ok) return
    const icon = options.getDragIcon(validated.path)
    if (!icon) return
    try {
      event.sender.startDrag({ file: validated.path, icon })
    } catch {
      // Ignore transient native drag rejection if the pointer already released.
    }
  }
  options.ipc.on(options.channel, onStartDrag)
  return () => {
    options.ipc.removeListener(options.channel, onStartDrag)
  }
}
