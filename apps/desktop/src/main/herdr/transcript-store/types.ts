/**
 * Canonical types, constants, `ByteWindowSource` contract, and shared
 * byte-addressed window adapter (`createByteWindowAdapter`). Electron-free.
 */

import type { HerdrTerminal } from '../../../shared/herdr.ts'
import type { IndexedLine, SessionBinding } from '../parsers/types.ts'

export type TranscriptIdMode = 'byte' | 'line'

export type ResolvedActiveBinding = {
  terminal: HerdrTerminal
  binding: SessionBinding
  homeDir: string
  agyDataDir?: string
  idMode?: TranscriptIdMode
}

export type TranscriptLineLocation = { lineNumber: number; byteOffset: number }

export type ZstdFileIdentity = {
  dev: string
  ino: string
  size: number
  mtimeMs: number
}

export const UNIFIED_BYTE_WINDOW_THRESHOLD_BYTES = 0
export const ADAPTIVE_MIN_CHUNK_BYTES = 64 * 1024
export const ADAPTIVE_MAX_CHUNK_BYTES = 2 * 1024 * 1024
const ADAPTIVE_BYTES_PER_ITEM = 8 * 1024
export const BYTE_WINDOW_CHUNK_BYTES = 256 * 1024
export const MAX_SINGLE_LINE_READ_BYTES = 8 * 1024 * 1024
export const REMOTE_MAX_WINDOW_BYTES = 4 * 1024 * 1024
export const REMOTE_MAX_SINGLE_LINE_BYTES = 2 * 1024 * 1024
export const TAIL_FINGERPRINT_BYTES = 4096
export const OVERSIZE_HEAD_BYTES = 64 * 1024
export const OVERSIZE_TAIL_BYTES = 4 * 1024

const OVER_64MB_RE = /\bis over 64\s*MB\b/i
const RAW_REMOTE_READER_ERR_RE =
  /\b(?:python3|traceback \(most recent call last\)|vela[-_]byte[-_]win|os\.lstat|os\.open)\b/i

export const LARGE_TRANSCRIPT_UNREADABLE_MESSAGE =
  'Unable to load this large transcript right now. Open Terminal to view it.'

/** Adaptive initial byte window: `min(2 MiB, max(64 KiB, want * 8 KiB))`. */
export function adaptiveFirstChunkBytes(want: number): number {
  const safe = Number.isFinite(want) ? Math.max(1, Math.floor(want)) : 1
  return Math.min(
    ADAPTIVE_MAX_CHUNK_BYTES,
    Math.max(ADAPTIVE_MIN_CHUNK_BYTES, safe * ADAPTIVE_BYTES_PER_ITEM),
  )
}

export const isOver64MbError = (error: unknown): boolean =>
  OVER_64MB_RE.test(error instanceof Error ? error.message : String(error))

/** Masks 64 MiB cap and internal remote-reader details while keeping actionable errors. */
export function sanitizeTranscriptError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error)
  return OVER_64MB_RE.test(msg) || RAW_REMOTE_READER_ERR_RE.test(msg)
    ? LARGE_TRANSCRIPT_UNREADABLE_MESSAGE
    : msg
}

export type ByteWindowIdentity = { dev: string; ino: string }

export type ByteWindowPage = {
  fileSize: number
  identity: ByteWindowIdentity
  windowStartByte: number
  windowEndByte: number
  fingerprint: string
  lines: IndexedLine[]
  bytesRead?: number
}

export type ByteWindowTailResult =
  | { kind: 'unchanged'; fileSize: number }
  | { kind: 'reset' }
  | { kind: 'append'; page: ByteWindowPage }

export type WindowBounds = {
  firstLine: number
  totalLines: number
  nextOffset: number
  hasEarlier: boolean
}

export type WindowEarlierPage = {
  forFirstLine: number
  nextFirstLine: number
  totalLines: number
  lines: IndexedLine[]
  complete: boolean
}

type WindowOpenResult =
  | { kind: 'cancelled' }
  | { kind: 'reopen' }
  | { kind: 'missing'; opened: boolean }
  | { kind: 'loaded'; lines: IndexedLine[]; bounds: WindowBounds }

type WindowTailResult =
  | { kind: 'cancelled' }
  | { kind: 'reset' }
  | { kind: 'empty'; opened?: boolean }
  | { kind: 'unchanged'; bounds: WindowBounds }
  | {
      kind: 'append'
      lines: IndexedLine[]
      bounds: WindowBounds
      forceRebuild?: boolean
    }

type WindowEarlierResult =
  | { kind: 'page'; page: WindowEarlierPage }
  | { kind: 'shrunk' }
  | { kind: 'cancelled' }

export type AgyHydrateBuffer = {
  readonly hydrated: Set<number>
  get(lineNumber: number): string | undefined
  store(lineNumber: number, text: string): boolean
  storeHydrated(lineNumber: number, fullText: string): boolean
}

/** Unified window engine interface for local fd, remote SSH, and zstd buffer sources. */
export interface ByteWindowSource {
  getIdMode(): TranscriptIdMode
  open(isCancelled: () => boolean): Promise<WindowOpenResult>
  tail(
    getExpectedOverlap: (lineNumber: number) => string | undefined,
    isCancelled: () => boolean,
  ): Promise<WindowTailResult>
  readEarlier(
    forFirstLine: number,
    shouldContinue?: () => boolean,
  ): Promise<WindowEarlierResult>
  applyEarlier(page: WindowEarlierPage): WindowBounds
  hydrateAgy?(input: {
    truncatedContentLines: readonly number[]
    buffer: AgyHydrateBuffer
  }): Promise<{ changed: boolean; hasPending: boolean }>
  reset(): void
}

/** Shared byte-addressed `ByteWindowSource` state machine for local fd and remote byte-window backends. */
export function createByteWindowAdapter(backend: {
  open(): Promise<ByteWindowPage | 'missing' | null>
  tail(
    cursor: number,
    identity: ByteWindowIdentity,
    fingerprint: string,
  ): Promise<ByteWindowTailResult | 'missing'>
  before(
    cursor: number,
    identity: ByteWindowIdentity | null,
  ): Promise<ByteWindowPage | 'shrunk' | null>
  hydrateAgy?: ByteWindowSource['hydrateAgy']
}): ByteWindowSource {
  let startByte = 0
  let endByte = 0
  let fileSize = 0
  let fingerprint = ''
  let identity: ByteWindowIdentity | null = null

  const bounds = (): WindowBounds => ({
    firstLine: startByte + 1,
    totalLines: endByte,
    nextOffset: endByte + 1,
    hasEarlier: startByte > 0 && endByte > 0,
  })
  const reset = () => {
    startByte = endByte = fileSize = 0
    fingerprint = ''
    identity = null
  }
  const commit = (p: ByteWindowPage, setStart: boolean) => {
    if (setStart) startByte = p.windowStartByte
    endByte = p.windowEndByte
    fileSize = p.fileSize
    fingerprint = p.fingerprint
    identity = p.identity
  }

  return {
    getIdMode: () => 'byte',
    async open(isCancelled) {
      const page = await backend.open()
      if (isCancelled()) return { kind: 'cancelled' }
      if (!page || page === 'missing') {
        reset()
        return { kind: 'missing', opened: false }
      }
      commit(page, true)
      return { kind: 'loaded', lines: page.lines, bounds: bounds() }
    },
    async tail(_overlap, isCancelled) {
      if (!identity) return { kind: 'reset' }
      const res = await backend.tail(endByte, identity, fingerprint)
      if (isCancelled()) return { kind: 'cancelled' }
      if (res === 'missing') return { kind: 'empty', opened: false }
      if (res.kind === 'reset') return { kind: 'reset' }
      if (res.kind === 'unchanged') {
        fileSize = res.fileSize
        return { kind: 'unchanged', bounds: bounds() }
      }
      commit(res.page, false)
      return { kind: 'append', lines: res.page.lines, bounds: bounds() }
    },
    async readEarlier(forFirstLine, shouldContinue) {
      if (shouldContinue && !shouldContinue()) return { kind: 'cancelled' }
      const forByte = Math.max(0, forFirstLine - 1)
      const page = await backend.before(forByte, identity)
      if (shouldContinue && !shouldContinue()) return { kind: 'cancelled' }
      if (
        !page ||
        page === 'shrunk' ||
        page.fileSize < forByte ||
        (identity &&
          (page.identity.dev !== identity.dev ||
            page.identity.ino !== identity.ino))
      ) {
        return { kind: 'shrunk' }
      }
      return {
        kind: 'page',
        page: {
          forFirstLine,
          nextFirstLine: page.windowStartByte + 1,
          totalLines: page.fileSize,
          lines: page.lines,
          complete: true,
        },
      }
    },
    applyEarlier(page: WindowEarlierPage): WindowBounds {
      fileSize = Math.max(fileSize, page.totalLines)
      startByte = Math.min(startByte, Math.max(0, page.nextFirstLine - 1))
      return bounds()
    },
    ...(backend.hydrateAgy ? { hydrateAgy: backend.hydrateAgy } : {}),
    reset,
  }
}
