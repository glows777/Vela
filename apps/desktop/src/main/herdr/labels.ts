/**
 * Shared `herdr.seen` and `herdr.pinned` label semantics (`herdrdev/herdr-app/docs/labels.md`).
 */

import {
  HERDR_PINNED_LABEL,
  HERDR_SEEN_LABEL,
  type HerdrTerminal,
} from '../../shared/herdr.ts'

export type SeenTerminalRef = Pick<
  HerdrTerminal,
  'address' | 'turn' | 'labels'
> & {
  state?: string
}

export type LabelWriter<T = unknown> = (
  terminal: string,
  labels: Record<string, string>,
) => Promise<T>

/** Parses `herdr.seen` as a non-negative integer turn, or `null` when absent/invalid (never `0`). */
function parseSeenTurn(
  labels: Readonly<Record<string, string>> | undefined,
): number | null {
  const raw = labels?.[HERDR_SEEN_LABEL]
  if (raw === undefined || !/^\d{1,15}$/.test(raw)) return null
  return Number(raw)
}

/**
 * Returns `true` when an idle/done terminal has a tracked `herdr.seen` below `turn`.
 * A missing `herdr.seen` is NOT `0`; `blocked`, `error`, and `working` take precedence.
 */
export function isTerminalUnread(
  terminal: Pick<HerdrTerminal, 'labels' | 'turn' | 'status'>,
): boolean {
  const seen = parseSeenTurn(terminal.labels)
  if (seen === null) return false
  const state = terminal.status?.state
  if (state === 'blocked' || state === 'error' || state === 'working') {
    return false
  }
  return terminal.turn > seen
}

/** Present and non-empty `herdr.pinned` means pinned. */
export function isTerminalPinned(
  terminal: Pick<HerdrTerminal, 'labels'>,
): boolean {
  const raw = terminal.labels[HERDR_PINNED_LABEL]
  return typeof raw === 'string' && raw.length > 0
}

/**
 * Tracks the highest seen turn already observed or written per terminal so `markSeen`
 * writes once per turn and strictly upward without overriding another client's
 * "mark unread" while the screen stays untouched.
 */
export class SeenTracker<T = unknown> {
  private readonly highest = new Map<string, number>()
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(private readonly writeLabel: LabelWriter<T>) {}

  /** Records a seen label learned from `herdr-core`, clamped to the accompanying turn. */
  observe(terminal: SeenTerminalRef): void {
    const seen = parseSeenTurn(terminal.labels)
    if (seen === null) return
    this.raise(terminal.address, Math.min(seen, terminal.turn))
  }

  forget(address: string): void {
    this.highest.delete(address)
  }

  /**
   * Writes `herdr.seen=<turn>` once per turn and strictly upward, or initializes it
   * when absent. Pass `again = true` when the user actively returns to a terminal so
   * a prior remote "mark unread" can be raised back to `turn`.
   */
  markSeen(terminal: SeenTerminalRef, again = false): Promise<boolean> {
    const { address, turn, labels, state } = terminal
    if (state !== undefined && state !== 'live') return Promise.resolve(false)
    const snapshot = { ...labels }
    return this.enqueue(address, async () => {
      const seen = parseSeenTurn(snapshot)
      if (seen !== null && seen >= turn) {
        this.raise(address, seen)
        return false
      }
      const prev = this.highest.get(address) ?? -1
      if (!again && turn <= prev) return false
      await this.writeLabel(address, { [HERDR_SEEN_LABEL]: String(turn) })
      this.raise(address, turn)
      return true
    })
  }

  /** Lowers `herdr.seen` to `turn - 1`. No-op at turn 0 or when already below `turn`. */
  markUnread(terminal: SeenTerminalRef): Promise<boolean> {
    const { address, turn, labels, state } = terminal
    if (state !== undefined && state !== 'live') return Promise.resolve(false)
    if (turn <= 0) return Promise.resolve(false)
    const target = turn - 1
    const seen = parseSeenTurn(labels)
    if (seen !== null && seen <= target) {
      this.raise(address, turn)
      return Promise.resolve(false)
    }
    // Keep the watermark at `turn` so a passive re-render does not immediately re-mark seen.
    this.raise(address, turn)
    return this.enqueue(address, async () => {
      await this.writeLabel(address, { [HERDR_SEEN_LABEL]: String(target) })
      return true
    })
  }

  /** Writes `herdr.pinned=1` to pin or `herdr.pinned=` (empty) to unpin. */
  setPinned(terminal: string, pinned: boolean): Promise<T> {
    return this.enqueue(terminal, () =>
      this.writeLabel(terminal, { [HERDR_PINNED_LABEL]: pinned ? '1' : '' }),
    )
  }

  private raise(address: string, turn: number): void {
    const prev = this.highest.get(address)
    if (prev === undefined || turn > prev) this.highest.set(address, turn)
  }

  private enqueue<R>(address: string, task: () => Promise<R>): Promise<R> {
    const prior = this.queues.get(address) ?? Promise.resolve()
    const run = prior.then(task, task)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(address, settled)
    void settled.then(() => {
      if (this.queues.get(address) === settled) this.queues.delete(address)
    })
    return run
  }
}
