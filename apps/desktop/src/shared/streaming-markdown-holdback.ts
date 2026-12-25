/**
 * Block-level streaming holdback helpers for plain Markdown:
 * - Container-aware open-fence / display-math / indented-code context detection
 * - GFM table-header holdback (`heldTableRow`) until delimiter row arrives
 * - Setext-underline holdback (1-3 `-`, `=`, `*` chars under a paragraph)
 * - Partial `<details>`/`<summary>` and `> [!ALERT` marker holdback
 *
 * Zero React, DOM, or Node imports.
 */

import {
  type FenceMarker,
  isMatchingFenceClose,
  MATH_BLOCK_FENCE_RE,
  matchOpeningFence,
} from './streaming-markdown-split.ts'

const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/
const THEMATIC_BREAK_RE =
  /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const PARTIAL_DETAILS_TAG_RE =
  /^ {0,3}<\/?(?:de(?:t(?:a(?:i(?:l(?:s(?:\s[^>\n]*)?)?)?)?)?)?|su(?:m(?:m(?:a(?:r(?:y(?:\s[^>\n]*)?)?)?)?)?)?)$/i
const PARTIAL_ALERT_MARKER_RE =
  /^ {0,3}>[ \t]*\[!(?:n(?:o(?:t(?:e)?)?)?|t(?:i(?:p)?)?|i(?:m(?:p(?:o(?:r(?:t(?:a(?:n(?:t)?)?)?)?)?)?)?)?|w(?:a(?:r(?:n(?:i(?:n(?:g)?)?)?)?)?)?|c(?:a(?:u(?:t(?:i(?:o(?:n)?)?)?)?)?)?)?$/i
const GFM_DELIM_CELL_RE = /^:?-+:?$/
const SETEXT_HOLD_RE = /^(?:-{1,3}|={1,3}|\*{1,3})$/

export function isEscaped(text: string, index: number): boolean {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) count++
  return (count & 1) === 1
}

function expandTabsForIndent(line: string): string {
  if (!line.includes('\t')) return line
  let out = ''
  let col = 0
  for (const ch of line) {
    if (ch === '\t') {
      const w = 4 - (col % 4)
      out += ' '.repeat(w)
      col += w
    } else {
      out += ch
      col++
    }
  }
  return out
}

/** Strips active blockquote (`> `) and list indentation layers to inspect inner fence lines. */
function stripContainerPrefixes(
  rawLine: string,
  listIndents: number[],
): { readonly inner: string; readonly quoteDepth: number } {
  const line = expandTabsForIndent(rawLine)
  let pos = 0
  let quoteDepth = 0
  let listIdx = 0
  for (;;) {
    let lead = 0
    while (pos + lead < line.length && line[pos + lead] === ' ') lead++
    if (lead <= 3 && line[pos + lead] === '>') {
      pos += lead + 1
      if (line[pos] === ' ') pos++
      quoteDepth++
      continue
    }
    if (listIdx < listIndents.length && lead >= listIndents[listIdx]!) {
      pos += listIndents[listIdx]!
      listIdx++
      continue
    }
    if (line.slice(pos).trim() !== '') {
      listIndents.length = listIdx
    }
    break
  }
  const rest = line.slice(pos)
  const markerMatch = /^( {0,3}(?:[-*+]|\d{1,9}[.)]))( +|$)/.exec(rest)
  if (markerMatch && !THEMATIC_BREAK_RE.test(rest.trimEnd())) {
    const markerWidth = markerMatch[1]!.length
    const gap = markerMatch[2]!.length
    const contentIndent = markerWidth + (gap === 0 || gap > 4 ? 1 : gap)
    listIndents.push(contentIndent)
    return {
      inner: rest.slice(markerWidth + (gap > 4 ? 1 : gap)),
      quoteDepth,
    }
  }
  return { inner: rest, quoteDepth }
}

export function inspectTailBlockState(text: string): {
  readonly inFence: boolean
  readonly inMathBlock: boolean
  readonly inIndentedCode: boolean
  readonly activeParaStart: number
} {
  let fence: {
    marker: FenceMarker
    quoteDepth: number
    listDepth: number
  } | null = null
  let inMathBlock = false
  let lastLineIndentedCode = false
  let prevBlank = true
  let activeParaStart = 0
  const listIndents: number[] = []
  let pos = 0

  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos)
    const lineEnd = nl < 0 ? text.length : nl
    const nextPos = nl < 0 ? text.length + 1 : nl + 1
    const contentEnd =
      lineEnd > pos && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd
    const line = text.slice(pos, contentEnd)
    const { inner, quoteDepth } = stripContainerPrefixes(line, listIndents)

    if (fence) {
      if (
        quoteDepth < fence.quoteDepth ||
        (inner.trim() !== '' && listIndents.length < fence.listDepth)
      ) {
        fence = null
        activeParaStart = pos
      } else if (isMatchingFenceClose(fence.marker, inner)) {
        fence = null
        activeParaStart = Math.min(nextPos, text.length)
        lastLineIndentedCode = false
        prevBlank = false
        if (nl < 0) break
        pos = nextPos
        continue
      } else {
        lastLineIndentedCode = false
        if (nl < 0) break
        pos = nextPos
        continue
      }
    }

    if (inMathBlock) {
      if (MATH_BLOCK_FENCE_RE.test(inner)) {
        inMathBlock = false
        activeParaStart = Math.min(nextPos, text.length)
      }
      lastLineIndentedCode = false
    } else {
      const open = matchOpeningFence(inner)
      if (open) {
        fence = { marker: open, quoteDepth, listDepth: listIndents.length }
        lastLineIndentedCode = false
        prevBlank = false
      } else if (MATH_BLOCK_FENCE_RE.test(inner)) {
        inMathBlock = true
        lastLineIndentedCode = false
        prevBlank = false
      } else if (inner.trim() === '') {
        prevBlank = true
        lastLineIndentedCode = false
        activeParaStart = Math.min(nextPos, text.length)
      } else {
        if ((prevBlank || lastLineIndentedCode) && inner.startsWith('    ')) {
          lastLineIndentedCode = true
        } else {
          lastLineIndentedCode = false
        }
        prevBlank = false
      }
    }

    if (nl < 0) break
    pos = nextPos
  }

  return {
    inFence: fence !== null,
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
    if (trimmed[i] === '\\') {
      i++
      continue
    }
    if (trimmed[i] === '|') {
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
  if (delimCells.length === 0) return false
  for (const cell of delimCells) {
    if (!GFM_DELIM_CELL_RE.test(cell)) return false
  }
  const headerCells = splitGfmTableRowCells(headerLine)
  return headerCells.length > 0 && headerCells.length === delimCells.length
}

/** Holds back trailing `|`-prefixed table header line(s) until `|---|` arrives. */
export function holdbackTableHeaderTail(text: string): string {
  if (!text.includes('|')) return text
  const rawLines = text.split('\n')
  const hasTrailingEmpty =
    rawLines.length > 1 && rawLines[rawLines.length - 1] === ''
  const lastIdx = hasTrailingEmpty ? rawLines.length - 2 : rawLines.length - 1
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
    const content = rawLines[i]!.replace(/\r$/, '').trimStart()
    if (!content.startsWith('|')) break
    cutIdx = i
  }
  if (cutIdx > lastIdx) return text

  let cutOffset = 0
  for (let i = 0; i < cutIdx; i++) cutOffset += rawLines[i]!.length + 1
  return text.slice(0, cutOffset)
}

/** Holds back trailing 1-3 `-`, `=`, or `*` chars on a line under a paragraph. */
export function holdbackSetextUnderlineTail(text: string): string {
  if (!text || text.endsWith('\n')) return text
  const lastNl = text.lastIndexOf('\n')
  if (lastNl < 0) return text
  const lastLine = text.slice(lastNl + 1).replace(/\r$/, '')
  const prevNl = text.lastIndexOf('\n', lastNl - 1)
  const prevLine = text.slice(prevNl + 1, lastNl).replace(/\r$/, '')
  if (
    prevLine.trim() === '' ||
    ATX_HEADING_RE.test(prevLine) ||
    THEMATIC_BREAK_RE.test(prevLine)
  ) {
    return text
  }

  let cand = lastLine
  if (/^ {0,3}>/.test(prevLine) && /^ {0,3}>/.test(cand)) {
    cand = cand.replace(/^ {0,3}>[ \t]?/, '')
  }

  let lead = 0
  while (lead < cand.length && cand[lead] === ' ') lead++
  if (lead > 3) return text
  if (!SETEXT_HOLD_RE.test(cand.slice(lead).trimEnd())) return text
  return text.slice(0, lastNl + 1)
}

/** Holds back partial `<details`/`<summary` or `> [!ALERT` markers at EOF. */
export function holdbackPartialTagOrAlertTail(text: string): string {
  if (text.endsWith('\n')) return text
  const lastNl = text.lastIndexOf('\n')
  const lastLine = text.slice(lastNl + 1).replace(/\r$/, '')
  const startsNewBlockquote =
    lastNl <= 0 ||
    !text
      .slice(text.lastIndexOf('\n', lastNl - 1) + 1, lastNl)
      .trimStart()
      .startsWith('>')
  if (
    (lastLine.includes('<') && PARTIAL_DETAILS_TAG_RE.test(lastLine)) ||
    (lastLine.includes('[!') &&
      startsNewBlockquote &&
      PARTIAL_ALERT_MARKER_RE.test(lastLine))
  ) {
    return text.slice(0, lastNl + 1)
  }
  return text
}
