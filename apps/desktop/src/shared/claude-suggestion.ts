/**
 * Pure parser for Claude Code's idle prompt suggestion line (`❯ \x1b[2m...\x1b[0m`).
 * Handles real observe-only `hc` `terminal.attach` streams (including CAN `\x18`,
 * 2-byte ESC sequences such as `\x1bH`, and CSI cursor positioning `\x1b[H` / `\x1b[row;colH`),
 * strictly requires faint/dim or muted-gray ANSI styling on every visible character after
 * `❯ `, and filters out static placeholders, status bars, box chrome, and ANSI noise.
 */

const MAX_SUGGESTION_CHARS = 240
const MIN_SUGGESTION_CHARS = 2

const SGR_AT_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: sticky SGR matcher for cell-level dim tracking
  /\x1b\[([0-9;]*)m/y
const CSI_AT_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: sticky CSI matcher for cursor positioning & control filtering
  /\x1b\[([0-?]*)([ -/]*)([@-~])/y
const OSC_AT_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: sticky OSC matcher
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y
const DCS_AT_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: sticky DCS/APC/PM/SOS string matcher
  /\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/y
const ESC_CHARSET_AT_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: sticky 3-byte ESC intermediate matcher
  /\x1b[()#*+\-./][ -~]/y
const ESC_SHORT_AT_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: sticky 2-byte ESC sequence matcher (e.g. HTS \x1bH, DECSC \x1b7)
  /\x1b[@-Z\\-_0-9=>]/y
const CONTROL_CHAR_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject residual C0/DEL control characters
  /[\x00-\x1f\x7f]/

const BOX_OR_CHROME_RE = /[─━│┃┌┐└┘├┤┬┴┼╭╮╯╰═║╔╗╚╝▀▄█▌▐░▒▓]/
const STATUS_BAR_RE =
  /(?:\?\s*for\s+shortcuts|shift\+tab\s+to\s+cycle|ctrl\+[a-z]\s+to|esc\s+to\s+(?:interrupt|cancel)|context\s+left|\b\d+(?:\.\d+)?%\s*(?:left|used|context)|\$\d+\.\d{2,}|tokens?\s*(?:used|left)|bypass\s+permissions\s+on|accept\s+edits\s+on|plan\s+mode\s+on|auto-accept)/i
const STATIC_PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^try\s+["“'].+["”']$/i,
  /^ask\s+(?:claude|anything|me\s+anything)/i,
  /^message\s+claude/i,
  /^type\s+(?:a\s+message|something|your\s+(?:message|prompt))/i,
  /^press\s+(?:tab|enter|esc)/i,
  /^enter\s+a\s+prompt/i,
  /^what\s+would\s+you\s+like\s+to\s+(?:work\s+on|do)\??$/i,
]

const INLINE_CODE_RE = /`([^`\n]*)`/g
const INLINE_LINK_RE = /\[([^\]\n]*)\]\([^)\n]*\)/g
const INLINE_STRONG_RE = /\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~/g
const INLINE_EM_RE = /(^|[^\w*])\*([^\s*][^*\n]*?)\*/g

export type SgrDimState = {
  faint: boolean
  mutedFg: boolean
}

/** Strips inline Markdown markers from a suggestion chip so clicking sends clean prompt text. */
export function stripSuggestionInlineMarkdown(raw: string): string {
  return raw
    .replace(INLINE_CODE_RE, '$1')
    .replace(INLINE_LINK_RE, '$1')
    .replace(INLINE_STRONG_RE, '$1$2$3')
    .replace(INLINE_EM_RE, '$1$2')
}

function isDimState(state: SgrDimState): boolean {
  return state.faint || state.mutedFg
}

/**
 * Tracks SGR faint (`2`) and muted-gray foreground (`90`, 256-color gray `8`/`238..250`,
 * muted gray RGB) independently, resetting `mutedFg` strictly on `0`, `39`, standard
 * foreground colors (`30..37`, `91..97`), and non-gray/bright `38;5` / `38;2` sequences.
 */
export function applySgrDimCodes(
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
          const spread = Math.max(r, g, b) - Math.min(r, g, b)
          mutedFg = spread <= 12 && r >= 70 && r <= 185
        }
        i += 4
      }
    }
  }
  return { faint, mutedFg }
}

/**
 * Splits a raw observe-only `terminal.attach` stream (or plain ANSI text) into logical
 * rows while preserving SGR (`CSI ... m`) sequences verbatim, skipping CAN (`\x18`),
 * OSC/DCS, 2-byte ESC (e.g. `\x1bH`), and splitting lines on `\r`/`\n` and CSI cursor
 * row-positioning sequences (`\x1b[H`, `\x1b[row;colH`, `\x1b[row;colf`, `\x1b[rowd`,
 * `\x1b[nE`, `\x1b[nB`).
 */
function splitStyledAttachLines(screen: string): string[] {
  const lines: string[] = []
  let cur = ''
  let currentRow: number | null = null
  const flushLine = () => {
    if (cur.length > 0) {
      lines.push(cur)
      cur = ''
    }
  }

  let i = 0
  while (i < screen.length) {
    const ch = screen[i]!
    if (ch === '\x18' || ch === '\x1a') {
      // CAN / SUB: skip control cancel bytes emitted by hc attach preamble.
      i += 1
      continue
    }
    if (ch === '\r') {
      if (screen[i + 1] === '\n') i += 1
      flushLine()
      if (currentRow !== null) currentRow += 1
      i += 1
      continue
    }
    if (ch === '\n') {
      flushLine()
      if (currentRow !== null) currentRow += 1
      i += 1
      continue
    }
    if (ch === '\x1b') {
      SGR_AT_RE.lastIndex = i
      const sgr = SGR_AT_RE.exec(screen)
      if (sgr) {
        cur += sgr[0]
        i += sgr[0].length
        continue
      }
      CSI_AT_RE.lastIndex = i
      const csi = CSI_AT_RE.exec(screen)
      if (csi) {
        const params = csi[1] ?? ''
        const inter = csi[2] ?? ''
        const final = csi[3]!
        if (!inter && (final === 'H' || final === 'f')) {
          const [rowStr] = params.split(';')
          const targetRow = rowStr ? Number.parseInt(rowStr, 10) : 1
          const row =
            Number.isFinite(targetRow) && targetRow > 0 ? targetRow : 1
          if (currentRow === null || row !== currentRow || row === 1) {
            flushLine()
          }
          currentRow = row
        } else if (!inter && final === 'd') {
          const targetRow = params ? Number.parseInt(params, 10) : 1
          const row =
            Number.isFinite(targetRow) && targetRow > 0 ? targetRow : 1
          if (currentRow === null || row !== currentRow) {
            flushLine()
          }
          currentRow = row
        } else if (!inter && (final === 'E' || final === 'B')) {
          const delta = params ? Number.parseInt(params, 10) : 1
          const step = Number.isFinite(delta) && delta > 0 ? delta : 1
          flushLine()
          if (currentRow !== null) currentRow += step
        } else if (!inter && final === 'C') {
          // Cursor forward on same row (often used instead of literal spaces).
          const count = params ? Number.parseInt(params, 10) : 1
          if (Number.isFinite(count) && count > 0 && count <= 8) {
            cur += ' '.repeat(count)
          }
        }
        i += csi[0].length
        continue
      }
      OSC_AT_RE.lastIndex = i
      const osc = OSC_AT_RE.exec(screen)
      if (osc) {
        i += osc[0].length
        continue
      }
      DCS_AT_RE.lastIndex = i
      const dcs = DCS_AT_RE.exec(screen)
      if (dcs) {
        i += dcs[0].length
        continue
      }
      ESC_CHARSET_AT_RE.lastIndex = i
      const charset = ESC_CHARSET_AT_RE.exec(screen)
      if (charset) {
        i += charset[0].length
        continue
      }
      ESC_SHORT_AT_RE.lastIndex = i
      const shortEsc = ESC_SHORT_AT_RE.exec(screen)
      if (shortEsc) {
        i += shortEsc[0].length
        continue
      }
      // Preserve unrecognized escape so extractAllDimPromptText fails closed on malformed ANSI.
      cur += ch
      i += 1
      continue
    }
    cur += ch
    i += 1
  }
  flushLine()
  return lines
}

function consumeSgrAt(
  raw: string,
  offset: number,
  style: SgrDimState,
): { nextOffset: number; style: SgrDimState } | null {
  SGR_AT_RE.lastIndex = offset
  const sgr = SGR_AT_RE.exec(raw)
  if (!sgr) return null
  const codes = sgr[1] ? sgr[1].split(';').map(Number) : [0]
  return {
    nextOffset: offset + sgr[0].length,
    style: applySgrDimCodes(codes, style),
  }
}

function splitPromptLinePrefix(
  rawLine: string,
): { rest: string; style: SgrDimState } | null {
  let style: SgrDimState = { faint: false, mutedFg: false }
  let offset = 0
  while (offset < rawLine.length) {
    if (rawLine[offset] === '\x1b') {
      const next = consumeSgrAt(rawLine, offset, style)
      if (!next) return null
      offset = next.nextOffset
      style = next.style
      continue
    }
    const ch = rawLine[offset]!
    if (ch === ' ' || ch === '\t') {
      offset += 1
      continue
    }
    if (ch === '❯') {
      offset += 1
      while (offset < rawLine.length && rawLine[offset] === '\x1b') {
        const next = consumeSgrAt(rawLine, offset, style)
        if (!next) break
        offset = next.nextOffset
        style = next.style
      }
      const sep = rawLine[offset]
      if (sep !== ' ' && sep !== '\u00a0') return null
      return { rest: rawLine.slice(offset + 1), style }
    }
    return null
  }
  return null
}

/**
 * Extracts dim-styled text after `❯ ` ONLY when every visible non-whitespace character
 * on the prompt line is rendered dim (never normal user-typed text!).
 */
function extractAllDimPromptText(
  rest: string,
  initialStyle: SgrDimState,
): string | null {
  let style = initialStyle
  let out = ''
  let offset = 0
  while (offset < rest.length) {
    if (rest[offset] === '\x1b') {
      const next = consumeSgrAt(rest, offset, style)
      // Broken/truncated escape sequence: fail closed rather than leaking ANSI noise.
      if (!next) return null
      offset = next.nextOffset
      style = next.style
      continue
    }
    const ch = rest[offset]!
    if (ch !== ' ' && ch !== '\u00a0' && ch !== '\t') {
      if (!isDimState(style)) return null
    }
    out += ch
    offset += 1
  }
  return out
}

function isValidSuggestionCandidate(text: string): boolean {
  if (!text) return false
  if (CONTROL_CHAR_RE.test(text)) return false
  const chars = Array.from(text)
  if (
    chars.length < MIN_SUGGESTION_CHARS ||
    chars.length > MAX_SUGGESTION_CHARS
  ) {
    return false
  }
  if (BOX_OR_CHROME_RE.test(text)) return false
  if (STATUS_BAR_RE.test(text)) return false
  for (const pattern of STATIC_PLACEHOLDER_PATTERNS) {
    if (pattern.test(text)) return false
  }
  if (!/[\p{L}\p{N}]/u.test(text)) return false
  return true
}

/**
 * Extracts Claude Code's dynamic follow-up suggestion from an ANSI-styled screen snapshot.
 * Scans bottom-up for the latest `❯ ` prompt line and returns the cleaned suggestion text,
 * or `null` if the prompt has user-typed text, no dim suggestion, or only UI chrome/placeholders.
 */
export function extractClaudeSuggestion(screen: string): string | null {
  if (!screen || typeof screen !== 'string') return null
  const lines = splitStyledAttachLines(screen)

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const parsed = splitPromptLinePrefix(lines[i]!)
    if (parsed === null) continue
    const rawDim = extractAllDimPromptText(parsed.rest, parsed.style)
    if (rawDim === null) return null
    const cleaned = stripSuggestionInlineMarkdown(
      rawDim
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    ).trim()
    return isValidSuggestionCandidate(cleaned) ? cleaned : null
  }
  return null
}
