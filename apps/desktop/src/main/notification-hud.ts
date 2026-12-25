/**
 * Single pooled, non-activating Electron overlay `BrowserWindow` controller and
 * unified desktop alert presenter (`hud` | `native` | `off`).
 *
 * Isolates the overlay window from all main-window lifecycle loops via
 * `isNotificationHudWindow` / `getMainWindows`.
 */

import { type ChildProcess, execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  BrowserWindow,
  type IpcMainEvent,
  ipcMain,
  Notification,
  screen,
} from 'electron'
import type { NotificationStyle, ThemeAppearance } from '../shared/bridge.ts'
import { DEFAULT_LOCALE, type SupportedLocale } from '../shared/i18n/index.ts'
import {
  NOTIFICATION_HUD_ACTION,
  NOTIFICATION_HUD_STATE,
  type NotificationHudRenderState,
} from '../shared/notification-hud.ts'
import {
  buildNotificationHudHtml,
  loadHudIcons,
} from './notification-hud-html.ts'
import {
  computeHudBounds,
  defaultHudStateLabel,
  type HudWorkArea,
  type NotificationHudPushInput,
  NotificationHudStore,
  registerNotificationHudWindow,
  resolveHudThemeVars,
} from './notification-hud-model.ts'
import { shouldSuppressNotifications } from './notifications-model.ts'
import { resolveTheme } from './window-material.ts'

const MAC_SOUND_BIN = '/usr/bin/afplay'
const MAC_SOUND_FILE = '/System/Library/Sounds/Pop.aiff'
const MAC_SOUND_TIMEOUT_MS = 2_500
const HUD_EXIT_HIDE_FALLBACK_MS = 240

type DesktopAlertHandlers = {
  onClick: () => void
  onClose: () => void
}

type DesktopAlertInput = NotificationHudPushInput & {
  nativeTitle: string
  silent: boolean
}

export type DesktopAlertPresenter = (
  input: DesktopAlertInput,
  handlers: DesktopAlertHandlers,
) => (() => void) | undefined

export interface NotificationHudController {
  readonly presentAlert: DesktopAlertPresenter
  updateTheme(appearance?: ThemeAppearance): void
  updateLocale(locale: SupportedLocale): void
  dismissAll(): void
  dispose(): void
}

let cachedMacSoundAvailable: boolean | undefined
function playSubtleMacSound(
  activeSounds: Set<ChildProcess>,
  env: Record<string, string | undefined> = process.env,
): void {
  if (process.platform !== 'darwin') return
  if (shouldSuppressNotifications(env)) return
  if (cachedMacSoundAvailable === undefined) {
    cachedMacSoundAvailable =
      existsSync(MAC_SOUND_BIN) && existsSync(MAC_SOUND_FILE)
  }
  if (!cachedMacSoundAvailable) return
  const child = execFile(
    MAC_SOUND_BIN,
    ['-v', '0.35', MAC_SOUND_FILE],
    { timeout: MAC_SOUND_TIMEOUT_MS },
    () => {
      // Best-effort gentle sound; never interrupt or surface errors for audio playback.
    },
  )
  activeSounds.add(child)
  const cleanup = () => {
    activeSounds.delete(child)
  }
  child.once('exit', cleanup)
  child.once('error', cleanup)
  child.unref()
}

function presentNativeNotification(
  input: Pick<DesktopAlertInput, 'nativeTitle' | 'body' | 'silent'>,
  handlers: DesktopAlertHandlers,
): (() => void) | undefined {
  if (!Notification.isSupported()) return undefined
  const notification = new Notification({
    title: input.nativeTitle,
    body: input.body,
    silent: input.silent,
  })
  let closed = false
  const finish = () => {
    if (closed) return
    closed = true
    handlers.onClose()
  }
  notification.once('close', finish)
  notification.once('click', () => {
    closed = true
    handlers.onClick()
  })
  notification.show()
  return () => {
    if (closed) return
    closed = true
    try {
      notification.close()
    } catch {
      // Best-effort cleanup during dismissal or quit.
    }
  }
}

export function createNotificationHudController(options: {
  mainDir: string
  getThemeAppearance: () => ThemeAppearance
  getNotificationStyle: () => NotificationStyle
  getLocale?: () => SupportedLocale
  env?: Record<string, string | undefined>
}): NotificationHudController {
  const store = new NotificationHudStore()
  const handlersById = new Map<string, DesktopAlertHandlers>()
  const activeSoundProcesses = new Set<ChildProcess>()
  const icons = loadHudIcons(options.mainDir)
  let currentLocale: SupportedLocale = options.getLocale?.() ?? DEFAULT_LOCALE
  let hudWindow: BrowserWindow | undefined
  let rendererReady = false
  let disposed = false
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let hideTimer: ReturnType<typeof setTimeout> | undefined
  let measuredStackHeight: number | undefined
  let lastWorkArea: HudWorkArea | undefined
  let lastAppliedBounds: HudWorkArea | undefined
  let appearanceOverride: ThemeAppearance | undefined

  const clearExpiryTimer = () => {
    if (expiryTimer) {
      clearTimeout(expiryTimer)
      expiryTimer = undefined
    }
  }

  const clearHideTimer = () => {
    if (hideTimer) {
      clearTimeout(hideTimer)
      hideTimer = undefined
    }
  }

  const invokeClose = (id: string) => {
    const handlers = handlersById.get(id)
    if (!handlers) return
    handlersById.delete(id)
    try {
      handlers.onClose()
    } catch {
      // Ignore cleanup errors from caller handlers.
    }
  }

  const currentWorkArea = (): HudWorkArea => {
    const cursor = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(cursor)
    return display.workArea
  }

  const buildRenderState = (): NotificationHudRenderState => {
    const appearance = appearanceOverride ?? options.getThemeAppearance()
    const themeMode = resolveTheme(appearance.theme)
    return {
      themeMode,
      themeVars: resolveHudThemeVars(themeMode, appearance),
      icons,
      cards: store.snapshot(),
    }
  }

  const applyBounds = (refreshDisplay: boolean) => {
    if (!hudWindow || hudWindow.isDestroyed()) return
    const cards = store.snapshot()
    if (cards.length === 0) return
    if (refreshDisplay || !lastWorkArea) {
      lastWorkArea = currentWorkArea()
    }
    const next = computeHudBounds(lastWorkArea, cards, measuredStackHeight)
    const changed =
      !lastAppliedBounds ||
      Math.abs(lastAppliedBounds.x - next.x) >= 2 ||
      Math.abs(lastAppliedBounds.y - next.y) >= 2 ||
      Math.abs(lastAppliedBounds.width - next.width) >= 2 ||
      Math.abs(lastAppliedBounds.height - next.height) >= 2
    if (changed) {
      lastAppliedBounds = next
      hudWindow.setBounds(next, false)
    }
  }

  const scheduleExpiry = () => {
    clearExpiryTimer()
    if (disposed) return
    const delay = store.nextExpiryDelayMs()
    if (delay === null) return
    expiryTimer = setTimeout(
      () => {
        expiryTimer = undefined
        if (disposed) return
        const expired = store.tick()
        for (const card of expired) {
          invokeClose(card.id)
        }
        if (expired.length > 0) {
          syncWindow(false)
        } else {
          scheduleExpiry()
        }
      },
      Math.max(16, delay),
    )
    expiryTimer.unref?.()
  }

  const syncWindow = (refreshDisplay: boolean, immediateHide = false) => {
    if (disposed) return
    scheduleExpiry()
    const cards = store.snapshot()
    if (cards.length === 0) {
      measuredStackHeight = undefined
      lastAppliedBounds = undefined
      if (hudWindow && !hudWindow.isDestroyed()) {
        if (rendererReady) {
          hudWindow.webContents.send(NOTIFICATION_HUD_STATE, buildRenderState())
        }
        if (hudWindow.isVisible()) {
          clearHideTimer()
          if (immediateHide || !rendererReady) {
            hudWindow.hide()
          } else {
            hideTimer = setTimeout(() => {
              hideTimer = undefined
              if (
                !disposed &&
                store.size === 0 &&
                hudWindow &&
                !hudWindow.isDestroyed() &&
                hudWindow.isVisible()
              ) {
                hudWindow.hide()
              }
            }, HUD_EXIT_HIDE_FALLBACK_MS)
            hideTimer.unref?.()
          }
        }
      }
      return
    }

    clearHideTimer()
    if (!hudWindow || hudWindow.isDestroyed()) return
    applyBounds(refreshDisplay)
    if (rendererReady) {
      hudWindow.webContents.send(NOTIFICATION_HUD_STATE, buildRenderState())
      if (!hudWindow.isVisible()) {
        hudWindow.showInactive()
      }
    }
  }

  const loadHudDocument = (
    targetWin: BrowserWindow,
    locale: SupportedLocale,
  ) => {
    const nonce = randomBytes(16).toString('base64')
    const html = buildNotificationHudHtml(nonce, locale)
    void targetWin
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .catch((error) => {
        if (disposed || hudWindow !== targetWin || targetWin.isDestroyed())
          return
        console.error('Failed to load Alert HUD window:', error)
        targetWin.destroy()
      })
  }

  const ensureWindow = (): BrowserWindow | undefined => {
    if (disposed) return undefined
    if (hudWindow && !hudWindow.isDestroyed()) return hudWindow

    const workArea = currentWorkArea()
    lastWorkArea = workArea
    const initialBounds = computeHudBounds(workArea, store.snapshot())
    lastAppliedBounds = initialBounds

    const win = new BrowserWindow({
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      webPreferences: {
        preload: path.join(options.mainDir, 'notification-hud-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    registerNotificationHudWindow(win)
    hudWindow = win
    rendererReady = false

    win.setAlwaysOnTop(true, 'floating')
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    }

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    win.webContents.on('will-attach-webview', (event) => event.preventDefault())
    win.on('closed', () => {
      if (hudWindow !== win) return
      hudWindow = undefined
      rendererReady = false
      measuredStackHeight = undefined
      lastAppliedBounds = undefined
      clearExpiryTimer()
      clearHideTimer()
      for (const card of store.clear()) {
        invokeClose(card.id)
      }
    })

    loadHudDocument(win, currentLocale)
    return win
  }

  const onAction = (event: IpcMainEvent, raw: unknown) => {
    if (
      disposed ||
      !hudWindow ||
      hudWindow.isDestroyed() ||
      event.sender !== hudWindow.webContents ||
      event.senderFrame !== hudWindow.webContents.mainFrame ||
      !raw ||
      typeof raw !== 'object'
    ) {
      return
    }
    const action = raw as {
      type?: unknown
      id?: unknown
      hovered?: unknown
      height?: unknown
    }
    switch (action.type) {
      case 'ready': {
        rendererReady = true
        syncWindow(false)
        break
      }
      case 'resize': {
        if (
          typeof action.height === 'number' &&
          Number.isFinite(action.height) &&
          action.height >= 0 &&
          action.height <= 4000
        ) {
          if (action.height === 0 && store.size === 0) {
            clearHideTimer()
            if (hudWindow.isVisible()) hudWindow.hide()
            break
          }
          measuredStackHeight = action.height > 0 ? action.height : undefined
          applyBounds(false)
        }
        break
      }
      case 'hover': {
        if (
          typeof action.id === 'string' &&
          typeof action.hovered === 'boolean'
        ) {
          if (store.setHovered(action.id, action.hovered)) {
            scheduleExpiry()
          }
        }
        break
      }
      case 'dismiss': {
        if (typeof action.id === 'string') {
          const removed = store.dismiss(action.id)
          if (removed) {
            syncWindow(false)
            invokeClose(removed.id)
          }
        }
        break
      }
      case 'click': {
        if (typeof action.id === 'string') {
          const removed = store.dismiss(action.id)
          if (removed) {
            const handlers = handlersById.get(removed.id)
            handlersById.delete(removed.id)
            syncWindow(false)
            try {
              handlers?.onClick()
            } catch (error) {
              console.error('Alert HUD click handler failed:', error)
            }
          }
        }
        break
      }
    }
  }

  ipcMain.on(NOTIFICATION_HUD_ACTION, onAction)

  const presentHud = (
    input: NotificationHudPushInput,
    handlers: DesktopAlertHandlers,
  ): (() => void) | undefined => {
    if (disposed || shouldSuppressNotifications(options.env)) return undefined
    const wasEmpty = store.size === 0
    let win: BrowserWindow | undefined
    try {
      win = ensureWindow()
    } catch (error) {
      console.error('Failed to create Alert HUD window:', error)
      return undefined
    }
    if (!win) return undefined

    const { card, evicted } = store.push({
      ...input,
      stateLabel:
        input.stateLabel ?? defaultHudStateLabel(input.state, currentLocale),
    })
    handlersById.set(card.id, handlers)
    for (const dropped of evicted) {
      invokeClose(dropped.id)
    }
    measuredStackHeight = undefined
    syncWindow(wasEmpty)

    return () => {
      const removed = store.dismiss(card.id)
      handlersById.delete(card.id)
      if (removed) syncWindow(false)
    }
  }

  const presentAlert: DesktopAlertPresenter = (input, handlers) => {
    if (disposed || shouldSuppressNotifications(options.env)) return undefined
    const style = options.getNotificationStyle()
    if (style === 'off') return undefined
    if (style === 'native') {
      return presentNativeNotification(input, handlers)
    }
    const hudCleanup = presentHud(input, handlers)
    if (hudCleanup) {
      if (!input.silent) playSubtleMacSound(activeSoundProcesses, options.env)
      return hudCleanup
    }
    return presentNativeNotification(input, handlers)
  }

  const updateTheme = (appearance?: ThemeAppearance) => {
    if (disposed) return
    if (appearance) appearanceOverride = appearance
    if (hudWindow && !hudWindow.isDestroyed() && rendererReady) {
      hudWindow.webContents.send(NOTIFICATION_HUD_STATE, buildRenderState())
    }
  }

  const updateLocale = (locale: SupportedLocale) => {
    if (disposed || locale === currentLocale) return
    currentLocale = locale
    store.relabelStates(locale)
    if (!hudWindow || hudWindow.isDestroyed()) return
    if (store.size === 0) {
      const idleWin = hudWindow
      hudWindow = undefined
      rendererReady = false
      measuredStackHeight = undefined
      lastAppliedBounds = undefined
      idleWin.destroy()
      return
    }
    rendererReady = false
    measuredStackHeight = undefined
    store.resumeAll()
    scheduleExpiry()
    loadHudDocument(hudWindow, locale)
  }

  const dismissAll = () => {
    clearExpiryTimer()
    clearHideTimer()
    const removed = store.clear()
    for (const card of removed) {
      invokeClose(card.id)
    }
    syncWindow(false, true)
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    clearExpiryTimer()
    clearHideTimer()
    for (const child of activeSoundProcesses) {
      try {
        child.kill()
      } catch {
        // Best-effort sound cleanup on quit.
      }
    }
    activeSoundProcesses.clear()
    ipcMain.removeListener(NOTIFICATION_HUD_ACTION, onAction)
    const removed = store.clear()
    for (const card of removed) {
      invokeClose(card.id)
    }
    handlersById.clear()
    const win = hudWindow
    hudWindow = undefined
    rendererReady = false
    if (win && !win.isDestroyed()) {
      win.destroy()
    }
  }

  return {
    presentAlert,
    updateTheme,
    updateLocale,
    dismissAll,
    dispose,
  }
}
