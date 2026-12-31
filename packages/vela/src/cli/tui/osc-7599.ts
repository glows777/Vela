/**
 * In-band `OSC 7599` live-stream emitter for the interactive `vela` CLI inside `herdr-core`.
 *
 * Activates ONLY when `HC_TERMINAL_ID` is set in the environment (0 bytes written outside `hc`),
 * splits UTF-8 deltas into `<= 384` raw byte chunks (`<= 512` base64url bytes), and fails open
 * so terminal write errors never disrupt the interactive TUI.
 */

import type { RuntimeEvent, StreamDeltaEvent } from '../../runtime/events.ts'
import {
  encodeOsc7599Frame,
  OSC_7599_MAX_CHUNK_BYTES,
  type Osc7599Op,
  splitUtf8Chunks,
} from '../../shared/osc-7599.ts'

export { OSC_7599_MAX_CHUNK_BYTES, splitUtf8Chunks as splitOsc7599Chunks }

/**
 * Translates active interactive TUI `RuntimeEvent` and `StreamDeltaEvent` streams into
 * bounded in-band `OSC 7599` frames when running inside a `herdr-core` terminal (`HC_TERMINAL_ID`).
 */
export class VelaOsc7599Emitter {
  private seq = 0
  private toolSeq = 0
  private activeSessionId?: string
  private activeRunId?: string
  private readonly openTools = new Map<string, string>()
  private readonly anonymousTools: string[] = []

  constructor(
    private readonly write: (data: string) => void,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  get enabled(): boolean {
    return Boolean(this.env.HC_TERMINAL_ID?.trim())
  }

  handleEvent(event: RuntimeEvent): void {
    if (!this.enabled) return
    if (this.activeSessionId && this.activeSessionId !== event.sessionId) {
      this.closeOpenTools()
      this.activeRunId = undefined
    }
    this.activeSessionId = event.sessionId

    switch (event.type) {
      case 'run_started':
        this.closeOpenTools()
        this.activeRunId = event.runId
        this.emit('s', event.runId)
        break
      case 'tool_started': {
        const rawId = event.toolCallId
        if (rawId) {
          if (this.openTools.has(rawId)) break
          const wireId = `t${++this.toolSeq}`
          this.openTools.set(rawId, wireId)
          this.emit('u', wireId)
        } else {
          const wireId = `t${++this.toolSeq}`
          this.anonymousTools.push(wireId)
          this.emit('u', wireId)
        }
        break
      }
      case 'tool_finished': {
        const rawId = event.toolCallId
        if (rawId) {
          const wireId = this.openTools.get(rawId)
          if (!wireId) break
          this.openTools.delete(rawId)
          this.emit('v', wireId)
        } else {
          const wireId = this.anonymousTools.pop()
          if (!wireId) break
          this.emit('v', wireId)
        }
        break
      }
      case 'run_finished':
        this.closeOpenTools()
        this.activeRunId = undefined
        this.emit('e', event.runId)
        break
      case 'session_reset':
        this.closeOpenTools()
        if (this.activeRunId) {
          this.activeRunId = undefined
          this.emit('e', '')
        }
        break
    }
  }

  handleDelta(delta: StreamDeltaEvent): void {
    if (!this.enabled) return
    if (this.activeSessionId && this.activeSessionId !== delta.sessionId) {
      this.closeOpenTools()
      this.activeRunId = undefined
    }
    this.activeSessionId = delta.sessionId

    if (delta.type === 'thinking_delta') {
      this.emitText('k', delta.delta)
    } else if (delta.type === 'text_delta') {
      this.emitText('t', delta.delta)
    } else if (delta.type === 'commentary_delta') {
      this.emitText('c', delta.delta)
    }
  }

  reset(): void {
    this.closeOpenTools()
    this.activeRunId = undefined
  }

  private closeOpenTools(): void {
    if (this.openTools.size === 0 && this.anonymousTools.length === 0) return
    for (const wireId of this.openTools.values()) {
      this.emit('v', wireId)
    }
    this.openTools.clear()
    while (this.anonymousTools.length > 0) {
      this.emit('v', this.anonymousTools.pop()!)
    }
  }

  private emitText(op: 'k' | 't' | 'c', text: string): void {
    if (!text) return
    for (const chunk of splitUtf8Chunks(text, OSC_7599_MAX_CHUNK_BYTES)) {
      this.emit(op, chunk)
    }
  }

  private emit(op: Osc7599Op, payload: string): void {
    try {
      this.write(encodeOsc7599Frame(op, ++this.seq, payload))
    } catch {
      // Fail-open: never disrupt the interactive TUI if terminal output fails.
    }
  }
}
