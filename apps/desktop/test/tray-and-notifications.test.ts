import { describe, expect, test } from 'bun:test'
import type { VelaRuntime } from '@glows777/vela'
import {
  createNotificationLifecycleController,
  resolveNotificationPayload,
  shouldSuppressNotifications,
} from '../src/main/notifications-model.ts'
import { fetchDesktopTraySnapshot } from '../src/main/runtime-listing.ts'
import {
  buildTrayMenuEntries,
  buildTraySnapshot,
  deriveTrayStatus,
  formatTrayStatusText,
} from '../src/main/tray-model.ts'
import { resolveActiveProjectSessionIds } from '../src/renderer/frame/project-panel.ts'
import type { Snapshot } from '../src/renderer/store-state.ts'
import type { NotificationStyle, Session } from '../src/shared/bridge.ts'

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    channel: 'local',
    sessionId: 'sess-1',
    chatId: 'proj-1',
    chatKind: 'direct',
    projectId: 'proj-1',
    task: 'Fix auth redirect',
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-07T10:00:00.000Z',
    ...overrides,
  }
}

describe('tray-model', () => {
  test('deriveTrayStatus respects waiting > running > error > idle priority', () => {
    expect(
      deriveTrayStatus({ runningCount: 0, waitingCount: 0, errorCount: 0 }),
    ).toBe('idle')
    expect(
      deriveTrayStatus({ runningCount: 0, waitingCount: 0, errorCount: 2 }),
    ).toBe('error')
    expect(
      deriveTrayStatus({ runningCount: 1, waitingCount: 0, errorCount: 2 }),
    ).toBe('running')
    expect(
      deriveTrayStatus({ runningCount: 2, waitingCount: 1, errorCount: 2 }),
    ).toBe('waiting')
  })

  test('buildTraySnapshot excludes standalone quick sessions from waiting, running, and error counts', () => {
    const snapshot = buildTraySnapshot({
      sessions: [
        makeSession({
          sessionId: 'quick-wait',
          chatId: null,
          chatKind: 'quick',
          projectId: null,
          state: 'waiting',
        }),
        makeSession({
          sessionId: 'standalone-run',
          chatId: null,
          chatKind: 'direct',
          projectId: null,
          state: 'running',
        }),
        makeSession({
          sessionId: 'standalone-err',
          chatId: null,
          chatKind: 'direct',
          projectId: null,
          state: 'stopped',
          lastFailure: { runId: 'r-err', message: '401 Unauthorized' },
        }),
      ],
      larkEnabled: false,
      larkConnected: false,
    })

    expect(snapshot.status).toBe('idle')
    expect(snapshot.waitingCount).toBe(0)
    expect(snapshot.runningCount).toBe(0)
    expect(snapshot.errorCount).toBe(0)
    expect(snapshot.waitingItems).toEqual([])
  })

  test('buildTraySnapshot computes counts, ignores archived sessions, and caps waitingItems at 6', () => {
    const sessions: Session[] = [
      makeSession({ sessionId: 'run-1', state: 'running' }),
      makeSession({ sessionId: 'queue-1', state: 'queued' }),
      makeSession({
        sessionId: 'err-1',
        state: 'stopped',
        lastFailure: { runId: 'r-err', message: '401 Unauthorized' },
      }),
      makeSession({
        sessionId: 'archived-wait',
        state: 'waiting',
        archived: true,
      }),
      ...Array.from({ length: 7 }, (_, idx) =>
        makeSession({
          sessionId: `wait-${idx + 1}`,
          task: `Task ${idx + 1}`,
          state: 'waiting',
          updatedAt: `2026-12-07T10:0${idx}:00.000Z`,
          pendingApproval: {
            id: `apr-${idx + 1}`,
            sessionId: `wait-${idx + 1}`,
            runId: `run-w-${idx + 1}`,
            toolName: 'wait_for_input',
            kind: 'question',
            summary: `Question ${idx + 1}`,
            question: `Confirm step ${idx + 1}?`,
            createdAt: '2026-12-07T10:00:00.000Z',
          },
        }),
      ),
    ]

    const snapshot = buildTraySnapshot({
      sessions,
      larkEnabled: true,
      larkConnected: true,
    })

    expect(snapshot.status).toBe('waiting')
    expect(snapshot.runningCount).toBe(2)
    expect(snapshot.waitingCount).toBe(7)
    expect(snapshot.errorCount).toBe(1)
    expect(snapshot.larkEnabled).toBe(true)
    expect(snapshot.larkConnected).toBe(true)
    expect(snapshot.waitingItems).toHaveLength(6)
    expect(snapshot.waitingItems[0]).toEqual({
      sessionId: 'wait-7',
      channel: 'local',
      title: 'Task 7',
      subtitle: 'Confirm step 7?',
      approvalId: 'apr-7',
    })

    expect(formatTrayStatusText(snapshot)).toBe('Vela · 7 waiting on you')

    const entries = buildTrayMenuEntries(snapshot, false)
    expect(entries[0]).toEqual({
      type: 'header',
      label: 'Vela · 7 waiting on you',
    })
    expect(
      entries.some(
        (e) => e.type === 'header' && e.label === '+ 1 more waiting…',
      ),
    ).toBe(true)
    expect(entries.find((e) => e.type === 'toggle_lark')).toEqual({
      type: 'toggle_lark',
      label: 'Lark · On',
      checked: true,
      enabled: true,
    })
    expect(entries.find((e) => e.type === 'toggle_window')).toEqual({
      type: 'toggle_window',
      label: 'Show Vela',
    })
  })

  test('buildTrayMenuEntries formats Lark Off/Connecting and Hide Vela states', () => {
    const snapshot = buildTraySnapshot({
      sessions: [makeSession({ state: 'running' })],
      larkEnabled: true,
      larkConnected: false,
    })
    const entries = buildTrayMenuEntries(snapshot, true)
    expect(entries.find((e) => e.type === 'toggle_lark')).toEqual({
      type: 'toggle_lark',
      label: 'Lark · Connecting…',
      checked: true,
      enabled: true,
    })
    expect(entries.find((e) => e.type === 'toggle_window')).toEqual({
      type: 'toggle_window',
      label: 'Hide Vela',
    })

    const offEntries = buildTrayMenuEntries(
      buildTraySnapshot({
        sessions: [],
        larkEnabled: false,
        larkConnected: true,
      }),
      false,
    )
    expect(offEntries.find((e) => e.type === 'toggle_lark')).toEqual({
      type: 'toggle_lark',
      label: 'Lark · Off',
      checked: false,
      enabled: true,
    })
  })

  test('buildTraySnapshot surfaces daemon disconnected state and Lark failure errors', () => {
    const offline = buildTraySnapshot({
      sessions: [],
      larkEnabled: true,
      larkConnected: false,
      disconnected: true,
    })
    expect(offline.status).toBe('error')
    expect(offline.disconnected).toBe(true)
    expect(offline.errorSummary).toBe('Daemon offline (reconnecting…)')
    expect(formatTrayStatusText(offline)).toBe('Vela · Offline (reconnecting…)')

    const larkErrored = buildTraySnapshot({
      sessions: [],
      larkEnabled: true,
      larkConnected: false,
      larkError: 'Invalid appSecret for feishu client',
    })
    expect(larkErrored.status).toBe('error')
    expect(larkErrored.errorCount).toBe(1)
    expect(larkErrored.errorSummary).toBe(
      'Lark error: Invalid appSecret for feishu client',
    )
    expect(formatTrayStatusText(larkErrored)).toBe(
      'Vela · Lark error: Invalid appSecret for feishu client',
    )
  })

  test('fetchDesktopTraySnapshot forwards lark startupError and channel error to tray snapshot', async () => {
    const rt = {
      settings: {
        get: async () => ({
          lark: { enabled: true, startupError: 'Token rejected' },
        }),
      },
      bindings: { list: async () => [] },
      projects: { list: async () => [] },
      sessions: { list: async () => [] },
      channels: {
        list: async () => [
          { name: 'lark', connected: false, error: 'ws closed' },
        ],
      },
    } as unknown as VelaRuntime

    const snapshot = await fetchDesktopTraySnapshot(rt)
    expect(snapshot.status).toBe('error')
    expect(snapshot.errorCount).toBe(1)
    expect(snapshot.errorSummary).toBe('Lark error: Token rejected')
  })

  test('fetchDesktopTraySnapshot rejects on session-listing failures instead of returning empty idle state', async () => {
    const failingRt = {
      settings: {
        get: async () => ({
          lark: { enabled: false },
        }),
      },
      bindings: {
        list: async () => [],
      },
      projects: {
        list: async () => [],
      },
      sessions: {
        list: async () => {
          throw new Error('daemon read timeout')
        },
      },
    } as unknown as VelaRuntime

    await expect(fetchDesktopTraySnapshot(failingRt)).rejects.toThrow(
      'daemon read timeout',
    )
  })
})

describe('notifications', () => {
  test('shouldSuppressNotifications honors VELA_DESKTOP_DISABLE_NOTIFICATIONS=1', () => {
    expect(shouldSuppressNotifications({})).toBe(false)
    expect(
      shouldSuppressNotifications({ VELA_DESKTOP_DISABLE_NOTIFICATIONS: '1' }),
    ).toBe(true)
  })

  test('resolveNotificationPayload suppresses focused or silenced events and emits for background completion/failure/approval', () => {
    const session = makeSession({
      pendingApproval: {
        id: 'apr-1',
        sessionId: 'sess-1',
        runId: 'run-1',
        toolName: 'wait_for_input',
        kind: 'question',
        summary: 'Approve deploy?',
        question: 'Deploy to staging now?',
        createdAt: '2026-12-07T10:00:00.000Z',
      },
    })

    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 1,
          sessionId: 'sess-1',
          runId: 'run-1',
          timestamp: '2026-12-07T10:00:00.000Z',
          type: 'approval_requested',
          approvalId: 'apr-1',
          toolCallId: 'tc-1',
          toolName: 'wait_for_input',
          summary: 'Approve deploy?',
          input: {},
        },
        session,
        windowFocused: true,
      }),
    ).toBeUndefined()

    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 1,
          sessionId: 'sess-1',
          runId: 'run-1',
          timestamp: '2026-12-07T10:00:00.000Z',
          type: 'approval_requested',
          approvalId: 'apr-1',
          toolCallId: 'tc-1',
          toolName: 'wait_for_input',
          summary: 'Approve deploy?',
          input: {},
        },
        session,
        windowFocused: false,
        suppressed: true,
      }),
    ).toBeUndefined()

    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 1,
          sessionId: 'sess-1',
          runId: 'run-1',
          timestamp: '2026-12-07T10:00:00.000Z',
          type: 'approval_requested',
          approvalId: 'apr-1',
          toolCallId: 'tc-1',
          toolName: 'wait_for_input',
          summary: 'Approve deploy?',
          input: {},
        },
        session,
        windowFocused: false,
      }),
    ).toEqual({
      title: 'Waiting on you · Fix auth redirect',
      cardTitle: 'Fix auth redirect',
      body: 'Deploy to staging now?',
      subtitle: 'Vela Project · Local',
      engine: 'vela',
      state: 'blocked',
      sessionId: 'sess-1',
      channel: 'local',
    })

    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 2,
          sessionId: 'sess-1',
          runId: 'run-1',
          timestamp: '2026-12-07T10:01:00.000Z',
          type: 'run_finished',
          status: 'completed',
        },
        session,
        windowFocused: false,
      }),
    ).toEqual({
      title: 'Fix auth redirect',
      cardTitle: 'Fix auth redirect',
      body: 'Finished and ready to review.',
      subtitle: 'Vela Project · Local',
      engine: 'vela',
      state: 'done',
      sessionId: 'sess-1',
      channel: 'local',
    })

    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 2,
          sessionId: 'sess-1',
          runId: 'run-1',
          timestamp: '2026-12-07T10:01:00.000Z',
          type: 'run_finished',
          status: 'completed',
          silent: true,
        },
        session,
        windowFocused: false,
      }),
    ).toBeUndefined()

    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 3,
          sessionId: 'sess-1',
          runId: 'run-1',
          timestamp: '2026-12-07T10:02:00.000Z',
          type: 'run_finished',
          status: 'failed',
          error: 'Rate limit exceeded',
        },
        session,
        windowFocused: false,
      }),
    ).toEqual({
      title: 'Stopped with error · Fix auth redirect',
      cardTitle: 'Fix auth redirect',
      body: 'Rate limit exceeded',
      subtitle: 'Vela Project · Local',
      engine: 'vela',
      state: 'error',
      sessionId: 'sess-1',
      channel: 'local',
    })

    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 4,
          sessionId: 'sess-1',
          runId: 'run-1',
          timestamp: '2026-12-07T10:03:00.000Z',
          type: 'run_finished',
          status: 'waiting_human',
        },
        session,
        windowFocused: false,
      }),
    ).toBeUndefined()
  })

  test('notification controller suppresses replayed run_finished and approval_requested events (#941)', async () => {
    const fixture = new URL(
      './fixtures/notifications-replay.ts',
      import.meta.url,
    ).pathname
    const emitted = await Bun.$`${process.execPath} ${fixture}`.json()
    expect(emitted).toEqual([
      {
        title: 'Verify replay',
        body: 'Finished and ready to review.',
        silent: false,
      },
      {
        title: 'Waiting on you · Verify replay',
        body: 'Approve deploy?',
        silent: false,
      },
    ])
  })

  test('fires Project alerts when focused on a different session or Home/Herdr, suppresses active session, and routes notificationStyle + reply preview', async () => {
    const larkSession = makeSession({
      sessionId: 'lark-1',
      channel: 'lark',
      task: 'Release review',
    })
    const localSession = makeSession({
      sessionId: 'local-1',
      channel: 'local',
      task: 'Refactor HUD',
      engine: { driver: 'codex' },
    })

    // Focused on a different session -> fires with real formatted assistant preview.
    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 10,
          sessionId: 'lark-1',
          runId: 'run-10',
          timestamp: '2026-12-20T00:00:00.000Z',
          type: 'run_finished',
          status: 'completed',
        },
        session: larkSession,
        windowFocused: true,
        activeSessionId: 'local-1',
        assistantPreview: '**CI Full Offline** passed with `0` failures.',
      }),
    ).toEqual({
      title: 'Release review',
      cardTitle: 'Release review',
      body: 'CI Full Offline passed with 0 failures.',
      subtitle: 'Vela Project · Lark',
      engine: 'vela',
      state: 'done',
      sessionId: 'lark-1',
      channel: 'lark',
    })

    // Focused on Home/Settings/Herdr (`activeSessionId: null`) -> fires.
    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 11,
          sessionId: 'local-1',
          runId: 'run-11',
          timestamp: '2026-12-20T00:00:01.000Z',
          type: 'run_finished',
          status: 'completed',
        },
        session: localSession,
        windowFocused: true,
        activeSessionId: null,
      }),
    ).toMatchObject({
      engine: 'codex',
      subtitle: 'Vela Project · Local',
      body: 'Finished and ready to review.',
    })

    // Focused on the exact active session -> suppressed.
    expect(
      resolveNotificationPayload({
        event: {
          version: 1,
          seq: 12,
          sessionId: 'lark-1',
          runId: 'run-12',
          timestamp: '2026-12-20T00:00:02.000Z',
          type: 'run_finished',
          status: 'completed',
        },
        session: larkSession,
        windowFocused: true,
        activeSessionId: 'lark-1',
      }),
    ).toBeUndefined()

    // Controller honors notificationStyle (`hud` | `native` | `off`), setActiveSession, and live commit previews.
    let style: NotificationStyle = 'hud'
    const delivered: Array<{
      style: NotificationStyle
      title: string
      nativeTitle: string
      body: string
      subtitle: string
      engine: string
    }> = []
    const navigated: Array<{ sessionId: string; channel: string }> = []
    let lastClick: (() => void) | undefined

    const controller = createNotificationLifecycleController({
      onNavigateSession: (sessionId, channel) =>
        navigated.push({ sessionId, channel }),
      getStyle: () => style,
      isWindowFocused: () => true,
      present: (input, { onClick }) => {
        lastClick = onClick
        delivered.push({
          style,
          title: input.title,
          nativeTitle: input.nativeTitle,
          body: input.body,
          subtitle: input.subtitle,
          engine: input.engine,
        })
        return () => {}
      },
      resolvePreview: (session) =>
        session.sessionId === 'lark-1'
          ? '## Ready\nMerged cleanly after dry-run.'
          : undefined,
      env: {},
    })

    controller.setActiveSessions(['local-1', 'hub-1'])
    // Both simultaneously visible split-view sessions are suppressed while focused.
    controller.notifyRuntimeEvent({
      event: {
        version: 1,
        seq: 20,
        sessionId: 'local-1',
        runId: 'r-20',
        timestamp: '2026-12-20T00:00:00.000Z',
        type: 'run_finished',
        status: 'completed',
      },
      session: localSession,
      windowFocused: true,
    })
    controller.notifyRuntimeEvent({
      event: {
        version: 1,
        seq: 20,
        sessionId: 'hub-1',
        runId: 'r-20b',
        timestamp: '2026-12-20T00:00:00.000Z',
        type: 'run_finished',
        status: 'completed',
      },
      session: makeSession({ sessionId: 'hub-1', isHub: true }),
      windowFocused: true,
    })
    expect(delivered).toHaveLength(0)

    // Archived, Quick Chat, and standalone CLI sessions (projectId: null) are excluded from Project alerts.
    for (const nonProject of [
      makeSession({ sessionId: 'arch-1', archived: true }),
      makeSession({
        sessionId: 'quick-1',
        chatId: null,
        chatKind: 'quick',
        projectId: null,
      }),
      makeSession({
        sessionId: 'cli-1',
        chatId: null,
        chatKind: 'direct',
        projectId: null,
      }),
      makeSession({
        sessionId: 'orphan-lark',
        channel: 'lark',
        chatId: null,
        projectId: null,
      }),
    ]) {
      expect(
        resolveNotificationPayload({
          event: {
            version: 1,
            seq: 20,
            sessionId: nonProject.sessionId,
            runId: 'r-skip',
            timestamp: '2026-12-20T00:00:00.000Z',
            type: 'run_finished',
            status: 'completed',
          },
          session: nonProject,
          windowFocused: false,
          activeSessionIds: [],
        }),
      ).toBeUndefined()
    }

    // Inactive Lark session fires in `hud` mode with real preview body.
    controller.notifyRuntimeEvent({
      event: {
        version: 1,
        seq: 21,
        sessionId: 'lark-1',
        runId: 'r-21',
        timestamp: '2026-12-20T00:00:01.000Z',
        type: 'run_finished',
        status: 'completed',
      },
      session: larkSession,
      windowFocused: true,
    })
    expect(delivered).toEqual([
      {
        style: 'hud',
        title: 'Release review',
        nativeTitle: 'Release review',
        body: 'Ready Merged cleanly after dry-run.',
        subtitle: 'Vela Project · Lark',
        engine: 'vela',
      },
    ])

    // Clicking routes directly to the triggering session.
    lastClick?.()
    expect(navigated).toEqual([{ sessionId: 'lark-1', channel: 'lark' }])

    // `native` style routes through presenter with same real preview body.
    style = 'native'
    controller.notifyRuntimeEvent({
      event: {
        version: 1,
        seq: 22,
        sessionId: 'lark-1',
        runId: 'r-22',
        timestamp: '2026-12-20T00:00:02.000Z',
        type: 'run_finished',
        status: 'completed',
      },
      session: larkSession,
      windowFocused: true,
    })
    expect(delivered).toHaveLength(2)
    expect(delivered[1]!.style).toBe('native')
    expect(delivered[1]!.body).toBe('Ready Merged cleanly after dry-run.')

    // `off` suppresses all alert presentation.
    style = 'off'
    controller.notifyRuntimeEvent({
      event: {
        version: 1,
        seq: 23,
        sessionId: 'lark-1',
        runId: 'r-23',
        timestamp: '2026-12-20T00:00:03.000Z',
        type: 'run_finished',
        status: 'completed',
      },
      session: larkSession,
      windowFocused: true,
    })
    expect(delivered).toHaveLength(2)
    controller.dispose()

    // Active project session resolution returns [] outside projects, both [hub, thread] in split view, and [thread] in full view.
    const hub = makeSession({
      sessionId: 'hub-1',
      projectId: 'proj-1',
      isHub: true,
    })
    const thread = makeSession({
      sessionId: 'thread-1',
      projectId: 'proj-1',
    })
    const snapshot = {
      sessions: { 'hub-1': hub, 'thread-1': thread },
      projects: [],
    } as unknown as Snapshot
    const localProject = {
      id: 'proj-1',
      channel: 'local' as const,
      cwd: '/tmp/app',
      name: 'app',
      hubSessionId: 'hub-1',
    }
    expect(
      resolveActiveProjectSessionIds({
        snapshot,
        project: undefined,
        panelOpen: false,
        inspectorOpen: false,
      }),
    ).toEqual([])
    expect(
      resolveActiveProjectSessionIds({
        snapshot,
        project: localProject,
        panelOpen: false,
        inspectorOpen: false,
      }),
    ).toEqual(['hub-1'])
    expect(
      resolveActiveProjectSessionIds({
        snapshot,
        project: localProject,
        panelOpen: true,
        panelSessionId: 'thread-1',
        inspectorOpen: false,
      }),
    ).toEqual(['hub-1', 'thread-1'])
    expect(
      resolveActiveProjectSessionIds({
        snapshot,
        project: localProject,
        panelOpen: false,
        panelSessionId: 'thread-1',
        fullViewSessionId: 'thread-1',
        inspectorOpen: false,
      }),
    ).toEqual(['thread-1'])
  })
})
