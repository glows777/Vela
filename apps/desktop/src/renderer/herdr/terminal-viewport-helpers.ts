/**
 * Pure viewport scroll, scrollbar hit-testing, and bounded cold-mount readiness
 * helpers for `TerminalPane`.
 */

import type { Terminal } from '@xterm/xterm'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import type { TerminalProfileSnapshot } from '../../shared/terminal-profile.ts'
import { errorMessage } from '../errors.ts'
import { getLocaleState } from '../i18n.tsx'

const WRAP_BOTTOM_THRESHOLD_PX = 8
const OVERLAY_SCROLLBAR_GUARD_PX = 14
const TERMINAL_PROFILE_WAIT_MS = 250
const TERMINAL_FONTS_WAIT_MS = 200
export const PENDING_LOCAL_RESIZE_TTL_MS = 2_000
export const GA1_FOLLOW_INPUT_MS = 1_500

export type Ga1FollowState = {
  lastInputAt: number
  prevRows: string[]
}

export type PendingLocalResize = {
  key: string
  sentAt: number
}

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
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  if (!reason) return t('herdr.terminal.disconnected')
  const text =
    typeof reason.message === 'string'
      ? reason.message
      : typeof reason.reason === 'string'
        ? reason.reason
        : ''
  return text
    ? t('herdr.terminal.disconnectedReason', { reason: text })
    : t('herdr.terminal.disconnected')
}

export function formatTerminalLinkError(
  url: string,
  cause: unknown,
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  return t('herdr.terminal.couldNotOpenLink', {
    url,
    error: errorMessage(cause),
  })
}

/** Returns the inner horizontal width of the terminal scroll wrapper excluding padding. */
export function readTerminalViewportInnerWidth(
  wrap: HTMLElement | null,
): number {
  if (!wrap || wrap.clientWidth <= 0) return 0
  if (typeof window === 'undefined') return wrap.clientWidth
  const style = window.getComputedStyle(wrap)
  const padLeft = Number.parseFloat(style.paddingLeft) || 0
  const padRight = Number.parseFloat(style.paddingRight) || 0
  return Math.max(0, wrap.clientWidth - padLeft - padRight)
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
  scheduleSyncLayout: () => void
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
    scheduleSyncLayout,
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
    scheduleSyncLayout()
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

export type TerminalWrapScrollMetrics = {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
}

export type TerminalBufferCursorLike = Pick<Terminal, 'rows' | 'buffer'>

function readWrapCursorGeometry(
  wrap: TerminalWrapScrollMetrics,
  term: TerminalBufferCursorLike | null,
):
  | { kind: 'direct'; scrollTop: number }
  | {
      kind: 'rows'
      maxScrollTop: number
      totalRows: number
      rowHeight: number
      cursorY: number
      active: TerminalBufferCursorLike['buffer']['active']
    } {
  const maxScrollTop = Math.max(0, wrap.scrollHeight - wrap.clientHeight)
  if (maxScrollTop <= 0) return { kind: 'direct', scrollTop: 0 }
  if (!term || term.rows <= 0)
    return { kind: 'direct', scrollTop: maxScrollTop }
  const totalRows = term.rows
  const active = term.buffer.active
  return {
    kind: 'rows',
    maxScrollTop,
    totalRows,
    rowHeight: wrap.scrollHeight / totalRows,
    cursorY: Math.max(0, Math.min(totalRows - 1, active.cursorY)),
    active,
  }
}

/**
 * Computes the unfitted scroll wrapper's auto-follow target `scrollTop` from
 * the active xterm buffer's cursor and bottom-most non-empty row. Keeps Row 1
 * visible on fresh/cleared shells and top-cursor TUIs (e.g. `vim`), while
 * pinning bottom-anchored TUIs (`agy`, `claude`, full shells) to the bottom.
 */
export function computeTerminalWrapFollowScrollTop(
  wrap: TerminalWrapScrollMetrics,
  term: TerminalBufferCursorLike | null,
): number {
  const geom = readWrapCursorGeometry(wrap, term)
  if (geom.kind === 'direct') return geom.scrollTop
  const { maxScrollTop, totalRows, rowHeight, cursorY, active } = geom

  let lastContentRow = cursorY
  for (let row = totalRows - 1; row > cursorY; row--) {
    const line = active.getLine(active.viewportY + row)
    if (line && line.translateToString(true).length > 0) {
      lastContentRow = row
      break
    }
  }

  const activeBottomPx = (lastContentRow + 1) * rowHeight
  let target = Math.max(
    0,
    Math.min(maxScrollTop, activeBottomPx - wrap.clientHeight),
  )
  const cursorTopPx = cursorY * rowHeight
  if (cursorTopPx < target) {
    target = Math.max(0, cursorTopPx - rowHeight)
  }
  return Math.round(target)
}

/**
 * Computes the minimal unfitted `scrollTop` needed to reveal the active cursor
 * when the user types. Keeps the viewport stationary when the cursor is already
 * visible, reveals top-anchored prompts without jumping to empty bottom rows,
 * and pins bottom-anchored TUI composers (plus footer) cleanly to the bottom.
 */
export function computeTerminalWrapCursorRevealScrollTop(
  wrap: TerminalWrapScrollMetrics,
  term: TerminalBufferCursorLike | null,
): number {
  const geom = readWrapCursorGeometry(wrap, term)
  if (geom.kind === 'direct') return geom.scrollTop
  const { maxScrollTop, totalRows, rowHeight, cursorY } = geom
  if (cursorY >= totalRows - 4) return maxScrollTop

  const cursorTopPx = cursorY * rowHeight
  const cursorBottomPx = (cursorY + 1) * rowHeight
  if (cursorTopPx < wrap.scrollTop) {
    return Math.round(Math.max(0, cursorTopPx - rowHeight))
  }
  if (cursorBottomPx > wrap.scrollTop + wrap.clientHeight) {
    return Math.round(
      Math.min(maxScrollTop, cursorBottomPx + rowHeight - wrap.clientHeight),
    )
  }
  return wrap.scrollTop
}

export function isViewportWrapFollowing(
  wrap: TerminalWrapScrollMetrics,
  term: TerminalBufferCursorLike | null,
): boolean {
  if (wrap.scrollHeight <= wrap.clientHeight + 2) return true
  const target = computeTerminalWrapFollowScrollTop(wrap, term)
  return wrap.scrollTop >= target - WRAP_BOTTOM_THRESHOLD_PX
}

export function revealTerminalWrapCursor(
  wrap: HTMLElement | null,
  term: TerminalBufferCursorLike | null,
  programmaticWrapScrollTop: { current: number | null },
  stickWrapToBottom: { current: boolean },
): void {
  if (!wrap) return
  const target = computeTerminalWrapCursorRevealScrollTop(wrap, term)
  if (Math.abs(wrap.scrollTop - target) > 1) {
    programmaticWrapScrollTop.current = target
    wrap.scrollTop = target
  }
  stickWrapToBottom.current = isViewportWrapFollowing(wrap, term)
}

/** Reads visible terminal rows as trimmed strings for `ga1Follow` diffing. */
export function readTerminalVisibleRows(
  term: TerminalBufferCursorLike | null,
): string[] {
  if (!term || term.rows <= 0) return []
  const active = term.buffer.active
  const rows: string[] = []
  for (let row = 0; row < term.rows; row += 1) {
    const line = active.getLine(active.viewportY + row)
    rows.push(line ? line.translateToString(true) : '')
  }
  return rows
}

/** Returns the first and last row indices that changed between two visible frames. */
export function findChangedTerminalRows(
  prevRows: readonly string[],
  nextRows: readonly string[],
): { first: number; last: number } | null {
  const len = Math.max(prevRows.length, nextRows.length)
  let first = -1
  let last = -1
  for (let i = 0; i < len; i += 1) {
    if ((prevRows[i] ?? '') !== (nextRows[i] ?? '')) {
      if (first < 0) first = i
      last = i
    }
  }
  return first >= 0 ? { first, last } : null
}

/**
 * Minimal scroll-to-show calculation (`ga1ScrollToShow`): keeps `[topPx, bottomPx]`
 * in view without unnecessary scrolling, and top-aligns regions taller than the
 * viewport so top-anchored pickers like `/resume` stay cleanly visible.
 */
export function computeGa1ScrollToShow(
  topPx: number,
  bottomPx: number,
  scrollTop: number,
  clientHeight: number,
  maxScrollTop: number,
  marginPx: number,
): number {
  const clamp = (v: number) => Math.max(0, Math.min(maxScrollTop, v))
  if (topPx >= scrollTop && bottomPx <= scrollTop + clientHeight) {
    return scrollTop
  }
  if (bottomPx - topPx > clientHeight) {
    return Math.round(clamp(topPx - marginPx))
  }
  if (topPx < scrollTop) {
    return Math.round(clamp(topPx - marginPx))
  }
  return Math.round(clamp(bottomPx + marginPx - clientHeight))
}

/**
 * Computes `original`-mode post-keypress cursor/changed-row follow (`ga1Follow`,
 * `1500ms` window). Follows the cursor row when visible and inside/adjacent to
 * changed rows; otherwise follows the changed row band so top-anchored TUI
 * pickers like `/resume` stay visible instead of snapping to the bottom.
 */
export function computeGa1FollowScrollTop(options: {
  wrap: TerminalWrapScrollMetrics
  term: TerminalBufferCursorLike | null
  prevRows: readonly string[]
  nextRows: readonly string[]
  cursorVisible: boolean
  lastInputAtMs: number
  nowMs: number
}):
  | { handled: false }
  | { handled: true; scrollTop: number; pinnedAtBottom: boolean } {
  const {
    wrap,
    term,
    prevRows,
    nextRows,
    cursorVisible,
    lastInputAtMs,
    nowMs,
  } = options
  if (lastInputAtMs <= 0 || nowMs - lastInputAtMs > GA1_FOLLOW_INPUT_MS) {
    return { handled: false }
  }
  const maxScrollTop = Math.max(0, wrap.scrollHeight - wrap.clientHeight)
  if (maxScrollTop <= 2 || !term || term.rows <= 0) {
    return { handled: false }
  }
  const rowHeight = wrap.scrollHeight / term.rows
  const margin = rowHeight
  const cursorY = Math.max(
    0,
    Math.min(term.rows - 1, term.buffer.active.cursorY),
  )
  const changed = findChangedTerminalRows(prevRows, nextRows)

  let bandTop: number
  let bandBottom: number
  if (!changed) {
    if (!cursorVisible) return { handled: false }
    bandTop = cursorY * rowHeight
    bandBottom = (cursorY + 1) * rowHeight
  } else if (
    cursorVisible &&
    cursorY >= changed.first - 1 &&
    cursorY <= changed.last + 1
  ) {
    bandTop = cursorY * rowHeight
    bandBottom = (cursorY + 1) * rowHeight
  } else {
    bandTop = changed.first * rowHeight
    bandBottom = (changed.last + 1) * rowHeight
  }

  const scrollTop = computeGa1ScrollToShow(
    bandTop,
    bandBottom,
    wrap.scrollTop,
    wrap.clientHeight,
    maxScrollTop,
    margin,
  )
  const pinnedAtBottom = isViewportWrapAtBottom({
    scrollTop,
    clientHeight: wrap.clientHeight,
    scrollHeight: wrap.scrollHeight,
  })
  return { handled: true, scrollTop, pinnedAtBottom }
}

/** Detects whether xterm's hardware cursor (`DECTCEM`) is currently visible. */
export function isTerminalCursorVisible(term: Terminal | null): boolean {
  if (!term) return false
  const coreHidden = (
    term as unknown as {
      _core?: { coreService?: { isCursorHidden?: boolean } }
    }
  )._core?.coreService?.isCursorHidden
  if (typeof coreHidden === 'boolean') return !coreHidden
  return Boolean(term.element?.querySelector('.xterm-cursor'))
}

/**
 * Applies `ga1Follow` after an xterm `data` write completes in `original` mode.
 * Returns `true` when `ga1Follow` handled viewport scrolling for this frame.
 */
export function applyGa1FollowOnWrite(options: {
  wrap: HTMLElement | null
  term: Terminal
  ga1State: Ga1FollowState
  programmaticWrapScrollTop: { current: number | null }
  stickWrapToBottom: { current: boolean }
  cancelWrapBottomScroll: () => void
  nowMs?: number
}): boolean {
  const {
    wrap,
    term,
    ga1State,
    programmaticWrapScrollTop,
    stickWrapToBottom,
    cancelWrapBottomScroll,
    nowMs = Date.now(),
  } = options
  const prevRows = ga1State.prevRows
  const nextRows = readTerminalVisibleRows(term)
  ga1State.prevRows = nextRows
  if (!wrap) return false
  const result = computeGa1FollowScrollTop({
    wrap,
    term,
    prevRows,
    nextRows,
    cursorVisible: isTerminalCursorVisible(term),
    lastInputAtMs: ga1State.lastInputAt,
    nowMs,
  })
  if (!result.handled) return false
  cancelWrapBottomScroll()
  if (Math.abs(wrap.scrollTop - result.scrollTop) > 1) {
    programmaticWrapScrollTop.current = result.scrollTop
    wrap.scrollTop = result.scrollTop
  }
  stickWrapToBottom.current = result.pinnedAtBottom
  return true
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
