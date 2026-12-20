import { BrowserWindow, type WebContents } from 'electron'
import type { Event } from '../shared/bridge.ts'
import {
  filterMainWindows,
  isNotificationHudWindow,
} from './notification-hud-model.ts'

/** True when an IPC event originates from the main frame of a live non-HUD Vela window. */
export function isAuthorizedMainWindowEvent(event: {
  sender: WebContents
  senderFrame: WebContents['mainFrame'] | null
}): boolean {
  const win = BrowserWindow.fromWebContents(event.sender)
  return (
    Boolean(win && !win.isDestroyed() && !isNotificationHudWindow(win)) &&
    event.senderFrame === event.sender.mainFrame
  )
}

type RevealOptions = {
  onShowWindow?: () => BrowserWindow | undefined
}

/**
 * Reveals the app window and posts one desktop event to it, or navigates to a session.
 *
 * Extracted from `host.ts` so the host stays inside the 800-line quality ratchet.
 */
export function createDesktopReveal(params: {
  isDisposed: () => boolean
  publish: (event: Event) => void
  refreshTray: () => void
  options?: RevealOptions
}) {
  const { isDisposed, publish, refreshTray, options } = params

  const revealAndPublish = (postEvent?: Event) => {
    if (isDisposed()) return
    const targetWindow =
      options?.onShowWindow?.() ??
      (() => {
        const win = filterMainWindows(BrowserWindow.getAllWindows())[0]
        if (!win) return undefined
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
        return win
      })()
    refreshTray()
    if (!postEvent) return
    if (targetWindow?.webContents.isLoadingMainFrame()) {
      targetWindow.webContents.once('did-finish-load', () => {
        publish(postEvent)
      })
      return
    }
    publish(postEvent)
  }

  const revealAndNavigate = (sessionId?: string, channel?: string) => {
    revealAndPublish(
      sessionId
        ? {
            type: 'navigate_session',
            sessionId,
            ...(channel ? { channel } : {}),
          }
        : undefined,
    )
  }

  return { revealAndPublish, revealAndNavigate }
}
