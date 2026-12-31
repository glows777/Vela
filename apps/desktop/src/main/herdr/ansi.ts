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
