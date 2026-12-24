import { describe, expect, test } from 'bun:test'
import type { ProgramStatus, TuiAltScreen } from '@earendil-works/pi-tui'
import type { VelaEditor } from '../../../src/cli/tui/editor.ts'
import type { InteractiveEventHost } from '../../../src/cli/tui/event-bridge.ts'
import {
  OSC_7599_MAX_CHUNK_BYTES,
  splitOsc7599Chunks,
  VelaOsc7599Emitter,
} from '../../../src/cli/tui/osc-7599.ts'
import { TerminalProgramStatus } from '../../../src/cli/tui/program-status.ts'
import { connectInteractiveView } from '../../../src/cli/tui/reconnect.ts'
import type {
  RuntimeEvent,
  StreamDeltaEvent,
} from '../../../src/runtime/events.ts'
import type { VelaRuntime } from '../../../src/runtime-sdk-types.ts'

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
    // Verify aborted tool was closed before turn_end (`e`) with compact unique wire IDs:
    const tailOps = decoded.slice(-5).map((f) => `${f.op}:${f.payload}`)
    expect(tailOps).toEqual(['u:t1', 'v:t1', 'u:t2', 'v:t2', 'e:run-1'])
  })

  test('assigns distinct wire IDs to parallel tools sharing a 64-byte prefix and closes empty tool IDs on run_finished', () => {
    const writes: string[] = []
    const emitter = new VelaOsc7599Emitter((s) => writes.push(s), {
      HC_TERMINAL_ID: 't8',
    })
    const sharedPrefix = 'toolu_'.padEnd(70, 'x')
    const idA = `${sharedPrefix}_A`
    const idB = `${sharedPrefix}_B`

    emitter.handleEvent({
      type: 'run_started',
      sessionId: 's1',
      runId: 'run-collision',
      trigger: 'user',
      seq: 1,
      projectId: null,
      timestamp: '2026-12-24T00:00:00Z',
    })
    emitter.handleEvent({
      type: 'tool_started',
      sessionId: 's1',
      runId: 'run-collision',
      toolCallId: idA,
      toolName: 'bash',
      input: {},
      seq: 2,
      projectId: null,
      timestamp: '2026-12-24T00:00:01Z',
    })
    emitter.handleEvent({
      type: 'tool_started',
      sessionId: 's1',
      runId: 'run-collision',
      toolCallId: idB,
      toolName: 'bash',
      input: {},
      seq: 3,
      projectId: null,
      timestamp: '2026-12-24T00:00:02Z',
    })
    emitter.handleEvent({
      type: 'tool_started',
      sessionId: 's1',
      runId: 'run-collision',
      toolCallId: '',
      toolName: 'bash',
      input: {},
      seq: 4,
      projectId: null,
      timestamp: '2026-12-24T00:00:03Z',
    })
    emitter.handleEvent({
      type: 'tool_finished',
      sessionId: 's1',
      runId: 'run-collision',
      toolCallId: idA,
      toolName: 'bash',
      isError: false,
      seq: 5,
      projectId: null,
      timestamp: '2026-12-24T00:00:04Z',
    })
    emitter.handleEvent({
      type: 'run_finished',
      sessionId: 's1',
      runId: 'run-collision',
      status: 'completed',
      seq: 6,
      projectId: null,
      timestamp: '2026-12-24T00:00:05Z',
    })

    const ops = decodeFrames(writes.join('')).map((f) => `${f.op}:${f.payload}`)
    expect(ops).toEqual([
      's:run-collision',
      'u:t1',
      'u:t2',
      'u:t3',
      'v:t1',
      'v:t2',
      'v:t3',
      'e:run-collision',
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

  test('connectInteractiveView emits OSC 7599 e before OSC 7501 done/idle on run_finished and session_reset', async () => {
    const prevHcId = process.env.HC_TERMINAL_ID
    process.env.HC_TERMINAL_ID = 't-order'
    const timeline: string[] = []
    let onEvent: ((e: RuntimeEvent) => void) | undefined
    let onDelta: ((d: StreamDeltaEvent) => void) | undefined

    const runtime = {
      events: {
        subscribe(cb: (e: RuntimeEvent) => void) {
          onEvent = cb
          return () => {
            onEvent = undefined
          }
        },
        subscribeDeltas(cb: (d: StreamDeltaEvent) => void) {
          onDelta = cb
          return () => {
            onDelta = undefined
          }
        },
      },
      sessions: {
        status: async () => ({
          pendingApprovals: 0,
          activeRunId: undefined,
          session: { state: 'idle' },
        }),
      },
    } as unknown as VelaRuntime

    const programStatus = new TerminalProgramStatus(
      {
        terminal: {
          setProgramStatus(status: ProgramStatus) {
            timeline.push(`osc7501:${status.state}`)
          },
        },
      } as unknown as TuiAltScreen,
      runtime,
    )
    programStatus.start()
    programStatus.showSession('s-ord')
    await Bun.sleep(0)
    timeline.length = 0

    const host = {
      log: {
        appendThinking() {},
        appendText() {},
        nextMessage() {},
        endTurn() {},
        stopTools() {},
        addNotice() {},
        clear() {},
        recoverAssistant() {},
        startTool() {},
        finishTool() {},
        renderMessage() {},
        addBash() {
          return { setResult() {} }
        },
      },
      statusLine: { start() {}, stop() {}, set() {} },
      requestRender() {},
      addNotice() {},
      setShownError() {},
      movePendingBash() {},
      onRunFinished() {},
    } as unknown as InteractiveEventHost

    const editor = {
      pauseSubmission() {},
      getText: () => '',
      setText() {},
      addToHistory() {},
    } as unknown as VelaEditor

    const conn = connectInteractiveView({
      runtime,
      host,
      editor,
      programStatus,
      writeTerminal: (data) => {
        for (const f of decodeFrames(data)) {
          timeline.push(`osc7599:${f.op}:${f.payload}`)
        }
      },
      bashListeners: new Map(),
      session: () => undefined,
      resetDialogs() {},
      setWaitingRun() {},
      refreshView() {},
    })

    try {
      const activate = await conn.prepareSession('s-ord')
      activate()
      conn.subscribe()

      onEvent?.({
        type: 'run_started',
        sessionId: 's-ord',
        runId: 'run-1',
        trigger: 'user',
        seq: 1,
        projectId: null,
        timestamp: '2026-12-24T00:00:00Z',
      })
      onDelta?.({
        type: 'text_delta',
        sessionId: 's-ord',
        runId: 'run-1',
        contentIndex: 0,
        delta: 'hello',
        seq: 1,
      })
      onEvent?.({
        type: 'run_finished',
        sessionId: 's-ord',
        runId: 'run-1',
        status: 'completed',
        seq: 2,
        projectId: null,
        timestamp: '2026-12-24T00:00:01Z',
      })
      onEvent?.({
        type: 'run_started',
        sessionId: 's-ord',
        runId: 'run-2',
        trigger: 'user',
        seq: 3,
        projectId: null,
        timestamp: '2026-12-24T00:00:02Z',
      })
      onEvent?.({
        type: 'session_reset',
        sessionId: 's-ord',
        seq: 4,
        projectId: null,
        timestamp: '2026-12-24T00:00:03Z',
      })

      expect(timeline).toEqual([
        'osc7501:working',
        'osc7599:s:run-1',
        'osc7599:t:hello',
        'osc7599:e:run-1',
        'osc7501:done',
        'osc7501:working',
        'osc7599:s:run-2',
        'osc7599:e:',
        'osc7501:idle',
      ])
    } finally {
      conn.stop()
      programStatus.stop()
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID
      else process.env.HC_TERMINAL_ID = prevHcId
    }
  })
})
