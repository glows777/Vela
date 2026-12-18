import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../shared/bridge.ts'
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

function toolsEqual(
  a: readonly MessageToolCall[] | undefined,
  b: readonly MessageToolCall[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.status !== y.status ||
      x.isError !== y.isError ||
      x.durationMs !== y.durationMs ||
      x.output !== y.output
    ) {
      return false
    }
    if (x.input !== y.input) {
      if (
        typeof x.input !== 'object' ||
        typeof y.input !== 'object' ||
        x.input === null ||
        y.input === null ||
        JSON.stringify(x.input) !== JSON.stringify(y.input)
      ) {
        return false
      }
    }
    if (x.resultBlocks !== y.resultBlocks) {
      if (
        !x.resultBlocks ||
        !y.resultBlocks ||
        x.resultBlocks.length !== y.resultBlocks.length ||
        JSON.stringify(x.resultBlocks) !== JSON.stringify(y.resultBlocks)
      ) {
        return false
      }
    }
  }
  return true
}

function blocksEqual(
  a: readonly ReplyBlock[] | undefined,
  b: readonly ReplyBlock[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (x.type !== y.type) return false
    if (x.type === 'tool' && y.type === 'tool') {
      if (x.id !== y.id) return false
    } else if (x.type === 'thinking' && y.type === 'thinking') {
      if (x.text !== y.text || x.index !== y.index) return false
    } else if (x.type === 'text' && y.type === 'text') {
      if (
        x.text !== y.text ||
        x.index !== y.index ||
        x.commentary !== y.commentary
      ) {
        return false
      }
    } else if (x.type === 'image' && y.type === 'image') {
      if (
        x.index !== y.index ||
        JSON.stringify(x.image) !== JSON.stringify(y.image)
      ) {
        return false
      }
    }
  }
  return true
}

function messagesStructurallyEqual(a: Message, b: Message): boolean {
  if (a === b) return true
  return (
    a.id === b.id &&
    a.sessionId === b.sessionId &&
    a.role === b.role &&
    a.text === b.text &&
    a.thinking === b.thinking &&
    a.createdAt === b.createdAt &&
    a.durationMs === b.durationMs &&
    a.runId === b.runId &&
    a.senderName === b.senderName &&
    a.postedByApp === b.postedByApp &&
    toolsEqual(a.tools, b.tools) &&
    blocksEqual(a.blocks, b.blocks) &&
    (a.images === b.images ||
      JSON.stringify(a.images) === JSON.stringify(b.images))
  )
}

function stabilizeParsedMessages(
  prev: readonly Message[],
  next: Message[],
): Message[] {
  if (prev.length === 0 || next.length === 0) return next
  const prevById = new Map<string, Message>()
  for (const msg of prev) prevById.set(msg.id, msg)
  let changed = prev.length !== next.length
  const out = new Array<Message>(next.length)
  for (let i = 0; i < next.length; i++) {
    const candidate = next[i]!
    const existing = prevById.get(candidate.id)
    if (existing && messagesStructurallyEqual(existing, candidate)) {
      out[i] = existing
      if (prev[i] !== existing) changed = true
    } else {
      out[i] = candidate
      changed = true
    }
  }
  return changed ? out : (prev as Message[])
}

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
  const lineStore = new Map<number, string>()
  const hydrated = new Set<number>()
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
  let lastSnapshot: ParsedTranscript | null = null
  let hasPendingHydration = false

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
      lineStore.set(line.lineNumber, line.text)
    }
    if (page.complete) {
      firstLine = page.targetStart
    }
    failedPrefetchForFirstLine = null
  }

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
    const remainingTruncated = result.truncatedContentLines?.some(
      (lineNum) => !hydrated.has(lineNum),
    )
    hasPendingHydration = Boolean(
      binding.engine === 'agy' && binding.fullPath && remainingTruncated,
    )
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
      lineStore.clear()
      hydrated.clear()
      lastMessages = []
      lastSnapshot = null
      hasPendingHydration = false
      firstLine = 1
      totalLines = 0
      nextOffset = 1
      opened = false

      const run = (async (): Promise<ParsedTranscript> => {
        let probe: TranscriptReadResult
        try {
          probe = await io.readLines({
            on,
            path: binding.path,
            offset: 1,
            limit: 1,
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
        if (resetGen !== myResetGen) {
          return openInFlight ? openInFlight : buildSnapshot()
        }
        opened = true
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
        if (resetGen !== myResetGen) {
          return openInFlight ? openInFlight : buildSnapshot()
        }
        totalLines = res.lines
        const split = splitCompleteLines(res, start)
        for (const line of split.lines) {
          lineStore.set(line.lineNumber, line.text)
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
          resetPagingState()
          lineStore.clear()
          hydrated.clear()
          lastMessages = []
          lastSnapshot = null
          hasPendingHydration = false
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
        resetPagingState()
        lineStore.clear()
        hydrated.clear()
        lastMessages = []
        lastSnapshot = null
        hasPendingHydration = false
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

      const prevTotalLines = totalLines
      const prevNextOffset = nextOffset
      totalLines = res.lines
      const split = splitCompleteLines(res, readOffset)
      let addedCount = 0
      for (const line of split.lines) {
        if (line.lineNumber < nextOffset) continue
        lineStore.set(line.lineNumber, line.text)
        addedCount++
      }
      nextOffset = Math.max(nextOffset, split.nextOffset)
      if (
        addedCount === 0 &&
        totalLines === prevTotalLines &&
        nextOffset === prevNextOffset &&
        lastSnapshot !== null &&
        !hasPendingHydration
      ) {
        return lastSnapshot
      }
      return buildSnapshot()
    },

    async loadEarlier(): Promise<ParsedTranscript> {
      if (openInFlight) return openInFlight
      if (!opened) return this.open()
      if (firstLine <= 1) return buildSnapshot()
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
