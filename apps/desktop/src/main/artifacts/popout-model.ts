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
  isValidArtifactToken,
} from '../../shared/artifacts.ts'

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

export type ArtifactPopoutManagerOptions = {
  /**
   * Clones the source artifact into a dedicated pop-out token so the pop-out
   * window survives transient `<ArtifactsPanel />` iframe token revocations
   * (closing the drawer, switching artifacts, or switching tabs).
   */
  cloneToken?: (sourceToken: string) => ArtifactSessionHandle
  /** Releases the owned pop-out token when the pop-out window closes or disposes. */
  onReleaseToken?: (ownedToken: string) => void
}

/**
 * Computes a stable identity key for an artifact within its scope so re-opening
 * Pop-out focuses the existing window even after the panel mints a fresh token.
 */
export function artifactPopoutSourceKey(handle: ArtifactSessionHandle): string {
  const src = handle.source
  switch (src.kind) {
    case 'inline':
      return `${handle.scope}\0inline\0${src.messageId}\0${src.blockIndex}\0${src.language}`
    case 'workspace': {
      const targetKey =
        src.target.kind === 'herdr'
          ? `herdr:${src.target.address}`
          : `session:${src.target.sessionId}`
      return `${handle.scope}\0ws\0${targetKey}\0${src.path}`
    }
    case 'open-artifacts':
      return `${handle.scope}\0oa\0${src.artifactId}\0${src.url}`
    case 'mcp-app':
      return `${handle.scope}\0mcp\0${src.server}\0${src.resourceUri}`
  }
}

export type ArtifactPopoutManager = {
  open(handle: ArtifactSessionHandle, titleOverride?: string): boolean
  closeByToken(token: string): boolean
  closeByScope(scope: string): number
  has(token: string): boolean
  count(): number
  dispose(): void
}

type PopoutEntry = {
  scope: string
  ownedToken: string
  window: PopoutWindowLike
}

/**
 * Manages secondary Artifact pop-out windows keyed by source artifact identity.
 * Each pop-out owns a cloned token (when `cloneToken` is provided) so closing the
 * side panel or switching artifacts never kills the pop-out window, while closing
 * the pop-out window, revoking the session scope, LRU-evicting the owned token,
 * or quitting the app cleans up both the window and its token with zero leaks.
 */
export function createArtifactPopoutManager(
  createPopoutWindow: PopoutWindowFactory,
  options: ArtifactPopoutManagerOptions = {},
): ArtifactPopoutManager {
  const entries = new Map<string, PopoutEntry>()
  let disposed = false

  const closeEntry = (key: string, entry: PopoutEntry) => {
    entries.delete(key)
    if (!entry.window.isDestroyed()) {
      entry.window.destroy()
    }
    options.onReleaseToken?.(entry.ownedToken)
  }

  return {
    open(handle, titleOverride) {
      if (disposed) return false
      const key = artifactPopoutSourceKey(handle)
      const resolvedTitle = titleOverride?.trim() || handle.title || 'Artifact'
      const existing = entries.get(key)
      if (existing) {
        if (!existing.window.isDestroyed()) {
          if (existing.window.isMinimized()) existing.window.restore()
          existing.window.setTitle(resolvedTitle)
          existing.window.show()
          existing.window.focus()
          return true
        }
        entries.delete(key)
        options.onReleaseToken?.(existing.ownedToken)
      }

      const ownedHandle = options.cloneToken
        ? options.cloneToken(handle.token)
        : handle
      let win: PopoutWindowLike
      try {
        win = createPopoutWindow({ handle: ownedHandle, title: resolvedTitle })
      } catch (error) {
        if (options.cloneToken) {
          options.onReleaseToken?.(ownedHandle.token)
        }
        throw error
      }
      registerArtifactPopoutWindow(win)
      entries.set(key, {
        scope: ownedHandle.scope,
        ownedToken: ownedHandle.token,
        window: win,
      })
      win.on('closed', () => {
        const current = entries.get(key)
        if (current?.window === win) {
          entries.delete(key)
          options.onReleaseToken?.(current.ownedToken)
        }
      })
      return true
    },

    closeByToken(token) {
      let closed = false
      for (const [key, entry] of [...entries.entries()]) {
        if (entry.ownedToken === token) {
          closeEntry(key, entry)
          closed = true
        }
      }
      return closed
    },

    closeByScope(scope) {
      let closed = 0
      for (const [key, entry] of [...entries.entries()]) {
        if (entry.scope === scope) {
          closeEntry(key, entry)
          closed++
        }
      }
      return closed
    },

    has(token) {
      for (const [key, entry] of [...entries.entries()]) {
        if (entry.window.isDestroyed()) {
          entries.delete(key)
          options.onReleaseToken?.(entry.ownedToken)
          continue
        }
        if (entry.ownedToken === token) return true
      }
      return false
    },

    count() {
      for (const [key, entry] of [...entries.entries()]) {
        if (entry.window.isDestroyed()) {
          entries.delete(key)
          options.onReleaseToken?.(entry.ownedToken)
        }
      }
      return entries.size
    },

    dispose() {
      if (disposed) return
      disposed = true
      for (const [key, entry] of [...entries.entries()]) {
        closeEntry(key, entry)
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
