import { describe, expect, test } from 'bun:test'
import {
  getHerdrApproval,
  type HerdrApprovalClient,
  resolveHerdrApproval,
} from '../src/main/herdr/approval-service.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import { buildHerdrSidebarModel } from '../src/renderer/herdr/herdr-sidebar-model.ts'
import { findNextAttentionAgent } from '../src/renderer/herdr/herdr-sidebar-sort.ts'
import { herdrTabPanesForTerminal } from '../src/renderer/herdr/herdr-tab-panes.ts'
import { mergeHerdrAssistantTurns } from '../src/renderer/herdr/herdr-turn-merge.ts'
import type { Message } from '../src/shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import { enrichApprovalSnapshot } from '../src/shared/herdr-approval-scroll.ts'
import { buildHerdrSidebarTree } from '../src/shared/herdr-projectors/sidebar-tree.ts'
import {
  mergeCanonicalDisplayMessages,
  projectCanonicalTurns,
  withCanonicalTurns,
} from '../src/shared/herdr-projectors/turn-merge.ts'
import {
  HerdrApprovalSnapshotSchema,
  HerdrReadResultSchema,
  HerdrTranscriptStateSchema,
} from '../src/shared/protocol/herdr-wire-schemas.ts'
import { makeTerminal as makeBaseTerminal } from './support/fixtures.ts'

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine: null,
    title: `Title ${address}`,
    argv: ['claude'],
    cwd: '/repo/app',
    pid: 100,
    status: { state: 'done', app: 'claude' },
    status_ms: 1_700_000_000_000,
    identity: `id-${address}`,
    ...overrides,
  })
}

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

  test('matches renderer #1074 duplicate-tool-receipt merging and blocks-thinking/unseen-tool turn boundaries', () => {
    // 1. Duplicate tool receipt (status update for already-seen tool ID) after sealed final answer must merge into turn 1.
    const dupReceiptMessages: Message[] = [
      {
        id: 'a-sealed',
        sessionId: 's-dup',
        role: 'assistant',
        text: 'Done.',
        tools: [{ id: 't1', name: 'bash', status: 'running' }],
        blocks: [
          { type: 'tool', id: 't1' },
          { type: 'text', text: 'Done.' },
        ],
        createdAt: '2026-12-20T12:00:01.000Z',
      },
      {
        id: 'a-receipt',
        sessionId: 's-dup',
        role: 'assistant',
        text: '',
        tools: [{ id: 't1', name: 'bash', status: 'done', output: 'ok' }],
        createdAt: '2026-12-20T12:00:02.000Z',
      },
    ]
    const rendererDup = mergeHerdrAssistantTurns(dupReceiptMessages)
    const canonicalDup = mergeCanonicalDisplayMessages(dupReceiptMessages)
    expect(rendererDup).toHaveLength(1)
    expect(canonicalDup.map((m) => m.id)).toEqual(rendererDup.map((m) => m.id))
    expect(canonicalDup[0]!.mergedMessageIds).toEqual(['a-sealed', 'a-receipt'])
    expect(canonicalDup[0]!.tools?.[0]?.status).toBe('done')
  })

  test('matches renderer #1074 blocks-thinking and unseen-tool turn boundaries with trailing images', () => {
    const imgRef = { kind: 'message' as const, messageId: 'e-img-2', part: 0 }

    // Trailing message with blocks-based thinking + image after sealed final answer must start a new turn.
    const blocksThinkingMessages: Message[] = [
      {
        id: 'a-first',
        sessionId: 's-th',
        role: 'assistant',
        text: 'First answer.',
        createdAt: '2026-12-20T12:00:01.000Z',
      },
      {
        id: 'e-img-2',
        sessionId: 's-th',
        role: 'assistant',
        text: '',
        blocks: [
          { type: 'thinking', text: 'Next turn reasoning in blocks' },
          {
            type: 'image',
            index: 0,
            image: { name: 'next.png', ref: imgRef },
          },
        ],
        createdAt: '2026-12-20T12:00:05.000Z',
      },
    ]
    const rendererTh = mergeHerdrAssistantTurns(blocksThinkingMessages)
    const canonicalTh = mergeCanonicalDisplayMessages(blocksThinkingMessages)
    expect(rendererTh).toHaveLength(2)
    expect(canonicalTh.map((m) => m.id)).toEqual(rendererTh.map((m) => m.id))

    // 3. Trailing message with an unseen block tool + image after sealed final answer must start a new turn.
    const blocksToolMessages: Message[] = [
      {
        id: 'a-base',
        sessionId: 's-tool',
        role: 'assistant',
        text: 'Base answer.',
        createdAt: '2026-12-20T12:00:01.000Z',
      },
      {
        id: 'e-img-2',
        sessionId: 's-tool',
        role: 'assistant',
        text: '',
        blocks: [
          { type: 'tool', id: 't-unseen' },
          {
            type: 'image',
            index: 0,
            image: { name: 'next2.png', ref: imgRef },
          },
        ],
        createdAt: '2026-12-20T12:00:05.000Z',
      },
    ]
    const rendererTool = mergeHerdrAssistantTurns(blocksToolMessages)
    const canonicalTool = mergeCanonicalDisplayMessages(blocksToolMessages)
    expect(rendererTool).toHaveLength(2)
    expect(canonicalTool.map((m) => m.id)).toEqual(
      rendererTool.map((m) => m.id),
    )
  })

  test('projects turnChanges, askCards, systemNotice, chatBusyUntilMs, and subagents on CanonicalTurn & HerdrTranscriptState', () => {
    const messages: Message[] = [
      {
        id: 'sys-compact',
        sessionId: 's-proj',
        role: 'system',
        text: 'Context compacted\n\nSummarized earlier turns cleanly.',
        createdAt: '2026-12-31T10:00:00.000Z',
      },
      {
        id: 'herdr-slash-echo:1:cost',
        sessionId: 's-proj',
        role: 'system',
        text: '/cost\n\nTotal cost: $0.12',
        createdAt: '2026-12-31T10:00:05.000Z',
      },
      {
        id: 'u-1',
        sessionId: 's-proj',
        role: 'user',
        text: 'Refactor module and confirm scope',
        createdAt: '2026-12-31T10:01:00.000Z',
      },
      {
        id: 'a-1',
        sessionId: 's-proj',
        role: 'assistant',
        text: 'Updated files and audited subagent.',
        createdAt: '2026-12-31T10:01:10.000Z',
        tools: [
          {
            id: 't-edit',
            name: 'edit_file',
            status: 'done',
            input: {
              file_path: '/repo/app/src/core.ts',
              old_string: 'const a = 1\nconst b = 2',
              new_string: 'const a = 1\nconst b = 20\nconst c = 30',
            },
          },
          {
            id: 't-create',
            name: 'create_file',
            status: 'done',
            input: {
              path: '/repo/app/src/new.ts',
              content: 'export const ok = true\n',
            },
          },
          {
            id: 't-ask',
            name: 'AskUserQuestion',
            status: 'done',
            input: {
              questions: [
                {
                  question: 'Approve rollout?',
                  header: 'Rollout',
                  multiSelect: false,
                  options: [
                    {
                      label: 'Ship now (Recommended)',
                      description: 'Default',
                    },
                    { label: 'Wait', description: 'Hold' },
                  ],
                },
              ],
            },
            output: JSON.stringify({
              answers: { 'Approve rollout?': 'Ship now (Recommended)' },
            }),
          },
          {
            id: 't-sub',
            name: 'Agent',
            status: 'running',
            input: {
              description: 'Audit build scripts',
              subagent_type: 'Explore',
              prompt: 'Check scripts/quality-check.ts',
            },
          },
        ],
        blocks: [
          { type: 'tool', id: 't-edit' },
          { type: 'tool', id: 't-create' },
          { type: 'tool', id: 't-ask' },
          { type: 'tool', id: 't-sub' },
        ],
      },
      {
        id: 'a-1-done',
        sessionId: 's-proj',
        role: 'assistant',
        text: 'Updated files and audited subagent.',
        createdAt: '2026-12-31T10:01:12.000Z',
        tools: [
          {
            id: 't-sub',
            name: 'Agent',
            status: 'done',
            durationMs: 1_800,
            output: 'All checks passed.',
          },
        ],
        blocks: [
          { type: 'tool', id: 't-sub' },
          { type: 'text', text: 'Updated files and audited subagent.' },
        ],
      },
      {
        id: 'u-2',
        sessionId: 's-proj',
        role: 'user',
        text: 'Now run verification',
        createdAt: '2026-12-31T10:02:00.000Z',
      },
    ]

    const projected = withCanonicalTurns(
      {
        terminal: 't-proj',
        binding: {
          kind: 'file',
          engine: 'claude',
          path: '/tmp/s-proj.jsonl',
          sessionId: 's-proj',
          source: 'label',
        },
        messages,
        hasEarlier: false,
        totalLines: messages.length,
      },
      { workspaceCwd: '/repo/app' },
    )

    // Wire schema validation guarantees generated Swift Codable parity.
    const parsed = HerdrTranscriptStateSchema.parse(projected)
    expect(parsed.chatBusyUntilMs).toBe(
      Date.parse('2026-12-31T10:02:00.000Z') + 10 * 60_000,
    )

    // Subagent projection
    expect(parsed.subagents).toHaveLength(1)
    expect(parsed.subagents?.[0]).toMatchObject({
      id: 'tool:t-sub',
      toolUseId: 't-sub',
      title: 'Audit build scripts',
      agentKind: 'Explore',
      status: 'done',
      prompt: 'Check scripts/quality-check.ts',
      output: 'All checks passed.',
      durationMs: 1_800,
    })

    const turns = parsed.canonicalTurns!
    // System notices
    expect(turns[0]?.systemNotice).toEqual({
      kind: 'compacted',
      summary: 'Summarized earlier turns cleanly.',
    })
    expect(turns[1]?.systemNotice).toEqual({
      kind: 'command_echo',
      command: '/cost',
      output: 'Total cost: $0.12',
      isEphemeral: true,
    })

    // Turn file changes + Myers diff preview lines + relative display paths
    const assistantTurn = turns[3]!
    expect(assistantTurn.turnChanges).toBeDefined()
    expect(assistantTurn.turnChanges?.totalAdded).toBe(3)
    expect(assistantTurn.turnChanges?.totalRemoved).toBe(1)
    expect(
      assistantTurn.turnChanges?.files.map((f) => ({
        rel: f.displayRel,
        dir: f.displayDir,
        base: f.displayBase,
        added: f.added,
        removed: f.removed,
      })),
    ).toEqual([
      {
        rel: 'src/core.ts',
        dir: 'src',
        base: 'core.ts',
        added: 2,
        removed: 1,
      },
      {
        rel: 'src/new.ts',
        dir: 'src',
        base: 'new.ts',
        added: 1,
        removed: 0,
      },
    ])
    expect(assistantTurn.turnChanges?.files[0]?.hunks[0]?.previewLines).toEqual(
      [
        { kind: 'context', text: 'const a = 1' },
        { kind: 'remove', text: 'const b = 2' },
        { kind: 'add', text: 'const b = 20' },
        { kind: 'add', text: 'const c = 30' },
      ],
    )

    // Ask cards projected onto the step group
    const stepSeg = assistantTurn.segments.find((s) => s.kind === 'steps')
    expect(stepSeg?.kind).toBe('steps')
    if (stepSeg?.kind === 'steps') {
      expect(stepSeg.group.askCards).toHaveLength(1)
      expect(stepSeg.group.askCards?.[0]).toMatchObject({
        id: 't-ask',
        toolName: 'AskUserQuestion',
        state: 'answered',
      })
      expect(stepSeg.group.askCards?.[0]?.rows[0]?.selected).toEqual([
        'Ship now (Recommended)',
      ])
      expect(
        stepSeg.group.askCards?.[0]?.rows[0]?.question.options[0],
      ).toMatchObject({
        displayLabel: 'Ship now',
        recommended: true,
      })
    }

    // Completed assistant turn clears chatBusyUntilMs
    const settled = withCanonicalTurns({
      terminal: 't-proj',
      binding: { kind: 'none', reason: 'not_found' },
      messages: messages.slice(0, 5),
      hasEarlier: false,
      totalLines: 5,
    })
    expect(settled.chatBusyUntilMs).toBeUndefined()

    // Large common prefix (>400 unchanged lines) still surfaces the changed tail lines in previewLines.
    const commonPrefix = Array.from(
      { length: 450 },
      (_, idx) => `const unchanged_${idx} = ${idx}`,
    )
    const commonSuffix = Array.from(
      { length: 450 },
      (_, idx) => `const tail_${idx} = ${idx}`,
    )
    const [deepEditTurn] = projectCanonicalTurns(
      [
        {
          id: 'a-deep-edit',
          sessionId: 's-proj',
          role: 'assistant',
          text: 'Updated line 451.',
          createdAt: '2026-12-31T10:03:00.000Z',
          tools: [
            {
              id: 't-deep-edit',
              name: 'edit_file',
              status: 'done',
              input: {
                file_path: '/repo/app/src/large.ts',
                old_string: [
                  ...commonPrefix,
                  'const target = "old"',
                  ...commonSuffix,
                ].join('\n'),
                new_string: [
                  ...commonPrefix,
                  'const target = "new"',
                  ...commonSuffix,
                ].join('\n'),
              },
            },
          ],
          blocks: [{ type: 'tool', id: 't-deep-edit' }],
        },
      ],
      { workspaceCwd: '/repo/app' },
    )
    expect(deepEditTurn?.turnChanges?.files[0]?.hunks[0]?.previewLines).toEqual(
      [
        { kind: 'context', text: 'const unchanged_448 = 448' },
        { kind: 'context', text: 'const unchanged_449 = 449' },
        { kind: 'remove', text: 'const target = "old"' },
        { kind: 'add', text: 'const target = "new"' },
        { kind: 'context', text: 'const tail_0 = 0' },
        { kind: 'context', text: 'const tail_1 = 1' },
      ],
    )
  })
})

describe('host canonical sidebar tree projector & launchAgent intent', () => {
  test('projects machine/space grouping, scalar sort keys, pane tabs, and attention cycle identically to renderer', () => {
    const tWaiting = makeTerminal('t-wait', {
      engine: 'claude',
      title: 'Claude Code · Auth fix',
      status: { state: 'blocked', app: 'claude' },
      status_ms: 2_000,
      labels: { 'herdr.space': 'sp1' },
    })
    const tUnread = makeTerminal('t-unread', {
      engine: 'agy',
      title: 'Build feature',
      status: { state: 'done', app: 'agy' },
      status_ms: 3_000,
      turn: 3,
      labels: { 'herdr.space': 'sp1', 'herdr.seen': '1' },
    })
    const tShell = makeTerminal('t-shell', {
      engine: 'zsh',
      argv: ['zsh'],
      title: 'zsh',
      status: { state: 'done', app: 'zsh' },
      labels: { 'herdr.space': 'sp1' },
    })
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/herdr.sock',
      version: '1.0',
      coreName: 'herdr',
      features: [],
      terminals: [tWaiting, tUnread, tShell],
      machines: [],
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp1',
              name: 'vela',
              folder: '/repo/app',
              tabs: [
                { id: 'tab1', name: 'Pane', terminals: ['t-wait', 't-unread'] },
                { id: 'tab2', name: 'Shell', terminals: ['t-shell'] },
              ],
            },
          ],
        },
      },
      templates: [],
      herdrAppAvailable: true,
      sessionTitles: {},
    }

    const legacyModel = buildHerdrSidebarModel(snapshot)
    const tree = buildHerdrSidebarTree(snapshot)
    expect(tree.totalLive).toBe(legacyModel.totalLive)
    expect(tree.machines).toHaveLength(1)
    expect(
      tree.machines[0]!.spaces[0]!.items.map((i) => i.terminal.address),
    ).toEqual(['t-wait', 't-unread'])
    expect(tree.machines[0]!.spaces[0]!.items[0]!.attentionRank).toBe(0)
    expect(tree.machines[0]!.spaces[0]!.items[0]!.activityMs).toBe(2_000)
    expect(tree.machines[0]!.spaces[0]!.items[1]!.attentionRank).toBe(2)
    expect(tree.machines[0]!.spaces[0]!.items[1]!.paneDepth).toBe(1)
    expect(tree.machines[0]!.spaces[0]!.terminals.map((i) => i.kind)).toEqual([
      'shell',
    ])
    expect(tree.attentionAddresses).toEqual(['t-wait', 't-unread'])
    expect(tree.tabPanesByAddress['t-wait']?.map((p) => p.address)).toEqual([
      't-wait',
      't-unread',
    ])

    const enriched: HerdrSnapshot = { ...snapshot, sidebarTree: tree }
    expect(findNextAttentionAgent(enriched)).toBe('t-wait')
    expect(findNextAttentionAgent(enriched, 't-wait')).toBe('t-unread')
    expect(herdrTabPanesForTerminal(tWaiting, enriched)).toEqual(
      tree.tabPanesByAddress['t-wait']!,
    )
  })

  test('dispatches launchAgent intents through ADAPTER_REGISTRY argv and bypass permissions', async () => {
    const capturedRuns: unknown[] = []
    const client = {
      getSnapshot: () => ({
        connection: 'connected' as const,
        socketPath: '/tmp/herdr.sock',
        version: '1.0',
        coreName: 'herdr',
        features: [],
        terminals: [],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
      }),
      run: async (input: unknown) => {
        capturedRuns.push(input)
        return makeTerminal('t-new')
      },
      get: async () => makeTerminal('t-new'),
      label: async () => makeTerminal('t-new'),
    } as unknown as Parameters<typeof dispatchHerdrRequest>[0]

    const sender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }

    await dispatchHerdrRequest(
      client,
      new SeenTracker(),
      new HerdrAttachRegistry(),
      sender,
      {
        method: 'launchAgent',
        intent: {
          agent: 'agy',
          folder: '/repo/app',
          name: 'agent-1',
          firstMessage: 'Inspect failures',
          bypassPermissions: true,
        },
      },
    )

    expect(capturedRuns).toHaveLength(1)
    expect(capturedRuns[0]).toMatchObject({
      argv: [
        'agy',
        '--dangerously-skip-permissions',
        '--prompt-interactive=Inspect failures',
      ],
      cwd: '/repo/app',
      name: 'agent-1',
      keep: true,
      labels: {
        'herdr.seen': '0',
        'vela.gui': '1',
      },
    })
  })

  test('enriches HerdrApprovalSnapshot with scroll-window merge, askIdentityKey, formattedCommand, and readScreen plainText', async () => {
    const blockedTerminal = makeTerminal('t-app', {
      engine: 'claude',
      turn: 7,
      status: { state: 'blocked', app: 'claude-code', kind: 'permission' },
      foreground: {
        pid: 500,
        name: 'claude',
        argv: ['claude'],
        cwd: '/repo/app',
      },
    })
    const screens = [
      [
        'Select target environment?',
        '❯ 1. Staging',
        '  2. Production',
        '  3. Type something...',
        '  … +1 more',
        'Enter to select · ↑/↓ to navigate · Esc to cancel',
      ].join('\n'),
      [
        'Select target environment?',
        '  ↑ 2. Production',
        '  3. Type something...',
        '❯ 4. Canary',
        'Enter to select · ↑/↓ to navigate · Esc to cancel',
      ].join('\n'),
    ]
    let screenIdx = 0
    const approvalClient: HerdrApprovalClient = {
      getSnapshot: () => ({
        connection: 'connected',
        socketPath: '/tmp/herdr.sock',
        version: '1.0',
        coreName: 'herdr',
        features: [],
        terminals: [blockedTerminal],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
      }),
      get: async () => blockedTerminal,
      readScreen: async () => ({
        text: screens[Math.min(screenIdx++, screens.length - 1)]!,
        complete: true,
        how: 'screen',
        why: 'blocked',
      }),
      send: async () => ({ turn: 7, started: true, status: 'working' }),
      keys: async () => ({ turn: 7, status: 'working' }),
      attach: async () => {
        throw new Error('attach unused')
      },
    }

    const first = HerdrApprovalSnapshotSchema.parse(
      await getHerdrApproval(approvalClient, 't-app'),
    )
    expect(first.askIdentityKey).toBeTruthy()
    expect(
      first.parsed.options?.find((o) => o.label === 'Type something...')
        ?.isFreeTextPlaceholder,
    ).toBe(true)
    expect(first.parsed.options?.[0]?.isFreeTextPlaceholder).toBeUndefined()

    const cmdEnriched = HerdrApprovalSnapshotSchema.parse(
      enrichApprovalSnapshot({
        ...first,
        parsed: {
          ...first.parsed,
          context: {
            title: 'Bash',
            detail: [],
            notes: [],
            command:
              '\tgit diff --stat apps/desktop/src/shared/display-projection/index.ts apps/desktop/src/shared/herdr-approval-scroll.ts',
            clipped: true,
          },
        },
      }),
    )
    expect(cmdEnriched.parsed.context?.formattedCommand).toStartWith('⋯\n    ')
    expect(cmdEnriched.parsed.context?.commandDisplayRows).toBeGreaterThan(2)

    // Second read after scrolling down merges option 1 from cache and preserves askIdentityKey.
    const second = HerdrApprovalSnapshotSchema.parse(
      await getHerdrApproval(approvalClient, 't-app'),
    )
    expect(second.askIdentityKey).toBe(first.askIdentityKey)
    expect(second.parsed.options?.map((o) => o.label)).toEqual([
      'Staging',
      'Production',
      'Type something...',
      'Canary',
    ])
    expect(second.parsed.options?.[3]?.selected).toBe(true)

    // Resolving approval clears the scroll cache cleanly.
    const resolved = await resolveHerdrApproval(approvalClient, {
      terminal: 't-app',
      expectedForegroundPid: 500,
      expectedTurn: 7,
      action: { kind: 'keys', keys: ['4', 'enter'] },
    })
    expect(resolved.ok).toBe(true)

    // Unstyled readScreen populates ANSI-stripped plainText on the wire.
    const ansiClient = {
      ...approvalClient,
      readScreen: async () => ({
        text: '\u001b[32mPASS\u001b[0m \u001b]8;;https://example.com\u0007report\u001b]8;;\u0007',
        complete: true,
        how: 'screen',
        why: null,
      }),
    } as unknown as Parameters<typeof dispatchHerdrRequest>[0]
    const readRes = HerdrReadResultSchema.parse(
      await dispatchHerdrRequest(
        ansiClient,
        new SeenTracker(),
        new HerdrAttachRegistry(),
        { id: 1, isDestroyed: () => false, sendEvent: () => {} },
        { method: 'readScreen', terminal: 't-app', styled: false },
      ),
    )
    expect(readRes.plainText).toBe('PASS report')
  })
})
