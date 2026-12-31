/**
 * Unified bounded, incremental JSONL / `.jsonl.zst` transcript tail reader
 * driven by a single `ByteWindowSource` engine (local fd, remote SSH, zstd).
 */

import type { Message } from '../../shared/bridge.ts'
import { reconcileMessagesById } from '../../shared/message-equal.ts'
import { parseTranscript } from './parsers/index.ts'
import { isMissingTranscriptError } from './parsers/normalize.ts'
import type {
  FileSessionBinding,
  IndexedLine,
  ParsedTranscript,
  TranscriptIO,
} from './parsers/types.ts'
import { createLocalByteWindowSource } from './transcript-byte-io.ts'
import {
  isZstdTranscriptPath,
  splitCompleteLines,
} from './transcript-store/addressing.ts'
import { createRemoteByteWindowSource } from './transcript-store/remote-window.ts'
import { pickTranscriptMeta } from './transcript-store/state.ts'
import type {
  AgyHydrateBuffer,
  ByteWindowSource,
  TranscriptIdMode,
  WindowBounds,
  WindowEarlierPage,
} from './transcript-store/types.ts'
import { createZstdByteWindowSource } from './transcript-store/zstd.ts'

export { isMissingTranscriptError, splitCompleteLines }

export const DEFAULT_TAIL_PAGE_SIZE = 200
const EMPTY_BOUNDS = { firstLine: 1, totalLines: 0, nextOffset: 1 } as const

export interface TranscriptTailReader {
  open(): Promise<ParsedTranscript>
  tail(): Promise<ParsedTranscript>
  loadEarlier(): Promise<ParsedTranscript>
  prefetchEarlier(): Promise<void>
  invalidatePrefetch(): void
  shouldPrefetchEarlier(): boolean
  getIdMode(): TranscriptIdMode
}

class LineStore implements AgyHydrateBuffer {
  private readonly map = new Map<number, IndexedLine>()
  readonly hydrated = new Set<number>()
  private readonly rawByLine = new Map<number, string>()
  private sorted: IndexedLine[] | null = null
  private lastNum = 0

  store(lineNumber: number, text: string): boolean {
    if (this.map.get(lineNumber)?.text === text) return false
    const e = { lineNumber, text }
    this.map.set(lineNumber, e)
    if (this.sorted !== null) {
      if (lineNumber > this.lastNum) {
        this.sorted.push(e)
        this.lastNum = lineNumber
      } else this.sorted = null
    }
    return true
  }

  storeHydrated(n: number, full: string): boolean {
    const prev = this.map.get(n)?.text
    if (prev !== undefined && !this.rawByLine.has(n))
      this.rawByLine.set(n, prev)
    return this.store(n, full)
  }

  get = (n: number) => this.map.get(n)?.text
  overlap = (n: number) => this.rawByLine.get(n) ?? this.map.get(n)?.text

  ordered(): IndexedLine[] {
    if (this.sorted) return this.sorted
    this.sorted = [...this.map.values()].sort(
      (a, b) => a.lineNumber - b.lineNumber,
    )
    this.lastNum = this.sorted.at(-1)?.lineNumber ?? 0
    return this.sorted
  }

  clear(): void {
    this.map.clear()
    this.hydrated.clear()
    this.rawByLine.clear()
    this.sorted = null
    this.lastNum = 0
  }
}

export function createTranscriptTailReader(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  pageSize?: number
  byteWindowTargetBytes?: number
  maxSingleLineReadBytes?: number
}): TranscriptTailReader {
  const { binding, on, io } = input
  const pageSize = Math.max(1, input.pageSize ?? DEFAULT_TAIL_PAGE_SIZE)
  const targetBytes = input.byteWindowTargetBytes
  const source: ByteWindowSource = isZstdTranscriptPath(binding.path)
    ? createZstdByteWindowSource({
        engine: binding.engine,
        path: binding.path,
        on,
        io,
        pageSize,
      })
    : io.isLocal(on)
      ? createLocalByteWindowSource({
          binding,
          io,
          pageSize,
          targetBytes,
          maxSingleLineReadBytes: input.maxSingleLineReadBytes,
        })
      : createRemoteByteWindowSource({
          binding,
          on: on!,
          io,
          pageSize,
          targetBytes,
        })

  const buffer = new LineStore()
  let lastSnapshot: ParsedTranscript | null = null
  let lastMessages: Message[] = []
  let hasPendingAgy = false
  let firstLine = 1
  let totalLines = 0
  let nextOffset = 1
  let opened = false
  let resetGen = 0
  let prefetchGen = 0
  let prefetched: WindowEarlierPage | null = null
  let failedPrefetchAt: number | null = null
  let prefetchInFlight: {
    gen: number
    at: number
    promise: Promise<WindowEarlierPage | null>
  } | null = null
  let openInFlight: Promise<ParsedTranscript> | null = null
  let loadEarlierInFlight: Promise<ParsedTranscript> | null = null

  const clearStore = () => {
    buffer.clear()
    lastMessages = []
    lastSnapshot = null
    hasPendingAgy = false
  }
  const invalidatePrefetch = () => {
    prefetchGen += 1
    prefetched = null
    prefetchInFlight = null
    failedPrefetchAt = null
  }
  const resetPaging = () => {
    resetGen += 1
    loadEarlierInFlight = null
    invalidatePrefetch()
  }
  const setBounds = (
    b: Pick<WindowBounds, 'firstLine' | 'totalLines' | 'nextOffset'>,
  ) => {
    firstLine = b.firstLine
    totalLines = b.totalLines
    nextOffset = b.nextOffset
  }
  const emptySnapshot = (): ParsedTranscript => {
    lastSnapshot = { messages: [], hasEarlier: false, ...EMPTY_BOUNDS }
    return lastSnapshot
  }
  const buildSnapshot = async (): Promise<ParsedTranscript> => {
    let parsed = parseTranscript(
      binding.engine,
      buffer.ordered(),
      binding.sessionId,
    )
    hasPendingAgy = false
    if (parsed.truncatedContentLines?.length && source.hydrateAgy) {
      const h = await source.hydrateAgy({
        truncatedContentLines: parsed.truncatedContentLines,
        buffer,
      })
      hasPendingAgy = h.hasPending
      if (h.changed)
        parsed = parseTranscript(
          binding.engine,
          buffer.ordered(),
          binding.sessionId,
        )
    }
    lastMessages = reconcileMessagesById(lastMessages, parsed.messages)
    lastSnapshot = {
      messages: lastMessages,
      ...pickTranscriptMeta(parsed),
      hasEarlier: firstLine > 1 && totalLines > 0,
      firstLine,
      totalLines,
      nextOffset,
    }
    return lastSnapshot
  }
  const currentOrBuild = () =>
    lastSnapshot && !hasPendingAgy ? lastSnapshot : buildSnapshot()
  const canPrefetchNow = () =>
    !openInFlight &&
    opened &&
    firstLine > 1 &&
    totalLines > 0 &&
    failedPrefetchAt !== firstLine &&
    prefetched?.forFirstLine !== firstLine

  return {
    async open(): Promise<ParsedTranscript> {
      resetPaging()
      const gen = resetGen
      clearStore()
      source.reset()
      setBounds(EMPTY_BOUNDS)
      opened = false

      const run = (async () => {
        const res = await source.open(() => resetGen !== gen)
        if (res.kind === 'cancelled') return openInFlight ?? buildSnapshot()
        if (res.kind === 'reopen') return this.open()
        if (res.kind === 'missing') {
          opened = res.opened
          setBounds(EMPTY_BOUNDS)
          return emptySnapshot()
        }
        opened = true
        for (const l of res.lines) buffer.store(l.lineNumber, l.text)
        setBounds(res.bounds)
        return res.bounds.totalLines === 0 ? emptySnapshot() : buildSnapshot()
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
      const gen = resetGen
      const res = await source.tail(
        (n) => buffer.overlap(n),
        () => resetGen !== gen,
      )
      if (res.kind === 'cancelled') return openInFlight ?? buildSnapshot()
      if (res.kind === 'reset') return this.open()
      if (res.kind === 'empty') {
        resetPaging()
        clearStore()
        source.reset()
        if (res.opened === false) opened = false
        setBounds(EMPTY_BOUNDS)
        return buildSnapshot()
      }
      const prevTotal = totalLines
      const prevNext = nextOffset
      setBounds(res.bounds)
      if (res.kind === 'unchanged') return currentOrBuild()
      let changed = false
      for (const l of res.lines) {
        if (buffer.store(l.lineNumber, l.text)) changed = true
      }
      if (
        !res.forceRebuild &&
        !changed &&
        totalLines === prevTotal &&
        nextOffset === prevNext
      ) {
        return currentOrBuild()
      }
      lastSnapshot = null
      return buildSnapshot()
    },

    async loadEarlier(): Promise<ParsedTranscript> {
      if (openInFlight) return openInFlight
      if (!opened) return this.open()
      if (firstLine <= 1) return currentOrBuild()
      if (loadEarlierInFlight) return loadEarlierInFlight

      const run = (async () => {
        const gen = resetGen
        const at = firstLine
        let page: WindowEarlierPage | null = null
        if (prefetched?.forFirstLine === at) {
          page = prefetched
          prefetched = null
        } else if (prefetchInFlight?.at === at) {
          const pending = await prefetchInFlight.promise
          if (pending && resetGen === gen && firstLine === at) {
            if (prefetched === pending) prefetched = null
            page = pending
          }
        }
        if (resetGen !== gen) return openInFlight ?? buildSnapshot()
        if (!page) {
          invalidatePrefetch()
          const fetched = await source.readEarlier(
            at,
            () => resetGen === gen && firstLine === at,
          )
          if (resetGen !== gen) return openInFlight ?? buildSnapshot()
          if (fetched.kind === 'shrunk') return this.open()
          if (fetched.kind !== 'page') return buildSnapshot()
          page = fetched.page
        }
        for (const l of page.lines) buffer.store(l.lineNumber, l.text)
        setBounds(source.applyEarlier(page))
        lastSnapshot = null
        failedPrefetchAt = null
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
      if (!canPrefetchNow()) return
      if (prefetchInFlight?.at === firstLine) {
        await prefetchInFlight.promise
        return
      }
      const at = firstLine
      const gen = resetGen
      const pGen = ++prefetchGen
      prefetched = null
      const ok = () =>
        prefetchGen === pGen && resetGen === gen && firstLine === at

      const promise = source
        .readEarlier(at, ok)
        .then((res) => {
          if (!ok()) return null
          if (res.kind === 'page') {
            prefetched = res.page
            return res.page
          }
          if (res.kind === 'shrunk') failedPrefetchAt = at
          return null
        })
        .catch(() => {
          if (ok()) failedPrefetchAt = at
          return null
        })
        .finally(() => {
          if (prefetchInFlight?.gen === pGen) prefetchInFlight = null
        })
      prefetchInFlight = { gen: pGen, at, promise }
      await promise
    },

    invalidatePrefetch,
    shouldPrefetchEarlier: () =>
      canPrefetchNow() && prefetchInFlight?.at !== firstLine,
    getIdMode: () => source.getIdMode(),
  }
}
