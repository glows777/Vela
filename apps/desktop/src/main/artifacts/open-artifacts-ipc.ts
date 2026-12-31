/**
 * Electron main-process IPC bridge for Open Artifacts (`window.vela.openArtifacts`).
 *
 * Restricts IPC invocation strictly to main Desktop frames (rejecting subframes,
 * HUD windows, and artifact popouts), dispatches through `HostServiceRouter`,
 * forwards daemon/shell events to main windows, syncs Vela theme changes, and
 * routes wake callbacks to local Herdr terminals.
 */

import { app, BrowserWindow } from 'electron'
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
import { registerContractIpcHandler } from '../contract-ipc.ts'
import { filterMainWindows } from '../notification-hud-model.ts'
import {
  createHostServiceRouter,
  type HostServiceRouter,
  registerOpenArtifactsDomain,
} from '../protocol-router/index.ts'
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
  router?: HostServiceRouter
  allowRemote?: (
    request: OpenArtifactsRemoteRequest,
  ) => boolean | Promise<boolean>
  clientOptions?: Omit<
    OpenArtifactsClientOptions,
    | 'initialTheme'
    | 'allowRemote'
    | 'onWakeHerdrTerminal'
    | 'onOpenBrowser'
    | 'onOpenExternal'
  >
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
    onWakeHerdrTerminal: wakeHandlers.onWakeHerdrTerminal,
    onOpenBrowser: (url) => openExternalHttpUrl(url),
    onOpenExternal: (url) => openExternalHttpUrl(url),
  })

  const agentManager = new OpenArtifactsAgentManager({
    runtime,
    env: options.clientOptions?.env,
    home: options.clientOptions?.home,
  })

  const router = options.router ?? createHostServiceRouter()
  const openArtifactsDomain = registerOpenArtifactsDomain(
    router,
    { client, agents: agentManager },
    { replace: true },
  )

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

  const handler = registerContractIpcHandler({
    channel: OPEN_ARTIFACTS_REQUEST,
    unauthorizedMessage:
      'Rejected Open Artifacts IPC request from unauthorized frame',
    onRequest: (_sender, request) =>
      router.dispatch('openArtifacts', request, {
        caller: 'local-electron-only',
      }),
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
      handler.dispose()
      openArtifactsDomain.dispose()
      await client.dispose()
    },
  }
}
