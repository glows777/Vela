/**
 * Pure viewport scroll, scrollbar hit-testing, and bounded cold-mount readiness
 * helpers for `TerminalPane`.
 */

import type { Terminal } from '@xterm/xterm'
import type { TerminalProfileSnapshot } from '../../shared/terminal-profile.ts'

const OVERFLOW_THRESHOLD_PX = 4
const WRAP_BOTTOM_THRESHOLD_PX = 8
const OVERLAY_SCROLLBAR_GUARD_PX = 14
const TERMINAL_PROFILE_WAIT_MS = 250
const TERMINAL_FONTS_WAIT_MS = 200

export type NavigatorKeyboardLike = {
  getLayoutMap?: () => Promise<ReadonlyMap<string, string>>
  addEventListener?: (type: 'layoutchange', listener: () => void) => void
  removeEventListener?: (type: 'layoutchange', listener: () => void) => void
}

export function getNavigatorKeyboard(): NavigatorKeyboardLike | undefined {
  if (typeof navigator === 'undefined') return undefined
  return (navigator as Navigator & { keyboard?: NavigatorKeyboardLike })
    .keyboard
}

export function isMacPlatform(): boolean {
  return (
    typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')
  )
}

export function formatCloseReason(
  reason: Record<string, unknown> | null,
): string {
  if (!reason) return 'Disconnected'
  const text =
    typeof reason.message === 'string'
      ? reason.message
      : typeof reason.reason === 'string'
        ? reason.reason
        : ''
  return text ? `Disconnected: ${text}` : 'Disconnected'
}

export type TerminalOverflowInfo = {
  cols: number
  rows: number
  horizontal: boolean
  vertical: boolean
}

export function sameTerminalOverflow(
  a: TerminalOverflowInfo | null,
  b: TerminalOverflowInfo | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.cols === b.cols &&
    a.rows === b.rows &&
    a.horizontal === b.horizontal &&
    a.vertical === b.vertical
  )
}

export function measureTerminalViewportOverflow(
  wrap: Pick<
    HTMLElement,
    'clientWidth' | 'clientHeight' | 'scrollWidth' | 'scrollHeight'
  > | null,
  term: Pick<Terminal, 'cols' | 'rows'> | null,
  ptySize: { cols: number; rows: number } | null,
): TerminalOverflowInfo | null {
  if (!wrap || !term || wrap.clientWidth <= 0 || wrap.clientHeight <= 0) {
    return null
  }
  const horizontal = wrap.scrollWidth > wrap.clientWidth + OVERFLOW_THRESHOLD_PX
  const vertical = wrap.scrollHeight > wrap.clientHeight + OVERFLOW_THRESHOLD_PX
  if (!horizontal && !vertical) return null
  const cols = ptySize?.cols ?? term.cols
  const rows = ptySize?.rows ?? term.rows
  return cols > 0 && rows > 0 ? { cols, rows, horizontal, vertical } : null
}

export type TerminalScrollSnapshot = {
  atBottom: boolean
  viewportY: number
  wrapScrollTop: number
  wrapScrollLeft: number
  wrapAtBottom: boolean
}

export function captureTerminalScrollSnapshot(
  term: Pick<Terminal, 'buffer'> | null,
  wrap: Pick<HTMLElement, 'scrollTop' | 'scrollLeft'> | null,
  wrapAtBottom: boolean,
  fitted = false,
): TerminalScrollSnapshot {
  const active = term?.buffer.active
  const baseY = active?.baseY ?? 0
  const viewportY = active?.viewportY ?? 0
  const atBottom = viewportY >= baseY
  return {
    atBottom,
    viewportY,
    wrapScrollTop: wrap?.scrollTop ?? 0,
    wrapScrollLeft: wrap?.scrollLeft ?? 0,
    wrapAtBottom: fitted ? atBottom : wrapAtBottom,
  }
}

export function restoreTerminalScrollOnShow(options: {
  term: Pick<
    Terminal,
    'rows' | 'refresh' | 'scrollToBottom' | 'scrollToLine' | 'focus'
  > | null
  wrap: Pick<HTMLElement, 'scrollTop' | 'scrollLeft'> | null
  saved: TerminalScrollSnapshot | null
  autoFocus: boolean
  fitted: boolean
  stickWrapToBottom: { current: boolean }
  programmaticWrapScrollTop: { current: number | null }
  focusTerminal: () => void
  fitInteractive: () => void
  scheduleWrapBottomScroll: () => void
  scheduleMeasureOverflow: () => void
}): void {
  const {
    term,
    wrap,
    saved,
    autoFocus,
    fitted,
    stickWrapToBottom,
    programmaticWrapScrollTop,
    focusTerminal,
    fitInteractive,
    scheduleWrapBottomScroll,
    scheduleMeasureOverflow,
  } = options

  if (term) {
    term.refresh(0, Math.max(0, term.rows - 1))
  }

  if (fitted) {
    fitInteractive()
  }

  if (term && saved) {
    if (saved.atBottom) {
      term.scrollToBottom()
    } else {
      term.scrollToLine(saved.viewportY)
    }
  }

  if (!fitted) {
    if (wrap && saved) {
      stickWrapToBottom.current = saved.wrapAtBottom
      wrap.scrollLeft = saved.wrapScrollLeft
      if (saved.wrapAtBottom) {
        scheduleWrapBottomScroll()
      } else if (Math.abs(wrap.scrollTop - saved.wrapScrollTop) > 1) {
        programmaticWrapScrollTop.current = saved.wrapScrollTop
        wrap.scrollTop = saved.wrapScrollTop
      } else {
        programmaticWrapScrollTop.current = null
      }
    } else if (stickWrapToBottom.current) {
      scheduleWrapBottomScroll()
    }
    scheduleMeasureOverflow()
  }

  if (autoFocus) {
    focusTerminal()
  }
}

export function isViewportWrapAtBottom(metrics: {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
}): boolean {
  if (metrics.scrollHeight <= metrics.clientHeight + 2) return true
  return (
    metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop <=
    WRAP_BOTTOM_THRESHOLD_PX
  )
}

export type ViewportScrollbarMetrics = {
  rect: {
    left: number
    top: number
    width: number
    height: number
  }
  clientLeft?: number
  clientTop?: number
  clientWidth: number
  clientHeight: number
  scrollWidth: number
  scrollHeight: number
}

/**
 * Returns true when a pointer hit lands on either a classic or macOS overlay
 * vertical/horizontal scrollbar track of the unfocused terminal scroll wrapper.
 */
export function isPointerOnViewportScrollbar(
  metrics: ViewportScrollbarMetrics,
  clientX: number,
  clientY: number,
): boolean {
  const clientLeft = metrics.clientLeft ?? 0
  const clientTop = metrics.clientTop ?? 0
  const innerRight = metrics.rect.left + clientLeft + metrics.clientWidth
  const innerBottom = metrics.rect.top + clientTop + metrics.clientHeight

  // Classic / always-visible scrollbar gutter outside client box.
  if (clientX >= innerRight || clientY >= innerBottom) {
    return true
  }

  // macOS overlay scrollbar gutter when overflowing without reducing client size.
  const hasClassicVertical =
    metrics.rect.width - clientLeft - metrics.clientWidth >= 2
  const hasClassicHorizontal =
    metrics.rect.height - clientTop - metrics.clientHeight >= 2
  const verticalOverlay =
    !hasClassicVertical &&
    metrics.scrollHeight > metrics.clientHeight + 2 &&
    clientX >= innerRight - OVERLAY_SCROLLBAR_GUARD_PX
  const horizontalOverlay =
    !hasClassicHorizontal &&
    metrics.scrollWidth > metrics.clientWidth + 2 &&
    clientY >= innerBottom - OVERLAY_SCROLLBAR_GUARD_PX
  return verticalOverlay || horizontalOverlay
}

export function isPointerOnElementScrollbar(
  wrap: HTMLElement,
  clientX: number,
  clientY: number,
): boolean {
  return isPointerOnViewportScrollbar(
    {
      rect: wrap.getBoundingClientRect(),
      clientLeft: wrap.clientLeft,
      clientTop: wrap.clientTop,
      clientWidth: wrap.clientWidth,
      clientHeight: wrap.clientHeight,
      scrollWidth: wrap.scrollWidth,
      scrollHeight: wrap.scrollHeight,
    },
    clientX,
    clientY,
  )
}

export function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): { promise: Promise<T>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  let settled = false
  let resolveOut!: (value: T) => void

  const finish = (value: T) => {
    if (settled) return
    settled = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    resolveOut(value)
  }

  const out = new Promise<T>((resolve) => {
    resolveOut = resolve
    timer = setTimeout(() => finish(fallback), timeoutMs)
  })

  void promise.then(
    (value) => finish(value),
    () => finish(fallback),
  )

  return {
    promise: out,
    cancel: () => finish(fallback),
  }
}

export function waitForTerminalAttachReady(options: {
  getSnapshot: () => TerminalProfileSnapshot | null
  loadProfile: () => Promise<TerminalProfileSnapshot | null>
  loadBundledFonts?: (
    snapshot: TerminalProfileSnapshot | null,
  ) => Promise<boolean>
  fontsReady?: Promise<unknown> | null
  fontsLoaded?: boolean
  profileTimeoutMs?: number
  fontsTimeoutMs?: number
}): {
  promise: Promise<{
    snapshot: TerminalProfileSnapshot | null
    fontsReady: boolean
    bundledFontsLoaded?: boolean
  }>
  cancel: () => void
} {
  let cancelled = false
  let cancelActive: (() => void) | null = null

  const promise = (async () => {
    let snapshot = options.getSnapshot()
    if (snapshot === null) {
      const profileRace = raceWithTimeout(
        options.loadProfile(),
        options.profileTimeoutMs ?? TERMINAL_PROFILE_WAIT_MS,
        null,
      )
      cancelActive = profileRace.cancel
      snapshot = await profileRace.promise
      cancelActive = null
      if (cancelled) return { snapshot: null, fontsReady: false }
    }

    const fontTimeout = options.fontsTimeoutMs ?? TERMINAL_FONTS_WAIT_MS
    let bundledFontsLoaded = false
    let fontsReady = Boolean(options.fontsLoaded)

    const waits: Promise<void>[] = []
    if (options.loadBundledFonts) {
      waits.push(
        options
          .loadBundledFonts(snapshot)
          .then((loaded) => {
            bundledFontsLoaded = Boolean(loaded)
          })
          .catch(() => {
            bundledFontsLoaded = false
          }),
      )
    }
    if (!fontsReady && options.fontsReady) {
      waits.push(
        options.fontsReady.then(
          () => {
            fontsReady = true
          },
          () => {
            fontsReady = false
          },
        ),
      )
    }

    if (waits.length > 0) {
      const combined = raceWithTimeout(
        Promise.all(waits).then(() => true),
        fontTimeout,
        false,
      )
      cancelActive = combined.cancel
      const completedInTime = await combined.promise
      cancelActive = null
      if (cancelled) return { snapshot, fontsReady: false }
      if (completedInTime && options.fontsReady && bundledFontsLoaded) {
        fontsReady = true
      }
    }

    return options.loadBundledFonts
      ? { snapshot, fontsReady, bundledFontsLoaded }
      : { snapshot, fontsReady }
  })()

  return {
    promise,
    cancel: () => {
      cancelled = true
      cancelActive?.()
      cancelActive = null
    },
  }
}
