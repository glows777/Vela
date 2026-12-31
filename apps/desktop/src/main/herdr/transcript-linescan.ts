/**
 * Bounded 4-slot concurrent background line scanner (`linescan`) for multi-GiB
 * local Herdr JSONL transcripts. Reuses `transcript-store/local-fd.ts` hardening.
 */

import { closeSync, fstatSync, openSync, type Stats } from 'node:fs'
import { type FileHandle, open as openAsync } from 'node:fs/promises'
import {
  assertSafeRegularStat,
  LOCAL_OPEN_FLAGS,
  readExactSync,
  readLocalFingerprintSync,
} from './transcript-store/local-fd.ts'
import { TAIL_FINGERPRINT_BYTES } from './transcript-store/types.ts'

const CHUNK_BYTES = 1 * 1024 * 1024
const SYNC_THRESHOLD_BYTES = 8 * 1024 * 1024
const MAX_CONCURRENT_SLOTS = 4
const MAX_SINGLE_LINE_BYTES = 8 * 1024 * 1024
const SMALL_BUF_THRESHOLD = 64 * 1024
const DEFAULT_CACHE_LIMIT = 128

type SlotWaiter = {
  resolve: () => void
  signal?: AbortSignal
  onAbort?: () => void
}

export class LineScanSlotPool {
  readonly maxSlots: number
  private active = 0
  private peakActive = 0
  private readonly queue: SlotWaiter[] = []
  private readonly bufferPool: Buffer[] = []

  constructor(maxSlots = MAX_CONCURRENT_SLOTS) {
    this.maxSlots = Math.max(1, Math.floor(maxSlots))
  }

  get activeSlots() {
    return this.active
  }
  get queuedWaiters() {
    return this.queue.length
  }
  get peakActiveSlots() {
    return this.peakActive
  }

  acquireBuffer(): Buffer {
    return this.bufferPool.pop() ?? Buffer.allocUnsafe(CHUNK_BYTES)
  }

  releaseBuffer(buf: Buffer): void {
    if (
      buf.byteLength === CHUNK_BYTES &&
      this.bufferPool.length < this.maxSlots
    )
      this.bufferPool.push(buf)
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted)
      return Promise.reject(new DOMException('Scan aborted', 'AbortError'))
    if (this.active < this.maxSlots) {
      this.active += 1
      if (this.active > this.peakActive) this.peakActive = this.active
      return Promise.resolve(this.makeRelease())
    }
    return new Promise<() => void>((resolve, reject) => {
      const w: SlotWaiter = {
        resolve: () => {
          if (w.signal && w.onAbort)
            w.signal.removeEventListener('abort', w.onAbort)
          resolve(this.makeRelease())
        },
        signal,
      }
      if (signal) {
        w.onAbort = () => {
          const i = this.queue.indexOf(w)
          if (i >= 0) this.queue.splice(i, 1)
          reject(new DOMException('Scan aborted', 'AbortError'))
        }
        signal.addEventListener('abort', w.onAbort, { once: true })
      }
      this.queue.push(w)
    })
  }

  private makeRelease(): () => void {
    let done = false
    return () => {
      if (done) return
      done = true
      const next = this.queue.shift()
      if (next) next.resolve()
      else this.active = Math.max(0, this.active - 1)
    }
  }
}

export const globalLineScanPool = new LineScanSlotPool(MAX_CONCURRENT_SLOTS)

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

type LineScanResult<S> = {
  ready: boolean
  state?: S
  scanning: boolean
  settled?: Promise<boolean>
}

type LineScannerOptions<S> = {
  createState: () => S
  onLine: (state: S, line: Buffer, byteOffset: number) => void
  pool?: LineScanSlotPool
  syncThresholdBytes?: number
  chunkBytes?: number
  maxEntries?: number
  maxSingleLineBytes?: number
}

const matchesStat = (e: ScanEntry<unknown>, st: Stats) =>
  String(st.dev) === e.dev && String(st.ino) === e.ino && st.size >= e.offset

const clearRest = (e: ScanEntry<unknown>) => {
  e.restChunks = []
  e.restBytes = 0
}

const scanRes = <S>(
  e: ScanEntry<S>,
  scanning: boolean,
  settled?: Promise<boolean>,
): LineScanResult<S> => ({
  ready: e.ready,
  ...(e.ready ? { state: e.state } : {}),
  scanning,
  ...(settled ? { settled } : {}),
})

async function readFingerprintAsync(fh: FileHandle, endByte: number) {
  if (endByte <= 0) return ''
  const len = Math.min(TAIL_FINGERPRINT_BYTES, endByte)
  const buf = Buffer.allocUnsafe(len)
  let off = 0
  while (off < len) {
    const { bytesRead } = await fh.read(
      buf,
      off,
      len - off,
      endByte - len + off,
    )
    if (bytesRead <= 0) break
    off += bytesRead
  }
  return buf.subarray(0, off).toString('hex')
}

export class LineScanner<S> {
  private readonly createState: () => S
  private readonly onLine: (state: S, line: Buffer, byteOffset: number) => void
  private readonly pool: LineScanSlotPool
  private readonly syncThreshold: number
  private readonly chunkBytes: number
  private readonly maxEntries: number
  private readonly maxLineBytes: number
  private readonly entries = new Map<string, ScanEntry<S>>()
  private disposed = false

  constructor(opts: LineScannerOptions<S>) {
    this.createState = opts.createState
    this.onLine = opts.onLine
    this.pool = opts.pool ?? globalLineScanPool
    this.syncThreshold = Math.max(
      1,
      opts.syncThresholdBytes ?? SYNC_THRESHOLD_BYTES,
    )
    this.chunkBytes = Math.max(
      4096,
      Math.min(CHUNK_BYTES, opts.chunkBytes ?? CHUNK_BYTES),
    )
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_CACHE_LIMIT)
    this.maxLineBytes = Math.max(
      64 * 1024,
      opts.maxSingleLineBytes ?? MAX_SINGLE_LINE_BYTES,
    )
  }

  scan(safePath: string): LineScanResult<S> {
    if (this.disposed || !safePath || safePath.includes('\0'))
      return { ready: false, scanning: false }
    const existing = this.entries.get(safePath)
    if (existing) {
      this.touch(safePath, existing)
      if (existing.inFlight) return scanRes(existing, true, existing.inFlight)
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
      let e = existing
      if (
        !e ||
        !matchesStat(e, stat) ||
        (e.offset > 0 &&
          readLocalFingerprintSync(fd, e.offset).hex !== e.fingerprint)
      ) {
        e = {
          dev: String(stat.dev),
          ino: String(stat.ino),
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
        this.setEntry(safePath, e)
      }

      const rem = stat.size - e.offset
      if (rem <= 0) {
        e.ready = true
        return { ready: true, state: e.state, scanning: false }
      }
      if (rem > this.syncThreshold) {
        return scanRes(e, true, this.startBackgroundScan(safePath, e))
      }

      const pooled = rem > SMALL_BUF_THRESHOLD
      const buf = pooled ? this.pool.acquireBuffer() : Buffer.allocUnsafe(rem)
      const cap = Math.min(buf.byteLength, this.chunkBytes)
      try {
        while (e.offset < stat.size) {
          const got = readExactSync(
            fd,
            buf,
            e.offset,
            Math.min(cap, stat.size - e.offset),
          )
          if (got <= 0) break
          this.foldChunk(e, buf.subarray(0, got))
        }
        e.fingerprint = readLocalFingerprintSync(fd, e.offset).hex
        e.ready = true
      } finally {
        if (pooled) this.pool.releaseBuffer(buf)
      }
      return { ready: true, state: e.state, scanning: false }
    } catch {
      return existing?.ready
        ? { ready: true, state: existing.state, scanning: false }
        : { ready: false, scanning: false }
    } finally {
      closeSync(fd)
    }
  }

  async scanSettled(
    safePath: string,
    options?: { signal?: AbortSignal; cancelOnAbort?: boolean },
  ): Promise<S | null> {
    const res = this.scan(safePath)
    if (!res.scanning || !res.settled)
      return res.ready ? (res.state ?? null) : null
    const sig = options?.signal
    if (!sig) return (await res.settled) ? this.getCachedState(safePath) : null
    if (sig.aborted) {
      if (options.cancelOnAbort) this.cancel(safePath)
      return res.ready ? (res.state ?? null) : null
    }
    let onAbort: (() => void) | undefined
    try {
      await new Promise<boolean>((resolve) => {
        onAbort = () => {
          if (options.cancelOnAbort) this.cancel(safePath)
          resolve(false)
        }
        sig.addEventListener('abort', onAbort, { once: true })
        void res.settled!.then(resolve, () => resolve(false))
      })
      return this.getCachedState(safePath)
    } finally {
      if (onAbort) sig.removeEventListener('abort', onAbort)
    }
  }

  getCachedState = (p: string): S | null => {
    const e = this.entries.get(p)
    return e?.ready ? e.state : null
  }

  cancel(p: string): void {
    const e = this.entries.get(p)
    if (!e) return
    e.abort?.abort()
    e.abort = e.inFlight = null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const e of this.entries.values()) {
      e.abort?.abort()
      e.abort = e.inFlight = null
    }
    this.entries.clear()
  }

  private touch(key: string, e: ScanEntry<S>) {
    this.entries.delete(key)
    this.entries.set(key, e)
  }

  private setEntry(key: string, e: ScanEntry<S>) {
    this.touch(key, e)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined || oldest === key) break
      this.cancel(oldest)
      this.entries.delete(oldest)
    }
  }

  private startBackgroundScan(
    safePath: string,
    e: ScanEntry<S>,
  ): Promise<boolean> {
    if (e.inFlight) return e.inFlight
    const ctrl = new AbortController()
    e.abort = ctrl
    const { signal } = ctrl
    const alive = () =>
      !this.disposed && !signal.aborted && this.entries.get(safePath) === e

    let promise: Promise<boolean> | null = null
    promise = (async () => {
      let fh: FileHandle | null = null
      try {
        fh = await openAsync(safePath, LOCAL_OPEN_FLAGS)
        const init = await fh.stat()
        assertSafeRegularStat(safePath, init)
        if (!matchesStat(e, init)) {
          this.entries.delete(safePath)
          return false
        }
        while (alive()) {
          const st = await fh.stat()
          if (!matchesStat(e, st)) {
            if (this.entries.get(safePath) === e) this.entries.delete(safePath)
            return false
          }
          if (e.offset >= st.size) break
          const release = await this.pool.acquire(signal)
          const buf = this.pool.acquireBuffer()
          let got = 0
          try {
            if (this.disposed || signal.aborted) return false
            got = (
              await fh.read(
                buf,
                0,
                Math.min(this.chunkBytes, buf.byteLength, st.size - e.offset),
                e.offset,
              )
            ).bytesRead
            if (got > 0) this.foldChunk(e, buf.subarray(0, got))
          } finally {
            this.pool.releaseBuffer(buf)
            release()
          }
          if (got <= 0) break
          await new Promise<void>((r) => setImmediate(r))
        }
        if (!alive()) return false
        e.fingerprint = await readFingerprintAsync(fh, e.offset)
        e.ready = true
        return true
      } catch {
        return false
      } finally {
        await fh?.close().catch(() => {})
        if (e.abort === ctrl) e.abort = null
        if (e.inFlight === promise) e.inFlight = null
      }
    })()

    e.inFlight = promise
    return promise
  }

  private foldChunk(e: ScanEntry<S>, chunk: Buffer): void {
    const base = e.offset
    e.offset += chunk.length
    let start = 0
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start)
      if (nl < 0) break
      const slice = chunk.subarray(start, nl)
      const lineAt = e.restBytes > 0 ? e.restAt : base + start
      start = nl + 1

      if (e.oversizedLine) {
        clearRest(e)
        e.oversizedLine = false
        continue
      }
      let line = slice
      if (e.restBytes > 0) {
        const over = e.restBytes + slice.length > this.maxLineBytes
        if (!over) {
          e.restChunks.push(slice)
          line = Buffer.concat(e.restChunks)
        }
        clearRest(e)
        if (over) continue
      }
      if (line.length && line[line.length - 1] === 0x0d)
        line = line.subarray(0, line.length - 1)
      if (line.length) {
        try {
          this.onLine(e.state, line, lineAt)
        } catch {}
      }
    }

    if (start < chunk.length) {
      const tail = chunk.subarray(start)
      if (!e.restBytes && !e.oversizedLine) e.restAt = base + start
      if (e.oversizedLine || e.restBytes + tail.length > this.maxLineBytes) {
        clearRest(e)
        e.oversizedLine = true
      } else {
        e.restChunks.push(Buffer.from(tail))
        e.restBytes += tail.length
      }
    }
  }
}
