/**
 * Byte-window paging state helper shared by `createTranscriptTailReader` for
 * local files larger than 64 MiB and remote files rejected by `herdr-core`'s
 * 64 MiB `file.read` cap.
 */

import { assertUnderAllowedRoot } from './parsers/normalize.ts'
import type {
  FileSessionBinding,
  IndexedLine,
  TranscriptIO,
} from './parsers/types.ts'
import {
  type ByteWindowIdentity,
  type ByteWindowPage,
  readLocalBackwardPage,
  readLocalForwardTail,
  statLocalTranscriptSize,
} from './transcript-byte-io.ts'
import { readRemoteByteWindow } from './transcript-byte-remote.ts'

type ByteWindowBounds = {
  /** 1-based byte cursor used as `ParsedTranscript.firstLine` (`windowStartByte + 1`). */
  firstLine: number
  /** Monotonic byte frontier used as `ParsedTranscript.totalLines` (`windowEndByte`). */
  totalLines: number
  /** Next 1-based byte cursor (`windowEndByte + 1`). */
  nextOffset: number
  hasEarlier: boolean
}

export type ByteEarlierPage = {
  forStartByte: number
  nextStartByte: number
  fileSize: number
  lines: IndexedLine[]
}

type ByteEarlierOutcome =
  | { kind: 'page'; page: ByteEarlierPage }
  | { kind: 'shrunk' }
  | { kind: 'cancelled' }

type ByteTailOutcome =
  | { kind: 'unchanged'; bounds: ByteWindowBounds }
  | { kind: 'reset' }
  | { kind: 'append'; lines: IndexedLine[]; bounds: ByteWindowBounds }

export interface ByteWindowTailController {
  checkLocalExceedsThreshold(thresholdBytes: number): boolean
  open(): Promise<{ lines: IndexedLine[]; bounds: ByteWindowBounds }>
  tail(): Promise<ByteTailOutcome>
  readEarlierPage(
    forStartByte: number,
    shouldContinue?: () => boolean,
  ): Promise<ByteEarlierOutcome>
  applyEarlierPage(page: ByteEarlierPage): ByteWindowBounds
  getWindowStartByte(): number
  getBounds(): ByteWindowBounds
  reset(): void
}

export function createByteWindowTailController(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  pageSize: number
  targetBytes?: number
  maxSingleLineReadBytes?: number
}): ByteWindowTailController {
  const { binding, on, io, pageSize, targetBytes, maxSingleLineReadBytes } =
    input
  let windowStartByte = 0
  let windowEndByte = 0
  let fileSize = 0
  let fingerprint = ''
  let identity: ByteWindowIdentity | null = null

  const assertPath = (): string => {
    const isLocal = io.isLocal(on)
    return assertUnderAllowedRoot(binding.engine, binding.path, io.homeDir, {
      agyDataDir: isLocal ? io.agyDataDir : undefined,
      codexHome: isLocal ? io.codexHome : undefined,
      piSessionDir: isLocal ? io.piSessionDir : undefined,
      claudeConfigDir: isLocal ? io.claudeConfigDir : undefined,
      verifyLocal: isLocal,
    })
  }

  const getBounds = (): ByteWindowBounds => ({
    firstLine: windowStartByte + 1,
    totalLines: windowEndByte,
    nextOffset: windowEndByte + 1,
    hasEarlier: windowStartByte > 0 && windowEndByte > 0,
  })

  const commitPage = (page: ByteWindowPage): void => {
    windowStartByte = page.windowStartByte
    windowEndByte = page.windowEndByte
    fileSize = page.fileSize
    fingerprint = page.fingerprint
    identity = page.identity
  }

  const finishTail = (
    res:
      | { kind: 'reset' }
      | { kind: 'unchanged'; fileSize: number }
      | { kind: 'append'; page: ByteWindowPage },
  ): ByteTailOutcome => {
    if (res.kind === 'reset') return { kind: 'reset' }
    if (res.kind === 'unchanged') {
      fileSize = res.fileSize
      return { kind: 'unchanged', bounds: getBounds() }
    }
    windowEndByte = res.page.windowEndByte
    fileSize = res.page.fileSize
    fingerprint = res.page.fingerprint
    identity = res.page.identity
    return { kind: 'append', lines: res.page.lines, bounds: getBounds() }
  }

  return {
    checkLocalExceedsThreshold(thresholdBytes: number): boolean {
      if (!io.isLocal(on)) return false
      const safePath = assertPath()
      const size = statLocalTranscriptSize(safePath)
      if (size === null) return false
      return thresholdBytes <= 0 ? size >= 0 : size > thresholdBytes
    },

    async open(): Promise<{ lines: IndexedLine[]; bounds: ByteWindowBounds }> {
      const safePath = assertPath()
      let page: ByteWindowPage | null
      if (io.isLocal(on)) {
        const localRes = readLocalBackwardPage(
          safePath,
          binding.engine,
          undefined,
          pageSize,
          { targetBytes, maxSingleLineReadBytes },
        )
        page = localRes === 'shrunk' ? null : localRes
      } else {
        const res = await readRemoteByteWindow({
          io,
          on: on!,
          engine: binding.engine,
          path: binding.path,
          mode: 'tail_open',
          cursor: 0,
          pageSize,
          targetBytes,
        })
        page = 'kind' in res ? null : res
      }
      if (!page) {
        this.reset()
        return { lines: [], bounds: getBounds() }
      }
      commitPage(page)
      return { lines: page.lines, bounds: getBounds() }
    },

    async tail(): Promise<ByteTailOutcome> {
      const safePath = assertPath()
      if (!identity) return { kind: 'reset' }

      if (io.isLocal(on)) {
        return finishTail(
          readLocalForwardTail(
            safePath,
            binding.engine,
            windowEndByte,
            identity,
            fingerprint,
            pageSize,
            { targetBytes, maxSingleLineReadBytes },
          ),
        )
      }

      const res = await readRemoteByteWindow({
        io,
        on: on!,
        engine: binding.engine,
        path: binding.path,
        mode: 'after',
        cursor: windowEndByte,
        pageSize,
        expectedIdentity: identity,
        expectedFingerprint: fingerprint,
        targetBytes,
      })
      return finishTail('kind' in res ? res : { kind: 'reset' })
    },

    async readEarlierPage(
      forStartByte: number,
      shouldContinue?: () => boolean,
    ): Promise<ByteEarlierOutcome> {
      const safePath = assertPath()
      if (shouldContinue && !shouldContinue()) return { kind: 'cancelled' }
      let page: ByteWindowPage | null
      if (io.isLocal(on)) {
        const localRes = readLocalBackwardPage(
          safePath,
          binding.engine,
          forStartByte,
          pageSize,
          {
            targetBytes,
            maxSingleLineReadBytes,
            ...(identity ? { expectedIdentity: identity } : {}),
          },
        )
        if (localRes === 'shrunk') return { kind: 'shrunk' }
        page = localRes
      } else {
        const res = await readRemoteByteWindow({
          io,
          on: on!,
          engine: binding.engine,
          path: binding.path,
          mode: 'before',
          cursor: forStartByte,
          pageSize,
          ...(identity ? { expectedIdentity: identity } : {}),
          targetBytes,
        })
        if ('kind' in res) {
          return res.kind === 'reset'
            ? { kind: 'shrunk' }
            : {
                kind: 'page',
                page: { forStartByte, nextStartByte: 0, fileSize, lines: [] },
              }
        }
        page = res
      }
      if (shouldContinue && !shouldContinue()) return { kind: 'cancelled' }
      if (!page) return { kind: 'shrunk' }
      if (
        page.fileSize < forStartByte ||
        (identity &&
          (page.identity.dev !== identity.dev ||
            page.identity.ino !== identity.ino))
      ) {
        return { kind: 'shrunk' }
      }
      return {
        kind: 'page',
        page: {
          forStartByte,
          nextStartByte: page.windowStartByte,
          fileSize: page.fileSize,
          lines: page.lines,
        },
      }
    },

    applyEarlierPage(page: ByteEarlierPage): ByteWindowBounds {
      fileSize = Math.max(fileSize, page.fileSize)
      windowStartByte = Math.min(windowStartByte, page.nextStartByte)
      return getBounds()
    },

    getWindowStartByte(): number {
      return windowStartByte
    },

    getBounds,

    reset(): void {
      windowStartByte = 0
      windowEndByte = 0
      fileSize = 0
      fingerprint = ''
      identity = null
    },
  }
}
