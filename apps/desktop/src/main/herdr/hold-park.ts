/**
 * Bounded LRU storage and view-lifecycle coordinator for parked `herdr-core`
 * PTY size holds.
 *
 * `herdr-core` snaps a terminal with no active size-holding viewer back to its
 * headless `200x120` default. Parking a closed Desktop view's size hold keeps
 * the pane at its last shown dimensions so headless/remote Linux panes do not
 * reflow and scramble mobile/iPhone terminal wrapping until another viewer takes
 * over, the terminal exits, the socket resets, or the registry disposes.
 *
 * Kept strictly free of `electron` imports.
 */

export const DEFAULT_MAX_PARKED_HOLDS = 32

export type HerdrHoldSize = {
  readonly cols: number
  readonly rows: number
}

export interface HerdrParkedHold {
  readonly ended: boolean
  readonly size: HerdrHoldSize
  resize(cols: number, rows: number): void
  close(): void | Promise<void>
}

function closeSafely(hold: HerdrParkedHold): void {
  try {
    const result = hold.close()
    if (result && typeof (result as Promise<void>).catch === 'function') {
      void (result as Promise<void>).catch(() => {})
    }
  } catch {
    // Ignore teardown errors on already-closed streams.
  }
}

/**
 * Bounded LRU map of parked size holds keyed by qualified terminal address.
 * Automatically prunes ended holds and closes the oldest hold past `max`.
 */
export class ParkedHolds {
  private readonly held = new Map<string, HerdrParkedHold>()
  private readonly max: number

  constructor(max = DEFAULT_MAX_PARKED_HOLDS) {
    this.max = Math.max(1, Math.floor(max))
  }

  /** Takes the terminal's parked hold for a new viewer, or `null` if absent/ended. */
  take(terminal: string): HerdrParkedHold | null {
    const hold = this.held.get(terminal)
    this.held.delete(terminal)
    return hold && !hold.ended ? hold : null
  }

  /** Parks a hold for `terminal`; closes any replaced hold and oldest holds past `max`. */
  park(terminal: string, hold: HerdrParkedHold): void {
    const previous = this.held.get(terminal)
    this.held.delete(terminal)
    if (previous && previous !== hold) closeSafely(previous)
    if (hold.ended) return
    this.held.set(terminal, hold)
    for (const [key, entry] of this.held) {
      if (entry.ended) this.held.delete(key)
    }
    for (const [key, entry] of this.held) {
      if (this.held.size <= this.max) break
      this.held.delete(key)
      closeSafely(entry)
    }
  }

  /** Removes a specific parked hold reference when its underlying stream ended remotely. */
  removeIfSame(terminal: string, hold: HerdrParkedHold): void {
    if (this.held.get(terminal) === hold) {
      this.held.delete(terminal)
    }
  }

  /** Closes and removes any parked hold for `terminal` (e.g. terminal exited or removed). */
  evict(terminal: string): void {
    const hold = this.held.get(terminal)
    if (!hold) return
    this.held.delete(terminal)
    closeSafely(hold)
  }

  /** Closes and removes every parked hold (e.g. reconnect reset or `dispose()`). */
  clear(): void {
    const all = [...this.held.values()]
    this.held.clear()
    for (const hold of all) closeSafely(hold)
  }

  has(terminal: string): boolean {
    const hold = this.held.get(terminal)
    if (!hold) return false
    if (hold.ended) {
      this.held.delete(terminal)
      return false
    }
    return true
  }

  get size(): number {
    for (const [key, entry] of this.held) {
      if (entry.ended) this.held.delete(key)
    }
    return this.held.size
  }
}

export type TakenHold = {
  hold: HerdrParkedHold
  before: HerdrHoldSize | null
}

/**
 * Tracks one viewer's temporary or persistent size hold:
 * - Desktop (`temporary = false`): releasing parks the hold at its current size.
 * - Mobile keyboard resize (`temporary = true`): releasing restores `before` on a
 *   taken parked hold and re-parks it, or closes a newly created hold without parking.
 */
export class ViewHold {
  private hold: HerdrParkedHold | null = null
  private before: HerdrHoldSize | null = null
  private temporary = false

  constructor(
    private readonly take: (cols: number, rows: number) => TakenHold | null,
    private readonly park: (hold: HerdrParkedHold) => void,
  ) {}

  get current(): HerdrParkedHold | null {
    return this.hold
  }

  /** Adopts an already-sized parked hold without emitting a redundant resize. */
  adopt(hold: HerdrParkedHold, temporary = false): void {
    if (this.hold && this.hold !== hold) closeSafely(this.hold)
    this.hold = hold.ended ? null : hold
    this.before = null
    this.temporary = temporary
  }

  ask(cols: number, rows: number, temporary = false): boolean {
    if (this.hold && !this.hold.ended) {
      this.hold.resize(cols, rows)
    } else {
      const taken = this.take(cols, rows)
      this.hold = taken?.hold ?? null
      this.before = taken?.before ?? null
    }
    this.temporary = temporary
    return this.hold !== null
  }

  /**
   * Releases a view's size hold:
   * - `closeIfUnparked = true` (default, on view close/detach): closes temporary unparked holds.
   * - `closeIfUnparked = false` (on in-band `resize(0, 0)` while stream stays open):
   *   restores & re-parks any borrowed Desktop hold without closing the caller's live stream.
   */
  release(closeIfUnparked = true): void {
    const hold = this.hold
    const before = this.before
    const temporary = this.temporary
    this.hold = null
    this.before = null
    this.temporary = false
    if (!hold) return
    if (!temporary) {
      if (closeIfUnparked) this.park(hold)
    } else if (before && !hold.ended) {
      hold.resize(before.cols, before.rows)
      this.park(hold)
    } else if (closeIfUnparked) {
      closeSafely(hold)
    }
  }

  abandon(): void {
    const hold = this.hold
    this.hold = null
    this.before = null
    this.temporary = false
    if (hold) closeSafely(hold)
  }
}
