/**
 * Electron main-process IPC wiring for direct `~/.vela` `Settings › Models`
 * (`window.vela.modelsConfig`) plus daemon-free shell fallback when Desktop
 * runs without legacy `vela daemon`.
 */

import { join } from 'node:path'
import type { RuntimeSettingsState } from '@glows777/vela'
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  shell,
  type WebContents,
} from 'electron'
import {
  type DesktopPreferences,
  EVENT,
  REQUEST,
  type Request,
  type SettingsState,
} from '../../shared/bridge.ts'
import {
  type LocalePreference,
  resolveLocale,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import {
  MODELS_CONFIG_REQUEST,
  type ModelsConfigRequest,
} from '../../shared/models-config.ts'
import { getAppInfo, openExternalHttpUrl } from '../app-identity.ts'
import { readClipboardAttachments } from '../clipboard-files.ts'
import {
  pickNativeDialogPaths,
  saveNativeCsvFile,
  showNativeContextMenu,
} from '../context-menu.ts'
import {
  isAuthorizedMainFrameSender,
  registerContractIpcHandler,
} from '../contract-ipc.ts'
import * as maintenance from '../desktop-maintenance.ts'
import { loadExternalImage } from '../external-images.ts'
import { setMainLocale } from '../i18n.ts'
import { filterMainWindows } from '../notification-hud-model.ts'
import { loadPreferences, savePreferences } from '../preferences.ts'
import * as attachments from '../runtime-attachments.ts'
import { handleTerminal } from '../terminal-request.ts'
import { applyWindowTheme } from '../window-material.ts'
import {
  type DirectModelsConfigOptions,
  listDirectDrivers,
  listLocalVelaModelsDirect,
  readDirectModelsConfig,
  removeDirectProvider,
  saveDirectModelSetup,
  setDirectDefaultDriver,
  upsertDirectProvider,
} from './models-direct.ts'

export type ModelsConfigIpcController = {
  dispose(): void
}

function readSystemLanguages(): readonly string[] {
  const preferred = app.getPreferredSystemLanguages()
  const fallback = app.getLocale()
  return fallback ? [...preferred, fallback] : preferred
}

function toSettingsState(
  options: DirectModelsConfigOptions,
  userDataDir: string,
): SettingsState {
  const direct = readDirectModelsConfig(options)
  const runtimeShape: RuntimeSettingsState = {
    folder: direct.folder,
    logPath: join(direct.folder, 'logs', 'daemon.log'),
    files: direct.files,
    setup: direct.setup,
    ...(direct.model ? { model: direct.model } : {}),
    ...(direct.thinkingLevel ? { thinkingLevel: direct.thinkingLevel } : {}),
    lark: {
      appId: '',
      appSecretSaved: false,
      chats: [],
      envExpression: false,
      enabled: false,
      loaded: false,
    },
    providers: direct.providers,
  }
  return maintenance.applyDesktopPreferences(
    runtimeShape,
    userDataDir,
    getAppInfo(),
    readSystemLanguages(),
  )
}

export function setupModelsConfigIpc(options: {
  getAgentDir: () => string
  getUserDataDir: () => string
  broadcastSettingsEvent?: boolean
  onPreferencesSaved?: (saved: DesktopPreferences) => void
  onSettingsUpdated?: (state: SettingsState) => void
}): ModelsConfigIpcController {
  const currentOpts = (): DirectModelsConfigOptions => ({
    agentDir: options.getAgentDir(),
    userDataDir: options.getUserDataDir(),
  })

  const notifyUpdated = () => {
    if (!options.broadcastSettingsEvent && !options.onSettingsUpdated) return
    const full = toSettingsState(currentOpts(), options.getUserDataDir())
    options.onSettingsUpdated?.(full)
    if (!options.broadcastSettingsEvent) return
    for (const win of filterMainWindows(BrowserWindow.getAllWindows())) {
      if (!win.isDestroyed()) {
        win.webContents.send(EVENT, { type: 'settings', value: full })
      }
    }
  }

  const handler = registerContractIpcHandler({
    channel: MODELS_CONFIG_REQUEST,
    unauthorizedMessage:
      'Rejected Models config IPC request from unauthorized frame',
    onRequest: async (_sender, rawRequest) => {
      if (
        !rawRequest ||
        typeof rawRequest !== 'object' ||
        typeof (rawRequest as { method?: unknown }).method !== 'string'
      ) {
        throw new TypeError('Invalid Models config IPC request')
      }
      const req = rawRequest as ModelsConfigRequest
      const opts = currentOpts()
      switch (req.method) {
        case 'getState':
          return readDirectModelsConfig(opts)
        case 'saveModel': {
          const next = await saveDirectModelSetup(opts, req.input, {
            verify: typeof req.verify === 'boolean' ? req.verify : undefined,
          })
          notifyUpdated()
          return next
        }
        case 'upsertProvider': {
          const next = upsertDirectProvider(opts, req.input)
          notifyUpdated()
          return next
        }
        case 'removeProvider': {
          const next = removeDirectProvider(opts, req.provider, {
            removeCredential:
              typeof req.removeCredential === 'boolean'
                ? req.removeCredential
                : undefined,
          })
          notifyUpdated()
          return next
        }
        case 'listDrivers':
          return listDirectDrivers(opts)
        case 'setDefaultDriver': {
          const next = setDirectDefaultDriver(opts, req.driver)
          options.onPreferencesSaved?.(
            loadPreferences(options.getUserDataDir()),
          )
          notifyUpdated()
          return next
        }
        case 'listVelaModels':
          return listLocalVelaModelsDirect(opts)
        default:
          throw new Error(
            `Unsupported Models config IPC method: ${String((req as { method?: unknown }).method)}`,
          )
      }
    },
  })

  return {
    dispose() {
      handler.dispose()
    },
  }
}

/**
 * Registers a minimal daemon-free `vela:request` IPC handler when Desktop runs
 * without legacy `vela daemon` (e.g. `VELA_DESKTOP_NO_DAEMON=1`), backed directly
 * by `models-direct.ts` and `preferences.ts`.
 */
export function setupDaemonlessHostFallback(options: {
  agentDir: string
  userDataDir: string
  getHerdrLocalRoots?: () => readonly string[]
  onPreferencesSaved?: (saved: DesktopPreferences) => void
  onLocaleChanged?: (resolvedLocale: SupportedLocale) => void
}): { dispose(): void } {
  let disposed = false
  let activeLocalePref: LocalePreference =
    loadPreferences(options.userDataDir).locale ?? 'system'
  let activeResolvedLocale: SupportedLocale = resolveLocale(
    activeLocalePref,
    readSystemLanguages(),
  )
  setMainLocale(activeResolvedLocale)

  const directOpts = (): DirectModelsConfigOptions => ({
    agentDir: options.agentDir,
    userDataDir: options.userDataDir,
  })

  const applySavedPrefs = (saved: DesktopPreferences) => {
    const windows = filterMainWindows(BrowserWindow.getAllWindows())
    applyWindowTheme(windows, saved.theme, { appearance: saved })
    const nextLocalePref: LocalePreference = saved.locale ?? 'system'
    const nextResolved = resolveLocale(nextLocalePref, readSystemLanguages())
    if (
      nextLocalePref !== activeLocalePref ||
      nextResolved !== activeResolvedLocale
    ) {
      activeLocalePref = nextLocalePref
      activeResolvedLocale = nextResolved
      setMainLocale(nextResolved)
      options.onLocaleChanged?.(nextResolved)
      for (const win of windows) {
        if (!win.isDestroyed()) {
          win.webContents.send(EVENT, {
            type: 'locale_changed',
            locale: nextLocalePref,
            resolvedLocale: nextResolved,
          })
        }
      }
    }
    options.onPreferencesSaved?.(saved)
  }

  const buildLocalDeps = () => ({
    disconnected: true,
    agentDir: options.agentDir,
    userDataDir: options.userDataDir,
    appInfo: getAppInfo(),
    getSystemLanguages: readSystemLanguages,
    lastRuntimeSettings: undefined,
    cachedLocalProjectRoots: [] as readonly string[],
    extraOpenFolderRoots: options.getHerdrLocalRoots?.(),
    copyText: (text: string) => clipboard.writeText(text),
    saveCsvFile: saveNativeCsvFile,
    openExternalUrl: openExternalHttpUrl,
    chooseFolder: async () =>
      (await pickNativeDialogPaths(['openDirectory'], activeResolvedLocale))[0],
    chooseFiles: async () =>
      attachments.pickAttachments(
        await pickNativeDialogPaths(
          ['openFile', 'multiSelections'],
          activeResolvedLocale,
        ),
      ),
    readClipboardFiles: () => readClipboardAttachments(clipboard),
    revealFile: (resolvedPath: string) => shell.showItemInFolder(resolvedPath),
    onPreferencesSaved: applySavedPrefs,
  })

  const handle = async (request: Request, sender?: WebContents) => {
    switch (request.method) {
      case 'settings':
        return toSettingsState(directOpts(), options.userDataDir)
      case 'saveModel':
        await saveDirectModelSetup(directOpts(), request.input)
        return toSettingsState(directOpts(), options.userDataDir)
      case 'savePreferences': {
        if (request.input.defaultDriver !== undefined) {
          setDirectDefaultDriver(directOpts(), request.input.defaultDriver)
        }
        const saved = savePreferences(request.input, options.userDataDir)
        applySavedPrefs(saved)
        return toSettingsState(directOpts(), options.userDataDir)
      }
      case 'listDrivers':
        return listDirectDrivers(directOpts())
      case 'channels':
        return [{ name: 'local', description: 'Work on this computer' }]
      case 'projects':
      case 'sessions':
        return []
      case 'connection':
        return { connected: false }
      case 'terminal':
        return handleTerminal(request.action)
      case 'loadExternalImage':
        return loadExternalImage(request.url)
      case 'showContextMenu':
        return showNativeContextMenu(sender, request.items)
      default: {
        const local = await maintenance.tryHandleLocalRequest(
          request,
          buildLocalDeps(),
        )
        if (local.handled) return local.value
        throw new Error(
          `Request "${request.method}" is unavailable while Vela daemon is disabled.`,
        )
      }
    }
  }

  ipcMain.handle(REQUEST, (event, request: Request) => {
    if (!isAuthorizedMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error('Rejected desktop IPC request from unauthorized frame')
    }
    return handle(request, event.sender)
  })

  return {
    dispose() {
      if (disposed) return
      disposed = true
      ipcMain.removeHandler(REQUEST)
    },
  }
}
