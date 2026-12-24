/**
 * In-band `OSC 7599` live-stream emitter for the interactive `vela` CLI inside `herdr-core`.
 *
 * Activates ONLY when `HC_TERMINAL_ID` is set in the environment (0 bytes written outside `hc`),
 * splits UTF-8 deltas into `<= 384` raw byte chunks (`<= 512` base64url bytes), and fails open
 * so terminal write errors never disrupt the interactive TUI.
 */

import type { RuntimeEvent, StreamDeltaEvent } from '../../runtime/events.ts'

export const OSC_7599_MAX_CHUNK_BYTES = 384
const OSC_7599_MAX_ID_BYTES = 64

type Osc7599Op = 's' | 'k' | 't' | 'c' | 'u' | 'v' | 'e'

const INVALID_ID_CHAR_RE = /[^!-~]/g

function utf8CodePointLength(cp: number): number {
  if (cp <= 0x7f) return 1
  if (cp <= 0x7ff) return 2
  if (cp <= 0xffff) return 3
  return 4
}

/** Splits UTF-8 text into valid chunks of at most `maxBytes` raw bytes without breaking code points. */
export function splitOsc7599Chunks(
  text: string,
  maxBytes = OSC_7599_MAX_CHUNK_BYTES,
): string[] {
  if (!text) return []
  const limit = Math.max(4, Math.floor(maxBytes))
  const chunks: string[] = []
  let start = 0
  let idx = 0
  let chunkBytes = 0

  while (idx < text.length) {
    const cp = text.codePointAt(idx)!
    const step = cp > 0xffff ? 2 : 1
    const cpBytes = utf8CodePointLength(cp)
    if (chunkBytes + cpBytes > limit && idx > start) {
      chunks.push(text.slice(start, idx))
      start = idx
      chunkBytes = 0
    }
    chunkBytes += cpBytes
    idx += step
  }
  if (start < text.length) {
    chunks.push(text.slice(start))
  }
  return chunks
}

function sanitizeControlId(id: string | undefined): string {
  if (!id) return ''
  return id.replace(INVALID_ID_CHAR_RE, '').slice(0, OSC_7599_MAX_ID_BYTES)
}

function formatOsc7599Frame(op: Osc7599Op, seq: number, payload = ''): string {
  const encoded =
    op === 'k' || op === 't' || op === 'c'
      ? Buffer.from(payload, 'utf8').toString('base64url')
      : sanitizeControlId(payload)
  return `\x1b]7599;v1:${op}:${seq}:${encoded}\x07`
}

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
    for (const chunk of splitOsc7599Chunks(text, OSC_7599_MAX_CHUNK_BYTES)) {
      this.emit(op, chunk)
    }
  }

  private emit(op: Osc7599Op, payload: string): void {
    try {
      this.write(formatOsc7599Frame(op, ++this.seq, payload))
    } catch {
      // Fail-open: never disrupt the interactive TUI if terminal output fails.
    }
  }
}
