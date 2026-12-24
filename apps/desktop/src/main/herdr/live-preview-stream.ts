/**
 * Persistent `observe: true` PTY stream controller backed by `@xterm/headless`.
 *
 * Replaces 220ms `readScreen` polling and `pi`'s 320ms open/close attach churn with a
 * single persistent observe-only attach stream per actively watched `working` terminal.
 * Incoming PTY bytes feed an in-memory headless terminal buffer (bounded, zero scrollback),
 * dirty-extracting plain or ANSI SGR-serialized frames at ~50ms cadence ONLY when new bytes
 * arrive (0 RPC round-trips per frame).
 */

import { Terminal } from '@xterm/headless'
import type { HerdrAttachHandle, HerdrTerminal } from '../../shared/herdr.ts'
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
const DEFAULT_EXTRACT_INTERVAL_MS = 50
const DEFAULT_SYNC_HOLD_MAX_MS = 120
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

type CellStyleKey = {
  dim: boolean
  italic: boolean
  fgMode: number
  fgColor: number
  bgMode: number
  bgColor: number
}

const DEFAULT_STYLE: CellStyleKey = {
  dim: false,
  italic: false,
  fgMode: 0,
  fgColor: 0,
  bgMode: 0,
  bgColor: 0,
}

function styleEquals(a: CellStyleKey, b: CellStyleKey): boolean {
  return (
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.fgMode === b.fgMode &&
    a.fgColor === b.fgColor &&
    a.bgMode === b.bgMode &&
    a.bgColor === b.bgColor
  )
}

function encodeSgr(style: CellStyleKey): string {
  if (styleEquals(style, DEFAULT_STYLE)) return '\x1b[0m'
  const codes: number[] = [0]
  if (style.dim) codes.push(2)
  if (style.italic) codes.push(3)
  if (style.fgMode === 1) {
    codes.push(38, 5, style.fgColor & 0xff)
  } else if (style.fgMode === 2) {
    codes.push(
      38,
      2,
      (style.fgColor >> 16) & 0xff,
      (style.fgColor >> 8) & 0xff,
      style.fgColor & 0xff,
    )
  }
  if (style.bgMode === 1) {
    codes.push(48, 5, style.bgColor & 0xff)
  } else if (style.bgMode === 2) {
    codes.push(
      48,
      2,
      (style.bgColor >> 16) & 0xff,
      (style.bgColor >> 8) & 0xff,
      style.bgColor & 0xff,
    )
  }
  return `\x1b[${codes.join(';')}m`
}

/**
 * Bounded in-memory `@xterm/headless` screen buffer with plain and SGR-styled
 * viewport extraction. Zero scrollback keeps memory strictly proportional to `cols * rows`.
 */
export class HeadlessScreenBuffer {
  private readonly term: Terminal
  private disposed = false

  constructor(cols?: number, rows?: number) {
    this.term = new Terminal({
      cols: clampCols(cols),
      rows: clampRows(rows),
      scrollback: 0,
      allowProposedApi: true,
    })
  }

  get cols(): number {
    return this.term.cols
  }

  get rows(): number {
    return this.term.rows
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  write(data: Uint8Array | string, onParsed?: () => void): void {
    if (this.disposed) return
    if (onParsed) {
      this.term.write(data, () => {
        if (!this.disposed) onParsed()
      })
      return
    }
    this.term.write(data)
  }

  flush(onFlushed: () => void): void {
    if (this.disposed) return
    this.term.write('', () => {
      if (!this.disposed) onFlushed()
    })
  }

  resize(cols: number, rows: number): void {
    if (this.disposed) return
    const nextCols = clampCols(cols)
    const nextRows = clampRows(rows)
    if (nextCols !== this.term.cols || nextRows !== this.term.rows) {
      this.term.resize(nextCols, nextRows)
    }
  }

  reset(cols?: number, rows?: number): void {
    if (this.disposed) return
    this.term.reset()
    if (cols !== undefined && rows !== undefined) {
      this.resize(cols, rows)
    }
  }

  isAlternateBuffer(): boolean {
    if (this.disposed) return false
    return this.term.buffer.active.type === 'alternate'
  }

  isSynchronizedOutput(): boolean {
    if (this.disposed) return false
    return this.term.modes.synchronizedOutputMode
  }

  readPlainScreen(): string {
    if (this.disposed) return ''
    const buf = this.term.buffer.active
    const lines: string[] = []
    for (let y = 0; y < this.term.rows; y++) {
      const line = buf.getLine(buf.baseY + y)
      lines.push(line ? line.translateToString(true) : '')
    }
    while (lines.length > 0 && !lines.at(-1)) lines.pop()
    return lines.join('\n')
  }

  /**
   * Serializes the active viewport with compact ANSI SGR escapes (dim, italic, fg, bg)
   * so styled extractors (`pi`, `agy`) inspect row backgrounds and italic thinking directly.
   */
  readStyledScreen(): string {
    if (this.disposed) return ''
    const buf = this.term.buffer.active
    const cell = buf.getNullCell()
    const out: string[] = []

    for (let y = 0; y < this.term.rows; y++) {
      const line = buf.getLine(buf.baseY + y)
      if (!line) {
        out.push('')
        continue
      }
      let lastCol = -1
      for (let x = line.length - 1; x >= 0; x--) {
        line.getCell(x, cell)
        if (!cell.isBgDefault() || cell.getChars() !== '') {
          lastCol = x
          break
        }
      }
      if (lastCol < 0) {
        out.push('')
        continue
      }

      let row = ''
      let curStyle: CellStyleKey = DEFAULT_STYLE
      for (let x = 0; x <= lastCol; x++) {
        line.getCell(x, cell)
        if (cell.getWidth() === 0) continue
        const ch = cell.getChars() || ' '
        const nextStyle: CellStyleKey = {
          dim: cell.isDim() !== 0,
          italic: cell.isItalic() !== 0,
          fgMode: cell.isFgRGB() ? 2 : cell.isFgPalette() ? 1 : 0,
          fgColor: cell.isFgDefault() ? 0 : cell.getFgColor(),
          bgMode: cell.isBgRGB() ? 2 : cell.isBgPalette() ? 1 : 0,
          bgColor: cell.isBgDefault() ? 0 : cell.getBgColor(),
        }
        if (!styleEquals(curStyle, nextStyle)) {
          row += encodeSgr(nextStyle)
          curStyle = nextStyle
        }
        row += ch
      }
      if (!styleEquals(curStyle, DEFAULT_STYLE)) {
        row += '\x1b[0m'
      }
      out.push(row)
    }

    while (out.length > 0 && !out.at(-1)) out.pop()
    return out.join('\n')
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.term.dispose()
  }
}

export type LivePreviewStreamFrame = {
  text: string
  styled: boolean
  isAltBuffer: boolean
}

export type HerdrLivePreviewStreamOptions = {
  attach: HerdrClient['attach']
  findTerminal: (address: string) => HerdrTerminal | undefined
  isStopped: () => boolean
  onFrame: (address: string, frame: LivePreviewStreamFrame) => void
  onStructuredDelta?: (address: string, delta: HerdrStructuredDelta) => void
  onFallback?: (address: string, error?: unknown) => void
  extractIntervalMs?: number
  syncHoldMaxMs?: number
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  maxConsecutiveFailures?: number
  now?: () => number
}

type StreamEntry = {
  address: string
  engine: string
  styled: boolean
  structuredOnly: boolean
  structuredActive: boolean
  decoder: Osc7599Decoder
  gen: number
  buffer: HeadlessScreenBuffer
  handle: HerdrAttachHandle | null
  attaching: boolean
  remoteClosed: boolean
  dirty: boolean
  syncDeferredSince: number | null
  extractTimer?: ReturnType<typeof setTimeout>
  reconnectTimer?: ReturnType<typeof setTimeout>
  unackedBytes: number
  consecutiveFailures: number
  receivedData: boolean
}

/**
 * Maintains persistent `observe: true` attach streams for watched `working` terminals,
 * dirty-extracting screens on incoming PTY output and releasing all handles/buffers on close.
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

  ensureAttached(
    address: string,
    engine: string,
    options?: { structuredOnly?: boolean },
  ): boolean {
    if (this.disposed || this.opts.isStopped()) return false
    const terminal = this.opts.findTerminal(address)
    if (terminal?.state !== 'live') {
      this.close(address)
      return false
    }
    const structuredOnly = Boolean(options?.structuredOnly)
    const existing = this.entries.get(address)
    if (existing) {
      if (existing.engine === engine) {
        const wasStructuredOnly = existing.structuredOnly
        existing.structuredOnly = structuredOnly
        if (
          !existing.handle &&
          !existing.attaching &&
          !existing.reconnectTimer
        ) {
          this.openAttach(existing, terminal)
        } else if (
          wasStructuredOnly &&
          !structuredOnly &&
          !existing.structuredActive &&
          existing.receivedData
        ) {
          this.markDirty(existing, existing.gen)
        } else if (!wasStructuredOnly && structuredOnly) {
          this.clearExtractTimer(existing)
          existing.dirty = false
          existing.syncDeferredSince = null
        }
        return true
      }
      this.close(address)
    }

    const entry: StreamEntry = {
      address,
      engine,
      styled: engine === 'pi' || engine === 'agy',
      structuredOnly,
      structuredActive: false,
      decoder: new Osc7599Decoder(),
      gen: 0,
      buffer: new HeadlessScreenBuffer(terminal.cols, terminal.rows),
      handle: null,
      attaching: false,
      remoteClosed: false,
      dirty: false,
      syncDeferredSince: null,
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

  private get extractIntervalMs(): number {
    return Math.max(
      5,
      this.opts.extractIntervalMs ?? DEFAULT_EXTRACT_INTERVAL_MS,
    )
  }

  private get syncHoldMaxMs(): number {
    return Math.max(20, this.opts.syncHoldMaxMs ?? DEFAULT_SYNC_HOLD_MAX_MS)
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
        resizeNotifications: true,
      },
      {
        onData: (data) => {
          if (!this.isCurrent(entry, gen)) return
          entry.receivedData = true
          entry.consecutiveFailures = 0
          if (this.opts.onStructuredDelta) {
            const rawDeltas = entry.decoder.feed(data)
            if (rawDeltas.length > 0) {
              if (!entry.structuredActive) {
                entry.structuredActive = true
                this.clearExtractTimer(entry)
                entry.dirty = false
                entry.syncDeferredSince = null
              }
              for (const delta of coalesceStructuredDeltas(rawDeltas)) {
                if (!this.isCurrent(entry, gen)) return
                this.opts.onStructuredDelta(entry.address, delta)
              }
              if (!this.isCurrent(entry, gen)) return
            }
          }
          const bytes = data.byteLength
          entry.buffer.write(data, () => {
            if (!this.isCurrent(entry, gen) || entry.remoteClosed) return
            if (entry.handle) {
              entry.handle.ack(bytes)
            } else {
              entry.unackedBytes += bytes
            }
            if (!entry.structuredActive && !entry.structuredOnly) {
              this.markDirty(entry, gen)
            }
          })
        },
        onResize: (cols, rows) => {
          if (!this.isCurrent(entry, gen)) return
          entry.buffer.resize(cols, rows)
          if (!entry.structuredActive && !entry.structuredOnly) {
            this.markDirty(entry, gen)
          }
        },
        onMode: (_mode, cols, rows) => {
          if (!this.isCurrent(entry, gen)) return
          if (cols && rows) {
            entry.buffer.resize(cols, rows)
            if (!entry.structuredActive && !entry.structuredOnly) {
              this.markDirty(entry, gen)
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
          if (entry.receivedData) {
            if (!entry.structuredActive && !entry.structuredOnly) {
              entry.buffer.flush(() => {
                if (
                  this.isCurrent(entry, gen) &&
                  !entry.structuredActive &&
                  !entry.structuredOnly
                ) {
                  this.clearExtractTimer(entry)
                  entry.dirty = false
                  entry.syncDeferredSince = null
                  this.emitFrame(entry)
                }
              })
            }
          } else {
            entry.consecutiveFailures++
            if (entry.consecutiveFailures >= this.maxConsecutiveFailures) {
              this.close(entry.address)
              this.opts.onFallback?.(entry.address)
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
        entry.buffer.resize(handle.terminal.cols, handle.terminal.rows)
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
          this.opts.onFallback?.(entry.address, error)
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
      if (terminal?.state !== 'live') {
        this.close(entry.address)
        return
      }
      // Reset buffer and OSC decoder so stale cells or partial frames never leak across reconnects.
      entry.buffer.reset(terminal.cols, terminal.rows)
      entry.decoder.reset()
      this.openAttach(entry, terminal)
    }, delay)
    entry.reconnectTimer.unref?.()
  }

  private markDirty(entry: StreamEntry, gen: number): void {
    entry.dirty = true
    if (entry.extractTimer) return
    entry.extractTimer = setTimeout(() => {
      entry.extractTimer = undefined
      this.flushDirty(entry, gen)
    }, this.extractIntervalMs)
    entry.extractTimer.unref?.()
  }

  private flushDirty(entry: StreamEntry, gen: number): void {
    if (!this.isCurrent(entry, gen) || !entry.dirty) return
    const now = (this.opts.now ?? Date.now)()
    if (entry.buffer.isSynchronizedOutput()) {
      entry.syncDeferredSince ??= now
      if (now - entry.syncDeferredSince < this.syncHoldMaxMs) {
        entry.extractTimer = setTimeout(
          () => {
            entry.extractTimer = undefined
            this.flushDirty(entry, gen)
          },
          Math.min(20, this.extractIntervalMs),
        )
        entry.extractTimer.unref?.()
        return
      }
    }
    entry.dirty = false
    entry.syncDeferredSince = null
    this.emitFrame(entry)
  }

  private emitFrame(entry: StreamEntry): void {
    const text = entry.styled
      ? entry.buffer.readStyledScreen()
      : entry.buffer.readPlainScreen()
    this.opts.onFrame(entry.address, {
      text,
      styled: entry.styled,
      isAltBuffer: entry.buffer.isAlternateBuffer(),
    })
  }

  private clearExtractTimer(entry: StreamEntry): void {
    if (entry.extractTimer) {
      clearTimeout(entry.extractTimer)
      entry.extractTimer = undefined
    }
  }

  private teardownEntry(entry: StreamEntry): void {
    entry.gen++
    this.clearExtractTimer(entry)
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer)
      entry.reconnectTimer = undefined
    }
    const handle = entry.handle
    entry.handle = null
    entry.attaching = false
    entry.buffer.dispose()
    if (handle) void handle.close().catch(() => {})
  }
}
