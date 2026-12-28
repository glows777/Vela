import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseAgyTranscript } from '../src/main/herdr/parsers/agy.ts'
import { parseClaudeTranscript } from '../src/main/herdr/parsers/claude.ts'
import { parseCodexTranscript } from '../src/main/herdr/parsers/codex.ts'
import { toIndexedLines } from '../src/main/herdr/parsers/index.ts'
import { parsePiTranscript } from '../src/main/herdr/parsers/pi.ts'
import {
  findReadingRow,
  serializeReadingIds,
} from '../src/renderer/components/conversation.tsx'
import {
  collectProcessStepMetrics,
  extractRawToolArg,
  normalizeToolDisplay,
  splitCompletedBlocks,
  summarizeToolGroup,
} from '../src/renderer/components/tool-summary.ts'
import { HerdrTranscriptBody } from '../src/renderer/herdr/herdr-transcript.tsx'
import { mergeHerdrAssistantTurns } from '../src/renderer/herdr/herdr-turn-merge.ts'
import type { Message } from '../src/shared/bridge.ts'
import type {
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'

function makeTerminal(engine: 'agy' | 'pi'): HerdrTerminal {
  return {
    address: `t-${engine}`,
    machine: null,
    engine,
    name: null,
    title: `${engine} session`,
    labels: {},
    argv: [engine],
    cwd: '/repo',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1234,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'done', app: engine },
    status_ms: 1_700_000_000_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${engine}`,
  }
}

describe('mergeHerdrAssistantTurns', () => {
  test('collapses a multi-step agy turn into one DisplayMessage with commentary marked on earlier steps', () => {
    const messages: Message[] = [
      {
        id: 'agy:s1:L1',
        sessionId: 's1',
        role: 'user',
        text: 'Inspect repo state',
        createdAt: '2026-12-18T09:20:00.000Z',
      },
      {
        id: 'agy:s1:L2',
        sessionId: 's1',
        role: 'assistant',
        text: 'Let me read the file first.',
        thinking: 'Checking a.ts',
        tools: [
          {
            id: 'call-1',
            name: 'read_file',
            input: { Path: '/repo/a.ts' },
            output: 'export const a = 1',
            status: 'done',
          },
        ],
        blocks: [
          { type: 'thinking', text: 'Checking a.ts' },
          {
            type: 'text',
            text: 'Let me read the file first.',
            commentary: true,
          },
          { type: 'tool', id: 'call-1' },
        ],
        createdAt: '2026-12-18T09:20:02.000Z',
      },
      {
        id: 'agy:s1:L4',
        sessionId: 's1',
        role: 'assistant',
        text: 'Running git status now.',
        thinking: 'Verify working tree',
        tools: [
          {
            id: 'call-2',
            name: 'run_command',
            input: { CommandLine: 'git status' },
            output: 'nothing to commit',
            status: 'done',
          },
        ],
        blocks: [
          { type: 'thinking', text: 'Verify working tree' },
          { type: 'text', text: 'Running git status now.' },
          { type: 'tool', id: 'call-2' },
        ],
        createdAt: '2026-12-18T09:20:10.000Z',
      },
      {
        id: 'agy:s1:L6',
        sessionId: 's1',
        role: 'assistant',
        text: 'The repo is clean.',
        blocks: [{ type: 'text', text: 'The repo is clean.' }],
        createdAt: '2026-12-18T09:20:17.000Z',
      },
    ]

    const merged = mergeHerdrAssistantTurns(messages)
    expect(merged).toHaveLength(2)
    expect(merged[0]).toBe(messages[0])

    const turn = merged[1]!
    expect(turn.id).toBe('agy:s1:L2')
    expect(turn.createdAt).toBe('2026-12-18T09:20:02.000Z')
    expect(turn.text).toBe('The repo is clean.')
    expect(turn.thinking).toBe('Checking a.ts\n\nVerify working tree')
    expect(turn.durationMs).toBe(15_000)
    expect(turn.mergedMessageIds).toEqual([
      'agy:s1:L2',
      'agy:s1:L4',
      'agy:s1:L6',
    ])
    expect(turn.tools?.map((t) => t.id)).toEqual(['call-1', 'call-2'])
    expect(turn.blocks).toEqual([
      { type: 'thinking', text: 'Checking a.ts' },
      { type: 'text', text: 'Let me read the file first.', commentary: true },
      { type: 'tool', id: 'call-1' },
      { type: 'thinking', text: 'Verify working tree' },
      { type: 'text', text: 'Running git status now.', commentary: true },
      { type: 'tool', id: 'call-2' },
      { type: 'text', text: 'The repo is clean.' },
    ])
  })

  test('breaks turns on user and system messages and leaves single assistant messages untouched', () => {
    const u1: Message = {
      id: 'u1',
      sessionId: 's1',
      role: 'user',
      text: 'First prompt',
      createdAt: '2026-12-18T18:26:00.000Z',
    }
    const single: Message = {
      id: 'a-single',
      sessionId: 's1',
      role: 'assistant',
      text: 'Quick reply.',
      createdAt: '2026-12-18T18:26:02.000Z',
    }
    const sys: Message = {
      id: 'sys-compact',
      sessionId: 's1',
      role: 'system',
      text: '[Compacted earlier context]',
      createdAt: '2026-12-18T18:27:00.000Z',
    }
    const a1: Message = {
      id: 'pi:s1:e1',
      sessionId: 's1',
      role: 'assistant',
      text: 'Checking files.',
      tools: [
        { id: 'tc-1', name: 'read', input: { path: 'a.ts' }, status: 'done' },
      ],
      createdAt: '2026-12-18T18:28:00.000Z',
    }
    const a2: Message = {
      id: 'pi:s1:e2',
      sessionId: 's1',
      role: 'assistant',
      text: 'All set.',
      createdAt: '2026-12-18T18:28:05.000Z',
    }
    const u2: Message = {
      id: 'u2',
      sessionId: 's1',
      role: 'user',
      text: 'Second prompt',
      createdAt: '2026-12-18T18:29:00.000Z',
    }
    const a3: Message = {
      id: 'pi:s1:e3',
      sessionId: 's1',
      role: 'assistant',
      text: 'Final single.',
      createdAt: '2026-12-18T18:29:03.000Z',
    }

    const merged = mergeHerdrAssistantTurns([u1, single, sys, a1, a2, u2, a3])
    expect(merged).toHaveLength(6)
    expect(merged[0]).toBe(u1)
    expect(merged[1]).toBe(single)
    expect(merged[1]!.mergedMessageIds).toBeUndefined()
    expect(merged[2]).toBe(sys)
    expect(merged[3]!.id).toBe('pi:s1:e1')
    expect(merged[3]!.mergedMessageIds).toEqual(['pi:s1:e1', 'pi:s1:e2'])
    expect(merged[3]!.blocks).toEqual([
      { type: 'text', text: 'Checking files.', commentary: true },
      { type: 'tool', id: 'tc-1' },
      { type: 'text', text: 'All set.' },
    ])
    expect(merged[4]).toBe(u2)
    expect(merged[5]).toBe(a3)
    expect(merged[5]!.mergedMessageIds).toBeUndefined()
  })

  test('deduplicates repeated tool IDs across merged steps and keeps last non-empty text on tool-only tails', () => {
    const step1: Message = {
      id: 'a1',
      sessionId: 's1',
      role: 'assistant',
      text: 'Starting inspection.',
      tools: [
        {
          id: 'dup-1',
          name: 'read_file',
          input: { Path: '/repo/a.ts' },
          status: 'pending',
        },
      ],
      blocks: [
        { type: 'text', text: 'Starting inspection.' },
        { type: 'tool', id: 'dup-1' },
      ],
      createdAt: '2026-12-18T09:20:00.000Z',
    }
    const step2: Message = {
      id: 'a2',
      sessionId: 's1',
      role: 'assistant',
      text: '',
      tools: [
        {
          id: 'dup-1',
          name: 'read_file',
          input: { Path: '/repo/a.ts' },
          output: 'ok',
          status: 'done',
        },
        {
          id: 'call-2',
          name: 'run_command',
          input: { CommandLine: 'git status' },
          status: 'pending',
        },
      ],
      blocks: [
        { type: 'tool', id: 'dup-1' },
        { type: 'tool', id: 'call-2' },
      ],
      createdAt: '2026-12-18T09:20:04.000Z',
    }

    const [merged] = mergeHerdrAssistantTurns([step1, step2])
    expect(merged?.id).toBe('a1')
    expect(merged?.text).toBe('Starting inspection.')
    expect(merged?.tools).toHaveLength(2)
    expect(merged?.tools?.[0]?.status).toBe('done')
    expect(merged?.tools?.[1]?.id).toBe('call-2')
    expect(merged?.blocks).toEqual([
      { type: 'text', text: 'Starting inspection.', commentary: true },
      { type: 'tool', id: 'dup-1' },
      { type: 'tool', id: 'call-2' },
    ])
  })

  test('keeps final visible text non-commentary when followed by a trailing image step', () => {
    const imgRef = { kind: 'message' as const, messageId: 'a3', part: 0 }
    const messages: Message[] = [
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        tools: [
          {
            id: 't1',
            name: 'run_command',
            input: { CommandLine: 'plot.py' },
            status: 'done',
          },
        ],
        blocks: [{ type: 'tool', id: 't1' }],
        createdAt: '2026-12-18T09:20:00.000Z',
      },
      {
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        text: 'Here is the chart.',
        blocks: [{ type: 'text', text: 'Here is the chart.' }],
        createdAt: '2026-12-18T09:20:03.000Z',
      },
      {
        id: 'a3',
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
        createdAt: '2026-12-18T09:20:04.000Z',
      },
    ]

    const [merged] = mergeHerdrAssistantTurns(messages)
    expect(merged?.blocks).toEqual([
      { type: 'tool', id: 't1' },
      { type: 'text', text: 'Here is the chart.' },
      { type: 'image', index: 0, image: { name: 'chart.png', ref: imgRef } },
    ])
    const split = splitCompletedBlocks(merged!.blocks!)
    expect(split.shouldRollup).toBe(true)
    expect(split.processBlocks).toEqual([{ type: 'tool', id: 't1' }])
    expect(split.answerBlocks).toEqual([
      { type: 'text', text: 'Here is the chart.' },
      { type: 'image', index: 0, image: { name: 'chart.png', ref: imgRef } },
    ])
  })

  test('keeps final answer non-commentary when trailing step only repeats a duplicate tool and preserves blockless tool-before-text order', () => {
    const messages: Message[] = [
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        tools: [
          {
            id: 't1',
            name: 'read_file',
            input: { Path: '/repo/a.ts' },
            status: 'pending',
          },
        ],
        blocks: [{ type: 'tool', id: 't1' }],
        createdAt: '2026-12-18T09:20:00.000Z',
      },
      {
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        text: 'All done.',
        createdAt: '2026-12-18T09:20:02.000Z',
      },
      {
        id: 'a3',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        tools: [
          {
            id: 't1',
            name: 'read_file',
            output: 'contents',
            status: 'done',
          },
        ],
        blocks: [{ type: 'tool', id: 't1' }],
        createdAt: '2026-12-18T09:20:03.000Z',
      },
    ]

    const [merged] = mergeHerdrAssistantTurns(messages)
    expect(merged?.tools).toEqual([
      {
        id: 't1',
        name: 'read_file',
        input: { Path: '/repo/a.ts' },
        output: 'contents',
        status: 'done',
      },
    ])
    expect(merged?.blocks).toEqual([
      { type: 'tool', id: 't1' },
      { type: 'text', text: 'All done.' },
    ])
    const split = splitCompletedBlocks(merged!.blocks!)
    expect(split.shouldRollup).toBe(true)
    expect(split.processBlocks).toEqual([{ type: 'tool', id: 't1' }])
    expect(split.answerBlocks).toEqual([{ type: 'text', text: 'All done.' }])

    // Step without `blocks` that stays the final answer keeps its own tools before its text.
    const [blocklessFinal] = mergeHerdrAssistantTurns([
      {
        id: 'b1',
        sessionId: 's1',
        role: 'assistant',
        text: 'All done.',
        tools: [
          {
            id: 'tb1',
            name: 'read_file',
            input: { Path: '/repo/b.ts' },
            status: 'pending',
          },
        ],
        createdAt: '2026-12-18T09:20:00.000Z',
      },
      {
        id: 'b2',
        sessionId: 's1',
        role: 'assistant',
        text: '   ',
        tools: [
          {
            id: 'tb1',
            name: 'read_file',
            status: 'running',
          },
        ],
        createdAt: '2026-12-18T09:20:01.000Z',
      },
    ])
    expect(blocklessFinal?.tools).toEqual([
      {
        id: 'tb1',
        name: 'read_file',
        input: { Path: '/repo/b.ts' },
        status: 'running',
      },
    ])
    expect(blocklessFinal?.blocks).toEqual([
      { type: 'tool', id: 'tb1' },
      { type: 'text', text: 'All done.' },
    ])
  })

  test('re-indexes image blocks sequentially across merged steps and handles empty input and hc user boundaries', () => {
    expect(mergeHerdrAssistantTurns([])).toEqual([])

    const ref1 = { kind: 'message' as const, messageId: 'img-1', part: 0 }
    const ref2 = { kind: 'message' as const, messageId: 'img-2', part: 0 }
    const hcUser: Message = {
      id: 'u-hc',
      sessionId: 's1',
      role: 'user',
      text: '<hc from="worker-1">done</hc>',
      createdAt: '2026-12-18T09:21:00.000Z',
    }
    const merged = mergeHerdrAssistantTurns([
      {
        id: 'img-1',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        blocks: [
          { type: 'image', index: 0, image: { name: 'first.png', ref: ref1 } },
        ],
        createdAt: '2026-12-18T09:20:00.000Z',
      },
      {
        id: 'img-2',
        sessionId: 's1',
        role: 'assistant',
        text: 'Both screenshots ready.',
        blocks: [
          { type: 'image', index: 0, image: { name: 'second.png', ref: ref2 } },
          { type: 'text', text: 'Both screenshots ready.' },
        ],
        createdAt: '2026-12-18T09:20:02.000Z',
      },
      hcUser,
      {
        id: 'after-hc',
        sessionId: 's1',
        role: 'assistant',
        text: 'Acknowledged.',
        createdAt: '2026-12-18T09:21:05.000Z',
      },
    ])

    expect(merged).toHaveLength(3)
    expect(merged[0]?.blocks).toEqual([
      { type: 'image', index: 0, image: { name: 'first.png', ref: ref1 } },
      { type: 'image', index: 1, image: { name: 'second.png', ref: ref2 } },
      { type: 'text', text: 'Both screenshots ready.' },
    ])
    expect(merged[1]).toBe(hcUser)
    expect(merged[2]?.id).toBe('after-hc')
  })
})

describe('HerdrTranscriptBody turn merging and agy tool rendering', () => {
  test('renders multi-step agy turn with one Antigravity header, rollup, and final reply', () => {
    const state: HerdrTranscriptState<Message> = {
      terminal: 't-agy',
      binding: {
        kind: 'file',
        engine: 'agy',
        sessionId: 'agy-1',
        source: 'pid',
      },
      messages: [
        {
          id: 'u1',
          sessionId: 'agy-1',
          role: 'user',
          text: 'Check a.ts and git status',
          createdAt: '2026-12-18T09:20:00.000Z',
        },
        {
          id: 'a1',
          sessionId: 'agy-1',
          role: 'assistant',
          text: 'Reading a.ts',
          tools: [
            {
              id: 't1',
              name: 'read_file',
              input: { Path: '/repo/a.ts' },
              output: 'const x = 1',
              status: 'done',
            },
          ],
          blocks: [
            { type: 'text', text: 'Reading a.ts', commentary: true },
            { type: 'tool', id: 't1' },
          ],
          createdAt: '2026-12-18T09:20:01.000Z',
        },
        {
          id: 'a2',
          sessionId: 'agy-1',
          role: 'assistant',
          text: '',
          tools: [
            {
              id: 't2',
              name: 'run_command',
              input: { CommandLine: 'git status' },
              output: 'clean',
              status: 'done',
            },
          ],
          blocks: [{ type: 'tool', id: 't2' }],
          createdAt: '2026-12-18T09:20:06.000Z',
        },
        {
          id: 'a3',
          sessionId: 'agy-1',
          role: 'assistant',
          text: 'Everything looks clean.',
          blocks: [{ type: 'text', text: 'Everything looks clean.' }],
          createdAt: '2026-12-18T09:20:11.000Z',
        },
      ],
      hasEarlier: false,
      totalLines: 4,
    }

    const html = renderToStaticMarkup(
      createElement(HerdrTranscriptBody, {
        terminal: makeTerminal('agy'),
        title: 'agy session',
        state,
        loadingEarlier: false,
        onLoadEarlier: async () => {},
      }),
    )

    expect(html.match(/data-turn-header="true"/g) ?? []).toHaveLength(1)
    expect(html.match(/data-role="assistant"/g) ?? []).toHaveLength(1)
    expect(html).toContain('Antigravity')
    expect(html).toContain('data-turn-rollup="true"')
    expect(html).toContain('Worked for 10s')
    expect(html).toContain('Everything looks clean.')
  })

  test('renders multi-step pi turn under one pi header and exposes agy args while mid-turn', () => {
    const piState: HerdrTranscriptState<Message> = {
      terminal: 't-pi',
      binding: {
        kind: 'file',
        engine: 'pi',
        sessionId: 'pi-1',
        source: 'pid',
      },
      messages: [
        {
          id: 'p1',
          sessionId: 'pi-1',
          role: 'assistant',
          text: 'Inspecting workspace.',
          tools: [
            {
              id: 'pt1',
              name: 'read',
              input: { path: '/repo/README.md' },
              output: '# Vela',
              status: 'done',
            },
          ],
          blocks: [
            { type: 'text', text: 'Inspecting workspace.' },
            { type: 'tool', id: 'pt1' },
          ],
          createdAt: '2026-12-18T18:26:00.000Z',
        },
        {
          id: 'p2',
          sessionId: 'pi-1',
          role: 'assistant',
          text: 'Summary ready.',
          blocks: [{ type: 'text', text: 'Summary ready.' }],
          createdAt: '2026-12-18T18:26:08.000Z',
        },
      ],
      hasEarlier: false,
      totalLines: 2,
    }

    const piHtml = renderToStaticMarkup(
      createElement(HerdrTranscriptBody, {
        terminal: makeTerminal('pi'),
        title: 'pi session',
        state: piState,
        loadingEarlier: false,
        onLoadEarlier: async () => {},
      }),
    )

    expect(piHtml.match(/data-turn-header="true"/g) ?? []).toHaveLength(1)
    expect(piHtml.match(/data-role="assistant"/g) ?? []).toHaveLength(1)
    expect(piHtml).toContain('data-turn-rollup="true"')
    expect(piHtml).toContain('Summary ready.')

    const agyInProgress: HerdrTranscriptState<Message> = {
      terminal: 't-agy',
      binding: {
        kind: 'file',
        engine: 'agy',
        sessionId: 'agy-live',
        source: 'pid',
      },
      messages: [
        {
          id: 'live-1',
          sessionId: 'agy-live',
          role: 'assistant',
          text: '',
          tools: [
            {
              id: 'lt1',
              name: 'read_file',
              input: { Path: '/repo/a.ts' },
              output: 'ok',
              status: 'done',
            },
          ],
          blocks: [{ type: 'tool', id: 'lt1' }],
          createdAt: '2026-12-18T09:20:00.000Z',
        },
        {
          id: 'live-2',
          sessionId: 'agy-live',
          role: 'assistant',
          text: '',
          tools: [
            {
              id: 'lt2',
              name: 'run_command',
              input: { CommandLine: 'git status' },
              status: 'pending',
            },
          ],
          blocks: [{ type: 'tool', id: 'lt2' }],
          createdAt: '2026-12-18T09:20:03.000Z',
        },
      ],
      hasEarlier: false,
      totalLines: 2,
    }

    const liveHtml = renderToStaticMarkup(
      createElement(HerdrTranscriptBody, {
        terminal: makeTerminal('agy'),
        title: 'agy session',
        state: agyInProgress,
        loadingEarlier: false,
        onLoadEarlier: async () => {},
      }),
    )

    expect(liveHtml.match(/data-turn-header="true"/g) ?? []).toHaveLength(1)
    expect(liveHtml.match(/data-role="assistant"/g) ?? []).toHaveLength(1)
    expect(liveHtml).not.toContain('data-turn-rollup="true"')
    expect(liveHtml).toContain('/repo/a.ts')
    expect(liveHtml).toContain('git status')
  })

  test('merges real parseAgyTranscript and parsePiTranscript multi-step JSONL output into single turns', () => {
    const agyLines = toIndexedLines(
      [
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          status: 'DONE',
          created_at: '2026-12-18T09:20:00Z',
          content: '<USER_REQUEST>Check file</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          created_at: '2026-12-18T09:20:01Z',
          thinking: 'Read target file',
          tool_calls: [
            {
              name: 'read_file',
              args: { Path: '"/repo/a.ts"' },
            },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          step_index: 3,
          status: 'DONE',
          content: 'export const ok = true',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 4,
          status: 'DONE',
          created_at: '2026-12-18T09:20:07Z',
          content: 'File looks good.',
        }),
      ].join('\n'),
    )
    const parsedAgy = parseAgyTranscript(agyLines, 'agy-e2e')
    expect(parsedAgy.messages).toHaveLength(3)
    const mergedAgy = mergeHerdrAssistantTurns(parsedAgy.messages)
    expect(mergedAgy).toHaveLength(2)
    expect(mergedAgy[1]!.id).toBe(parsedAgy.messages[1]!.id)
    expect(mergedAgy[1]!.createdAt).toBe('2026-12-18T09:20:01Z')
    expect(mergedAgy[1]!.durationMs).toBe(6000)
    expect(mergedAgy[1]!.text).toBe('File looks good.')
    expect(normalizeToolDisplay(mergedAgy[1]!.tools![0]!)).toEqual({
      kind: 'Read',
      category: 'read',
      arg: '/repo/a.ts',
    })

    const piLines = toIndexedLines(
      [
        JSON.stringify({ type: 'session', id: 'pi-e2e', cwd: '/repo' }),
        JSON.stringify({
          type: 'message',
          id: 'e1',
          parentId: null,
          timestamp: '2026-12-18T18:26:00Z',
          message: { role: 'user', content: 'Run tests' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e2',
          parentId: 'e1',
          timestamp: '2026-12-18T18:26:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Running tests now.' },
              {
                type: 'toolCall',
                id: 'tc-pi-1',
                name: 'bash',
                arguments: { command: 'bun test' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e3',
          parentId: 'e2',
          timestamp: '2026-12-18T18:26:03Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc-pi-1',
            content: [{ type: 'text', text: 'all pass' }],
            isError: false,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e4',
          parentId: 'e3',
          timestamp: '2026-12-18T18:26:05Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'All tests passed.' }],
          },
        }),
      ].join('\n'),
    )
    const parsedPi = parsePiTranscript(piLines, 'pi-e2e')
    expect(parsedPi.messages).toHaveLength(3)
    const mergedPi = mergeHerdrAssistantTurns(parsedPi.messages)
    expect(mergedPi).toHaveLength(2)
    expect(mergedPi[1]!.id).toBe(parsedPi.messages[1]!.id)
    expect(mergedPi[1]!.createdAt).toBe('2026-12-18T18:26:01Z')
    expect(mergedPi[1]!.durationMs).toBe(4000)
    expect(mergedPi[1]!.text).toBe('All tests passed.')
    expect(mergedPi[1]!.blocks).toEqual([
      { type: 'text', text: 'Running tests now.', commentary: true },
      { type: 'tool', id: 'tc-pi-1' },
      { type: 'text', text: 'All tests passed.' },
    ])
  })
})

describe('agy PascalCase tool args and tool names', () => {
  test('extracts PascalCase args and maps agy tool names without regressing lowercase tools', () => {
    expect(
      normalizeToolDisplay({
        id: '1',
        name: 'read_file',
        input: { Path: '/repo/a.ts' },
        status: 'done',
      }),
    ).toEqual({
      kind: 'Read',
      category: 'read',
      arg: '/repo/a.ts',
    })

    expect(
      normalizeToolDisplay({
        id: '2',
        name: 'run_command',
        input: { CommandLine: 'git status' },
        status: 'done',
      }),
    ).toEqual({
      kind: 'Shell',
      category: 'command',
      arg: 'git status',
    })

    expect(
      normalizeToolDisplay({
        id: '3',
        name: 'run_command',
        input: { CommandLine: "/bin/zsh -lc 'git diff --stat'" },
        status: 'done',
      }),
    ).toEqual({
      kind: 'Shell',
      category: 'command',
      arg: 'git diff --stat',
    })

    for (const [name, input, expectedArg] of [
      ['edit_file', { Path: '/repo/a.ts' }, '/repo/a.ts'],
      ['replace_file_content', { TargetFile: '/repo/b.ts' }, '/repo/b.ts'],
      [
        'multi_replace_file_content',
        { TargetFile: '/repo/c.ts' },
        '/repo/c.ts',
      ],
      ['write_to_file', { TargetFile: '/repo/d.ts' }, '/repo/d.ts'],
    ] as const) {
      expect(
        normalizeToolDisplay({ id: name, name, input, status: 'done' }),
      ).toEqual({
        kind: 'Edit',
        category: 'edit',
        arg: expectedArg,
      })
    }

    expect(
      normalizeToolDisplay({
        id: 's1',
        name: 'grep_search',
        input: { SearchPath: '/repo/src', Query: 'merge' },
        status: 'done',
      }),
    ).toEqual({
      kind: 'Search',
      category: 'search',
      arg: '/repo/src',
    })

    expect(
      normalizeToolDisplay({
        id: 's2',
        name: 'find_by_name',
        input: { Pattern: '*.test.ts' },
        status: 'done',
      }),
    ).toEqual({
      kind: 'Search',
      category: 'search',
      arg: '*.test.ts',
    })

    expect(
      normalizeToolDisplay({
        id: 's3',
        name: 'list_dir',
        input: { DirectoryPath: '/repo/apps' },
        status: 'done',
      }),
    ).toEqual({
      kind: 'Search',
      category: 'search',
      arg: '/repo/apps',
    })

    expect(
      normalizeToolDisplay({
        id: 'v1',
        name: 'view_file',
        input: { AbsolutePath: '/repo/x.ts' },
        status: 'done',
      }),
    ).toEqual({
      kind: 'Read',
      category: 'read',
      arg: '/repo/x.ts',
    })
    expect(
      normalizeToolDisplay({
        id: 'w1',
        name: 'search_web',
        input: { Query: 'vela herdr' },
        status: 'done',
      }),
    ).toEqual({
      kind: 'Search',
      category: 'search',
      arg: 'vela herdr',
    })
    expect(
      extractRawToolArg('read_url_content', { Url: 'https://velab.si' }),
    ).toBe('https://velab.si')
    expect(
      extractRawToolArg('read_file', { path: '/lower.ts', Path: '/upper.ts' }),
    ).toBe('/lower.ts')

    const summary = summarizeToolGroup([
      {
        id: 'g1',
        name: 'read_file',
        input: { Path: '/repo/a.ts' },
        status: 'done',
      },
      {
        id: 'g2',
        name: 'run_command',
        input: { CommandLine: 'git status' },
        status: 'done',
      },
      {
        id: 'g3',
        name: 'edit_file',
        input: { Path: '/repo/a.ts' },
        status: 'done',
      },
      {
        id: 'g4',
        name: 'grep_search',
        input: { SearchPath: '/repo' },
        status: 'done',
      },
    ])
    expect(summary.label).toBe(
      'Ran 1 command, read 1 file, edited 1 file, searched 1 time',
    )
    expect(summary.icon).toBe('terminal')
  })
})

describe('cross-page merge anchor stability and auto-load transcript chrome', () => {
  test('emits data-reading-ids on merged turns and resolves page-split anchor IDs via findReadingRow', () => {
    const step1: Message = {
      id: 'agy:s1:L1',
      sessionId: 's1',
      role: 'assistant',
      text: 'Inspecting files.',
      tools: [
        {
          id: 'tc-1',
          name: 'read_file',
          input: { Path: '/repo/a.ts' },
          output: 'ok',
          status: 'done',
        },
      ],
      blocks: [
        { type: 'text', text: 'Inspecting files.' },
        { type: 'tool', id: 'tc-1' },
      ],
      createdAt: '2026-12-18T09:20:00.000Z',
    }
    const step2: Message = {
      id: 'agy:s1:L2',
      sessionId: 's1',
      role: 'assistant',
      text: 'Running checks.',
      tools: [
        {
          id: 'tc-2',
          name: 'run_command',
          input: { CommandLine: 'bun test' },
          output: 'pass',
          status: 'done',
        },
      ],
      blocks: [
        { type: 'text', text: 'Running checks.' },
        { type: 'tool', id: 'tc-2' },
      ],
      createdAt: '2026-12-18T09:20:03.000Z',
    }
    const step3: Message = {
      id: 'agy:s1:L3',
      sessionId: 's1',
      role: 'assistant',
      text: 'All checks passed.',
      blocks: [{ type: 'text', text: 'All checks passed.' }],
      createdAt: '2026-12-18T09:20:06.000Z',
    }

    // Trailing page before loadEarlier only contains [step2, step3] -> primary id is step2.
    const beforeMerge = mergeHerdrAssistantTurns([step2, step3])
    expect(beforeMerge).toHaveLength(1)
    expect(beforeMerge[0]!.id).toBe('agy:s1:L2')
    expect(beforeMerge[0]!.mergedMessageIds).toEqual(['agy:s1:L2', 'agy:s1:L3'])

    // Prepending step1 shifts primary id to step1 while retaining step2 and step3 in mergedMessageIds.
    const afterMerge = mergeHerdrAssistantTurns([step1, step2, step3])
    expect(afterMerge).toHaveLength(1)
    expect(afterMerge[0]!.id).toBe('agy:s1:L1')
    expect(afterMerge[0]!.mergedMessageIds).toEqual([
      'agy:s1:L1',
      'agy:s1:L2',
      'agy:s1:L3',
    ])

    const serialized = serializeReadingIds(afterMerge[0]!.mergedMessageIds)
    expect(serialized).toBe('["agy:s1:L1","agy:s1:L2","agy:s1:L3"]')
    expect(serializeReadingIds(['single'])).toBeUndefined()

    const html = renderToStaticMarkup(
      createElement(HerdrTranscriptBody, {
        terminal: makeTerminal('agy'),
        title: 'agy session',
        state: {
          terminal: 't-agy',
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: 's1',
            source: 'pid',
          },
          messages: [step1, step2, step3],
          hasEarlier: true,
          totalLines: 10,
        },
        loadingEarlier: false,
        onLoadEarlier: async () => {},
      }),
    )

    expect(html).toContain('data-reading-id="agy:s1:L1"')
    expect(html).toContain(
      'data-reading-ids="[&quot;agy:s1:L1&quot;,&quot;agy:s1:L2&quot;,&quot;agy:s1:L3&quot;]"',
    )
    // No manual Load earlier button in normal idle state.
    expect(html).not.toContain('Load earlier')
    expect(html).not.toContain('Retry loading earlier')

    // Error state surfaces Retry loading earlier button cleanly.
    const errorHtml = renderToStaticMarkup(
      createElement(HerdrTranscriptBody, {
        terminal: makeTerminal('agy'),
        title: 'agy session',
        state: {
          terminal: 't-agy',
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: 's1',
            source: 'pid',
          },
          messages: [step2, step3],
          hasEarlier: true,
          totalLines: 10,
        },
        loadingEarlier: false,
        loadEarlierError: 'SSH tunnel dropped',
        onLoadEarlier: async () => {},
      }),
    )
    expect(errorHtml).toContain('SSH tunnel dropped')
    expect(errorHtml).toContain('Retry loading earlier')

    // findReadingRow resolves both direct data-reading-id and fallback data-reading-ids.
    const mergedEl = {
      dataset: {
        readingId: 'agy:s1:L1',
        readingIds: serialized,
      },
    } as unknown as HTMLElement
    const fakeContainer = {
      querySelector(selector: string) {
        return selector === '[data-reading-id="agy:s1:L1"]' ? mergedEl : null
      },
      querySelectorAll(selector: string) {
        return selector === '[data-reading-ids]' ? [mergedEl] : []
      },
    } as unknown as ParentNode

    expect(findReadingRow(fakeContainer, 'agy:s1:L1')).toEqual({
      row: mergedEl,
      matchedByMergedId: false,
    })
    expect(findReadingRow(fakeContainer, 'agy:s1:L2')).toEqual({
      row: mergedEl,
      matchedByMergedId: true,
    })
    expect(findReadingRow(fakeContainer, 'agy:s1:L3')).toEqual({
      row: mergedEl,
      matchedByMergedId: true,
    })
    expect(findReadingRow(fakeContainer, 'agy:s1:L99')).toBeNull()
  })

  test('mergeHerdrAssistantTurns preserves exact object references for unchanged historical turns', () => {
    const u1: Message = {
      id: 'u1',
      sessionId: 's1',
      role: 'user',
      text: 'First prompt',
      createdAt: '2026-12-18T09:00:00.000Z',
    }
    const a1a: Message = {
      id: 'a1a',
      sessionId: 's1',
      role: 'assistant',
      text: '',
      tools: [
        { id: 't1', name: 'read', input: { path: 'a.ts' }, status: 'done' },
      ],
      blocks: [{ type: 'tool', id: 't1' }],
      createdAt: '2026-12-18T09:00:01.000Z',
    }
    const a1b: Message = {
      id: 'a1b',
      sessionId: 's1',
      role: 'assistant',
      text: 'Turn 1 answer.',
      blocks: [{ type: 'text', text: 'Turn 1 answer.' }],
      createdAt: '2026-12-18T09:00:04.000Z',
    }
    const u2: Message = {
      id: 'u2',
      sessionId: 's1',
      role: 'user',
      text: 'Second prompt',
      createdAt: '2026-12-18T09:01:00.000Z',
    }
    const a2: Message = {
      id: 'a2',
      sessionId: 's1',
      role: 'assistant',
      text: 'Streaming turn 2.',
      createdAt: '2026-12-18T09:01:02.000Z',
    }

    const first = mergeHerdrAssistantTurns([u1, a1a, a1b, u2])
    // Simulate IPC structured-cloned identical messages + newly appended turn 2.
    const clonedWithNew = [
      structuredClone(u1),
      structuredClone(a1a),
      structuredClone(a1b),
      structuredClone(u2),
      a2,
    ]
    const second = mergeHerdrAssistantTurns(clonedWithNew, first)
    expect(second).toHaveLength(4)
    expect(second[0]).toBe(first[0])
    expect(second[1]).toBe(first[1])
    expect(second[2]).toBe(first[2])
    expect(second[3]).toBe(a2)

    // Identical re-run preserves the array reference itself.
    const unchanged = mergeHerdrAssistantTurns(
      structuredClone(clonedWithNew),
      second,
    )
    expect(unchanged).toBe(second)
  })

  test('seals completed final answers before wakeup turns across agy, claude, codex, and pi (#1073)', () => {
    // 1. Agy: completed PLANNER_RESPONSE (tool_calls: []) followed by SYSTEM_MESSAGE wakeup + new tools.
    const agyLines = toIndexedLines(
      [
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          status: 'DONE',
          created_at: '2026-12-20T13:42:00Z',
          content: '<USER_REQUEST>Publish transition prototype</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          created_at: '2026-12-20T13:42:05Z',
          thinking: 'Publishing artifact',
          tool_calls: [{ id: 'c1', name: 'publish_artifact', args: {} }],
        }),
        JSON.stringify({
          type: 'GENERIC',
          step_index: 3,
          status: 'DONE',
          tool_call_id: 'c1',
          content: 'published',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 4,
          status: 'DONE',
          created_at: '2026-12-20T13:42:20Z',
          content: 'First final answer that must stay visible.',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          step_index: 5,
          status: 'DONE',
          created_at: '2026-12-20T13:48:45Z',
          content: '<SYSTEM_MESSAGE>[swarm] new board message</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 6,
          status: 'DONE',
          created_at: '2026-12-20T13:48:46Z',
          thinking: 'Checking swarm board',
          tool_calls: [{ id: 'c2', name: 'read_board', args: {} }],
        }),
        JSON.stringify({
          type: 'GENERIC',
          step_index: 7,
          status: 'DONE',
          tool_call_id: 'c2',
          content: '{"messages":[]}',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 8,
          status: 'DONE',
          created_at: '2026-12-20T13:49:10Z',
          content: 'Second wakeup turn answer.',
        }),
      ].join('\n'),
    )
    const agyParsed = parseAgyTranscript(agyLines, 'agy-wakeup')
    const agyBeforeWakeup = mergeHerdrAssistantTurns(
      agyParsed.messages.slice(0, 3),
    )
    const agyMerged = mergeHerdrAssistantTurns(
      agyParsed.messages,
      agyBeforeWakeup,
    )
    expect(agyMerged).toHaveLength(3)
    // Turn 1 reference preserved cleanly when Turn 2 wakeup appends.
    expect(agyMerged[1]).toBe(agyBeforeWakeup[1])
    const agyTurn1Split = splitCompletedBlocks(agyMerged[1]!.blocks!)
    expect(agyTurn1Split.shouldRollup).toBe(true)
    expect(agyTurn1Split.answerBlocks).toEqual([
      { type: 'text', text: 'First final answer that must stay visible.' },
    ])
    const agyTurn2Split = splitCompletedBlocks(agyMerged[2]!.blocks!)
    expect(agyTurn2Split.shouldRollup).toBe(true)
    expect(agyTurn2Split.answerBlocks).toEqual([
      { type: 'text', text: 'Second wakeup turn answer.' },
    ])

    // 2. Claude: end_turn reply followed by isMeta: true wakeup + tool_use turn.
    const claudeLines = toIndexedLines(
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          timestamp: '2026-12-20T13:00:00Z',
          message: { role: 'user', content: 'Check PR status' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          timestamp: '2026-12-20T13:00:02Z',
          message: {
            id: 'msg_1',
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'PR is waiting on CI.' }],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u2',
          parentUuid: 'a1',
          isMeta: true,
          timestamp: '2026-12-20T13:05:00Z',
          message: { role: 'user', content: 'Check Codex review result' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a2',
          parentUuid: 'u2',
          timestamp: '2026-12-20T13:05:02Z',
          message: {
            id: 'msg_2',
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'tu1',
                name: 'Bash',
                input: { command: 'gh pr checks' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u3',
          parentUuid: 'a2',
          timestamp: '2026-12-20T13:05:04Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu1', content: 'ok' },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a3',
          parentUuid: 'u3',
          timestamp: '2026-12-20T13:05:06Z',
          message: {
            id: 'msg_3',
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'CI is now green.' }],
          },
        }),
      ].join('\n'),
    )
    const claudeMerged = mergeHerdrAssistantTurns(
      parseClaudeTranscript(claudeLines, 'claude-wakeup').messages,
    )
    expect(claudeMerged).toHaveLength(3)
    expect(claudeMerged[1]!.text).toBe('PR is waiting on CI.')
    expect(splitCompletedBlocks(claudeMerged[1]!.blocks!).answerBlocks).toEqual(
      [{ type: 'text', text: 'PR is waiting on CI.' }],
    )
    expect(splitCompletedBlocks(claudeMerged[2]!.blocks!).answerBlocks).toEqual(
      [{ type: 'text', text: 'CI is now green.' }],
    )

    // 3. Codex: task_complete + task_started automation wakeup (no plain user_message).
    const codexLines = toIndexedLines(
      [
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-20T10:00:00Z',
          payload: { type: 'user_message', message: 'Audit weekly logs' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T10:00:01Z',
          payload: {
            type: 'message',
            role: 'assistant',
            phase: 'commentary',
            content: [{ type: 'output_text', text: 'Scanning logs.' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T10:00:02Z',
          payload: {
            type: 'function_call',
            call_id: 'cx1',
            name: 'exec_command',
            arguments: '{"cmd":"ls"}',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T10:00:03Z',
          payload: {
            type: 'function_call_output',
            call_id: 'cx1',
            output: 'ok',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T10:00:05Z',
          payload: {
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'output_text', text: 'Week 1 audit complete.' }],
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-20T10:00:06Z',
          payload: { type: 'task_complete' },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-20T11:00:00Z',
          payload: { type: 'task_started' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T11:00:01Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '<environment_context><current_date>2026-12-20</current_date></environment_context>',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T11:00:02Z',
          payload: {
            type: 'function_call',
            call_id: 'cx2',
            name: 'exec_command',
            arguments: '{"cmd":"ls"}',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T11:00:03Z',
          payload: {
            type: 'function_call_output',
            call_id: 'cx2',
            output: 'ok',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-20T11:00:05Z',
          payload: {
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'output_text', text: 'Week 2 audit complete.' }],
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-20T11:00:06Z',
          payload: { type: 'task_complete' },
        }),
      ].join('\n'),
    )
    const codexParsed = parseCodexTranscript(codexLines, 'codex-wakeup')
    expect(codexParsed.messages).toHaveLength(3)
    const codexMerged = mergeHerdrAssistantTurns(codexParsed.messages)
    expect(codexMerged).toHaveLength(3)
    expect(splitCompletedBlocks(codexMerged[1]!.blocks!).answerBlocks).toEqual([
      { type: 'text', text: 'Week 1 audit complete.' },
    ])
    expect(splitCompletedBlocks(codexMerged[2]!.blocks!).answerBlocks).toEqual([
      { type: 'text', text: 'Week 2 audit complete.' },
    ])

    // 4. Pi: tool-less final answer followed directly by wakeup assistant turn.
    const piLines = toIndexedLines(
      [
        JSON.stringify({ type: 'session', id: 'pi-wakeup', cwd: '/repo' }),
        JSON.stringify({
          type: 'message',
          id: 'p1',
          parentId: null,
          timestamp: '2026-12-20T12:00:00Z',
          message: { role: 'user', content: 'Start check' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p2',
          parentId: 'p1',
          timestamp: '2026-12-20T12:00:02Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Initial check done.' }],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p3',
          parentId: 'p2',
          timestamp: '2026-12-20T12:05:00Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Extension woke me up' },
              {
                type: 'toolCall',
                id: 'pt1',
                name: 'bash',
                arguments: { command: 'git status' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p4',
          parentId: 'p3',
          timestamp: '2026-12-20T12:05:01Z',
          message: {
            role: 'toolResult',
            toolCallId: 'pt1',
            content: 'clean',
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p5',
          parentId: 'p4',
          timestamp: '2026-12-20T12:05:03Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Follow-up complete.' }],
          },
        }),
      ].join('\n'),
    )
    const piMerged = mergeHerdrAssistantTurns(
      parsePiTranscript(piLines, 'pi-wakeup').messages,
    )
    expect(piMerged).toHaveLength(3)
    expect(piMerged[1]!.text).toBe('Initial check done.')
    expect(splitCompletedBlocks(piMerged[2]!.blocks!).answerBlocks).toEqual([
      { type: 'text', text: 'Follow-up complete.' },
    ])

    // 5. Explicit commentary-only step still merges with following tools, and trailing image stays with Turn 1 before Turn 2 wakeup.
    const imgRef = { kind: 'message' as const, messageId: 'e-img', part: 0 }
    const edgeMerged = mergeHerdrAssistantTurns([
      {
        id: 'e-c',
        sessionId: 's1',
        role: 'assistant',
        text: 'Starting work...',
        blocks: [{ type: 'text', text: 'Starting work...', commentary: true }],
        createdAt: '2026-12-20T12:00:00Z',
      },
      {
        id: 'e-t1',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        tools: [{ id: 'et1', name: 'read', input: {}, status: 'done' }],
        blocks: [{ type: 'tool', id: 'et1' }],
        createdAt: '2026-12-20T12:00:01Z',
      },
      {
        id: 'e-ans1',
        sessionId: 's1',
        role: 'assistant',
        text: 'Chart ready.',
        blocks: [{ type: 'text', text: 'Chart ready.' }],
        createdAt: '2026-12-20T12:00:02Z',
      },
      {
        id: 'e-img',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        blocks: [
          { type: 'image', index: 0, image: { name: 'out.png', ref: imgRef } },
        ],
        createdAt: '2026-12-20T12:00:03Z',
      },
      {
        id: 'e-t2',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        tools: [{ id: 'et2', name: 'bash', input: {}, status: 'done' }],
        blocks: [{ type: 'tool', id: 'et2' }],
        createdAt: '2026-12-20T12:05:00Z',
      },
    ])
    expect(edgeMerged).toHaveLength(2)
    expect(edgeMerged[0]!.mergedMessageIds).toEqual([
      'e-c',
      'e-t1',
      'e-ans1',
      'e-img',
    ])
    expect(splitCompletedBlocks(edgeMerged[0]!.blocks!).answerBlocks).toEqual([
      { type: 'text', text: 'Chart ready.' },
      { type: 'image', index: 0, image: { name: 'out.png', ref: imgRef } },
    ])
    expect(edgeMerged[1]!.id).toBe('e-t2')
  })

  test('seals turns at AskUserQuestion / ask_user_question and preserves preceding analysis outside step rollups (#1274)', () => {
    const messages: Message[] = [
      {
        id: 'u-ask',
        sessionId: 's-ask',
        role: 'user',
        text: 'Analyze portal implementation first',
        createdAt: '2026-12-28T03:34:18Z',
      },
      {
        id: 'a-step-1',
        sessionId: 's-ask',
        role: 'assistant',
        text: '',
        thinking: 'Check repo and portal source.',
        tools: [
          {
            id: 't-bash-1',
            name: 'Bash',
            input: { command: 'git status' },
            output: 'clean',
            status: 'done',
          },
        ],
        blocks: [
          { type: 'thinking', text: 'Check repo and portal source.' },
          { type: 'tool', id: 't-bash-1' },
        ],
        createdAt: '2026-12-28T03:34:23Z',
      },
      {
        id: 'a-question',
        sessionId: 's-ask',
        role: 'assistant',
        text: 'Analysis complete. Please decide these rules:',
        thinking: 'Summarize findings before asking.',
        tools: [
          {
            id: 't-ask-1',
            name: 'AskUserQuestion',
            input: { questions: [{ question: 'Dedupe existing memo?' }] },
            output: 'The user answered: "No, always add"',
            status: 'done',
          },
        ],
        blocks: [
          { type: 'thinking', text: 'Summarize findings before asking.' },
          {
            type: 'text',
            text: 'Analysis complete. Please decide these rules:',
          },
          { type: 'tool', id: 't-ask-1' },
        ],
        createdAt: '2026-12-28T03:37:31Z',
      },
      {
        id: 'a-post-answer-1',
        sessionId: 's-ask',
        role: 'assistant',
        text: '',
        thinking: 'User chose always add.',
        tools: [
          {
            id: 't-read-2',
            name: 'Read',
            input: { file_path: 'src/memo.ts' },
            output: 'ok',
            status: 'done',
          },
        ],
        blocks: [
          { type: 'thinking', text: 'User chose always add.' },
          { type: 'tool', id: 't-read-2' },
        ],
        createdAt: '2026-12-28T03:39:43Z',
      },
      {
        id: 'a-post-answer-2',
        sessionId: 's-ask',
        role: 'assistant',
        text: 'Implemented memo creation.',
        blocks: [{ type: 'text', text: 'Implemented memo creation.' }],
        createdAt: '2026-12-28T03:42:45Z',
      },
    ]

    const merged = mergeHerdrAssistantTurns(messages)
    expect(merged).toHaveLength(3)
    expect(merged[1]!.mergedMessageIds).toEqual(['a-step-1', 'a-question'])
    expect(merged[2]!.mergedMessageIds).toEqual([
      'a-post-answer-1',
      'a-post-answer-2',
    ])

    const turn1Tools = new Map(merged[1]!.tools?.map((t) => [t.id, t]))
    const turn1Split = splitCompletedBlocks(merged[1]!.blocks!, turn1Tools)
    expect(turn1Split.shouldRollup).toBe(true)
    expect(turn1Split.processBlocks.map((b) => b.type)).toEqual([
      'thinking',
      'tool',
      'thinking',
    ])
    expect(turn1Split.answerBlocks).toEqual([
      { type: 'text', text: 'Analysis complete. Please decide these rules:' },
      { type: 'tool', id: 't-ask-1' },
    ])

    // Agy/Vela `ask_user_question` without preceding prose also rolls up prior tools and seals the turn.
    const bareQuestionMerged = mergeHerdrAssistantTurns([
      {
        id: 'ag-1',
        sessionId: 's-ag',
        role: 'assistant',
        text: '',
        tools: [
          { id: 'ag-cmd', name: 'run_command', input: {}, status: 'done' },
          {
            id: 'ag-ask',
            name: 'ask_user_question',
            input: { questions: [] },
            status: 'pending',
          },
        ],
        blocks: [
          { type: 'tool', id: 'ag-cmd' },
          { type: 'tool', id: 'ag-ask' },
        ],
        createdAt: '2026-12-28T03:37:00Z',
      },
      {
        id: 'ag-2',
        sessionId: 's-ag',
        role: 'assistant',
        text: 'Resumed after answer.',
        blocks: [{ type: 'text', text: 'Resumed after answer.' }],
        createdAt: '2026-12-28T03:38:00Z',
      },
    ])
    expect(bareQuestionMerged).toHaveLength(2)
    const bareTools = new Map(
      bareQuestionMerged[0]!.tools?.map((t) => [t.id, t]),
    )
    const bareSplit = splitCompletedBlocks(
      bareQuestionMerged[0]!.blocks!,
      bareTools,
    )
    expect(bareSplit.shouldRollup).toBe(true)
    expect(bareSplit.processBlocks).toEqual([{ type: 'tool', id: 'ag-cmd' }])
    expect(bareSplit.answerBlocks).toEqual([{ type: 'tool', id: 'ag-ask' }])

    // AskUserQuestion with zero prior tools (only thinking + text + AskUserQuestion) does not trigger a step block.
    const noPriorToolBlocks = [
      { type: 'thinking' as const, text: 'Quick check' },
      { type: 'text' as const, text: 'Which option?' },
      { type: 'tool' as const, id: 't-ask-only' },
    ]
    const askOnlyMap = new Map([
      [
        't-ask-only',
        {
          id: 't-ask-only',
          name: 'AskUserQuestion',
          input: {},
          status: 'pending' as const,
        },
      ],
    ])
    const noPriorSplit = splitCompletedBlocks(noPriorToolBlocks, askOnlyMap)
    expect(noPriorSplit.shouldRollup).toBe(false)
    expect(
      collectProcessStepMetrics(noPriorToolBlocks, askOnlyMap, false)
        .nonTodoToolCount,
    ).toBe(0)

    // Errored/cancelled AskUserQuestion with zero prior tools also must not wrap preceding prose in a step block,
    // while a failed todo tool still falls back to a step tool.
    const erroredAskMap = new Map([
      [
        't-ask-only',
        {
          id: 't-ask-only',
          name: 'AskUserQuestion',
          input: {},
          status: 'error' as const,
          isError: true,
        },
      ],
    ])
    expect(
      collectProcessStepMetrics(noPriorToolBlocks, erroredAskMap, false)
        .nonTodoToolCount,
    ).toBe(0)
    const erroredTodoMap = new Map([
      [
        't-todo-err',
        {
          id: 't-todo-err',
          name: 'todo',
          input: {},
          status: 'error' as const,
          isError: true,
        },
      ],
    ])
    expect(
      collectProcessStepMetrics(
        [{ type: 'tool', id: 't-todo-err' }],
        erroredTodoMap,
        false,
      ).nonTodoToolCount,
    ).toBe(1)
  })
})
