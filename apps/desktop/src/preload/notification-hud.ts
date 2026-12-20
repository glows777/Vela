/**
 * Minimal sandboxed preload for the floating Alert HUD overlay window.
 * Exposes only typed `window.velaHud` methods — never raw `ipcRenderer`.
 */

import { contextBridge, ipcRenderer } from 'electron'
import {
  NOTIFICATION_HUD_ACTION,
  NOTIFICATION_HUD_STATE,
  type NotificationHudAction,
  type NotificationHudBridge,
  type NotificationHudRenderState,
} from '../shared/notification-hud.ts'

function sendAction(action: NotificationHudAction): void {
  ipcRenderer.send(NOTIFICATION_HUD_ACTION, action)
}

const api: NotificationHudBridge = {
  onState(listener) {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      state: NotificationHudRenderState,
    ) => {
      listener(state)
    }
    ipcRenderer.on(NOTIFICATION_HUD_STATE, wrapped)
    return () => {
      ipcRenderer.off(NOTIFICATION_HUD_STATE, wrapped)
    }
  },
  clickCard(id) {
    sendAction({ type: 'click', id })
  },
  dismissCard(id) {
    sendAction({ type: 'dismiss', id })
  },
  setHovered(id, hovered) {
    sendAction({ type: 'hover', id, hovered })
  },
  reportHeight(height) {
    sendAction({ type: 'resize', height })
  },
  notifyReady() {
    sendAction({ type: 'ready' })
  },
}

contextBridge.exposeInMainWorld('velaHud', api)
