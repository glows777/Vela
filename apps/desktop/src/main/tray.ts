import { Menu, type NativeImage, nativeImage, Tray } from 'electron'
import type { TraySnapshot, TrayStatus } from '../shared/bridge.ts'
import { DEFAULT_LOCALE, type SupportedLocale } from '../shared/i18n/index.ts'
import { buildTrayMenuEntries, formatTrayStatusText } from './tray-model.ts'

export interface DesktopTrayController {
  update(snapshot: TraySnapshot): void
  refreshMenu(): void
  dispose(): void
}

const ICON_LOGICAL_SIZE = 18
const ICON_SCALE = 2
const ICON_PIXEL_SIZE = ICON_LOGICAL_SIZE * ICON_SCALE

function createTemplateTrayIcon(status: TrayStatus): NativeImage {
  const size = ICON_PIXEL_SIZE
  const buf = Buffer.alloc(size * size * 4, 0)

  const setPixel = (x: number, y: number, alpha: number) => {
    const px = Math.round(x)
    const py = Math.round(y)
    if (px < 0 || py < 0 || px >= size || py >= size) return
    const offset = (py * size + px) * 4
    const nextAlpha = Math.max(buf[offset + 3] ?? 0, Math.round(alpha * 255))
    buf[offset] = 0
    buf[offset + 1] = 0
    buf[offset + 2] = 0
    buf[offset + 3] = nextAlpha
  }

  const drawDisc = (cx: number, cy: number, radius: number) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy)
        if (dist <= radius + 0.6) {
          const alpha = Math.max(0, Math.min(1, radius + 0.6 - dist))
          setPixel(x, y, alpha)
        }
      }
    }
  }

  const drawRing = (cx: number, cy: number, outerR: number, innerR: number) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy)
        if (dist <= outerR + 0.6 && dist >= innerR - 0.6) {
          const outerA = Math.max(0, Math.min(1, outerR + 0.6 - dist))
          const innerA = Math.max(0, Math.min(1, dist - (innerR - 0.6)))
          setPixel(x, y, Math.min(outerA, innerA))
        }
      }
    }
  }

  const center = size / 2
  drawRing(center, center, 13.5, 9.5)

  if (status === 'running') {
    drawDisc(center, center, 4.5)
  } else if (status === 'waiting') {
    drawDisc(center, center, 4.5)
    drawDisc(size - 6, 6, 4.2)
  } else if (status === 'error') {
    // Vertical bar + dot inside the ring to distinguish attention-needed state cleanly in monochrome.
    for (let y = 11; y <= 19; y++) {
      for (let x = 16; x <= 19; x++) {
        setPixel(x, y, 1)
      }
    }
    drawDisc(center, 23.5, 2.2)
  }

  const image = nativeImage.createFromBitmap(buf, {
    width: size,
    height: size,
    scaleFactor: ICON_SCALE,
  })
  if (process.platform === 'darwin') {
    image.setTemplateImage(true)
  }
  return image
}

/** Creates and manages the single macOS/desktop menu bar Tray icon and native menu. */
export function createDesktopTray(options: {
  initialSnapshot: TraySnapshot
  isWindowVisible: () => boolean
  getLocale?: () => SupportedLocale
  onShowOrHideWindow: () => void
  onNavigateSession: (sessionId: string, channel: string) => void
  onToggleLark: (nextEnabled: boolean) => void
  onQuit: () => void
}): DesktopTrayController {
  const icons = new Map<TrayStatus, NativeImage>([
    ['idle', createTemplateTrayIcon('idle')],
    ['running', createTemplateTrayIcon('running')],
    ['waiting', createTemplateTrayIcon('waiting')],
    ['error', createTemplateTrayIcon('error')],
  ])

  let currentSnapshot = options.initialSnapshot
  let currentStatus: TrayStatus = currentSnapshot.status
  let disposed = false

  const tray = new Tray(icons.get(currentStatus)!)

  const applyMenu = () => {
    if (disposed || tray.isDestroyed()) return
    const locale = options.getLocale?.() ?? DEFAULT_LOCALE
    const descriptors = buildTrayMenuEntries(
      currentSnapshot,
      options.isWindowVisible(),
      locale,
    )
    const mapEntry = (
      entry: ReturnType<typeof buildTrayMenuEntries>[number],
    ): Electron.MenuItemConstructorOptions => {
      switch (entry.type) {
        case 'separator':
          return { type: 'separator' }
        case 'header':
          return { label: entry.label, enabled: false }
        case 'waiting':
          return {
            label: entry.label,
            click: () =>
              options.onNavigateSession(entry.sessionId, entry.channel),
          }
        case 'toggle_lark':
          return {
            label: entry.label,
            type: 'checkbox',
            checked: entry.checked,
            enabled: entry.enabled,
            click: () => options.onToggleLark(!currentSnapshot.larkEnabled),
          }
        case 'toggle_window':
          return {
            label: entry.label,
            click: () => options.onShowOrHideWindow(),
          }
        case 'quit':
          return {
            label: entry.label,
            click: () => options.onQuit(),
          }
      }
    }
    const template = descriptors.map(mapEntry)
    tray.setToolTip(formatTrayStatusText(currentSnapshot, locale))
    tray.setContextMenu(Menu.buildFromTemplate(template))
  }

  tray.on('click', () => {
    if (process.platform !== 'darwin') {
      options.onShowOrHideWindow()
    }
  })

  applyMenu()

  return {
    update(snapshot: TraySnapshot) {
      if (disposed || tray.isDestroyed()) return
      currentSnapshot = snapshot
      if (snapshot.status !== currentStatus) {
        currentStatus = snapshot.status
        const icon = icons.get(currentStatus)
        if (icon) tray.setImage(icon)
      }
      applyMenu()
    },
    refreshMenu() {
      applyMenu()
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (!tray.isDestroyed()) {
        tray.destroy()
      }
    },
  }
}
