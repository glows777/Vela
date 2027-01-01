import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  clipToolPreText,
  MAX_TOOL_PRE_CHARS,
  ToolCard,
  ToolCardDetails,
} from '../src/renderer/components/tool-card.tsx'
import { styles as toolCardStyles } from '../src/renderer/components/tool-card-styles.ts'
import { reconcileTranscriptState } from '../src/renderer/conversation-chrome/renderer-cache.ts'
import {
  createCanonicalDisplayProjectionState,
  projectCanonicalToDisplay,
} from '../src/renderer/herdr/use-herdr-conversation-source.ts'
import type { Message, MessageToolCall } from '../src/shared/bridge.ts'
import type { HerdrTranscriptState } from '../src/shared/herdr.ts'
import type { CanonicalTurn } from '../src/shared/herdr-canonical.ts'

function makeTurn(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  tools?: MessageToolCall[],
): CanonicalTurn<Message> {
  return {
    id,
    message: {
      id,
      sessionId: 't-1',
      role,
      text,
      createdAt: '2026-12-31T00:00:00.000Z',
      ...(tools ? { tools } : {}),
    },
    mergedMessageIds: [id],
    segments: [],
  }
}

describe('projectCanonicalToDisplay & reconcileTranscriptState reference stability', () => {
  test('reuses unchanged turn references with zero JSON.stringify and reflects streaming updates with zero stale UI', () => {
    const projection = createCanonicalDisplayProjectionState()
    const bigToolOutput = 'L'.repeat(500_000)
    const turn1 = makeTurn('u-1', 'user', 'Inspect logs')
    const turn2 = makeTurn('a-1', 'assistant', 'Done reading', [
      {
        id: 'tc-1',
        name: 'bash',
        status: 'done',
        input: { command: 'cat huge.log' },
        output: bigToolOutput,
      },
    ])
    const turn3Streaming = makeTurn('a-2', 'assistant', 'Streaming chunk 1', [
      {
        id: 'tc-2',
        name: 'bash',
        status: 'running',
        input: { command: 'bun test' },
        output: 'running...',
      },
    ])

    let stringifyCalls = 0
    const origStringify = JSON.stringify
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      stringifyCalls += 1
      return origStringify(...args)
    }) as typeof JSON.stringify

    try {
      const first = projectCanonicalToDisplay(
        [turn1, turn2, turn3Streaming],
        projection,
      )
      expect(first).toHaveLength(3)
      const rev1 = projection.entries.get('a-1')?.rev
      const rev2 = projection.entries.get('a-2')?.rev
      expect(rev1).toBeGreaterThan(0)
      expect(rev2).toBeGreaterThan(rev1!)

      // Simulated streaming update: historical turns structurally cloned (like IPC),
      // trailing turn mutates tool status & text.
      const clonedTurn1 = structuredClone(turn1)
      const clonedTurn2 = structuredClone(turn2)
      const updatedTurn3 = makeTurn(
        'a-2',
        'assistant',
        'Streaming chunk 1 + final result',
        [
          {
            id: 'tc-2',
            name: 'bash',
            status: 'done',
            input: { command: 'bun test' },
            output: 'all tests passed',
          },
        ],
      )

      const state1: HerdrTranscriptState<Message> = {
        terminal: 't-1',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 's-1',
          source: 'argv',
        },
        messages: [turn1.message, turn2.message, turn3Streaming.message],
        canonicalTurns: [turn1, turn2, turn3Streaming],
        hasEarlier: false,
        totalLines: 3,
      }
      const state2 = reconcileTranscriptState(state1, {
        ...state1,
        messages: [
          clonedTurn1.message,
          clonedTurn2.message,
          updatedTurn3.message,
        ],
        canonicalTurns: [clonedTurn1, clonedTurn2, updatedTurn3],
      })
      // Unchanged historical CanonicalTurn instances keep exact reference identity!
      expect(state2.canonicalTurns?.[0]).toBe(turn1)
      expect(state2.canonicalTurns?.[1]).toBe(turn2)
      expect(state2.canonicalTurns?.[2]).toBe(updatedTurn3)

      const second = projectCanonicalToDisplay(
        state2.canonicalTurns!,
        projection,
      )
      expect(second[0]).toBe(first[0])
      expect(second[1]).toBe(first[1])
      expect(second[2]).not.toBe(first[2])
      expect(second[2]?.text).toBe('Streaming chunk 1 + final result')
      expect(second[2]?.tools?.[0]?.status).toBe('done')
      expect(second[2]?.tools?.[0]?.output).toBe('all tests passed')

      // Monotonic turn revision stayed stable on unchanged historical turn and incremented on mutated turn.
      expect(projection.entries.get('a-1')?.rev).toBe(rev1)
      expect(projection.entries.get('a-2')?.rev).toBeGreaterThan(rev2!)
      expect(stringifyCalls).toBe(0)
    } finally {
      JSON.stringify = origStringify
    }
  })
})

describe('ToolCard memoization, lazy detail formatting, and header truncation', () => {
  test('ToolCard is wrapped in React.memo and avoids JSON.stringify when collapsed', () => {
    expect((ToolCard as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo'),
    )

    const tool: MessageToolCall = {
      id: 'tool-collapsed-1',
      name: 'mcp__very_long_server_name__extremely_long_tool_method_name_that_should_truncate',
      status: 'done',
      input: {
        command: 'echo hello',
        nested: { payload: 'x'.repeat(20_000) },
      },
      output: 'y'.repeat(60_000),
      durationMs: 420,
    }

    let stringifyCalls = 0
    const origStringify = JSON.stringify
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      stringifyCalls += 1
      return origStringify(...args)
    }) as typeof JSON.stringify
    let html = ''
    try {
      html = renderToStaticMarkup(
        createElement(ToolCard, { tool, sessionId: 's-1' }),
      )
    } finally {
      JSON.stringify = origStringify
    }

    expect(stringifyCalls).toBe(0)
    expect(toolCardStyles.name).toContain('truncate')
    expect(toolCardStyles.name).toContain('min-w-0')
    expect(html).toContain('420ms')
  })

  test('ToolCardDetails caps oversized <pre> input and output with honest truncation cue', () => {
    const hugeOutput = 'O'.repeat(MAX_TOOL_PRE_CHARS + 5_000)
    const hugeInput = 'I'.repeat(MAX_TOOL_PRE_CHARS + 2_500)
    const clipped = clipToolPreText(hugeOutput)
    expect(clipped.truncated).toBe(true)
    expect(clipped.text.length).toBe(MAX_TOOL_PRE_CHARS)
    expect(clipped.total).toBe(hugeOutput.length)

    const html = renderToStaticMarkup(
      createElement(ToolCardDetails, {
        tool: {
          id: 'tool-big-1',
          name: 'bash',
          status: 'done',
          input: hugeInput,
          output: hugeOutput,
        },
        arg: 'run',
        isShell: true,
        isError: false,
        sessionId: 's-1',
      }),
    )
    expect(html).toContain('data-tool-truncated="true"')
    expect(html).toContain('32,000')
    expect(html.length).toBeLessThan(hugeInput.length + hugeOutput.length)
  })
})
