/**
 * Bounded visibility/reconnect re-fetch guard for `useHerdrTranscript`.
 *
 * Keeps the dirty flag set until `getTranscript` actually succeeds, retries
 * transient failures with bounded exponential backoff while visible, and halts
 * all timers immediately when the document goes hidden or unmounts.
 */

const DEFAULT_REFETCH_BASE_MS = 500
const DEFAULT_REFETCH_MAX_MS = 8_000
const DEFAULT_REFETCH_MAX_ATTEMPTS = 5

export type TranscriptRefetchGuardOptions = {
  /** Must resolve `true` when the transcript was fetched cleanly, `false` (or reject) on failure. */
  runFetch: () => Promise<boolean>
  baseDelayMs?: number
  maxDelayMs?: number
  maxAttempts?: number
  onStateChange?: (revalidating: boolean) => void
}

export class TranscriptRefetchGuard {
  private readonly runFetch: () => Promise<boolean>
  private readonly baseDelayMs: number
  private readonly maxDelayMs: number
  private readonly maxAttempts: number
  private readonly onStateChange?: (revalidating: boolean) => void

  private dirty = false
  private visible = true
  private inFlight = false
  private attempts = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: TranscriptRefetchGuardOptions) {
    this.runFetch = options.runFetch
    this.baseDelayMs = Math.max(
      10,
      options.baseDelayMs ?? DEFAULT_REFETCH_BASE_MS,
    )
    this.maxDelayMs = Math.max(
      this.baseDelayMs,
      options.maxDelayMs ?? DEFAULT_REFETCH_MAX_MS,
    )
    this.maxAttempts = Math.max(
      1,
      Math.trunc(options.maxAttempts ?? DEFAULT_REFETCH_MAX_ATTEMPTS),
    )
    this.onStateChange = options.onStateChange
  }

  isDirty(): boolean {
    return this.dirty
  }

  markHidden(): void {
    if (this.disposed) return
    this.visible = false
    this.dirty = true
    this.clearTimer()
    this.onStateChange?.(false)
  }

  markVisible(): void {
    if (this.disposed) return
    this.visible = true
    if (!this.dirty) return
    this.attempts = 0
    this.clearTimer()
    void this.attemptFetch()
  }

  markDirtyAndFetch(): void {
    if (this.disposed) return
    this.dirty = true
    if (!this.visible) return
    this.attempts = 0
    this.clearTimer()
    void this.attemptFetch()
  }

  /** Marks state fresh when a live transcript push succeeds before a retry fires. */
  markFresh(): void {
    this.dirty = false
    this.attempts = 0
    this.clearTimer()
    if (!this.inFlight) this.onStateChange?.(false)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearTimer()
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async attemptFetch(): Promise<void> {
    if (this.disposed || !this.visible || !this.dirty || this.inFlight) return
    this.inFlight = true
    this.attempts += 1
    this.onStateChange?.(true)
    let succeeded = false
    try {
      succeeded = await this.runFetch()
    } catch {
      succeeded = false
    } finally {
      this.inFlight = false
    }
    if (this.disposed) return
    if (succeeded) {
      this.dirty = false
      this.attempts = 0
      this.clearTimer()
      this.onStateChange?.(false)
      return
    }
    // Keep `dirty = true` until a fetch actually succeeds.
    if (!this.visible || !this.dirty || this.attempts >= this.maxAttempts) {
      this.onStateChange?.(false)
      return
    }
    const delayMs = Math.min(
      this.maxDelayMs,
      this.baseDelayMs * 2 ** (this.attempts - 1),
    )
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.attemptFetch()
    }, delayMs)
  }
}
