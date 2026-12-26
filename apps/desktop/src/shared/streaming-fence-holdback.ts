/**
 * Holds back an unfinished fence line at the very end of a live streaming
 * Markdown tail so react-markdown never renders raw backticks/tildes or an
 * empty partial code block before the header newline arrives, and holds back
 * an incomplete closing-fence prefix inside an already open fence so the
 * closing delimiter never flashes as raw code text.
 *
 * Container-aware: recognizes fences nested inside blockquotes (`> `, `> > `)
 * and list items (including nested lists), while leaving top-level 4+ space
 * indented code blocks untouched.
 */

export const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
export const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

const PARTIAL_OPENER_RE = /^ {0,3}(?:`{1,2}|~{1,2})$/
const CLOSE_PREFIX_RE = /^ {0,3}(`+|~+)[ \t]*$/
const RAW_OPEN_RE = /^(`{3,}|~{3,})(.*)$/
const HEADING_RE = /^#{1,6}(?:[ \t]|$)/
const THEMATIC_BREAK_RE =
  /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/

type FenceChar = '`' | '~'
type Container =
  | { readonly kind: 'quote' }
  | { readonly kind: 'list'; readonly indent: number; empty: boolean }
type ActiveFence = {
  readonly char: FenceChar
  readonly len: number
  readonly containerDepth: number
}
type FenceState = ActiveFence | null

export type ContainerFenceState = {
  containers: Container[]
  fence: FenceState
  afterBlank: boolean
  paragraphOpen: boolean
}

export type ScannedFenceLine =
  | {
      readonly kind: 'fence-open'
      readonly char: '`' | '~'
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

export function createContainerFenceState(): ContainerFenceState {
  return {
    containers: [],
    fence: null,
    afterBlank: false,
    paragraphOpen: false,
  }
}

type PrefixMatch = {
  matched: Container[]
  pos: number
  lazy: boolean
}

function isSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t'
}

function isBlank(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (!isSpace(text[i])) return false
  }
  return true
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

function leadingSpaces(line: string, from: number): number {
  let i = from
  while (i < line.length && line[i] === ' ') i++
  return i - from
}

function isOpeningFence(match: RegExpExecArray): boolean {
  return match[1]![0] !== '`' || !(match[2] ?? '').includes('`')
}

function matchRawOpeningFence(
  rest: string,
): { char: FenceChar; len: number; info: string } | null {
  const match = RAW_OPEN_RE.exec(rest)
  if (!match) return null
  return isOpeningFence(match)
    ? {
        char: match[1]![0] as FenceChar,
        len: match[1]!.length,
        info: (match[2] ?? '').trim(),
      }
    : null
}

/** Consumes one `>` blockquote marker (after 0-3 spaces) and its optional space. */
function matchQuoteMarker(line: string, pos: number): number {
  const spaces = leadingSpaces(line, pos)
  if (spaces > 3) return -1
  const marker = pos + spaces
  if (line[marker] !== '>') return -1
  const next = marker + 1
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
  if (ch === undefined) return null
  let markerLen = 0
  if (ch === '-' || ch === '+' || ch === '*') {
    markerLen = 1
  } else if (ch >= '0' && ch <= '9') {
    let digits = 0
    while (
      digits < 9 &&
      marker + digits < line.length &&
      line[marker + digits]! >= '0' &&
      line[marker + digits]! <= '9'
    ) {
      digits++
    }
    const delim = line[marker + digits]
    if (delim !== '.' && delim !== ')') return null
    markerLen = digits + 1
  } else {
    return null
  }
  const after = marker + markerLen
  const nextCh = line[after]
  if (nextCh !== undefined && !isSpace(nextCh)) return null
  if (THEMATIC_BREAK_RE.test(line.slice(marker).trimEnd())) return null
  let spaces = 0
  let j = after
  while (j < line.length && isSpace(line[j])) {
    spaces++
    j++
  }
  if (spaces === 0) {
    return { contentIndent: lead + markerLen + 1, contentStart: after }
  }
  if (spaces <= 4) {
    return { contentIndent: lead + markerLen + spaces, contentStart: j }
  }
  return {
    contentIndent: lead + markerLen + 1,
    contentStart: after + 1,
  }
}

function startsNewBlock(line: string, pos: number): boolean {
  const spaces = leadingSpaces(line, pos)
  if (spaces > 3) return false
  const rest = line.slice(pos + spaces)
  if (rest.startsWith('>')) return true
  if (RAW_OPEN_RE.test(rest)) return true
  if (HEADING_RE.test(rest)) return true
  if (THEMATIC_BREAK_RE.test(rest.trimEnd())) return true
  return matchListMarker(line, pos) !== null
}

function parseNewContainers(
  line: string,
  start: number,
): { containers: Container[]; pos: number } {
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
    if (list) {
      containers.push({
        kind: 'list',
        indent: list.contentIndent,
        empty: isBlank(line.slice(list.contentStart)),
      })
      pos = list.contentStart
      continue
    }
    return { containers, pos }
  }
}

function matchFrames(
  line: string,
  containers: readonly Container[],
  afterBlank: boolean,
  paragraphOpen: boolean,
): PrefixMatch {
  let pos = 0
  const matched: Container[] = []
  for (let i = 0; i < containers.length; i++) {
    const frame = containers[i]!
    if (isBlank(line.slice(pos))) {
      // A blank line without `>` closes the blockquote immediately, while an
      // indented list accepts blank lines unless the item started empty.
      if (frame.kind === 'quote') return { matched, pos, lazy: false }
      if (frame.empty) return { matched, pos, lazy: false }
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
    } else {
      const indent = leadingSpaces(line, pos)
      if (indent >= frame.indent) {
        matched.push(frame)
        pos += frame.indent
        continue
      }
    }
    if (!afterBlank && paragraphOpen && !startsNewBlock(line, pos)) {
      return {
        matched: matched.concat(containers.slice(i)),
        pos,
        lazy: true,
      }
    }
    return { matched, pos, lazy: false }
  }
  return { matched, pos, lazy: false }
}

function isClosingFence(fence: ActiveFence, inner: string): boolean {
  const close = FENCE_CLOSE_RE.exec(inner)
  return Boolean(
    close && close[1]![0] === fence.char && close[1]!.length >= fence.len,
  )
}

function isPartialClose(fence: ActiveFence, inner: string): boolean {
  const close = CLOSE_PREFIX_RE.exec(inner)
  return Boolean(
    close && close[1]![0] === fence.char && close[1]!.length < fence.len,
  )
}

function isHeading(rest: string): boolean {
  return HEADING_RE.test(rest)
}

function markHasContent(containers: Container[]): void {
  for (let i = 0; i < containers.length; i++) {
    const frame = containers[i]!
    if (frame.kind === 'list' && frame.empty) {
      containers[i] = { kind: 'list', indent: frame.indent, empty: false }
    }
  }
}

/**
 * Advances container-aware CommonMark blockquote/list/tab/fence state by one line
 * and classifies the line for both streaming holdback and structural splitting.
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
      if (isBlank(inner)) {
        state.afterBlank = true
        state.paragraphOpen = false
        return { kind: 'fence-body', containerDepth: depth, inner }
      }
      const lead = leadingSpaces(inner, 0)
      if (lead <= 3 && isClosingFence(state.fence, inner)) {
        state.fence = null
        state.afterBlank = false
        state.paragraphOpen = false
        return { kind: 'fence-close', containerDepth: depth, inner }
      }
      state.afterBlank = false
      state.paragraphOpen = false
      return { kind: 'fence-body', containerDepth: depth, inner }
    }
    // Container closed: the fenced block ends with its container.
    state.fence = null
    closedPriorFence = true
  }
  if (match.lazy) {
    const lazyContainers = match.matched.slice()
    markHasContent(lazyContainers)
    state.containers = lazyContainers
    state.afterBlank = false
    state.paragraphOpen = true
    return {
      kind: 'prose',
      containerDepth: lazyContainers.length,
      inner: line.slice(match.pos),
      closedPriorFence,
    }
  }
  const parsed = parseNewContainers(line, match.pos)
  const containers = match.matched.concat(parsed.containers)
  const inner = line.slice(parsed.pos)
  if (isBlank(inner)) {
    state.containers = containers
    state.afterBlank = true
    state.paragraphOpen = false
    return {
      kind: 'prose',
      containerDepth: containers.length,
      inner,
      closedPriorFence,
    }
  }
  markHasContent(containers)
  state.containers = containers
  state.afterBlank = false
  const lead = leadingSpaces(inner, 0)
  if (lead <= 3) {
    const rest = inner.slice(lead)
    const open = matchRawOpeningFence(rest)
    if (open) {
      state.fence = {
        char: open.char,
        len: open.len,
        containerDepth: containers.length,
      }
      state.paragraphOpen = false
      return {
        kind: 'fence-open',
        char: open.char,
        len: open.len,
        info: open.info,
        containerDepth: containers.length,
        inner,
      }
    }
    state.paragraphOpen = !isHeading(rest)
    return {
      kind: 'prose',
      containerDepth: containers.length,
      inner,
      closedPriorFence,
    }
  }
  state.paragraphOpen = !isHeading(inner.slice(lead))
  return {
    kind: 'prose',
    containerDepth: containers.length,
    inner,
    closedPriorFence,
  }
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
    return isPartialClose(state.fence, expanded.slice(match.pos))
  }
  const inner = match.lazy
    ? expanded.slice(match.pos)
    : expanded.slice(parseNewContainers(expanded, match.pos).pos)
  if (isBlank(inner)) return false
  const lead = leadingSpaces(inner, 0)
  if (lead > 3) return false
  const rest = inner.slice(lead)
  return matchRawOpeningFence(rest) !== null || PARTIAL_OPENER_RE.test(inner)
}

export function holdbackIncompleteFenceTail(text: string): string {
  const lines = text.split('\n')
  const lastLine = lines.pop() ?? ''
  const lastContent = lastLine.endsWith('\r') ? lastLine.slice(0, -1) : lastLine
  const state = createContainerFenceState()
  for (const line of lines) stepContainerFenceLine(state, line)
  if (!shouldHoldLastLine(state, lastContent)) return text
  // Drop the whole partial line (including container prefixes, indentation,
  // and any CR), which is a whitespace-only or partial-fence tail.
  return text.slice(0, text.length - lastLine.length)
}
