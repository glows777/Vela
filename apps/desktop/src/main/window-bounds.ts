import type { WindowBounds } from '../shared/bridge.ts'

export const DEFAULT_WINDOW_BOUNDS = {
  width: 1280,
  height: 820,
} as const

export const MIN_WINDOW_WIDTH = 800
export const MIN_WINDOW_HEIGHT = 600

export type DisplayWorkArea = {
  x: number
  y: number
  width: number
  height: number
}

export type ResolvedWindowBounds = {
  width: number
  height: number
  x?: number
  y?: number
}

const MIN_VISIBLE_OVERLAP_X = 80
const MIN_VISIBLE_OVERLAP_Y = 60

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** Validates persisted window bounds as a plain finite rectangle. */
export function isValidWindowBounds(value: unknown): value is WindowBounds {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    isFiniteNumber(record.x) &&
    isFiniteNumber(record.y) &&
    isFiniteNumber(record.width) &&
    isFiniteNumber(record.height) &&
    record.width >= 200 &&
    record.height >= 200
  )
}

function overlapArea(
  bounds: WindowBounds,
  area: DisplayWorkArea,
): { overlapX: number; overlapY: number } {
  const overlapX = Math.max(
    0,
    Math.min(bounds.x + bounds.width, area.x + area.width) -
      Math.max(bounds.x, area.x),
  )
  const overlapY = Math.max(
    0,
    Math.min(bounds.y + bounds.height, area.y + area.height) -
      Math.max(bounds.y, area.y),
  )
  return { overlapX, overlapY }
}

function clampSizeToWorkArea(
  width: number,
  height: number,
  area: DisplayWorkArea | undefined,
): { width: number; height: number } {
  const roundedW = Math.round(width)
  const roundedH = Math.round(height)
  if (!area) {
    return {
      width: Math.max(MIN_WINDOW_WIDTH, roundedW),
      height: Math.max(MIN_WINDOW_HEIGHT, roundedH),
    }
  }
  const maxW = Math.max(MIN_WINDOW_WIDTH, area.width)
  const maxH = Math.max(MIN_WINDOW_HEIGHT, area.height)
  return {
    width: Math.min(Math.max(MIN_WINDOW_WIDTH, roundedW), maxW),
    height: Math.min(Math.max(MIN_WINDOW_HEIGHT, roundedH), maxH),
  }
}

/**
 * Restores persisted window bounds when they intersect a currently connected display,
 * clamping dimensions and origin so an unplugged monitor never strands the window off-screen.
 */
export function resolveWindowBounds(
  saved: WindowBounds | undefined,
  workAreas: readonly DisplayWorkArea[],
): ResolvedWindowBounds {
  const primary = workAreas[0]
  if (!saved || workAreas.length === 0) {
    return clampSizeToWorkArea(
      DEFAULT_WINDOW_BOUNDS.width,
      DEFAULT_WINDOW_BOUNDS.height,
      primary,
    )
  }

  let matched: DisplayWorkArea | undefined
  let bestOverlapArea = 0
  for (const area of workAreas) {
    const { overlapX, overlapY } = overlapArea(saved, area)
    if (
      overlapX >= MIN_VISIBLE_OVERLAP_X &&
      overlapY >= MIN_VISIBLE_OVERLAP_Y
    ) {
      const intersection = overlapX * overlapY
      if (intersection > bestOverlapArea) {
        bestOverlapArea = intersection
        matched = area
      }
    }
  }

  if (!matched) {
    return clampSizeToWorkArea(
      DEFAULT_WINDOW_BOUNDS.width,
      DEFAULT_WINDOW_BOUNDS.height,
      primary,
    )
  }

  const { width, height } = clampSizeToWorkArea(
    saved.width,
    saved.height,
    matched,
  )
  const maxX = Math.max(matched.x, matched.x + matched.width - width)
  const maxY = Math.max(matched.y, matched.y + matched.height - height)
  return {
    width,
    height,
    x: Math.min(Math.max(Math.round(saved.x), matched.x), maxX),
    y: Math.min(Math.max(Math.round(saved.y), matched.y), maxY),
  }
}

export interface HideableWindow {
  isDestroyed(): boolean
  isFullScreen(): boolean
  setFullScreen(flag: boolean): void
  hide(): void
  once(event: 'leave-full-screen', listener: () => void): unknown
  off(event: 'leave-full-screen', listener: () => void): unknown
}

/** Exits macOS native fullscreen before hiding so Cmd+W never strands a black Space. */
export function createFullscreenHideController(isMac: boolean) {
  const pending = new WeakMap<HideableWindow, () => void>()
  const cancel = (window: HideableWindow) => {
    const onLeave = pending.get(window)
    if (!onLeave) return
    pending.delete(window)
    if (!window.isDestroyed()) window.off('leave-full-screen', onLeave)
  }
  const hide = (window: HideableWindow) => {
    if (window.isDestroyed() || pending.has(window)) return
    if (!isMac || !window.isFullScreen()) {
      window.hide()
      return
    }
    const onLeave = () => {
      if (pending.get(window) !== onLeave) return
      pending.delete(window)
      if (!window.isDestroyed()) window.hide()
    }
    pending.set(window, onLeave)
    window.once('leave-full-screen', onLeave)
    window.setFullScreen(false)
  }
  return { hide, cancel }
}

/** Attaches debounced window bounds persistence while ignoring minimized/maximized/fullscreen states. */
export function attachWindowBoundsPersistence(
  window: {
    isDestroyed(): boolean
    isMinimized(): boolean
    isMaximized(): boolean
    isFullScreen(): boolean
    getBounds(): WindowBounds
    on(event: 'resize' | 'move' | 'closed', listener: () => void): unknown
  },
  onSave: (bounds: WindowBounds) => void,
): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const isNormal = () =>
    !window.isDestroyed() &&
    !window.isMinimized() &&
    !window.isMaximized() &&
    !window.isFullScreen()
  const schedule = () => {
    if (!isNormal()) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (!isNormal()) return
      try {
        onSave(window.getBounds())
      } catch (error) {
        console.error('Failed to save window bounds:', error)
      }
    }, 300)
  }
  window.on('resize', schedule)
  window.on('move', schedule)
  window.on('closed', () => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
  })
}

type SubframeNode = {
  url?: string
  parent?: SubframeNode | null
}

export function createSubframeNavigationGuard(options: {
  getMainFrame: () => SubframeNode | null | undefined
  shouldAllow: (details: {
    url: string
    isMainFrame: boolean
    isInitiatedByMainFrame: boolean
    frameUrl?: string | null
    initiatorUrl?: string | null
    parentFrameUrl?: string | null
    grandparentFrameUrl?: string | null
  }) => boolean
}) {
  return (details: {
    url: string
    isMainFrame: boolean
    initiator?: SubframeNode | null
    frame?: SubframeNode | null
    preventDefault: () => void
  }) => {
    if (details.isMainFrame) return
    const mainFrame = options.getMainFrame()
    const parentFrame = details.frame?.parent
    const parentFrameUrl =
      parentFrame && parentFrame !== mainFrame ? parentFrame.url : null
    const grandparentFrame = parentFrame?.parent
    const grandparentFrameUrl =
      grandparentFrame && grandparentFrame !== mainFrame
        ? grandparentFrame.url
        : null
    const allowed = options.shouldAllow({
      url: details.url,
      isMainFrame: details.isMainFrame,
      isInitiatedByMainFrame:
        details.initiator != null && details.initiator === mainFrame,
      frameUrl: details.frame?.url,
      initiatorUrl: details.initiator?.url,
      parentFrameUrl,
      grandparentFrameUrl,
    })
    if (!allowed) details.preventDefault()
  }
}

/** Sends `open_settings` to a main window once its webContents finishes loading. */
export function deliverOpenSettings(
  win: {
    isDestroyed(): boolean
    webContents: {
      isLoading(): boolean
      once(event: 'did-finish-load', listener: () => void): unknown
      send(channel: string, payload: unknown): void
    }
  },
  channel: string,
  section?: string,
): void {
  const send = () => {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, { type: 'open_settings', section })
    }
  }
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send)
  else send()
}

/** Shows and focuses an existing main window, or creates a new one if none exists. */
export function showOrFocusMainWindow<
  TWindow extends {
    isMinimized(): boolean
    restore(): void
    show(): void
    focus(): void
  },
>(options: {
  getExisting: () => TWindow | undefined
  create: () => TWindow
  cancelHide: (window: TWindow) => void
  onFocusApp?: () => void
}): TWindow {
  const existing = options.getExisting()
  if (existing) {
    options.cancelHide(existing)
    if (existing.isMinimized()) existing.restore()
    options.onFocusApp?.()
    existing.show()
    existing.focus()
    return existing
  }
  options.onFocusApp?.()
  return options.create()
}

/** Configures isolated Electron userData/sessionData/crashDumps/logs paths for non-release channels. */
export function configureIsolatedElectronProfile(
  electronApp: {
    commandLine: { getSwitchValue(name: string): string }
    setName(name: string): void
    setPath(
      name: 'userData' | 'sessionData' | 'crashDumps',
      value: string,
    ): void
    setAppLogsPath(path: string): void
  },
  env: { name: string; root: string; agentDir: string },
  helpers: {
    join: (...parts: string[]) => string
    isolatedPath: (root: string, candidate: string) => string
    assertPrivateFile: (filePath: string) => void
    mkdirPrivate: (dirPath: string) => void
  },
): void {
  if (env.name === 'Vela') return
  const profile = helpers.isolatedPath(
    env.root,
    electronApp.commandLine.getSwitchValue('user-data-dir') ||
      helpers.join(env.agentDir, 'electron'),
  )
  helpers.assertPrivateFile(helpers.join(profile, 'desktop-preferences.json'))
  helpers.mkdirPrivate(profile)
  electronApp.setName(env.name)
  electronApp.setPath('userData', profile)
  electronApp.setPath('sessionData', profile)
  electronApp.setPath('crashDumps', helpers.join(profile, 'Crashpad'))
  electronApp.setAppLogsPath(helpers.join(profile, 'logs'))
}

/** Wires hide-on-close, focus/visibility events, and cleanup for a Desktop main window. */
export function attachMainWindowEvents<
  TWindow extends HideableWindow & {
    isFocused(): boolean
    webContents: {
      send(channel: string, payload: unknown): void
      setZoomLevel(level: number): void
      on(event: string, listener: (...args: never[]) => void): unknown
    }
    on(event: string, listener: (...args: never[]) => void): unknown
  },
>(
  window: TWindow,
  options: {
    eventChannel: string
    isMac: boolean
    windowHider: {
      hide(w: HideableWindow): void
      cancel(w: HideableWindow): void
    }
    shouldHideOnClose: () => boolean
    getZoomLevel: () => number
    onFocus: () => void
    onShow: () => void
    onVisibilityChange: () => void
    onLastNonMacWindowClosed: () => void
    hasRemainingMainWindows: () => boolean
  },
): void {
  const notifyFocus = (focused: boolean) => {
    if (!window.isDestroyed()) {
      window.webContents.send(options.eventChannel, {
        type: 'window_focus_changed',
        focused,
      })
    }
  }
  window.on('close', (event: { preventDefault(): void }) => {
    if (options.shouldHideOnClose()) {
      event.preventDefault()
      options.windowHider.hide(window)
      return
    }
    options.windowHider.cancel(window)
  })
  window.on('focus', () => {
    notifyFocus(true)
    options.onFocus()
  })
  window.on('blur', () => notifyFocus(false))
  window.on('show', () => {
    options.windowHider.cancel(window)
    options.onVisibilityChange()
    options.onShow()
  })
  window.on('hide', () => {
    notifyFocus(false)
    options.onVisibilityChange()
  })
  window.on('closed', () => {
    options.windowHider.cancel(window)
    options.onVisibilityChange()
    if (!options.isMac && !options.hasRemainingMainWindows()) {
      options.onLastNonMacWindowClosed()
    }
  })
  window.webContents.on('dom-ready', () => {
    if (!window.isDestroyed()) {
      window.webContents.setZoomLevel(options.getZoomLevel())
      notifyFocus(window.isFocused())
    }
  })
}
