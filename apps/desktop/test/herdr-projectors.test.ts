import { describe, expect, test } from 'bun:test'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import { buildHerdrSidebarTree } from '../src/main/herdr/projectors/sidebar-tree.ts'
import {
  mergeCanonicalDisplayMessages,
  projectCanonicalTurns,
} from '../src/main/herdr/projectors/turn-merge.ts'
import { buildHerdrSidebarModel } from '../src/renderer/herdr/herdr-sidebar-model.ts'
import { findNextAttentionAgent } from '../src/renderer/herdr/herdr-sidebar-sort.ts'
import { herdrTabPanesForTerminal } from '../src/renderer/herdr/herdr-tab-panes.ts'
import { mergeHerdrAssistantTurns } from '../src/renderer/herdr/herdr-turn-merge.ts'
import type { Message } from '../src/shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: `Title ${address}`,
    labels: {},
    argv: ['claude'],
    cwd: '/repo/app',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'done', app: 'claude' },
    status_ms: 1_700_000_000_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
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
})
