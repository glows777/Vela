/**
 * Per-sender Herdr PTY attach-stream registry.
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

export type HerdrIpcSender = {
  id: number
  isDestroyed(): boolean
  sendEvent(streamId: string, event: HerdrAttachEvent): void
}

type AttachEntry = {
  senderId: number
  terminal: string
  observe: boolean
  handle: HerdrAttachHandle
}

export class HerdrAttachRegistry {
  private readonly entries = new Map<string, AttachEntry>()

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
    const handle = await client.attach(opts, {
      onData: (data) => {
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'data', data })
        }
      },
      onResize: (cols, rows) => {
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'resize', cols, rows })
        }
      },
      onMode: (mode, cols, rows) => {
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'mode', mode, cols, rows })
        }
      },
      onClose: (reason) => {
        this.entries.delete(key)
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'closed', reason })
        }
      },
    })
    if (sender.isDestroyed()) {
      await handle.close()
      throw new Error('Renderer closed before attach completed')
    }
    this.entries.set(key, {
      senderId: sender.id,
      terminal: opts.terminal,
      observe: opts.observe === true,
      handle,
    })
    return {
      streamId,
      terminal: handle.terminal,
      automaticInput: handle.automaticInput,
      resizeNotifications: handle.resizeNotifications,
      mode: opts.observe ? 'observe' : 'interactive',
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
        entry.handle.resize(control.cols, control.rows)
        return
      case 'focus':
        entry.handle.focus(control.focused)
        return
      case 'ack':
        entry.handle.ack(control.bytes)
        return
    }
  }

  async close(senderId: number, streamId: string): Promise<void> {
    const key = `${senderId}:${streamId}`
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    await entry.handle.close()
  }

  closeSender(senderId: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.senderId !== senderId) continue
      this.entries.delete(key)
      void entry.handle.close().catch(() => {})
    }
  }

  closeAll(): void {
    const all = [...this.entries.values()]
    this.entries.clear()
    for (const entry of all) {
      void entry.handle.close().catch(() => {})
    }
  }
}
