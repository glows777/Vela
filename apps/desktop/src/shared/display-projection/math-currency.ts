/**
 * Pure currency-safe math detection, non-math `$` shielding, and single-line
 * TeX `%` escaping shared by the host display projector and Desktop KaTeX.
 *
 * Strictly zero DOM, React, Electron, or Node imports.
 */

import { FENCE_CLOSE_RE, FENCE_OPEN_RE } from '../streaming-fence-holdback.ts'
import { findCodeSpanEnd } from '../streaming-markdown-split.ts'

const PUA_START = 0xe000
const PUA_END = 0xf8ff
const MATH_FENCE_LINE_RE = /^ {0,3}\$\$[ \t]*$/
const MAX_SAFE_MATH_SPANS = 24

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function isAsciiLetter(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAsciiAlphaNum(ch: string | undefined): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch)
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  let i = index - 1
  while (i >= 0 && text[i] === '\\') {
    backslashes++
    i--
  }
  return (backslashes & 1) === 1
}

function pickUnusedSentinel(text: string): string {
  for (let code = PUA_START; code <= PUA_END; code++) {
    const candidate = String.fromCharCode(code)
    if (!text.includes(candidate)) return candidate
  }
  return '\uF8FF'
}

function findDoubleDollarClose(text: string, start: number): number {
  let i = start + 2
  while (i + 1 < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '$' && text[i + 1] === '$') {
      return i + 2
    }
    i++
  }
  return -1
}

/**
 * Scans forward from an opening single `$` at `start` to find a valid,
 * currency-safe closing single `$` within the same paragraph.
 * Returns the closing `$` index, or `-1` when the opener is plain text/currency.
 */
function findSafeInlineMathClose(text: string, start: number): number {
  if (isAsciiAlphaNum(text[start - 1])) return -1
  if (start + 1 >= text.length || isWhitespace(text[start + 1])) return -1

  let i = start + 1
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '\n') {
      let next = i + 1
      while (
        next < text.length &&
        (text[next] === ' ' || text[next] === '\t' || text[next] === '\r')
      ) {
        next++
      }
      if (next < text.length && text[next] === '\n') return -1
      i++
      continue
    }
    if (ch === '`') {
      const codeEnd = findCodeSpanEnd(text, i)
      if (codeEnd !== -1) return -1
      i++
      continue
    }
    if (ch === '$') {
      // Valid inline TeX never contains an unescaped `$`, so if the first
      // unescaped `$` is `$$` or fails closing boundary checks, reject this opener
      // immediately so a later `$x$` on the same line can still match.
      if (text[i + 1] === '$') return -1
      const prev = text[i - 1]
      const next = text[i + 1]
      if (isWhitespace(prev) || isAsciiDigit(next)) return -1
      if (
        (prev === '/' || prev === ':' || prev === '=' || prev === '@') &&
        isAsciiLetter(next)
      ) {
        return -1
      }
      if (
        (prev === '(' || prev === '[') &&
        (i - 2 <= start || isWhitespace(text[i - 2]))
      ) {
        return -1
      }
      return i
    }
    i++
  }
  return -1
}

function skipLinkDestinationOrAutolink(text: string, pos: number): number {
  if (text[pos] === '<') {
    const gt = text.indexOf('>', pos + 1)
    if (gt > pos + 1) {
      const inner = text.slice(pos + 1, gt)
      if (/^[a-z][a-z0-9+.-]*:[^\s<>]+$/i.test(inner)) return gt + 1
    }
    return -1
  }
  if (text[pos] !== ']' || text[pos + 1] !== '(') return -1
  let cursor = pos + 2
  while (
    cursor < text.length &&
    (text[cursor] === ' ' || text[cursor] === '\t')
  ) {
    cursor++
  }
  if (text[cursor] === '<') {
    const gt = text.indexOf('>', cursor + 1)
    return gt > cursor && !text.slice(cursor + 1, gt).includes('\n')
      ? gt + 1
      : -1
  }
  let parens = 0
  for (; cursor < text.length; cursor++) {
    const c = text[cursor]!
    if (c === '\\') {
      cursor++
    } else if (c === '(') {
      parens++
    } else if (c === ')') {
      if (parens === 0) return cursor + 1
      parens--
    } else if (c === '\n') {
      return -1
    } else if ((c === ' ' || c === '\t') && parens === 0) {
      return cursor
    }
  }
  return -1
}

type MathScanAnalysis = {
  nonMathDollarPositions: number[]
  inlineMathSpans: Array<readonly [start: number, end: number]>
  displayMathSpans: Array<readonly [start: number, end: number]>
}

function scanMathAndCurrency(
  text: string,
  options?: {
    skipLinkDestinations?: boolean
    fencedLines?: ReadonlySet<number>
    shieldUnclosedInlineDoubleDollar?: boolean
  },
): MathScanAnalysis {
  const nonMathDollarPositions: number[] = []
  const inlineMathSpans: Array<readonly [number, number]> = []
  const displayMathSpans: Array<readonly [number, number]> = []

  let fence: { char: '`' | '~'; len: number } | null = null
  let lineStart = 0
  let lineIdx = 0
  let atLineStart = true

  while (lineStart < text.length) {
    const nl = text.indexOf('\n', lineStart)
    const lineEnd = nl === -1 ? text.length : nl
    const contentEnd =
      lineEnd > lineStart && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd
    const line = text.slice(lineStart, contentEnd)

    if (options?.fencedLines?.has(lineIdx)) {
      lineStart = nl === -1 ? text.length : nl + 1
      lineIdx++
      atLineStart = true
      continue
    }

    if (atLineStart && fence) {
      const close = FENCE_CLOSE_RE.exec(line)
      if (
        close &&
        close[1]![0] === fence.char &&
        close[1]!.length >= fence.len
      ) {
        fence = null
      }
      lineStart = nl === -1 ? text.length : nl + 1
      lineIdx++
      atLineStart = true
      continue
    }

    if (atLineStart) {
      const open = FENCE_OPEN_RE.exec(line)
      if (open) {
        const marker = open[1]!
        const info = open[2] ?? ''
        if (marker[0] !== '`' || !info.includes('`')) {
          fence = { char: marker[0] as '`' | '~', len: marker.length }
          lineStart = nl === -1 ? text.length : nl + 1
          lineIdx++
          atLineStart = true
          continue
        }
      }
    }

    let i = lineStart
    while (i < lineEnd) {
      const ch = text[i]!
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '`') {
        const codeEnd = findCodeSpanEnd(text, i)
        if (codeEnd !== -1) {
          i = codeEnd
          continue
        }
        i++
        continue
      }
      if (options?.skipLinkDestinations && (ch === ']' || ch === '<')) {
        const skipped = skipLinkDestinationOrAutolink(text, i)
        if (skipped > i) {
          i = skipped
          continue
        }
      }
      if (ch === '$') {
        if (text[i + 1] === '$') {
          const close = findDoubleDollarClose(text, i)
          if (close === -1) {
            if (atLineStart && MATH_FENCE_LINE_RE.test(line)) {
              i = text.length
              break
            }
            if (options?.shieldUnclosedInlineDoubleDollar) {
              nonMathDollarPositions.push(i, i + 1)
            }
            i += 2
            continue
          }
          displayMathSpans.push([i, close])
          i = close
          continue
        }
        const close = findSafeInlineMathClose(text, i)
        if (close !== -1) {
          inlineMathSpans.push([i, close + 1])
          i = close + 1
          continue
        }
        nonMathDollarPositions.push(i)
      }
      i++
    }

    if (i > lineEnd) {
      for (let k = lineEnd; k < i; k++) {
        if (text[k] === '\n') lineIdx++
      }
      lineStart = i
      atLineStart = i === 0 || text[i - 1] === '\n'
      continue
    }
    lineStart = nl === -1 ? text.length : nl + 1
    lineIdx++
    atLineStart = true
  }

  return { nonMathDollarPositions, inlineMathSpans, displayMathSpans }
}

/**
 * Replaces non-math single `$` characters (currency like `$5`, `$100 USD`,
 * `$5 to $10`, `$5/$10`, `$5-$10`, shell env vars like `$HOME and $PATH`, and
 * dangling prose `$`) with a 1-code-unit sentinel while keeping all valid
 * `$$...$$` and currency-safe `$...$` math intact and preserving exact UTF-16
 * source offsets for `data-source`, streaming ink slices, and code handoff keys.
 */
export function shieldNonMathDollars(text: string): {
  text: string
  sentinel: string | null
} {
  if (!text.includes('$')) return { text, sentinel: null }
  const { nonMathDollarPositions } = scanMathAndCurrency(text)
  if (nonMathDollarPositions.length === 0) return { text, sentinel: null }

  const sentinel = pickUnusedSentinel(text)
  const parts: string[] = []
  let cursor = 0
  for (const pos of nonMathDollarPositions) {
    parts.push(text.slice(cursor, pos), sentinel)
    cursor = pos + 1
  }
  parts.push(text.slice(cursor))
  return { text: parts.join(''), sentinel }
}

/**
 * Escapes unescaped `%` characters inside single-line formulas (e.g. `$50%$`,
 * `$p = 5% \times n$`) so KaTeX renders a literal percent sign instead of
 * treating `%` as a comment that swallows the rest of the formula.
 * Multiline formulas preserve `%` as standard LaTeX line comments.
 */
export function escapeSingleLineMathPercent(tex: string): string {
  if (!tex.includes('%') || tex.includes('\n')) return tex
  let out = ''
  let cursor = 0
  for (let i = 0; i < tex.length; i++) {
    if (tex[i] === '%' && !isEscaped(tex, i)) {
      out += `${tex.slice(cursor, i)}\\%`
      cursor = i + 1
    }
  }
  return cursor === 0 ? tex : out + tex.slice(cursor)
}

/**
 * Protects a host-projected Markdown `prose` segment across both Desktop (`remark-math`)
 * and iOS 26 (`Textual`):
 * - Computes `hasMath` strictly from currency-safe `$...$` and `$$...$$` spans.
 * - Escapes non-math currency / shell-variable `$` to `\$` whenever math is also
 *   present or `>= 2` non-math dollars could otherwise be paired by a naive parser.
 * - Escapes unescaped `%` inside single-line math spans (`$50%$` -> `$50\%$`).
 */
export function protectProseMathAndCurrency(
  markdown: string,
  fencedLines?: ReadonlySet<number>,
): { markdown: string; hasMath: boolean } {
  if (!markdown.includes('$')) return { markdown, hasMath: false }
  const analysis = scanMathAndCurrency(markdown, {
    skipLinkDestinations: true,
    fencedLines,
    shieldUnclosedInlineDoubleDollar: true,
  })

  const mathSpanCount =
    analysis.inlineMathSpans.length + analysis.displayMathSpans.length
  const hasMath = mathSpanCount > 0 && mathSpanCount <= MAX_SAFE_MATH_SPANS
  const shouldEscapeNonMath =
    analysis.nonMathDollarPositions.length > 0 &&
    (mathSpanCount > 0 || analysis.nonMathDollarPositions.length >= 2)

  type Replacement = { start: number; end: number; text: string }
  const edits: Replacement[] = []

  if (shouldEscapeNonMath) {
    for (const pos of analysis.nonMathDollarPositions) {
      edits.push({ start: pos, end: pos + 1, text: '\\$' })
    }
  }

  for (const [start, end] of analysis.inlineMathSpans) {
    const inner = markdown.slice(start + 1, end - 1)
    const escaped = escapeSingleLineMathPercent(inner)
    if (escaped !== inner) {
      edits.push({ start: start + 1, end: end - 1, text: escaped })
    }
  }
  for (const [start, end] of analysis.displayMathSpans) {
    const inner = markdown.slice(start + 2, end - 2)
    const escaped = escapeSingleLineMathPercent(inner)
    if (escaped !== inner) {
      edits.push({ start: start + 2, end: end - 2, text: escaped })
    }
  }

  if (edits.length === 0) {
    return { markdown, hasMath }
  }

  edits.sort((a, b) => a.start - b.start)
  const parts: string[] = []
  let cursor = 0
  for (const edit of edits) {
    if (edit.start < cursor) continue
    parts.push(markdown.slice(cursor, edit.start), edit.text)
    cursor = edit.end
  }
  parts.push(markdown.slice(cursor))
  return { markdown: parts.join(''), hasMath }
}
