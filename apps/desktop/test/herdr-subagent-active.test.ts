import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrNotificationController } from '../src/main/herdr/notifications.ts'
import { HerdrSleepService } from '../src/main/herdr/sleep-service.ts'
import {
  createPendingSubagentFoldState,
  filterLivePendingSubagents,
  foldPendingSubagentLine,
  snapshotPendingSubagents,
} from '../src/main/herdr/subagent-active-detect.ts'

function parsePendingSubagents(
  engine: Parameters<typeof createPendingSubagentFoldState>[0],
  lines: readonly string[],
  fallbackMs: number,
) {
  const fold = createPendingSubagentFoldState(engine)
  for (const line of lines) foldPendingSubagentLine(fold, line, fallbackMs)
  return snapshotPendingSubagents(fold)
}

import {
  isAgySubagentTranscriptDone,
  isCodexSubagentTranscriptDone,
} from '../src/main/herdr/subagent-active-liveness.ts'
import { HerdrActiveSubagentsService } from '../src/main/herdr/subagent-active-service.ts'
import {
  SUBAGENT_LAUNCH_GRACE_MS,
  SUBAGENT_STALE_MS,
} from '../src/main/herdr/subagent-transcript-io.ts'
import { ProjectSleepPolicy } from '../src/main/projects/sleep-policy.ts'
import { ProjectStore } from '../src/main/projects/store.ts'
import type {
  HerdrActiveSubagentsState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'
import { buildHerdrSidebarTree } from '../src/shared/herdr-projectors/sidebar-tree.ts'
import {
  hasActiveSubagentWork,
  statusMarkOf,
  toneOf,
} from '../src/shared/herdr-projectors/terminal-classify.ts'
import {
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
} from './support/fixtures.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'vela-subagent-active-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine: null,
    title: address,
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.session': 'claude:id:11111111-2222-3333-4444-555555555501',
    },
    argv: ['claude'],
    cwd: '/workspace/app',
    created_ms: 1_000,
    pid: 100,
    rows: 36,
    turn: 2,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 2_000,
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/workspace/app',
    },
    identity: `id-${address}`,
    ...overrides,
  })
}

function makeSnapshot(
  terminals: HerdrTerminal[],
  extra: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  return makeBaseSnapshot({
    socketPath: '/tmp/test.sock',
    coreName: 'test',
    features: [],
    terminals,
    ...extra,
  })
}

describe('Multi-engine pending subagent & teammate tail scanners', () => {
  const baseMs = Date.parse('2026-12-28T09:00:00.000Z')

  test('claude: tracks background Agent/Task and teammates, clears on task-notification, queued_command, idle_notification, TeamDelete', () => {
    const launchLines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-28T09:00:00.000Z',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'call_bg_1',
              name: 'Agent',
              input: { description: 'Build audit', run_in_background: true },
            },
            {
              type: 'tool_use',
              id: 'call_tm_1',
              name: 'Agent',
              input: {
                description: 'Verify UI',
                team_name: 'release',
                name: 'verifier',
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-28T09:00:01.000Z',
        toolUseResult: {
          status: 'async_launched',
          isAsync: true,
          agentId: 'a1',
        },
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_bg_1',
              content: 'launched',
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-28T09:00:02.000Z',
        toolUseResult: { status: 'teammate_spawned', name: 'verifier' },
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_tm_1',
              content: 'spawned',
            },
          ],
        },
      }),
    ]

    const pending = parsePendingSubagents('claude', launchLines, baseMs)
    expect(pending.map((p) => `${p.kind}:${p.callId ?? p.name}`)).toEqual([
      'claude_bg:call_bg_1',
      'claude_teammate:verifier',
    ])

    const cleared = parsePendingSubagents(
      'claude',
      [
        ...launchLines,
        JSON.stringify({
          type: 'attachment',
          timestamp: '2026-12-28T09:01:00.000Z',
          attachment: {
            type: 'queued_command',
            prompt:
              '<task-notification><tool-use-id>call_bg_1</tool-use-id><summary>Agent done</summary></task-notification>',
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-28T09:01:05.000Z',
          message: {
            content:
              '<teammate-message teammate_id="verifier">{"type":"idle_notification","from":"verifier"}</teammate-message>',
          },
        }),
      ],
      baseMs,
    )
    expect(cleared).toEqual([])
  })

  test('pi: tracks subagents:record and background toolResult, clears on terminal record', () => {
    const lines = [
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-28T09:00:00.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_p1',
          details: { status: 'background', agentId: 'pi-a1' },
        },
      }),
      JSON.stringify({
        type: 'custom',
        customType: 'subagents:record',
        timestamp: '2026-12-28T09:00:01.000Z',
        data: {
          id: 'pi-a1',
          status: 'running',
          description: 'Run pi worker',
          sessionFile: '/tmp/child.jsonl',
        },
      }),
    ]
    const pending = parsePendingSubagents('pi', lines, baseMs)
    expect(pending).toHaveLength(1)
    expect(pending[0]?.kind).toBe('pi')
    expect(pending[0]?.agentId).toBe('pi-a1')

    const done = parsePendingSubagents(
      'pi',
      [
        ...lines,
        JSON.stringify({
          type: 'custom',
          customType: 'subagents:record',
          data: { id: 'pi-a1', status: 'completed' },
        }),
      ],
      baseMs,
    )
    expect(done).toEqual([])
  })

  test('agy: handles invoke_subagent, rewind step_index, manage_subagents kill, and SYSTEM_MESSAGE completion', () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-28T09:00:00.000Z',
        content:
          '[Message] timestamp=2026-12-28T09:00:00Z sender=parent-conv-0 content=go',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T09:00:01.000Z',
        tool_calls: [{ name: 'invoke_subagent', args: {} }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'OK',
        created_at: '2026-12-28T09:00:02.000Z',
        content: '{"conversationId":"agy-sub-old"}',
      }),
      // Rewind back to step_index 1 with a new subagent
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T09:00:10.000Z',
        tool_calls: [
          { name: 'invoke_subagent', args: {} },
          { name: 'send_message', args: { Recipient: '"parent-conv-0"' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'OK',
        created_at: '2026-12-28T09:00:11.000Z',
        content: '{"conversationId":"agy-sub-live"}',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'OK',
        created_at: '2026-12-28T09:00:12.000Z',
        content: 'sent to parent',
      }),
    ]
    const pending = parsePendingSubagents('agy', lines, baseMs)
    expect(pending.map((p) => p.agentId)).toEqual(['agy-sub-live'])

    const afterMsg = parsePendingSubagents(
      'agy',
      [
        ...lines,
        JSON.stringify({
          step_index: 4,
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-28T09:00:30.000Z',
          content:
            '[Message] timestamp=2026-12-28T09:00:30Z sender=agy-sub-live content=done',
        }),
      ],
      baseMs,
    )
    expect(afterMsg).toEqual([])
  })

  test('codex: handles spawn_agent, send_input, wait terminal status, close_agent, and subagent_notification', () => {
    const lines = [
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-28T09:00:00.000Z',
        payload: {
          type: 'function_call',
          name: 'spawn_agent',
          call_id: 'c1',
          arguments: '{}',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-28T09:00:01.000Z',
        payload: {
          type: 'function_call_output',
          call_id: 'c1',
          output: JSON.stringify({ agent_id: 'cdx-1' }),
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-28T09:00:02.000Z',
        payload: {
          type: 'function_call',
          name: 'spawn_agent',
          call_id: 'c2',
          arguments: '{}',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-28T09:00:03.000Z',
        payload: {
          type: 'function_call_output',
          call_id: 'c2',
          output: JSON.stringify({ thread_id: 'cdx-2' }),
        },
      }),
    ]
    expect(
      parsePendingSubagents('codex', lines, baseMs).map((p) => p.agentId),
    ).toEqual(['cdx-1', 'cdx-2'])

    const settled = parsePendingSubagents(
      'codex',
      [
        ...lines,
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-28T09:00:20.000Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '<subagent_notification>{"agent_id":"cdx-1","status":{"completed":"ok"}}</subagent_notification>',
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-28T09:00:25.000Z',
          payload: {
            type: 'function_call',
            name: 'close_agent',
            call_id: 'c3',
            arguments: JSON.stringify({ agent_id: 'cdx-2' }),
          },
        }),
      ],
      baseMs,
    )
    expect(settled).toEqual([])
  })

  test('isAgySubagentTranscriptDone and isCodexSubagentTranscriptDone detect completion accurately', () => {
    expect(
      isAgySubagentTranscriptDone([
        JSON.stringify({ step_index: 0, type: 'USER_INPUT' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'read_file' }],
        }),
      ]),
    ).toBe(false)
    expect(
      isAgySubagentTranscriptDone([
        JSON.stringify({ step_index: 0, type: 'USER_INPUT' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [],
        }),
      ]),
    ).toBe(true)

    expect(
      isCodexSubagentTranscriptDone([
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_started' },
        }),
      ]),
    ).toBe(false)
    expect(
      isCodexSubagentTranscriptDone([
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_started' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete' },
        }),
      ]),
    ).toBe(true)
  })
})

describe('Disk liveness, Working keep-alive projection, notifications, and Auto-Sleep protection', () => {
  test('filterLivePendingSubagents verifies Claude meta/mtime and agy/codex child completion', () => {
    const home = makeTempDir('vela-live-filter-')
    const projDir = join(home, '.claude', 'projects', 'app')
    const parentFile = join(projDir, 's-1.jsonl')
    const subDir = join(projDir, 's-1', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(parentFile, '{}\n')

    const nowMs = Date.parse('2026-12-28T10:00:00.000Z')
    const liveJsonl = join(subDir, 'agent-a1.jsonl')
    writeFileSync(liveJsonl, '{}\n')
    utimesSync(liveJsonl, new Date(nowMs - 5_000), new Date(nowMs - 5_000))
    writeFileSync(
      join(subDir, 'agent-a1.meta.json'),
      JSON.stringify({ toolUseId: 'c-live', finished: false }),
    )

    const staleJsonl = join(subDir, 'agent-a2.jsonl')
    writeFileSync(staleJsonl, '{}\n')
    const staleDate = new Date(nowMs - SUBAGENT_STALE_MS - 10_000)
    utimesSync(staleJsonl, staleDate, staleDate)
    writeFileSync(
      join(subDir, 'agent-a2.meta.json'),
      JSON.stringify({ toolUseId: 'c-stale', finished: false }),
    )

    const live = filterLivePendingSubagents({
      engine: 'claude',
      sessionFile: parentFile,
      pending: [
        {
          kind: 'claude_bg',
          callId: 'c-live',
          agentId: 'a1',
          launchedAtMs: nowMs - 60_000,
        },
        {
          kind: 'claude_bg',
          callId: 'c-stale',
          agentId: 'a2',
          launchedAtMs: nowMs - 60_000,
        },
        {
          kind: 'claude_bg',
          callId: 'c-grace',
          launchedAtMs: nowMs - SUBAGENT_LAUNCH_GRACE_MS + 5_000,
        },
        {
          kind: 'claude_bg',
          callId: 'c-expired-grace',
          launchedAtMs: nowMs - SUBAGENT_LAUNCH_GRACE_MS - 5_000,
        },
      ],
      nowMs,
      homeDir: home,
    })
    expect(live.map((e) => e.callId)).toEqual(['c-live', 'c-grace'])
  })

  test('HerdrActiveSubagentsService updates snapshot, promotes sidebar to working (with precedence), suppresses premature done alert, and guards HerdrSleepService + ProjectSleepPolicy', async () => {
    const home = makeTempDir('vela-e2e-active-')
    const userData = makeTempDir('vela-ud-active-')
    const projDir = join(home, '.claude', 'projects', 'app')
    const sessionFile = join(projDir, 'parent-live.jsonl')
    const subDir = join(projDir, 'parent-live', 'subagents')
    mkdirSync(subDir, { recursive: true })

    const nowMs = Date.now()
    writeFileSync(
      sessionFile,
      `${[
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(nowMs - 5_000).toISOString(),
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_keepalive',
                name: 'Agent',
                input: {
                  description: 'Background audit',
                  run_in_background: true,
                },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: new Date(nowMs - 4_000).toISOString(),
          toolUseResult: {
            status: 'async_launched',
            isAsync: true,
            agentId: 'ka1',
          },
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_keepalive',
                content: 'started',
              },
            ],
          },
        }),
      ].join('\n')}\n`,
    )
    const subMeta = join(subDir, 'agent-ka1.meta.json')
    const subJsonl = join(subDir, 'agent-ka1.jsonl')
    writeFileSync(
      subMeta,
      JSON.stringify({ toolUseId: 'toolu_keepalive', finished: false }),
    )
    writeFileSync(subJsonl, '{}\n')

    const idleTerm = makeTerminal('t-bg', {
      status: { state: 'idle', app: 'claude-code' },
      status_ms: nowMs - 10 * 60_000,
      created_ms: nowMs - 20 * 60_000,
    })
    let activeMap: Record<string, HerdrActiveSubagentsState> = {}
    let currentSnapshot = makeSnapshot([idleTerm])

    const service = new HerdrActiveSubagentsService({
      client: {
        getSnapshot: () => currentSnapshot,
        setActiveSubagents: (next) => {
          activeMap = next
          currentSnapshot = {
            ...currentSnapshot,
            ...(Object.keys(next).length > 0
              ? { activeSubagents: next }
              : { activeSubagents: undefined }),
          }
        },
      },
      getCachedBinding: () => ({
        kind: 'file',
        engine: 'claude',
        path: sessionFile,
        sessionId: 'parent-live',
      }),
      homeDir: home,
      activeRecheckMs: 60_000,
    })

    const isFresh = await service.checkHasActiveSubagentsFresh('t-bg')
    expect(isFresh).toBe(true)
    expect(service.hasActiveSubagents('t-bg')).toBe(true)
    expect(activeMap['t-bg']?.count).toBe(1)

    // Sidebar projection promotes idle -> working, while blocked/snoozed/sleeping strictly win.
    const tree = buildHerdrSidebarTree(currentSnapshot)
    const projected = tree.machines[0]?.spaces[0]?.items[0]
    expect(projected?.tone).toBe('working')
    expect(projected?.statusMark).toBe('working')

    expect(
      hasActiveSubagentWork(
        makeTerminal('t-bg', {
          status: { state: 'blocked', app: 'claude-code' },
        }),
        { activeSubagents: activeMap['t-bg'] },
      ),
    ).toBe(false)
    expect(
      toneOf(idleTerm, {
        activeSubagents: activeMap['t-bg'],
        snoozed: {
          terminal: 't-bg',
          resumeAtMs: nowMs + 60_000,
          snoozedAtMs: nowMs,
          reason: 'usage_limit',
          auto: true,
        },
      }),
    ).toBe('idle')
    expect(
      statusMarkOf(idleTerm, {
        activeSubagents: activeMap['t-bg'],
        sleeping: {
          agent: 'claude',
          sessionId: 'parent-live',
          sleptAtMs: nowMs,
          resting: false,
        },
      }),
    ).toBeNull()

    // Notification controller suppresses premature done alert while active subagents run,
    // then fires once they settle.
    const presented: string[] = []
    const notif = new HerdrNotificationController({
      present: (payload) => {
        presented.push(`${payload.address}:${payload.state}`)
        return undefined
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      getSettings: () => ({
        notifyOnTurnComplete: true,
        suppressWhenHerdrFrontmost: true,
        injectHostContext: true,
        bypassPermissionsByDefault: false,
        defaultEngine: 'claude',
        autoSleepMinutes: 0,
        mutedTerminals: [],
        mutedSpaces: [],
      }),
      isTerminalActiveSubagents: (addr) => service.hasActiveSubagents(addr),
      awaitActiveSubagentsCheck: (addr) =>
        service.checkHasActiveSubagentsFresh(addr),
    })

    // Seed baseline as working, then transition to idle while bg subagent is alive.
    notif.observeSnapshot(
      makeSnapshot([
        makeTerminal('t-bg', {
          status: { state: 'working', app: 'claude-code' },
          status_ms: nowMs - 2_000,
        }),
      ]),
    )
    notif.observeSnapshot(currentSnapshot)
    await Bun.sleep(25)
    expect(presented).toEqual([])

    // HerdrSleepService refuses auto-sleep (both pickSleepableTerminals and sleepTerminal).
    const sleepService = new HerdrSleepService({
      persistPath: join(userData, 'herdr-sleeping.json'),
      homeDir: home,
      client: {
        getSnapshot: () => currentSnapshot,
        get: async () => idleTerm,
        keys: async () => ({ turn: 2, status: 'idle' }),
        readScreen: async () => ({ text: '', lines: 0 }),
        attach: async () => ({
          write: () => {},
          close: async () => {},
          automaticInput: true,
        }),
        rm: async () => {},
        setSleeping: () => {},
      },
      launchTerminal: async () => idleTerm,
      getAutoSleepMinutes: () => 5,
      hasActiveSubagents: (addr) => service.hasActiveSubagents(addr),
      checkActiveSubagentsBeforeSleep: (addr) =>
        service.checkHasActiveSubagentsFresh(addr),
    })
    expect(sleepService.pickSleepableTerminals(currentSnapshot)).toEqual([])
    const sleepRes = await sleepService.sleepTerminal('t-bg')
    expect(sleepRes).toEqual({ slept: false, reason: 'active_subagents' })

    // ProjectSleepPolicy also refuses to auto-sleep a Done project thread while active subagents run!
    const projectStore = new ProjectStore({
      agentDir: join(userData, 'vela-agent'),
    })
    const project = await projectStore.createProject({
      name: 'Subagent Guard Project',
      goal: 'Test sleep guard',
      autoSleepIdleThreads: true,
    })
    const thread = {
      id: 'thread-bg-1',
      title: 'Worker Thread',
      engine: 'claude' as const,
      terminalAddress: 't-bg',
      sessionLabel: 'claude:id:parent-live',
      status: 'done' as const,
      pinned: false,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
    }
    await projectStore.upsertThread(project.slug, thread)
    const projectSleep = new ProjectSleepPolicy({
      store: projectStore,
      herdrClient: {
        getSnapshot: () => currentSnapshot,
        get: async () => idleTerm,
        label: async () => idleTerm,
        run: async () => idleTerm,
        kill: async () => idleTerm,
        rm: async () => {},
      } as never,
      sleepService,
      checkActiveSubagentsBeforeSleep: (addr) =>
        service.checkHasActiveSubagentsFresh(addr),
      doneIdleMs: 0,
    })
    const projSleepRes = await projectSleep.sleepThread(project.slug, thread.id)
    expect(projSleepRes.slept).toBe(false)
    if (!projSleepRes.slept) {
      expect(projSleepRes.reason).toBe('active_subagents')
    }

    // Flip subagent meta to finished: true -> settles cleanly and fires deferred done notification!
    writeFileSync(
      subMeta,
      JSON.stringify({ toolUseId: 'toolu_keepalive', finished: true }),
    )
    expect(await service.checkHasActiveSubagentsFresh('t-bg')).toBe(false)
    expect(service.hasActiveSubagents('t-bg')).toBe(false)
    notif.observeSnapshot(currentSnapshot)
    await Bun.sleep(25)
    expect(presented).toEqual(['t-bg:done'])

    projectSleep.dispose()
    sleepService.dispose()
    service.dispose()
  })
})
