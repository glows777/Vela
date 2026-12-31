import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { ProjectMessageComposer } from '../../src/renderer/projects/project-message-controls.tsx'
import { ProjectMessageStream } from '../../src/renderer/projects/project-message-stream.tsx'
import {
  applyProjectMessageEvent,
  getProjectMessagesSnapshotForTest,
  projectMessageFeedKey,
  resetProjectMessagesStoreForTest,
} from '../../src/renderer/projects/project-messages-store.ts'
import {
  findRetryableHumanPrompt,
  isProjectStreamWorking,
  ProjectTurnStatusBar,
} from '../../src/renderer/projects/project-turn-status-bar.tsx'
import {
  applyProjectsBridgeEvent,
  resetProjectsStoreForTest,
} from '../../src/renderer/projects/projects-store.ts'
import type { HerdrTerminal } from '../../src/shared/herdr.ts'
import type { ProjectMessage } from '../../src/shared/projects.ts'

afterEach(() => {
  applyLocalePreference('en', undefined, false)
  resetProjectsStoreForTest()
  resetProjectMessagesStoreForTest()
})

function makeLiveTerminal(
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const now = Date.now()
  return {
    address: 'local/m1',
    machine: null,
    engine: 'claude',
    name: 'main',
    title: 'Main',
    labels: {},
    argv: ['claude'],
    cwd: '/tmp',
    state: 'live',
    created_ms: now - 600_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'working', app: 'claude' },
    status_ms: now - 2_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'id-m1',
    ...overrides,
  }
}

describe('Projects v3 live turn status, collapsed inter-agent rows & unified composer regressions', () => {
  test('ProjectTurnStatusBar renders live working/quiet-end/error states bilingually and store tracks turnStatus monotonically', () => {
    const baseStatus = {
      projectSlug: 'vela-core',
      target: 'channel',
      phase: 'working' as const,
      wakeId: 'wake_1',
      startedAt: Date.now() - 4_000,
      updatedAt: 2_000,
    }

    applyProjectMessageEvent({
      type: 'project_turn_state_changed',
      projectSlug: 'vela-core',
      target: 'channel',
      status: baseStatus,
    })
    applyProjectMessageEvent({
      type: 'project_turn_state_changed',
      projectSlug: 'vela-core',
      target: 'channel',
      status: { ...baseStatus, phase: 'waking', updatedAt: 1_000 },
    })
    expect(
      getProjectMessagesSnapshotForTest().turnStatusByKey['vela-core:channel']
        ?.phase,
    ).toBe('working')

    applyLocalePreference('en', undefined, false)
    const workingHtml = renderToStaticMarkup(
      createElement(ProjectTurnStatusBar, {
        target: 'channel',
        turnStatus: baseStatus,
      }),
    )
    expect(workingHtml).toContain('data-project-turn-status="working"')
    expect(workingHtml).toContain('Working…')

    const silentHtml = renderToStaticMarkup(
      createElement(ProjectTurnStatusBar, {
        target: 'channel',
        turnStatus: {
          ...baseStatus,
          phase: 'silent',
          durationMs: 3_000,
        },
        onOpenSession: () => {},
      }),
    )
    expect(silentHtml).toContain('data-project-turn-status="silent"')
    expect(silentHtml).toContain('No reply needed')
    expect(silentHtml).toContain('View Session')

    const completedHtml = renderToStaticMarkup(
      createElement(ProjectTurnStatusBar, {
        target: 'channel',
        turnStatus: {
          ...baseStatus,
          phase: 'completed',
          durationMs: 12_000,
        },
        lastMessageIsAgent: true,
      }),
    )
    expect(completedHtml).toContain('data-project-turn-status="completed"')
    expect(completedHtml).toContain('12s')

    const errorHtml = renderToStaticMarkup(
      createElement(ProjectTurnStatusBar, {
        target: 'channel',
        turnStatus: {
          ...baseStatus,
          phase: 'error',
          error: 'Coordinator exited with signal 15',
        },
        onRetry: () => {},
        onOpenSession: () => {},
      }),
    )
    expect(errorHtml).toContain('data-project-turn-error="true"')
    expect(errorHtml).toContain('Coordinator exited with signal 15')
    expect(errorHtml).toContain('data-project-turn-retry="true"')

    applyLocalePreference('zh-Hans', undefined, false)
    const zhHoldingHtml = renderToStaticMarkup(
      createElement(ProjectTurnStatusBar, {
        target: 'channel',
        turnStatus: { ...baseStatus, phase: 'holding' },
      }),
    )
    expect(zhHoldingHtml).toContain('已暂存进展')
  })

  test('ProjectMessageStream default-collapses Main <-> Thread inter-agent messages while keeping human and direct replies expanded', () => {
    applyLocalePreference('en', undefined, false)
    const threadMsgs: ProjectMessage[] = [
      {
        id: 'm_relay',
        projectSlug: 'vela-core',
        target: 'th-1',
        author: { kind: 'coordinator' },
        content: '## Detailed Relay Brief\nPlease design the gateway v7 plan.',
        timestamp: 1_000,
        attachedOutputs: [
          { kind: 'file', label: 'spec.md', pathOrUrl: '/tmp/spec.md' },
        ],
      },
      {
        id: 'm_worker',
        projectSlug: 'vela-core',
        target: 'th-1',
        author: { kind: 'thread', threadId: 'th-1', threadTitle: 'Gateway v7' },
        content: 'I reviewed the gateway brief and drafted the plan.',
        timestamp: 2_000,
      },
      {
        id: 'm_human',
        projectSlug: 'vela-core',
        target: 'th-1',
        author: { kind: 'human' },
        content: 'Looks solid, proceed.',
        timestamp: 3_000,
      },
    ]

    const threadHtml = renderToStaticMarkup(
      createElement(ProjectMessageStream, {
        projectSlug: 'vela-core',
        target: 'th-1',
        messages: threadMsgs,
        hasMore: false,
        loading: false,
        loadingEarlier: false,
        loaded: true,
        error: null,
      }),
    )
    expect(threadHtml).toContain('data-project-relay-collapsed="true"')
    expect(threadHtml).toContain('data-project-relay-toggle="m_relay"')
    expect(threadHtml).toContain('aria-expanded="false"')
    expect(threadHtml).toContain('Detailed Relay Brief')
    expect(threadHtml).toContain('1 attachment')
    expect(threadHtml).toContain('data-find-revealable="true"')
    expect(threadHtml).toContain('data-open="false"')
    expect(threadHtml).toContain('aria-hidden="true"')
    expect(threadHtml).not.toContain('data-project-relay-toggle="m_worker"')
    expect(threadHtml).not.toContain('data-project-relay-toggle="m_human"')
    expect(threadHtml).toContain(
      'I reviewed the gateway brief and drafted the plan.',
    )

    const channelHtml = renderToStaticMarkup(
      createElement(ProjectMessageStream, {
        projectSlug: 'vela-core',
        target: 'channel',
        messages: [
          {
            id: 'm_from_thr',
            projectSlug: 'vela-core',
            target: 'channel',
            author: {
              kind: 'thread',
              threadId: 'th-1',
              threadTitle: 'Gateway v7',
            },
            content: 'Completed benchmark comparison across 3 providers.',
            timestamp: 1_500,
          },
          {
            id: 'm_coord',
            projectSlug: 'vela-core',
            target: 'channel',
            author: { kind: 'coordinator' },
            content: 'Gateway v7 is ready for your review.',
            timestamp: 2_500,
          },
        ],
        hasMore: false,
        loading: false,
        loadingEarlier: false,
        loaded: true,
        error: null,
      }),
    )
    expect(channelHtml).toContain('data-project-relay-toggle="m_from_thr"')
    expect(channelHtml).toContain('From Gateway v7')
    expect(channelHtml).toContain(
      'aria-label="Expand inter-agent message from Gateway v7"',
    )
    expect(channelHtml).not.toContain('from From Gateway v7')
    expect(channelHtml).not.toContain('data-project-relay-toggle="m_coord"')
  })

  test('Reducer clears turnStatus on main_launched/main_handed_off/thread_resolved, Retry skips stale/non-user/attachment-only turns, disabled gates live controls, and finished startedAt never corrupts live elapsed', () => {
    // Blocking #1: applyProjectsBridgeEvent forwards lifecycle clears to project-messages-store
    const chKey = projectMessageFeedKey('vela-core', 'channel')
    const thKey = projectMessageFeedKey('vela-core', 'th-1')
    applyProjectsBridgeEvent({
      type: 'project_turn_state_changed',
      projectSlug: 'vela-core',
      target: 'channel',
      status: {
        projectSlug: 'vela-core',
        target: 'channel',
        phase: 'working',
        startedAt: 1_000,
        updatedAt: 1_000,
      },
    })
    applyProjectsBridgeEvent({
      type: 'project_turn_state_changed',
      projectSlug: 'vela-core',
      target: 'th-1',
      status: {
        projectSlug: 'vela-core',
        target: 'th-1',
        phase: 'error',
        error: 'Worker crashed',
        updatedAt: 1_000,
      },
    })
    expect(
      getProjectMessagesSnapshotForTest().turnStatusByKey[chKey]?.phase,
    ).toBe('working')
    expect(
      getProjectMessagesSnapshotForTest().turnStatusByKey[thKey]?.phase,
    ).toBe('error')

    applyProjectsBridgeEvent({
      type: 'main_handed_off',
      projectSlug: 'vela-core',
      previousTerminalAddress: 'local/m1',
      terminalAddress: 'local/m2',
      threadId: 'main',
    })
    expect(
      getProjectMessagesSnapshotForTest().turnStatusByKey[chKey],
    ).toBeUndefined()

    applyProjectsBridgeEvent({
      type: 'project_turn_state_changed',
      projectSlug: 'vela-core',
      target: 'channel',
      status: {
        projectSlug: 'vela-core',
        target: 'channel',
        phase: 'error',
        error: 'Old failure',
        updatedAt: 2_000,
      },
    })
    applyProjectsBridgeEvent({
      type: 'main_launched',
      projectSlug: 'vela-core',
      threadId: 'main',
      terminalAddress: 'local/m3',
    })
    expect(
      getProjectMessagesSnapshotForTest().turnStatusByKey[chKey],
    ).toBeUndefined()

    applyProjectsBridgeEvent({
      type: 'thread_resolved',
      projectSlug: 'vela-core',
      thread: {
        id: 'th-1',
        title: 'Gateway v7',
        terminalAddress: 'local/t1',
        machine: null,
        engine: 'codex',
        status: 'done',
        pinned: false,
        createdAt: 500,
        updatedAt: 2_500,
      },
    })
    expect(
      getProjectMessagesSnapshotForTest().turnStatusByKey[thKey],
    ).toBeUndefined()

    // Blocking #2: Retry never re-sends routine/answered/attachment-only stale prompts
    const human1: ProjectMessage = {
      id: 'h1',
      projectSlug: 'vela-core',
      target: 'channel',
      author: { kind: 'human' },
      content: 'Deploy to staging',
      timestamp: 1_000,
    }
    const coordReply: ProjectMessage = {
      id: 'c1',
      projectSlug: 'vela-core',
      target: 'channel',
      author: { kind: 'coordinator' },
      content: 'Done.',
      timestamp: 2_000,
    }
    const emptyAttachmentHuman: ProjectMessage = {
      id: 'h2',
      projectSlug: 'vela-core',
      target: 'channel',
      author: { kind: 'human' },
      content: '',
      timestamp: 3_000,
      attachedOutputs: [
        { kind: 'file', label: 'shot.png', pathOrUrl: '/tmp/shot.png' },
      ],
    }
    expect(
      findRetryableHumanPrompt('channel', [human1, coordReply], {
        projectSlug: 'vela-core',
        target: 'channel',
        phase: 'error',
        reason: 'routine',
        updatedAt: 4_000,
      }),
    ).toBeNull()
    expect(
      findRetryableHumanPrompt('channel', [human1, coordReply], {
        projectSlug: 'vela-core',
        target: 'channel',
        phase: 'error',
        reason: 'user_message',
        updatedAt: 4_000,
      }),
    ).toBeNull()
    expect(
      findRetryableHumanPrompt('channel', [human1, emptyAttachmentHuman], {
        projectSlug: 'vela-core',
        target: 'channel',
        phase: 'error',
        reason: 'user_message',
        updatedAt: 4_000,
      }),
    ).toBeNull()
    expect(
      findRetryableHumanPrompt('channel', [human1], {
        projectSlug: 'vela-core',
        target: 'channel',
        phase: 'error',
        reason: 'user_message',
        updatedAt: 4_000,
      }),
    ).toBe('Deploy to staging')

    // Blocking #3: disabled (remote offline) renders static non-interactive engine badge and suppresses host-mutating snooze banner
    const liveTerm = makeLiveTerminal()
    const offlineHtml = renderToStaticMarkup(
      createElement(ProjectMessageComposer, {
        draftKey: '@host1/vela-core:channel',
        target: 'channel',
        placeholder: 'Offline',
        sendAria: 'Send',
        disabled: true,
        terminal: liveTerm,
        herdrSnapshot: {
          connected: true,
          socketPath: '',
          terminals: [liveTerm],
          machines: [],
          docs: {},
          templates: [],
          herdrAppAvailable: false,
          sessionTitles: {},
          snoozed: {
            'local/m1': {
              terminal: 'local/m1',
              resumeAtMs: Date.now() + 60_000,
              createdAtMs: Date.now(),
              attempt: 1,
              maxAttempts: 3,
              detail: 'Rate limited',
            },
          },
        },
        fallbackEngine: 'claude',
        fallbackModel: 'claude-sonnet-4-6',
        inputDataAttr: 'channel:@host1/vela-core',
        sendDataAttr: 'channel:@host1/vela-core',
        onSend: async () => {},
        onOpenSettings: () => {},
      }),
    )
    expect(offlineHtml).toContain('data-project-composer-model-fallback="true"')
    expect(offlineHtml).not.toContain('data-herdr-snooze-banner="true"')

    // Blocking #5: Stale startedAt from a finished turn does not corrupt a new liveTerminalWorking elapsed timer
    const now = Date.now()
    const freshLiveHtml = renderToStaticMarkup(
      createElement(ProjectTurnStatusBar, {
        target: 'channel',
        turnStatus: {
          projectSlug: 'vela-core',
          target: 'channel',
          phase: 'completed',
          startedAt: now - 600_000,
          durationMs: 5_000,
          updatedAt: now - 595_000,
        },
        terminal: makeLiveTerminal({ status_ms: now - 2_000 }),
      }),
    )
    expect(freshLiveHtml).toContain('data-project-turn-status="working"')
    expect(freshLiveHtml).not.toContain('10m')
  })

  test('ProjectMessageStream omits obsolete legacy hint card, stays blank while working with 0 messages, and shows quiet emptyLabel when idle', () => {
    applyLocalePreference('en', undefined, false)

    const workingThreadHtml = renderToStaticMarkup(
      createElement(ProjectMessageStream, {
        projectSlug: 'vela-core',
        target: 'th-1',
        messages: [],
        hasMore: false,
        loading: false,
        loadingEarlier: false,
        loaded: true,
        error: null,
        isWorking: true,
      }),
    )
    expect(workingThreadHtml).not.toContain('data-project-legacy-history-hint')
    expect(workingThreadHtml).not.toContain('data-project-message-empty')
    expect(workingThreadHtml).not.toContain('No messages in this thread yet.')

    const idleThreadHtml = renderToStaticMarkup(
      createElement(ProjectMessageStream, {
        projectSlug: 'vela-core',
        target: 'th-1',
        messages: [],
        hasMore: false,
        loading: false,
        loadingEarlier: false,
        loaded: true,
        error: null,
        isWorking: false,
      }),
    )
    expect(idleThreadHtml).not.toContain('data-project-legacy-history-hint')
    expect(idleThreadHtml).toContain('data-project-message-empty="true"')
    expect(idleThreadHtml).toContain('No messages in this thread yet.')

    const idleChannelHtml = renderToStaticMarkup(
      createElement(ProjectMessageStream, {
        projectSlug: 'vela-core',
        target: 'channel',
        messages: [],
        hasMore: false,
        loading: false,
        loadingEarlier: false,
        loaded: true,
        error: null,
        isWorking: false,
      }),
    )
    expect(idleChannelHtml).not.toContain('data-project-legacy-history-hint')
    expect(idleChannelHtml).toContain('data-project-message-empty="true"')
    expect(idleChannelHtml).toContain('No channel messages yet.')

    // isProjectStreamWorking covers waking/working/nudging, live working terminals,
    // fresh working threads, and settled idle/error/blocked states.
    const idleTermTurn0 = makeLiveTerminal({
      turn: 0,
      status: { state: 'idle', app: 'claude' },
    })
    const idleTermTurn1 = makeLiveTerminal({
      turn: 1,
      status: { state: 'idle', app: 'claude' },
    })
    const blockedTerm = makeLiveTerminal({
      turn: 1,
      status: { state: 'blocked', app: 'claude' },
    })
    const workingTerm = makeLiveTerminal({
      turn: 1,
      status: { state: 'working', app: 'claude' },
    })

    for (const phase of ['waking', 'working', 'nudging'] as const) {
      expect(
        isProjectStreamWorking({
          turnStatus: {
            projectSlug: 'vela-core',
            target: 'th-1',
            phase,
            updatedAt: 1_000,
          },
          terminal: idleTermTurn1,
          thread: { status: 'ready_for_review' },
        }),
      ).toBe(true)
    }
    expect(
      isProjectStreamWorking({
        turnStatus: null,
        terminal: workingTerm,
        thread: { status: 'ready_for_review' },
      }),
    ).toBe(true)
    expect(
      isProjectStreamWorking({
        turnStatus: null,
        terminal: idleTermTurn0,
        thread: { status: 'working' },
      }),
    ).toBe(true)
    expect(
      isProjectStreamWorking({
        turnStatus: null,
        terminal: undefined,
        thread: { status: 'working' },
      }),
    ).toBe(true)
    expect(
      isProjectStreamWorking({
        turnStatus: null,
        terminal: idleTermTurn1,
        thread: { status: 'working' },
      }),
    ).toBe(false)
    expect(
      isProjectStreamWorking({
        turnStatus: null,
        terminal: blockedTerm,
        thread: { status: 'working' },
      }),
    ).toBe(false)
    for (const phase of ['error', 'silent', 'completed', 'holding'] as const) {
      expect(
        isProjectStreamWorking({
          turnStatus: {
            projectSlug: 'vela-core',
            target: 'th-1',
            phase,
            updatedAt: 2_000,
          },
          terminal: idleTermTurn0,
          thread: { status: 'working' },
        }),
      ).toBe(false)
    }
    expect(
      isProjectStreamWorking({
        turnStatus: null,
        terminal: idleTermTurn0,
        thread: { status: 'ready_for_review' },
      }),
    ).toBe(false)
    expect(
      isProjectStreamWorking({
        turnStatus: null,
        terminal: idleTermTurn0,
        thread: { status: 'done' },
        waking: true,
      }),
    ).toBe(true)
  })
})
