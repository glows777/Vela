import { expect, spyOn, test } from 'bun:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import {
  foldSummary,
  type TurnCounts,
  TurnFold,
} from '../../../src/cli/tui/turn-fold.ts'

const counts = (overrides: Partial<TurnCounts> = {}): TurnCounts => ({
  searched: 0,
  read: 0,
  listed: 0,
  edited: 0,
  shell: 0,
  mcp: 0,
  other: 0,
  ...overrides,
})

test('a finished turn reads in the past tense with singular nouns where they belong', () => {
  expect(
    foldSummary(counts({ searched: 3, read: 2, shell: 1 }), {
      running: false,
      thinking: false,
      thoughtMs: 159_000,
    }),
  ).toBe(
    'Thought for 2m 39s, searched for 3 patterns, read 2 files, ran 1 shell command',
  )
})

test('a running turn shows neutral totals for every tool category', () => {
  expect(
    foldSummary(
      counts({
        searched: 1,
        read: 2,
        listed: 2,
        edited: 1,
        shell: 2,
        mcp: 1,
        other: 2,
      }),
      {
        running: true,
        thinking: true,
        thoughtMs: 3000,
      },
    ),
  ).toBe(
    'Thinking for 3s, 1 search, 2 file reads, 2 directory listings, 1 file edit, 2 shell commands, 1 MCP call, 2 other tool calls',
  )
})

test('the rendered reasoning clock pauses and resumes within a running turn', () => {
  let now = 10_000
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  const turn = new TurnFold(() => {}, false)
  const summary = () => turn.render(120).map(stripTerminalSequences).join('\n')
  try {
    turn.startThinking()
    now += 2000
    expect(summary()).toContain('Thinking for 2s')
    turn.stopThinking()
    now += 20_000
    expect(summary()).toContain('Thought for 2s')
    turn.startThinking()
    now += 4000
    expect(summary()).toContain('Thinking for 6s')
    turn.stopThinking()
    expect(summary()).toContain('Thought for 6s')
    turn.settle(true)
    expect(summary()).toContain('Thought for 6s')
  } finally {
    turn.stop()
    clock.mockRestore()
  }
})

test('a turn that did not think does not mention thinking', () => {
  expect(
    foldSummary(counts({ shell: 4 }), {
      running: false,
      thinking: false,
      thoughtMs: undefined,
    }),
  ).toBe('ran 4 shell commands')
})

test('thinking with no recorded duration still shows', () => {
  expect(
    foldSummary(counts(), { running: false, thinking: false, thoughtMs: 0 }),
  ).toBe('Thought')
  expect(
    foldSummary(counts({ read: 1 }), {
      running: false,
      thinking: false,
      thoughtMs: 0,
    }),
  ).toBe('Thought, read 1 file')
})

test('the line only names what the turn did', () => {
  expect(
    foldSummary(counts({ mcp: 2, other: 1 }), {
      running: false,
      thinking: false,
      thoughtMs: undefined,
    }),
  ).toBe('called 2 MCP tools, called 1 other tool')
  expect(
    foldSummary(counts(), { running: false, thinking: false, thoughtMs: 1200 }),
  ).toBe('Thought for 1s')
})
