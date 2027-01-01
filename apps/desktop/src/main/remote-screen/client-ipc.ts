/**
 * Electron main-process IPC wiring for `window.vela.remoteScreen`.
 *
 * - Enforces main-frame sender authorization via `registerContractIpcHandler`.
 * - Scopes high-frequency screen events (`state`, `message`, `frame`) strictly
 *   to the owning `WebContents` and tears down sessions on window destroy or
 *   main-frame navigation so zero WS sockets leak.
 * - Exposes strictly allowlisted macOS System Settings TCC privacy deep-links.
 * - Syncs native `BrowserWindow` fullscreen state (`Ctrl+Cmd+F`) cleanly so
 *   `Esc` stays free to forward to the remote Mac.
 */

import { BrowserWindow, clipboard, shell, type WebContents } from 'electron'
import {
  REMOTE_SCREEN_EVENT,
  REMOTE_SCREEN_REQUEST,
  type RemoteScreenConnectOptions,
  type RemoteScreenEvent,
} from '../../shared/remote-screen-bridge.ts'
import type { ScreenViewerMessage } from '../../shared/screen-protocol.ts'
import { registerContractIpcHandler } from '../contract-ipc.ts'
import { isRecord } from '../herdr/model.ts'
import type { MobileBridgeController } from '../mobile-bridge/controller.ts'
import type { RemoteHostRegistry } from '../remote-hosts/registry.ts'
import {
  createRemoteScreenClientManager,
  type RemoteScreenClientManager,
  resolveSystemPermissionSettingsUrl,
} from './client-session.ts'

export type RemoteScreenIpcController = {
  readonly manager: RemoteScreenClientManager
  dispose(): void
}

function parseConnectOptions(
  raw: unknown,
): RemoteScreenConnectOptions | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    throw new TypeError('Remote screen connect options must be an object.')
  }
  const out: RemoteScreenConnectOptions = {}
  if (raw.displayId !== undefined) {
    if (typeof raw.displayId !== 'number' || !Number.isInteger(raw.displayId)) {
      throw new TypeError('displayId must be an integer.')
    }
    out.displayId = raw.displayId
  }
  if (raw.windowId !== undefined) {
    if (typeof raw.windowId !== 'number' || !Number.isInteger(raw.windowId)) {
      throw new TypeError('windowId must be an integer.')
    }
    out.windowId = raw.windowId
  }
  if (raw.fit !== undefined) {
    if (
      !isRecord(raw.fit) ||
      typeof raw.fit.w !== 'number' ||
      typeof raw.fit.h !== 'number'
    ) {
      throw new TypeError('fit must be an object with numeric w and h.')
    }
    out.fit = { w: raw.fit.w, h: raw.fit.h }
  }
  return out
}

export function setupRemoteScreenIpc(options: {
  registry: RemoteHostRegistry
  mobileBridgeController?: MobileBridgeController
}): RemoteScreenIpcController {
  let disposed = false
  const owners = new Map<
    number,
    { webContents: WebContents; cleanup: () => void }
  >()

  const sendEvent = (ownerId: number, event: RemoteScreenEvent): void => {
    if (disposed) return
    const entry = owners.get(ownerId)
    if (!entry || entry.webContents.isDestroyed()) return
    try {
      entry.webContents.send(REMOTE_SCREEN_EVENT, event)
    } catch {
      // Ignore send errors on closing webContents.
    }
  }

  const manager = createRemoteScreenClientManager({
    registry: options.registry,
    getLocalSelfMirrorInfo: () =>
      options.mobileBridgeController?.getLocalScreenSelfMirrorInfo() ?? null,
    probeRunningBridgePermissions: () =>
      options.mobileBridgeController?.probeLocalScreenPermissions() ?? null,
    onEvent: sendEvent,
    onError: (context, error) => {
      console.error(`[${context}]`, error)
    },
  })

  const trackOwner = (sender: WebContents): number => {
    const ownerId = sender.id
    if (owners.has(ownerId)) return ownerId
    const win = BrowserWindow.fromWebContents(sender)
    const onEnterFullscreen = () =>
      sendEvent(ownerId, { type: 'fullscreen', fullscreen: true })
    const onLeaveFullscreen = () =>
      sendEvent(ownerId, { type: 'fullscreen', fullscreen: false })
    const detach = () => {
      const entry = owners.get(ownerId)
      if (!entry) return
      owners.delete(ownerId)
      entry.cleanup()
      manager.disconnectOwner(ownerId)
    }
    const onNavigate = (
      _event: Electron.Event,
      _url: string,
      isInPlace: boolean,
      isMainFrame: boolean,
    ) => {
      if (isMainFrame && !isInPlace) manager.disconnectOwner(ownerId)
    }
    sender.once('destroyed', detach)
    sender.on('render-process-gone', detach)
    sender.on('did-start-navigation', onNavigate)
    win?.on('enter-full-screen', onEnterFullscreen)
    win?.on('leave-full-screen', onLeaveFullscreen)
    owners.set(ownerId, {
      webContents: sender,
      cleanup: () => {
        if (!sender.isDestroyed()) {
          sender.off('destroyed', detach)
          sender.off('render-process-gone', detach)
          sender.off('did-start-navigation', onNavigate)
        }
        if (win && !win.isDestroyed()) {
          win.off('enter-full-screen', onEnterFullscreen)
          win.off('leave-full-screen', onLeaveFullscreen)
        }
      },
    })
    return ownerId
  }

  const handler = registerContractIpcHandler({
    channel: REMOTE_SCREEN_REQUEST,
    unauthorizedMessage:
      'Rejected Remote Screen IPC request from unauthorized frame',
    onRequest: async (sender, request) => {
      if (!isRecord(request) || typeof request.method !== 'string') {
        throw new TypeError('Invalid Remote Screen IPC request.')
      }
      const ownerId = trackOwner(sender)
      switch (request.method) {
        case 'connect': {
          if (typeof request.hostId !== 'string') {
            throw new TypeError('connect requires a string hostId.')
          }
          return await manager.connect(
            ownerId,
            request.hostId,
            parseConnectOptions(request.options),
          )
        }
        case 'disconnect': {
          if (typeof request.sessionId !== 'string') {
            throw new TypeError('disconnect requires a string sessionId.')
          }
          await manager.disconnect(request.sessionId, ownerId)
          return undefined
        }
        case 'send': {
          if (typeof request.sessionId !== 'string') {
            throw new TypeError('send requires a string sessionId.')
          }
          await manager.send(
            request.sessionId,
            request.message as ScreenViewerMessage,
            ownerId,
          )
          return undefined
        }
        case 'probeLocalPermissions':
          return await manager.probeLocalPermissions()
        case 'openSystemPermissionSettings': {
          const url = resolveSystemPermissionSettingsUrl(request.pane)
          if (process.platform !== 'darwin') {
            throw new Error(
              'macOS System Settings privacy panes are only available on macOS.',
            )
          }
          await shell.openExternal(url)
          return undefined
        }
        case 'setWindowFullscreen': {
          if (typeof request.fullscreen !== 'boolean') {
            throw new TypeError(
              'setWindowFullscreen requires a boolean fullscreen flag.',
            )
          }
          const win = BrowserWindow.fromWebContents(sender)
          if (!win || win.isDestroyed()) return false
          win.setFullScreen(request.fullscreen)
          return win.isFullScreen()
        }
        case 'readLocalClipboardText':
          return clipboard.readText()
        default:
          throw new Error(
            `Unsupported Remote Screen IPC method: ${request.method}`,
          )
      }
    },
  })

  return {
    manager,
    dispose(): void {
      if (disposed) return
      disposed = true
      handler.dispose()
      for (const entry of owners.values()) entry.cleanup()
      owners.clear()
      manager.dispose()
    },
  }
}
