/**
 * Razor-thin `observe: true` `OSC 7599` byte-stream tap for Tier 1 lossless structured
 * streaming on remote `vela` and local/remote `pi` terminals.
 *
 * Incoming PTY bytes feed `Osc7599Decoder` synchronously and immediately return `CREDIT`
 * flow control — zero terminal emulation, zero screen scraping, zero polling.
 */

import {
  type HerdrAttachHandle,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'
import { type HerdrStructuredDelta, Osc7599Decoder } from './osc-7599.ts'

/** Coalesces consecutive text/thinking/commentary deltas within one chunk while preserving control boundaries. */
function coalesceStructuredDeltas(
  deltas: readonly HerdrStructuredDelta[],
): HerdrStructuredDelta[] {
  if (deltas.length <= 1) return [...deltas]
  const out: HerdrStructuredDelta[] = []
  for (const delta of deltas) {
    const prev = out.at(-1)
    if (
      prev &&
      prev.type === delta.type &&
      (delta.type === 'text_delta' ||
        delta.type === 'thinking_delta' ||
        delta.type === 'commentary_delta')
    ) {
      ;(prev as { delta: string; seq?: number }).delta += delta.delta
      prev.seq = delta.seq
    } else {
      out.push({ ...delta })
    }
  }
  return out
}

const MIN_COLS = 20
const MAX_COLS = 300
const MIN_ROWS = 8
const MAX_ROWS = 160
const DEFAULT_COLS = 120
const DEFAULT_ROWS = 40
const DEFAULT_RECONNECT_BASE_MS = 150
const DEFAULT_RECONNECT_MAX_MS = 2000
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3

function clampCols(cols: number | undefined): number {
  if (!cols || !Number.isFinite(cols)) return DEFAULT_COLS
  return Math.max(MIN_COLS, Math.min(MAX_COLS, Math.floor(cols)))
}

function clampRows(rows: number | undefined): number {
  if (!rows || !Number.isFinite(rows)) return DEFAULT_ROWS
  return Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor(rows)))
}

/** Returns true only for engines that stream lossless in-band `OSC 7599` deltas (`pi` or remote `vela`). */
export function supportsOsc7599Stream(
  engine: string | null | undefined,
  machine: string | null,
): boolean {
  const norm = normalizeHerdrEngine(engine)
  if (!norm) return false
  if (norm === 'vela') return machine !== null
  return norm === 'pi'
}

export type HerdrLivePreviewStreamOptions = {
  attach: HerdrClient['attach']
  findTerminal: (address: string) => HerdrTerminal | undefined
  isStopped: () => boolean
  onStructuredDelta: (address: string, delta: HerdrStructuredDelta) => void
  onExhausted?: (address: string, error?: unknown) => void
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  maxConsecutiveFailures?: number
}

type StreamEntry = {
  address: string
  engine: string
  decoder: Osc7599Decoder
  gen: number
  handle: HerdrAttachHandle | null
  attaching: boolean
  remoteClosed: boolean
  reconnectTimer?: ReturnType<typeof setTimeout>
  unackedBytes: number
  consecutiveFailures: number
  receivedData: boolean
}

/**
 * Maintains persistent `observe: true` attach streams for watched `working` remote `vela`
 * and local/remote `pi` terminals, decoding in-band `OSC 7599` frames and acking bytes immediately.
 */
export class HerdrLivePreviewStream {
  private readonly entries = new Map<string, StreamEntry>()
  private disposed = false

  constructor(private readonly opts: HerdrLivePreviewStreamOptions) {}

  get activeCount(): number {
    return this.entries.size
  }

  has(address: string): boolean {
    return this.entries.has(address)
  }

  ensureAttached(address: string, engine: string): boolean {
    if (this.disposed || this.opts.isStopped()) return false
    const terminal = this.opts.findTerminal(address)
    if (
      terminal?.state !== 'live' ||
      !supportsOsc7599Stream(engine, terminal.machine)
    ) {
      this.close(address)
      return false
    }
    const normEngine = normalizeHerdrEngine(engine)!
    const existing = this.entries.get(address)
    if (existing) {
      if (existing.engine === normEngine) {
        if (
          !existing.handle &&
          !existing.attaching &&
          !existing.reconnectTimer
        ) {
          this.openAttach(existing, terminal)
        }
        return true
      }
      this.close(address)
    }

    const entry: StreamEntry = {
      address,
      engine: normEngine,
      decoder: new Osc7599Decoder(),
      gen: 0,
      handle: null,
      attaching: false,
      remoteClosed: false,
      unackedBytes: 0,
      consecutiveFailures: 0,
      receivedData: false,
    }
    this.entries.set(address, entry)
    this.openAttach(entry, terminal)
    return true
  }

  close(address: string, options?: { drain?: boolean }): void {
    const entry = this.entries.get(address)
    if (!entry) return
    if (options?.drain && entry.handle && !entry.remoteClosed) {
      entry.handle.flush?.()
      if (this.entries.get(address) !== entry) return
    }
    this.entries.delete(address)
    this.teardownEntry(entry)
  }

  closeAll(): void {
    for (const address of [...this.entries.keys()]) {
      this.close(address)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.closeAll()
  }

  private get reconnectBaseMs(): number {
    return Math.max(10, this.opts.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS)
  }

  private get reconnectMaxMs(): number {
    return Math.max(
      this.reconnectBaseMs,
      this.opts.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS,
    )
  }

  private get maxConsecutiveFailures(): number {
    return Math.max(
      1,
      this.opts.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES,
    )
  }

  private isCurrent(entry: StreamEntry, gen: number): boolean {
    return (
      !this.disposed &&
      !this.opts.isStopped() &&
      this.entries.get(entry.address) === entry &&
      entry.gen === gen
    )
  }

  private openAttach(entry: StreamEntry, terminal: HerdrTerminal): void {
    if (
      entry.attaching ||
      entry.handle ||
      this.disposed ||
      this.opts.isStopped()
    ) {
      return
    }
    const gen = ++entry.gen
    entry.attaching = true
    entry.remoteClosed = false
    entry.unackedBytes = 0
    entry.receivedData = false

    const attachPromise = this.opts.attach(
      {
        terminal: terminal.address,
        cols: clampCols(terminal.cols),
        rows: clampRows(terminal.rows),
        observe: true,
        history: 0,
        resizeNotifications: false,
      },
      {
        onData: (data) => {
          if (!this.isCurrent(entry, gen)) return
          entry.receivedData = true
          entry.consecutiveFailures = 0
          const rawDeltas = entry.decoder.feed(data)
          const bytes = data.byteLength
          if (bytes > 0 && !entry.remoteClosed) {
            if (entry.handle) {
              entry.handle.ack(bytes)
            } else {
              entry.unackedBytes += bytes
            }
          }
          if (rawDeltas.length > 0) {
            for (const delta of coalesceStructuredDeltas(rawDeltas)) {
              if (!this.isCurrent(entry, gen)) return
              this.opts.onStructuredDelta(entry.address, delta)
            }
          }
        },
        onClose: () => {
          if (!this.isCurrent(entry, gen)) return
          entry.remoteClosed = true
          entry.attaching = false
          const handle = entry.handle
          entry.handle = null
          if (handle) void handle.close().catch(() => {})
          if (!entry.receivedData) {
            entry.consecutiveFailures++
            if (entry.consecutiveFailures >= this.maxConsecutiveFailures) {
              this.close(entry.address)
              this.opts.onExhausted?.(entry.address)
              return
            }
          }
          this.scheduleReconnect(entry, gen, entry.receivedData)
        },
      },
    )

    void attachPromise.then(
      (handle) => {
        if (!this.isCurrent(entry, gen) || entry.remoteClosed) {
          void handle.close().catch(() => {})
          return
        }
        entry.attaching = false
        entry.handle = handle
        if (entry.unackedBytes > 0) {
          handle.ack(entry.unackedBytes)
          entry.unackedBytes = 0
        }
      },
      (error) => {
        if (!this.isCurrent(entry, gen)) return
        entry.attaching = false
        entry.consecutiveFailures++
        if (entry.consecutiveFailures >= this.maxConsecutiveFailures) {
          this.close(entry.address)
          this.opts.onExhausted?.(entry.address, error)
          return
        }
        this.scheduleReconnect(entry, gen, false)
      },
    )
  }

  private scheduleReconnect(
    entry: StreamEntry,
    gen: number,
    cleanClose: boolean,
  ): void {
    if (!this.isCurrent(entry, gen) || entry.reconnectTimer) return
    const attempt = cleanClose ? 0 : Math.min(entry.consecutiveFailures, 4)
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** attempt,
    )
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = undefined
      if (!this.isCurrent(entry, gen)) return
      const terminal = this.opts.findTerminal(entry.address)
      if (
        terminal?.state !== 'live' ||
        !supportsOsc7599Stream(entry.engine, terminal.machine)
      ) {
        this.close(entry.address)
        return
      }
      // Reset OSC decoder so partial frames never leak across reconnects.
      entry.decoder.reset()
      this.openAttach(entry, terminal)
    }, delay)
    entry.reconnectTimer.unref?.()
  }

  private teardownEntry(entry: StreamEntry): void {
    entry.gen++
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer)
      entry.reconnectTimer = undefined
    }
    const handle = entry.handle
    entry.handle = null
    entry.attaching = false
    if (handle) void handle.close().catch(() => {})
  }
}
