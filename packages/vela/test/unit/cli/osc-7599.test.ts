import { describe, expect, test } from 'bun:test'
import {
  OSC_7599_MAX_CHUNK_BYTES,
  splitOsc7599Chunks,
  VelaOsc7599Emitter,
} from '../../../src/cli/tui/osc-7599.ts'
import type {
  RuntimeEvent,
  StreamDeltaEvent,
} from '../../../src/runtime/events.ts'

function decodeFrames(
  raw: string,
): { op: string; seq: number; payload: string }[] {
  const frames: { op: string; seq: number; payload: string }[] = []
  const prefix = '\x1b]7599;v1:'
  let pos = 0
  while (pos < raw.length) {
    const start = raw.indexOf(prefix, pos)
    if (start < 0) break
    const end = raw.indexOf('\x07', start + prefix.length)
    if (end < 0) break
    const body = raw.slice(start + prefix.length, end)
    const c1 = body.indexOf(':')
    const c2 = body.indexOf(':', c1 + 1)
    if (c1 > 0 && c2 > c1) {
      const op = body.slice(0, c1)
      const seq = Number(body.slice(c1 + 1, c2))
      const rawPayload = body.slice(c2 + 1)
      const payload =
        op === 'k' || op === 't' || op === 'c'
          ? Buffer.from(rawPayload, 'base64url').toString('utf8')
          : rawPayload
      frames.push({ op, seq, payload })
    }
    pos = end + 1
  }
  return frames
}

describe('VelaOsc7599Emitter', () => {
  test('emits zero bytes when HC_TERMINAL_ID is unset or whitespace', () => {
    const writes: string[] = []
    const emitterUnset = new VelaOsc7599Emitter((s) => writes.push(s), {})
    const emitterBlank = new VelaOsc7599Emitter((s) => writes.push(s), {
      HC_TERMINAL_ID: '   ',
    })
    expect(emitterUnset.enabled).toBe(false)
    expect(emitterBlank.enabled).toBe(false)

    const start = {
      type: 'run_started',
      sessionId: 's1',
      runId: 'r1',
      trigger: 'user',
      seq: 1,
      projectId: null,
      timestamp: '2026-12-24T00:00:00Z',
    } as RuntimeEvent
    const delta = {
      type: 'text_delta',
      sessionId: 's1',
      runId: 'r1',
      contentIndex: 0,
      delta: 'hello outside hc',
      seq: 1,
    } as StreamDeltaEvent

    emitterUnset.handleEvent(start)
    emitterUnset.handleDelta(delta)
    emitterBlank.handleEvent(start)
    emitterBlank.handleDelta(delta)
    expect(writes).toEqual([])
  })

  test('emits chunked <= 384 B UTF-8 OSC 7599 frames inside hc and balances open tools on run_finished', () => {
    const writes: string[] = []
    const emitter = new VelaOsc7599Emitter((s) => writes.push(s), {
      HC_TERMINAL_ID: 't7',
    })
    expect(emitter.enabled).toBe(true)

    const longText = `${'你好世界🚀'.repeat(80)} end`
    const chunks = splitOsc7599Chunks(longText)
    expect(chunks.length).toBeGreaterThan(2)
    for (const c of chunks) {
      expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(
        OSC_7599_MAX_CHUNK_BYTES,
      )
    }

    emitter.handleEvent({
      type: 'run_started',
      sessionId: 's1',
      runId: 'run-1',
      trigger: 'user',
      seq: 1,
      projectId: null,
      timestamp: '2026-12-24T00:00:00Z',
    })
    emitter.handleDelta({
      type: 'thinking_delta',
      sessionId: 's1',
      runId: 'run-1',
      contentIndex: 0,
      delta: 'Reasoning step',
      seq: 1,
    })
    emitter.handleDelta({
      type: 'text_delta',
      sessionId: 's1',
      runId: 'run-1',
      contentIndex: 1,
      delta: longText,
      seq: 2,
    })
    emitter.handleEvent({
      type: 'tool_started',
      sessionId: 's1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      toolName: 'bash',
      input: { command: 'ls' },
      seq: 2,
      projectId: null,
      timestamp: '2026-12-24T00:00:01Z',
    })
    emitter.handleEvent({
      type: 'tool_finished',
      sessionId: 's1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      toolName: 'bash',
      isError: false,
      seq: 3,
      projectId: null,
      timestamp: '2026-12-24T00:00:02Z',
    })
    // Open a second tool that is interrupted before tool_finished arrives:
    emitter.handleEvent({
      type: 'tool_started',
      sessionId: 's1',
      runId: 'run-1',
      toolCallId: 'tc-aborted',
      toolName: 'bash',
      input: { command: 'sleep 99' },
      seq: 4,
      projectId: null,
      timestamp: '2026-12-24T00:00:03Z',
    })
    emitter.handleEvent({
      type: 'run_finished',
      sessionId: 's1',
      runId: 'run-1',
      status: 'interrupted',
      seq: 5,
      projectId: null,
      timestamp: '2026-12-24T00:00:04Z',
    })

    const decoded = decodeFrames(writes.join(''))
    expect(decoded[0]).toEqual({ op: 's', seq: 1, payload: 'run-1' })
    expect(decoded[1]).toEqual({ op: 'k', seq: 2, payload: 'Reasoning step' })
    const joinedText = decoded
      .filter((f) => f.op === 't')
      .map((f) => f.payload)
      .join('')
    expect(joinedText).toBe(longText)
    // Verify strictly monotonic seq across all frames:
    for (let i = 1; i < decoded.length; i++) {
      expect(decoded[i]!.seq).toBe(decoded[i - 1]!.seq + 1)
    }
    // Verify aborted tool was closed before turn_end (`e`):
    const tailOps = decoded.slice(-5).map((f) => `${f.op}:${f.payload}`)
    expect(tailOps).toEqual([
      'u:tc-1',
      'v:tc-1',
      'u:tc-aborted',
      'v:tc-aborted',
      'e:run-1',
    ])
  })

  test('fails open when terminal writer throws', () => {
    const emitter = new VelaOsc7599Emitter(
      () => {
        throw new Error('EPIPE')
      },
      { HC_TERMINAL_ID: 't9' },
    )
    expect(() =>
      emitter.handleDelta({
        type: 'text_delta',
        sessionId: 's1',
        runId: 'r1',
        contentIndex: 0,
        delta: 'safe',
        seq: 1,
      }),
    ).not.toThrow()
  })
})
