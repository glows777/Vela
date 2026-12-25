import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mapStreamDeltaEvent } from '../src/main/runtime-stream.ts'
import { MessageView } from '../src/renderer/components/message.tsx'
import {
  formatCompactStepTools,
  formatRollupLabel,
  formatStepBlockLabel,
  groupCompletedParts,
  normalizeToolDisplay,
  prettyStepToolName,
  splitCompletedBlocks,
  stripShellWrapper,
  summarizeToolGroup,
} from '../src/renderer/components/tool-summary.ts'
import { groupNativeReplies } from '../src/renderer/session/native-replies.ts'
import { updateBlocks } from '../src/renderer/session/reply-blocks.ts'
import { Collapsible } from '../src/renderer/ui/collapsible.tsx'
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

describe('split native receipts & live commentary preservation', () => {
  test('folds intermediate commentary + tool receipt into one rollup above terminal answer (including intervening steer)', () => {
    const part1: Message = {
      id: 'ext-1',
      sessionId: 's1',
      runId: 'r1',
      role: 'assistant',
      text: '',
      createdAt: '2026-12-16T00:00:01.000Z',
      nativePart: { runId: 'r1', final: false },
      durationMs: 3200,
      tools: [
        {
          id: 't1',
          name: 'commandExecution',
          input: 'ls',
          status: 'done',
          durationMs: 50,
        },
      ],
      blocks: [
        {
          type: 'text',
          text: 'Checking files first.',
          index: 0,
          commentary: true,
        },
        { type: 'tool', id: 't1' },
      ],
    }
    const steer: Message = {
      id: 'u-steer',
      sessionId: 's1',
      role: 'user',
      text: 'Also check tests',
      createdAt: '2026-12-16T00:00:02.000Z',
    }
    const part2: Message = {
      id: 'ext-2',
      sessionId: 's1',
      runId: 'r1',
      role: 'assistant',
      text: 'Terminal final answer.',
      createdAt: '2026-12-16T00:00:05.000Z',
      nativePart: { runId: 'r1', final: true },
      durationMs: 1800,
    }
    const grouped = groupNativeReplies([part1, steer, part2])
    expect(grouped).toHaveLength(2)
    expect(grouped[0]!.id).toBe('u-steer')
    const combined = grouped[1]!
    expect(combined.parts?.map((p) => p.id)).toEqual(['ext-1', 'ext-2'])

    const segments = groupCompletedParts(combined.parts!)
    expect(segments).toHaveLength(1)
    const seg = segments[0]!
    expect(seg.kind).toBe('rollup')
    if (seg.kind === 'rollup') {
      expect(seg.processParts.map((p) => p.id)).toEqual(['ext-1'])
      expect(seg.answerPart.id).toBe('ext-2')
      expect(seg.toolCount).toBe(1)
      expect(seg.hasCommentary).toBe(true)
      expect(seg.durationMs).toBe(5000)
    }
  })

  test('keeps incomplete or answerless commentary-only receipts inspectable without rolling up', () => {
    const commentaryOnly: Message = {
      id: 'ext-only',
      sessionId: 's1',
      runId: 'r2',
      role: 'assistant',
      text: '',
      createdAt: '2026-12-16T00:00:01.000Z',
      nativePart: { runId: 'r2', final: true },
      blocks: [
        {
          type: 'text',
          text: 'Checking before abort.',
          index: 0,
          commentary: true,
        },
      ],
    }
    const segments = groupCompletedParts([commentaryOnly])
    expect(segments).toEqual([{ kind: 'plain', part: commentaryOnly }])
  })

  test('preserves live commentary marker through mapStreamDeltaEvent and updateBlocks even without a final reply', () => {
    const mapped = mapStreamDeltaEvent(
      {
        type: 'commentary_delta',
        sessionId: 's1',
        runId: 'r3',
        contentIndex: 0,
        delta: 'Inspecting logs…',
        seq: 1,
      },
      'local',
    )
    expect(mapped?.value).toMatchObject({
      type: 'text_delta',
      delta: 'Inspecting logs…',
      commentary: true,
    })
    const blocks = updateBlocks(
      [],
      mapped!.value as Extract<
        typeof mapped extends { value: infer V } ? V : never,
        { type: 'text_delta' }
      >,
    )
    expect(blocks).toEqual([
      {
        type: 'text',
        text: 'Inspecting logs…',
        index: 0,
        commentary: true,
      },
    ])
    expect(splitCompletedBlocks(blocks).shouldRollup).toBe(false)
  })

  test('renders split native reply with terminal-receipt tool hidden when closed and present once when opened', () => {
    const part1: Message = {
      id: 'ext-1',
      sessionId: 's1',
      runId: 'r4',
      role: 'assistant',
      text: '',
      createdAt: '2026-12-16T00:00:01.000Z',
      nativePart: { runId: 'r4', final: false },
      blocks: [
        {
          type: 'text',
          text: 'Checking terminal state.',
          index: 0,
          commentary: true,
        },
      ],
    }
    const part2: Message = {
      id: 'ext-2',
      sessionId: 's1',
      runId: 'r4',
      role: 'assistant',
      text: 'Final answer after terminal tool.',
      createdAt: '2026-12-16T00:00:02.000Z',
      nativePart: { runId: 'r4', final: true },
      tools: [
        {
          id: 'term-tool-1',
          name: 'commandExecution',
          input: 'git status',
          status: 'done',
        },
      ],
      blocks: [
        { type: 'tool', id: 'term-tool-1' },
        { type: 'text', text: 'Final answer after terminal tool.', index: 1 },
      ],
    }
    const [combined] = groupNativeReplies([part1, part2])
    expect(combined).toBeDefined()

    const actionsForPart = (id: string) =>
      createElement('span', { 'data-action-for': id }, `act-${id}`)

    const closedHtml = renderToStaticMarkup(
      createElement(MessageView, {
        message: combined!,
        actionsForPart,
      }),
    )
    expect(closedHtml).toContain('data-turn-rollup="true"')
    expect(closedHtml).toContain('Ran 1 command')
    expect(closedHtml).toContain('Final answer after terminal tool.')
    expect(closedHtml).not.toContain('data-tool-name=')
    expect(closedHtml).toContain('data-message-id="ext-2"')
    expect(closedHtml).toContain('data-reading-id="ext-2"')
    expect(closedHtml).toContain('data-action-for="ext-2"')

    const openedHtml = renderToStaticMarkup(
      createElement(MessageView, {
        message: combined!,
        actionsForPart,
        partAnchor: { id: 'ext-1', ref: null },
      }),
    )
    const toolMatches =
      openedHtml.match(/data-tool-name="commandExecution"/g) ?? []
    expect(toolMatches).toHaveLength(1)
    expect(openedHtml).toContain('Checking terminal state.')
    expect(openedHtml).toContain('Final answer after terminal tool.')
    expect(openedHtml).toContain('data-message-id="ext-1"')
    expect(openedHtml).toContain('data-reading-id="ext-1"')
    expect(openedHtml).toContain('data-action-for="ext-1"')
    expect(openedHtml).toContain('data-message-id="ext-2"')
    expect(openedHtml).toContain('data-action-for="ext-2"')
  })

  test('does not drop tool calls from [non-commentary text, tool] parts and merges them into following rollup', () => {
    const toolCall: MessageToolCall = {
      id: 't-mid',
      name: 'commandExecution',
      input: 'pwd',
      status: 'done',
    }
    const part1: Message = {
      id: 'p1',
      sessionId: 's1',
      runId: 'r-mid',
      role: 'assistant',
      text: '',
      createdAt: '2026-12-16T00:00:01.000Z',
      nativePart: { runId: 'r-mid', final: false },
      blocks: [
        { type: 'text', text: 'Starting check.', index: 0, commentary: true },
      ],
    }
    const part2: Message = {
      id: 'p2',
      sessionId: 's1',
      runId: 'r-mid',
      role: 'assistant',
      text: 'Let me inspect the directory.',
      createdAt: '2026-12-16T00:00:02.000Z',
      nativePart: { runId: 'r-mid', final: true },
      tools: [toolCall],
      blocks: [
        { type: 'text', text: 'Let me inspect the directory.', index: 0 },
        { type: 'tool', id: 't-mid' },
      ],
    }
    const tailSegments = groupCompletedParts([part1, part2])
    expect(tailSegments.map((s) => s.kind)).toEqual(['plain', 'plain'])
    const tailHtml = renderToStaticMarkup(
      createElement(MessageView, {
        message: { ...part2, parts: [part1, part2] },
      }),
    )
    expect(tailHtml).toContain('data-tool-name="commandExecution"')

    const part3: Message = {
      id: 'p3',
      sessionId: 's1',
      runId: 'r-mid',
      role: 'assistant',
      text: 'Final answer.',
      createdAt: '2026-12-16T00:00:03.000Z',
      nativePart: { runId: 'r-mid', final: true },
    }
    const mergedParts = [
      part1,
      { ...part2, nativePart: { runId: 'r-mid', final: false } },
      part3,
    ]
    const mergedSegments = groupCompletedParts(mergedParts)
    expect(mergedSegments).toHaveLength(1)
    const seg = mergedSegments[0]!
    expect(seg.kind).toBe('rollup')
    if (seg.kind === 'rollup') {
      expect(seg.processParts.map((p) => p.id)).toEqual(['p1', 'p2'])
      expect(seg.answerPart.id).toBe('p3')
      expect(seg.toolCount).toBe(1)
    }
    const openedHtml = renderToStaticMarkup(
      createElement(MessageView, {
        message: { ...part3, parts: mergedParts },
        partAnchor: { id: 'p2', ref: null },
      }),
    )
    expect(
      openedHtml.match(/data-tool-name="commandExecution"/g) ?? [],
    ).toHaveLength(1)
  })

  test('aggregates part durations without double-counting answer tools or dropping missing-part tool durations', () => {
    const singleAnswerWithTool: Message = {
      id: 'a-single',
      sessionId: 's1',
      runId: 'r-dur-1',
      role: 'assistant',
      text: 'Done.',
      createdAt: '2026-12-16T00:00:01.000Z',
      nativePart: { runId: 'r-dur-1', final: true },
      durationMs: 1800,
      tools: [{ id: 't1', name: 'read', status: 'done', durationMs: 1200 }],
      blocks: [
        { type: 'tool', id: 't1' },
        { type: 'text', text: 'Done.', index: 0 },
      ],
    }
    const [singleSeg] = groupCompletedParts([singleAnswerWithTool])
    expect(
      singleSeg?.kind === 'rollup' ? singleSeg.durationMs : undefined,
    ).toBe(1800)

    const mixed = groupCompletedParts([
      {
        id: 'm1',
        sessionId: 's1',
        runId: 'r-dur-2',
        role: 'assistant',
        text: '',
        createdAt: '2026-12-16T00:00:01.000Z',
        nativePart: { runId: 'r-dur-2', final: false },
        durationMs: 3000,
        tools: [{ id: 'tm1', name: 'read', status: 'done', durationMs: 50 }],
      },
      {
        id: 'm2',
        sessionId: 's1',
        runId: 'r-dur-2',
        role: 'assistant',
        text: '',
        createdAt: '2026-12-16T00:00:02.000Z',
        nativePart: { runId: 'r-dur-2', final: false },
        tools: [{ id: 'tm2', name: 'read', status: 'done', durationMs: 2000 }],
      },
      {
        id: 'm3',
        sessionId: 's1',
        runId: 'r-dur-2',
        role: 'assistant',
        text: 'All set.',
        createdAt: '2026-12-16T00:00:03.000Z',
        nativePart: { runId: 'r-dur-2', final: true },
        durationMs: 1000,
      },
    ])
    expect(mixed[0]?.kind === 'rollup' ? mixed[0].durationMs : undefined).toBe(
      6000,
    )

    const reversed = groupCompletedParts([
      {
        id: 'rev1',
        sessionId: 's1',
        runId: 'r-dur-3',
        role: 'assistant',
        text: '',
        createdAt: '2026-12-16T00:00:01.000Z',
        nativePart: { runId: 'r-dur-3', final: false },
        tools: [{ id: 'tr1', name: 'read', status: 'done', durationMs: 500 }],
      },
      {
        id: 'rev2',
        sessionId: 's1',
        runId: 'r-dur-3',
        role: 'assistant',
        text: 'Done.',
        createdAt: '2026-12-16T00:00:02.000Z',
        nativePart: { runId: 'r-dur-3', final: true },
        durationMs: 1800,
        tools: [{ id: 'tr2', name: 'read', status: 'done', durationMs: 1200 }],
        blocks: [
          { type: 'tool', id: 'tr2' },
          { type: 'text', text: 'Done.', index: 0 },
        ],
      },
    ])
    expect(
      reversed[0]?.kind === 'rollup' ? reversed[0].durationMs : undefined,
    ).toBe(2300)
  })

  test('does not roll up a non-parts committed message while a tool is running or pending', () => {
    for (const status of ['running', 'pending'] as const) {
      const html = renderToStaticMarkup(
        createElement(MessageView, {
          message: {
            id: `active-${status}`,
            sessionId: 's1',
            role: 'assistant',
            text: 'Partial answer.',
            createdAt: '2026-12-16T00:00:01.000Z',
            tools: [{ id: 't1', name: 'bash', input: 'ls', status }],
            blocks: [
              { type: 'tool', id: 't1' },
              { type: 'text', text: 'Partial answer.', index: 0 },
            ],
          },
        }),
      )
      expect(html).not.toContain('data-turn-rollup="true"')
      expect(html).toContain(`data-tool-status="${status}"`)
    }
  })

  test('preserves mergedMessageIds, actions, rollup anchor expansion, and step durations for consecutive non-native steps', () => {
    const a1: Message = {
      id: 'a1',
      sessionId: 's1',
      runId: 'r-merge',
      role: 'assistant',
      text: 'Let me check.',
      durationMs: 3000,
      tools: [{ id: 't1', name: 'read', status: 'done', durationMs: 40 }],
      createdAt: '2026-12-16T00:00:01.000Z',
    }
    const a2: Message = {
      id: 'a2',
      sessionId: 's1',
      runId: 'r-merge',
      role: 'assistant',
      text: 'Final answer.',
      durationMs: 2000,
      createdAt: '2026-12-16T00:00:05.000Z',
    }
    const [merged] = groupNativeReplies([a1, a2])
    expect(merged?.id).toBe('a2')
    expect(merged?.mergedMessageIds).toEqual(['a1', 'a2'])
    expect(merged?.durationMs).toBe(5000)

    const [partial] = groupNativeReplies([
      { ...a1, durationMs: undefined },
      { ...a2, durationMs: 1200 },
    ])
    expect(partial?.durationMs).toBe(4000)

    const html = renderToStaticMarkup(
      createElement(MessageView, {
        message: merged!,
        partAnchor: { id: 'a1', ref: null },
        actionsForPart: (id) =>
          id === 'a1'
            ? createElement('span', { 'data-action-for': id }, 'branch-a1')
            : null,
      }),
    )
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('Let me check.')
    expect(html).toContain('data-action-for="a1"')
  })

  test('formats Direction 1B unified Thought + Commands labels and flattens nested rollups with 0ms history guardrails', () => {
    const mixedTools: MessageToolCall[] = [
      { id: 't1', name: 'post_message', status: 'done' },
      { id: 't2', name: 'swarm', input: 'dogfood2a', status: 'done' },
      {
        id: 't3',
        name: 'Bash',
        input: { command: 'gh pr checks' },
        status: 'done',
      },
    ]
    expect(formatCompactStepTools(mixedTools, false)).toBe(
      'Ran 1 command, 2 other steps',
    )
    expect(formatCompactStepTools(mixedTools, true)).toBe(
      'Running 1 command, 2 other steps',
    )
    expect(
      formatStepBlockLabel({
        tools: mixedTools,
        hasThinking: true,
        durationMs: 23_000,
      }),
    ).toBe('Thought for 23s · Ran 1 command, 2 other steps')
    expect(
      formatStepBlockLabel({
        tools: mixedTools,
        hasThinking: true,
      }),
    ).toBe('Thought · Ran 1 command, 2 other steps')
    expect(
      formatStepBlockLabel({
        tools: [],
        hasThinking: true,
        durationMs: 8_000,
      }),
    ).toBe('Thought for 8s')
    expect(
      formatStepBlockLabel({
        tools: mixedTools,
        hasThinking: false,
      }),
    ).toBe('Ran 1 command, 2 other steps')
    expect(
      formatStepBlockLabel({
        tools: mixedTools,
        hasThinking: true,
        live: true,
      }),
    ).toBe('Thought · Running 1 command, 2 other steps…')

    // Flat merged block: single click reveals thought prose + all 3 tool rows directly
    // (zero nested ToolGroupRow, zero nested ThinkingBlock toggle, zero data-live-enter on history).
    const flatOpenHtml = renderToStaticMarkup(
      createElement(MessageView, {
        message: {
          id: 'm-flat-1',
          sessionId: 's-flat',
          role: 'assistant',
          text: 'Final summary answer.',
          thinking: 'All primary build checks passed.',
          durationMs: 23_000,
          createdAt: '2026-12-18T12:00:00.000Z',
          mergedMessageIds: ['m-flat-0', 'm-flat-1'],
          tools: mixedTools,
          blocks: [
            { type: 'thinking', text: 'All primary build checks passed.' },
            { type: 'tool', id: 't1' },
            { type: 'tool', id: 't2' },
            { type: 'tool', id: 't3' },
            { type: 'text', text: 'Final summary answer.' },
          ],
        },
        partAnchor: { id: 'm-flat-0', ref: null },
      }),
    )
    expect(flatOpenHtml).toContain('data-turn-rollup="true"')
    expect(flatOpenHtml).toContain('data-step-block="true"')
    expect(flatOpenHtml).toContain('data-thinking-session="s-flat"')
    expect(flatOpenHtml).toContain(
      'Thought for 23s · Ran 1 command, 2 other steps',
    )
    expect(flatOpenHtml).toContain('All primary build checks passed.')
    expect(flatOpenHtml).toContain('data-tool-name="post_message"')
    expect(flatOpenHtml).toContain('data-tool-name="swarm"')
    expect(flatOpenHtml).toContain('data-tool-name="Bash"')
    expect(flatOpenHtml).not.toContain('data-tool-group=')
    expect(flatOpenHtml).not.toContain('data-thinking-active=')
    expect(flatOpenHtml).not.toContain('data-live-enter="true"')

    // Collapsible `instant` prop forces 0ms data-instant when open and immediate null detach when closed.
    const instantOpen = renderToStaticMarkup(
      createElement(
        Collapsible,
        { open: true, instant: true },
        createElement('div', null, 'body'),
      ),
    )
    expect(instantOpen).toContain('data-instant="true"')
    const instantClosed = renderToStaticMarkup(
      createElement(
        Collapsible,
        { open: false, instant: true },
        createElement('div', null, 'body'),
      ),
    )
    expect(instantClosed).toBe('')
  })

  test('displays single unclassified MCP/custom/camelCase tool real name instead of opaque "1 other step"', () => {
    expect(prettyStepToolName('mcp__linear__get_issue')).toBe('Get issue')
    expect(prettyStepToolName('default_api:read_resource')).toBe(
      'Read resource',
    )
    expect(prettyStepToolName('fetchDocument')).toBe('Fetch document')
    expect(prettyStepToolName('getPRStatus')).toBe('Get PR status')
    expect(prettyStepToolName('slack.post_message')).toBe('Slack post message')

    const mcpTool: MessageToolCall = {
      id: 'm1',
      name: 'mcp__linear__get_issue',
      input: { issue: 'LIN-42' },
      status: 'done',
    }
    expect(formatCompactStepTools([mcpTool], false)).toBe('Get issue LIN-42')
    expect(formatCompactStepTools([mcpTool], true)).toBe('Get issue LIN-42')
    expect(formatStepBlockLabel({ tools: [mcpTool], hasThinking: true })).toBe(
      'Thought · Get issue LIN-42',
    )

    const withSilentTodo: MessageToolCall[] = [
      { id: 'td1', name: 'todo', status: 'done' },
      {
        id: 'c1',
        name: 'fetchDocument',
        input: { title: 'Q4 Spec' },
        status: 'done',
      },
    ]
    expect(formatCompactStepTools(withSilentTodo, false)).toBe(
      'Fetch document Q4 Spec',
    )
    expect(summarizeToolGroup(withSilentTodo).label).toBe(
      'Fetch document Q4 Spec',
    )
  })
})
