/**
 * O(delta) incremental Markdown block-prefix splitter with cached
 * `lastStableOffset` / `scanCursor` state and targeted `[ref]: url` link
 * reference invalidation.
 *
 * Zero React, DOM, or Node imports.
 */

import { FENCE_CLOSE_RE, FENCE_OPEN_RE } from './streaming-fence-holdback.ts'

type MarkdownSegment = {
  readonly text: string
  readonly offset: number
}

export type StableMarkdownBlock = {
  readonly text: string
  readonly offset: number
  readonly renderText: string
  readonly refLabels: ReadonlySet<string>
  readonly definedLabels: ReadonlySet<string>
}

export type FenceMarker = {
  readonly char: '`' | '~'
  readonly len: number
}

type RefDefEntry = {
  readonly raw: string
  readonly blockOffset: number
}

export type IncrementalMarkdownSplitState = {
  readonly prevText: string
  readonly stablePrefix: string
  readonly lastStableOffset: number
  readonly stableBlocks: readonly StableMarkdownBlock[]
  readonly tail: MarkdownSegment
  readonly tailRefDefsSuffix: string
  readonly scanCursor: number
  readonly scanFence: FenceMarker | null
  readonly scanInMathBlock: boolean
  readonly scanDetailsDepth: number
  readonly scanBlockFirstNonEmpty: string
  readonly scanLastNonEmpty: string
  readonly scanLastNonEmptyEnd: number
  readonly settledRefDefs: ReadonlyMap<string, RefDefEntry>
  readonly effectiveRefDefs: ReadonlyMap<string, RefDefEntry>
  /** Offset where the latest advance began scanning (for O(delta) tests). */
  readonly lastScanStartOffset: number
  /** Characters scanned during the latest advance (for O(delta) tests). */
  readonly lastScannedChars: number
}

export const MATH_BLOCK_FENCE_RE = /^ {0,3}\$\$[ \t]*$/
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d+[.)])(?:\s|$)/

const INDENTED_RE = /^(?: {2,}|\t)/
const FOOTNOTE_DEF_RE = /^ {0,3}\[\^/
const DETAILS_OPEN_TAG_RE = /<details(?=[\s>]|$)/gi
const DETAILS_CLOSE_TAG_RE = /<\/details\s*>/gi
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_REF_MAP: ReadonlyMap<string, RefDefEntry> = new Map()
const EMPTY_BLOCKS: readonly StableMarkdownBlock[] = []

export function matchOpeningFence(line: string): FenceMarker | null {
  const open = FENCE_OPEN_RE.exec(line)
  if (!open) return null
  const marker = open[1]!
  const info = open[2] ?? ''
  if (marker[0] === '`' && info.includes('`')) return null
  return { char: marker[0] as '`' | '~', len: marker.length }
}

export function isMatchingFenceClose(
  fence: FenceMarker,
  line: string,
): boolean {
  const close = FENCE_CLOSE_RE.exec(line)
  return Boolean(
    close && close[1]![0] === fence.char && close[1]!.length >= fence.len,
  )
}

/** Finds the index right after a closed inline code span starting at `start`, or `-1` if unclosed. */
export function findCodeSpanEnd(line: string, start: number): number {
  let ticks = 0
  while (start + ticks < line.length && line[start + ticks] === '`') ticks++
  let j = start + ticks
  while (j < line.length) {
    if (line[j] === '`') {
      let run = 0
      while (j + run < line.length && line[j + run] === '`') run++
      if (run === ticks) return j + run
      j += run
      continue
    }
    j++
  }
  return -1
}

function advanceInlineEscapeOrCode(line: string, i: number): number {
  if (line[i] === '\\') return i + 2
  if (line[i] === '`') {
    const end = findCodeSpanEnd(line, i)
    if (end > 0) return end
    let next = i
    while (next < line.length && line[next] === '`') next++
    return next
  }
  return -1
}

/** Strips inline backtick code spans from a single line before scanning tags. */
function stripInlineBackticks(line: string): string {
  if (!line.includes('`')) return line
  let out = ''
  for (let i = 0; i < line.length; ) {
    if (line[i] === '`') {
      const end = findCodeSpanEnd(line, i)
      if (end > 0) {
        i = end
        continue
      }
      let next = i
      while (next < line.length && line[next] === '`') next++
      out += line.slice(i, next)
      i = next
      continue
    }
    out += line[i]
    i++
  }
  return out
}

function countDetailsDepthDelta(line: string): number {
  if (!line.includes('<')) return 0
  const plain = stripInlineBackticks(line)
  let delta = 0
  DETAILS_OPEN_TAG_RE.lastIndex = 0
  while (DETAILS_OPEN_TAG_RE.exec(plain) !== null) delta++
  DETAILS_CLOSE_TAG_RE.lastIndex = 0
  while (DETAILS_CLOSE_TAG_RE.exec(plain) !== null) delta--
  return delta
}

/** Normalizes a CommonMark link reference label (trim, collapse spaces, case-fold). */
function normalizeRefLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function parseRefDefLine(line: string): { key: string } | null {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ') i++
  if (line[i] !== '[' || line[i + 1] === '^') return null
  let j = i + 1
  while (j < line.length && j - i <= 1000) {
    if (line[j] === '\\') {
      j += 2
      continue
    }
    if (line[j] === '[') return null
    if (line[j] === ']') break
    j++
  }
  if (j >= line.length || line[j] !== ']' || line[j + 1] !== ':') return null
  const label = normalizeRefLabel(line.slice(i + 1, j))
  if (!label) return null
  let k = j + 2
  while (k < line.length && (line[k] === ' ' || line[k] === '\t')) k++
  if (k >= line.length) return null
  return { key: label }
}

/** Iterates unfenced, non-math lines inside a Markdown block. */
function visitUnfencedLines(
  blockText: string,
  onLine: (line: string) => void,
): void {
  let fence: FenceMarker | null = null
  let inMathBlock = false
  let pos = 0
  while (pos < blockText.length) {
    const nl = blockText.indexOf('\n', pos)
    const lineEnd = nl < 0 ? blockText.length : nl
    const contentEnd =
      lineEnd > pos && blockText[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd
    const line = blockText.slice(pos, contentEnd)
    pos = nl < 0 ? blockText.length : nl + 1

    if (fence) {
      if (isMatchingFenceClose(fence, line)) fence = null
      continue
    }
    if (inMathBlock) {
      if (MATH_BLOCK_FENCE_RE.test(line)) inMathBlock = false
      continue
    }
    const open = matchOpeningFence(line)
    if (open) {
      fence = open
      continue
    }
    if (MATH_BLOCK_FENCE_RE.test(line)) {
      inMathBlock = true
      continue
    }
    onLine(line)
  }
}

function extractLinkRefDefs(
  blockText: string,
  blockOffset: number,
): Array<{
  readonly key: string
  readonly raw: string
  readonly blockOffset: number
}> {
  if (!blockText.includes(']:')) return []
  const defs: Array<{ key: string; raw: string; blockOffset: number }> = []
  visitUnfencedLines(blockText, (line) => {
    const parsed = parseRefDefLine(line)
    if (parsed) defs.push({ key: parsed.key, raw: line.trimEnd(), blockOffset })
  })
  return defs
}

function findClosingBracket(line: string, openIdx: number): number {
  for (let i = openIdx + 1; i < line.length; ) {
    const skipped = advanceInlineEscapeOrCode(line, i)
    if (skipped > 0) {
      i = skipped
      continue
    }
    if (line[i] === '[') return -1
    if (line[i] === ']') return i
    i++
  }
  return -1
}

function extractRefLabelUses(blockText: string): ReadonlySet<string> {
  if (!blockText.includes('[')) return EMPTY_STRING_SET
  const labels = new Set<string>()
  visitUnfencedLines(blockText, (line) => {
    if (parseRefDefLine(line)) return
    for (let i = 0; i < line.length; ) {
      const skipped = advanceInlineEscapeOrCode(line, i)
      if (skipped > 0) {
        i = skipped
        continue
      }
      if (line[i] === '[') {
        const close = findClosingBracket(line, i)
        if (close > i + 1) {
          const inner = line.slice(i + 1, close)
          const after = line[close + 1]
          if (after === '[') {
            const close2 = findClosingBracket(line, close + 1)
            if (close2 >= close + 2) {
              const key = normalizeRefLabel(
                line.slice(close + 2, close2) || inner,
              )
              if (key && !key.startsWith('^')) labels.add(key)
              i = close2 + 1
              continue
            }
          } else if (after !== '(') {
            const key = normalizeRefLabel(inner)
            if (key && !key.startsWith('^') && !key.startsWith('!')) {
              labels.add(key)
            }
          }
          i = close + 1
          continue
        }
      }
      i++
    }
  })
  return labels.size > 0 ? labels : EMPTY_STRING_SET
}

function buildExternalRefDefsSuffix(
  refLabels: ReadonlySet<string>,
  definedLabels: ReadonlySet<string>,
  blockOffset: number,
  effectiveRefDefs: ReadonlyMap<string, RefDefEntry>,
): string {
  if (refLabels.size === 0 || effectiveRefDefs.size === 0) return ''
  let lines: string[] | null = null
  for (const label of refLabels) {
    const def = effectiveRefDefs.get(label)
    if (!def) continue
    if (definedLabels.has(label) && def.blockOffset === blockOffset) continue
    lines ??= []
    lines.push(def.raw)
  }
  return lines ? `\n\n${lines.join('\n')}` : ''
}

function setsIntersect(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  if (a.size === 0 || b.size === 0) return false
  for (const key of a) {
    if (b.has(key)) return true
  }
  return false
}

export function createIncrementalMarkdownSplitState(): IncrementalMarkdownSplitState {
  return {
    prevText: '',
    stablePrefix: '',
    lastStableOffset: 0,
    stableBlocks: EMPTY_BLOCKS,
    tail: { text: '', offset: 0 },
    tailRefDefsSuffix: '',
    scanCursor: 0,
    scanFence: null,
    scanInMathBlock: false,
    scanDetailsDepth: 0,
    scanBlockFirstNonEmpty: '',
    scanLastNonEmpty: '',
    scanLastNonEmptyEnd: 0,
    settledRefDefs: EMPTY_REF_MAP,
    effectiveRefDefs: EMPTY_REF_MAP,
    lastScanStartOffset: 0,
    lastScannedChars: 0,
  }
}

/**
 * Incrementally splits streaming Markdown on safe blank-line boundaries in
 * O(delta) time by resuming from the cached `scanCursor` / `lastStableOffset`.
 *
 * Link reference definitions (`[ref]: url`) use targeted invalidation so only
 * blocks referencing an added/updated/removed label rebuild `renderText`.
 */
export function advanceIncrementalMarkdownSplit(
  prev: IncrementalMarkdownSplitState | null,
  text: string,
): IncrementalMarkdownSplitState {
  if (prev && prev.prevText === text) return prev
  if (!text) return createIncrementalMarkdownSplitState()

  const canResumeCursor =
    prev !== null &&
    text.length >= prev.prevText.length &&
    text.startsWith(prev.prevText)
  const canResumeStable =
    !canResumeCursor &&
    prev !== null &&
    prev.lastStableOffset > 0 &&
    text.length >= prev.lastStableOffset &&
    text.startsWith(prev.stablePrefix)

  let pos: number
  let blockStart: number
  let fence: FenceMarker | null
  let inMathBlock: boolean
  let detailsDepth: number
  let blockFirstNonEmpty: string
  let lastNonEmpty: string
  let lastNonEmptyEnd: number
  let baseStableBlocks: readonly StableMarkdownBlock[]
  let baseSettledRefDefs: ReadonlyMap<string, RefDefEntry>

  if (canResumeCursor) {
    pos = prev.scanCursor
    blockStart = prev.lastStableOffset
    fence = prev.scanFence
    inMathBlock = prev.scanInMathBlock
    detailsDepth = prev.scanDetailsDepth
    blockFirstNonEmpty = prev.scanBlockFirstNonEmpty
    lastNonEmpty = prev.scanLastNonEmpty
    lastNonEmptyEnd = prev.scanLastNonEmptyEnd
    baseStableBlocks = prev.stableBlocks
    baseSettledRefDefs = prev.settledRefDefs
  } else if (canResumeStable) {
    pos = prev.lastStableOffset
    blockStart = prev.lastStableOffset
    fence = null
    inMathBlock = false
    detailsDepth = 0
    blockFirstNonEmpty = ''
    lastNonEmpty = ''
    lastNonEmptyEnd = blockStart
    baseStableBlocks = prev.stableBlocks
    baseSettledRefDefs = prev.settledRefDefs
  } else {
    pos = 0
    blockStart = 0
    fence = null
    inMathBlock = false
    detailsDepth = 0
    blockFirstNonEmpty = ''
    lastNonEmpty = ''
    lastNonEmptyEnd = 0
    baseStableBlocks = EMPTY_BLOCKS
    baseSettledRefDefs = EMPTY_REF_MAP
  }

  const scanStartOffset = pos
  const scannedChars = text.length - pos

  let nextScanCursor = pos
  let nextScanFence = fence
  let nextScanInMathBlock = inMathBlock
  let nextScanDetailsDepth = detailsDepth
  let nextScanBlockFirstNonEmpty = blockFirstNonEmpty
  let nextScanLastNonEmpty = lastNonEmpty
  let nextScanLastNonEmptyEnd = lastNonEmptyEnd

  let addedBlocks: StableMarkdownBlock[] | null = null
  let nextSettledRefDefs: Map<string, RefDefEntry> | null = null

  const readLine = (start: number) => {
    const nl = text.indexOf('\n', start)
    if (nl < 0) {
      const hasCr = text.length > start && text[text.length - 1] === '\r'
      const end = hasCr ? text.length - 1 : text.length
      return {
        start,
        end,
        next: text.length,
        hasNewline: false,
        content: text.slice(start, end),
      }
    }
    const end = nl > start && text[nl - 1] === '\r' ? nl - 1 : nl
    return {
      start,
      end,
      next: nl + 1,
      hasNewline: true,
      content: text.slice(start, end),
    }
  }

  const snapshotCursor = (cursorPos: number) => {
    nextScanCursor = cursorPos
    nextScanFence = fence
    nextScanInMathBlock = inMathBlock
    nextScanDetailsDepth = detailsDepth
    nextScanBlockFirstNonEmpty = blockFirstNonEmpty
    nextScanLastNonEmpty = lastNonEmpty
    nextScanLastNonEmptyEnd = lastNonEmptyEnd
  }

  while (pos < text.length) {
    const line = readLine(pos)
    const content = line.content

    if (fence) {
      if (isMatchingFenceClose(fence, content)) fence = null
      if (content.trim() !== '') {
        lastNonEmpty = content
        lastNonEmptyEnd = line.end
      }
      pos = line.next
      if (line.hasNewline) snapshotCursor(pos)
      continue
    }

    if (inMathBlock) {
      if (MATH_BLOCK_FENCE_RE.test(content)) inMathBlock = false
      if (content.trim() !== '') {
        lastNonEmpty = content
        lastNonEmptyEnd = line.end
      }
      pos = line.next
      if (line.hasNewline) snapshotCursor(pos)
      continue
    }

    const open = matchOpeningFence(content)
    if (open) {
      fence = open
      if (!blockFirstNonEmpty) blockFirstNonEmpty = content
      lastNonEmpty = content
      lastNonEmptyEnd = line.end
      pos = line.next
      if (line.hasNewline) snapshotCursor(pos)
      continue
    }

    if (MATH_BLOCK_FENCE_RE.test(content)) {
      inMathBlock = true
      if (!blockFirstNonEmpty) blockFirstNonEmpty = content
      lastNonEmpty = content
      lastNonEmptyEnd = line.end
      pos = line.next
      if (line.hasNewline) snapshotCursor(pos)
      continue
    }

    if (detailsDepth === 0 && content.trim() === '') {
      let lookPos = line.next
      let nextLine: ReturnType<typeof readLine> | null = null
      while (lookPos < text.length) {
        const candidate = readLine(lookPos)
        if (candidate.content.trim() !== '') {
          nextLine = candidate
          break
        }
        lookPos = candidate.next
      }
      if (!nextLine) break

      if (lastNonEmpty !== '') {
        const nextContent = nextLine.content
        const isSafe =
          !INDENTED_RE.test(lastNonEmpty) &&
          !INDENTED_RE.test(nextContent) &&
          !(lastNonEmpty.includes('|') && nextContent.includes('|')) &&
          !(
            (LIST_ITEM_RE.test(blockFirstNonEmpty) ||
              LIST_ITEM_RE.test(lastNonEmpty)) &&
            LIST_ITEM_RE.test(nextContent)
          ) &&
          !FOOTNOTE_DEF_RE.test(nextContent)

        if (isSafe) {
          const settledText = text.slice(blockStart, lastNonEmptyEnd)
          const defs = extractLinkRefDefs(settledText, blockStart)
          const definedLabels =
            defs.length > 0 ? new Set(defs.map((d) => d.key)) : EMPTY_STRING_SET
          if (defs.length > 0) {
            nextSettledRefDefs ??= new Map(baseSettledRefDefs)
            for (const def of defs) {
              if (!nextSettledRefDefs.has(def.key)) {
                nextSettledRefDefs.set(def.key, {
                  raw: def.raw,
                  blockOffset: def.blockOffset,
                })
              }
            }
          }
          addedBlocks ??= []
          addedBlocks.push({
            text: settledText,
            offset: blockStart,
            renderText: settledText,
            refLabels: extractRefLabelUses(settledText),
            definedLabels,
          })
          blockStart = nextLine.start
          blockFirstNonEmpty = ''
          lastNonEmpty = ''
          lastNonEmptyEnd = blockStart
          snapshotCursor(blockStart)
        }
      }
      pos = nextLine.start
      continue
    }

    if (content.trim() !== '') {
      detailsDepth = Math.max(0, detailsDepth + countDetailsDepthDelta(content))
      if (!blockFirstNonEmpty) blockFirstNonEmpty = content
      lastNonEmpty = content
      lastNonEmptyEnd = line.end
      pos = line.next
      if (line.hasNewline) snapshotCursor(pos)
      continue
    }

    pos = line.next
    if (line.hasNewline && detailsDepth > 0) snapshotCursor(pos)
  }

  const settledRefDefs: ReadonlyMap<string, RefDefEntry> =
    nextSettledRefDefs ?? baseSettledRefDefs
  const tailText = text.slice(blockStart)
  const tailDefs = extractLinkRefDefs(tailText, blockStart)

  let effectiveRefDefs: ReadonlyMap<string, RefDefEntry>
  if (tailDefs.length === 0) {
    effectiveRefDefs = settledRefDefs
  } else {
    const merged = new Map(settledRefDefs)
    for (const def of tailDefs) {
      if (!merged.has(def.key)) {
        merged.set(def.key, { raw: def.raw, blockOffset: def.blockOffset })
      }
    }
    effectiveRefDefs = merged
  }

  const prevEffective = prev?.effectiveRefDefs ?? EMPTY_REF_MAP
  const changedRefKeys = new Set<string>()
  if (prevEffective !== effectiveRefDefs) {
    for (const [key, entry] of effectiveRefDefs) {
      const old = prevEffective.get(key)
      if (
        !old ||
        old.raw !== entry.raw ||
        old.blockOffset !== entry.blockOffset
      ) {
        changedRefKeys.add(key)
      }
    }
    for (const key of prevEffective.keys()) {
      if (!effectiveRefDefs.has(key)) changedRefKeys.add(key)
    }
  }

  let stableBlocks: readonly StableMarkdownBlock[]
  if (!addedBlocks && changedRefKeys.size === 0) {
    stableBlocks = baseStableBlocks
  } else {
    let anyExistingChanged = false
    const updatedExisting =
      changedRefKeys.size > 0
        ? baseStableBlocks.map((block) => {
            if (!setsIntersect(block.refLabels, changedRefKeys)) return block
            const suffix = buildExternalRefDefsSuffix(
              block.refLabels,
              block.definedLabels,
              block.offset,
              effectiveRefDefs,
            )
            const nextRenderText = suffix
              ? `${block.text}${suffix}`
              : block.text
            if (nextRenderText === block.renderText) return block
            anyExistingChanged = true
            return { ...block, renderText: nextRenderText }
          })
        : baseStableBlocks

    if (addedBlocks) {
      const finalizedAdded = addedBlocks.map((block) => {
        const suffix = buildExternalRefDefsSuffix(
          block.refLabels,
          block.definedLabels,
          block.offset,
          effectiveRefDefs,
        )
        return suffix
          ? { ...block, renderText: `${block.text}${suffix}` }
          : block
      })
      stableBlocks = [...updatedExisting, ...finalizedAdded]
    } else if (anyExistingChanged) {
      stableBlocks = updatedExisting
    } else {
      stableBlocks = baseStableBlocks
    }
  }

  let tailRefDefsSuffix = ''
  if (effectiveRefDefs.size > 0 && tailText.includes('[')) {
    const tailRefLabels = extractRefLabelUses(tailText)
    const tailDefinedLabels =
      tailDefs.length > 0
        ? new Set(tailDefs.map((d) => d.key))
        : EMPTY_STRING_SET
    tailRefDefsSuffix = buildExternalRefDefsSuffix(
      tailRefLabels,
      tailDefinedLabels,
      blockStart,
      effectiveRefDefs,
    )
  }

  const stablePrefix =
    prev &&
    blockStart === prev.lastStableOffset &&
    (canResumeCursor || canResumeStable)
      ? prev.stablePrefix
      : blockStart > 0
        ? text.slice(0, blockStart)
        : ''

  return {
    prevText: text,
    stablePrefix,
    lastStableOffset: blockStart,
    stableBlocks,
    tail: { text: tailText, offset: blockStart },
    tailRefDefsSuffix,
    scanCursor: Math.max(blockStart, nextScanCursor),
    scanFence: nextScanFence,
    scanInMathBlock: nextScanInMathBlock,
    scanDetailsDepth: nextScanDetailsDepth,
    scanBlockFirstNonEmpty: nextScanBlockFirstNonEmpty,
    scanLastNonEmpty: nextScanLastNonEmpty,
    scanLastNonEmptyEnd: nextScanLastNonEmptyEnd,
    settledRefDefs,
    effectiveRefDefs,
    lastScanStartOffset: scanStartOffset,
    lastScannedChars: scannedChars,
  }
}
