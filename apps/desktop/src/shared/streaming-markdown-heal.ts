/**
 * Pure plain-Markdown streaming holdback and non-destructive inline syntax
 * healing (`heldTableRow`, Setext-underline holdback, partial `<details>` /
 * `> [!ALERT` holdback, unclosed emphasis / strikethrough / code spans /
 * pending links respecting KaTeX `$...$` spans), plus strict CodeLink URL
 * validation and RFC 4180 CSV serialization.
 *
 * Built on the unified CommonMark scanner in `shared/markdown-scanner.ts`.
 * Zero React, DOM, or Node imports.
 */

import {
  ATX_HEADING_RE,
  createContainerFenceState,
  findDoubleDollarClose,
  findSafeInlineMathClose,
  isAsciiAlphaNum,
  isAsciiDigit,
  isEscaped,
  isWhitespaceOrEof,
  leadingSpaces,
  MATH_BLOCK_FENCE_RE,
  readLineAt,
  scanBacktickSpanEnd,
  skipAutolink,
  skipLinkDestination,
  stepContainerFenceLine,
  THEMATIC_BREAK_RE,
} from './markdown-scanner.ts'
import { holdbackIncompleteFenceTail } from './streaming-fence-holdback.ts'

export {
  advanceIncrementalMarkdownSplit,
  createIncrementalMarkdownSplitState,
  type IncrementalMarkdownSplitState,
  type StableMarkdownBlock,
} from './streaming-markdown-split.ts'

export type StreamingHealResult = {
  /** Held-back real source characters (excludes synthetic closing suffixes). */
  readonly sourceText: string
  /** Healed Markdown string for live streaming display (`live === true`). */
  readonly healedText: string
  /** Length of `sourceText`. */
  readonly sourceLen: number
}

const TRAILING_WS_RE = /[ \t]+$/
const ENV_VAR_PREFIX_RE = /^\$[A-Z_][A-Z0-9_]*(?:[\s,.;:!?)/]|$)/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0 controls in URLs
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const PARTIAL_DETAILS_TAG_RE =
  /^ {0,3}<\/?(?:de(?:t(?:a(?:i(?:l(?:s(?:\s[^>\n]*)?)?)?)?)?)?|su(?:m(?:m(?:a(?:r(?:y(?:\s[^>\n]*)?)?)?)?)?)?)$/i
const PARTIAL_ALERT_MARKER_RE =
  /^ {0,3}>[ \t]*\[!(?:n(?:o(?:t(?:e)?)?)?|t(?:i(?:p)?)?|i(?:m(?:p(?:o(?:r(?:t(?:a(?:n(?:t)?)?)?)?)?)?)?)?|w(?:a(?:r(?:n(?:i(?:n(?:g)?)?)?)?)?)?|c(?:a(?:u(?:t(?:i(?:o(?:n)?)?)?)?)?)?)?$/i
const GFM_DELIM_CELL_RE = /^:?-+:?$/
const SETEXT_HOLD_RE = /^(?:-{1,3}|={1,3}|\*{1,3})$/

const isPunctuation = (ch: string | undefined): boolean =>
  Boolean(ch && /[\p{P}\p{S}]/u.test(ch))

/** Inspects trailing block context using the unified CommonMark container/fence state machine. */
function inspectTailBlockState(text: string): {
  readonly inFence: boolean
  readonly inMathBlock: boolean
  readonly inIndentedCode: boolean
  readonly activeParaStart: number
} {
  const state = createContainerFenceState()
  let inMathBlock = false
  let lastLineIndentedCode = false
  let prevBlank = true
  let activeParaStart = 0

  for (let pos = 0; pos <= text.length; ) {
    const slice = readLineAt(text, pos)
    const nextPos = slice.hasNewline ? slice.next : text.length
    const step = stepContainerFenceLine(state, slice.content)

    if (inMathBlock) {
      state.fence = null
      if (MATH_BLOCK_FENCE_RE.test(step.inner)) {
        inMathBlock = false
        activeParaStart = nextPos
      }
      lastLineIndentedCode = false
    } else if (step.kind === 'fence-open' || step.kind === 'fence-body') {
      lastLineIndentedCode = false
      prevBlank = false
    } else if (step.kind === 'fence-close') {
      activeParaStart = nextPos
      lastLineIndentedCode = false
      prevBlank = false
    } else {
      if (step.closedPriorFence) activeParaStart = pos
      if (MATH_BLOCK_FENCE_RE.test(step.inner)) {
        inMathBlock = true
        lastLineIndentedCode = false
        prevBlank = false
      } else if (step.inner.trim() === '') {
        prevBlank = true
        lastLineIndentedCode = false
        activeParaStart = nextPos
      } else {
        lastLineIndentedCode =
          (prevBlank || lastLineIndentedCode) && step.inner.startsWith('    ')
        prevBlank = false
      }
    }
    if (!slice.hasNewline) break
    pos = slice.next
  }

  return {
    inFence: state.fence !== null,
    inMathBlock,
    inIndentedCode: lastLineIndentedCode,
    activeParaStart,
  }
}

function splitGfmTableRowCells(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !isEscaped(trimmed, trimmed.length - 1)) {
    trimmed = trimmed.slice(0, -1)
  }
  const cells: string[] = []
  let start = 0
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\') i++
    else if (trimmed[i] === '|') {
      cells.push(trimmed.slice(start, i).trim())
      start = i + 1
    }
  }
  cells.push(trimmed.slice(start).trim())
  return cells
}

function isValidGfmTablePair(headerLine: string, delimLine: string): boolean {
  if (!headerLine.includes('|')) return false
  const delimTrim = delimLine.trim()
  if (!delimTrim.includes('-') || !/^[|\-: \t]+$/.test(delimTrim)) return false
  const delimCells = splitGfmTableRowCells(delimLine)
  if (
    delimCells.length === 0 ||
    !delimCells.every((c) => GFM_DELIM_CELL_RE.test(c))
  ) {
    return false
  }
  return splitGfmTableRowCells(headerLine).length === delimCells.length
}

/** Holds back trailing `|`-prefixed table header line(s) until `|---|` arrives. */
function holdbackTableHeaderTail(text: string): string {
  if (!text.includes('|')) return text
  const rawLines = text.split('\n')
  const lastIdx =
    rawLines.length > 1 && rawLines[rawLines.length - 1] === ''
      ? rawLines.length - 2
      : rawLines.length - 1
  if (lastIdx < 0) return text

  let paraStartIdx = lastIdx
  while (paraStartIdx > 0 && rawLines[paraStartIdx - 1]!.trim() !== '') {
    paraStartIdx--
  }
  for (let i = paraStartIdx; i < lastIdx; i++) {
    if (
      isValidGfmTablePair(
        rawLines[i]!.replace(/\r$/, ''),
        rawLines[i + 1]!.replace(/\r$/, ''),
      )
    ) {
      return text
    }
  }

  let cutIdx = lastIdx + 1
  for (let i = lastIdx; i >= paraStartIdx; i--) {
    if (!rawLines[i]!.replace(/\r$/, '').trimStart().startsWith('|')) break
    cutIdx = i
  }
  if (cutIdx > lastIdx) return text

  let cutOffset = 0
  for (let i = 0; i < cutIdx; i++) cutOffset += rawLines[i]!.length + 1
  return text.slice(0, cutOffset)
}

/** Holds back trailing 1-3 `-`, `=`, or `*` chars under a paragraph, or partial `<details`/`> [!ALERT` markers. */
function holdbackTrailingBlockLine(text: string): string {
  if (!text || text.endsWith('\n')) return text
  const lastNl = text.lastIndexOf('\n')
  const lastLine = text.slice(lastNl + 1).replace(/\r$/, '')
  const prevNl = lastNl > 0 ? text.lastIndexOf('\n', lastNl - 1) : -1
  const prevLine =
    lastNl > 0 ? text.slice(prevNl + 1, lastNl).replace(/\r$/, '') : ''

  if (
    (lastLine.includes('<') && PARTIAL_DETAILS_TAG_RE.test(lastLine)) ||
    (lastLine.includes('[!') &&
      (lastNl <= 0 || !prevLine.trimStart().startsWith('>')) &&
      PARTIAL_ALERT_MARKER_RE.test(lastLine))
  ) {
    return text.slice(0, lastNl + 1)
  }

  if (
    lastNl < 0 ||
    prevLine.trim() === '' ||
    ATX_HEADING_RE.test(prevLine) ||
    THEMATIC_BREAK_RE.test(prevLine)
  ) {
    return text
  }
  const cand =
    /^ {0,3}>/.test(prevLine) && /^ {0,3}>/.test(lastLine)
      ? lastLine.replace(/^ {0,3}>[ \t]?/, '')
      : lastLine
  const lead = leadingSpaces(cand)
  return lead <= 3 && SETEXT_HOLD_RE.test(cand.slice(lead).trimEnd())
    ? text.slice(0, lastNl + 1)
    : text
}

function findOpenCodeSpanTicks(para: string): number {
  for (let i = 0; i < para.length; ) {
    if (para[i] === '\\') i += 2
    else if (para[i] === '`') {
      let ticks = 0
      while (para[i + ticks] === '`') ticks++
      const close = scanBacktickSpanEnd(para, i)
      if (close < 0) return i + ticks === para.length ? 0 : ticks
      i = close
    } else i++
  }
  return 0
}

function trimTrailingInlineMarkers(para: string): string {
  let current = para
  for (;;) {
    const trimmed = current.replace(TRAILING_WS_RE, '')
    if (!trimmed) return current
    if (trimmed.endsWith('![') && !isEscaped(trimmed, trimmed.length - 2)) {
      current = trimmed.slice(0, -2)
      continue
    }
    const last = trimmed[trimmed.length - 1]!
    if (last === '[' && !isEscaped(trimmed, trimmed.length - 1)) {
      current = trimmed.slice(0, -1)
      continue
    }
    if (last === '\\') {
      if (!isEscaped(trimmed, trimmed.length - 1)) {
        current = trimmed.slice(0, -1)
        continue
      }
      return current
    }
    if (last === '`') {
      let k = trimmed.length
      while (k > 0 && trimmed[k - 1] === '`') k--
      const before = trimmed.slice(0, k)
      if (findOpenCodeSpanTicks(before) !== trimmed.length - k) {
        current = before
        continue
      }
      return current
    }
    if (last === '*' || last === '_' || last === '~') {
      let k = trimmed.length
      while (k > 0 && trimmed[k - 1] === last) k--
      const prevCh = k > 0 ? trimmed[k - 1] : undefined
      const opening =
        k === 0 || prevCh === ' ' || prevCh === '\t' || prevCh === '\n'
      if (opening && !isEscaped(trimmed, k)) {
        if (
          last === '*' &&
          trimmed.length - k === 1 &&
          (k === 0 || prevCh === '\n')
        ) {
          return current
        }
        current = trimmed.slice(0, k)
        continue
      }
    }
    return current
  }
}

/** Skips a closed `$...$` or `$$...$$` math span starting at `pos`, or returns -1 (unclosed math) / 0 (currency). */
function skipMathSpan(para: string, pos: number): number {
  if (para[pos + 1] === '$') return findDoubleDollarClose(para, pos)
  if (
    isAsciiAlphaNum(para[pos - 1]) ||
    pos + 1 >= para.length ||
    isWhitespaceOrEof(para[pos + 1])
  ) {
    return 0
  }
  const close = findSafeInlineMathClose(para, pos)
  if (close >= 0) return close + 1
  if (isAsciiDigit(para[pos + 1])) return 0
  const rest = para.slice(pos)
  return ENV_VAR_PREFIX_RE.test(rest) && !/[\\^{}]/.test(rest) ? 0 : -1
}

function pendingLinkCloser(para: string): string {
  let lastDest = -1
  let lastOpenBracket = -1
  for (let i = 0; i < para.length; ) {
    const ch = para[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      const close = scanBacktickSpanEnd(para, i)
      if (close < 0) return ''
      i = close
      continue
    }
    if (ch === '$') {
      const next = skipMathSpan(para, i)
      if (next < 0) return ''
      if (next > 0) {
        i = next
        continue
      }
    }
    if (ch === '[' && para[i - 1] !== '!') {
      lastOpenBracket = i
    } else if (
      ch === ']' &&
      para[i + 1] === '(' &&
      lastOpenBracket >= 0 &&
      !para.slice(lastOpenBracket + 1, i).includes('\n')
    ) {
      lastDest = i + 2
      i += 2
      continue
    }
    i++
  }
  if (lastDest < 0) return ''
  const rest = para.slice(lastDest)
  if (rest.startsWith('<')) {
    return rest.includes('>') || rest.includes('\n') ? '' : '>)'
  }
  let depth = 0
  for (let j = 0; j < rest.length; j++) {
    const ch = rest[j]!
    if (ch === '\\') j++
    else if (ch === '(') depth++
    else if (ch === ')') {
      if (depth === 0) return ''
      depth--
    } else if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r')
      return ''
  }
  return ')'.repeat(depth + 1)
}

type DelimiterEntry = { char: '*' | '_' | '~'; len: number }

function findOpenerIndex(
  stack: readonly DelimiterEntry[],
  ch: '*' | '_' | '~',
): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i]!.char === ch) return i
  }
  return -1
}

function computeEmphasisAndStrikeClosers(para: string): string {
  const stack: DelimiterEntry[] = []
  let lineStart = true
  const coreEnd = para.replace(TRAILING_WS_RE, '').length

  for (let i = 0; i < coreEnd; ) {
    const ch = para[i]!
    if (ch === '\n') {
      lineStart = true
      i++
      continue
    }
    if (ch === '\\') {
      lineStart = false
      i += 2
      continue
    }
    if (ch === '`') {
      lineStart = false
      const close = scanBacktickSpanEnd(para, i)
      if (close < 0) break
      i = close
      continue
    }
    if (ch === ']' && para[i + 1] === '(') {
      lineStart = false
      const afterLink = skipLinkDestination(para, i + 1)
      if (afterLink > 0) {
        i = afterLink
        continue
      }
    }
    if (ch === '<') {
      lineStart = false
      const afterAuto = skipAutolink(para, i, true)
      if (afterAuto > 0) {
        i = afterAuto
        continue
      }
    }
    if (ch === '$') {
      lineStart = false
      const next = skipMathSpan(para, i)
      if (next < 0) break
      i = next > 0 ? next : i + 1
      continue
    }

    if (ch === '*' || ch === '_' || ch === '~') {
      let run = 0
      while (i + run < coreEnd && para[i + run] === ch) run++
      const before = i > 0 ? para[i - 1] : undefined
      const after = i + run < coreEnd ? para[i + run] : undefined
      const atLineStart = lineStart
      lineStart = false

      if (
        atLineStart &&
        ch === '*' &&
        run === 1 &&
        (after === ' ' || after === '\t')
      ) {
        i += run
        continue
      }
      if (ch === '~') {
        if (run === 1) {
          const top = stack[stack.length - 1]
          if (i + run === coreEnd && top?.char === '~' && top.len === 2)
            top.len = 1
        } else if (run === 2) {
          const idx = findOpenerIndex(stack, '~')
          if (idx >= 0) stack.splice(idx, 1)
          else stack.push({ char: '~', len: 2 })
        }
        i += run
        continue
      }
      if (
        ch === '*' &&
        run === 1 &&
        isAsciiAlphaNum(before) &&
        isAsciiAlphaNum(after) &&
        !stack.some((entry) => entry.char === '*' && entry.len % 2 === 1)
      ) {
        i += run
        continue
      }

      const beforeWs = isWhitespaceOrEof(before)
      const afterWs = isWhitespaceOrEof(after)
      const beforePunct = isPunctuation(before)
      const afterPunct = isPunctuation(after)
      const leftFlanking = !afterWs && (!afterPunct || beforeWs || beforePunct)
      const rightFlanking = !beforeWs && (!beforePunct || afterWs || afterPunct)
      const canOpen =
        ch === '_'
          ? leftFlanking && (!rightFlanking || beforePunct)
          : leftFlanking
      const canClose =
        ch === '_'
          ? rightFlanking && (!leftFlanking || afterPunct)
          : rightFlanking

      const top = stack[stack.length - 1]
      if (
        run === 1 &&
        i + run === coreEnd &&
        rightFlanking &&
        top?.char === ch &&
        top.len >= 2
      ) {
        top.len -= 1
        i += run
        continue
      }

      let remaining = run
      if (canClose) {
        while (remaining > 0) {
          const matchIdx = findOpenerIndex(stack, ch)
          if (matchIdx < 0) break
          const opener = stack[matchIdx]!
          const take =
            opener.len >= 2 && remaining >= 2
              ? 2
              : Math.min(opener.len, remaining)
          opener.len -= take
          remaining -= take
          stack.splice(opener.len === 0 ? matchIdx : matchIdx + 1)
        }
      }
      if (remaining > 0 && canOpen)
        stack.push({ char: ch, len: Math.min(remaining, 3) })
      i += run
      continue
    }

    if (ch !== ' ' && ch !== '\t') lineStart = false
    i++
  }

  let closers = ''
  for (let s = stack.length - 1; s >= 0; s--) {
    closers += stack[s]!.char.repeat(stack[s]!.len)
  }
  return closers
}

/**
 * Applies streaming holdback and non-destructive inline syntax healing to a
 * live plain-Markdown tail (`live === true`). Committed source is never mutated.
 */
export function healStreamingMarkdownTail(
  rawTail: string,
): StreamingHealResult {
  if (!rawTail) return { sourceText: '', healedText: '', sourceLen: 0 }

  let source = holdbackIncompleteFenceTail(rawTail)
  if (!source) return { sourceText: '', healedText: '', sourceLen: 0 }

  const ctx = inspectTailBlockState(source)
  if (ctx.inFence || ctx.inMathBlock || ctx.inIndentedCode) {
    return { sourceText: source, healedText: source, sourceLen: source.length }
  }

  source = holdbackTrailingBlockLine(holdbackTableHeaderTail(source))
  if (!source) return { sourceText: '', healedText: '', sourceLen: 0 }
  if (/\n[ \t]*\r?\n[ \t]*$/.test(source)) {
    return { sourceText: source, healedText: source, sourceLen: source.length }
  }

  const paraStart = Math.min(ctx.activeParaStart, source.length)
  const prefix = source.slice(0, paraStart)
  const rawPara = source.slice(paraStart)
  const trimmedPara = trimTrailingInlineMarkers(rawPara)
  const sourceText =
    trimmedPara === rawPara ? source : `${prefix}${trimmedPara}`

  if (!trimmedPara.trim()) {
    return { sourceText, healedText: sourceText, sourceLen: sourceText.length }
  }

  let healedPara = trimmedPara
  const linkSuffix = pendingLinkCloser(healedPara)
  if (linkSuffix) healedPara += linkSuffix

  const openTicks = findOpenCodeSpanTicks(healedPara)
  if (openTicks > 0) {
    let trailingTicks = 0
    while (
      trailingTicks < healedPara.length &&
      healedPara[healedPara.length - 1 - trailingTicks] === '`'
    ) {
      trailingTicks++
    }
    healedPara += '`'.repeat(
      trailingTicks > 0 && trailingTicks < openTicks
        ? openTicks - trailingTicks
        : openTicks,
    )
  }

  const emphasisSuffix = computeEmphasisAndStrikeClosers(healedPara)
  if (emphasisSuffix) {
    const wsMatch = TRAILING_WS_RE.exec(healedPara)
    healedPara = wsMatch
      ? `${healedPara.slice(0, -wsMatch[0].length)}${emphasisSuffix}${wsMatch[0]}`
      : `${healedPara}${emphasisSuffix}`
  }

  return {
    sourceText,
    healedText:
      healedPara === trimmedPara ? sourceText : `${prefix}${healedPara}`,
    sourceLen: sourceText.length,
  }
}

/**
 * Returns the normalized `http://` or `https://` URL when an inline code span
 * contains strictly a single valid web URL, otherwise `null`.
 */
export function parseInlineCodeUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    /\s/.test(trimmed) ||
    CONTROL_CHAR_RE.test(trimmed) ||
    !/^https?:\/\//i.test(trimmed) ||
    !URL.canParse(trimmed)
  ) {
    return null
  }
  const url = new URL(trimmed)
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname
    ? url.href
    : null
}

/** Escapes a single CSV field per RFC 4180. */
export function escapeCsvCell(value: string): string {
  return value.includes(',') ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r')
    ? `"${value.replaceAll('"', '""')}"`
    : value
}

/** Serializes tabular rows into an RFC 4180 CSV string with CRLF line endings. */
export function rowsToRfc4180Csv(rows: readonly (readonly string[])[]): string {
  return rows.length === 0
    ? ''
    : `${rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n')}\r\n`
}
