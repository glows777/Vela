/**
 * Terminal screen write-safety checks for Herdr model/effort/mode switching:
 * open modal/approval detection, anchored Claude `Switch model?` dialog matching,
 * Pi interactive selector detection, ANSI dim-placeholder analysis, and full-viewport
 * composer draft / anchor verification.
 */

import type { HerdrModelVia } from '../../shared/herdr.ts'
import {
  AGY_EFFORT_TOKEN_RE,
  AGY_PROMPT_RE,
  CLAUDE_PROMPT_RE,
  CODEX_PROMPT_RE,
  DIVIDER_RE,
  findComposerBounds,
  MODAL_CONFIRM_RE,
  MODAL_FOOTER_LINE_RE,
  MODAL_OVERLAY_HINT_RE,
  NUMBERED_OPTION_RE,
  PROMPT_QUESTION_RE,
  splitCleanLines,
  splitRawLines,
  stripAnsi,
  VELA_SET_EFFORT_LINE_RE,
  VELA_SET_MODEL_LINE_RE,
  VELA_UNSUPPORTED_EFFORT_RE,
} from './model-screen.ts'

const CLAUDE_SWITCH_HEADING_RE = /\bSwitch model\?/i
const CLAUDE_SWITCH_YES_RE =
  /^\s*([❯›>▸•])?\s*1\.\s+Yes,\s+switch\s+to\s+(.+?)\s*$/i
const CLAUDE_SWITCH_NO_RE =
  /^\s*([❯›>▸•])?\s*2\.\s+No,\s+(?:go\s+back|keep|cancel)/i

const PI_SELECTOR_NAV_RE =
  /(?:↑↓\s*(?:to\s+)?navigate|↑\/↓\s*(?:to\s+)?navigate|select\s+(?:a\s+)?model|search\s+models|filter\s+models|type\s+to\s+(?:filter|search))/i
const PI_SELECTOR_HINT_RE = /\besc\b.*(?:cancel|close|back)|enter\b.*select/i
const VELA_SEARCH_SELECT_RE = /^\s*(?:>\s*)?Search:\s*/m

const CLAUDE_PLACEHOLDER_RE =
  /^(?:Try\s+".*"|Ask\s+anything\.\.\.|Type\s+a\s+message\.\.\.)$/i
const AGY_PLACEHOLDER_RE =
  /^(?:Ask\s+anything|Type\s+(?:a\s+|your\s+)?message|Describe\s+a\s+task|Message\s+Antigravity|Press\s+\/|What\s+would\s+you\s+like\s+to|shift\+tab\s+to\s+(?:cycle|switch)|(?:plan|auto|accept[\s-]edits|best[\s-]of[\s-]n)\s+mode\s*[:—–-])/i
const CODEX_PLACEHOLDER_RE =
  /^(?:Ask\s+Codex|Explain\s+this\s+codebase|Improve\s+documentation\s+in\s+@|Find\s+and\s+fix\s+a\s+bug\s+in\s+@|Summarize\s+recent\s+commits|Write\s+tests\s+for\s+@|Implement\s+\{feature\})/i
const PI_PLACEHOLDER_RE = /^(?:Type\s+a\s+message|Ask\s+anything)/i

const TRAILING_BOX_BORDER_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip optional ANSI-styled trailing vertical box border
  /(?:\s|\x1b\[[0-9;]*m)*[│┃](?:\s|\x1b\[[0-9;]*m)*$/
const SGR_AT_START_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: parse SGR style sequence for dim placeholder detection
  /^\x1b\[([0-9;]*)m/
const OTHER_ANSI_AT_START_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: skip non-SGR ECMA-48 ANSI/CAN sequences while scanning visible text
  /^(?:\x18|\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]))/
const SYNC_UPDATE_START = '\x1b[?2026h'

export type ClaudeSwitchConfirmDialog = {
  confirmLabel: string
  yesSelected: boolean
  noSelected: boolean
}

type SgrDimState = {
  faint: boolean
  mutedFg: boolean
}

function isDimState(state: SgrDimState): boolean {
  return state.faint || state.mutedFg
}

function applySgrCodes(
  codes: readonly number[],
  current: SgrDimState,
): SgrDimState {
  let faint = current.faint
  let mutedFg = current.mutedFg
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!
    if (code === 0) {
      faint = false
      mutedFg = false
    } else if (code === 2) {
      faint = true
    } else if (code === 22) {
      faint = false
    } else if (code === 90) {
      mutedFg = true
    } else if (
      code === 39 ||
      (code >= 30 && code <= 37) ||
      (code >= 91 && code <= 97)
    ) {
      mutedFg = false
    } else if (code === 38 || code === 48 || code === 58) {
      if (codes[i + 1] === 5 && codes[i + 2] !== undefined) {
        if (code === 38) {
          const idx = codes[i + 2]!
          mutedFg = idx === 8 || (idx >= 238 && idx <= 250)
        }
        i += 2
      } else if (codes[i + 1] === 2 && codes[i + 4] !== undefined) {
        if (code === 38) {
          const r = codes[i + 2]!
          const g = codes[i + 3]!
          const b = codes[i + 4]!
          mutedFg =
            Math.abs(r - g) <= 10 &&
            Math.abs(g - b) <= 10 &&
            r >= 80 &&
            r <= 185
        }
        i += 4
      }
    }
  }
  return { faint, mutedFg }
}

/**
 * Isolate the initial row-by-row ANSI screen snapshot from a `herdr-core`
 * `terminal.attach({ observe: true, history: 0 })` stream by stripping any
 * subsequent synchronized-update live frames (`CSI ? 2026 h`).
 */
export function extractAttachFirstPaint(rawAttach: string): string {
  const firstNewline = rawAttach.indexOf('\n')
  if (firstNewline < 0) return rawAttach
  const syncIdx = rawAttach.indexOf(SYNC_UPDATE_START, firstNewline)
  return syncIdx >= 0 ? rawAttach.slice(0, syncIdx) : rawAttach
}

/**
 * Return true only when every visible character in `rawContent` (after stripping an
 * optional trailing box border) is rendered with an active dim/muted SGR style.
 * Prevents dim right box borders or trailing ghost completions from masking real drafts.
 */
function isAllVisibleTextDim(
  rawLine: string,
  contentStartIdx: number,
): boolean {
  let style: SgrDimState = { faint: false, mutedFg: false }
  let i = 0
  while (i < contentStartIdx) {
    if (rawLine[i] === '\x1b' || rawLine[i] === '\x18') {
      const sgr = SGR_AT_START_RE.exec(rawLine.slice(i))
      if (sgr) {
        const codes = sgr[1] ? sgr[1].split(';').map(Number) : [0]
        style = applySgrCodes(codes, style)
        i += sgr[0].length
        continue
      }
      const other = OTHER_ANSI_AT_START_RE.exec(rawLine.slice(i))
      if (other) {
        i += other[0].length
        continue
      }
    }
    i++
  }

  const tail = rawLine
    .slice(contentStartIdx)
    .replace(TRAILING_BOX_BORDER_RE, '')
  let sawVisible = false
  let pos = 0
  while (pos < tail.length) {
    if (tail[pos] === '\x1b' || tail[pos] === '\x18') {
      const sgr = SGR_AT_START_RE.exec(tail.slice(pos))
      if (sgr) {
        const codes = sgr[1] ? sgr[1].split(';').map(Number) : [0]
        style = applySgrCodes(codes, style)
        pos += sgr[0].length
        continue
      }
      const other = OTHER_ANSI_AT_START_RE.exec(tail.slice(pos))
      if (other) {
        pos += other[0].length
        continue
      }
    }
    if (!/\s/.test(tail[pos]!)) {
      sawVisible = true
      if (!isDimState(style)) return false
    }
    pos++
  }
  return sawVisible
}

function findFirstContentOffsetInRawLine(rawLine: string): number {
  let pos = 0
  while (pos < rawLine.length) {
    if (rawLine[pos] === '\x1b' || rawLine[pos] === '\x18') {
      const m =
        SGR_AT_START_RE.exec(rawLine.slice(pos)) ??
        OTHER_ANSI_AT_START_RE.exec(rawLine.slice(pos))
      if (m) {
        pos += m[0].length
        continue
      }
    }
    const ch = rawLine[pos]!
    if (ch === '│' || ch === '┃' || /\s/.test(ch)) {
      pos++
      continue
    }
    return pos
  }
  return rawLine.length
}

function findGlyphEndInRawLine(rawLine: string, glyph: string): number {
  let pos = 0
  while (pos < rawLine.length) {
    if (rawLine[pos] === '\x1b' || rawLine[pos] === '\x18') {
      const m =
        SGR_AT_START_RE.exec(rawLine.slice(pos)) ??
        OTHER_ANSI_AT_START_RE.exec(rawLine.slice(pos))
      if (m) {
        pos += m[0].length
        continue
      }
    }
    if (rawLine[pos] === glyph) return pos + glyph.length
    pos++
  }
  return -1
}

/**
 * Detect Claude Code's bottom-anchored `Switch model?` confirmation dialog:
 * searches from the bottom for the last `Switch model?` heading, requires an
 * explicit cursor on option 1 or 2 (`yesSelected !== noSelected`), and verifies
 * only optional modal footer hints/dividers follow `2. No, ...`.
 */
export function parseClaudeSwitchConfirmDialog(
  rawScreen: string,
): ClaudeSwitchConfirmDialog | null {
  const lines = splitCleanLines(rawScreen)
  let headingIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (CLAUDE_SWITCH_HEADING_RE.test(lines[i]!)) {
      headingIdx = i
      break
    }
  }
  if (headingIdx < 0) return null

  let confirmLabel: string | null = null
  let yesIdx = -1
  let noIdx = -1
  let yesSelected = false
  let noSelected = false

  for (
    let i = headingIdx + 1;
    i < Math.min(lines.length, headingIdx + 16);
    i++
  ) {
    const line = lines[i]!
    const yesMatch = CLAUDE_SWITCH_YES_RE.exec(line)
    if (yesMatch && yesIdx < 0) {
      yesIdx = i
      confirmLabel = yesMatch[2]!.trim()
      if (yesMatch[1]) yesSelected = true
      continue
    }
    const noMatch = CLAUDE_SWITCH_NO_RE.exec(line)
    if (noMatch && yesIdx >= 0 && noIdx < 0) {
      noIdx = i
      if (noMatch[1]) noSelected = true
      break
    }
  }

  if (!confirmLabel || yesIdx < 0 || noIdx < 0) return null
  if (yesSelected === noSelected) return null

  // Reject stale scrollback dialogs when a composer or unrelated prompt sits underneath.
  for (let i = noIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || DIVIDER_RE.test(trimmed)) continue
    if (MODAL_FOOTER_LINE_RE.test(trimmed)) continue
    return null
  }

  return { confirmLabel, yesSelected, noSelected }
}

/** Detect an unexpected `pi` interactive model selector (ignoring chat prose above an intact editor). */
export function detectPiModelSelector(rawScreen: string): boolean {
  const lines = splitCleanLines(rawScreen)
  if (lines.length === 0) return false
  const bounds = findComposerBounds('pi', lines)
  const region = bounds ? lines.slice(bounds.footerStart) : lines.slice(-20)
  const text = region.join('\n')
  if (PI_SELECTOR_NAV_RE.test(text)) return true
  if (PI_SELECTOR_HINT_RE.test(text) && /\(active\)|provider/i.test(text)) {
    return true
  }
  return false
}

/** Detect an unexpected `vela` `SearchSelect` interactive picker (ignoring chat prose above an intact editor). */
export function detectVelaModelSelector(rawScreen: string): boolean {
  const lines = splitCleanLines(rawScreen)
  if (lines.length === 0) return false
  const bounds = findComposerBounds('vela', lines)
  const region = bounds ? lines.slice(bounds.footerStart) : lines.slice(-20)
  const text = region.join('\n')
  if (VELA_SEARCH_SELECT_RE.test(text)) return true
  if (PI_SELECTOR_NAV_RE.test(text)) return true
  if (PI_SELECTOR_HINT_RE.test(text) && /\(active\)|provider|✓/i.test(text)) {
    return true
  }
  return false
}

/**
 * Return true when an interactive approval, confirmation, rewind, or picker modal
 * is visible at the bottom of the screen. Ignores chat prose strictly above an intact composer.
 */
export function detectOpenModal(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const lines = splitCleanLines(rawScreen)
  if (lines.length === 0) return false
  if (via === 'claude' && parseClaudeSwitchConfirmDialog(rawScreen) !== null) {
    return true
  }
  if (via === 'pi' && detectPiModelSelector(rawScreen)) return true
  if (via === 'vela' && detectVelaModelSelector(rawScreen)) return true

  const bounds = findComposerBounds(via, lines)
  const region = bounds ? lines.slice(bounds.footerStart) : lines.slice(-16)
  const regionText = region.join('\n')
  if (MODAL_OVERLAY_HINT_RE.test(regionText)) return true

  for (let i = region.length - 1; i >= Math.max(0, region.length - 4); i--) {
    if (MODAL_CONFIRM_RE.test(region[i]!.trim())) return true
  }

  if (bounds !== null) return false

  let end = region.length - 1
  let skippedFooters = 0
  while (end >= 0 && skippedFooters <= 4) {
    const trimmed = region[end]!.trim()
    if (!trimmed || DIVIDER_RE.test(trimmed)) {
      end--
      continue
    }
    if (
      MODAL_FOOTER_LINE_RE.test(trimmed) ||
      AGY_EFFORT_TOKEN_RE.test(trimmed.split(/\s*·\s*/).at(-1) ?? '')
    ) {
      skippedFooters++
      end--
      continue
    }
    break
  }

  let numberedCount = 0
  let hasCursor = false
  let firstNumberedIdx = -1
  for (let i = end; i >= 0; i--) {
    const m = NUMBERED_OPTION_RE.exec(region[i]!)
    if (!m) break
    numberedCount++
    if (m[1]) hasCursor = true
    firstNumberedIdx = i
  }
  if (numberedCount >= 2) {
    if (hasCursor) return true
    for (
      let i = firstNumberedIdx - 1;
      i >= Math.max(0, firstNumberedIdx - 5);
      i--
    ) {
      const header = region[i]!.trim()
      if (!header || DIVIDER_RE.test(header)) continue
      if (header.endsWith('?') || PROMPT_QUESTION_RE.test(header)) return true
      break
    }
  }
  return false
}

/** Return true if a recognizable composer anchor is visible on the screen (fail-closed write gate). */
export function hasComposerAnchor(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  return findComposerBounds(via, splitCleanLines(rawScreen)) !== null
}

/**
 * Return normalized plain-text composer body lines (`bodyStart..bodyEnd`) or `null`
 * when no composer anchor is visible. Used to confirm prompt text did not mutate
 * across an async styled-screen probe.
 */
export function extractComposerBodyText(
  via: HerdrModelVia,
  rawScreen: string,
): string | null {
  const cleanLines = splitCleanLines(rawScreen)
  const bounds = findComposerBounds(via, cleanLines)
  if (!bounds) return null
  return cleanLines
    .slice(bounds.bodyStart, bounds.bodyEnd + 1)
    .map((line) => line.trim())
    .join('\n')
}

/**
 * Return true if the terminal's composer box currently contains user-typed unsent text.
 * Scans the full visible viewport, checks leading/all-visible ANSI dim styling accurately,
 * and allows empty prompts and known CLI placeholders.
 */
export function hasComposerDraft(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const cleanLines = splitCleanLines(rawScreen)
  if (cleanLines.length === 0) return false
  const rawLines = splitRawLines(rawScreen)
  const bounds = findComposerBounds(via, cleanLines)
  if (!bounds) return false

  const placeholderRe =
    via === 'claude'
      ? CLAUDE_PLACEHOLDER_RE
      : via === 'agy'
        ? AGY_PLACEHOLDER_RE
        : via === 'codex'
          ? CODEX_PLACEHOLDER_RE
          : PI_PLACEHOLDER_RE

  if (via === 'pi' || via === 'vela') {
    for (let i = bounds.bodyStart; i <= bounds.bodyEnd; i++) {
      const text = cleanLines[i]!.trim()
      if (!text) continue
      const raw = rawLines[i] ?? ''
      if (isAllVisibleTextDim(raw, 0) || placeholderRe.test(text)) continue
      return true
    }
    return false
  }

  const promptRe =
    via === 'claude'
      ? CLAUDE_PROMPT_RE
      : via === 'agy'
        ? AGY_PROMPT_RE
        : CODEX_PROMPT_RE
  const promptIdx = bounds.promptIdx
  if (promptIdx === null) return false
  const match = promptRe.exec(cleanLines[promptIdx]!)
  if (!match) return false

  const glyph = match[1]!
  const afterText = match[2]!.trim()
  if (afterText) {
    const rawLine = rawLines[promptIdx] ?? ''
    const glyphEnd = findGlyphEndInRawLine(rawLine, glyph)
    const isDim = glyphEnd >= 0 && isAllVisibleTextDim(rawLine, glyphEnd)
    if (!isDim && !placeholderRe.test(afterText)) return true
  }

  for (let i = promptIdx + 1; i <= bounds.bodyEnd; i++) {
    const strippedBox = cleanLines[i]!.trim()
      .replace(/^[│┃]\s*|\s*[│┃]$/g, '')
      .trim()
    if (!strippedBox) continue
    const rawLine = rawLines[i] ?? ''
    const contentOffset = findFirstContentOffsetInRawLine(rawLine)
    if (
      !isAllVisibleTextDim(rawLine, contentOffset) &&
      !placeholderRe.test(strippedBox)
    ) {
      return true
    }
  }

  return false
}

export function countVelaSetModelLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  VELA_SET_MODEL_LINE_RE.lastIndex = 0
  while (VELA_SET_MODEL_LINE_RE.exec(plain)) count++
  return count
}

export function countVelaSetEffortLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  VELA_SET_EFFORT_LINE_RE.lastIndex = 0
  while (VELA_SET_EFFORT_LINE_RE.exec(plain)) count++
  return count
}

export function readVelaUnsupportedEffortLines(rawScreen: string): {
  count: number
  lastMessage: string | null
  lastTarget: string | null
} {
  const plain = stripAnsi(rawScreen)
  let count = 0
  let lastMessage: string | null = null
  let lastTarget: string | null = null
  VELA_UNSUPPORTED_EFFORT_RE.lastIndex = 0
  for (
    let m = VELA_UNSUPPORTED_EFFORT_RE.exec(plain);
    m;
    m = VELA_UNSUPPORTED_EFFORT_RE.exec(plain)
  ) {
    count++
    lastMessage = m[1]?.replace(/\s+/g, ' ').trim() ?? null
    lastTarget = m[2]?.toLowerCase() ?? null
  }
  return { count, lastMessage, lastTarget }
}
