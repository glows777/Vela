/**
 * Line-indexed `file.read` helpers shared by `createTranscriptTailReader` for
 * normal-sized (`<= 64 MiB`) Herdr JSONL transcripts.
 */

import {
  assertUnderAllowedRoot,
  isMissingTranscriptError,
} from './parsers/normalize.ts'
import type {
  FileSessionBinding,
  IndexedLine,
  TranscriptIO,
  TranscriptReadResult,
} from './parsers/types.ts'
import { isOver64MbError } from './transcript-byte-io.ts'

const OPEN_PROBE_LIMIT = 100
const MAX_HYDRATE_PER_READ = 50
const MAX_EARLIER_ROUNDS = 4
const OFFSET_OUT_OF_RANGE_RE = /offset\s+\d+:\s+the file has\s+(\d+)\s+lines/i

function parseOffsetOutOfRange(error: unknown): number | null {
  const message = error instanceof Error ? error.message : String(error)
  const match = OFFSET_OUT_OF_RANGE_RE.exec(message)
  if (!match?.[1]) return null
  const count = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(count) && count >= 0 ? count : null
}

export type SplitLinesResult = {
  lines: IndexedLine[]
  /** Next 1-based line offset to read on an incremental tail. */
  nextOffset: number
}

/**
 * Split a `file.read` response into complete `IndexedLine` rows.
 * Ignores an incomplete trailing line lacking `\n` when at EOF so in-flight writes
 * are re-read on the next incremental tail instead of corrupting parsing.
 */
export function splitCompleteLines(
  res: TranscriptReadResult,
  requestedOffset: number,
): SplitLinesResult {
  if (!res.text || res.last < res.first) {
    return { lines: [], nextOffset: requestedOffset }
  }
  const endsWithNewline = res.text.endsWith('\n')
  const parts = (endsWithNewline ? res.text.slice(0, -1) : res.text).split('\n')
  const trailingIncomplete = !endsWithNewline && res.last >= res.lines
  const truncatedMidFile = !endsWithNewline && res.last < res.lines
  if (trailingIncomplete || truncatedMidFile) {
    parts.pop()
  }
  const lines = parts.map((raw, index) => ({
    lineNumber: res.first + index,
    text: raw.endsWith('\r') ? raw.slice(0, -1) : raw,
  }))
  const nextOffset = trailingIncomplete
    ? res.first + lines.length
    : Math.max(requestedOffset, res.last + 1)
  return { lines, nextOffset }
}

export async function hydrateAgyLines(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  lineNumbers: readonly number[]
  storeLine: (lineNumber: number, text: string) => boolean
  hydrated: Set<number>
}): Promise<boolean> {
  const { binding, on, io, lineNumbers, storeLine, hydrated } = input
  if (binding.engine !== 'agy' || !binding.fullPath) return false
  assertUnderAllowedRoot('agy', binding.fullPath, io.homeDir, {
    agyDataDir: io.isLocal(on) ? io.agyDataDir : undefined,
    verifyLocal: io.isLocal(on),
  })
  const needed = lineNumbers
    .filter((num) => !hydrated.has(num))
    .slice(0, MAX_HYDRATE_PER_READ)
  if (needed.length === 0) return false

  let updated = false
  await Promise.all(
    needed.map(async (lineNumber) => {
      const res = await io
        .readLines({
          on,
          path: binding.fullPath!,
          offset: lineNumber,
          limit: 1,
        })
        .catch(() => null)
      if (!res || res.last < lineNumber || !res.text) return
      const fullLine = res.text.replace(/\r?\n$/, '')
      if (fullLine) {
        hydrated.add(lineNumber)
        if (storeLine(lineNumber, fullLine)) {
          updated = true
        }
      }
    }),
  )
  return updated
}

export type LineOpenOutcome =
  | { kind: 'cancelled' }
  | { kind: 'switch_byte' }
  | { kind: 'reopen' }
  | { kind: 'missing'; opened: boolean }
  | {
      kind: 'loaded'
      firstLine: number
      totalLines: number
      nextOffset: number
      lines: IndexedLine[]
    }

export async function openLineTranscript(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  pageSize: number
  isCancelled: () => boolean
}): Promise<LineOpenOutcome> {
  const { binding, on, io, pageSize, isCancelled } = input
  const probeLimit = Math.max(
    1,
    Math.min(Math.floor(pageSize / 2), OPEN_PROBE_LIMIT),
  )
  let probe: TranscriptReadResult
  try {
    probe = await io.readLines({
      on,
      path: binding.path,
      offset: 1,
      limit: probeLimit,
    })
  } catch (error) {
    if (isCancelled()) return { kind: 'cancelled' }
    if (!io.isLocal(on) && isOver64MbError(error))
      return { kind: 'switch_byte' }
    if (parseOffsetOutOfRange(error) === 0 || isMissingTranscriptError(error)) {
      return { kind: 'missing', opened: !isMissingTranscriptError(error) }
    }
    throw error
  }
  if (isCancelled()) return { kind: 'cancelled' }
  if (probe.lines === 0) return { kind: 'missing', opened: true }

  const start = Math.max(1, probe.lines - pageSize + 1)
  if (start === 1 && probe.last >= probe.lines) {
    const split = splitCompleteLines(probe, 1)
    return {
      kind: 'loaded',
      firstLine: 1,
      totalLines: probe.lines,
      nextOffset: split.nextOffset,
      lines: split.lines,
    }
  }

  const probeSplit = start <= probe.last ? splitCompleteLines(probe, 1) : null
  const canReuseProbe =
    probeSplit !== null &&
    probeSplit.lines.length > 0 &&
    start < probeSplit.nextOffset &&
    probeSplit.nextOffset <= probe.lines
  const secondOffset = canReuseProbe ? probeSplit.nextOffset : start
  const secondLimit = canReuseProbe
    ? Math.max(1, start + pageSize - secondOffset)
    : pageSize

  let res: TranscriptReadResult
  try {
    res = await io.readLines({
      on,
      path: binding.path,
      offset: secondOffset,
      limit: secondLimit,
    })
  } catch (error) {
    if (isCancelled()) return { kind: 'cancelled' }
    if (!io.isLocal(on) && isOver64MbError(error))
      return { kind: 'switch_byte' }
    if (canReuseProbe && parseOffsetOutOfRange(error) !== null) {
      return { kind: 'reopen' }
    }
    throw error
  }
  if (isCancelled()) return { kind: 'cancelled' }
  if (canReuseProbe && (res.lines < secondOffset || res.lines < probe.lines)) {
    return { kind: 'reopen' }
  }
  const lines: IndexedLine[] = []
  if (canReuseProbe) {
    for (const line of probeSplit.lines) {
      if (line.lineNumber >= start) lines.push(line)
    }
  }
  const split = splitCompleteLines(res, secondOffset)
  lines.push(...split.lines)
  return {
    kind: 'loaded',
    firstLine: start,
    totalLines: res.lines,
    nextOffset: split.nextOffset,
    lines,
  }
}

export type LineTailOutcome =
  | { kind: 'cancelled' }
  | { kind: 'reopen' }
  | { kind: 'empty'; opened?: boolean }
  | {
      kind: 'delta'
      totalLines: number
      nextOffset: number
      lines: IndexedLine[]
      overlapOnlySplit: boolean
    }

export async function tailLineTranscript(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  pageSize: number
  nextOffset: number
  getExpectedOverlap: (lineNumber: number) => string | undefined
  isCancelled: () => boolean
}): Promise<LineTailOutcome> {
  const {
    binding,
    on,
    io,
    pageSize,
    nextOffset,
    getExpectedOverlap,
    isCancelled,
  } = input
  // Real herdr-core rejects `file.read` when `offset > totalLines`. Read from
  // `nextOffset - 1` (overlap of 1 line) so EOF refreshes succeed cleanly and
  // file truncation/rewrites are detected in the same RPC.
  const readOffset = Math.max(1, nextOffset - 1)
  const readLimit = pageSize + (readOffset < nextOffset ? 1 : 0)
  let res: TranscriptReadResult
  try {
    res = await io.readLines({
      on,
      path: binding.path,
      offset: readOffset,
      limit: readLimit,
    })
  } catch (error) {
    if (isCancelled()) return { kind: 'cancelled' }
    if (!io.isLocal(on) && isOver64MbError(error)) return { kind: 'reopen' }
    const reportedLines = parseOffsetOutOfRange(error)
    if (reportedLines === 0 || isMissingTranscriptError(error)) {
      return {
        kind: 'empty',
        ...(isMissingTranscriptError(error) ? { opened: false } : {}),
      }
    }
    if (reportedLines !== null) return { kind: 'reopen' }
    throw error
  }
  if (isCancelled()) return { kind: 'cancelled' }
  if (res.lines === 0) return { kind: 'empty' }
  if (res.lines < readOffset) return { kind: 'reopen' }

  const overlapExpected =
    readOffset < nextOffset ? getExpectedOverlap(readOffset) : undefined

  if (
    readOffset < nextOffset &&
    res.last === readOffset &&
    res.lines >= nextOffset
  ) {
    if (overlapExpected !== undefined) {
      if (res.text.endsWith('\n')) {
        const raw = res.text.slice(0, -1)
        const overlapText = raw.endsWith('\r') ? raw.slice(0, -1) : raw
        if (overlapText !== overlapExpected) return { kind: 'reopen' }
      } else if (!overlapExpected.startsWith(res.text)) {
        return { kind: 'reopen' }
      }
    }
    // Overlap line alone filled the file.read byte cap while newer lines exist;
    // read directly from nextOffset (guaranteed <= res.lines).
    res = await io.readLines({
      on,
      path: binding.path,
      offset: nextOffset,
      limit: pageSize,
    })
    if (isCancelled()) return { kind: 'cancelled' }
    const split = splitCompleteLines(res, nextOffset)
    return {
      kind: 'delta',
      totalLines: res.lines,
      nextOffset: split.nextOffset,
      lines: split.lines,
      overlapOnlySplit: true,
    }
  }

  const split = splitCompleteLines(res, readOffset)
  if (overlapExpected !== undefined) {
    const firstParsed = split.lines[0]
    if (firstParsed && firstParsed.lineNumber === readOffset) {
      if (firstParsed.text !== overlapExpected) return { kind: 'reopen' }
    } else if (
      split.lines.length === 0 &&
      res.first === readOffset &&
      res.last >= readOffset &&
      !res.text.endsWith('\n') &&
      !overlapExpected.startsWith(res.text)
    ) {
      return { kind: 'reopen' }
    }
  }

  return {
    kind: 'delta',
    totalLines: res.lines,
    nextOffset: Math.max(nextOffset, split.nextOffset),
    lines: split.lines.filter((line) => line.lineNumber >= nextOffset),
    overlapOnlySplit: false,
  }
}

export async function readLineEarlierRange(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  forFirstLine: number
  pageSize: number
  expectedTotalLines: number
  shouldContinue?: () => boolean
}): Promise<
  | {
      kind: 'page'
      targetStart: number
      complete: boolean
      lines: IndexedLine[]
      totalLines: number
    }
  | { kind: 'shrunk' }
  | { kind: 'cancelled' }
> {
  const {
    binding,
    on,
    io,
    forFirstLine,
    pageSize,
    expectedTotalLines,
    shouldContinue,
  } = input
  const targetStart = Math.max(1, forFirstLine - pageSize)
  const targetEnd = forFirstLine - 1
  let cursor = targetStart
  let observedTotalLines = expectedTotalLines
  const lines: IndexedLine[] = []

  // Loop briefly when the 8 MiB file.read cap splits the requested earlier range.
  for (
    let round = 0;
    round < MAX_EARLIER_ROUNDS && cursor <= targetEnd;
    round++
  ) {
    if (shouldContinue && !shouldContinue()) return { kind: 'cancelled' }
    const res = await io.readLines({
      on,
      path: binding.path,
      offset: cursor,
      limit: targetEnd - cursor + 1,
    })
    if (shouldContinue && !shouldContinue()) return { kind: 'cancelled' }
    if (res.lines < targetEnd || res.lines < expectedTotalLines) {
      return { kind: 'shrunk' }
    }
    observedTotalLines = Math.max(observedTotalLines, res.lines)
    if (res.last < res.first) break
    const split = splitCompleteLines(res, cursor)
    for (const line of split.lines) {
      if (line.lineNumber <= targetEnd) {
        lines.push(line)
      }
    }
    const next = res.last + 1
    if (next <= cursor) break
    cursor = next
  }

  return {
    kind: 'page',
    targetStart,
    complete: cursor > targetEnd,
    lines,
    totalLines: observedTotalLines,
  }
}
