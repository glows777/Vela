/**
 * Pure input mapping, coordinate normalization, wheel scaling, modifier
 * tracking, and pointer-move coalescing for Vela Desktop Remote Screen.
 *
 * All key names and modifiers align 1:1 with `KeyParser.swift` and
 * `apps/desktop/src/shared/screen-protocol.ts`.
 */

import type {
  ScreenKeyAction,
  ScreenKeyModifier,
  ScreenViewerMessage,
} from '../../shared/screen-protocol.ts'

export type PointUnit = { x: number; y: number }

export type BoxRect = {
  left: number
  top: number
  width: number
  height: number
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0.5
  return Math.max(0, Math.min(1, value))
}

/**
 * Maps client coordinates within a letterboxed (`object-fit: contain`) stage
 * element into normalized `0..1` coordinates of the remote display or window.
 */
export function computeNormalizedPoint(
  clientX: number,
  clientY: number,
  container: BoxRect,
  mediaWidth: number,
  mediaHeight: number,
): PointUnit | null {
  if (container.width <= 0 || container.height <= 0) return null
  if (mediaWidth <= 0 || mediaHeight <= 0) {
    return {
      x: clampUnit((clientX - container.left) / container.width),
      y: clampUnit((clientY - container.top) / container.height),
    }
  }
  const scale = Math.min(
    container.width / mediaWidth,
    container.height / mediaHeight,
  )
  const renderedW = mediaWidth * scale
  const renderedH = mediaHeight * scale
  const offsetX = container.left + (container.width - renderedW) / 2
  const offsetY = container.top + (container.height - renderedH) / 2
  return {
    x: clampUnit((clientX - offsetX) / renderedW),
    y: clampUnit((clientY - offsetY) / renderedH),
  }
}

export type KeyboardEventLike = {
  code: string
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

/** Returns true when `Ctrl+Cmd+F` is pressed to toggle borderless `#000` fullscreen. */
export function isFullscreenToggleShortcut(event: KeyboardEventLike): boolean {
  return (
    event.ctrlKey &&
    event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    (event.code === 'KeyF' || event.key.toLowerCase() === 'f')
  )
}

const CODE_TO_KEY: Readonly<Record<string, string>> = {
  Enter: 'return',
  NumpadEnter: 'kp_enter',
  Tab: 'tab',
  Space: 'space',
  Backspace: 'delete',
  Delete: 'forwarddelete',
  Escape: 'escape',
  CapsLock: 'capslock',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  Help: 'help',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Numpad0: 'kp_0',
  Numpad1: 'kp_1',
  Numpad2: 'kp_2',
  Numpad3: 'kp_3',
  Numpad4: 'kp_4',
  Numpad5: 'kp_5',
  Numpad6: 'kp_6',
  Numpad7: 'kp_7',
  Numpad8: 'kp_8',
  Numpad9: 'kp_9',
  NumpadAdd: 'kp_plus',
  NumpadSubtract: 'kp_minus',
  NumpadMultiply: 'kp_multiply',
  NumpadDivide: 'kp_divide',
  NumpadDecimal: 'kp_decimal',
  NumpadEqual: 'kp_equals',
  AudioVolumeUp: 'volumeup',
  AudioVolumeDown: 'volumedown',
  AudioVolumeMute: 'volumemute',
  MediaPlayPause: 'mediaplaypause',
  MediaTrackNext: 'medianext',
  MediaTrackPrevious: 'mediaprevious',
}

const MODIFIER_CODES: Readonly<Record<string, ScreenKeyModifier>> = {
  MetaLeft: 'cmd',
  MetaRight: 'cmd',
  ControlLeft: 'ctrl',
  ControlRight: 'ctrl',
  AltLeft: 'alt',
  AltRight: 'alt',
  ShiftLeft: 'shift',
  ShiftRight: 'shift',
}

/** Returns the modifier token if `code` is itself a pure modifier key. */
export function modifierForCode(code: string): ScreenKeyModifier | null {
  return MODIFIER_CODES[code] ?? null
}

/** Extracts active protocol modifiers from a keyboard event. */
function collectEventModifiers(event: KeyboardEventLike): ScreenKeyModifier[] {
  const mods: ScreenKeyModifier[] = []
  if (event.metaKey) mods.push('cmd')
  if (event.ctrlKey) mods.push('ctrl')
  if (event.altKey) mods.push('alt')
  if (event.shiftKey) mods.push('shift')
  return mods
}

/** Maps a DOM `KeyboardEvent.code` / `.key` into a `KeyParser.swift`-compatible key name. */
function mapCodeToProtocolKey(code: string, key: string): string | null {
  if (MODIFIER_CODES[code]) return null
  const mapped = CODE_TO_KEY[code]
  if (mapped) return mapped
  if (/^Key([A-Z])$/.test(code)) {
    return code.slice(3).toLowerCase()
  }
  if (/^Digit([0-9])$/.test(code)) {
    return code.slice(5)
  }
  if (/^F([1-9]|1[0-5])$/.test(code)) {
    return code.toLowerCase()
  }
  if (key.length === 1 && key >= ' ' && key <= '~') {
    return key.toLowerCase()
  }
  return null
}

/**
 * Converts a DOM keyboard event into a `ScreenViewerMessage` (`key` or `null`
 * for pure modifier keys that are carried on chorded keystrokes).
 */
export function mapKeyboardEventToScreenMessage(
  event: KeyboardEventLike,
  action: ScreenKeyAction = 'press',
): Extract<ScreenViewerMessage, { type: 'key' }> | null {
  const protocolKey = mapCodeToProtocolKey(event.code, event.key)
  if (!protocolKey) return null
  const modifiers = collectEventModifiers(event)
  return {
    type: 'key',
    key: protocolKey,
    action,
    ...(modifiers.length > 0 ? { modifiers } : {}),
  }
}

export type WheelEventLike = {
  deltaX: number
  deltaY: number
  deltaMode: number
}

const WHEEL_LINE_PX = 28
const WHEEL_PAGE_PX = 240
const MAX_WHEEL_DELTA_PX = 400

function clampWheel(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(-MAX_WHEEL_DELTA_PX, Math.min(MAX_WHEEL_DELTA_PX, value))
}

/**
 * Normalizes a DOM `WheelEvent` (`deltaMode` pixel/line/page) into pixel deltas
 * oriented for macOS `CGEvent` scroll wheel injection (positive `dy` scrolls up).
 */
export function normalizeWheelDelta(event: WheelEventLike): {
  dx: number
  dy: number
} {
  const scale =
    event.deltaMode === 1
      ? WHEEL_LINE_PX
      : event.deltaMode === 2
        ? WHEEL_PAGE_PX
        : 1
  const dx = clampWheel(-event.deltaX * scale)
  const dy = clampWheel(-event.deltaY * scale)
  return {
    dx: Math.abs(dx) < 0.01 ? 0 : Math.round(dx * 10) / 10,
    dy: Math.abs(dy) < 0.01 ? 0 : Math.round(dy * 10) / 10,
  }
}

/**
 * Tracks currently held keys & modifiers so focus loss or disconnect always
 * releases any pressed key cleanly without leaving sticky state on the remote Mac.
 */
export class RemoteInputStateTracker {
  private readonly pressedKeys = new Map<string, ScreenKeyModifier[]>()
  private readonly heldModifiers = new Set<ScreenKeyModifier>()
  private pointerButtonDown = false
  private lastPoint: PointUnit = { x: 0.5, y: 0.5 }

  noteModifierDown(mod: ScreenKeyModifier): void {
    this.heldModifiers.add(mod)
  }

  noteModifierUp(mod: ScreenKeyModifier): void {
    this.heldModifiers.delete(mod)
  }

  noteKeyDown(key: string, modifiers: ScreenKeyModifier[]): void {
    this.pressedKeys.set(key, [...modifiers])
  }

  noteKeyUp(key: string): void {
    this.pressedKeys.delete(key)
  }

  notePointerMove(point: PointUnit): void {
    this.lastPoint = point
  }

  notePointerDown(point: PointUnit): void {
    this.lastPoint = point
    this.pointerButtonDown = true
  }

  notePointerUp(point: PointUnit): void {
    this.lastPoint = point
    this.pointerButtonDown = false
  }

  isPointerButtonDown(): boolean {
    return this.pointerButtonDown
  }

  hasHeldState(): boolean {
    return (
      this.pressedKeys.size > 0 ||
      this.heldModifiers.size > 0 ||
      this.pointerButtonDown
    )
  }

  getHeldModifiers(): ScreenKeyModifier[] {
    return [...this.heldModifiers]
  }

  /** Releases all held keys, clears modifiers, and releases any held mouse drag. */
  releaseAll(send: (message: ScreenViewerMessage) => void): void {
    for (const [key] of [...this.pressedKeys.entries()]) {
      send({ type: 'key', key, action: 'up' })
    }
    this.pressedKeys.clear()
    this.heldModifiers.clear()
    if (this.pointerButtonDown) {
      this.pointerButtonDown = false
      send({
        type: 'pointer',
        action: 'up',
        x: this.lastPoint.x,
        y: this.lastPoint.y,
      })
    }
  }
}

/**
 * Awaits local-to-remote clipboard sync (bounded so a stalled clipboard API
 * cannot block typing indefinitely) before forwarding a paste keystroke so the
 * remote Mac always pastes the freshly synced clipboard contents.
 */
export async function forwardKeyAfterClipboardSync(
  syncClipboard: () => Promise<void>,
  forwardKey: () => void,
  timeoutMs = 150,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      syncClipboard().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
  forwardKey()
}

/**
 * Latest-only pointer move coalescer: throttles pointer moves across both
 * `motion` DataChannel and WebSocket fallback so slow links never queue stale
 * moves, and cancels pending moves right before discrete click/down/up events.
 */
export class PointerMotionCoalescer {
  private seq = 0
  private pending: PointUnit | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastSentAtMs = 0

  private readonly minIntervalMs: () => number
  private readonly now: () => number
  private readonly onEmit: (
    message: Extract<ScreenViewerMessage, { type: 'pointer' }>,
  ) => void

  constructor(options: {
    minIntervalMs: () => number
    onEmit: (message: Extract<ScreenViewerMessage, { type: 'pointer' }>) => void
    now?: () => number
  }) {
    this.minIntervalMs = options.minIntervalMs
    this.onEmit = options.onEmit
    this.now = options.now ?? Date.now
  }

  enqueue(point: PointUnit): void {
    const interval = Math.max(0, this.minIntervalMs())
    const elapsed = this.now() - this.lastSentAtMs
    if (this.timer === null && elapsed >= interval) {
      this.emitPoint(point)
      return
    }
    this.pending = point
    if (this.timer === null) {
      const wait = Math.max(1, interval - elapsed)
      this.timer = setTimeout(() => {
        this.timer = null
        const next = this.pending
        this.pending = null
        if (next) this.emitPoint(next)
      }, wait)
    }
  }

  /** Drops any queued move before a discrete click/down/up executes. */
  cancelPending(): void {
    this.pending = null
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  dispose(): void {
    this.cancelPending()
  }

  private emitPoint(point: PointUnit): void {
    this.lastSentAtMs = this.now()
    this.seq = (this.seq + 1) >>> 0
    this.onEmit({
      type: 'pointer',
      action: 'move',
      x: point.x,
      y: point.y,
      seq: this.seq,
      channel: 'motion',
    })
  }
}
