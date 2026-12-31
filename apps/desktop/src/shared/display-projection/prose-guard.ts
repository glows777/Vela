/**
 * Defense-in-depth prose guard for host display projection:
 * - Neutralizes unsafe non-HTTP(S) Markdown image schemes (`vela-artifact:`,
 *   `open-artifacts:`, `file:`, `javascript:`, giant `data:`) in O(N) time.
 * - Bounds every emitted `prose` chunk to safe byte & inline-run limits so iOS
 *   26 `Textual` never overflows its main-thread stack.
 * - Offloads oversized dense plain-text runs / high-run pathological lines (such
 *   as 4,000-token dumps outside code fences) into bounded `artifact_card` items.
 * - Preserves Markdown reference-link definitions (`[label]: url`) across split chunks.
 *
 * Strictly Electron-free, DOM-free, and Node-free.
 */

import {
  collectInlineCodeRanges,
  collectLineRefLabels,
  parseRefDefLine,
} from '../markdown-scanner.ts'
import { boundInlineSource, measureSourceStats } from './artifact-classify.ts'
import type { CanonicalDisplayArtifactCard } from './types.ts'

const MAX_PROSE_CHUNK_BYTES = 3_200
const MAX_PROSE_INLINE_RUNS = 120
const MAX_INLINE_PLAIN_TEXT_CHARS = 1_600
const MAX_COLLECTED_REF_DEFS = 128
const MAX_REF_DEFS_TOTAL_BYTES = 8_192

const ALLOWED_IMAGE_SCHEMES = new Set(['http', 'https'])
const utf8Encoder = new TextEncoder()

export type SafeProsePiece =
  | {
      readonly kind: 'prose'
      readonly markdown: string
      readonly fencedLines?: ReadonlySet<number>
    }
  | {
      readonly kind: 'artifact_card'
      readonly card: CanonicalDisplayArtifactCard
    }

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

/** Estimates distinct inline formatting runs `Textual` / Markdown will emit. */
function estimateInlineRunCount(text: string): number {
  let markers = 0
  let prev = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '`') {
      if (prev !== '`') markers++
    } else if (ch === '*' || ch === '_' || ch === '~') {
      if (prev !== ch) markers++
    } else if (ch === '[' || ch === '$') {
      markers++
    }
    prev = ch
  }
  return Math.max(1, markers + 1)
}

function isSafeImageDestination(dest: string): boolean {
  const colon = dest.indexOf(':')
  if (colon <= 0) return false
  return ALLOWED_IMAGE_SCHEMES.has(dest.slice(0, colon).toLowerCase())
}

/** O(N) single-line unsafe image sanitizer neutralizing non-HTTP(S) `![alt](dest)` outside inline code spans. */
function replaceUnsafeImagesOnLine(line: string): string {
  const n = line.length
  if (n < 4 || !line.includes('![')) return line

  const codeSpanEnd = new Map<number, number>(collectInlineCodeRanges(line))
  const matchingBracket = new Map<number, number>()
  const matchingParen = new Map<number, number>()
  const bracketStack: number[] = []
  const parenStack: number[] = []
  let lastCloseParen = -1

  for (let i = 0; i < n; i++) {
    const spanEnd = codeSpanEnd.get(i)
    if (spanEnd !== undefined) {
      i = spanEnd - 1
      continue
    }
    const ch = line[i]!
    if (ch === '\\') {
      i++
    } else if (ch === '[') {
      bracketStack.push(i)
    } else if (ch === ']') {
      const open = bracketStack.pop()
      if (open !== undefined) matchingBracket.set(open, i)
    } else if (ch === '(') {
      parenStack.push(i)
    } else if (ch === ')') {
      lastCloseParen = i
      const open = parenStack.pop()
      if (open !== undefined) matchingParen.set(open, i)
    }
  }

  if (matchingBracket.size === 0) return line

  const out: string[] = []
  let i = 0
  let noAngleCloseFrom = n

  while (i < n) {
    if (line[i] === '\\' && i + 1 < n) {
      out.push(line.slice(i, i + 2))
      i += 2
      continue
    }
    const spanEnd = codeSpanEnd.get(i)
    if (spanEnd !== undefined) {
      out.push(line.slice(i, spanEnd))
      i = spanEnd
      continue
    }
    if (line[i] === '!' && line[i + 1] === '[') {
      const altEnd = matchingBracket.get(i + 1)
      if (altEnd !== undefined && line[altEnd + 1] === '(') {
        const alt = line.slice(i + 2, altEnd) || '[image]'
        const openParen = altEnd + 1
        let k = openParen + 1
        while (k < n && (line[k] === ' ' || line[k] === '\t')) k++

        if (k < n && line[k] === '<') {
          if (k < noAngleCloseFrom && k < lastCloseParen) {
            const gt = line.indexOf('>', k + 1)
            if (gt > k && gt < lastCloseParen) {
              const cp = line.indexOf(')', gt + 1)
              if (cp > gt) {
                const dest = line.slice(k + 1, gt).trim()
                out.push(
                  isSafeImageDestination(dest) ? line.slice(i, cp + 1) : alt,
                )
                i = cp + 1
                continue
              }
            }
            noAngleCloseFrom = Math.min(noAngleCloseFrom, k)
          }
          out.push(line[i]!)
          i++
          continue
        }

        const closeParen = matchingParen.get(openParen)
        if (closeParen !== undefined) {
          let destEnd = k
          let depth = 0
          while (destEnd < closeParen) {
            const ch = line[destEnd]!
            if (ch === '\\') {
              destEnd = Math.min(destEnd + 2, closeParen)
              continue
            }
            if (ch === '(') depth++
            else if (ch === ')' && depth > 0) depth--
            else if ((ch === ' ' || ch === '\t') && depth === 0) break
            destEnd++
          }
          const dest = line.slice(k, destEnd).trim()
          out.push(
            isSafeImageDestination(dest) ? line.slice(i, closeParen + 1) : alt,
          )
          i = closeParen + 1
          continue
        }

        const prefixEnd = Math.min(k + 32, n)
        let stop = k
        while (stop < prefixEnd && line[stop] !== ' ' && line[stop] !== '\t') {
          stop++
        }
        const prefix = line.slice(k, stop).trim()
        if (prefix.includes(':') && !isSafeImageDestination(prefix)) {
          out.push(alt)
          break
        }
      }
    }
    out.push(line[i]!)
    i++
  }

  return out.join('')
}

/** Neutralizes non-HTTP(S) image schemes outside fenced lines. */
function sanitizeUnsafeImageSchemes(
  markdown: string,
  fencedLines?: ReadonlySet<number>,
): string {
  if (!markdown.includes('![')) return markdown
  const lines = markdown.split('\n')
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    if (fencedLines?.has(i)) continue
    const line = lines[i]!
    if (!line.includes('![')) continue
    const next = replaceUnsafeImagesOnLine(line)
    if (next !== line) {
      lines[i] = next
      changed = true
    }
  }
  return changed ? lines.join('\n') : markdown
}

type RefDef = { readonly normalizedLabel: string; readonly rawLine: string }

function parseReferenceDefinition(line: string): RefDef | null {
  const parsed = parseRefDefLine(line)
  return parsed ? { normalizedLabel: parsed.key, rawLine: line } : null
}

function appendRefDefsFromLines(
  lines: readonly string[],
  fencedLines: ReadonlySet<number> | undefined,
  defs: RefDef[],
  seen: Set<string>,
  budget: { totalBytes: number },
): boolean {
  for (let i = 0; i < lines.length; i++) {
    if (fencedLines?.has(i)) continue
    const line = lines[i]!
    if (!line.includes(']:')) continue
    const def = parseReferenceDefinition(line)
    if (!def || seen.has(def.normalizedLabel)) continue
    const bytes = utf8ByteLength(def.rawLine) + 1
    if (
      defs.length >= MAX_COLLECTED_REF_DEFS ||
      budget.totalBytes + bytes > MAX_REF_DEFS_TOTAL_BYTES
    ) {
      return false
    }
    seen.add(def.normalizedLabel)
    defs.push(def)
    budget.totalBytes += bytes
  }
  return true
}

function extractRefDefs(
  lines: readonly string[],
  fencedLines?: ReadonlySet<number>,
): RefDef[] {
  const defs: RefDef[] = []
  appendRefDefsFromLines(lines, fencedLines, defs, new Set(), { totalBytes: 0 })
  return defs
}

/**
 * Collects top-level Markdown reference-link definitions across all non-fenced
 * prose chunks of a message so links remain resolvable across structural
 * segment boundaries (code fences, artifact cards, `[[thread:...]]` pills).
 */
export function collectMessageRefDefs(
  chunks: readonly {
    readonly kind: string
    readonly text?: string
    readonly fencedLines?: ReadonlySet<number>
  }[],
): readonly RefDef[] {
  const defs: RefDef[] = []
  const seen = new Set<string>()
  const budget = { totalBytes: 0 }
  for (const chunk of chunks) {
    if (chunk.kind !== 'prose' || !chunk.text?.includes(']:')) continue
    if (
      !appendRefDefsFromLines(
        chunk.text.split('\n'),
        chunk.fencedLines,
        defs,
        seen,
        budget,
      )
    ) {
      return defs
    }
  }
  return defs
}

function isOnlyRefDefBlock(
  blockLines: readonly string[],
  fencedLines?: ReadonlySet<number>,
): boolean {
  let saw = false
  for (let i = 0; i < blockLines.length; i++) {
    if (fencedLines?.has(i)) return false
    const line = blockLines[i]!
    if (!line.trim()) continue
    if (!parseReferenceDefinition(line)) return false
    saw = true
  }
  return saw
}

function attachNeededRefDefs(
  chunk: string,
  defs: readonly RefDef[],
  fencedLines?: ReadonlySet<number>,
): string {
  if (defs.length === 0 || !chunk.includes('[')) return chunk
  const lines = chunk.split('\n')
  const localDefined = new Set(
    extractRefDefs(lines, fencedLines).map((d) => d.normalizedLabel),
  )
  const referenced = new Set<string>()
  for (let l = 0; l < lines.length; l++) {
    if (!fencedLines?.has(l)) collectLineRefLabels(lines[l]!, referenced, 200)
  }
  const needed = defs.filter(
    (d) =>
      referenced.has(d.normalizedLabel) && !localDefined.has(d.normalizedLabel),
  )
  return needed.length === 0
    ? chunk
    : `${chunk}\n\n${needed.map((d) => d.rawLine).join('\n')}`
}

function makeLargeTextCard(
  text: string,
  baseId: string,
  maxInlineSourceBytes: number,
  nextArtifactOrdinal: () => number,
): CanonicalDisplayArtifactCard {
  const trimmed = text.trim()
  const stats = measureSourceStats(trimmed)
  const artifactId = `${baseId}:text:${nextArtifactOrdinal()}`
  const bounded = boundInlineSource(trimmed, maxInlineSourceBytes)
  return {
    artifactId,
    kind: 'code',
    title: 'Large Text Output',
    language: 'text',
    lineCount: stats.lineCount,
    byteLength: stats.byteLength,
    previewRef: `inline:${artifactId}`,
    ...bounded,
  }
}

function isMonolithicDenseBlock(
  blockBytes: number,
  blockRuns: number,
): boolean {
  if (blockBytes > MAX_PROSE_CHUNK_BYTES * 4) return true
  if (blockRuns > MAX_PROSE_INLINE_RUNS * 3) return true
  return false
}

type LineBlock = {
  readonly lines: string[]
  readonly fencedLocal: Set<number>
}

function splitIntoTopLevelBlocks(
  lines: readonly string[],
  fencedLines?: ReadonlySet<number>,
): LineBlock[] {
  const blocks: LineBlock[] = []
  let current: string[] = []
  let fencedLocal = new Set<number>()

  const flush = () => {
    if (current.length === 0) return
    if (current.some((l) => l.trim().length > 0)) {
      blocks.push({ lines: current, fencedLocal })
    }
    current = []
    fencedLocal = new Set<number>()
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const isFenced = Boolean(fencedLines?.has(i))
    if (!isFenced && line.trim().length === 0) {
      flush()
    } else {
      if (isFenced) fencedLocal.add(current.length)
      current.push(line)
    }
  }
  flush()
  return blocks
}

/**
 * Splits a prose stretch into safe bounded `prose` chunks and offloads dense /
 * oversized plain-text blocks (e.g. 4,000-token runs) into `artifact_card` entries.
 */
export function splitSafeProseAndDenseCards(
  markdown: string,
  options: {
    baseId: string
    maxInlineSourceBytes: number
    nextArtifactOrdinal: () => number
    fencedLines?: ReadonlySet<number>
    messageRefDefs?: readonly RefDef[]
    dropStandaloneRefDefs?: boolean
  },
): SafeProsePiece[] {
  if (!markdown.trim()) return []
  const sanitized = sanitizeUnsafeImageSchemes(markdown, options.fencedLines)
  const totalBytes = utf8ByteLength(sanitized)
  const totalRuns = estimateInlineRunCount(sanitized)
  const lines = sanitized.split('\n')
  const refDefs =
    options.messageRefDefs && options.messageRefDefs.length > 0
      ? options.messageRefDefs
      : extractRefDefs(lines, options.fencedLines)

  if (
    totalBytes <= MAX_PROSE_CHUNK_BYTES &&
    totalRuns <= MAX_PROSE_INLINE_RUNS
  ) {
    if (
      options.dropStandaloneRefDefs &&
      refDefs.length > 0 &&
      isOnlyRefDefBlock(lines, options.fencedLines)
    ) {
      return []
    }
    const withDefs = attachNeededRefDefs(
      sanitized,
      refDefs,
      options.fencedLines,
    )
    return [
      {
        kind: 'prose',
        markdown: withDefs,
        ...(options.fencedLines?.size
          ? { fencedLines: options.fencedLines }
          : {}),
      },
    ]
  }

  const blocks = splitIntoTopLevelBlocks(lines, options.fencedLines)
  const out: SafeProsePiece[] = []

  const createAccumulator = (dropOnlyRefDefs: boolean) => {
    let accLines: string[] = []
    let accFenced = new Set<number>()
    let accBytes = 0
    let accRuns = 0

    const reset = () => {
      accLines = []
      accFenced = new Set<number>()
      accBytes = 0
      accRuns = 0
    }

    const flush = () => {
      if (accLines.length === 0) return
      if (
        dropOnlyRefDefs &&
        refDefs.length > 0 &&
        isOnlyRefDefBlock(accLines, accFenced)
      ) {
        reset()
        return
      }
      const text = attachNeededRefDefs(accLines.join('\n'), refDefs, accFenced)
      if (text.trim()) {
        out.push({
          kind: 'prose',
          markdown: text,
          ...(accFenced.size > 0 ? { fencedLines: accFenced } : {}),
        })
      }
      reset()
    }

    return {
      flush,
      append(
        chunkLines: readonly string[],
        chunkBytes: number,
        chunkRuns: number,
        separatorBytes: 1 | 2,
        fencedIndices?: Iterable<number>,
      ) {
        if (
          accLines.length > 0 &&
          (accBytes + chunkBytes + separatorBytes > MAX_PROSE_CHUNK_BYTES ||
            accRuns + chunkRuns > MAX_PROSE_INLINE_RUNS)
        ) {
          flush()
        }
        if (accLines.length > 0 && separatorBytes === 2) {
          accLines.push('')
          accBytes += 2
        }
        const baseOffset = accLines.length
        if (fencedIndices) {
          for (const localIdx of fencedIndices) {
            accFenced.add(baseOffset + localIdx)
          }
        }
        accLines.push(...chunkLines)
        accBytes +=
          chunkBytes + (separatorBytes === 1 && baseOffset > 0 ? 1 : 0)
        accRuns += chunkRuns
      },
    }
  }

  const pending = createAccumulator(true)

  const emitDenseLineOrOffload = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const runs = estimateInlineRunCount(trimmed)
    if (
      trimmed.length > MAX_INLINE_PLAIN_TEXT_CHARS ||
      runs > MAX_PROSE_INLINE_RUNS
    ) {
      out.push({
        kind: 'artifact_card',
        card: makeLargeTextCard(
          trimmed,
          options.baseId,
          options.maxInlineSourceBytes,
          options.nextArtifactOrdinal,
        ),
      })
      return
    }
    out.push({ kind: 'prose', markdown: trimmed })
  }

  for (const block of blocks) {
    if (
      refDefs.length > 0 &&
      isOnlyRefDefBlock(block.lines, block.fencedLocal)
    ) {
      continue
    }
    const blockText = block.lines.join('\n')
    const blockBytes = utf8ByteLength(blockText)
    const blockRuns = estimateInlineRunCount(blockText)

    if (
      blockBytes > MAX_PROSE_CHUNK_BYTES ||
      blockRuns > MAX_PROSE_INLINE_RUNS
    ) {
      pending.flush()
      if (
        block.lines.length === 1 ||
        isMonolithicDenseBlock(blockBytes, blockRuns)
      ) {
        out.push({
          kind: 'artifact_card',
          card: makeLargeTextCard(
            blockText,
            options.baseId,
            options.maxInlineSourceBytes,
            options.nextArtifactOrdinal,
          ),
        })
        continue
      }

      const group = createAccumulator(false)
      let idx = 0
      while (idx < block.lines.length) {
        if (block.fencedLocal.has(idx)) {
          let runEnd = idx
          while (
            runEnd + 1 < block.lines.length &&
            block.fencedLocal.has(runEnd + 1)
          ) {
            runEnd++
          }
          const runLines = block.lines.slice(idx, runEnd + 1)
          const runText = runLines.join('\n')
          const rb = utf8ByteLength(runText)
          const rr = estimateInlineRunCount(runText)
          if (rb > MAX_PROSE_CHUNK_BYTES || rr > MAX_PROSE_INLINE_RUNS) {
            group.flush()
            out.push({
              kind: 'artifact_card',
              card: makeLargeTextCard(
                runText,
                options.baseId,
                options.maxInlineSourceBytes,
                options.nextArtifactOrdinal,
              ),
            })
            idx = runEnd + 1
            continue
          }
          group.append(
            runLines,
            rb,
            rr,
            1,
            runLines.map((_, k) => k),
          )
          idx = runEnd + 1
          continue
        }

        const line = block.lines[idx]!
        const lb = utf8ByteLength(line)
        const lr = estimateInlineRunCount(line)
        if (lb > MAX_PROSE_CHUNK_BYTES || lr > MAX_PROSE_INLINE_RUNS) {
          group.flush()
          emitDenseLineOrOffload(line)
          idx++
          continue
        }
        group.append([line], lb, lr, 1)
        idx++
      }
      group.flush()
      continue
    }

    pending.append(block.lines, blockBytes, blockRuns, 2, block.fencedLocal)
  }

  pending.flush()
  return out
}
