/**
 * Shared Tier 2 terminal screen parsing and write-safety primitives quarantined
 * inside `adapters/` (never imported directly by `runtime.ts` or UI).
 */

import { skipStyledAnsi, stripAnsi } from '../ansi.ts'

export const DIVIDER_RE = /^[\s─━═\-_*·╭╮╰╯┌┐└┘┬┴┼]+$/
export const BOX_DIVIDER_RE = /[─━═]{8,}/
export const NUMBERED_OPTION_RE = /^\s*(?:([❯›>▸•])\s+)?(\d+)\.\s+(.+)$/
export const MODAL_CONFIRM_RE =
  /(?:\[(?:Y\/n|y\/N|y\/n|Y\/N)\]|\((?:Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
export const PROMPT_QUESTION_RE =
  /^(?:do you want|would you like|allow|approve|run|proceed|confirm|switch model\?|select|choose)\b/i
export const MODAL_FOOTER_LINE_RE =
  /^(?:↑\/↓\s|↑↓\s|esc\s+to\s+(?:cancel|close|skip|go back)|enter\s+to\s+(?:confirm|select|submit)|press\s+(?:enter|esc|a key)|ctrl\+[a-z]\b|shift\+tab\b|use\s+(?:arrow|up\/down)|navigate\b|select\s+an?\s+option|\?\s+for\s+shortcuts)/i
export const MODAL_OVERLAY_HINT_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|(?:←\/→|←\s*→)\s*(?:to\s+)?(?:adjust|navigate|switch|move)|\besc\s+to\s+(?:cancel|close|exit|go back|skip)\b|\benter\s+to\s+(?:confirm|select|submit|accept)\b|\bpress\s+(?:enter|esc|a key|any key)\b|\bspace\s+to\s+toggle\b|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+(?:filter|search)\b|\bswitch\s+model\?|\brewind\b.*\bcheckpoint\b|\(reverse-i-search\)|\bbck-i-search:)/i
export const AGY_EFFORT_TOKEN_RE =
  /^(extra[\s-]low|none|minimal|low|medium|high|xhigh|max)$/i
export const PI_SELECTOR_NAV_RE =
  /(?:↑↓\s*(?:to\s+)?navigate|↑\/↓\s*(?:to\s+)?navigate|select\s+(?:a\s+)?model|search\s+models|filter\s+models|type\s+to\s+(?:filter|search))/i
export const PI_SELECTOR_HINT_RE =
  /\besc\b.*(?:cancel|close|back)|enter\b.*select/i

const TRAILING_BOX_BORDER_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip optional ANSI-styled trailing vertical box border
  /(?:\s|\x1b\[[0-9;]*m)*[│┃](?:\s|\x1b\[[0-9;]*m)*$/
const SGR_AT_START_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: parse SGR style sequence for dim placeholder detection
  /^\x1b\[([0-9;]*)m/
const SYNC_UPDATE_START = '\x1b[?2026h'

export type ParsedScreenModelState = {
  model: string | null
  modelLabel: string | null
  effort: string | null
  mode: string | null
  setModelText?: string | null
  setEffortText?: string | null
}

export type ComposerBounds = {
  bodyStart: number
  bodyEnd: number
  promptIdx: number | null
  footerStart: number
}

type SgrDimState = {
  faint: boolean
  mutedFg: boolean
}

export function splitCleanLines(rawScreen: string): string[] {
  const lines = stripAnsi(rawScreen)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
  while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop()
  return lines
}

export function splitRawLines(rawScreen: string): string[] {
  const lines = rawScreen.split(/\r?\n/).map((line) => line.trimEnd())
  while (lines.length > 0 && !stripAnsi(lines.at(-1)!).trim()) lines.pop()
  return lines
}

function isNumberedPromptRow(line: string): boolean {
  return /^\s*(?:[│┃]\s*)?[❯›>▸•]\s*\d+\.\s+/.test(line)
}

export function findBoxedPromptComposer(
  lines: readonly string[],
  promptRe: RegExp,
  isFooter: (trimmed: string) => boolean,
  isExtraBoxedFooter?: (trimmed: string) => boolean,
): ComposerBounds | null {
  let bottomDiv = -1
  let nonEmptyAfter = 0
  let usedExtraFooter = false
  for (let i = lines.length - 1; i >= 0 && nonEmptyAfter <= 6; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    if (BOX_DIVIDER_RE.test(trimmed)) {
      bottomDiv = i
      break
    }
    if (isFooter(trimmed)) {
      nonEmptyAfter++
      continue
    }
    if (isExtraBoxedFooter?.(trimmed)) {
      usedExtraFooter = true
      nonEmptyAfter++
      continue
    }
    break
  }

  if (bottomDiv >= 0) {
    let topDiv = -1
    for (let i = bottomDiv - 1; i >= 0; i--) {
      if (BOX_DIVIDER_RE.test(lines[i]!)) {
        topDiv = i
        break
      }
    }
    if (usedExtraFooter && topDiv < 0) return null
    const searchStart = topDiv >= 0 ? topDiv + 1 : 0
    if (
      topDiv >= 0 &&
      MODAL_OVERLAY_HINT_RE.test(lines.slice(searchStart, bottomDiv).join('\n'))
    ) {
      return null
    }
    for (let i = searchStart; i < bottomDiv; i++) {
      const line = lines[i]!
      if (promptRe.test(line) && !isNumberedPromptRow(line)) {
        if (
          topDiv >= 0 &&
          lines.slice(searchStart, i).some((above) => {
            const inner = above
              .trim()
              .replace(/^[│┃]\s*|\s*[│┃]$/g, '')
              .trim()
            return Boolean(inner && !DIVIDER_RE.test(inner))
          })
        ) {
          return null
        }
        if (MODAL_OVERLAY_HINT_RE.test(lines.slice(i, bottomDiv).join('\n'))) {
          return null
        }
        return {
          bodyStart: i,
          bodyEnd: bottomDiv - 1,
          promptIdx: i,
          footerStart: bottomDiv + 1,
        }
      }
    }
    return null
  }

  let footerStart = lines.length
  let skipped = 0
  for (let i = lines.length - 1; i >= 0 && skipped <= 5; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) {
      footerStart = i
      continue
    }
    if (isFooter(trimmed)) {
      footerStart = i
      skipped++
      continue
    }
    break
  }
  if (skipped === 0) return null

  for (let i = footerStart - 1; i >= 0; i--) {
    const line = lines[i]!
    if (BOX_DIVIDER_RE.test(line)) return null
    if (promptRe.test(line) && !isNumberedPromptRow(line)) {
      return {
        bodyStart: i,
        bodyEnd: footerStart - 1,
        promptIdx: i,
        footerStart,
      }
    }
  }
  return null
}

export function findBoxedEditorComposer(
  lines: readonly string[],
  isFooter: (trimmed: string) => boolean,
): ComposerBounds | null {
  let bottomDiv = -1
  let footerLines = 0
  for (let i = lines.length - 1; i >= 0 && footerLines <= 4; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    if (BOX_DIVIDER_RE.test(trimmed)) {
      bottomDiv = i
      break
    }
    if (!isFooter(trimmed)) return null
    footerLines++
  }
  if (bottomDiv < 1) return null

  let topDiv = -1
  for (let i = bottomDiv - 1; i >= 0; i--) {
    if (BOX_DIVIDER_RE.test(lines[i]!)) {
      topDiv = i
      break
    }
  }
  if (topDiv < 0) return null
  const boxText = lines.slice(topDiv + 1, bottomDiv).join('\n')
  if (
    MODAL_OVERLAY_HINT_RE.test(boxText) ||
    (PI_SELECTOR_HINT_RE.test(boxText) &&
      /\(active\)|provider|Search:/i.test(boxText))
  ) {
    return null
  }
  return {
    bodyStart: topDiv + 1,
    bodyEnd: bottomDiv - 1,
    promptIdx: null,
    footerStart: bottomDiv + 1,
  }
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

export function extractAttachFirstPaint(rawAttach: string): string {
  const firstNewline = rawAttach.indexOf('\n')
  if (firstNewline < 0) return rawAttach
  const syncIdx = rawAttach.indexOf(SYNC_UPDATE_START, firstNewline)
  return syncIdx >= 0 ? rawAttach.slice(0, syncIdx) : rawAttach
}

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
      const otherLength = skipStyledAnsi(rawLine, i)
      if (otherLength > 0) {
        i += otherLength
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
      const otherLength = skipStyledAnsi(tail, pos)
      if (otherLength > 0) {
        pos += otherLength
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
      const length = skipStyledAnsi(rawLine, pos)
      if (length > 0) {
        pos += length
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
      const length = skipStyledAnsi(rawLine, pos)
      if (length > 0) {
        pos += length
        continue
      }
    }
    if (rawLine[pos] === glyph) return pos + glyph.length
    pos++
  }
  return -1
}

export function detectGenericOpenModal(
  lines: readonly string[],
  bounds: ComposerBounds | null,
): boolean {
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

export function checkBoxedEditorDraft(
  cleanLines: readonly string[],
  rawLines: readonly string[],
  bounds: ComposerBounds,
  placeholderRe: RegExp,
): boolean {
  for (let i = bounds.bodyStart; i <= bounds.bodyEnd; i++) {
    const text = cleanLines[i]!.trim()
    if (!text) continue
    const raw = rawLines[i] ?? ''
    if (isAllVisibleTextDim(raw, 0) || placeholderRe.test(text)) continue
    return true
  }
  return false
}

export function checkPromptBoxDraft(
  cleanLines: readonly string[],
  rawLines: readonly string[],
  bounds: ComposerBounds,
  promptRe: RegExp,
  placeholderRe: RegExp,
): boolean {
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
