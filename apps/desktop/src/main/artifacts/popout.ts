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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { BrowserWindow, shell } from 'electron'
import type { ArtifactSessionHandle } from '../../shared/artifacts.ts'
import type { ThemeAppearance } from '../../shared/bridge.ts'
import { resolveTheme, windowMaterialOptions } from '../window-material.ts'
import {
  type ArtifactPopoutManager,
  createArtifactPopoutManager,
  safeBrowserExportFilename,
  shouldAllowPopoutNavigation,
} from './popout-model.ts'
import type { ArtifactRegistry } from './registry.ts'
import type { ArtifactWorkspaceProxy } from './workspace-proxy.ts'

const POPOUT_DEFAULT_WIDTH = 960
const POPOUT_DEFAULT_HEIGHT = 700
const POPOUT_MIN_WIDTH = 480
const POPOUT_MIN_HEIGHT = 360

export type ArtifactPopoutController = ArtifactPopoutManager & {
  openInBrowser(token: string): Promise<boolean>
}

export type ArtifactPopoutControllerOptions = {
  registry: ArtifactRegistry
  workspaceProxy: ArtifactWorkspaceProxy
  getThemeAppearance?: () => ThemeAppearance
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
      const appearance = options.getThemeAppearance?.() ?? { theme: 'system' }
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
      popout.webContents.on('will-frame-navigate', (details) => {
        const allowed = shouldAllowPopoutNavigation({
          url: details.url,
          allowedUrl: handle.url,
          isMainFrame: details.isMainFrame,
          initialLoadPending,
        })
        if (!allowed) details.preventDefault()
      })

      void popout.loadURL(handle.url)
      return popout
    },
    {
      cloneToken: (sourceToken) => options.registry.clone(sourceToken),
      onReleaseToken: (ownedToken) => {
        options.registry.revoke(ownedToken)
      },
    },
  )

  return {
    open: (handle, titleOverride) => manager.open(handle, titleOverride),
    closeByToken: (token) => manager.closeByToken(token),
    closeByScope: (scope) => manager.closeByScope(scope),
    has: (token) => manager.has(token),
    count: () => manager.count(),

    async openInBrowser(token: string): Promise<boolean> {
      const entry = options.registry.peek(token)
      if (!entry) {
        throw new Error(`Unknown artifact token: ${token}`)
      }

      if (entry.mode === 'mcp-app') {
        throw new Error(
          'MCP App artifacts cannot be opened in an external browser',
        )
      }

      let bytes: Uint8Array
      let mime: string
      if (entry.mode === 'inline') {
        bytes = entry.bytes
        mime = entry.mime
      } else {
        const asset = await options.workspaceProxy.readAsset(
          entry.target,
          entry.entryPath,
          { mimeOverride: entry.mimeOverride },
        )
        bytes = asset.bytes
        mime = asset.mime
      }

      const dir = ensureExportDir()
      const fileName = safeBrowserExportFilename(
        entry.token,
        entry.entryPath,
        mime,
      )
      const targetPath = path.join(dir, fileName)
      writeFileSync(targetPath, bytes, { mode: 0o600 })
      const openError = await shell.openPath(targetPath)
      if (openError) {
        throw new Error(`Could not open artifact in browser: ${openError}`)
      }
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
