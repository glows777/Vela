import {
  BrowserWindow,
  Menu,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron'
import type { ContextMenuItem } from '../shared/bridge.ts'
import { sanitizeContextMenuItems } from './context-menu-items.ts'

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

/** Replaces Chromium's default WebKit menu with native Cut/Copy/Paste only on editable or selected text. */
export function installDefaultContextMenu(webContents: WebContents): void {
  webContents.on('context-menu', (_event, params) => {
    const window = BrowserWindow.fromWebContents(webContents)
    if (!window || window.isDestroyed()) return
    if (params.isEditable) {
      const template: MenuItemConstructorOptions[] = [
        { role: 'undo', enabled: params.editFlags.canUndo },
        { role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      ]
      Menu.buildFromTemplate(template).popup({ window })
      return
    }
    if (params.selectionText.trim().length > 0) {
      Menu.buildFromTemplate([{ role: 'copy' }]).popup({ window })
    }
  })
}
