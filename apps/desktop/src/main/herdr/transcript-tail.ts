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

      const probe = await io.readLines({
        on,
        path: binding.path,
        offset: 1,
        limit: 1,
      })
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
      const res = await io.readLines({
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
