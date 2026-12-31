/**
 * Pure Node model and security policy for independent Artifact pop-out
 * `BrowserWindow` instances and safe external-browser export naming.
 * Kept free of `electron` imports so every lifecycle and navigation guard
 * is directly unit-testable under Bun.
 */

import path from 'node:path'
import {
  ARTIFACT_MIME_ALLOWED_SAVE_EXTS,
  ARTIFACT_SCHEME,
  type ArtifactSessionHandle,
  isValidArtifactToken,
} from '../../shared/artifacts.ts'
import { isChromiumPdfViewerSubframeNavigation } from './handler.ts'
import {
  isAllowedOpenArtifactsSubframeUrl,
  isLoopbackDaemonOrigin,
  type OpenArtifactsSubframeContext,
} from './open-artifacts-security.ts'

const MAX_POPOUT_URL_LENGTH = 2048
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in pop-out URLs
const POPOUT_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const EMPTY_REMOTE_ORIGINS: ReadonlySet<string> = new Set()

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
  /** Optional single owned `vela-artifact://<childToken>/...` iframe URL permitted inside an MCP App pop-out host. */
  allowedChildUrl?: string
  /** True when the navigating subframe's immediate parent is the pop-out's main frame. */
  isDirectChildOfMainFrame?: boolean
  /** True ONLY for PDF pop-out windows so Chromium's built-in PDF Viewer stream frame can mount. */
  allowPdfViewerSubframe?: boolean
  frameUrl?: string | null
  initiatorUrl?: string | null
  parentFrameUrl?: string | null
  grandparentFrameUrl?: string | null
}

function isValidArtifactSchemeUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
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

/**
 * Strict navigation guard for Artifact pop-out windows:
 * - Main frame: ONLY the exact initial `vela-artifact://<token>/...` load is allowed.
 * - Subframe: denied by default; allows ONLY either the single owned `allowedChildUrl`
 *   directly inside an MCP App pop-out host, or Chromium's built-in PDF Viewer internal
 *   stream frame directly hosted by a PDF pop-out's `allowedUrl`.
 */
export function shouldAllowPopoutNavigation(
  input: PopoutFrameNavigationInput,
): boolean {
  if (!input.isMainFrame) {
    if (
      input.allowedChildUrl &&
      input.isDirectChildOfMainFrame === true &&
      input.url === input.allowedChildUrl &&
      isValidArtifactSchemeUrl(input.url)
    ) {
      return true
    }
    if (
      input.allowPdfViewerSubframe === true &&
      input.grandparentFrameUrl === input.allowedUrl &&
      isValidArtifactSchemeUrl(input.allowedUrl) &&
      isChromiumPdfViewerSubframeNavigation({
        url: input.url,
        isMainFrame: false,
        isInitiatedByMainFrame: false,
        frameUrl: input.frameUrl,
        initiatorUrl: input.initiatorUrl,
        parentFrameUrl: input.parentFrameUrl,
        grandparentFrameUrl: input.grandparentFrameUrl,
      })
    ) {
      return true
    }
    return false
  }
  if (!input.initialLoadPending) return false
  if (input.url !== input.allowedUrl) return false
  return isValidArtifactSchemeUrl(input.url)
}

/**
 * Validates that a pop-out URL is strictly a local loopback Open Artifacts embed
 * URL (`http://127.0.0.1:<port>/...`) with zero embedded credentials or controls,
 * and matches `activeOrigin` whenever an active daemon origin constraint is supplied
 * (`null` explicitly fails closed when the daemon is disconnected).
 */
export function isValidOpenArtifactsPopoutUrl(
  rawUrl: unknown,
  activeOrigin?: string | null,
): rawUrl is string {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_POPOUT_URL_LENGTH ||
    POPOUT_CONTROL_CHARS_RE.test(rawUrl)
  ) {
    return false
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.port === '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    !isLoopbackDaemonOrigin(parsed.origin)
  ) {
    return false
  }
  if (activeOrigin === null) return false
  if (activeOrigin !== undefined) {
    if (!isLoopbackDaemonOrigin(activeOrigin)) return false
    return parsed.origin === activeOrigin
  }
  return true
}

export type UrlPopoutFrameNavigationInput = {
  url: string
  allowedUrl: string
  daemonOrigin: string
  isMainFrame: boolean
  initialLoadPending: boolean
  isInitiatedByMainFrame: boolean
  frameUrl?: string | null
  initiatorUrl?: string | null
  parentFrameUrl?: string | null
}

/**
 * Strict navigation guard for Open Artifacts loopback URL pop-out windows:
 * - Main frame: ONLY the exact initial loopback embed URL is permitted.
 * - Subframes: ONLY origins authorized by the live Open Artifacts daemon policy
 *   (`daemonOrigin`, `*.type.localhost:<port>`, `*.frame.localhost:<port>`).
 */
export function shouldAllowUrlPopoutNavigation(
  input: UrlPopoutFrameNavigationInput,
  options?: {
    allowSubframe?: (
      url: string,
      context: OpenArtifactsSubframeContext,
    ) => boolean
  },
): boolean {
  if (input.isMainFrame) {
    return (
      input.initialLoadPending &&
      input.url === input.allowedUrl &&
      isValidOpenArtifactsPopoutUrl(input.url, input.daemonOrigin)
    )
  }
  const context: OpenArtifactsSubframeContext = {
    isInitiatedByMainFrame: input.isInitiatedByMainFrame,
    frameUrl: input.frameUrl,
    initiatorUrl: input.initiatorUrl,
    parentFrameUrl: input.parentFrameUrl,
  }
  if (options?.allowSubframe) {
    return options.allowSubframe(input.url, context)
  }
  return isAllowedOpenArtifactsSubframeUrl(
    input.url,
    context,
    null,
    EMPTY_REMOTE_ORIGINS,
    input.daemonOrigin,
  )
}

export type ResolvedUrlPopoutInput = {
  scope: string
  artifactId: string
  url: string
  daemonOrigin: string
  title?: string
}

export type ResolvedMcpAppPopoutInput = {
  sourceHandle: ArtifactSessionHandle
  title?: string
  theme: 'light' | 'dark'
  toolArguments?: Record<string, unknown>
  toolResult?: unknown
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
  /** Releases an owned pop-out token when the pop-out window closes or disposes. */
  onReleaseToken?: (ownedToken: string) => void
  /** Optional snapshot signature for a source token so content/CSP updates refresh open pop-outs. */
  getSnapshotSignature?: (token: string) => string | undefined
  /** Factory for hardened loopback URL pop-out windows (Open Artifacts). */
  createUrlPopoutWindow?: (options: {
    url: string
    daemonOrigin: string
    title: string
  }) => PopoutWindowLike
  /** Mints owned host + child tokens for a read-only MCP App pop-out window. */
  prepareMcpAppPopout?: (input: ResolvedMcpAppPopoutInput) => {
    hostHandle: ArtifactSessionHandle
    childHandle: ArtifactSessionHandle
  }
  /** Factory for read-only MCP App pop-out windows hosting a single child iframe. */
  createMcpAppPopoutWindow?: (options: {
    hostHandle: ArtifactSessionHandle
    childHandle: ArtifactSessionHandle
    title: string
  }) => PopoutWindowLike
}

/** Stable deduplication key for a loopback URL pop-out window within a scope. */
export function artifactPopoutUrlKey(
  scope: string,
  artifactId: string,
): string {
  return `${scope}\0url\0${artifactId}`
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
    case 'inline-binary':
      return `${handle.scope}\0bin\0${src.id}\0${src.entryPath}`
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
  openUrl(input: ResolvedUrlPopoutInput): boolean
  openMcpApp(input: ResolvedMcpAppPopoutInput): boolean
  closeByToken(token: string): boolean
  closeByScope(scope: string): number
  has(token: string): boolean
  count(): number
  dispose(): void
}

type PopoutEntry = {
  scope: string
  ownedTokens: readonly string[]
  window: PopoutWindowLike
  snapshotSignature?: string
}

/**
 * Manages secondary Artifact pop-out windows keyed by source artifact identity.
 * Each pop-out owns cloned token(s) (when `cloneToken` / `prepareMcpAppPopout`
 * is provided) so closing the side panel or switching artifacts never kills the
 * pop-out window, while closing the pop-out window, revoking the session scope,
 * LRU-evicting an owned token, or quitting the app cleans up every window and
 * owned token with zero leaks.
 */
export function createArtifactPopoutManager(
  createPopoutWindow: PopoutWindowFactory,
  options: ArtifactPopoutManagerOptions = {},
): ArtifactPopoutManager {
  const entries = new Map<string, PopoutEntry>()
  let disposed = false

  const releaseTokens = (tokens: readonly string[]) => {
    for (const token of tokens) {
      options.onReleaseToken?.(token)
    }
  }

  const closeEntry = (key: string, entry: PopoutEntry) => {
    entries.delete(key)
    if (!entry.window.isDestroyed()) {
      entry.window.destroy()
    }
    releaseTokens(entry.ownedTokens)
  }

  const focusExisting = (key: string, resolvedTitle: string): boolean => {
    const existing = entries.get(key)
    if (!existing) return false
    if (!existing.window.isDestroyed()) {
      if (existing.window.isMinimized()) existing.window.restore()
      existing.window.setTitle(resolvedTitle)
      existing.window.show()
      existing.window.focus()
      return true
    }
    entries.delete(key)
    releaseTokens(existing.ownedTokens)
    return false
  }

  const trackWindow = (
    key: string,
    scope: string,
    ownedTokens: readonly string[],
    win: PopoutWindowLike,
    snapshotSignature?: string,
  ) => {
    registerArtifactPopoutWindow(win)
    entries.set(key, {
      scope,
      ownedTokens,
      window: win,
      ...(snapshotSignature !== undefined ? { snapshotSignature } : {}),
    })
    win.on('closed', () => {
      const current = entries.get(key)
      if (current?.window === win) {
        entries.delete(key)
        releaseTokens(current.ownedTokens)
      }
    })
  }

  const openOrRefresh = (spec: {
    key: string
    resolvedTitle: string
    snapshotSignature?: string
    create: () => {
      scope: string
      ownedTokens: readonly string[]
      window: PopoutWindowLike
    }
  }): boolean => {
    if (disposed) return false
    const existing = entries.get(spec.key)
    if (existing) {
      if (existing.window.isDestroyed()) {
        entries.delete(spec.key)
        releaseTokens(existing.ownedTokens)
      } else if (existing.snapshotSignature === spec.snapshotSignature) {
        return focusExisting(spec.key, spec.resolvedTitle)
      }
    }

    const created = spec.create()
    if (existing && !existing.window.isDestroyed()) {
      closeEntry(spec.key, existing)
    }
    trackWindow(
      spec.key,
      created.scope,
      created.ownedTokens,
      created.window,
      spec.snapshotSignature,
    )
    return true
  }

  return {
    open(handle, titleOverride) {
      const resolvedTitle = titleOverride?.trim() || handle.title || 'Artifact'
      return openOrRefresh({
        key: artifactPopoutSourceKey(handle),
        resolvedTitle,
        snapshotSignature: options.getSnapshotSignature?.(handle.token),
        create: () => {
          const ownedHandle = options.cloneToken
            ? options.cloneToken(handle.token)
            : handle
          try {
            const win = createPopoutWindow({
              handle: ownedHandle,
              title: resolvedTitle,
            })
            return {
              scope: ownedHandle.scope,
              ownedTokens: [ownedHandle.token],
              window: win,
            }
          } catch (error) {
            if (options.cloneToken) {
              options.onReleaseToken?.(ownedHandle.token)
            }
            throw error
          }
        },
      })
    },

    openUrl(input) {
      if (disposed) return false
      if (!options.createUrlPopoutWindow) {
        throw new Error('URL pop-out window factory is unavailable')
      }
      if (!isValidOpenArtifactsPopoutUrl(input.url, input.daemonOrigin)) {
        throw new Error('Rejected disallowed Open Artifacts pop-out URL')
      }
      const createUrlWin = options.createUrlPopoutWindow
      const resolvedTitle = input.title?.trim() || 'Artifact'
      return openOrRefresh({
        key: artifactPopoutUrlKey(input.scope, input.artifactId),
        resolvedTitle,
        create: () => ({
          scope: input.scope,
          ownedTokens: [],
          window: createUrlWin({
            url: input.url,
            daemonOrigin: input.daemonOrigin,
            title: resolvedTitle,
          }),
        }),
      })
    },

    openMcpApp(input) {
      if (disposed) return false
      if (!options.prepareMcpAppPopout || !options.createMcpAppPopoutWindow) {
        throw new Error('MCP App pop-out window factory is unavailable')
      }
      const prepare = options.prepareMcpAppPopout
      const createMcpWin = options.createMcpAppPopoutWindow
      const resolvedTitle =
        input.title?.trim() || input.sourceHandle.title || 'App'
      const snapshotSignature = JSON.stringify({
        resource:
          options.getSnapshotSignature?.(input.sourceHandle.token) ?? null,
        theme: input.theme,
        toolArguments: input.toolArguments ?? null,
        toolResult: input.toolResult ?? null,
      })
      return openOrRefresh({
        key: artifactPopoutSourceKey(input.sourceHandle),
        resolvedTitle,
        snapshotSignature,
        create: () => {
          const { hostHandle, childHandle } = prepare(input)
          const ownedTokens = [hostHandle.token, childHandle.token]
          try {
            const win = createMcpWin({
              hostHandle,
              childHandle,
              title: resolvedTitle,
            })
            return { scope: hostHandle.scope, ownedTokens, window: win }
          } catch (error) {
            releaseTokens(ownedTokens)
            throw error
          }
        },
      })
    },

    closeByToken(token) {
      let closed = false
      for (const [key, entry] of [...entries.entries()]) {
        if (entry.ownedTokens.includes(token)) {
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
          releaseTokens(entry.ownedTokens)
          continue
        }
        if (entry.ownedTokens.includes(token)) return true
      }
      return false
    },

    count() {
      for (const [key, entry] of [...entries.entries()]) {
        if (entry.window.isDestroyed()) {
          entries.delete(key)
          releaseTokens(entry.ownedTokens)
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
  const cleanPath = (entryPath || 'artifact').split(/[?#]/, 1)[0] ?? ''
  const baseName = path.posix.basename(cleanPath || 'artifact')
  const rawExt = path.posix.extname(baseName).slice(1).toLowerCase()
  const mimeEssence = (mime.split(';', 1)[0] ?? '').trim().toLowerCase()
  const allowedForMime = ARTIFACT_MIME_ALLOWED_SAVE_EXTS[mimeEssence]
  const ext =
    BROWSER_EXPORT_EXTENSIONS.has(rawExt) &&
    (!allowedForMime || allowedForMime.includes(rawExt))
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
