import { describe, expect, test } from 'bun:test'
import {
  formatRollupLabel,
  normalizeToolDisplay,
  splitCompletedBlocks,
  stripShellWrapper,
  summarizeToolGroup,
} from '../src/renderer/components/tool-summary.ts'
import { groupNativeReplies } from '../src/renderer/session/native-replies.ts'
import type { Message, MessageToolCall } from '../src/shared/bridge.ts'

describe('tool-summary', () => {
  test('strips shell wrappers and normalizes external engine tool names', () => {
    expect(
      stripShellWrapper(
        `/bin/zsh -lc 'cat ~/.codex/skills/playwright-interactive/SKILL.md'`,
      ),
    ).toBe('cat ~/.codex/skills/playwright-interactive/SKILL.md')

    expect(
      normalizeToolDisplay({
        id: '1',
        name: 'commandExecution',
        input: `/bin/zsh -lc "sed -n '1,20p' foo.ts"`,
        status: 'done',
      }),
    ).toEqual({
      kind: 'Shell',
      category: 'command',
      arg: "sed -n '1,20p' foo.ts",
    })

    expect(
      normalizeToolDisplay({
        id: '2',
        name: 'webSearch',
        input: { query: 'vela desktop' },
        status: 'done',
      }),
    ).toEqual({
      kind: 'Web search',
      category: 'web',
      arg: 'vela desktop',
    })

    expect(
      normalizeToolDisplay({
        id: '3',
        name: 'github.search_prs',
        input: { query: 'tool group' },
        status: 'done',
      }),
    ).toEqual({
      kind: 'GitHub',
      category: 'github',
      arg: 'search_prs tool group',
    })

    expect(
      normalizeToolDisplay({
        id: '4',
        name: 'js_add_node_module_dir',
        input: '/tmp/node_modules',
        status: 'done',
      }),
    ).toEqual({
      kind: 'JS',
      category: 'script',
      arg: 'add_node_module_dir /tmp/node_modules',
    })
  })

  test('summarizes consecutive tool calls semantically and surfaces failures', () => {
    const tools: MessageToolCall[] = [
      {
        id: '1',
        name: 'commandExecution',
        input: 'ls',
        status: 'done',
        durationMs: 10,
      },
      {
        id: '2',
        name: 'bash',
        input: { command: 'pwd' },
        status: 'done',
        durationMs: 20,
      },
      { id: '3', name: 'js', status: 'error', isError: true, durationMs: 98 },
      { id: '4', name: 'webSearch', status: 'done', durationMs: 2000 },
      { id: '5', name: 'webSearch', status: 'done', durationMs: 1500 },
    ]
    const summary = summarizeToolGroup(tools)
    expect(summary.label).toBe(
      'Ran 2 commands, ran 1 script, searched the web (2)',
    )
    expect(summary.failedCount).toBe(1)
    expect(summary.totalCount).toBe(5)
    expect(summary.totalDurationMs).toBe(3628)
    expect(summary.icon).toBe('terminal')
  })

  test('formats completed-turn rollup labels with duration or step fallback', () => {
    expect(
      formatRollupLabel({
        durationMs: 12_400,
        toolCount: 5,
        hasCommentary: true,
      }),
    ).toBe('Worked for 12s')
    expect(
      formatRollupLabel({
        durationMs: 125_000,
        toolCount: 5,
        hasCommentary: false,
      }),
    ).toBe('Worked for 2m 5s')
    expect(
      formatRollupLabel({
        durationMs: undefined,
        toolCount: 4,
        hasCommentary: false,
      }),
    ).toBe('Worked · 4 steps')
  })

  test('splits completed turns into process rollup + final answer and never hides answerless turns', () => {
    const completed = splitCompletedBlocks([
      { type: 'thinking', text: 'plan', index: 0 },
      { type: 'text', text: 'Checking files...', index: 1, commentary: true },
      { type: 'tool', id: 't1' },
      { type: 'text', text: 'All done.', index: 2 },
    ])
    expect(completed.shouldRollup).toBe(true)
    expect(completed.processBlocks).toHaveLength(3)
    expect(completed.answerBlocks).toEqual([
      { type: 'text', text: 'All done.', index: 2 },
    ])

    const interrupted = splitCompletedBlocks([
      { type: 'text', text: 'Checking files...', index: 0, commentary: true },
      { type: 'tool', id: 't1' },
    ])
    expect(interrupted.shouldRollup).toBe(false)

    const thinkingOnly = splitCompletedBlocks([
      { type: 'thinking', text: 'short thought', index: 0 },
      { type: 'text', text: 'Simple answer.', index: 1 },
    ])
    expect(thinkingOnly.shouldRollup).toBe(false)
  })
})

describe('groupNativeReplies multi-step turn merging', () => {
  test('merges consecutive completed same-runId assistant steps into one turn', () => {
    const rows: Message[] = [
      {
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        text: 'Inspect',
        createdAt: '2026-12-16T00:00:00.000Z',
      },
      {
        id: 'a1',
        sessionId: 's1',
        runId: 'r1',
        role: 'assistant',
        text: 'Let me check.',
        thinking: 'step 1',
        tools: [{ id: 't1', name: 'read', status: 'done', durationMs: 40 }],
        createdAt: '2026-12-16T00:00:01.000Z',
      },
      {
        id: 'a2',
        sessionId: 's1',
        runId: 'r1',
        role: 'assistant',
        text: 'Here is the final answer.',
        createdAt: '2026-12-16T00:00:05.000Z',
      },
    ]
    const grouped = groupNativeReplies(rows)
    expect(grouped).toHaveLength(2)
    expect(grouped[1]!.id).toBe('a2')
    expect(grouped[1]!.durationMs).toBe(4000)
    expect(grouped[1]!.tools).toHaveLength(1)
    expect(grouped[1]!.blocks).toEqual([
      { type: 'thinking', text: 'step 1' },
      { type: 'text', text: 'Let me check.', commentary: true },
      { type: 'tool', id: 't1' },
      { type: 'text', text: 'Here is the final answer.' },
    ])
  })
})
