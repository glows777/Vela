/**
 * Per-sender Herdr PTY attach-stream registry with bounded LRU parked size holds.
 * Kept free of `electron` imports so Desktop IPC, Mobile Bridge, and Bun tests
 * share one identical stream lifecycle manager.
 */

import type {
  HerdrAttachEvent,
  HerdrAttachHandle,
  HerdrAttachInfo,
  HerdrAttachOptions,
} from '../../shared/herdr.ts'
import { validateAttachControlPayload } from '../../shared/protocol/herdr-contract.ts'
import type { HerdrClient } from './client.ts'
import {
  DEFAULT_MAX_PARKED_HOLDS,
  type HerdrHoldSize,
  type HerdrParkedHold,
  ParkedHolds,
  ViewHold,
} from './hold-park.ts'

export type HerdrIpcSender = {
  id: number
  isDestroyed(): boolean
  sendEvent(streamId: string, event: HerdrAttachEvent): void
}

type StreamSink = {
  sender: HerdrIpcSender | null
  streamId: string
  ended: boolean
  parkedHold: HerdrParkedHold | null
}

type AttachEntry = {
  senderId: number
  isMobile: boolean
  terminal: string
  observe: boolean
  handle: HerdrAttachHandle
  sink: StreamSink
  ownHold: HerdrParkedHold
  viewHold: ViewHold | null
}

function createOwnHoldWrapper(
  handle: HerdrAttachHandle,
  sink: StreamSink,
  initialSize: HerdrHoldSize,
): HerdrParkedHold {
  let size: HerdrHoldSize = { ...initialSize }
  const wrapper: HerdrParkedHold = {
    get ended() {
      return sink.ended
    },
    get size() {
      return size
    },
    resize(cols: number, rows: number) {
      if (sink.ended) return
      size = { cols, rows }
      handle.resize(cols, rows)
    },
    close() {
      if (sink.ended) return
      sink.ended = true
      sink.sender = null
      return handle.close()
    },
  }
  return wrapper
}

export class HerdrAttachRegistry {
  private readonly entries = new Map<string, AttachEntry>()
  private readonly parkedHolds: ParkedHolds

  constructor(maxParkedHolds = DEFAULT_MAX_PARKED_HOLDS) {
    this.parkedHolds = new ParkedHolds(maxParkedHolds)
  }

  /** Number of currently parked PTY size holds (excludes active attached streams). */
  get parkedSize(): number {
    return this.parkedHolds.size
  }

  hasParkedHold(address: string): boolean {
    return this.parkedHolds.has(address)
  }

  /** Reports only live attached views — parked holds never count as active viewers. */
  hasActiveAttach(address: string, interactiveOnly = false): boolean {
    for (const entry of this.entries.values()) {
      if (entry.terminal !== address) continue
      if (!interactiveOnly || !entry.observe) return true
    }
    return false
  }

  async open(
    client: HerdrClient,
    sender: HerdrIpcSender,
    streamId: string,
    opts: HerdrAttachOptions,
  ): Promise<HerdrAttachInfo> {
    const key = `${sender.id}:${streamId}`
    if (this.entries.has(key)) {
      throw new Error(`Attach stream ${streamId} is already open`)
    }

    const sink: StreamSink = {
      sender,
      streamId,
      ended: false,
      parkedHold: null,
    }
    let liveHandle: HerdrAttachHandle | null = null

    const handle = await client.attach(opts, {
      onData: (data) => {
        const activeSender = sink.sender
        if (!activeSender) {
          // Replenish CREDIT while parked so herdr-core never stalls or buffers output.
          if (!sink.ended && data.byteLength > 0) {
            liveHandle?.ack(data.byteLength)
          }
          return
        }
        if (!activeSender.isDestroyed()) {
          activeSender.sendEvent(sink.streamId, { type: 'data', data })
        }
      },
      onResize: (cols, rows) => {
        const activeSender = sink.sender
        if (activeSender && !activeSender.isDestroyed()) {
          activeSender.sendEvent(sink.streamId, { type: 'resize', cols, rows })
        }
      },
      onMode: (mode, cols, rows) => {
        const activeSender = sink.sender
        if (activeSender && !activeSender.isDestroyed()) {
          activeSender.sendEvent(sink.streamId, {
            type: 'mode',
            mode,
            cols,
            rows,
          })
        }
      },
      onClose: (reason) => {
        sink.ended = true
        const activeSender = sink.sender
        sink.sender = null
        if (sink.parkedHold) {
          this.parkedHolds.removeIfSame(opts.terminal, sink.parkedHold)
          sink.parkedHold = null
        }
        const existing = this.entries.get(key)
        if (existing && existing.sink === sink) {
          this.entries.delete(key)
          if (
            existing.viewHold &&
            existing.viewHold.current !== existing.ownHold
          ) {
            existing.viewHold.abandon()
          }
        }
        if (activeSender && !activeSender.isDestroyed()) {
          activeSender.sendEvent(sink.streamId, { type: 'closed', reason })
        }
      },
    })
    liveHandle = handle

    if (sender.isDestroyed()) {
      sink.ended = true
      sink.sender = null
      await handle.close()
      throw new Error('Renderer closed before attach completed')
    }

    const observe = opts.observe === true
    const isMobile = sender.id < 0
    const initialCols = opts.cols > 0 ? opts.cols : handle.terminal.cols
    const initialRows = opts.rows > 0 ? opts.rows : handle.terminal.rows
    const ownHold = createOwnHoldWrapper(handle, sink, {
      cols: initialCols,
      rows: initialRows,
    })

    const parkHold = (hold: HerdrParkedHold) => {
      if (hold === ownHold) {
        sink.sender = null
        sink.parkedHold = ownHold
        if (!sink.ended) handle.focus(false)
      }
      this.parkedHolds.park(opts.terminal, hold)
    }

    let viewHold: ViewHold | null = null
    let skipInitialOwnResize = false

    if (!observe) {
      viewHold = new ViewHold((cols, rows) => {
        const taken = this.parkedHolds.take(opts.terminal)
        if (isMobile) {
          if (taken) {
            const before = { ...taken.size }
            taken.resize(cols, rows)
            return { hold: taken, before }
          }
          if (!skipInitialOwnResize) ownHold.resize(cols, rows)
          return { hold: ownHold, before: null }
        }
        if (!skipInitialOwnResize) ownHold.resize(cols, rows)
        if (taken && taken !== ownHold) {
          void Promise.resolve(taken.close()).catch(() => {})
        }
        return { hold: ownHold, before: null }
      }, parkHold)

      if (opts.cols > 0 && opts.rows > 0) {
        if (isMobile) {
          skipInitialOwnResize = true
          viewHold.ask(opts.cols, opts.rows, true)
          skipInitialOwnResize = false
          if (viewHold.current && viewHold.current !== ownHold) {
            handle.resize(0, 0)
          }
        } else {
          const taken = this.parkedHolds.take(opts.terminal)
          if (taken) void Promise.resolve(taken.close()).catch(() => {})
          viewHold.adopt(ownHold, false)
        }
      } else if (!isMobile) {
        const taken = this.parkedHolds.take(opts.terminal)
        if (taken) viewHold.adopt(taken, false)
      }
    }

    this.entries.set(key, {
      senderId: sender.id,
      isMobile,
      terminal: opts.terminal,
      observe,
      handle,
      sink,
      ownHold,
      viewHold,
    })

    return {
      streamId,
      terminal: handle.terminal,
      automaticInput: handle.automaticInput,
      resizeNotifications: handle.resizeNotifications,
      mode: observe ? 'observe' : 'interactive',
    }
  }

  control(senderId: number, payload: unknown): void {
    const control = validateAttachControlPayload(payload)
    if (!control) return
    const entry = this.entries.get(`${senderId}:${control.streamId}`)
    if (!entry) return
    switch (control.type) {
      case 'write':
        entry.handle.write(control.data, control.automatic)
        return
      case 'resize':
        this.handleResizeControl(entry, control.cols, control.rows)
        return
      case 'focus':
        entry.handle.focus(control.focused)
        return
      case 'ack':
        entry.handle.ack(control.bytes)
        return
    }
  }

  private handleResizeControl(
    entry: AttachEntry,
    cols: number,
    rows: number,
  ): void {
    if (entry.observe || !entry.viewHold) {
      entry.handle.resize(cols, rows)
      return
    }
    if (cols === 0 && rows === 0) {
      if (entry.isMobile) {
        const releaseOwn = entry.viewHold.current === entry.ownHold
        entry.viewHold.release(false)
        if (releaseOwn) {
          entry.handle.resize(0, 0)
        }
      } else {
        if (
          entry.viewHold.current &&
          entry.viewHold.current !== entry.ownHold
        ) {
          entry.viewHold.abandon()
        } else {
          entry.viewHold.release(false)
        }
        entry.handle.resize(0, 0)
      }
      return
    }
    if (!entry.isMobile) {
      if (entry.viewHold.current && entry.viewHold.current !== entry.ownHold) {
        entry.ownHold.resize(cols, rows)
        entry.viewHold.abandon()
        entry.viewHold.adopt(entry.ownHold, false)
        return
      }
      entry.viewHold.ask(cols, rows, false)
      return
    }
    entry.viewHold.ask(cols, rows, true)
  }

  private async releaseEntry(
    entry: AttachEntry,
    allowPark: boolean,
  ): Promise<void> {
    entry.sink.sender = null
    if (!allowPark || entry.observe || entry.sink.ended || !entry.viewHold) {
      if (entry.viewHold && entry.viewHold.current !== entry.ownHold) {
        entry.viewHold.abandon()
      }
      entry.sink.ended = true
      await entry.handle.close()
      return
    }

    const activeHold = entry.viewHold.current
    if (entry.isMobile) {
      if (activeHold !== entry.ownHold) {
        entry.sink.ended = true
        await entry.handle.close()
      }
      entry.viewHold.release(true)
      if (!entry.sink.ended) {
        entry.sink.ended = true
        await entry.handle.close()
      }
      return
    }

    if (activeHold === entry.ownHold) {
      entry.viewHold.release(true)
      return
    }
    entry.viewHold.release(true)
    entry.sink.ended = true
    await entry.handle.close()
  }

  async close(senderId: number, streamId: string): Promise<void> {
    const key = `${senderId}:${streamId}`
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    await this.releaseEntry(entry, true)
  }

  closeSender(senderId: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.senderId !== senderId) continue
      this.entries.delete(key)
      void this.releaseEntry(entry, true).catch(() => {})
    }
  }

  /** Evicts and closes any parked hold for `address` (called on terminal exit/removal). */
  evictParked(address: string): void {
    this.parkedHolds.evict(address)
  }

  /** Closes all parked holds (called on `herdr-core` disconnect/reconnect reset). */
  clearParked(): void {
    this.parkedHolds.clear()
  }

  closeAll(): void {
    const all = [...this.entries.values()]
    this.entries.clear()
    for (const entry of all) {
      void this.releaseEntry(entry, false).catch(() => {})
    }
    this.parkedHolds.clear()
  }
}
