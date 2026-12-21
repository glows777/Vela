/**
 * Keep the accepted escape sets for transcript/approval, plain screen, and
 * styled screen parsing distinct. A wider matcher can change engine output.
 */
const esc = String.raw`\x1b`
const csi = String.raw`\[[0-?]*[ -/]*[@-~]`
const basicCsi = String.raw`\[[0-9;?]*[ -/]*[@-~]`
const terminator = String.raw`(?:\x07|\x1b\\)`
const osc = String.raw`\][^\x07\x1b]*` + terminator
const singleLineOsc = String.raw`\][^\x07\x1b\r\n]*` + terminator
const charset = '[()][A-Za-z0-9]'
const styled = String.raw`\x18|${esc}(?:${csi}|${singleLineOsc}|${charset})`
const patterns = {
  basic: new RegExp(`${esc}(?:${basicCsi}|${osc})`, 'g'),
  screen: new RegExp(`${esc}(?:${csi}|${osc}|${charset})`, 'g'),
  styled: new RegExp(styled, 'g'),
}
const styledAtOffset = new RegExp(styled, 'y')
const sgrAtOffset =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: sticky SGR sequence matcher at string offset
  /\x1b\[([0-9;]*)m/y

export type SgrCellStyle = {
  faint: boolean
  italic: boolean
  fg: boolean
  bg: boolean
}

export function stripAnsi(
  text: string,
  profile: keyof typeof patterns = 'styled',
): string {
  return text.replace(patterns[profile], '')
}

export function skipStyledAnsi(text: string, offset: number): number {
  styledAtOffset.lastIndex = offset
  return styledAtOffset.exec(text)?.[0].length ?? 0
}

export function matchSgrCodesAt(
  text: string,
  offset: number,
): { length: number; codes: number[] } | null {
  sgrAtOffset.lastIndex = offset
  const match = sgrAtOffset.exec(text)
  if (!match) return null
  return {
    length: match[0].length,
    codes: match[1] ? match[1].split(';').map(Number) : [0],
  }
}

export function applySgrCellStyle(
  style: SgrCellStyle,
  codes: readonly number[],
): void {
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!
    if (c === 0) {
      style.bg = false
      style.fg = false
      style.faint = false
      style.italic = false
    } else if (c === 2) {
      style.faint = true
    } else if (c === 22) {
      style.faint = false
    } else if (c === 3) {
      style.italic = true
    } else if (c === 23) {
      style.italic = false
    } else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) {
      style.fg = true
    } else if (c === 39) {
      style.fg = false
    } else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) {
      style.bg = true
    } else if (c === 49) {
      style.bg = false
    } else if (c === 38 || c === 48 || c === 58) {
      if (codes[i + 1] === 5 && codes[i + 2] !== undefined) {
        if (c === 48) style.bg = true
        else if (c === 38) style.fg = true
        i += 2
      } else if (codes[i + 1] === 2 && codes[i + 4] !== undefined) {
        if (c === 48) style.bg = true
        else if (c === 38) style.fg = true
        i += 4
      }
    }
  }
}

export function consumeStyledEscape(
  rawLine: string,
  offset: number,
  style: SgrCellStyle,
): number {
  const code = rawLine.charCodeAt(offset)
  if (code !== 0x1b && code !== 0x18) return 0
  const sgr = matchSgrCodesAt(rawLine, offset)
  if (sgr) {
    applySgrCellStyle(style, sgr.codes)
    return sgr.length
  }
  return skipStyledAnsi(rawLine, offset)
}

/**
 * Finds the raw index of the first visible (non-ANSI) character matching `predicate`,
 * or returns `-1` when no visible character matches.
 */
export function findVisibleCharOffset(
  rawLine: string,
  predicate: (ch: string, offset: number) => boolean,
): number {
  let pos = 0
  while (pos < rawLine.length) {
    if (rawLine[pos] === '\x1b' || rawLine[pos] === '\x18') {
      const length = skipStyledAnsi(rawLine, pos)
      if (length > 0) {
        pos += length
        continue
      }
    }
    if (predicate(rawLine[pos]!, pos)) return pos
    pos++
  }
  return -1
}
