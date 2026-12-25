/**
 * Main-process coordinator for Layered `Cmd+W` / `Ctrl+W`: queries the focused
 * main renderer whether an inner UI layer (In-Chat Find -> Command Palette /
 * Quick Launcher / Modal -> Right Drawer) consumed the close request, falling
 * back to native `window.close()` (fullscreen-safe hide) when unhandled or timed out.
 */

import { randomUUID } from 'node:crypto'
import type { IpcMain, IpcMainEvent, WebContents, WebFrameMain } from 'electron'
import {
  CLIPBOARD_HAS_FILES,
  CLOSE_LAYER_RESPONSE,
  EVENT,
} from '../shared/bridge.ts'
import {
  type ClipboardReaderLike,
  hasClipboardFiles,
} from './clipboard-files.ts'

export interface CloseableMainWindow {
  isDestroyed(): boolean
  close(): void
  webContents: {
    id: number
    isLoading(): boolean
    send(channel: string, payload: unknown): void
  }
}

type PendingClose = {
  senderId: number
  window: CloseableMainWindow
  timer: ReturnType<typeof setTimeout>
}

const DEFAULT_CLOSE_LAYER_TIMEOUT_MS = 250

export function createCloseLayerCoordinator(options?: {
  timeoutMs?: number
  idGenerator?: () => string
}) {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CLOSE_LAYER_TIMEOUT_MS
  const idGenerator = options?.idGenerator ?? randomUUID
  const pending = new Map<string, PendingClose>()

  const closeSafely = (win: CloseableMainWindow) => {
    if (!win.isDestroyed()) win.close()
  }

  const requestClose = (win: CloseableMainWindow): void => {
    if (win.isDestroyed()) return
    if (win.webContents.isLoading()) {
      closeSafely(win)
      return
    }
    const requestId = idGenerator()
    const timer = setTimeout(() => {
      const entry = pending.get(requestId)
      if (!entry) return
      pending.delete(requestId)
      closeSafely(entry.window)
    }, timeoutMs)
    timer.unref?.()
    pending.set(requestId, {
      senderId: win.webContents.id,
      window: win,
      timer,
    })
    try {
      win.webContents.send(EVENT, {
        type: 'close_layer_request',
        requestId,
      })
    } catch {
      const entry = pending.get(requestId)
      if (entry) {
        clearTimeout(entry.timer)
        pending.delete(requestId)
      }
      closeSafely(win)
    }
  }

  const handleResponse = (senderId: number, payload: unknown): boolean => {
    if (!payload || typeof payload !== 'object') return false
    const rec = payload as { requestId?: unknown; handled?: unknown }
    if (typeof rec.requestId !== 'string' || typeof rec.handled !== 'boolean') {
      return false
    }
    const entry = pending.get(rec.requestId)
    if (!entry || entry.senderId !== senderId) return false
    clearTimeout(entry.timer)
    pending.delete(rec.requestId)
    if (!rec.handled) {
      closeSafely(entry.window)
    }
    return true
  }

  const dispose = (): void => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
    }
    pending.clear()
  }

  return { requestClose, handleResponse, dispose }
}

export function attachDesktopIpcListeners(options: {
  ipc: Pick<IpcMain, 'on' | 'removeListener'>
  clipboard: ClipboardReaderLike
  closeLayerCoordinator: ReturnType<typeof createCloseLayerCoordinator>
  isAuthorized: (
    sender: WebContents,
    senderFrame: WebFrameMain | null,
  ) => boolean
}): () => void {
  const onCloseLayerResponse = (event: IpcMainEvent, payload: unknown) => {
    if (!options.isAuthorized(event.sender, event.senderFrame)) return
    options.closeLayerCoordinator.handleResponse(event.sender.id, payload)
  }
  const onHasClipboardFiles = (event: IpcMainEvent) => {
    if (!options.isAuthorized(event.sender, event.senderFrame)) {
      event.returnValue = false
      return
    }
    void hasClipboardFiles(options.clipboard)
      .then((found) => {
        event.returnValue = found
      })
      .catch(() => {
        event.returnValue = false
      })
  }
  options.ipc.on(CLOSE_LAYER_RESPONSE, onCloseLayerResponse)
  options.ipc.on(CLIPBOARD_HAS_FILES, onHasClipboardFiles)
  return () => {
    options.ipc.removeListener(CLOSE_LAYER_RESPONSE, onCloseLayerResponse)
    options.ipc.removeListener(CLIPBOARD_HAS_FILES, onHasClipboardFiles)
  }
}
