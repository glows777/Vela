import { describe, expect, test } from 'bun:test'
import {
  mergeCanonicalDisplayMessages,
  projectCanonicalTurns,
} from '../src/main/herdr/projectors/turn-merge.ts'
import { mergeHerdrAssistantTurns } from '../src/renderer/herdr/herdr-turn-merge.ts'
import type { Message } from '../src/shared/bridge.ts'

describe('host canonical turn-merge projector', () => {
  test('matches renderer merge parity, seals #1074 final answers, and projects step/markdown/image segments', () => {
    const imgRef = { kind: 'message' as const, messageId: 'e-img', part: 0 }
    const messages: Message[] = [
      {
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        text: 'Inspect repo and plot chart',
        createdAt: '2026-12-20T12:00:00.000Z',
      },
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        text: 'Checking git status...',
        thinking: 'First inspect repo',
        tools: [
          {
            id: 't1',
            name: 'run_command',
            input: { CommandLine: 'git status' },
            status: 'pending',
          },
        ],
        blocks: [
          { type: 'thinking', text: 'First inspect repo' },
          { type: 'text', text: 'Checking git status...', commentary: true },
          { type: 'tool', id: 't1' },
        ],
        createdAt: '2026-12-20T12:00:01.000Z',
      },
      {
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        text: 'Here is the chart.',
        tools: [
          {
            id: 't1',
            name: 'run_command',
            output: 'clean',
            status: 'done',
          },
        ],
        blocks: [
          { type: 'tool', id: 't1' },
          { type: 'text', text: 'Here is the chart.' },
        ],
        createdAt: '2026-12-20T12:00:05.000Z',
      },
      {
        id: 'e-img',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        blocks: [
          {
            type: 'image',
            index: 0,
            image: { name: 'chart.png', ref: imgRef },
          },
        ],
        createdAt: '2026-12-20T12:00:06.000Z',
      },
      {
        id: 'a3-followup',
        sessionId: 's1',
        role: 'assistant',
        text: 'Follow-up complete.',
        tools: [
          {
            id: 't2',
            name: 'bash',
            input: { command: 'ls' },
            status: 'done',
          },
        ],
        blocks: [
          { type: 'tool', id: 't2' },
          { type: 'text', text: 'Follow-up complete.' },
        ],
        createdAt: '2026-12-20T12:05:00.000Z',
      },
    ]

    const rendererMerged = mergeHerdrAssistantTurns(messages)
    const canonicalDisplay = mergeCanonicalDisplayMessages(messages)
    expect(canonicalDisplay).toHaveLength(rendererMerged.length)
    expect(canonicalDisplay.map((m) => m.id)).toEqual(
      rendererMerged.map((m) => m.id),
    )
    expect(canonicalDisplay[1]!.mergedMessageIds).toEqual(['a1', 'a2', 'e-img'])
    expect(canonicalDisplay[1]!.tools?.[0]?.status).toBe('done')
    expect(canonicalDisplay[1]!.tools?.[0]?.input).toEqual({
      CommandLine: 'git status',
    })
    expect(canonicalDisplay[2]!.id).toBe('a3-followup')

    const turns = projectCanonicalTurns(messages)
    expect(turns).toHaveLength(3)
    expect(turns[0]!.segments).toEqual([])
    expect(turns[1]!.segments.map((seg) => seg.kind)).toEqual([
      'steps',
      'markdown',
      'image',
    ])
    const stepsSeg = turns[1]!.segments[0]!
    expect(stepsSeg.kind).toBe('steps')
    if (stepsSeg.kind === 'steps') {
      expect(stepsSeg.group.thoughtCount).toBe(2)
      expect(stepsSeg.group.commandCount).toBe(1)
      expect(stepsSeg.group.runningCount).toBe(0)
      expect(stepsSeg.group.summaryLabel).toBe('2 thoughts · 1 command')
    }
    expect(turns[2]!.segments.map((seg) => seg.kind)).toEqual([
      'steps',
      'markdown',
    ])
  })
})
