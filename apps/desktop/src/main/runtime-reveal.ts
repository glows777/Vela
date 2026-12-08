import { BrowserWindow } from 'electron'
import type { Event } from '../shared/bridge.ts'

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
        const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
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
