/**
 * Codex / TUI light-theme dark-panel rescue (`hdtLightPanel`):
 * On light terminal themes, TUIs like Codex emit dark-neutral truecolor RGB
 * prompt/diff panels assuming a dark terminal background. This module rescues
 * dark-neutral RGB panel backgrounds paired with default or dimmed mid-grey
 * foreground text into a subtle light-surface tint (`mix(bg, fg, 0.06)`),
 * while preserving deliberate colored/inverted badges and genuinely dark
 * full-screen TUIs (`>= 70%` dark-painted visible rows).
 */

import type { Terminal } from '@xterm/xterm'
import { mixHexColors, type ResolvedTerminalSurface } from './terminal-theme.ts'

const DARK_PANEL_MAX_CHANNEL = 96
const NEUTRAL_SPREAD_MAX = 24
const DIM_FG_MIN_CHANNEL = 96
const DIM_FG_MAX_CHANNEL = 176
const FULL_DARK_CANVAS_ROW_RATIO = 0.7
const DARK_ROW_CELL_RATIO = 0.5

export type LightPanelCellLike = {
  getWidth(): number
  getChars(): string
  isInverse(): number | boolean
  isBgRGB(): boolean
  isBgPalette(): boolean
  getBgColor(): number
  isFgDefault(): boolean
  isFgRGB(): boolean
  getFgColor(): number
}

type LightPanelBufferLineLike = {
  length: number
  getCell(x: number, cell?: unknown): LightPanelCellLike | undefined
}

export type LightPanelTerminalLike = {
  rows: number
  cols: number
  buffer: {
    active: {
      viewportY: number
      getLine(y: number): LightPanelBufferLineLike | undefined
    }
  }
}

/** Returns true for dark neutral RGB channels (`max <= 96` and `max - min <= 24`). */
export function isDarkNeutralPanelRgb(
  r: number,
  g: number,
  b: number,
): boolean {
  const hi = Math.max(r, g, b)
  const lo = Math.min(r, g, b)
  return hi <= DARK_PANEL_MAX_CHANNEL && hi - lo <= NEUTRAL_SPREAD_MAX
}

/**
 * Parses a rendered inline CSS `background-color` (`#rgb`, `#rrggbb`, `rgb(...)`,
 * or `rgba(...)`) and returns true only when it is an opaque/semi-opaque
 * dark-neutral RGB panel color. Prevents overwriting selection or Find overlays.
 */
export function isDarkNeutralCssColor(cssColor: string): boolean {
  const trimmed = cssColor.trim()
  if (!trimmed) return false
  const hex6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(trimmed)
  if (hex6) {
    return isDarkNeutralPanelRgb(
      Number.parseInt(hex6[1]!, 16),
      Number.parseInt(hex6[2]!, 16),
      Number.parseInt(hex6[3]!, 16),
    )
  }
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(trimmed)
  if (hex3) {
    return isDarkNeutralPanelRgb(
      Number.parseInt(hex3[1]! + hex3[1]!, 16),
      Number.parseInt(hex3[2]! + hex3[2]!, 16),
      Number.parseInt(hex3[3]! + hex3[3]!, 16),
    )
  }
  const rgb =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(
      trimmed,
    )
  if (!rgb) return false
  if (rgb[4] !== undefined && Number(rgb[4]) < 0.5) return false
  return isDarkNeutralPanelRgb(
    Math.min(255, Number(rgb[1])),
    Math.min(255, Number(rgb[2])),
    Math.min(255, Number(rgb[3])),
  )
}

/**
 * Guards rendered DOM span rescue against clobbering xterm cursors, search/Find
 * decorations (`xterm-decoration-top`), or text selection highlights whose
 * rendered `backgroundColor` is no longer the underlying dark-neutral RGB panel.
 */
export function shouldRescueRenderedLightPanelSpan(
  cell: LightPanelCellLike | undefined,
  renderedBgColor: string,
  classList: { contains(token: string): boolean },
): boolean {
  if (!cell) return false
  if (
    classList.contains('xterm-cursor') ||
    classList.contains('xterm-decoration-top')
  ) {
    return false
  }
  if (!renderedBgColor || !isDarkNeutralCssColor(renderedBgColor)) return false
  return shouldRescueLightPanelCell(cell)
}

/** Returns true for neutral mid-grey dimmed placeholder RGB foregrounds (e.g. `/btw`). */
export function isDimMidGreyRgb(r: number, g: number, b: number): boolean {
  const hi = Math.max(r, g, b)
  const lo = Math.min(r, g, b)
  return (
    hi - lo <= NEUTRAL_SPREAD_MAX &&
    hi >= DIM_FG_MIN_CHANNEL &&
    hi <= DIM_FG_MAX_CHANNEL
  )
}

/** Derives the rescued light panel surface color (`mix(bg, fg, 0.06)`). */
export function deriveLightPanelBackground(
  backgroundHex: string,
  foregroundHex: string,
): string {
  return mixHexColors(backgroundHex, foregroundHex, 0.06)
}

/**
 * Returns true when an xterm buffer cell is a dark-neutral RGB panel cell on a
 * light theme that should be rescued to `lightPanelBackground`.
 * Deliberate badges with explicit colored/white foreground or inverse video
 * are left untouched.
 */
export function shouldRescueLightPanelCell(cell: LightPanelCellLike): boolean {
  if (cell.isInverse() || !cell.isBgRGB()) return false
  const bg = cell.getBgColor()
  const br = (bg >> 16) & 0xff
  const bgG = (bg >> 8) & 0xff
  const bb = bg & 0xff
  if (!isDarkNeutralPanelRgb(br, bgG, bb)) return false
  if (cell.isFgDefault()) return true
  if (cell.isFgRGB()) {
    const fg = cell.getFgColor()
    const fr = (fg >> 16) & 0xff
    const fgG = (fg >> 8) & 0xff
    const fb = fg & 0xff
    return isDimMidGreyRgb(fr, fgG, fb)
  }
  return false
}

function isDarkPaintedCell(cell: LightPanelCellLike): boolean {
  if (cell.isBgRGB()) {
    const bg = cell.getBgColor()
    const r = (bg >> 16) & 0xff
    const g = (bg >> 8) & 0xff
    const b = bg & 0xff
    return Math.max(r, g, b) <= DARK_PANEL_MAX_CHANNEL
  }
  if (cell.isBgPalette()) {
    const idx = cell.getBgColor()
    return idx === 0 || idx === 8 || (idx >= 232 && idx <= 239)
  }
  return false
}

/**
 * Returns true when `>= 70%` of visible terminal rows are predominantly painted
 * dark, indicating a full-screen dark TUI (e.g. dark `vim`, OpenCode) whose
 * own canvas should NOT be altered on a light theme.
 */
export function isDarkFullCanvasBuffer(term: LightPanelTerminalLike): boolean {
  const rows = term.rows
  const cols = term.cols
  if (rows <= 0 || cols <= 0) return false
  const active = term.buffer.active
  let darkRows = 0
  for (let row = 0; row < rows; row += 1) {
    const line = active.getLine(active.viewportY + row)
    if (!line) continue
    let darkCols = 0
    let measuredCols = 0
    const limit = Math.min(cols, line.length)
    for (let col = 0; col < limit; col += 1) {
      const cell = line.getCell(col)
      if (!cell) continue
      const width = cell.getWidth()
      if (width === 0) continue
      measuredCols += width
      if (isDarkPaintedCell(cell)) darkCols += width
    }
    if (
      measuredCols > 0 &&
      darkCols / measuredCols >= DARK_ROW_CELL_RATIO &&
      darkCols >= Math.min(4, cols)
    ) {
      darkRows += 1
    }
  }
  return darkRows / rows >= FULL_DARK_CANVAS_ROW_RATIO
}

function advanceColForText(
  line: LightPanelBufferLineLike,
  startCol: number,
  text: string,
): number {
  if (!text) return startCol
  let col = startCol
  let consumed = 0
  const len = text.length
  while (consumed < len && col < line.length) {
    const cell = line.getCell(col)
    if (!cell) {
      col += 1
      consumed += 1
      continue
    }
    const width = cell.getWidth()
    if (width === 0) {
      col += 1
      continue
    }
    const chars = cell.getChars()
    const step = chars.length > 0 ? chars.length : 1
    consumed += step
    col += Math.max(1, width)
  }
  return col
}

const darkCanvasStateByTerm = new WeakMap<
  Terminal,
  { darkFullCanvas: boolean; refreshing: boolean }
>()

/**
 * Applies `hdtLightPanel` rescue to rendered xterm DOM rows `[startRow, endRow]`
 * whenever the terminal uses a light surface and is not displaying a full-screen
 * dark TUI.
 */
export function applyLightPanelRescueToTerminal(
  term: Terminal,
  surface: ResolvedTerminalSurface,
  startRow: number,
  endRow: number,
): void {
  if (!surface.isLight) return
  const rowsRoot = term.element?.querySelector<HTMLElement>('.xterm-rows')
  if (!rowsRoot) return

  let tracker = darkCanvasStateByTerm.get(term)
  if (!tracker) {
    tracker = { darkFullCanvas: false, refreshing: false }
    darkCanvasStateByTerm.set(term, tracker)
  }

  const isDarkCanvas = isDarkFullCanvasBuffer(term)
  if (isDarkCanvas !== tracker.darkFullCanvas && !tracker.refreshing) {
    tracker.darkFullCanvas = isDarkCanvas
    tracker.refreshing = true
    try {
      term.refresh(0, Math.max(0, term.rows - 1))
    } finally {
      tracker.refreshing = false
    }
    return
  }
  if (isDarkCanvas) return

  const active = term.buffer.active
  const from = Math.max(0, startRow)
  const to = Math.min(term.rows - 1, endRow)
  const panelBg = surface.lightPanelBackground
  const mutedFg = surface.mutedForeground

  for (let row = from; row <= to; row += 1) {
    const rowEl = rowsRoot.children[row]
    if (!(rowEl instanceof HTMLElement)) continue
    const line = active.getLine(active.viewportY + row)
    if (!line) continue

    let col = 0
    for (const node of Array.from(rowEl.childNodes)) {
      const text = node.textContent ?? ''
      const nodeStartCol = col
      col = advanceColForText(line, col, text)

      if (!(node instanceof HTMLSpanElement)) continue
      const cell = line.getCell(nodeStartCol)
      if (
        !shouldRescueRenderedLightPanelSpan(
          cell,
          node.style.backgroundColor,
          node.classList,
        )
      ) {
        continue
      }

      node.style.backgroundColor = panelBg
      if (cell!.isFgDefault()) {
        node.style.color = ''
      } else if (cell!.isFgRGB()) {
        node.style.color = mutedFg
      }
      node.dataset.velaLightPanelRescued = 'true'
    }
  }
}
