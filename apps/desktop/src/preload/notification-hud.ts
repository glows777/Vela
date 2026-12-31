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
import { createIpcEventSubscriber } from './contract-proxy.ts'

function sendAction(action: NotificationHudAction): void {
  ipcRenderer.send(NOTIFICATION_HUD_ACTION, action)
}

const api: NotificationHudBridge = {
  onState: createIpcEventSubscriber<NotificationHudRenderState>(
    ipcRenderer,
    NOTIFICATION_HUD_STATE,
  ),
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
