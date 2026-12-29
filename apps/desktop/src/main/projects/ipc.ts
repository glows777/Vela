/**
 * Electron main-process IPC wiring for `window.vela.projects` and the unified
 * single-core Desktop subsystem bundle (`HerdrRuntime` + `ProjectRuntime` +
 * `ModelsConfig` + `WorkspaceInspector` + `MobileBridge` + `DesktopShellIpc`).
 */

import { BrowserWindow, ipcMain, nativeImage, powerSaveBlocker } from 'electron'
import {
  type DesktopPreferences,
  START_FILE_DRAG,
} from '../../shared/bridge.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import type { MdxPreviewRenderer } from '../../shared/intelligent-ui/mdx-preview.ts'
import {
  PROJECTS_EVENT,
  PROJECTS_REQUEST,
  type ProjectsBridgeEvent,
} from '../../shared/projects-bridge.ts'
import { resolveAppIconPath } from '../app-identity.ts'
import {
  isAuthorizedMainFrameSender,
  registerContractIpcHandler,
} from '../contract-ipc.ts'
import {
  attachFileDragIpcListener,
  FALLBACK_FILE_DRAG_ICON_DATA_URL,
} from '../file-drag.ts'
import { type HerdrIpcController, setupHerdrIpc } from '../herdr/ipc.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import { createDirectHerdrVelaAdapters } from '../herdr/vela-direct-read.ts'
import {
  type MobileBridgeIpcController,
  setupMobileBridgeIpc,
} from '../mobile-bridge/ipc.ts'
import type { DesktopAlertPresenter } from '../notification-hud.ts'
import { filterMainWindows } from '../notification-hud-model.ts'
import { createPowerAwakeController } from '../power-awake.ts'
import { loadPreferences } from '../preferences.ts'
import type { HostServiceRouter } from '../protocol-router/index.ts'
import { listLocalVelaModelsDirect } from '../settings/models-direct.ts'
import {
  type ModelsConfigIpcController,
  setupDesktopShellIpc,
  setupModelsConfigIpc,
} from '../settings/models-direct-ipc.ts'
import { setupUsageIpc, type UsageIpcController } from '../usage/ipc.ts'
import {
  setupWorkspaceInspectorIpc,
  type WorkspaceInspectorIpcController,
} from '../workspace-inspector/ipc.ts'
import {
  buildProjectHudAlertInput,
  collectHerdrLocalRoots,
  createDesktopProjectsWiring,
  type DesktopProjectsWiring,
  shouldPresentProjectHudAlert,
} from './desktop-wiring.ts'
import type { ProjectRuntime } from './runtime.ts'

type ProjectsIpcController = {
  readonly runtime: ProjectRuntime
  readonly router: HostServiceRouter
  readonly wiring: DesktopProjectsWiring
  readonly ready: Promise<void>
  getActiveRuntime(): ProjectRuntime | undefined
  getSocketPath(): string | null
  dispose(): Promise<void>
}

function setupProjectsIpc(options: {
  herdrRuntime: HerdrRuntime
  router: HostServiceRouter
  agentDir: string
  socketPath?: string
  onShowWindow?: () => BrowserWindow | undefined
  getLocale?: () => SupportedLocale
  isNotificationsMuted?: () => boolean
  isNotificationsDisabled?: () => boolean
  presentAlert?: DesktopAlertPresenter
}): ProjectsIpcController {
  const wiring = createDesktopProjectsWiring({
    herdrRuntime: options.herdrRuntime,
    router: options.router,
    agentDir: options.agentDir,
    controllerOwner: 'desktop',
    socketPath: options.socketPath,
    isMainWindowFocused: () =>
      filterMainWindows(BrowserWindow.getAllWindows()).some(
        (win) => !win.isDestroyed() && win.isFocused(),
      ),
    onError: (error) => {
      console.error('[projects-runtime]', error)
    },
  })

  let disposed = false
  let startupError: Error | null = null
  const activeAlertCleanups = new Set<() => void>()

  const ready = wiring.start().catch((error) => {
    const err = error instanceof Error ? error : new Error(String(error))
    startupError = err
    console.error('[projects-runtime:startup]', err)
  })

  const sendNavigateProject = (projectSlug: string, threadId?: string) => {
    const payload: ProjectsBridgeEvent = {
      type: 'navigate_project',
      projectSlug,
      ...(threadId ? { threadId } : {}),
    }
    const win = options.onShowWindow?.()
    if (win && !win.isDestroyed()) {
      const deliver = () => {
        if (!win.isDestroyed()) {
          win.webContents.send(PROJECTS_EVENT, payload)
        }
      }
      if (win.webContents.isLoading()) {
        win.webContents.once('did-finish-load', deliver)
      } else {
        deliver()
      }
      return
    }
    for (const window of filterMainWindows(BrowserWindow.getAllWindows())) {
      if (!window.isDestroyed()) {
        window.webContents.send(PROJECTS_EVENT, payload)
      }
    }
  }

  const broadcast = (event: ProjectsBridgeEvent) => {
    if (disposed) return
    const windows = filterMainWindows(BrowserWindow.getAllWindows())
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.webContents.send(PROJECTS_EVENT, event)
      }
    }
    if (
      event.type === 'project_notification' &&
      options.presentAlert &&
      shouldPresentProjectHudAlert({
        notification: event.notification,
        notificationsDisabled: options.isNotificationsDisabled?.() === true,
        isFocusedViewingChannel: (slug) =>
          wiring.runtime.isFocusedViewingChannel(slug),
      })
    ) {
      const hudInput = buildProjectHudAlertInput(event.notification, {
        locale: options.getLocale?.(),
        silent: options.isNotificationsMuted?.() === true,
      })
      let cleanup: (() => void) | undefined
      const removeCleanup = () => {
        if (cleanup) {
          activeAlertCleanups.delete(cleanup)
          cleanup = undefined
        }
      }
      cleanup = options.presentAlert(hudInput, {
        onClick: () => {
          removeCleanup()
          if (!disposed) {
            sendNavigateProject(
              hudInput.navigation.projectSlug,
              hudInput.navigation.threadId,
            )
          }
        },
        onClose: removeCleanup,
      })
      if (cleanup) activeAlertCleanups.add(cleanup)
    }
  }

  const unsubscribeEvents = wiring.subscribeEvents(broadcast)

  const requestHandler = registerContractIpcHandler({
    channel: PROJECTS_REQUEST,
    unauthorizedMessage:
      'Rejected Projects IPC request from unauthorized frame',
    onRequest: async (_sender, request) => {
      await ready
      if (startupError) {
        throw new Error(
          `Projects runtime failed to start: ${startupError.message}`,
        )
      }
      return wiring.dispatchLocalRequest(request)
    },
  })

  return {
    runtime: wiring.runtime,
    router: wiring.router,
    wiring,
    ready,
    getActiveRuntime: () =>
      disposed || startupError ? undefined : wiring.getActiveRuntime(),
    getSocketPath: () => wiring.getSocketServer()?.socketPath ?? null,
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      for (const close of activeAlertCleanups) {
        try {
          close()
        } catch {
          // Best-effort HUD cleanup during shutdown.
        }
      }
      activeAlertCleanups.clear()
      unsubscribeEvents()
      requestHandler.dispose()
      await wiring.dispose()
    },
  }
}

export type SingleCoreDesktopSubsystems = {
  readonly herdrController: HerdrIpcController
  readonly projectsController: ProjectsIpcController
  readonly workspaceInspectorController: WorkspaceInspectorIpcController
  readonly mobileBridgeController: MobileBridgeIpcController
  readonly modelsConfigController: ModelsConfigIpcController
  readonly usageController: UsageIpcController
  readonly getWorkspaceResolver: () => {
    getHerdrClient: () => HerdrIpcController['client'] | undefined
  }
  dispose(): Promise<void>
}

/**
 * Wires the single-core Desktop subsystems (`HerdrRuntime`, `ProjectRuntime`,
 * direct `~/.vela` Models config, `DesktopShellIpc`, `WorkspaceInspector`, and
 * `MobileBridge`) sharing one `HostServiceRouter` with zero `vela daemon`.
 */
export async function setupSingleCoreDesktopSubsystems(options: {
  agentDir: string
  userDataDir: string
  mainDir?: string
  onShowWindow: () => BrowserWindow | undefined
  getLocale: () => SupportedLocale
  presentAlert: DesktopAlertPresenter
  renderMdxPreview: MdxPreviewRenderer
  onPreferencesChanged: (saved: DesktopPreferences) => void
  onLocaleChanged: (resolvedLocale: SupportedLocale) => void
}): Promise<SingleCoreDesktopSubsystems> {
  const { agentDir, userDataDir } = options
  const initialPrefs = loadPreferences(userDataDir)
  const isMuted = () => loadPreferences(userDataDir).notificationsMuted === true
  const isDisabled = () =>
    loadPreferences(userDataDir).notificationStyle === 'off'

  const powerAwake = createPowerAwakeController(powerSaveBlocker, {
    keepAwakeWhileAgentsWork: initialPrefs.keepAwakeWhileAgentsWork,
    keepAwakeForMobile: initialPrefs.keepAwakeForMobile,
  })

  const handlePreferencesChanged = (saved: DesktopPreferences) => {
    powerAwake.updatePreferences(saved)
    options.onPreferencesChanged(saved)
  }

  const herdrVelaAdapters = createDirectHerdrVelaAdapters({
    getAgentDir: () => agentDir,
    listLocalVelaModels: async () =>
      listLocalVelaModelsDirect({ agentDir, userDataDir }),
  })

  const herdrController = setupHerdrIpc(undefined, {
    ...herdrVelaAdapters,
    velaAgentDir: agentDir,
    userDataDir,
    onShowWindow: options.onShowWindow,
    isNotificationsMuted: isMuted,
    isNotificationsDisabled: isDisabled,
    getLocale: options.getLocale,
    presentAlert: options.presentAlert,
    renderMdxPreview: options.renderMdxPreview,
  })

  const projectsController = setupProjectsIpc({
    herdrRuntime: herdrController.runtime,
    router: herdrController.router,
    agentDir,
    onShowWindow: options.onShowWindow,
    getLocale: options.getLocale,
    isNotificationsMuted: isMuted,
    isNotificationsDisabled: isDisabled,
    presentAlert: options.presentAlert,
  })
  await projectsController.ready

  const unsubscribePowerAwake = herdrController.client.subscribe((snapshot) => {
    powerAwake.observeSnapshot(snapshot)
  })
  powerAwake.observeSnapshot(herdrController.client.getSnapshot())

  const modelsConfigController = setupModelsConfigIpc({
    getAgentDir: () => agentDir,
    getUserDataDir: () => userDataDir,
    router: herdrController.router,
    broadcastSettingsEvent: true,
    onPreferencesSaved: handlePreferencesChanged,
  })

  const collectDragRoots = () => [
    ...collectHerdrLocalRoots(
      herdrController.runtime,
      projectsController.wiring,
    ),
    ...(loadPreferences(userDataDir).pinnedWorkspaces ?? []),
  ]

  let cachedDragIcon: Electron.NativeImage | null = null
  const getDragIcon = (): Electron.NativeImage => {
    if (cachedDragIcon && !cachedDragIcon.isEmpty()) return cachedDragIcon
    const appIconPath = options.mainDir
      ? resolveAppIconPath(options.mainDir)
      : undefined
    if (appIconPath) {
      const loaded = nativeImage.createFromPath(appIconPath)
      if (!loaded.isEmpty()) {
        cachedDragIcon = loaded.resize({ width: 28, height: 28 })
        if (!cachedDragIcon.isEmpty()) return cachedDragIcon
      }
    }
    cachedDragIcon = nativeImage.createFromDataURL(
      FALLBACK_FILE_DRAG_ICON_DATA_URL,
    )
    return cachedDragIcon
  }

  const detachFileDrag = attachFileDragIpcListener({
    channel: START_FILE_DRAG,
    ipc: ipcMain,
    isAuthorized: (sender, senderFrame) =>
      isAuthorizedMainFrameSender(
        sender as Electron.WebContents,
        senderFrame as Electron.WebFrameMain | null,
      ),
    getValidationOptions: () => ({
      agentDir,
      extraLocalRoots: collectDragRoots(),
      herdrSocketPath: herdrController.client.getSnapshot().socketPath,
    }),
    getDragIcon,
  })

  const shellIpc = setupDesktopShellIpc({
    agentDir,
    userDataDir,
    getHerdrLocalRoots: () =>
      collectHerdrLocalRoots(
        herdrController.runtime,
        projectsController.wiring,
      ),
    onPreferencesSaved: handlePreferencesChanged,
    onLocaleChanged: options.onLocaleChanged,
  })

  const getWorkspaceResolver = () => ({
    getHerdrClient: () => herdrController.client,
  })

  const workspaceInspectorController = setupWorkspaceInspectorIpc(
    getWorkspaceResolver,
    { router: herdrController.router },
  )

  const usageController = setupUsageIpc({
    router: herdrController.router,
    herdrRuntime: herdrController.runtime,
    getProjectRuntime: () => projectsController.getActiveRuntime(),
    agentDir,
    userDataDir,
  })

  const mobileBridgeController = setupMobileBridgeIpc({
    herdrController,
    projectRuntime: projectsController.getActiveRuntime(),
    usageService: usageController.service,
    workspaceResolver: getWorkspaceResolver,
    userDataDir,
    isVelaDaemonConnected: () => false,
    onActiveChange: (active) => {
      powerAwake.setMobileBridgeActive(active)
    },
  })

  return {
    herdrController,
    projectsController,
    workspaceInspectorController,
    mobileBridgeController,
    modelsConfigController,
    usageController,
    getWorkspaceResolver,
    async dispose() {
      detachFileDrag()
      unsubscribePowerAwake()
      powerAwake.dispose()
      modelsConfigController.dispose()
      shellIpc.dispose()
      await mobileBridgeController.dispose()
      usageController.dispose()
      await projectsController.dispose()
      workspaceInspectorController.dispose()
      herdrController.dispose()
    },
  }
}
