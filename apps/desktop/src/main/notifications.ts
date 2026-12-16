import type { RuntimeEvent } from '@glows777/vela'
import { Notification } from 'electron'
import type { Session } from '../shared/bridge.ts'
import {
  buildNotificationOptions,
  resolveNotificationPayload,
  shouldSuppressNotifications,
} from './notifications-model.ts'

export interface DesktopNotificationController {
  notifyRuntimeEvent(input: {
    event: RuntimeEvent
    session: Session
    windowFocused: boolean
    replayed?: boolean
  }): void
  dispose(): void
}

/** Manages background macOS Notification instances and ensures clean disposal on quit. */
export function createDesktopNotificationController(options: {
  onNavigateSession: (sessionId: string, channel: string) => void
  isMuted?: () => boolean
  env?: Record<string, string | undefined>
}): DesktopNotificationController {
  const active = new Set<Notification>()
  let disposed = false

  return {
    notifyRuntimeEvent({ event, session, windowFocused, replayed }) {
      if (disposed) return
      const payload = resolveNotificationPayload({
        event,
        session,
        windowFocused,
        suppressed:
          replayed === true || shouldSuppressNotifications(options.env),
      })
      if (!payload || !Notification.isSupported()) return

      const notification = new Notification(
        buildNotificationOptions(payload, options.isMuted?.() === true),
      )
      active.add(notification)
      notification.once('close', () => {
        active.delete(notification)
      })
      notification.once('click', () => {
        active.delete(notification)
        options.onNavigateSession(payload.sessionId, payload.channel)
      })
      notification.show()
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const item of active) {
        try {
          item.close()
        } catch {
          // Best-effort cleanup during app exit.
        }
      }
      active.clear()
    },
  }
}
