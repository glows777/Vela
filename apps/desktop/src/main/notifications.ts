import { Notification } from 'electron'
import {
  buildNotificationOptions,
  createNotificationLifecycleController,
  type DesktopNotificationController,
  type DesktopNotificationPresenter,
  type NotificationLifecycleOptions,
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
export function createDesktopNotificationController(
  options: Omit<NotificationLifecycleOptions, 'present'> & {
    present?: DesktopNotificationPresenter
  },
): DesktopNotificationController {
  return createNotificationLifecycleController({
    ...options,
    present: options.present ?? presentElectronNative,
  })
}
