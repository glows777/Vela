/**
 * Output coalescer for attached terminal streams.
 * Emits the first chunk after a quiet gap immediately (0ms delay for crisp typing echo),
 * then coalesces rapid bursts up to `flushMs` or `maxBytes`.
 */

const DEFAULT_FLUSH_MS = 16
const DEFAULT_MAX_BYTES = 64 * 1024

export class ChunkCoalescer {
  private readonly chunks: Uint8Array[] = []
  private bufferedBytes = 0
  private lastEmitAt = Number.NEGATIVE_INFINITY
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly onFlush: (data: Uint8Array) => void,
    private readonly flushMs = DEFAULT_FLUSH_MS,
    private readonly maxBytes = DEFAULT_MAX_BYTES,
    private readonly now: () => number = () => Date.now(),
  ) {}

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return
    const current = this.now()
    if (this.chunks.length === 0 && current - this.lastEmitAt >= this.flushMs) {
      this.lastEmitAt = current
      this.onFlush(chunk)
      return
    }
    this.chunks.push(chunk)
    this.bufferedBytes += chunk.byteLength
    if (this.bufferedBytes >= this.maxBytes) {
      this.flush()
      return
    }
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, this.flushMs)
    }
  }

  flush(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.chunks.length === 0) return
    let out: Uint8Array
    if (this.chunks.length === 1) {
      out = this.chunks[0]!
    } else {
      out = new Uint8Array(this.bufferedBytes)
      let offset = 0
      for (const chunk of this.chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
      }
    }
    this.chunks.length = 0
    this.bufferedBytes = 0
    this.lastEmitAt = this.now()
    this.onFlush(out)
  }

  clear(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.chunks.length = 0
    this.bufferedBytes = 0
  }
}
