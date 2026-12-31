/**
 * Unified pure CommonMark streaming scanner primitives shared across streaming
 * holdback/healing, O(delta) block splitting, host display-projection, plain-text
 * conversion, and Intelligent UI MDX scanning.
 *
 * Strictly zero React, DOM, Electron, or Node imports.
 */

export const MATH_BLOCK_FENCE_RE = /^ {0,3}\$\$[ \t]*$/
export const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/
export const THEMATIC_BREAK_RE =
  /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/

const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const PARTIAL_OPENER_RE = /^ {0,3}(?:`{1,2}|~{1,2})$/
const CLOSE_PREFIX_RE = /^ {0,3}(`+|~+)[ \t]*$/
const RAW_OPEN_RE = /^(`{3,}|~{3,})(.*)$/
const RAW_HEADING_RE = /^#{1,6}(?:[ \t]|$)/
const RAW_THEMATIC_BREAK_RE =
  /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/

type FenceChar = '`' | '~'
export type FenceMarker = { readonly char: FenceChar; readonly len: number }
export type LineSlice = {
  readonly start: number
  readonly end: number
  readonly next: number
  readonly hasNewline: boolean
  readonly content: string
}

type Container =
  | { readonly kind: 'quote' }
  | { readonly kind: 'list'; readonly indent: number; empty: boolean }
type ActiveFence = FenceMarker & { readonly containerDepth: number }

export type ContainerFenceState = {
  containers: Container[]
  fence: ActiveFence | null
  afterBlank: boolean
  paragraphOpen: boolean
}

export type ScannedFenceLine =
  | {
      readonly kind: 'fence-open'
      readonly char: FenceChar
      readonly len: number
      readonly info: string
      readonly containerDepth: number
      readonly inner: string
    }
  | {
      readonly kind: 'fence-body'
      readonly containerDepth: number
      readonly inner: string
    }
  | {
      readonly kind: 'fence-close'
      readonly containerDepth: number
      readonly inner: string
    }
  | {
      readonly kind: 'prose'
      readonly containerDepth: number
      readonly inner: string
      readonly closedPriorFence: boolean
    }

// ---------------------------------------------------------------------------
// Character, escape, tab-expansion, and zero-alloc line primitives
// ---------------------------------------------------------------------------

export const isAsciiDigit = (ch: string | undefined): boolean =>
  Boolean(ch && ch >= '0' && ch <= '9')

const isAsciiLetter = (ch: string | undefined): boolean =>
  Boolean(ch && ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')))

export const isAsciiAlphaNum = (ch: string | undefined): boolean =>
  isAsciiLetter(ch) || isAsciiDigit(ch)

const isSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\t'

const isWhitespace = (ch: string | undefined): boolean =>
  ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'

export const isWhitespaceOrEof = (ch: string | undefined): boolean =>
  ch === undefined || isWhitespace(ch)

function isBlankLine(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (!isSpace(text[i])) return false
  return true
}

export function isEscaped(text: string, index: number): boolean {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) count++
  return (count & 1) === 1
}

/** Expands tabs at 4-column stops so indentation matches CommonMark. */
function expandTabs(line: string): string {
  if (!line.includes('\t')) return line
  let out = ''
  let col = 0
  for (const ch of line) {
    if (ch === '\t') {
      const width = 4 - (col % 4)
      out += ' '.repeat(width)
      col += width
    } else {
      out += ch
      col += 1
    }
  }
  return out
}

export function leadingSpaces(line: string, from = 0): number {
  let i = from
  while (i < line.length && line[i] === ' ') i++
  return i - from
}

/** Reads the line starting at `start` without allocating a full `split('\n')` array. */
export function readLineAt(text: string, start: number): LineSlice {
  const nl = text.indexOf('\n', start)
  const rawEnd = nl < 0 ? text.length : nl
  const end = rawEnd > start && text[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd
  return {
    start,
    end,
    next: nl < 0 ? text.length : nl + 1,
    hasNewline: nl >= 0,
    content: text.slice(start, end),
  }
}

// ---------------------------------------------------------------------------
// Top-level fence matchers & container-aware CommonMark state machine
// ---------------------------------------------------------------------------

function parseRawFenceOpen(
  rest: string,
): (FenceMarker & { readonly info: string }) | null {
  const match = RAW_OPEN_RE.exec(rest)
  if (!match) return null
  const marker = match[1]!
  const info = match[2] ?? ''
  if (marker[0] === '`' && info.includes('`')) return null
  return { char: marker[0] as FenceChar, len: marker.length, info: info.trim() }
}

export function matchOpeningFence(line: string): FenceMarker | null {
  const lead = leadingSpaces(line)
  if (lead > 3) return null
  const ch = line[lead]
  if (ch !== '`' && ch !== '~') return null
  return parseRawFenceOpen(line.slice(lead))
}

export function isMatchingFenceClose(
  fence: FenceMarker,
  line: string,
): boolean {
  const lead = leadingSpaces(line)
  if (lead > 3 || line[lead] !== fence.char) return false
  const close = FENCE_CLOSE_RE.exec(line)
  return Boolean(close && close[1]!.length >= fence.len)
}

function matchQuoteMarker(line: string, pos: number): number {
  const spaces = leadingSpaces(line, pos)
  if (spaces > 3 || line[pos + spaces] !== '>') return -1
  const next = pos + spaces + 1
  return next < line.length && isSpace(line[next]) ? next + 1 : next
}

function matchListMarker(
  line: string,
  pos: number,
): { contentIndent: number; contentStart: number } | null {
  const lead = leadingSpaces(line, pos)
  if (lead > 3) return null
  const marker = pos + lead
  const ch = line[marker]
  let markerLen = ch === '-' || ch === '+' || ch === '*' ? 1 : 0
  if (!markerLen && isAsciiDigit(ch)) {
    let digits = 0
    while (digits < 9 && isAsciiDigit(line[marker + digits])) digits++
    const delim = line[marker + digits]
    if (delim === '.' || delim === ')') markerLen = digits + 1
  }
  if (!markerLen) return null
  const after = marker + markerLen
  if (line[after] !== undefined && !isSpace(line[after])) return null
  if (RAW_THEMATIC_BREAK_RE.test(line.slice(marker).trimEnd())) return null
  let j = after
  while (j < line.length && isSpace(line[j])) j++
  const spaces = j - after
  return spaces === 0
    ? { contentIndent: lead + markerLen + 1, contentStart: after }
    : spaces <= 4
      ? { contentIndent: lead + markerLen + spaces, contentStart: j }
      : { contentIndent: lead + markerLen + 1, contentStart: after + 1 }
}

function startsNewBlock(line: string, pos: number): boolean {
  const spaces = leadingSpaces(line, pos)
  if (spaces > 3) return false
  const rest = line.slice(pos + spaces)
  return (
    rest.startsWith('>') ||
    RAW_OPEN_RE.test(rest) ||
    RAW_HEADING_RE.test(rest) ||
    RAW_THEMATIC_BREAK_RE.test(rest.trimEnd()) ||
    matchListMarker(line, pos) !== null
  )
}

function parseNewContainers(line: string, start: number) {
  const containers: Container[] = []
  let pos = start
  for (;;) {
    const quote = matchQuoteMarker(line, pos)
    if (quote >= 0) {
      containers.push({ kind: 'quote' })
      pos = quote
      continue
    }
    const list = matchListMarker(line, pos)
    if (!list) return { containers, pos }
    containers.push({
      kind: 'list',
      indent: list.contentIndent,
      empty: isBlankLine(line.slice(list.contentStart)),
    })
    pos = list.contentStart
  }
}

function matchFrames(
  line: string,
  containers: readonly Container[],
  afterBlank: boolean,
  paragraphOpen: boolean,
) {
  let pos = 0
  const matched: Container[] = []
  for (let i = 0; i < containers.length; i++) {
    const frame = containers[i]!
    if (isBlankLine(line.slice(pos))) {
      if (frame.kind === 'quote' || frame.empty) {
        return { matched, pos, lazy: false }
      }
      matched.push(frame)
      continue
    }
    if (frame.kind === 'quote') {
      const next = matchQuoteMarker(line, pos)
      if (next >= 0) {
        matched.push(frame)
        pos = next
        continue
      }
    } else if (leadingSpaces(line, pos) >= frame.indent) {
      matched.push(frame)
      pos += frame.indent
      continue
    }
    if (!afterBlank && paragraphOpen && !startsNewBlock(line, pos)) {
      return { matched: matched.concat(containers.slice(i)), pos, lazy: true }
    }
    return { matched, pos, lazy: false }
  }
  return { matched, pos, lazy: false }
}

function markHasContent(containers: Container[]): void {
  for (let i = 0; i < containers.length; i++) {
    const frame = containers[i]!
    if (frame.kind === 'list' && frame.empty) {
      containers[i] = { kind: 'list', indent: frame.indent, empty: false }
    }
  }
}

export function createContainerFenceState(): ContainerFenceState {
  return {
    containers: [],
    fence: null,
    afterBlank: false,
    paragraphOpen: false,
  }
}

/**
 * Advances container-aware CommonMark blockquote/list/tab/fence state by one line
 * and classifies the line for streaming holdback, tail inspection, and splitting.
 */
export function stepContainerFenceLine(
  state: ContainerFenceState,
  rawLine: string,
): ScannedFenceLine {
  const line = expandTabs(
    rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine,
  )
  const match = matchFrames(
    line,
    state.containers,
    state.afterBlank,
    state.paragraphOpen,
  )
  let closedPriorFence = false
  if (state.fence) {
    if (!match.lazy && match.matched.length === state.containers.length) {
      state.containers = match.matched
      const inner = line.slice(match.pos)
      const depth = state.fence.containerDepth
      const blank = isBlankLine(inner)
      state.afterBlank = blank
      state.paragraphOpen = false
      if (
        !blank &&
        leadingSpaces(inner) <= 3 &&
        isMatchingFenceClose(state.fence, inner)
      ) {
        state.fence = null
        return { kind: 'fence-close', containerDepth: depth, inner }
      }
      return { kind: 'fence-body', containerDepth: depth, inner }
    }
    state.fence = null
    closedPriorFence = true
  }
  const prose = (
    containerDepth: number,
    inner: string,
    closedPriorFence: boolean,
  ): ScannedFenceLine => ({
    kind: 'prose',
    containerDepth,
    inner,
    closedPriorFence,
  })
  if (match.lazy) {
    const lazyContainers = match.matched.slice()
    markHasContent(lazyContainers)
    state.containers = lazyContainers
    state.afterBlank = false
    state.paragraphOpen = true
    return prose(lazyContainers.length, line.slice(match.pos), closedPriorFence)
  }
  const parsed = parseNewContainers(line, match.pos)
  const containers = match.matched.concat(parsed.containers)
  const inner = line.slice(parsed.pos)
  state.containers = containers
  if (isBlankLine(inner)) {
    state.afterBlank = true
    state.paragraphOpen = false
    return prose(containers.length, inner, closedPriorFence)
  }
  markHasContent(containers)
  state.afterBlank = false
  const lead = leadingSpaces(inner)
  const firstCh = inner[lead]
  const open =
    lead <= 3 && (firstCh === '`' || firstCh === '~')
      ? parseRawFenceOpen(inner.slice(lead))
      : null
  if (open) {
    state.fence = {
      char: open.char,
      len: open.len,
      containerDepth: containers.length,
    }
    state.paragraphOpen = false
    return {
      kind: 'fence-open',
      ...open,
      containerDepth: containers.length,
      inner,
    }
  }
  state.paragraphOpen =
    firstCh !== '#' || !RAW_HEADING_RE.test(inner.slice(lead))
  return prose(containers.length, inner, closedPriorFence)
}

function shouldHoldLastLine(state: ContainerFenceState, line: string): boolean {
  const expanded = expandTabs(line)
  const match = matchFrames(
    expanded,
    state.containers,
    state.afterBlank,
    state.paragraphOpen,
  )
  if (
    state.fence &&
    !match.lazy &&
    match.matched.length === state.containers.length
  ) {
    const close = CLOSE_PREFIX_RE.exec(expanded.slice(match.pos))
    return Boolean(
      close &&
        close[1]![0] === state.fence.char &&
        close[1]!.length < state.fence.len,
    )
  }
  const inner = match.lazy
    ? expanded.slice(match.pos)
    : expanded.slice(parseNewContainers(expanded, match.pos).pos)
  const lead = leadingSpaces(inner)
  return (
    !isBlankLine(inner) &&
    lead <= 3 &&
    (parseRawFenceOpen(inner.slice(lead)) !== null ||
      PARTIAL_OPENER_RE.test(inner))
  )
}

/**
 * Holds back an unfinished opening-fence header or incomplete closing-fence
 * prefix at the tail of live streaming Markdown (O(1) fast path when the final
 * line contains neither backticks nor tildes).
 */
export function holdbackIncompleteFenceTail(text: string): string {
  if (!text) return text
  const lastNl = text.lastIndexOf('\n')
  const lastStart = lastNl < 0 ? 0 : lastNl + 1
  const lastEnd =
    text.length > lastStart && text[text.length - 1] === '\r'
      ? text.length - 1
      : text.length
  if (lastEnd <= lastStart) return text
  const lastLine = text.slice(lastStart, lastEnd)
  if (!lastLine.includes('`') && !lastLine.includes('~')) return text

  const state = createContainerFenceState()
  for (let pos = 0; lastNl >= 0 && pos <= lastNl; ) {
    const nl = text.indexOf('\n', pos)
    const end = nl > pos && text[nl - 1] === '\r' ? nl - 1 : nl
    stepContainerFenceLine(state, text.slice(pos, end))
    pos = nl + 1
  }
  return shouldHoldLastLine(state, lastLine) ? text.slice(0, lastStart) : text
}

/** Replaces every line inside top-level or container-nested code fences with an empty line. */
export function stripContainerFencedLines(source: string): string {
  if (!source.includes('```') && !source.includes('~~~')) return source
  const state = createContainerFenceState()
  return source
    .split('\n')
    .map((line) =>
      stepContainerFenceLine(state, line).kind === 'prose' ? line : '',
    )
    .join('\n')
}

/** Returns line indices inside any container-aware code fence in `text`. */
export function collectContainerFencedLineIndices(
  text: string,
): ReadonlySet<number> {
  if (!text.includes('```') && !text.includes('~~~')) return new Set()
  const state = createContainerFenceState()
  const indices = new Set<number>()
  for (let pos = 0, idx = 0; pos <= text.length; idx++) {
    const slice = readLineAt(text, pos)
    if (stepContainerFenceLine(state, slice.content).kind !== 'prose') {
      indices.add(idx)
    }
    if (!slice.hasNewline) break
    pos = slice.next
  }
  return indices
}

/** Iterates unfenced, non-math top-level lines inside a Markdown block. */
export function visitUnfencedLines(
  blockText: string,
  onLine: (line: string) => void,
): void {
  let fence: FenceMarker | null = null
  let inMathBlock = false
  for (let pos = 0; pos < blockText.length; ) {
    const slice = readLineAt(blockText, pos)
    pos = slice.next
    const line = slice.content
    if (fence) {
      if (isMatchingFenceClose(fence, line)) fence = null
    } else if (inMathBlock) {
      if (MATH_BLOCK_FENCE_RE.test(line)) inMathBlock = false
    } else {
      const open = matchOpeningFence(line)
      if (open) fence = open
      else if (MATH_BLOCK_FENCE_RE.test(line)) inMathBlock = true
      else onLine(line)
    }
  }
}

// ---------------------------------------------------------------------------
// Inline backtick spans, currency-safe math, links, and reference labels
// ---------------------------------------------------------------------------

function scanBacktickCore(
  text: string,
  openPos: number,
  stopAtBlankLine: boolean,
) {
  let ticks = 0
  while (text[openPos + ticks] === '`') ticks++
  for (let i = openPos + ticks; i < text.length; ) {
    if (text[i] === '`') {
      let run = 0
      while (text[i + run] === '`') run++
      if (run === ticks) return { closed: true, pos: i + run }
      i += run
      continue
    }
    if (stopAtBlankLine && text[i] === '\n' && text[i + 1] === '\n') {
      return { closed: false, pos: i }
    }
    i++
  }
  return { closed: false, pos: text.length }
}

/** Finds the index right after a closed inline code span starting at `openPos`, or `-1` if unclosed. */
export function scanBacktickSpanEnd(text: string, openPos: number): number {
  const res = scanBacktickCore(text, openPos, false)
  return res.closed ? res.pos : -1
}

/** Skips over an inline backtick code span; unclosed streaming spans stop at `\n\n` or EOF. */
export function skipStreamingCodeSpan(source: string, pos: number): number {
  return scanBacktickCore(source, pos, true).pos
}

function advanceInlineEscapeOrCode(line: string, i: number): number {
  if (line[i] === '\\') return i + 2
  if (line[i] !== '`') return -1
  const end = scanBacktickSpanEnd(line, i)
  if (end > 0) return end
  let next = i
  while (line[next] === '`') next++
  return next
}

/** Collects `[start, end)` ranges of closed inline backtick spans on a single line in O(N) time. */
export function collectInlineCodeRanges(
  line: string,
  respectBackslash = true,
): Array<readonly [number, number]> {
  if (!line.includes('`')) return []
  const ranges: Array<readonly [number, number]> = []
  const unclosedTickLens = new Set<number>()
  for (let i = 0; i < line.length; ) {
    if (respectBackslash && line[i] === '\\') {
      i += 2
      continue
    }
    if (line[i] === '`') {
      let ticks = 0
      while (line[i + ticks] === '`') ticks++
      if (!unclosedTickLens.has(ticks)) {
        const end = scanBacktickSpanEnd(line, i)
        if (end > 0) {
          ranges.push([i, end])
          i = end
          continue
        }
        unclosedTickLens.add(ticks)
      }
      i += ticks
      continue
    }
    i++
  }
  return ranges
}

/** Strips or space-masks closed inline backtick code spans on a single line. */
export function replaceInlineCodeSpans(
  line: string,
  mode: 'strip' | 'space',
): string {
  const ranges = collectInlineCodeRanges(line, false)
  if (ranges.length === 0) return line
  let out = ''
  let cursor = 0
  for (const [start, end] of ranges) {
    out += line.slice(cursor, start)
    if (mode === 'space') out += ' '.repeat(end - start)
    cursor = end
  }
  return out + line.slice(cursor)
}

/** Finds the index right after a closing `$$` starting at `start`, or `-1` if unclosed. */
export function findDoubleDollarClose(text: string, start: number): number {
  for (let i = start + 2; i + 1 < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '$' && text[i + 1] === '$') return i + 2
  }
  return -1
}

/**
 * Scans forward from an opening single `$` at `start` to find a valid,
 * currency-safe closing single `$` within the same paragraph.
 * Returns the closing `$` index, or `-1` when the opener is plain text/currency.
 */
export function findSafeInlineMathClose(text: string, start: number): number {
  if (
    isAsciiAlphaNum(text[start - 1]) ||
    start + 1 >= text.length ||
    isWhitespace(text[start + 1])
  ) {
    return -1
  }
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '\n') {
      let next = i + 1
      while (isSpace(text[next]) || text[next] === '\r') next++
      if (text[next] === '\n') return -1
      continue
    }
    if (ch === '`') {
      if (scanBacktickSpanEnd(text, i) !== -1) return -1
      continue
    }
    if (ch !== '$') continue
    const prev = text[i - 1]
    const next = text[i + 1]
    if (
      next === '$' ||
      isWhitespace(prev) ||
      isAsciiDigit(next) ||
      ((prev === '/' || prev === ':' || prev === '=' || prev === '@') &&
        isAsciiLetter(next)) ||
      ((prev === '(' || prev === '[') &&
        (i - 2 <= start || isWhitespace(text[i - 2])))
    ) {
      return -1
    }
    return i
  }
  return -1
}

/** Skips past a Markdown inline link destination starting at `(` (`openParenIdx`). */
export function skipLinkDestination(
  text: string,
  openParenIdx: number,
  stopOnSpace = false,
): number {
  let i = openParenIdx + 1
  if (stopOnSpace) while (isSpace(text[i])) i++
  if (text[i] === '<') {
    i++
    if (stopOnSpace) {
      const gt = text.indexOf('>', i)
      return gt >= i && !text.slice(i, gt).includes('\n') ? gt + 1 : -1
    }
    while (i < text.length) {
      if (text[i] === '\\') i += 2
      else if (text[i++] === '>') break
    }
  }
  let depth = 0
  for (; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\\') i++
    else if (ch === '(') depth++
    else if (ch === ')') {
      if (depth === 0) return i + 1
      depth--
    } else if (ch === '\n') return -1
    else if (stopOnSpace && isSpace(ch) && depth === 0) return i
  }
  return -1
}

/** Skips past a CommonMark autolink `<scheme:...>` starting at `<` (`ltIdx`). */
export function skipAutolink(
  text: string,
  ltIdx: number,
  httpOnly = false,
): number {
  const gt = text.indexOf('>', ltIdx + 1)
  if (gt <= ltIdx + 1) return -1
  const re = httpOnly ? /^https?:\/\/\S+$/i : /^[a-z][a-z0-9+.-]*:[^\s<>]+$/i
  return re.test(text.slice(ltIdx + 1, gt)) ? gt + 1 : -1
}

const normalizeRefLabel = (raw: string): string =>
  raw.trim().replace(/\s+/g, ' ').toLowerCase()

/** Parses a CommonMark `[label]: destination` reference definition line, or returns `null`. */
export function parseRefDefLine(line: string): { key: string } | null {
  const i = leadingSpaces(line)
  if (i > 3 || line[i] !== '[' || line[i + 1] === '^') return null
  let j = i + 1
  while (j < line.length && j - i <= 1000) {
    if (line[j] === '\\') j += 2
    else if (line[j] === '[') return null
    else if (line[j] === ']') break
    else j++
  }
  if (line[j] !== ']' || line[j + 1] !== ':') return null
  const label = normalizeRefLabel(line.slice(i + 1, j))
  if (!label) return null
  let k = j + 2
  while (isSpace(line[k])) k++
  return k < line.length ? { key: label } : null
}

function findClosingBracket(line: string, openIdx: number): number {
  for (let i = openIdx + 1; i < line.length; ) {
    const skipped = advanceInlineEscapeOrCode(line, i)
    if (skipped > 0) i = skipped
    else if (line[i] === '[') return -1
    else if (line[i] === ']') return i
    else i++
  }
  return -1
}

/** Collects normalized reference-link labels referenced on a single unfenced Markdown line. */
export function collectLineRefLabels(
  line: string,
  labels: Set<string>,
  maxLen = 1000,
): void {
  if (!line.includes('[') || parseRefDefLine(line)) return
  for (let i = 0; i < line.length; ) {
    const skipped = advanceInlineEscapeOrCode(line, i)
    if (skipped > 0) {
      i = skipped
      continue
    }
    if (line[i] !== '[') {
      i++
      continue
    }
    const close = findClosingBracket(line, i)
    if (close <= i + 1) {
      i++
      continue
    }
    const inner = line.slice(i + 1, close)
    const after = line[close + 1]
    if (after === '[') {
      const close2 = findClosingBracket(line, close + 1)
      if (close2 >= close + 2) {
        const key = normalizeRefLabel(line.slice(close + 2, close2) || inner)
        if (key && key.length <= maxLen && !key.startsWith('^')) labels.add(key)
        i = close2 + 1
        continue
      }
    } else if (after !== '(') {
      const key = normalizeRefLabel(inner)
      if (
        key &&
        key.length <= maxLen &&
        !key.startsWith('^') &&
        !key.startsWith('!')
      ) {
        labels.add(key)
      }
    }
    i = close + 1
  }
}
