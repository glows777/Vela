import { expect, test } from 'bun:test'
import { applyStreamEvent } from '../src/renderer/session/stream-state.ts'
import type { Message } from '../src/shared/bridge.ts'

test('applyStreamEvent handles live thinking, text deltas, committed local step handoff, and stale runId isolation', () => {
  let streams = {}
  let messages: Record<string, Message[]> = {
    s1: [
      {
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        text: 'check tests',
        createdAt: '2026-11-29T10:00:00.000Z',
      },
    ],
  }

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: { type: 'run_started', sessionId: 's1', runId: 'run-1' },
  }))
  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'thinking_delta',
      sessionId: 's1',
      runId: 'run-1',
      delta: 'Checking files...',
    },
  }))
  expect(streams.s1?.thinkingActive).toBe(true)
  expect(streams.s1?.thinking).toBe('Checking files...')

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'text_delta',
      sessionId: 's1',
      runId: 'run-1',
      delta: 'I will run ',
    },
  }))
  expect(streams.s1?.thinkingActive).toBe(false)
  expect(streams.s1?.text).toBe('I will run ')

  // Stale delta from an older run must be ignored.
  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'text_delta',
      sessionId: 's1',
      runId: 'run-old',
      delta: 'stale text',
    },
  }))
  expect(streams.s1?.text).toBe('I will run ')

  // Simulated committed assistant message carrying tool call before tool_started fires.
  messages = {
    s1: [
      ...messages.s1!,
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        text: 'I will run tests.',
        thinking: 'Checking files...',
        tools: [
          {
            id: 'tc-1',
            name: 'bash',
            input: { command: 'bun test' },
            status: 'done',
          },
        ],
        createdAt: '2026-11-29T10:00:02.000Z',
      },
    ],
  }

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'message_committed',
      sessionId: 's1',
      runId: 'run-1',
      messageId: 'a1',
      role: 'assistant',
    },
  }))
  expect(streams.s1?.text).toBe('')
  expect(streams.s1?.thinking).toBe('')

  // Running bash updates the committed ToolCard in place and tracks bash_output_delta tail.
  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    nowMs: 1000,
    event: {
      type: 'tool_started',
      sessionId: 's1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      toolName: 'bash',
      input: { command: 'bun test' },
    },
  }))
  expect(messages.s1?.[1]?.tools?.[0]?.status).toBe('running')

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: {
      type: 'tool_output_delta',
      sessionId: 's1',
      runId: 'run-1',
      toolName: 'bash',
      delta: 'line 1\n',
    },
  }))
  expect(messages.s1?.[1]?.tools?.[0]?.output).toBe('line 1\n')

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    nowMs: 1450,
    event: {
      type: 'tool_finished',
      sessionId: 's1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      toolName: 'bash',
      isError: false,
      output: '1 pass',
    },
  }))
  expect(messages.s1?.[1]?.tools?.[0]).toMatchObject({
    status: 'done',
    isError: false,
    durationMs: 450,
    output: '1 pass',
  })

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'local',
    event: { type: 'run_finished', sessionId: 's1', runId: 'run-1' },
  }))
  expect(streams.s1).toBeUndefined()
})

test('applyStreamEvent supports mid-run attach and keeps Lark live tool cards until run_finished', () => {
  let streams = {}
  let messages: Record<string, Message[]> = {}

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'lark',
    nowMs: 2000,
    event: {
      type: 'tool_started',
      sessionId: 'lark-1',
      runId: 'run-l1',
      toolCallId: 'tc-read',
      toolName: 'read',
      input: { path: 'README.md' },
    },
  }))
  expect(streams['lark-1']?.tools).toHaveLength(1)

  const longOut = 'x'.repeat(20_000)
  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'lark',
    event: {
      type: 'tool_output_delta',
      sessionId: 'lark-1',
      runId: 'run-l1',
      toolCallId: 'tc-read',
      delta: longOut,
    },
  }))
  expect(streams['lark-1']?.tools?.[0]?.output?.length).toBe(16_000)

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'lark',
    nowMs: 2250,
    event: {
      type: 'tool_finished',
      sessionId: 'lark-1',
      runId: 'run-l1',
      toolCallId: 'tc-read',
      toolName: 'read',
      isError: true,
      output: 'ENOENT',
    },
  }))
  expect(streams['lark-1']?.tools?.[0]?.status).toBe('error')
  expect(streams['lark-1']?.tools?.[0]?.durationMs).toBe(250)

  ;({ streams, messages } = applyStreamEvent({
    streams,
    messages,
    channel: 'lark',
    event: { type: 'run_finished', sessionId: 'lark-1', runId: 'run-l1' },
  }))
  expect(streams['lark-1']).toBeUndefined()
})
