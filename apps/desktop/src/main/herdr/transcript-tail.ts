import type { Message } from '../../shared/bridge.ts'
import { reconcileMessagesById } from '../../shared/message-equal.ts'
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
  hydrateLocalAgyTruncatedLines,
  isOver64MbError,
  UNIFIED_BYTE_WINDOW_THRESHOLD_BYTES,
} from './transcript-byte-io.ts'
import {
  type ByteEarlierPage,
  createByteWindowTailController,
} from './transcript-byte-tail.ts'
import {
  hydrateAgyLines,
  openLineTranscript,
  readLineEarlierRange,
  splitCompleteLines,
  tailLineTranscript,
} from './transcript-line-io.ts'
import {
  isZstdTranscriptPath,
  readLocalZstdTranscriptLines,
  readRemoteZstdTranscriptLines,
  statLocalZstdIdentity,
  type ZstdFileIdentity,
} from './transcript-zstd.ts'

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
  getIdMode(): 'byte' | 'line'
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
 * Bounded, incremental JSONL tail reader.
 * Uses unified adaptive byte-window paging from byte 0 (`O_NOFOLLOW`, `nlink === 1`,
 * `firstChunk(want) = min(2 MiB, max(64 KiB, want * 8 KiB))`) for all existing
 * local regular files, eliminating the 64 MiB whole-file read cliff while falling
 * back cleanly to line-indexed `file.read` for remote files `<= 64 MiB` (and
 * switching seamlessly to remote `python3`/POSIX byte-window paging over 64 MiB).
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
  const lineStore = new Map<number, IndexedLine>()
  const hydrated = new Set<number>()
  const hydratedRawLines = new Map<number, string>()
  const isZstd = isZstdTranscriptPath(binding.path)
  let mode: 'line' | 'byte' = 'line'
  let zstdLines: IndexedLine[] | null = null
  let zstdIdentity: ZstdFileIdentity | null = null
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
    zstdLines = null
    zstdIdentity = null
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
    zstdLines = null
    zstdIdentity = null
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

  const readEarlierPage = async (
    forFirstLine: number,
    shouldContinue?: () => boolean,
  ): Promise<EarlierReadOutcome> => {
    if (isZstd) {
      if (!zstdLines || zstdLines.length < forFirstLine - 1) {
        return { kind: 'shrunk' }
      }
      const targetStart = Math.max(1, forFirstLine - pageSize)
      return {
        kind: 'page',
        page: {
          kind: 'line',
          forFirstLine,
          targetStart,
          complete: true,
          lines: zstdLines.slice(targetStart - 1, forFirstLine - 1),
          totalLines: zstdLines.length,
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
        storeLine(line.lineNumber, line.text)
      }
      setBounds(byteTail.applyEarlierPage(page.page))
      lastSnapshot = null
      failedPrefetchForFirstLine = null
      return
    }
    totalLines = Math.max(totalLines, page.totalLines)
    for (const line of page.lines) {
      storeLine(line.lineNumber, line.text)
    }
    if (page.complete) firstLine = page.targetStart
    lastSnapshot = null
    failedPrefetchForFirstLine = null
  }

  const assertPathAllowed = (): string =>
    assertUnderAllowedRoot(binding.engine, binding.path, io.homeDir, {
      agyDataDir: io.isLocal(on) ? io.agyDataDir : undefined,
      codexHome: io.isLocal(on) ? io.codexHome : undefined,
      verifyLocal: io.isLocal(on),
    })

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
    // Hydrate truncated Agy content: line mode uses line-indexed `file.read`;
    // local byte-window mode matches by `step_index` via bounded `O_NOFOLLOW` tail read.
    if (firstPass.truncatedContentLines?.length) {
      let changed = false
      if (mode === 'line') {
        changed = await hydrateAgyLines({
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
      } else if (
        binding.engine === 'agy' &&
        binding.fullPath &&
        io.isLocal(on)
      ) {
        const neededSteps = new Map<number, number>()
        for (const lineNumber of firstPass.truncatedContentLines) {
          if (hydrated.has(lineNumber)) continue
          const raw = lineStore.get(lineNumber)?.text
          if (!raw) continue
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>
            if (
              typeof parsed.step_index === 'number' &&
              Number.isSafeInteger(parsed.step_index)
            ) {
              neededSteps.set(parsed.step_index, lineNumber)
            }
          } catch {
            // Skip malformed lines.
          }
        }
        if (neededSteps.size > 0) {
          const fullByLine = hydrateLocalAgyTruncatedLines({
            fullPath: binding.fullPath,
            homeDir: io.homeDir,
            agyDataDir: io.agyDataDir,
            neededSteps,
          })
          for (const [lineNumber, fullText] of fullByLine) {
            hydrated.add(lineNumber)
            if (storeLine(lineNumber, fullText)) changed = true
          }
        }
      }
      if (changed) {
        result = parseTranscript(
          binding.engine,
          orderedLines(),
          binding.sessionId,
        )
      }
    }
    hasPendingAgyHydration =
      mode === 'line' &&
      binding.engine === 'agy' &&
      Boolean(binding.fullPath) &&
      Boolean(result.truncatedContentLines?.some((num) => !hydrated.has(num)))
    const messages = reconcileMessagesById(lastMessages, result.messages)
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
    for (const line of loaded.lines) {
      storeLine(line.lineNumber, line.text)
    }
    setBounds(loaded.bounds)
    return loaded.bounds.totalLines === 0 ? emptySnapshot() : buildSnapshot()
  }

  return {
    async open(): Promise<ParsedTranscript> {
      assertPathAllowed()
      resetPagingState()
      const myResetGen = resetGen
      clearLineStore()
      byteTail.reset()
      mode = 'line'
      setBounds({ firstLine: 1, totalLines: 0, nextOffset: 1 })
      opened = false

      const run = (async (): Promise<ParsedTranscript> => {
        if (isZstd) {
          const safePath = assertPathAllowed()
          let lines: IndexedLine[] | null
          let identity: ZstdFileIdentity | null = null
          if (io.isLocal(on)) {
            const loaded = readLocalZstdTranscriptLines(safePath)
            lines = loaded ? loaded.lines : null
            identity = loaded ? loaded.identity : null
          } else {
            lines = await readRemoteZstdTranscriptLines({
              on,
              path: binding.path,
              io,
            })
          }
          if (resetGen !== myResetGen) {
            return openInFlight ? openInFlight : buildSnapshot()
          }
          if (lines === null) {
            opened = false
            setBounds({ firstLine: 1, totalLines: 0, nextOffset: 1 })
            return emptySnapshot()
          }
          opened = true
          zstdLines = lines
          zstdIdentity = identity
          if (lines.length === 0) {
            setBounds({ firstLine: 1, totalLines: 0, nextOffset: 1 })
            return emptySnapshot()
          }
          const start = Math.max(1, lines.length - pageSize + 1)
          for (let i = start - 1; i < lines.length; i++) {
            const line = lines[i]!
            storeLine(line.lineNumber, line.text)
          }
          setBounds({
            firstLine: start,
            totalLines: lines.length,
            nextOffset: lines.length + 1,
          })
          return buildSnapshot()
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
          storeLine(line.lineNumber, line.text)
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
      if (isZstd) {
        if (io.isLocal(on)) {
          const current = statLocalZstdIdentity(safePath)
          const unchanged =
            current !== null &&
            zstdIdentity !== null &&
            current.dev === zstdIdentity.dev &&
            current.ino === zstdIdentity.ino &&
            current.size === zstdIdentity.size &&
            current.mtimeMs === zstdIdentity.mtimeMs
          if (!unchanged) return this.open()
        }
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
            storeLine(line.lineNumber, line.text)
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
          hydratedRawLines.get(lineNumber) ?? lineStore.get(lineNumber)?.text,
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
        if (storeLine(line.lineNumber, line.text)) changed = true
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
            if (mode === 'line' && isOver64MbError(error)) {
              return this.open()
            }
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

    getIdMode(): 'byte' | 'line' {
      if (isZstd) return 'line'
      if (opened) return mode
      return io.isLocal(on) && largeThresholdBytes <= 0 ? 'byte' : mode
    },
  }
}
