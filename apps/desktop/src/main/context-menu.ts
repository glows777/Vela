import { writeFile } from 'node:fs/promises'
import {
  BrowserWindow,
  dialog,
  Menu,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron'
import type { ContextMenuItem } from '../shared/bridge.ts'
import type { SupportedLocale } from '../shared/i18n/index.ts'
import {
  buildDefaultContextMenuDescriptors,
  buildOpenDialogOptions,
  type OpenDialogProperty,
  sanitizeContextMenuItems,
} from './context-menu-items.ts'
import { getMainLocale } from './i18n.ts'
import {
  filterMainWindows,
  isNotificationHudWindow,
} from './notification-hud-model.ts'
import {
  consumeVerifyContextMenuLabel,
  consumeVerifyOpenDialogPaths,
} from './verify-fixtures.ts'

/** Displays a native OS context menu on the sender's BrowserWindow and returns the clicked item id. */
export function showNativeContextMenu(
  sender: WebContents | undefined,
  items: readonly ContextMenuItem[],
): Promise<string | null> {
  if (!sender || sender.isDestroyed()) return Promise.resolve(null)
  const sanitized = sanitizeContextMenuItems(items)
  if (sanitized.length === 0) return Promise.resolve(null)
  const window = BrowserWindow.fromWebContents(sender)
  if (!window || window.isDestroyed()) return Promise.resolve(null)

  const fixtureLabel = consumeVerifyContextMenuLabel()
  if (fixtureLabel !== null) {
    const match = sanitized.find(
      (item): item is Extract<ContextMenuItem, { id: string }> =>
        item.type !== 'separator' &&
        item.enabled !== false &&
        item.label === fixtureLabel,
    )
    return Promise.resolve(match ? match.id : null)
  }

  return new Promise((resolve) => {
    let chosen: string | null = null
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve(chosen)
    }

    const template: MenuItemConstructorOptions[] = sanitized.map((item) => {
      if (item.type === 'separator') return { type: 'separator' }
      return {
        label: item.label,
        enabled: item.enabled !== false,
        click: () => {
          chosen = item.id
          finish()
        },
      }
    })

    const menu = Menu.buildFromTemplate(template)
    menu.popup({
      window,
      callback: finish,
    })
  })
}

/** Opens a native file/folder picker dialog (or returns scripted verification fixture paths). */
export async function pickNativeDialogPaths(
  properties: OpenDialogProperty[],
  locale?: SupportedLocale,
): Promise<string[]> {
  const fixturePaths = consumeVerifyOpenDialogPaths()
  if (fixturePaths !== null) return fixturePaths
  const focused = BrowserWindow.getFocusedWindow()
  const owner =
    focused && !isNotificationHudWindow(focused)
      ? focused
      : filterMainWindows(BrowserWindow.getAllWindows())[0]
  const dialogOptions = buildOpenDialogOptions(
    properties,
    locale ?? getMainLocale(),
  )
  const result = owner
    ? await dialog.showOpenDialog(owner, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions)
  return result.canceled ? [] : result.filePaths
}

/** Opens a native Save dialog and writes UTF-8 CSV data to the chosen file. */
export async function saveNativeCsvFile(
  csv: string,
  suggestedName: string,
): Promise<{ saved: boolean; path?: string }> {
  const focused = BrowserWindow.getFocusedWindow()
  const owner =
    focused && !isNotificationHudWindow(focused)
      ? focused
      : filterMainWindows(BrowserWindow.getAllWindows())[0]
  const dialogOptions: Electron.SaveDialogOptions = {
    defaultPath: suggestedName,
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  }
  const result = owner
    ? await dialog.showSaveDialog(owner, dialogOptions)
    : await dialog.showSaveDialog(dialogOptions)
  if (result.canceled || !result.filePath) {
    return { saved: false }
  }
  await writeFile(result.filePath, csv, 'utf8')
  return { saved: true, path: result.filePath }
}

/** Replaces Chromium's default WebKit menu with native Cut/Copy/Paste only on editable or selected text. */
export function installDefaultContextMenu(
  webContents: WebContents,
  getLocale: () => SupportedLocale = getMainLocale,
): void {
  webContents.on('context-menu', (_event, params) => {
    const window = BrowserWindow.fromWebContents(webContents)
    if (!window || window.isDestroyed()) return
    const descriptors = buildDefaultContextMenuDescriptors(params, getLocale())
    if (descriptors.length === 0) return
    Menu.buildFromTemplate(descriptors as MenuItemConstructorOptions[]).popup({
      window,
    })
  })
}
