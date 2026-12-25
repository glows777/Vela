/**
 * Bounded 4-slot concurrent background line scanner (`linescan`) for multi-GiB
 * local Herdr JSONL transcripts.
 *
 * - Synchronous fast path up to `8 MiB` (`LINESCAN_SYNC_THRESHOLD_BYTES`) in
 *   bounded `1 MiB` pooled chunks so normal sessions return with zero async hop.
 * - Larger remaining byte ranges offload to an async chunk loop gated by a
 *   global 4-slot concurrency semaphore (`LINESCAN_MAX_CONCURRENT_SLOTS`) with
 *   per-file coalescing, `AbortController` cancellation, LRU eviction, and
 *   incremental offset/fingerprint/inode tracking.
 * - Preserves strict local FS hardening (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
 *   regular file, `nlink === 1`).
 */

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  type Stats,
} from 'node:fs'
import { type FileHandle, open as openAsync } from 'node:fs/promises'
import { TAIL_FINGERPRINT_BYTES } from './transcript-byte-io.ts'

const LINESCAN_CHUNK_BYTES = 1 * 1024 * 1024
const LINESCAN_SYNC_THRESHOLD_BYTES = 8 * 1024 * 1024
const LINESCAN_MAX_CONCURRENT_SLOTS = 4
const LINESCAN_MAX_SINGLE_LINE_BYTES = 8 * 1024 * 1024
const LINESCAN_SMALL_BUF_THRESHOLD = 64 * 1024
const LINESCAN_DEFAULT_CACHE_LIMIT = 128

type SlotWaiter = {
  resolve: () => void
  reject: (err: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
}

export class LineScanSlotPool {
  readonly maxSlots: number
  private active = 0
  private peakActive = 0
  private readonly queue: SlotWaiter[] = []
  private readonly bufferPool: Buffer[] = []

  constructor(maxSlots = LINESCAN_MAX_CONCURRENT_SLOTS) {
    this.maxSlots = Math.max(1, Math.floor(maxSlots))
  }

  get activeSlots(): number {
    return this.active
  }

  get queuedWaiters(): number {
    return this.queue.length
  }

  get peakActiveSlots(): number {
    return this.peakActive
  }

  resetPeak(): void {
    this.peakActive = this.active
  }

  acquireBuffer(): Buffer {
    return this.bufferPool.pop() ?? Buffer.allocUnsafe(LINESCAN_CHUNK_BYTES)
  }

  releaseBuffer(buf: Buffer): void {
    if (
      buf.byteLength === LINESCAN_CHUNK_BYTES &&
      this.bufferPool.length < this.maxSlots
    ) {
      this.bufferPool.push(buf)
    }
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Scan aborted', 'AbortError'))
    }
    if (this.active < this.maxSlots) {
      this.active += 1
      if (this.active > this.peakActive) this.peakActive = this.active
      return Promise.resolve(this.makeRelease())
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: SlotWaiter = {
        resolve: () => {
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener('abort', waiter.onAbort)
          }
          resolve(this.makeRelease())
        },
        reject,
        signal,
      }
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter)
          if (idx >= 0) this.queue.splice(idx, 1)
          reject(new DOMException('Scan aborted', 'AbortError'))
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.queue.push(waiter)
    })
  }

  private makeRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.queue.shift()
      if (next) {
        next.resolve()
        return
      }
      this.active = Math.max(0, this.active - 1)
    }
  }
}

/** Shared global 4-slot semaphore across all Herdr background transcript scans. */
export const globalLineScanPool = new LineScanSlotPool(
  LINESCAN_MAX_CONCURRENT_SLOTS,
)

type ScanEntry<S> = {
  dev: string
  ino: string
  offset: number
  fingerprint: string
  restChunks: Buffer[]
  restBytes: number
  restAt: number
  oversizedLine: boolean
  state: S
  ready: boolean
  inFlight: Promise<boolean> | null
  abort: AbortController | null
}

export type LineScanResult<S> = {
  ready: boolean
  state?: S
  scanning: boolean
  settled?: Promise<boolean>
}

export type LineScannerOptions<S> = {
  createState: () => S
  onLine: (state: S, line: Buffer, byteOffset: number) => void
  pool?: LineScanSlotPool
  syncThresholdBytes?: number
  chunkBytes?: number
  maxEntries?: number
  maxSingleLineBytes?: number
}

const LOCAL_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

function readExactSync(
  fd: number,
  buf: Buffer,
  position: number,
  len: number,
): number {
  let offset = 0
  while (offset < len) {
    const n = readSync(fd, buf, offset, len - offset, position + offset)
    if (n <= 0) break
    offset += n
  }
  return offset
}

function readFingerprintSync(fd: number, endByte: number): string {
  if (endByte <= 0) return ''
  const len = Math.min(TAIL_FINGERPRINT_BYTES, endByte)
  const buf = Buffer.allocUnsafe(len)
  const got = readExactSync(fd, buf, endByte - len, len)
  return buf.subarray(0, got).toString('hex')
}

async function readFingerprintAsync(
  fh: FileHandle,
  endByte: number,
): Promise<string> {
  if (endByte <= 0) return ''
  const len = Math.min(TAIL_FINGERPRINT_BYTES, endByte)
  const buf = Buffer.allocUnsafe(len)
  let offset = 0
  while (offset < len) {
    const { bytesRead } = await fh.read(
      buf,
      offset,
      len - offset,
      endByte - len + offset,
    )
    if (bytesRead <= 0) break
    offset += bytesRead
  }
  return buf.subarray(0, offset).toString('hex')
}

function assertSafeRegularStat(filePath: string, stat: Stats): void {
  if (!stat.isFile()) {
    throw new Error(`Transcript path is not a regular file: ${filePath}`)
  }
  if (stat.nlink !== 1) {
    throw new Error(
      `Transcript path must not have multiple hard links: ${filePath}`,
    )
  }
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Incremental, LRU-cached, 4-slot-bounded line scanner for local JSONL files.
 * Files with `<= 8 MiB` unread bytes fold synchronously; larger files offload
 * to the global 4-slot concurrency semaphore with coalescing and cancellation.
 */
export class LineScanner<S> {
  private readonly createState: () => S
  private readonly onLine: (state: S, line: Buffer, byteOffset: number) => void
  private readonly pool: LineScanSlotPool
  private readonly syncThresholdBytes: number
  private readonly chunkBytes: number
  private readonly maxEntries: number
  private readonly maxSingleLineBytes: number
  private readonly entries = new Map<string, ScanEntry<S>>()
  private disposed = false

  constructor(options: LineScannerOptions<S>) {
    this.createState = options.createState
    this.onLine = options.onLine
    this.pool = options.pool ?? globalLineScanPool
    this.syncThresholdBytes = Math.max(
      1,
      options.syncThresholdBytes ?? LINESCAN_SYNC_THRESHOLD_BYTES,
    )
    this.chunkBytes = Math.max(
      4096,
      Math.min(
        LINESCAN_CHUNK_BYTES,
        options.chunkBytes ?? LINESCAN_CHUNK_BYTES,
      ),
    )
    this.maxEntries = Math.max(
      1,
      options.maxEntries ?? LINESCAN_DEFAULT_CACHE_LIMIT,
    )
    this.maxSingleLineBytes = Math.max(
      64 * 1024,
      options.maxSingleLineBytes ?? LINESCAN_MAX_SINGLE_LINE_BYTES,
    )
  }

  /**
   * Scans `safePath` up to its current EOF. Caller MUST validate `safePath`
   * against the allowed engine root before calling.
   */
  scan(safePath: string): LineScanResult<S> {
    if (this.disposed || !safePath || safePath.includes('\0')) {
      return { ready: false, scanning: false }
    }
    const existing = this.entries.get(safePath)
    if (existing) {
      this.touch(safePath, existing)
      if (existing.inFlight) {
        return {
          ready: existing.ready,
          ...(existing.ready ? { state: existing.state } : {}),
          scanning: true,
          settled: existing.inFlight,
        }
      }
    }

    let fd: number
    try {
      fd = openSync(safePath, LOCAL_OPEN_FLAGS)
    } catch {
      return { ready: false, scanning: false }
    }

    try {
      const stat = fstatSync(fd)
      assertSafeRegularStat(safePath, stat)
      const dev = String(stat.dev)
      const ino = String(stat.ino)
      const size = stat.size

      let entry = existing
      const needsReset =
        !entry ||
        entry.dev !== dev ||
        entry.ino !== ino ||
        size < entry.offset ||
        (entry.offset > 0 &&
          readFingerprintSync(fd, entry.offset) !== entry.fingerprint)

      if (needsReset) {
        entry = {
          dev,
          ino,
          offset: 0,
          fingerprint: '',
          restChunks: [],
          restBytes: 0,
          restAt: 0,
          oversizedLine: false,
          state: this.createState(),
          ready: false,
          inFlight: null,
          abort: null,
        }
        this.setEntry(safePath, entry)
      }

      const activeEntry = entry!
      const remaining = size - activeEntry.offset
      if (remaining <= 0) {
        activeEntry.ready = true
        return { ready: true, state: activeEntry.state, scanning: false }
      }

      if (remaining > this.syncThresholdBytes) {
        const settled = this.startBackgroundScan(safePath, activeEntry)
        return {
          ready: activeEntry.ready,
          ...(activeEntry.ready ? { state: activeEntry.state } : {}),
          scanning: true,
          settled,
        }
      }

      // Synchronous fast path for <= 8 MiB unread bytes.
      const pooled = remaining > LINESCAN_SMALL_BUF_THRESHOLD
      const buf = pooled
        ? this.pool.acquireBuffer()
        : Buffer.allocUnsafe(remaining)
      const stepCap = Math.min(buf.byteLength, this.chunkBytes)
      try {
        while (activeEntry.offset < size) {
          const toRead = Math.min(stepCap, size - activeEntry.offset)
          const got = readExactSync(fd, buf, activeEntry.offset, toRead)
          if (got <= 0) break
          this.foldChunk(activeEntry, buf.subarray(0, got))
        }
        activeEntry.fingerprint = readFingerprintSync(fd, activeEntry.offset)
        activeEntry.ready = true
      } finally {
        if (pooled) this.pool.releaseBuffer(buf)
      }
      return { ready: true, state: activeEntry.state, scanning: false }
    } catch {
      if (existing?.ready) {
        return { ready: true, state: existing.state, scanning: false }
      }
      return { ready: false, scanning: false }
    } finally {
      closeSync(fd)
    }
  }

  /**
   * Scans `safePath` and awaits background settlement (if offloaded), respecting
   * an optional `AbortSignal` (which only stops waiting unless `cancelOnAbort` is set).
   */
  async scanSettled(
    safePath: string,
    options?: { signal?: AbortSignal; cancelOnAbort?: boolean },
  ): Promise<S | null> {
    const res = this.scan(safePath)
    if (!res.scanning) return res.ready ? (res.state ?? null) : null
    if (!res.settled) return res.ready ? (res.state ?? null) : null
    const signal = options?.signal
    if (!signal) {
      const ok = await res.settled
      const latest = this.entries.get(safePath)
      return ok && latest?.ready ? latest.state : null
    }
    if (signal.aborted) {
      if (options.cancelOnAbort) this.cancel(safePath)
      return res.ready ? (res.state ?? null) : null
    }
    let onAbort: (() => void) | undefined
    try {
      const ok = await new Promise<boolean>((resolve) => {
        onAbort = () => {
          if (options.cancelOnAbort) this.cancel(safePath)
          resolve(false)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        void res.settled!.then(resolve, () => resolve(false))
      })
      if (!ok) {
        const latest = this.entries.get(safePath)
        return latest?.ready ? latest.state : null
      }
      const latest = this.entries.get(safePath)
      return latest?.ready ? latest.state : null
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  getCachedState(safePath: string): S | null {
    const entry = this.entries.get(safePath)
    return entry?.ready ? entry.state : null
  }

  cancel(safePath: string): void {
    const entry = this.entries.get(safePath)
    if (!entry) return
    entry.abort?.abort()
    entry.abort = null
    entry.inFlight = null
  }

  evict(safePath: string): void {
    this.cancel(safePath)
    this.entries.delete(safePath)
  }

  keepOnly(paths: ReadonlySet<string>): void {
    for (const key of [...this.entries.keys()]) {
      if (!paths.has(key)) this.evict(key)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) {
      entry.abort?.abort()
      entry.abort = null
      entry.inFlight = null
    }
    this.entries.clear()
  }

  private touch(key: string, entry: ScanEntry<S>): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
  }

  private setEntry(key: string, entry: ScanEntry<S>): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined || oldestKey === key) break
      this.evict(oldestKey)
    }
  }

  private startBackgroundScan(
    safePath: string,
    entry: ScanEntry<S>,
  ): Promise<boolean> {
    if (entry.inFlight) return entry.inFlight
    const controller = new AbortController()
    entry.abort = controller
    const signal = controller.signal

    let promise: Promise<boolean> | null = null
    promise = (async (): Promise<boolean> => {
      let fh: FileHandle | null = null
      try {
        fh = await openAsync(safePath, LOCAL_OPEN_FLAGS)
        const initStat = await fh.stat()
        assertSafeRegularStat(safePath, initStat)
        if (
          String(initStat.dev) !== entry.dev ||
          String(initStat.ino) !== entry.ino
        ) {
          this.entries.delete(safePath)
          return false
        }

        while (!this.disposed && !signal.aborted) {
          if (this.entries.get(safePath) !== entry) return false
          const st = await fh.stat()
          if (
            String(st.dev) !== entry.dev ||
            String(st.ino) !== entry.ino ||
            st.size < entry.offset
          ) {
            if (this.entries.get(safePath) === entry) {
              this.entries.delete(safePath)
            }
            return false
          }
          if (entry.offset >= st.size) break

          const release = await this.pool.acquire(signal)
          const buf = this.pool.acquireBuffer()
          let bytesRead = 0
          try {
            if (this.disposed || signal.aborted) return false
            const toRead = Math.min(
              this.chunkBytes,
              buf.byteLength,
              st.size - entry.offset,
            )
            const readRes = await fh.read(buf, 0, toRead, entry.offset)
            bytesRead = readRes.bytesRead
            if (bytesRead > 0) {
              this.foldChunk(entry, buf.subarray(0, bytesRead))
            }
          } finally {
            this.pool.releaseBuffer(buf)
            release()
          }
          if (bytesRead <= 0) break
          await yieldEventLoop()
        }

        if (
          this.disposed ||
          signal.aborted ||
          this.entries.get(safePath) !== entry
        ) {
          return false
        }
        entry.fingerprint = await readFingerprintAsync(fh, entry.offset)
        entry.ready = true
        return true
      } catch {
        return false
      } finally {
        if (fh) {
          try {
            await fh.close()
          } catch {
            // Ignore close errors on cleanup.
          }
        }
        if (entry.abort === controller) entry.abort = null
        if (entry.inFlight === promise) entry.inFlight = null
      }
    })()

    entry.inFlight = promise
    return promise
  }

  private foldChunk(entry: ScanEntry<S>, chunk: Buffer): void {
    const base = entry.offset
    entry.offset += chunk.length
    let start = 0
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start)
      if (nl < 0) break
      const slice = chunk.subarray(start, nl)
      const lineAt = entry.restBytes > 0 ? entry.restAt : base + start
      start = nl + 1

      if (entry.oversizedLine) {
        entry.restChunks = []
        entry.restBytes = 0
        entry.oversizedLine = false
        continue
      }

      let line: Buffer
      if (entry.restBytes > 0) {
        if (entry.restBytes + slice.length > this.maxSingleLineBytes) {
          entry.restChunks = []
          entry.restBytes = 0
          continue
        }
        entry.restChunks.push(slice)
        line = Buffer.concat(entry.restChunks)
        entry.restChunks = []
        entry.restBytes = 0
      } else {
        line = slice
      }

      if (line.length > 0 && line[line.length - 1] === 0x0d) {
        line = line.subarray(0, line.length - 1)
      }
      if (line.length > 0) {
        try {
          this.onLine(entry.state, line, lineAt)
        } catch {
          // Isolate malformed line callbacks so one bad line never aborts scan.
        }
      }
    }

    if (start < chunk.length) {
      const tail = chunk.subarray(start)
      if (entry.restBytes === 0 && !entry.oversizedLine) {
        entry.restAt = base + start
      }
      if (
        entry.oversizedLine ||
        entry.restBytes + tail.length > this.maxSingleLineBytes
      ) {
        entry.restChunks = []
        entry.restBytes = 0
        entry.oversizedLine = true
      } else {
        // Copy out of pooled buffer before the buffer is reused for the next chunk.
        entry.restChunks.push(Buffer.from(tail))
        entry.restBytes += tail.length
      }
    }
  }
}
