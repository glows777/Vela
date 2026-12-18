import type { Message } from '../../shared/bridge.ts'
import { parseTranscript } from './parsers/index.ts'
import { assertUnderAllowedRoot } from './parsers/normalize.ts'
import type {
  FileSessionBinding,
  IndexedLine,
  ParsedTranscript,
  TranscriptIO,
  TranscriptReadResult,
} from './parsers/types.ts'
import { stabilizeParsedMessages } from './transcript-stabilize.ts'

export const DEFAULT_TAIL_PAGE_SIZE = 200
const OPEN_PROBE_LIMIT = 100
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

export interface TranscriptTailReader {
  /** Probe total line count and load the trailing page (default 200 lines). */
  open(): Promise<ParsedTranscript>
  /** Fetch and merge newly completed lines starting from `nextOffset`. */
  tail(): Promise<ParsedTranscript>
  /** Load the page strictly before `firstLine` and return the combined parsed view. */
  loadEarlier(): Promise<ParsedTranscript>
  /** Silently prefetch at most 1 earlier page strictly before `firstLine` without mutating visible lines. */
  prefetchEarlier(): Promise<void>
  /** Drop any cached or in-flight earlier prefetch (on reset, unwatch, pause, or dispose). */
  invalidatePrefetch(): void
  /** True when the current `firstLine` frontier is eligible for a background prefetch attempt. */
  shouldPrefetchEarlier(): boolean
}

type PrefetchedPage = {
  forFirstLine: number
  targetStart: number
  complete: boolean
  lines: IndexedLine[]
  totalLines: number
}

type EarlierReadOutcome =
  | { kind: 'page'; page: PrefetchedPage }
  | { kind: 'shrunk' }
  | { kind: 'cancelled' }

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
  const lineStore = new Map<number, IndexedLine>()
  const hydrated = new Set<number>()
  const hydratedRawLines = new Map<number, string>()
  let sortedLines: IndexedLine[] | null = null
  let lastSortedLineNumber = 0
  let lastSnapshot: ParsedTranscript | null = null
  let hasPendingAgyHydration = false
  let firstLine = 1
  let totalLines = 0
  let nextOffset = 1
  let opened = false
  let resetGen = 0
  let prefetchGen = 0
  let prefetched: PrefetchedPage | null = null
  let failedPrefetchForFirstLine: number | null = null
  let prefetchInFlight: {
    gen: number
    forFirstLine: number
    promise: Promise<PrefetchedPage | null>
  } | null = null
  let openInFlight: Promise<ParsedTranscript> | null = null
  let loadEarlierInFlight: Promise<ParsedTranscript> | null = null
  let lastMessages: Message[] = []

  const storeLine = (lineNumber: number, text: string): boolean => {
    const existing = lineStore.get(lineNumber)
    if (existing && existing.text === text) return false
    const entry: IndexedLine = { lineNumber, text }
    lineStore.set(lineNumber, entry)
    if (sortedLines !== null) {
      if (lineNumber > lastSortedLineNumber) {
        sortedLines.push(entry)
        lastSortedLineNumber = lineNumber
      } else {
        sortedLines = null
      }
    }
    return true
  }

  const clearLineStore = (): void => {
    lineStore.clear()
    hydrated.clear()
    hydratedRawLines.clear()
    sortedLines = null
    lastSortedLineNumber = 0
    lastMessages = []
    lastSnapshot = null
    hasPendingAgyHydration = false
  }

  const invalidatePrefetch = (): void => {
    prefetchGen += 1
    prefetched = null
    prefetchInFlight = null
    failedPrefetchForFirstLine = null
  }

  const resetPagingState = (): void => {
    resetGen += 1
    loadEarlierInFlight = null
    invalidatePrefetch()
  }

  const readEarlierPage = async (
    forFirstLine: number,
    shouldContinue?: () => boolean,
  ): Promise<EarlierReadOutcome> => {
    const targetStart = Math.max(1, forFirstLine - pageSize)
    const targetEnd = forFirstLine - 1
    const expectedMinLines = totalLines
    let cursor = targetStart
    let observedTotalLines = totalLines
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
      if (res.lines < targetEnd || res.lines < expectedMinLines) {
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
      page: {
        forFirstLine,
        targetStart,
        complete: cursor > targetEnd,
        lines,
        totalLines: observedTotalLines,
      },
    }
  }

  const applyEarlierPage = (page: PrefetchedPage): void => {
    totalLines = Math.max(totalLines, page.totalLines)
    for (const line of page.lines) {
      storeLine(line.lineNumber, line.text)
    }
    if (page.complete) {
      firstLine = page.targetStart
    }
    lastSnapshot = null
    failedPrefetchForFirstLine = null
  }

  const assertPathAllowed = (): void => {
    assertUnderAllowedRoot(binding.engine, binding.path, io.homeDir, {
      agyDataDir: io.isLocal(on) ? io.agyDataDir : undefined,
      verifyLocal: io.isLocal(on),
    })
  }

  const orderedLines = (): IndexedLine[] => {
    if (sortedLines !== null) return sortedLines
    const ordered = [...lineStore.values()].sort(
      (a, b) => a.lineNumber - b.lineNumber,
    )
    sortedLines = ordered
    lastSortedLineNumber =
      ordered.length > 0 ? ordered[ordered.length - 1]!.lineNumber : 0
    return ordered
  }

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
        storeLine: (lineNumber, fullText) => {
          const prevRaw = lineStore.get(lineNumber)?.text
          if (prevRaw !== undefined && !hydratedRawLines.has(lineNumber)) {
            hydratedRawLines.set(lineNumber, prevRaw)
          }
          return storeLine(lineNumber, fullText)
        },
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
    hasPendingAgyHydration =
      binding.engine === 'agy' &&
      Boolean(binding.fullPath) &&
      Boolean(result.truncatedContentLines?.some((num) => !hydrated.has(num)))
    const messages = stabilizeParsedMessages(lastMessages, result.messages)
    lastMessages = messages
    const snapshot: ParsedTranscript = {
      messages,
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
    lastSnapshot = snapshot
    return snapshot
  }

  return {
    async open(): Promise<ParsedTranscript> {
      assertPathAllowed()
      resetPagingState()
      const myResetGen = resetGen
      clearLineStore()
      firstLine = 1
      totalLines = 0
      nextOffset = 1
      opened = false

      const run = (async (): Promise<ParsedTranscript> => {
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
          if (resetGen !== myResetGen) {
            return openInFlight ? openInFlight : buildSnapshot()
          }
          if (
            parseOffsetOutOfRange(error) === 0 ||
            isMissingTranscriptError(error)
          ) {
            opened = !isMissingTranscriptError(error)
            firstLine = 1
            totalLines = 0
            nextOffset = 1
            const empty: ParsedTranscript = {
              messages: [],
              hasEarlier: false,
              firstLine: 1,
              totalLines: 0,
              nextOffset: 1,
            }
            lastSnapshot = empty
            return empty
          }
          throw error
        }
        if (resetGen !== myResetGen) {
          return openInFlight ? openInFlight : buildSnapshot()
        }
        opened = true
        totalLines = probe.lines
        if (totalLines === 0) {
          firstLine = 1
          nextOffset = 1
          const empty: ParsedTranscript = {
            messages: [],
            hasEarlier: false,
            firstLine: 1,
            totalLines: 0,
            nextOffset: 1,
          }
          lastSnapshot = empty
          return empty
        }

        const start = Math.max(1, totalLines - pageSize + 1)
        if (start === 1 && probe.last >= totalLines) {
          const split = splitCompleteLines(probe, 1)
          for (const line of split.lines) {
            storeLine(line.lineNumber, line.text)
          }
          firstLine = 1
          nextOffset = split.nextOffset
          return buildSnapshot()
        }

        const probeSplit =
          start <= probe.last ? splitCompleteLines(probe, 1) : null
        const canReuseProbe =
          probeSplit !== null &&
          probeSplit.lines.length > 0 &&
          start < probeSplit.nextOffset &&
          probeSplit.nextOffset <= totalLines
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
          if (resetGen !== myResetGen) {
            return openInFlight ? openInFlight : buildSnapshot()
          }
          if (canReuseProbe && parseOffsetOutOfRange(error) !== null) {
            return this.open()
          }
          throw error
        }
        if (resetGen !== myResetGen) {
          return openInFlight ? openInFlight : buildSnapshot()
        }
        if (
          canReuseProbe &&
          (res.lines < secondOffset || res.lines < totalLines)
        ) {
          return this.open()
        }
        totalLines = res.lines
        if (canReuseProbe) {
          for (const line of probeSplit.lines) {
            if (line.lineNumber >= start) {
              storeLine(line.lineNumber, line.text)
            }
          }
        }
        const split = splitCompleteLines(res, secondOffset)
        for (const line of split.lines) {
          storeLine(line.lineNumber, line.text)
        }
        firstLine = start
        nextOffset = split.nextOffset
        return buildSnapshot()
      })()

      openInFlight = run
      try {
        return await run
      } finally {
        if (openInFlight === run) {
          openInFlight = null
        }
      }
    },

    async tail(): Promise<ParsedTranscript> {
      if (openInFlight) return openInFlight
      if (!opened) return this.open()
      assertPathAllowed()

      // Real herdr-core rejects `file.read` when `offset > totalLines`. Read from
      // `nextOffset - 1` (overlap of 1 line) so EOF refreshes succeed cleanly and
      // file truncation/rewrites are detected in the same RPC.
      const myResetGen = resetGen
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
        if (resetGen !== myResetGen) {
          return openInFlight ? openInFlight : buildSnapshot()
        }
        const reportedLines = parseOffsetOutOfRange(error)
        if (reportedLines === 0 || isMissingTranscriptError(error)) {
          resetPagingState()
          clearLineStore()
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
      if (resetGen !== myResetGen) {
        return openInFlight ? openInFlight : buildSnapshot()
      }

      if (res.lines === 0) {
        resetPagingState()
        clearLineStore()
        firstLine = 1
        totalLines = 0
        nextOffset = 1
        return buildSnapshot()
      }
      if (res.lines < readOffset) {
        return this.open()
      }

      const overlapExpected =
        readOffset < nextOffset
          ? (hydratedRawLines.get(readOffset) ??
            lineStore.get(readOffset)?.text)
          : undefined

      if (
        readOffset < nextOffset &&
        res.last === readOffset &&
        res.lines >= nextOffset
      ) {
        if (overlapExpected !== undefined) {
          if (res.text.endsWith('\n')) {
            const raw = res.text.slice(0, -1)
            const overlapText = raw.endsWith('\r') ? raw.slice(0, -1) : raw
            if (overlapText !== overlapExpected) return this.open()
          } else if (!overlapExpected.startsWith(res.text)) {
            return this.open()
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
        if (resetGen !== myResetGen) {
          return openInFlight ? openInFlight : buildSnapshot()
        }
        totalLines = res.lines
        const split = splitCompleteLines(res, nextOffset)
        for (const line of split.lines) {
          storeLine(line.lineNumber, line.text)
        }
        nextOffset = split.nextOffset
        lastSnapshot = null
        return buildSnapshot()
      }

      const prevTotalLines = totalLines
      const prevNextOffset = nextOffset
      const split = splitCompleteLines(res, readOffset)
      if (overlapExpected !== undefined) {
        const firstParsed = split.lines[0]
        if (firstParsed && firstParsed.lineNumber === readOffset) {
          if (firstParsed.text !== overlapExpected) {
            return this.open()
          }
        } else if (
          split.lines.length === 0 &&
          res.first === readOffset &&
          res.last >= readOffset &&
          !res.text.endsWith('\n') &&
          !overlapExpected.startsWith(res.text)
        ) {
          return this.open()
        }
      }

      totalLines = res.lines
      let changed = false
      for (const line of split.lines) {
        if (line.lineNumber < nextOffset) continue
        if (storeLine(line.lineNumber, line.text)) {
          changed = true
        }
      }
      nextOffset = Math.max(nextOffset, split.nextOffset)
      if (
        !changed &&
        totalLines === prevTotalLines &&
        nextOffset === prevNextOffset &&
        lastSnapshot !== null &&
        !hasPendingAgyHydration
      ) {
        return lastSnapshot
      }
      lastSnapshot = null
      return buildSnapshot()
    },

    async loadEarlier(): Promise<ParsedTranscript> {
      if (openInFlight) return openInFlight
      if (!opened) return this.open()
      if (firstLine <= 1) {
        return lastSnapshot !== null && !hasPendingAgyHydration
          ? lastSnapshot
          : buildSnapshot()
      }
      if (loadEarlierInFlight) return loadEarlierInFlight

      const run = (async (): Promise<ParsedTranscript> => {
        assertPathAllowed()
        const myResetGen = resetGen
        const targetFirstLine = firstLine

        let page: PrefetchedPage | null = null
        if (prefetched && prefetched.forFirstLine === targetFirstLine) {
          page = prefetched
          prefetched = null
        } else if (
          prefetchInFlight &&
          prefetchInFlight.forFirstLine === targetFirstLine
        ) {
          const pending = await prefetchInFlight.promise
          if (
            pending &&
            resetGen === myResetGen &&
            firstLine === targetFirstLine
          ) {
            if (prefetched === pending) prefetched = null
            page = pending
          }
        }

        if (resetGen !== myResetGen) {
          return openInFlight ? openInFlight : buildSnapshot()
        }

        if (!page) {
          invalidatePrefetch()
          const fetched = await readEarlierPage(
            targetFirstLine,
            () => resetGen === myResetGen && firstLine === targetFirstLine,
          )
          if (resetGen !== myResetGen) {
            return openInFlight ? openInFlight : buildSnapshot()
          }
          if (fetched.kind === 'shrunk') {
            return this.open()
          }
          if (fetched.kind !== 'page') {
            return buildSnapshot()
          }
          page = fetched.page
        }

        applyEarlierPage(page)
        return buildSnapshot()
      })()

      loadEarlierInFlight = run
      try {
        return await run
      } finally {
        if (loadEarlierInFlight === run) {
          loadEarlierInFlight = null
        }
      }
    },

    async prefetchEarlier(): Promise<void> {
      if (openInFlight || !opened || firstLine <= 1 || totalLines === 0) return
      if (failedPrefetchForFirstLine === firstLine) return
      if (prefetched && prefetched.forFirstLine === firstLine) return
      if (prefetchInFlight && prefetchInFlight.forFirstLine === firstLine) {
        await prefetchInFlight.promise
        return
      }
      try {
        assertPathAllowed()
      } catch {
        return
      }

      const targetFirstLine = firstLine
      const myResetGen = resetGen
      const myPrefetchGen = ++prefetchGen
      prefetched = null

      const promise = readEarlierPage(
        targetFirstLine,
        () =>
          prefetchGen === myPrefetchGen &&
          resetGen === myResetGen &&
          firstLine === targetFirstLine,
      )
        .then((outcome) => {
          const stillCurrent =
            prefetchGen === myPrefetchGen &&
            resetGen === myResetGen &&
            firstLine === targetFirstLine
          if (!stillCurrent) return null
          if (outcome.kind === 'page') {
            prefetched = outcome.page
            return outcome.page
          }
          if (outcome.kind === 'shrunk') {
            failedPrefetchForFirstLine = targetFirstLine
          }
          return null
        })
        .catch(() => {
          if (
            prefetchGen === myPrefetchGen &&
            resetGen === myResetGen &&
            firstLine === targetFirstLine
          ) {
            failedPrefetchForFirstLine = targetFirstLine
          }
          return null
        })
        .finally(() => {
          if (prefetchInFlight?.gen === myPrefetchGen) {
            prefetchInFlight = null
          }
        })

      prefetchInFlight = {
        gen: myPrefetchGen,
        forFirstLine: targetFirstLine,
        promise,
      }
      await promise
    },

    invalidatePrefetch,

    shouldPrefetchEarlier(): boolean {
      return (
        !openInFlight &&
        opened &&
        firstLine > 1 &&
        totalLines > 0 &&
        failedPrefetchForFirstLine !== firstLine &&
        !(prefetched !== null && prefetched.forFirstLine === firstLine) &&
        !(
          prefetchInFlight !== null &&
          prefetchInFlight.forFirstLine === firstLine
        )
      )
    },
  }
}
