/**
 * Electron main-process IPC bridge for Open Artifacts (`window.vela.openArtifacts`).
 *
 * Restricts IPC invocation strictly to main Desktop frames (rejecting subframes
 * and HUD windows), forwards daemon/shell events to main windows, syncs Vela
 * theme changes, and routes wake callbacks to Vela Project sessions and Herdr terminals.
 */

import { app, BrowserWindow, ipcMain, type WebContents } from 'electron'
import {
  OPEN_ARTIFACTS_EVENT,
  OPEN_ARTIFACTS_REQUEST,
  type OpenArtifactsEvent,
  type OpenArtifactsRemoteRequest,
  type OpenArtifactsTheme,
} from '../../shared/open-artifacts.ts'
import {
  normalizeThemeAccent,
  type ThemeAppearance,
} from '../../shared/theme-engine.ts'
import {
  DEFAULT_THEME_PRESET,
  THEME_PRESET_LIST,
} from '../../shared/theme-palettes.ts'
import { openExternalHttpUrl } from '../app-identity.ts'
import {
  filterMainWindows,
  isNotificationHudWindow,
} from '../notification-hud-model.ts'
import { resolveTheme } from '../window-material.ts'
import { OpenArtifactsAgentManager } from './open-artifacts-agents.ts'
import {
  OpenArtifactsClient,
  type OpenArtifactsClientOptions,
} from './open-artifacts-client.ts'
import {
  createDesktopWakeHandlers,
  type DesktopWakeHandlerDeps,
} from './open-artifacts-mappers.ts'
import { resolveBundledOpenArtifactsRuntime } from './open-artifacts-runtime.ts'
import { dispatchOpenArtifactsRequest } from './open-artifacts-security.ts'
import { isArtifactPopoutWindow } from './popout-model.ts'

export type OpenArtifactsIpcController = {
  readonly client: OpenArtifactsClient
  readonly agentManager: OpenArtifactsAgentManager
  readonly runtimeVersion: string | null
  getActiveOrigin(): string | null
  updateTheme(appearance: ThemeAppearance): void
  dispose(): Promise<void>
}

export type SetupOpenArtifactsIpcOptions = DesktopWakeHandlerDeps & {
  initialAppearance?: ThemeAppearance
  allowRemote?: (
    request: OpenArtifactsRemoteRequest,
  ) => boolean | Promise<boolean>
  clientOptions?: Omit<
    OpenArtifactsClientOptions,
    | 'initialTheme'
    | 'allowRemote'
    | 'onWakeVelaSession'
    | 'onWakeHerdrTerminal'
    | 'onOpenBrowser'
    | 'onOpenExternal'
  >
}

function isMainFrameSender(
  sender: WebContents,
  senderFrame: WebContents['mainFrame'] | null,
): boolean {
  const win = BrowserWindow.fromWebContents(sender)
  return (
    Boolean(
      win &&
        !win.isDestroyed() &&
        !isNotificationHudWindow(win) &&
        !isArtifactPopoutWindow(win),
    ) && senderFrame === sender.mainFrame
  )
}

function toOpenArtifactsTheme(
  appearance: ThemeAppearance | undefined,
): OpenArtifactsTheme {
  const resolved = resolveTheme(appearance?.theme ?? 'system')
  const scheme: 'light' | 'dark' = resolved === 'dark' ? 'dark' : 'light'
  const explicitAccent = normalizeThemeAccent(appearance?.themeAccent)
  const presetSeed =
    THEME_PRESET_LIST.find(
      (preset) =>
        preset.id === (appearance?.themePreset ?? DEFAULT_THEME_PRESET),
    )?.defaultSeed ?? '#141416'
  const accent = explicitAccent ?? normalizeThemeAccent(presetSeed)
  return {
    scheme,
    ...(accent ? { accent } : {}),
  }
}

/** Registers `window.vela.openArtifacts` IPC handlers and starts background daemon detection. */
export function setupOpenArtifactsIpc(
  options: SetupOpenArtifactsIpcOptions = {},
): OpenArtifactsIpcController {
  const wakeHandlers = createDesktopWakeHandlers({
    submitVelaSession: options.submitVelaSession,
    getHerdrClient: options.getHerdrClient,
  })

  const runtime =
    options.clientOptions?.runtime !== undefined
      ? options.clientOptions.runtime
      : resolveBundledOpenArtifactsRuntime({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
        })

  const client = new OpenArtifactsClient({
    ...options.clientOptions,
    runtime,
    autoStart: options.clientOptions?.autoStart ?? false,
    initialTheme: toOpenArtifactsTheme(options.initialAppearance),
    // Fail-closed unless caller supplies an explicit approval gate.
    allowRemote: options.allowRemote ?? (() => false),
    onWakeVelaSession: wakeHandlers.onWakeVelaSession,
    onWakeHerdrTerminal: wakeHandlers.onWakeHerdrTerminal,
    onOpenBrowser: (url) => openExternalHttpUrl(url),
    onOpenExternal: (url) => openExternalHttpUrl(url),
  })

  const agentManager = new OpenArtifactsAgentManager({
    runtime,
    env: options.clientOptions?.env,
    home: options.clientOptions?.home,
  })

  let disposed = false

  const broadcast = (event: OpenArtifactsEvent) => {
    if (disposed) return
    for (const win of filterMainWindows(BrowserWindow.getAllWindows())) {
      if (!win.isDestroyed()) {
        win.webContents.send(OPEN_ARTIFACTS_EVENT, event)
      }
    }
  }

  const unsubscribe = client.subscribe(broadcast)

  ipcMain.handle(OPEN_ARTIFACTS_REQUEST, (event, request: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error(
        'Rejected Open Artifacts IPC request from unauthorized frame',
      )
    }
    return dispatchOpenArtifactsRequest(client, request, agentManager)
  })

  // Never block Desktop startup when the shared local daemon is absent.
  void client.start()

  return {
    client,
    agentManager,
    runtimeVersion: runtime?.version ?? null,
    getActiveOrigin: () => client.getActiveDaemonOrigin(),
    updateTheme(appearance: ThemeAppearance) {
      if (disposed) return
      void client.setTheme(toOpenArtifactsTheme(appearance)).catch(() => {})
    },
    async dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
      agentManager.dispose()
      ipcMain.removeHandler(OPEN_ARTIFACTS_REQUEST)
      await client.dispose()
    },
  }
}
