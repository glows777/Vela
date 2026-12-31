/**
 * Hardened secondary `BrowserWindow` pop-out controller and safe OS-browser
 * opener for Vela Desktop Artifacts (`vela-artifact://`).
 *
 * Security invariants:
 * - `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`
 * - Zero preload script (no `window.vela` exposed to artifact pop-outs)
 * - `setWindowOpenHandler` denies all popups
 * - `will-navigate` denies all renderer-initiated navigations
 * - `will-frame-navigate` allows only the initial `vela-artifact://<token>/...` load
 * - All pop-out windows and exported temp previews are disposed on token revoke / quit
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  nativeImage,
  shell,
} from 'electron'
import {
  type ArtifactSaveFileResult,
  type ArtifactSessionHandle,
  isOfficeOrZipArtifactPath,
  isTextReadableArtifactMime,
  OFFICE_ZIP_MAX_COMPRESSED_BYTES,
} from '../../shared/artifacts.ts'
import type { ThemeAppearance } from '../../shared/bridge.ts'
import { resolveTheme, windowMaterialOptions } from '../window-material.ts'
import type {
  ArtifactsDispatchContext,
  ResolvedArtifactCopyImageInput,
  ResolvedArtifactSaveInput,
} from './dispatch.ts'
import { buildMcpAppPopoutHostHtml } from './mcp-app-popout.ts'
import type { OpenArtifactsSubframeContext } from './open-artifacts-security.ts'
import {
  type ArtifactPopoutManager,
  createArtifactPopoutManager,
  type ResolvedMcpAppPopoutInput,
  safeBrowserExportFilename,
  shouldAllowPopoutNavigation,
  shouldAllowUrlPopoutNavigation,
} from './popout-model.ts'
import { type ArtifactRegistry, isInternalPopoutHostEntry } from './registry.ts'
import type { ArtifactWorkspaceProxy } from './workspace-proxy.ts'

const POPOUT_DEFAULT_WIDTH = 960
const POPOUT_DEFAULT_HEIGHT = 700
const POPOUT_MIN_WIDTH = 480
const POPOUT_MIN_HEIGHT = 360

export type ArtifactPopoutController = ArtifactPopoutManager & {
  openInBrowser(token: string): Promise<boolean>
  readText(token: string): Promise<string>
  saveFile(
    input: ResolvedArtifactSaveInput,
    context?: ArtifactsDispatchContext,
  ): Promise<ArtifactSaveFileResult>
  copyImage(input: ResolvedArtifactCopyImageInput): Promise<boolean>
}

export type ArtifactPopoutControllerOptions = {
  registry: ArtifactRegistry
  workspaceProxy: ArtifactWorkspaceProxy
  getThemeAppearance?: () => ThemeAppearance
  allowOpenArtifactsSubframe?: (
    url: string,
    context: OpenArtifactsSubframeContext,
  ) => boolean
}

function createHardenedPopoutWindow(
  title: string,
  getThemeAppearance?: () => ThemeAppearance,
): {
  popout: BrowserWindow
  isInitialLoadPending: () => boolean
} {
  const appearance = getThemeAppearance?.() ?? { theme: 'system' }
  const resolvedTheme = resolveTheme(appearance.theme ?? 'system')
  const material = windowMaterialOptions(resolvedTheme, appearance)
  const popout = new BrowserWindow({
    title,
    width: POPOUT_DEFAULT_WIDTH,
    height: POPOUT_DEFAULT_HEIGHT,
    minWidth: POPOUT_MIN_WIDTH,
    minHeight: POPOUT_MIN_HEIGHT,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: material.backgroundColor,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })

  let initialLoadPending = true
  let shown = false
  const reveal = () => {
    if (shown || popout.isDestroyed()) return
    shown = true
    popout.show()
  }

  popout.once('ready-to-show', reveal)
  popout.webContents.once('did-finish-load', () => {
    initialLoadPending = false
    reveal()
  })
  popout.webContents.once('did-fail-load', () => {
    initialLoadPending = false
  })
  popout.on('page-title-updated', (event) => event.preventDefault())
  popout.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  popout.webContents.on('will-navigate', (event) => event.preventDefault())

  return {
    popout,
    isInitialLoadPending: () => initialLoadPending,
  }
}

type PopoutNavigationDetails = {
  url: string
  isMainFrame: boolean
  initiator?: Electron.WebFrameMain | null
  frame?: Electron.WebFrameMain | null
  preventDefault: () => void
}

function attachPopoutNavigationGuard(
  popout: BrowserWindow,
  isAllowed: (details: PopoutNavigationDetails) => boolean,
): void {
  const guard = (details: PopoutNavigationDetails) => {
    if (!isAllowed(details)) details.preventDefault()
  }
  popout.webContents.on('will-frame-navigate', guard)
  popout.webContents.on('will-redirect', guard)
}

/** Creates the Electron main-process controller for Artifact pop-out windows and OS browser launch. */
export function createArtifactPopoutController(
  options: ArtifactPopoutControllerOptions,
): ArtifactPopoutController {
  let exportDir: string | undefined

  const ensureExportDir = (): string => {
    if (!exportDir) {
      exportDir = mkdtempSync(path.join(tmpdir(), 'vela-artifact-open-'))
    }
    return exportDir
  }

  const manager = createArtifactPopoutManager(
    ({ handle, title }: { handle: ArtifactSessionHandle; title: string }) => {
      const { popout, isInitialLoadPending } = createHardenedPopoutWindow(
        title,
        options.getThemeAppearance,
      )
      attachPopoutNavigationGuard(popout, (details) => {
        const parentFrame = details.frame?.parent
        const grandparentFrame = parentFrame?.parent
        return shouldAllowPopoutNavigation({
          url: details.url,
          allowedUrl: handle.url,
          isMainFrame: details.isMainFrame,
          initialLoadPending: isInitialLoadPending(),
          allowPdfViewerSubframe: handle.kind === 'pdf',
          frameUrl: details.frame?.url,
          initiatorUrl: details.initiator?.url,
          parentFrameUrl: parentFrame?.url ?? null,
          grandparentFrameUrl:
            grandparentFrame &&
            grandparentFrame === popout.webContents.mainFrame
              ? grandparentFrame.url
              : null,
        })
      })
      void popout.loadURL(handle.url)
      return popout
    },
    {
      cloneToken: (sourceToken) => options.registry.clone(sourceToken),
      onReleaseToken: (ownedToken) => {
        options.registry.revoke(ownedToken)
      },
      getSnapshotSignature: (token) => {
        const entry = options.registry.peek(token)
        if (!entry) return undefined
        if (entry.mode === 'inline') {
          return `inline:${entry.allowNetwork ? '1' : '0'}:${createHash('sha256').update(entry.bytes).digest('hex')}`
        }
        if (entry.mode === 'workspace') {
          return `ws:${entry.allowNetwork ? '1' : '0'}:${entry.entryPath}`
        }
        if (entry.mode === 'mcp-app') {
          return `mcp:${createHash('sha256').update(entry.bytes).update('\0').update(JSON.stringify(entry.mcpAppCsp)).digest('hex')}`
        }
        return undefined
      },
      createUrlPopoutWindow: ({ url, daemonOrigin, title }) => {
        const { popout, isInitialLoadPending } = createHardenedPopoutWindow(
          title,
          options.getThemeAppearance,
        )
        attachPopoutNavigationGuard(popout, (details) => {
          const parentFrame = details.frame?.parent
          return shouldAllowUrlPopoutNavigation(
            {
              url: details.url,
              allowedUrl: url,
              daemonOrigin,
              isMainFrame: details.isMainFrame,
              initialLoadPending: isInitialLoadPending(),
              isInitiatedByMainFrame:
                details.initiator != null &&
                details.initiator === popout.webContents.mainFrame,
              frameUrl: details.frame?.url,
              initiatorUrl: details.initiator?.url,
              parentFrameUrl: details.isMainFrame
                ? null
                : (parentFrame?.url ?? null),
            },
            options.allowOpenArtifactsSubframe
              ? { allowSubframe: options.allowOpenArtifactsSubframe }
              : undefined,
          )
        })
        void popout.loadURL(url)
        return popout
      },
      prepareMcpAppPopout: (input: ResolvedMcpAppPopoutInput) => {
        const childHandle = options.registry.cloneMcpAppForPopout(
          input.sourceHandle.token,
        )
        try {
          const source = input.sourceHandle.source
          if (source.kind !== 'mcp-app') {
            throw new TypeError('Expected an MCP App artifact source')
          }
          const resolvedTitle =
            input.title?.trim() || input.sourceHandle.title || 'App'
          const hostHtml = buildMcpAppPopoutHostHtml({
            childUrl: childHandle.url,
            childOrigin: childHandle.origin,
            title: resolvedTitle,
            theme: input.theme,
            toolArguments: input.toolArguments,
            toolResult: input.toolResult,
          })
          const hostHandle = options.registry.registerMcpAppPopoutHost({
            scope: input.sourceHandle.scope,
            title: resolvedTitle,
            html: hostHtml,
            childOrigin: childHandle.origin,
            source,
          })
          return { hostHandle, childHandle }
        } catch (error) {
          options.registry.revoke(childHandle.token)
          throw error
        }
      },
      createMcpAppPopoutWindow: ({ hostHandle, childHandle, title }) => {
        const { popout, isInitialLoadPending } = createHardenedPopoutWindow(
          title,
          options.getThemeAppearance,
        )
        attachPopoutNavigationGuard(popout, (details) =>
          shouldAllowPopoutNavigation({
            url: details.url,
            allowedUrl: hostHandle.url,
            isMainFrame: details.isMainFrame,
            initialLoadPending: isInitialLoadPending(),
            allowedChildUrl: childHandle.url,
            isDirectChildOfMainFrame:
              !details.isMainFrame &&
              details.frame?.parent === popout.webContents.mainFrame,
          }),
        )
        void popout.loadURL(hostHandle.url)
        return popout
      },
    },
  )

  const readArtifactBytes = async (
    token: string,
    mcpAppError: string,
  ): Promise<{ bytes: Uint8Array; mime: string; entryPath: string }> => {
    const entry = options.registry.peek(token)
    if (!entry) {
      throw new Error(`Unknown artifact token: ${token}`)
    }
    if (entry.mode === 'mcp-app') {
      throw new Error(mcpAppError)
    }
    if (isInternalPopoutHostEntry(entry)) {
      throw new Error('Internal pop-out host shells cannot be exported')
    }
    if (entry.mode === 'inline') {
      return {
        bytes: entry.bytes,
        mime: entry.mime,
        entryPath: entry.entryPath,
      }
    }
    const asset = await options.workspaceProxy.readAsset(
      entry.target,
      entry.entryPath,
      {
        mimeOverride: entry.mimeOverride,
        ...(isOfficeOrZipArtifactPath(entry.entryPath)
          ? { maxBytes: OFFICE_ZIP_MAX_COMPRESSED_BYTES }
          : {}),
      },
    )
    return {
      bytes: asset.bytes,
      mime: asset.mime,
      entryPath: entry.entryPath,
    }
  }

  return {
    open: (handle, titleOverride) => manager.open(handle, titleOverride),
    openUrl: (input) => manager.openUrl(input),
    openMcpApp: (input) => manager.openMcpApp(input),
    closeByToken: (token) => manager.closeByToken(token),
    closeByScope: (scope) => manager.closeByScope(scope),
    has: (token) => manager.has(token),
    count: () => manager.count(),

    async openInBrowser(token: string): Promise<boolean> {
      const { bytes, mime, entryPath } = await readArtifactBytes(
        token,
        'MCP App artifacts cannot be opened in an external browser',
      )

      const dir = ensureExportDir()
      const fileName = safeBrowserExportFilename(token, entryPath, mime)
      const targetPath = path.join(dir, fileName)
      writeFileSync(targetPath, bytes, { mode: 0o600 })
      const openError = await shell.openPath(targetPath)
      if (openError) {
        throw new Error(`Could not open artifact in browser: ${openError}`)
      }
      return true
    },

    async readText(token: string): Promise<string> {
      const { bytes, mime } = await readArtifactBytes(
        token,
        'MCP App artifacts cannot be read as text',
      )
      if (!isTextReadableArtifactMime(mime)) {
        throw new TypeError(
          `Artifact MIME type ${mime} is not readable as text`,
        )
      }
      return Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      ).toString('utf8')
    },

    async saveFile(
      input: ResolvedArtifactSaveInput,
      context?: ArtifactsDispatchContext,
    ): Promise<ArtifactSaveFileResult> {
      const bytes =
        input.kind === 'bytes'
          ? input.bytes
          : (
              await readArtifactBytes(
                input.token,
                'MCP App artifacts cannot be saved directly',
              )
            ).bytes

      const senderWindow =
        context?.senderWindow instanceof BrowserWindow &&
        !context.senderWindow.isDestroyed()
          ? context.senderWindow
          : undefined
      const owner =
        senderWindow ?? BrowserWindow.getFocusedWindow() ?? undefined
      const ext = path.posix.extname(input.suggestedName).slice(1).toLowerCase()
      const dialogOptions: Electron.SaveDialogOptions = {
        defaultPath: input.suggestedName,
        ...(ext
          ? { filters: [{ name: ext.toUpperCase(), extensions: [ext] }] }
          : {}),
      }
      const result = owner
        ? await dialog.showSaveDialog(owner, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions)
      if (result.canceled || !result.filePath) {
        return { saved: false }
      }
      await writeFile(result.filePath, bytes)
      return { saved: true, path: result.filePath }
    },

    async copyImage(input: ResolvedArtifactCopyImageInput): Promise<boolean> {
      const bytes =
        input.kind === 'png'
          ? input.bytes
          : (
              await readArtifactBytes(
                input.token,
                'MCP App artifacts cannot be copied as images',
              )
            ).bytes

      let image = nativeImage.createFromBuffer(
        Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      )
      if (image.isEmpty() && input.kind === 'token') {
        try {
          const photon = await import('@silvia-odwyer/photon-node')
          const decoded = photon.PhotonImage.new_from_byteslice(bytes)
          try {
            const pngBytes = decoded.get_bytes()
            image = nativeImage.createFromBuffer(Buffer.from(pngBytes))
          } finally {
            decoded.free()
          }
        } catch {
          // Fall through to the explicit empty-image error below.
        }
      }
      if (image.isEmpty()) {
        throw new Error('Could not decode image data for clipboard copy')
      }
      const pngBuffer = image.toPNG()
      await clipboard.write([
        new ClipboardItem({
          'image/png': new Blob([new Uint8Array(pngBuffer)], {
            type: 'image/png',
          }),
        }),
      ])
      return true
    },

    dispose() {
      manager.dispose()
      if (exportDir) {
        try {
          rmSync(exportDir, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup of temp export dir on shutdown.
        }
        exportDir = undefined
      }
    },
  }
}
