import type { Message } from '../../shared/bridge.ts'
import { parseTranscript } from './parsers/index.ts'
import {
  assertUnderAllowedRoot,
  isMissingTranscriptError,
} from './parsers/normalize.ts'
import type {
  FileSessionBinding,
  IndexedLine,
  ParsedTranscript,
  TranscriptIO,
} from './parsers/types.ts'
import {
  isOver64MbError,
  UNIFIED_BYTE_WINDOW_THRESHOLD_BYTES,
} from './transcript-byte-io.ts'
import {
  type ByteEarlierPage,
  createByteWindowTailController,
} from './transcript-byte-tail.ts'
import {
  openLineTranscript,
  readLineEarlierRange,
  splitCompleteLines,
  tailLineTranscript,
} from './transcript-line-io.ts'
import {
  isZstdTranscriptPath,
  resolveDefaultTranscriptIdMode,
} from './transcript-store/addressing.ts'
import {
  buildParsedTranscriptSnapshot,
  populateBufferFromTailLines,
  TranscriptLineBuffer,
} from './transcript-store/state.ts'
import type { TranscriptIdMode } from './transcript-store/types.ts'
import { createZstdTailSession } from './transcript-store/zstd.ts'

export { isMissingTranscriptError, splitCompleteLines }

export const DEFAULT_TAIL_PAGE_SIZE = 200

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
  /** Numbering mode used for parsed `:L<n>` message IDs (`byte` = 1-based byte offset, `line` = 1-based line number). */
  getIdMode(): TranscriptIdMode
}

type PrefetchedPage =
  | {
      kind: 'line'
      forFirstLine: number
      targetStart: number
      complete: boolean
      lines: IndexedLine[]
      totalLines: number
    }
  | {
      kind: 'byte'
      forFirstLine: number
      page: ByteEarlierPage
    }

type EarlierReadOutcome =
  | { kind: 'page'; page: PrefetchedPage }
  | { kind: 'shrunk' }
  | { kind: 'cancelled' }

/**
 * Bounded, incremental JSONL / `.jsonl.zst` tail reader built on the unified
 * `transcript-store/` primitives (`O_NOFOLLOW`, `nlink === 1`, adaptive byte-window
 * paging for local files, line-indexed `file.read` + remote byte-window fallback
 * for SSH hosts, and native zstd decompression for archived transcripts).
 */
export function createTranscriptTailReader(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  pageSize?: number
  largeThresholdBytes?: number
  byteWindowTargetBytes?: number
  maxSingleLineReadBytes?: number
}): TranscriptTailReader {
  const { binding, on, io } = input
  const pageSize = Math.max(1, input.pageSize ?? DEFAULT_TAIL_PAGE_SIZE)
  const largeThresholdBytes =
    input.largeThresholdBytes ?? UNIFIED_BYTE_WINDOW_THRESHOLD_BYTES
  const byteTail = createByteWindowTailController({
    binding,
    on,
    io,
    pageSize,
    targetBytes: input.byteWindowTargetBytes,
    maxSingleLineReadBytes: input.maxSingleLineReadBytes,
  })
  const isZstd = isZstdTranscriptPath(binding.path)
  const zstdSession = isZstd
    ? createZstdTailSession({
        engine: binding.engine,
        path: binding.path,
        on,
        io,
      })
    : null
  const buffer = new TranscriptLineBuffer()
  let mode: TranscriptIdMode = 'line'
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

  const clearLineStore = (): void => {
    buffer.clear()
    zstdSession?.reset()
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
    zstdSession?.reset()
    invalidatePrefetch()
  }

  const setBounds = (bounds: {
    firstLine: number
    totalLines: number
    nextOffset: number
  }): void => {
    firstLine = bounds.firstLine
    totalLines = bounds.totalLines
    nextOffset = bounds.nextOffset
  }

  const assertPathAllowed = (): string =>
    assertUnderAllowedRoot(binding.engine, binding.path, io.homeDir, {
      agyDataDir: io.isLocal(on) ? io.agyDataDir : undefined,
      codexHome: io.isLocal(on) ? io.codexHome : undefined,
      verifyLocal: io.isLocal(on),
    })

  const readEarlierPage = async (
    forFirstLine: number,
    shouldContinue?: () => boolean,
  ): Promise<EarlierReadOutcome> => {
    if (zstdSession) {
      const outcome = zstdSession.readEarlier(forFirstLine, pageSize)
      if (outcome.kind !== 'page') return outcome
      return {
        kind: 'page',
        page: {
          kind: 'line',
          forFirstLine,
          targetStart: outcome.targetStart,
          complete: true,
          lines: outcome.lines,
          totalLines: outcome.totalLines,
        },
      }
    }
    if (mode === 'byte') {
      const outcome = await byteTail.readEarlierPage(
        Math.max(0, forFirstLine - 1),
        shouldContinue,
      )
      if (outcome.kind !== 'page') return outcome
      return {
        kind: 'page',
        page: { kind: 'byte', forFirstLine, page: outcome.page },
      }
    }
    const outcome = await readLineEarlierRange({
      binding,
      on,
      io,
      forFirstLine,
      pageSize,
      expectedTotalLines: totalLines,
      shouldContinue,
    })
    if (outcome.kind !== 'page') return outcome
    return {
      kind: 'page',
      page: {
        kind: 'line',
        forFirstLine,
        targetStart: outcome.targetStart,
        complete: outcome.complete,
        lines: outcome.lines,
        totalLines: outcome.totalLines,
      },
    }
  }

  const applyEarlierPage = (page: PrefetchedPage): void => {
    if (page.kind === 'byte') {
      for (const line of page.page.lines) {
        buffer.store(line.lineNumber, line.text)
      }
      setBounds(byteTail.applyEarlierPage(page.page))
    } else {
      totalLines = Math.max(totalLines, page.totalLines)
      for (const line of page.lines) {
        buffer.store(line.lineNumber, line.text)
      }
      if (page.complete) firstLine = page.targetStart
    }
    lastSnapshot = null
    failedPrefetchForFirstLine = null
  }

  const buildSnapshot = async (): Promise<ParsedTranscript> => {
    const built = await buildParsedTranscriptSnapshot({
      mode,
      binding,
      on,
      io,
      buffer,
      lastMessages,
      firstLine,
      totalLines,
      nextOffset,
      parse: (lines) =>
        parseTranscript(binding.engine, lines, binding.sessionId),
    })
    lastMessages = built.messages
    hasPendingAgyHydration = built.hasPendingAgyHydration
    lastSnapshot = built.snapshot
    return built.snapshot
  }

  const emptySnapshot = (): ParsedTranscript => {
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

  const runByteOpen = async (myResetGen: number): Promise<ParsedTranscript> => {
    mode = 'byte'
    clearLineStore()
    byteTail.reset()
    let loaded: Awaited<ReturnType<typeof byteTail.open>>
    try {
      loaded = await byteTail.open()
    } catch (error) {
      if (resetGen !== myResetGen) {
        return openInFlight ? openInFlight : buildSnapshot()
      }
      if (isMissingTranscriptError(error)) {
        opened = false
        setBounds({ firstLine: 1, totalLines: 0, nextOffset: 1 })
        return emptySnapshot()
      }
      throw error
    }
    if (resetGen !== myResetGen) {
      return openInFlight ? openInFlight : buildSnapshot()
    }
    opened = true
    for (const line of loaded.lines) buffer.store(line.lineNumber, line.text)
    setBounds(loaded.bounds)
    return loaded.bounds.totalLines === 0 ? emptySnapshot() : buildSnapshot()
  }

  return {
    async open(): Promise<ParsedTranscript> {
      const safePath = assertPathAllowed()
      resetPagingState()
      const myResetGen = resetGen
      clearLineStore()
      byteTail.reset()
      mode = 'line'
      setBounds({ firstLine: 1, totalLines: 0, nextOffset: 1 })
      opened = false

      const run = (async (): Promise<ParsedTranscript> => {
        if (zstdSession) {
          const lines = await zstdSession.open(safePath)
          if (resetGen !== myResetGen) {
            return openInFlight ? openInFlight : buildSnapshot()
          }
          if (lines === null) {
            opened = false
            setBounds({ firstLine: 1, totalLines: 0, nextOffset: 1 })
            return emptySnapshot()
          }
          opened = true
          const bounds = populateBufferFromTailLines(buffer, lines, pageSize)
          setBounds(bounds)
          return bounds.totalLines === 0 ? emptySnapshot() : buildSnapshot()
        }
        if (byteTail.checkLocalExceedsThreshold(largeThresholdBytes)) {
          return runByteOpen(myResetGen)
        }
        const outcome = await openLineTranscript({
          binding,
          on,
          io,
          pageSize,
          isCancelled: () => resetGen !== myResetGen,
        })
        if (outcome.kind === 'cancelled') {
          return openInFlight ? openInFlight : buildSnapshot()
        }
        if (outcome.kind === 'switch_byte') return runByteOpen(myResetGen)
        if (outcome.kind === 'reopen') return this.open()
        if (outcome.kind === 'missing') {
          opened = outcome.opened
          setBounds({ firstLine: 1, totalLines: 0, nextOffset: 1 })
          return emptySnapshot()
        }
        opened = true
        for (const line of outcome.lines) {
          buffer.store(line.lineNumber, line.text)
        }
        setBounds({
          firstLine: outcome.firstLine,
          totalLines: outcome.totalLines,
          nextOffset: outcome.nextOffset,
        })
        return buildSnapshot()
      })()

      openInFlight = run
      try {
        return await run
      } finally {
        if (openInFlight === run) openInFlight = null
      }
    },

    async tail(): Promise<ParsedTranscript> {
      if (openInFlight) return openInFlight
      if (!opened) return this.open()
      const safePath = assertPathAllowed()
      if (zstdSession) {
        if (!zstdSession.isUnchanged(safePath)) return this.open()
        return lastSnapshot !== null ? lastSnapshot : buildSnapshot()
      }
      if (
        mode === 'line' &&
        byteTail.checkLocalExceedsThreshold(largeThresholdBytes)
      ) {
        return this.open()
      }

      const myResetGen = resetGen
      if (mode === 'byte') {
        let outcome: Awaited<ReturnType<typeof byteTail.tail>>
        try {
          outcome = await byteTail.tail()
        } catch (error) {
          if (resetGen !== myResetGen) {
            return openInFlight ? openInFlight : buildSnapshot()
          }
          if (isMissingTranscriptError(error)) {
            resetPagingState()
            clearLineStore()
            byteTail.reset()
            opened = false
            setBounds({ firstLine: 1, totalLines: 0, nextOffset: 1 })
            return buildSnapshot()
          }
          throw error
        }
        if (resetGen !== myResetGen) {
          return openInFlight ? openInFlight : buildSnapshot()
        }
        if (outcome.kind === 'reset') return this.open()
        setBounds(outcome.bounds)
        if (outcome.kind === 'unchanged' && lastSnapshot !== null) {
          return lastSnapshot
        }
        if (outcome.kind === 'append') {
          for (const line of outcome.lines) {
            buffer.store(line.lineNumber, line.text)
          }
        }
        lastSnapshot = null
        return buildSnapshot()
      }

      const outcome = await tailLineTranscript({
        binding,
        on,
        io,
        pageSize,
        nextOffset,
        getExpectedOverlap: (lineNumber) =>
          buffer.getOverlapExpected(lineNumber),
        isCancelled: () => resetGen !== myResetGen,
      })
      if (outcome.kind === 'cancelled') {
        return openInFlight ? openInFlight : buildSnapshot()
      }
      if (outcome.kind === 'reopen') return this.open()
      if (outcome.kind === 'empty') {
        resetPagingState()
        clearLineStore()
        if (outcome.opened === false) opened = false
        setBounds({ firstLine: 1, totalLines: 0, nextOffset: 1 })
        return buildSnapshot()
      }
      const prevTotalLines = totalLines
      const prevNextOffset = nextOffset
      totalLines = outcome.totalLines
      let changed = false
      for (const line of outcome.lines) {
        if (buffer.store(line.lineNumber, line.text)) changed = true
      }
      nextOffset = outcome.nextOffset
      if (
        !outcome.overlapOnlySplit &&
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
        if (
          prefetched &&
          prefetched.kind === mode &&
          prefetched.forFirstLine === targetFirstLine
        ) {
          page = prefetched
          prefetched = null
        } else if (
          prefetchInFlight &&
          prefetchInFlight.forFirstLine === targetFirstLine
        ) {
          const pending = await prefetchInFlight.promise
          if (
            pending &&
            pending.kind === mode &&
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
          let fetched: EarlierReadOutcome
          try {
            fetched = await readEarlierPage(
              targetFirstLine,
              () => resetGen === myResetGen && firstLine === targetFirstLine,
            )
          } catch (error) {
            if (mode === 'line' && isOver64MbError(error)) return this.open()
            throw error
          }
          if (resetGen !== myResetGen) {
            return openInFlight ? openInFlight : buildSnapshot()
          }
          if (fetched.kind === 'shrunk') return this.open()
          if (fetched.kind !== 'page') return buildSnapshot()
          page = fetched.page
        }

        applyEarlierPage(page)
        return buildSnapshot()
      })()

      loadEarlierInFlight = run
      try {
        return await run
      } finally {
        if (loadEarlierInFlight === run) loadEarlierInFlight = null
      }
    },

    async prefetchEarlier(): Promise<void> {
      if (openInFlight || !opened || firstLine <= 1 || totalLines === 0) return
      if (failedPrefetchForFirstLine === firstLine) return
      if (
        prefetched &&
        prefetched.kind === mode &&
        prefetched.forFirstLine === firstLine
      ) {
        return
      }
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
        !(
          prefetched !== null &&
          prefetched.kind === mode &&
          prefetched.forFirstLine === firstLine
        ) &&
        !(
          prefetchInFlight !== null &&
          prefetchInFlight.forFirstLine === firstLine
        )
      )
    },

    getIdMode(): TranscriptIdMode {
      if (isZstd) return 'line'
      if (opened) return mode
      return resolveDefaultTranscriptIdMode({
        isLocal: io.isLocal(on),
        path: binding.path,
        largeThresholdBytes,
      })
    },
  }
}
