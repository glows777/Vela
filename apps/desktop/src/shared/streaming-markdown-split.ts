/**
 * O(delta) incremental Markdown block-prefix splitter with cached
 * `lastStableOffset` / `scanCursor` state and targeted `[ref]: url` link
 * reference invalidation.
 *
 * Built on the unified CommonMark scanner in `shared/markdown-scanner.ts`.
 * Zero React, DOM, or Node imports.
 */

import {
  collectLineRefLabels,
  type FenceMarker,
  isMatchingFenceClose,
  type LineSlice,
  MATH_BLOCK_FENCE_RE,
  matchOpeningFence,
  parseRefDefLine,
  readLineAt,
  replaceInlineCodeSpans,
  visitUnfencedLines,
} from './markdown-scanner.ts'

export type StableMarkdownBlock = {
  readonly text: string
  readonly offset: number
  readonly renderText: string
  readonly refLabels: ReadonlySet<string>
  readonly definedLabels: ReadonlySet<string>
}

type RefDefEntry = { readonly raw: string; readonly blockOffset: number }

export type IncrementalMarkdownSplitState = {
  readonly prevText: string
  readonly stablePrefix: string
  readonly lastStableOffset: number
  readonly stableBlocks: readonly StableMarkdownBlock[]
  readonly tail: { readonly text: string; readonly offset: number }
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

const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d+[.)])(?:\s|$)/
const INDENTED_RE = /^(?: {2,}|\t)/
const FOOTNOTE_DEF_RE = /^ {0,3}\[\^/
const DETAILS_OPEN_TAG_RE = /<details(?=[\s>]|$)/gi
const DETAILS_CLOSE_TAG_RE = /<\/details\s*>/gi
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_REF_MAP: ReadonlyMap<string, RefDefEntry> = new Map()
const EMPTY_BLOCKS: readonly StableMarkdownBlock[] = []

function countDetailsDepthDelta(line: string): number {
  if (!line.includes('<')) return 0
  const plain = replaceInlineCodeSpans(line, 'strip')
  let delta = 0
  DETAILS_OPEN_TAG_RE.lastIndex = 0
  while (DETAILS_OPEN_TAG_RE.exec(plain) !== null) delta++
  DETAILS_CLOSE_TAG_RE.lastIndex = 0
  while (DETAILS_CLOSE_TAG_RE.exec(plain) !== null) delta--
  return delta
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

function extractRefLabelUses(blockText: string): ReadonlySet<string> {
  if (!blockText.includes('[')) return EMPTY_STRING_SET
  const labels = new Set<string>()
  visitUnfencedLines(blockText, (line) => collectLineRefLabels(line, labels))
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
    if (!def || (definedLabels.has(label) && def.blockOffset === blockOffset)) {
      continue
    }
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
  for (const key of a) if (b.has(key)) return true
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
  const keepStable = canResumeCursor || canResumeStable

  let pos = canResumeCursor
    ? prev.scanCursor
    : canResumeStable
      ? prev.lastStableOffset
      : 0
  let blockStart = keepStable ? prev.lastStableOffset : 0
  let fence: FenceMarker | null = canResumeCursor ? prev.scanFence : null
  let inMathBlock = canResumeCursor ? prev.scanInMathBlock : false
  let detailsDepth = canResumeCursor ? prev.scanDetailsDepth : 0
  let blockFirstNonEmpty = canResumeCursor ? prev.scanBlockFirstNonEmpty : ''
  let lastNonEmpty = canResumeCursor ? prev.scanLastNonEmpty : ''
  let lastNonEmptyEnd = canResumeCursor ? prev.scanLastNonEmptyEnd : blockStart
  const baseStableBlocks = keepStable ? prev.stableBlocks : EMPTY_BLOCKS
  const baseSettledRefDefs = keepStable ? prev.settledRefDefs : EMPTY_REF_MAP

  const scanStartOffset = pos
  const scannedChars = text.length - pos

  let snap = {
    cursor: pos,
    fence,
    inMathBlock,
    detailsDepth,
    blockFirstNonEmpty,
    lastNonEmpty,
    lastNonEmptyEnd,
  }
  const snapshotCursor = (cursor: number) => {
    snap = {
      cursor,
      fence,
      inMathBlock,
      detailsDepth,
      blockFirstNonEmpty,
      lastNonEmpty,
      lastNonEmptyEnd,
    }
  }
  const consumeLine = (line: LineSlice, recordFirst: boolean) => {
    if (line.content.trim() !== '') {
      if (recordFirst && !blockFirstNonEmpty) blockFirstNonEmpty = line.content
      lastNonEmpty = line.content
      lastNonEmptyEnd = line.end
    }
    pos = line.next
    if (line.hasNewline) snapshotCursor(pos)
  }

  let addedBlocks: StableMarkdownBlock[] | null = null
  let nextSettledRefDefs: Map<string, RefDefEntry> | null = null

  while (pos < text.length) {
    const line = readLineAt(text, pos)
    const content = line.content

    if (fence) {
      if (isMatchingFenceClose(fence, content)) fence = null
      consumeLine(line, false)
      continue
    }
    if (inMathBlock) {
      if (MATH_BLOCK_FENCE_RE.test(content)) inMathBlock = false
      consumeLine(line, false)
      continue
    }
    const open = matchOpeningFence(content)
    if (open) {
      fence = open
      consumeLine(line, true)
      continue
    }
    if (MATH_BLOCK_FENCE_RE.test(content)) {
      inMathBlock = true
      consumeLine(line, true)
      continue
    }

    if (detailsDepth === 0 && content.trim() === '') {
      let nextLine: LineSlice | null = null
      for (let lookPos = line.next; lookPos < text.length; ) {
        const candidate = readLineAt(text, lookPos)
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
            definedLabels:
              defs.length > 0
                ? new Set(defs.map((d) => d.key))
                : EMPTY_STRING_SET,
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
      consumeLine(line, true)
      continue
    }
    pos = line.next
    if (line.hasNewline && detailsDepth > 0) snapshotCursor(pos)
  }

  const settledRefDefs: ReadonlyMap<string, RefDefEntry> =
    nextSettledRefDefs ?? baseSettledRefDefs
  const tailText = text.slice(blockStart)
  const tailDefs = extractLinkRefDefs(tailText, blockStart)
  const effectiveRefDefs: ReadonlyMap<string, RefDefEntry> =
    tailDefs.length === 0
      ? settledRefDefs
      : (() => {
          const merged = new Map(settledRefDefs)
          for (const def of tailDefs) {
            if (!merged.has(def.key)) {
              merged.set(def.key, {
                raw: def.raw,
                blockOffset: def.blockOffset,
              })
            }
          }
          return merged
        })()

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

  const withRenderedRefs = (block: StableMarkdownBlock) => {
    const suffix = buildExternalRefDefsSuffix(
      block.refLabels,
      block.definedLabels,
      block.offset,
      effectiveRefDefs,
    )
    const nextRenderText = suffix ? `${block.text}${suffix}` : block.text
    return nextRenderText === block.renderText
      ? block
      : { ...block, renderText: nextRenderText }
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
            const next = withRenderedRefs(block)
            if (next !== block) anyExistingChanged = true
            return next
          })
        : baseStableBlocks
    stableBlocks = addedBlocks
      ? [...updatedExisting, ...addedBlocks.map(withRenderedRefs)]
      : anyExistingChanged
        ? updatedExisting
        : baseStableBlocks
  }

  const tailRefDefsSuffix =
    effectiveRefDefs.size > 0 && tailText.includes('[')
      ? buildExternalRefDefsSuffix(
          extractRefLabelUses(tailText),
          tailDefs.length > 0
            ? new Set(tailDefs.map((d) => d.key))
            : EMPTY_STRING_SET,
          blockStart,
          effectiveRefDefs,
        )
      : ''

  return {
    prevText: text,
    stablePrefix:
      prev && blockStart === prev.lastStableOffset && keepStable
        ? prev.stablePrefix
        : blockStart > 0
          ? text.slice(0, blockStart)
          : '',
    lastStableOffset: blockStart,
    stableBlocks,
    tail: { text: tailText, offset: blockStart },
    tailRefDefsSuffix,
    scanCursor: Math.max(blockStart, snap.cursor),
    scanFence: snap.fence,
    scanInMathBlock: snap.inMathBlock,
    scanDetailsDepth: snap.detailsDepth,
    scanBlockFirstNonEmpty: snap.blockFirstNonEmpty,
    scanLastNonEmpty: snap.lastNonEmpty,
    scanLastNonEmptyEnd: snap.lastNonEmptyEnd,
    settledRefDefs,
    effectiveRefDefs,
    lastScanStartOffset: scanStartOffset,
    lastScannedChars: scannedChars,
  }
}
