import { existsSync } from 'node:fs'
import path from 'node:path'
import { entryEnvironment } from '@glows777/vela/internal/shared/environment'
import {
  app,
  dialog,
  Menu,
  type MenuItemConstructorOptions,
  shell,
} from 'electron'
import type { AppInfo } from '../shared/bridge.ts'
import { createTranslator, type SupportedLocale } from '../shared/i18n/index.ts'
import {
  APP_IDENTITY,
  type AppMenuAction,
  type AppMenuDescriptor,
  buildAppInfo,
  buildApplicationMenuDescriptors,
  formatAboutCredits,
} from './app-identity-model.ts'
import { getMainLocale } from './i18n.ts'
import type { ZoomDirection } from './window-zoom.ts'

export interface AppIdentityController {
  setLocale(locale: SupportedLocale): void
}

/** Validates that a URL is HTTP/HTTPS and opens it in the OS browser. */
export async function openExternalHttpUrl(rawUrl: unknown): Promise<void> {
  const url =
    typeof rawUrl === 'string' && URL.canParse(rawUrl)
      ? new URL(rawUrl)
      : undefined
  if (url?.protocol !== 'https:' && url?.protocol !== 'http:') {
    throw new Error('Only HTTP and HTTPS links can be opened')
  }
  await shell.openExternal(url.href)
}

/** Resolves desktop application version, SDK version, and runtime info. */
export function getAppInfo(): AppInfo {
  const buildAppVersion =
    typeof __VELA_APP_VERSION__ === 'string' ? __VELA_APP_VERSION__ : undefined
  const buildSdkVersion =
    typeof __VELA_SDK_VERSION__ === 'string' ? __VELA_SDK_VERSION__ : undefined
  const version = app.isPackaged
    ? app.getVersion()
    : (buildAppVersion ?? app.getVersion())
  return buildAppInfo({
    name: entryEnvironment?.name,
    version,
    sdkVersion: buildSdkVersion ?? version,
    versions: process.versions,
    platform: process.platform,
    arch: process.arch,
  })
}

/** Resolves the PNG app icon path across packaged resources and dev builds. */
export function resolveAppIconPath(mainDir: string): string | undefined {
  const candidates = [
    ...(app.isPackaged ? [path.join(process.resourcesPath, 'icon.png')] : []),
    path.resolve(mainDir, '../../src/assets/icon.png'),
    path.resolve(mainDir, '../../../src/assets/icon.png'),
  ]
  return candidates.find((candidate) => existsSync(candidate))
}

function toElectronMenuTemplate(
  descriptors: AppMenuDescriptor[],
  onAction: (action: AppMenuAction) => void,
): MenuItemConstructorOptions[] {
  return descriptors.map((item): MenuItemConstructorOptions => {
    if (item.type === 'separator') {
      return { type: 'separator' }
    }
    const { action } = item
    return {
      ...(item.label !== undefined ? { label: item.label } : {}),
      ...(item.role !== undefined ? { role: item.role } : {}),
      ...(item.accelerator !== undefined
        ? { accelerator: item.accelerator }
        : {}),
      ...(action ? { click: () => onAction(action) } : {}),
      ...(item.submenu
        ? { submenu: toElectronMenuTemplate(item.submenu, onAction) }
        : {}),
    }
  })
}

/** Installs app name, native About panel metadata, dev Dock icon, and OS menu. */
export function configureAppIdentity(options: {
  mainDir: string
  onCheckUpdates: () => void
  onOpenSettings: (section?: 'general' | 'about') => void
  onZoom?: (direction: ZoomDirection) => void
  onCloseLayerOrWindow?: () => void
  initialLocale?: SupportedLocale
}): AppIdentityController {
  const info = getAppInfo()
  const iconPath = resolveAppIconPath(options.mainDir)
  let currentLocale: SupportedLocale = options.initialLocale ?? getMainLocale()

  app.setName(info.name)

  if (process.platform === 'darwin' && !app.isPackaged && iconPath) {
    app.dock?.setIcon(iconPath)
  }

  const openMenuLink = (url: string) => {
    void openExternalHttpUrl(url).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error)
      const t = createTranslator(currentLocale)
      console.error(`Failed to open ${url}:`, error)
      dialog.showErrorBox(
        t('main.dialog.openLinkErrorTitle'),
        t('main.dialog.openLinkErrorBody', { url, detail }),
      )
    })
  }

  const handleAction = (action: AppMenuAction) => {
    switch (action) {
      case 'open_settings':
        options.onOpenSettings('general')
        break
      case 'check_updates':
        options.onCheckUpdates()
        break
      case 'open_about':
        options.onOpenSettings('about')
        break
      case 'open_website':
        openMenuLink(APP_IDENTITY.homepage)
        break
      case 'open_repository':
        openMenuLink(APP_IDENTITY.repository)
        break
      case 'zoom_in':
        options.onZoom?.('in')
        break
      case 'zoom_out':
        options.onZoom?.('out')
        break
      case 'zoom_reset':
        options.onZoom?.('reset')
        break
      case 'close_layer_or_window':
        options.onCloseLayerOrWindow?.()
        break
    }
  }

  const applyLocale = (locale: SupportedLocale) => {
    currentLocale = locale
    app.setAboutPanelOptions({
      applicationName: info.name,
      applicationVersion: info.version,
      version: '',
      copyright: info.copyright,
      credits: formatAboutCredits(info, locale),
      website: info.homepage,
      ...(iconPath ? { iconPath } : {}),
    })
    const descriptors = buildApplicationMenuDescriptors(process.platform, {
      isDev: !app.isPackaged,
      name: info.name,
      locale,
    })
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(toElectronMenuTemplate(descriptors, handleAction)),
    )
  }

  applyLocale(currentLocale)

  return {
    setLocale: applyLocale,
  }
}
