import { parseTranscript } from './parsers/index.ts'
import { assertUnderAllowedRoot } from './parsers/normalize.ts'
import type {
  FileSessionBinding,
  IndexedLine,
  ParsedTranscript,
  TranscriptIO,
  TranscriptReadResult,
} from './parsers/types.ts'

export const DEFAULT_TAIL_PAGE_SIZE = 200
const MAX_HYDRATE_PER_READ = 50
const MAX_EARLIER_ROUNDS = 4
const OFFSET_OUT_OF_RANGE_RE = /offset\s+\d+:\s+the file has\s+(\d+)\s+lines/i
const MISSING_TRANSCRIPT_RE =
  /\b(?:enoent|no such file|not found|does not exist)\b/i

/** True when a transcript file or newly launched session row has not materialized on disk/DB yet. */
export function isMissingTranscriptError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; kind?: unknown }
    if (rec.code === 'ENOENT' || rec.kind === 'not_found') return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return MISSING_TRANSCRIPT_RE.test(message)
}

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

async function hydrateAgyLines(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  lineNumbers: readonly number[]
  target: Map<number, string>
  hydrated: Set<number>
}): Promise<boolean> {
  const { binding, on, io, lineNumbers, target, hydrated } = input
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
        target.set(lineNumber, fullLine)
        updated = true
      }
    }),
  )
  return updated
}

export interface TranscriptTailReader {
  /** Probe total line count and load the trailing page (default 200 lines). */
  open(): Promise<ParsedTranscript>
  /** Fetch and merge newly completed lines starting from `nextOffset`. */
  tail(): Promise<ParsedTranscript>
  /** Load the page strictly before `firstLine` and return the combined parsed view. */
  loadEarlier(): Promise<ParsedTranscript>
}

/**
 * Bounded, incremental JSONL tail reader backed by `TranscriptIO.readLines`.
 * Retains fetched lines in memory by 1-based line number so `pi`/`claude` branch
 * links and tool call/result pairs stay coherent across `tail()` and `loadEarlier()`.
 */
export function createTranscriptTailReader(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  pageSize?: number
}): TranscriptTailReader {
  const { binding, on, io } = input
  const pageSize = Math.max(1, input.pageSize ?? DEFAULT_TAIL_PAGE_SIZE)
  const lineStore = new Map<number, string>()
  const hydrated = new Set<number>()
  let firstLine = 1
  let totalLines = 0
  let nextOffset = 1
  let opened = false

  const assertPathAllowed = (): void => {
    assertUnderAllowedRoot(binding.engine, binding.path, io.homeDir, {
      agyDataDir: io.isLocal(on) ? io.agyDataDir : undefined,
      verifyLocal: io.isLocal(on),
    })
  }

  const orderedLines = (): IndexedLine[] =>
    [...lineStore.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([lineNumber, text]) => ({ lineNumber, text }))

  const buildSnapshot = async (): Promise<ParsedTranscript> => {
    const firstPass = parseTranscript(
      binding.engine,
      orderedLines(),
      binding.sessionId,
    )
    let result = firstPass
    if (firstPass.truncatedContentLines?.length) {
      const changed = await hydrateAgyLines({
        binding,
        on,
        io,
        lineNumbers: firstPass.truncatedContentLines,
        target: lineStore,
        hydrated,
      })
      if (changed) {
        result = parseTranscript(
          binding.engine,
          orderedLines(),
          binding.sessionId,
        )
      }
    }
    return {
      messages: result.messages,
      ...(result.model ? { model: result.model } : {}),
      ...(result.effort ? { effort: result.effort } : {}),
      ...(result.permissionMode
        ? { permissionMode: result.permissionMode }
        : {}),
      ...(result.contextUsage ? { contextUsage: result.contextUsage } : {}),
      hasEarlier: firstLine > 1 && totalLines > 0,
      firstLine,
      totalLines,
      nextOffset,
    }
  }

  return {
    async open(): Promise<ParsedTranscript> {
      assertPathAllowed()
      lineStore.clear()
      hydrated.clear()
      opened = true

      let probe: TranscriptReadResult
      try {
        probe = await io.readLines({
          on,
          path: binding.path,
          offset: 1,
          limit: 1,
        })
      } catch (error) {
        if (
          parseOffsetOutOfRange(error) === 0 ||
          isMissingTranscriptError(error)
        ) {
          opened = !isMissingTranscriptError(error)
          firstLine = 1
          totalLines = 0
          nextOffset = 1
          return {
            messages: [],
            hasEarlier: false,
            firstLine: 1,
            totalLines: 0,
            nextOffset: 1,
          }
        }
        throw error
      }
      totalLines = probe.lines
      if (totalLines === 0) {
        firstLine = 1
        nextOffset = 1
        return {
          messages: [],
          hasEarlier: false,
          firstLine: 1,
          totalLines: 0,
          nextOffset: 1,
        }
      }

      const start = Math.max(1, totalLines - pageSize + 1)
      const res = await io.readLines({
        on,
        path: binding.path,
        offset: start,
        limit: pageSize,
      })
      totalLines = res.lines
      const split = splitCompleteLines(res, start)
      for (const line of split.lines) {
        lineStore.set(line.lineNumber, line.text)
      }
      firstLine = start
      nextOffset = split.nextOffset
      return buildSnapshot()
    },

    async tail(): Promise<ParsedTranscript> {
      if (!opened) return this.open()
      assertPathAllowed()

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
        const reportedLines = parseOffsetOutOfRange(error)
        if (reportedLines === 0 || isMissingTranscriptError(error)) {
          lineStore.clear()
          hydrated.clear()
          if (isMissingTranscriptError(error)) opened = false
          firstLine = 1
          totalLines = 0
          nextOffset = 1
          return buildSnapshot()
        }
        if (reportedLines !== null) {
          return this.open()
        }
        throw error
      }

      if (res.lines === 0) {
        lineStore.clear()
        hydrated.clear()
        firstLine = 1
        totalLines = 0
        nextOffset = 1
        return buildSnapshot()
      }
      if (res.lines < readOffset) {
        return this.open()
      }

      if (
        readOffset < nextOffset &&
        res.last === readOffset &&
        res.lines >= nextOffset
      ) {
        // Overlap line alone filled the file.read byte cap while newer lines exist;
        // read directly from nextOffset (guaranteed <= res.lines).
        res = await io.readLines({
          on,
          path: binding.path,
          offset: nextOffset,
          limit: pageSize,
        })
        totalLines = res.lines
        const split = splitCompleteLines(res, nextOffset)
        for (const line of split.lines) {
          lineStore.set(line.lineNumber, line.text)
        }
        nextOffset = split.nextOffset
        return buildSnapshot()
      }

      totalLines = res.lines
      const split = splitCompleteLines(res, readOffset)
      for (const line of split.lines) {
        if (line.lineNumber < nextOffset) continue
        lineStore.set(line.lineNumber, line.text)
      }
      nextOffset = Math.max(nextOffset, split.nextOffset)
      return buildSnapshot()
    },

    async loadEarlier(): Promise<ParsedTranscript> {
      if (!opened) return this.open()
      if (firstLine <= 1) return buildSnapshot()
      assertPathAllowed()

      const targetStart = Math.max(1, firstLine - pageSize)
      const targetEnd = firstLine - 1
      let cursor = targetStart

      // Loop briefly when the 8 MiB file.read cap splits the requested earlier range.
      for (
        let round = 0;
        round < MAX_EARLIER_ROUNDS && cursor <= targetEnd;
        round++
      ) {
        const res = await io.readLines({
          on,
          path: binding.path,
          offset: cursor,
          limit: targetEnd - cursor + 1,
        })
        totalLines = Math.max(totalLines, res.lines)
        if (res.last < res.first) break
        const split = splitCompleteLines(res, cursor)
        for (const line of split.lines) {
          if (line.lineNumber <= targetEnd) {
            lineStore.set(line.lineNumber, line.text)
          }
        }
        const next = res.last + 1
        if (next <= cursor) break
        cursor = next
      }

      if (cursor > targetEnd) {
        firstLine = targetStart
      }
      return buildSnapshot()
    },
  }
}
