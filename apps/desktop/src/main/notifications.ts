import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import { Notification } from 'electron'
import type { NotificationStyle, Session } from '../shared/bridge.ts'
import {
  buildNotificationOptions,
  createNotificationLifecycleController,
  type DesktopNotificationController,
  type DesktopNotificationPresenter,
} from './notifications-model.ts'

const presentElectronNative: DesktopNotificationPresenter = (
  input,
  { onClick, onClose },
) => {
  if (!Notification.isSupported()) return undefined
  const notification = new Notification(
    buildNotificationOptions(
      { title: input.nativeTitle, body: input.body },
      input.silent,
    ),
  )
  notification.once('close', onClose)
  notification.once('click', onClick)
  notification.show()
  return () => {
    try {
      notification.close()
    } catch {
      // Best-effort cleanup during app exit.
    }
  }
}

/** Manages desktop project alerts (floating HUD or native Notification) with clean disposal on quit. */
export function createDesktopNotificationController(options: {
  onNavigateSession: (sessionId: string, channel: string) => void
  present?: DesktopNotificationPresenter
  getStyle?: () => NotificationStyle
  getRuntime?: () => VelaRuntime | undefined
  isWindowFocused?: () => boolean
  isMuted?: () => boolean
  resolvePreview?: (
    session: Session,
    event: RuntimeEvent,
  ) => Promise<string | undefined> | string | undefined
  previewTimeoutMs?: number
  env?: Record<string, string | undefined>
}): DesktopNotificationController {
  return createNotificationLifecycleController({
    ...options,
    present: options.present ?? presentElectronNative,
  })
}
