/**
 * Pure Node model and security policy for independent Artifact pop-out
 * `BrowserWindow` instances and safe external-browser export naming.
 * Kept free of `electron` imports so every lifecycle and navigation guard
 * is directly unit-testable under Bun.
 */

import path from 'node:path'
import {
  ARTIFACT_SCHEME,
  type ArtifactSessionHandle,
} from '../../shared/artifacts.ts'
import { isValidArtifactToken } from './registry.ts'

const popoutWindows = new WeakSet<object>()

/** Marks a `BrowserWindow` as an isolated Artifact pop-out so main-window loops and IPC reject it. */
export function registerArtifactPopoutWindow(window: object): void {
  popoutWindows.add(window)
}

/** True when `window` is an isolated Artifact pop-out rather than a main Vela window. */
export function isArtifactPopoutWindow(
  window: object | null | undefined,
): boolean {
  return Boolean(window && popoutWindows.has(window))
}

export type PopoutFrameNavigationInput = {
  url: string
  allowedUrl: string
  isMainFrame: boolean
  initialLoadPending: boolean
}

/**
 * Strict navigation guard for Artifact pop-out windows:
 * - Only the exact initial `vela-artifact://<token>/...` load into the main frame is allowed.
 * - Any subsequent main-frame navigation, external URL, cross-token URL, or subframe navigation is denied.
 */
export function shouldAllowPopoutNavigation(
  input: PopoutFrameNavigationInput,
): boolean {
  if (!input.isMainFrame || !input.initialLoadPending) return false
  if (input.url !== input.allowedUrl) return false
  let parsed: URL
  try {
    parsed = new URL(input.url)
  } catch {
    return false
  }
  if (
    parsed.protocol !== `${ARTIFACT_SCHEME}:` ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    return false
  }
  return isValidArtifactToken(parsed.hostname.toLowerCase())
}

export type PopoutWindowLike = {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  setTitle(title: string): void
  close(): void
  destroy(): void
  on(event: 'closed', listener: () => void): unknown
}

export type PopoutWindowFactory = (options: {
  handle: ArtifactSessionHandle
  title: string
}) => PopoutWindowLike

export type ArtifactPopoutManager = {
  open(handle: ArtifactSessionHandle, titleOverride?: string): boolean
  closeByToken(token: string): boolean
  closeByScope(scope: string): number
  has(token: string): boolean
  count(): number
  dispose(): void
}

/**
 * Manages secondary Artifact pop-out windows keyed by `token`.
 * Reuses an open window for the same token and automatically closes windows
 * when their token or scope is revoked or when the app shuts down (0 leaks).
 */
export function createArtifactPopoutManager(
  createPopoutWindow: PopoutWindowFactory,
): ArtifactPopoutManager {
  const entries = new Map<string, { scope: string; window: PopoutWindowLike }>()
  let disposed = false

  const closeEntry = (
    token: string,
    entry: { scope: string; window: PopoutWindowLike },
  ) => {
    entries.delete(token)
    if (!entry.window.isDestroyed()) {
      entry.window.destroy()
    }
  }

  return {
    open(handle, titleOverride) {
      if (disposed) return false
      const resolvedTitle = titleOverride?.trim() || handle.title || 'Artifact'
      const existing = entries.get(handle.token)
      if (existing) {
        if (!existing.window.isDestroyed()) {
          if (existing.window.isMinimized()) existing.window.restore()
          existing.window.setTitle(resolvedTitle)
          existing.window.show()
          existing.window.focus()
          return true
        }
        entries.delete(handle.token)
      }

      const win = createPopoutWindow({ handle, title: resolvedTitle })
      registerArtifactPopoutWindow(win)
      entries.set(handle.token, { scope: handle.scope, window: win })
      win.on('closed', () => {
        const current = entries.get(handle.token)
        if (current?.window === win) {
          entries.delete(handle.token)
        }
      })
      return true
    },

    closeByToken(token) {
      const existing = entries.get(token)
      if (!existing) return false
      closeEntry(token, existing)
      return true
    },

    closeByScope(scope) {
      let closed = 0
      for (const [token, entry] of [...entries.entries()]) {
        if (entry.scope === scope) {
          closeEntry(token, entry)
          closed++
        }
      }
      return closed
    },

    has(token) {
      const existing = entries.get(token)
      if (!existing) return false
      if (existing.window.isDestroyed()) {
        entries.delete(token)
        return false
      }
      return true
    },

    count() {
      for (const [token, entry] of [...entries.entries()]) {
        if (entry.window.isDestroyed()) entries.delete(token)
      }
      return entries.size
    },

    dispose() {
      if (disposed) return
      disposed = true
      for (const [token, entry] of [...entries.entries()]) {
        closeEntry(token, entry)
      }
    },
  }
}

const BROWSER_EXPORT_EXTENSIONS = new Set([
  'html',
  'htm',
  'svg',
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'avif',
  'md',
  'txt',
])

const MIME_TO_EXPORT_EXT: Readonly<Record<string, string>> = {
  'text/html': 'html',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'text/markdown': 'md',
  'text/plain': 'txt',
}

/**
 * Produces a strictly allowlisted filename for temporary browser export so
 * `shell.openPath` can never launch an executable or script extension.
 */
export function safeBrowserExportFilename(
  token: string,
  entryPath: string,
  mime: string,
): string {
  const baseName = path.posix.basename(entryPath || 'artifact')
  const rawExt = path.posix.extname(baseName).slice(1).toLowerCase()
  const mimeEssence = (mime.split(';', 1)[0] ?? '').trim().toLowerCase()
  const ext = BROWSER_EXPORT_EXTENSIONS.has(rawExt)
    ? rawExt
    : (MIME_TO_EXPORT_EXT[mimeEssence] ?? 'txt')
  const rawStem = baseName
    .slice(0, rawExt ? -(rawExt.length + 1) : baseName.length)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const stem = rawStem || 'artifact'
  return `${stem}-${token.slice(0, 8)}.${ext}`
}
