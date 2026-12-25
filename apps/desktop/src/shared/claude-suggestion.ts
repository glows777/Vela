/**
 * Pure parser for Claude Code's idle prompt suggestion line (`❯ \x1b[2m...\x1b[0m`).
 * Strictly requires faint/dim ANSI styling on the prompt line and filters out static
 * placeholders, keyboard hint bars, cost/context status bars, box borders, and ANSI noise.
 */

const MAX_SUGGESTION_CHARS = 240
const MIN_SUGGESTION_CHARS = 2

const ANY_ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences cleanly
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9])/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: sticky SGR matcher for cell-level dim tracking
const SGR_AT_RE = /\x1b\[([0-9;]*)m/y
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject residual C0/DEL control characters
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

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

/** Strips inline Markdown markers from a suggestion chip so clicking sends clean prompt text. */
export function stripSuggestionInlineMarkdown(raw: string): string {
  return raw
    .replace(INLINE_CODE_RE, '$1')
    .replace(INLINE_LINK_RE, '$1')
    .replace(INLINE_STRONG_RE, '$1$2$3')
    .replace(INLINE_EM_RE, '$1$2')
}

function isDimSgr(codes: readonly number[], currentDim: boolean): boolean {
  let dim = currentDim
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!
    if (code === 0 || code === 22) {
      dim = false
    } else if (code === 2 || code === 90) {
      dim = true
    } else if (code === 38) {
      // 256-color muted gray indices (240..250) or muted RGB grays used by TUI placeholders
      if (codes[i + 1] === 5 && codes[i + 2] !== undefined) {
        const idx = codes[i + 2]!
        if (idx >= 238 && idx <= 250) dim = true
        i += 2
      } else if (codes[i + 1] === 2 && codes[i + 4] !== undefined) {
        const r = codes[i + 2]!
        const g = codes[i + 3]!
        const b = codes[i + 4]!
        const spread = Math.max(r, g, b) - Math.min(r, g, b)
        if (spread <= 18 && r >= 70 && r <= 175) dim = true
        i += 4
      }
    } else if (code === 48 || code === 58) {
      if (codes[i + 1] === 5) i += 2
      else if (codes[i + 1] === 2) i += 4
    }
  }
  return dim
}

function splitPromptLinePrefix(rawLine: string): string | null {
  // Walk leading ANSI SGR/control codes and whitespace to locate Claude Code's `❯` prompt glyph.
  let offset = 0
  while (offset < rawLine.length) {
    if (rawLine[offset] === '\x1b') {
      ANY_ANSI_RE.lastIndex = offset
      const match = ANY_ANSI_RE.exec(rawLine)
      if (match && match.index === offset) {
        offset += match[0].length
        continue
      }
      return null
    }
    const ch = rawLine[offset]!
    if (ch === ' ' || ch === '\t') {
      offset += 1
      continue
    }
    if (ch === '❯') {
      offset += 1
      // Consume any SGR sequences immediately following `❯` before the separator space.
      while (offset < rawLine.length && rawLine[offset] === '\x1b') {
        ANY_ANSI_RE.lastIndex = offset
        const match = ANY_ANSI_RE.exec(rawLine)
        if (match && match.index === offset) {
          offset += match[0].length
          continue
        }
        break
      }
      const sep = rawLine[offset]
      if (sep !== ' ' && sep !== '\u00a0') return null
      return rawLine.slice(offset + 1)
    }
    return null
  }
  return null
}

/**
 * Extracts dim-styled text after `❯ ` ONLY when every visible non-whitespace character
 * on the prompt line is rendered dim (never normal user-typed text!).
 */
function extractAllDimPromptText(rest: string): string | null {
  let dim = false
  let out = ''
  let offset = 0
  while (offset < rest.length) {
    if (rest[offset] === '\x1b') {
      SGR_AT_RE.lastIndex = offset
      const sgr = SGR_AT_RE.exec(rest)
      if (sgr) {
        const codes = sgr[1] ? sgr[1].split(';').map(Number) : [0]
        dim = isDimSgr(codes, dim)
        offset += sgr[0].length
        continue
      }
      ANY_ANSI_RE.lastIndex = offset
      const other = ANY_ANSI_RE.exec(rest)
      if (other && other.index === offset) {
        offset += other[0].length
        continue
      }
      // Broken/truncated escape sequence: bail out rather than leaking ANSI noise.
      return null
    }
    const ch = rest[offset]!
    if (ch !== ' ' && ch !== '\u00a0' && ch !== '\t') {
      if (!dim) return null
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
  // Must contain at least one letter or digit (avoid pure punctuation/spinner symbols).
  if (!/[\p{L}\p{N}]/u.test(text)) return false
  return true
}

/**
 * Extracts Claude Code's dynamic follow-up suggestion from an ANSI terminal screen snapshot.
 * Scans bottom-up for the latest `❯ ` prompt line and returns the cleaned suggestion text,
 * or `null` if the prompt has user-typed text, no dim suggestion, or only UI chrome/placeholders.
 */
export function extractClaudeSuggestion(screen: string): string | null {
  if (!screen || typeof screen !== 'string') return null
  const normalized = screen.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const rest = splitPromptLinePrefix(lines[i]!)
    if (rest === null) continue
    // Stop at the bottom-most prompt line (matches Alma's ClaudeSuggestion behavior):
    // if the user typed non-dim text on this prompt line, never dig into older scrollback.
    const rawDim = extractAllDimPromptText(rest)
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
