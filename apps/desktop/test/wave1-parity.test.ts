import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime, type VelaRuntime } from '@glows777/vela'
import { $ } from 'bun'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  type ExternalAppRunner,
  openFolderInExternalApp,
  readDatabaseSize,
} from '../src/main/desktop-maintenance.ts'
import {
  resolveGlobalDefaultDriver,
  validateDefaultDriver,
} from '../src/main/engine-selection.ts'
import { buildNotificationOptions } from '../src/main/notifications-model.ts'
import {
  loadPreferences,
  pinWorkspacePreference,
  savePreferences,
} from '../src/main/preferences.ts'
import {
  handleDesktopOwnerRequest,
  resolveSessionEngineDefaults,
} from '../src/main/runtime-owner.ts'
import { handleDesktopRoutineRequest } from '../src/main/runtime-routines.ts'
import { ToolCard } from '../src/renderer/components/tool-card.tsx'
import {
  buildEmptyDaemonSource,
  projectLiveTurnSnapshot,
} from '../src/renderer/components/use-daemon-conversation-source.ts'
import { resolveDraftDefaults } from '../src/renderer/components/use-engine-draft.ts'
import { applyStreamEvent } from '../src/renderer/session/stream-state.ts'
import { formatStorageBytes } from '../src/renderer/settings/logs-data.tsx'
import type { ExternalAppTarget, Routine } from '../src/shared/bridge.ts'
import {
  engineLabel,
  filterEngineModels,
  preserveCompatibleThinking,
} from '../src/shared/engine.ts'

const dirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('commandExecution RunningBashCard and settlement', () => {
  test('renders running commandExecution in RunningBashCard with stripped command and output tail', () => {
    const running = renderToStaticMarkup(
      createElement(ToolCard, {
        tool: {
          id: 'cmd-1',
          name: 'commandExecution',
          input: "/bin/zsh -lc 'bun test apps/desktop'",
          output: 'line 1\nline 2\n',
          status: 'running',
        },
        sessionId: 's1',
      }),
    )
    expect(running).toContain('<section')
    expect(running).toContain('data-tool-name="commandExecution"')
    expect(running).toContain('data-tool-status="running"')
    expect(running).toContain('bun test apps/desktop')
    expect(running).not.toContain('/bin/zsh -lc')
    expect(running).toContain('<pre')
    expect(running).toContain('line 2')

    const bash = renderToStaticMarkup(
      createElement(ToolCard, {
        tool: {
          id: 'cmd-bash',
          name: 'bash',
          input: { command: 'ls -la' },
          status: 'running',
        },
        sessionId: 's1',
      }),
    )
    expect(bash).toContain('<section')
    expect(bash).toContain('data-tool-name="bash"')

    const done = renderToStaticMarkup(
      createElement(ToolCard, {
        tool: {
          id: 'cmd-1',
          name: 'commandExecution',
          input: "/bin/zsh -lc 'bun test apps/desktop'",
          output: 'ok',
          status: 'done',
          durationMs: 420,
        },
        sessionId: 's1',
      }),
    )
    expect(done).not.toContain('<section')
    expect(done).toContain('data-tool-name="commandExecution"')
    expect(done).toContain('data-tool-status="done"')
    expect(done).toContain('aria-expanded="false"')
  })

  test('settles live and committed running commandExecution calls on run_finished', () => {
    let state = applyStreamEvent({
      streams: {},
      messages: {
        s1: [
          {
            id: 'm1',
            runId: 'r1',
            sessionId: 's1',
            role: 'assistant',
            text: '',
            createdAt: '2026-12-16T00:00:00.000Z',
            tools: [
              {
                id: 'committed-cmd',
                name: 'commandExecution',
                input: 'sleep 10',
                status: 'running',
              },
            ],
          },
        ],
      },
      channel: 'local',
      driver: 'codex',
      event: {
        type: 'tool_started',
        sessionId: 's1',
        runId: 'r1',
        toolCallId: 'live-cmd',
        toolName: 'commandExecution',
        input: 'echo live',
      },
    })
    state = applyStreamEvent({
      ...state,
      channel: 'local',
      driver: 'codex',
      event: {
        type: 'tool_output_delta',
        sessionId: 's1',
        runId: 'r1',
        toolCallId: 'live-cmd',
        toolName: 'commandExecution',
        delta: 'streaming tail',
        replace: true,
      },
    })
    expect(state.streams.s1?.tools[0]?.output).toBe('streaming tail')

    state = applyStreamEvent({
      ...state,
      channel: 'local',
      driver: 'codex',
      event: { type: 'run_finished', sessionId: 's1', runId: 'r1' },
    })
    expect(state.streams.s1).toBeUndefined()
    expect(state.messages.s1?.[0]?.tools?.[0]).toMatchObject({
      id: 'committed-cmd',
      status: 'error',
      isError: true,
    })
  })
})

describe('notifications mute and preferences', () => {
  test('buildNotificationOptions and controller propagate silent flag from mute state', async () => {
    expect(
      buildNotificationOptions(
        { title: 'Done', body: 'Ready', sessionId: 's1', channel: 'local' },
        false,
      ),
    ).toEqual({ title: 'Done', body: 'Ready', silent: false })
    expect(
      buildNotificationOptions(
        { title: 'Done', body: 'Ready', sessionId: 's1', channel: 'local' },
        true,
      ),
    ).toEqual({ title: 'Done', body: 'Ready', silent: true })

    const fixture = join(import.meta.dir, 'fixtures/notifications-mute.ts')
    const emitted = await $`${process.execPath} ${fixture}`.json()
    expect(emitted).toEqual([
      {
        title: 'Verify notifications',
        body: 'Finished and ready to review.',
        silent: false,
      },
      {
        title: 'Verify notifications',
        body: 'Finished and ready to review.',
        silent: true,
      },
    ])
  })

  test('preferences persist notificationsMuted and defaultDriver and omit default values', () => {
    const dir = makeTempDir('vela-parity-prefs-')
    expect(loadPreferences(dir).notificationsMuted).toBeUndefined()
    expect(loadPreferences(dir).defaultDriver).toBeUndefined()

    savePreferences({ notificationsMuted: true, defaultDriver: 'codex' }, dir)
    expect(loadPreferences(dir)).toMatchObject({
      notificationsMuted: true,
      defaultDriver: 'codex',
    })

    savePreferences({ notificationsMuted: false, defaultDriver: 'vela' }, dir)
    const cleared = loadPreferences(dir)
    expect('notificationsMuted' in cleared).toBe(false)
    expect('defaultDriver' in cleared).toBe(false)

    writeFileSync(
      join(dir, 'desktop-preferences.json'),
      JSON.stringify({
        notificationsMuted: 'yes',
        defaultDriver: 'unknown-engine',
      }),
    )
    const sanitized = loadPreferences(dir)
    expect('notificationsMuted' in sanitized).toBe(false)
    expect('defaultDriver' in sanitized).toBe(false)
  })
})

describe('engine filtering, thinking preservation, and global default', () => {
  test('filterEngineModels matches multi-token queries across name and id', () => {
    const models = [
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
      { id: 'openai/gpt-5', name: 'GPT-5' },
      { id: 'openai/gpt-5-mini', name: 'GPT-5 Mini' },
    ]
    expect(filterEngineModels(models, '')).toHaveLength(3)
    expect(filterEngineModels(models, 'sonnet').map((m) => m.id)).toEqual([
      'anthropic/claude-sonnet-4',
    ])
    expect(filterEngineModels(models, 'openai mini').map((m) => m.id)).toEqual([
      'openai/gpt-5-mini',
    ])
    expect(filterEngineModels(models, 'nonexistent')).toEqual([])
  })

  test('preserveCompatibleThinking keeps supported levels and clears unsupported ones', () => {
    expect(preserveCompatibleThinking(undefined, ['low', 'high'])).toBe(
      undefined,
    )
    expect(preserveCompatibleThinking('high', ['low', 'high', 'max'])).toBe(
      'high',
    )
    expect(preserveCompatibleThinking('xhigh', ['off', 'low', 'high'])).toBe(
      undefined,
    )
    expect(preserveCompatibleThinking('medium', [])).toBe(undefined)
    expect(engineLabel('codex')).toBe('Codex')
    expect(engineLabel('custom')).toBe('custom')
  })

  test('resolveDraftDefaults applies global default only when scope lacks an explicit override', () => {
    const settings = {
      defaultDriver: 'codex' as const,
    }
    const projects = [{ id: 'proj-1' }]
    expect(
      resolveDraftDefaults('', { driver: 'vela' }, settings, projects),
    ).toEqual({ driver: 'codex' })
    expect(
      resolveDraftDefaults('proj-1', { driver: 'vela' }, settings, projects),
    ).toEqual({ driver: 'vela' })
    expect(
      resolveDraftDefaults(
        '',
        { driver: 'vela', model: 'anthropic/claude' },
        settings,
        projects,
      ),
    ).toEqual({ driver: 'vela', model: 'anthropic/claude' })
  })

  test('validateDefaultDriver and resolveGlobalDefaultDriver handle available and uninstalled engines', async () => {
    const dir = makeTempDir('vela-parity-driver-')
    let codexAvailable = true
    const rt = {
      drivers: {
        list: async () => [
          { id: 'vela', available: true },
          { id: 'codex', available: codexAvailable },
        ],
      },
    } as unknown as VelaRuntime

    expect(await validateDefaultDriver(rt, 'vela')).toBe('vela')
    expect(await validateDefaultDriver(rt, 'codex')).toBe('codex')
    await expect(validateDefaultDriver(rt, 'bogus')).rejects.toThrow(
      /supported engine/,
    )

    savePreferences({ defaultDriver: 'codex' }, dir)
    expect(await resolveGlobalDefaultDriver(rt, dir)).toBe('codex')
    expect(
      await resolveSessionEngineDefaults(rt, dir, undefined, 'local'),
    ).toEqual({ driver: 'codex' })
    expect(
      await resolveSessionEngineDefaults(rt, dir, undefined, 'docker-dev'),
    ).toEqual({})

    codexAvailable = false
    expect(await resolveGlobalDefaultDriver(rt, dir)).toBeUndefined()
    await expect(validateDefaultDriver(rt, 'codex')).rejects.toThrow(
      /unavailable/,
    )
  })
})

describe('database size and open-in-app validation', () => {
  test('readDatabaseSize handles missing, main-only, and WAL/SHM databases', async () => {
    const dir = makeTempDir('vela-parity-db-')
    expect(await readDatabaseSize(dir)).toEqual({
      path: join(dir, 'vela.db'),
      bytes: 0,
      includesWal: false,
      exists: false,
    })

    writeFileSync(join(dir, 'vela.db'), Buffer.alloc(1024))
    expect(await readDatabaseSize(dir)).toEqual({
      path: join(dir, 'vela.db'),
      bytes: 1024,
      includesWal: false,
      exists: true,
    })

    writeFileSync(join(dir, 'vela.db-wal'), Buffer.alloc(512))
    writeFileSync(join(dir, 'vela.db-shm'), Buffer.alloc(256))
    expect(await readDatabaseSize(dir)).toEqual({
      path: join(dir, 'vela.db'),
      bytes: 1792,
      includesWal: true,
      exists: true,
    })

    expect(formatStorageBytes(0)).toBe('0 B')
    expect(formatStorageBytes(512)).toBe('512 B')
    expect(formatStorageBytes(1536)).toBe('1.5 KB')
    expect(formatStorageBytes(4.2 * 1024 * 1024)).toBe('4.2 MB')
    expect(formatStorageBytes(1.25 * 1024 * 1024 * 1024)).toBe('1.25 GB')
  })

  test('openFolderInExternalApp passes argv arrays without shell interpolation and rejects invalid inputs', async () => {
    const calls: { command: string; args: readonly string[] }[] = []
    const weirdDir = '/fixture/dir with spaces; $(touch pwned)'
    const runner: ExternalAppRunner = async (command, args) => {
      calls.push({ command, args })
      if (args[0] === '-Ra' && args[1] !== 'Zed') {
        throw new Error('Unable to find application')
      }
    }

    const fakeAppsDir = makeTempDir('vela-parity-apps-')
    mkdirSync(join(fakeAppsDir, 'Terminal.app'))
    await openFolderInExternalApp(weirdDir, 'terminal', {
      platform: 'darwin',
      env: {},
      run: runner,
      terminalOptions: {
        home: fakeAppsDir,
        macAppDirs: [fakeAppsDir],
        readPlistFile: async () => null,
      },
    })
    expect(calls.at(-1)).toEqual({
      command: '/usr/bin/open',
      args: ['-b', 'com.apple.Terminal', weirdDir],
    })

    calls.length = 0
    await openFolderInExternalApp(weirdDir, 'editor', {
      platform: 'darwin',
      env: { VISUAL: '/usr/local/bin/zed --wait' },
      run: runner,
    })
    expect(calls).toEqual([
      { command: '/usr/bin/open', args: ['-Ra', 'Zed'] },
      { command: '/usr/bin/open', args: ['-a', 'Zed', weirdDir] },
    ])

    calls.length = 0
    await openFolderInExternalApp(weirdDir, 'editor', {
      platform: 'darwin',
      env: { EDITOR: 'rm -rf /' },
      run: runner,
    })
    expect(calls.some((c) => c.command.includes('rm'))).toBe(false)
    expect(calls.at(-1)).toEqual({
      command: '/usr/bin/open',
      args: ['-a', 'Zed', weirdDir],
    })

    await expect(
      openFolderInExternalApp(weirdDir, 'editor', {
        platform: 'darwin',
        env: {},
        run: async () => {
          throw new Error('not found')
        },
      }),
    ).rejects.toThrow(/No supported code editor/)

    await expect(
      openFolderInExternalApp('relative/path', 'terminal', {
        platform: 'darwin',
        run: runner,
      }),
    ).rejects.toThrow(/absolute/)
    await expect(
      openFolderInExternalApp('/fixture/\0bad', 'terminal', {
        platform: 'darwin',
        run: runner,
      }),
    ).rejects.toThrow(/absolute/)
    await expect(
      openFolderInExternalApp('/fixture', 'browser' as ExternalAppTarget, {
        platform: 'darwin',
        run: runner,
      }),
    ).rejects.toThrow(/Unsupported/)
    await expect(
      openFolderInExternalApp('/fixture', 'terminal', {
        platform: 'win32',
        run: runner,
      }),
    ).rejects.toThrow(/not supported/)
  })

  test('openFolderInApp owner RPC enforces project/workspace allowlist and rejects files, VELA_DIR, and escaping symlinks', async () => {
    const root = makeTempDir('vela-parity-owner-')
    const agentDir = join(root, 'agent')
    const userDataDir = join(root, 'userdata')
    const projectDir = join(root, 'project')
    const pinnedDir = join(root, 'pinned')
    const outsideDir = join(root, 'outside')
    mkdirSync(agentDir)
    mkdirSync(userDataDir)
    mkdirSync(projectDir)
    mkdirSync(pinnedDir)
    mkdirSync(outsideDir)
    const fileInside = join(projectDir, 'notes.txt')
    writeFileSync(fileInside, 'hello')
    const escapingLink = join(projectDir, 'escape')
    symlinkSync(outsideDir, escapingLink)

    pinWorkspacePreference(pinnedDir, userDataDir)

    const rt = createRuntime({ agentDir, mcp: false })
    const opened: { path: string; target: ExternalAppTarget }[] = []
    const openStub = async (path: string, target: ExternalAppTarget) => {
      opened.push({ path, target })
    }
    try {
      await rt.projects.create({ name: 'Local', cwd: projectDir })
      await rt.projects.create({
        name: 'Remote',
        cwd: outsideDir,
        defaultLocation: { environment: 'docker-box', cwd: '/workspace' },
      })

      const dbSize = (await handleDesktopOwnerRequest(
        rt,
        userDataDir,
        { method: 'databaseSize' },
        () => {},
        openStub,
      )) as { path: string; bytes: number; exists: boolean }
      expect(dbSize).toMatchObject({
        path: join(agentDir, 'vela.db'),
        exists: true,
      })
      expect(dbSize.bytes).toBeGreaterThan(0)

      await handleDesktopOwnerRequest(
        rt,
        userDataDir,
        { method: 'openFolderInApp', path: projectDir, target: 'editor' },
        () => {},
        openStub,
      )
      await handleDesktopOwnerRequest(
        rt,
        userDataDir,
        { method: 'openFolderInApp', path: pinnedDir, target: 'terminal' },
        () => {},
        openStub,
      )
      expect(opened).toEqual([
        { path: realpathSync(projectDir), target: 'editor' },
        { path: realpathSync(pinnedDir), target: 'terminal' },
      ])

      for (const badPath of [
        agentDir,
        outsideDir,
        fileInside,
        escapingLink,
        join(projectDir, 'missing'),
        'relative',
      ]) {
        await expect(
          handleDesktopOwnerRequest(
            rt,
            userDataDir,
            { method: 'openFolderInApp', path: badPath, target: 'terminal' },
            () => {},
            openStub,
          ),
        ).rejects.toThrow()
      }
      expect(opened).toHaveLength(2)
    } finally {
      await rt.dispose()
    }
  })
})

describe('routines rootId round-trip', () => {
  test('preserves rootId for local non-hub threads and Lark topic bindings while omitting for roots', async () => {
    const rt = createRuntime({ ephemeral: true, mcp: false })
    try {
      const localProj = await rt.projects.create({
        name: 'Local',
        hubSessionId: true,
      })
      const thread = await rt.sessions.create({
        projectId: localProj.id,
        kind: 'work',
        name: 'Worker thread',
      })
      const hubRoutine = (await handleDesktopRoutineRequest(rt, undefined, {
        method: 'createRoutine',
        channel: 'local',
        target: { chatId: localProj.id },
        input: { message: 'Hub ping', schedule: { time: '09:00' } },
      })) as Routine
      expect(hubRoutine.rootId).toBeUndefined()

      const threadRoutine = (await handleDesktopRoutineRequest(rt, undefined, {
        method: 'createRoutine',
        channel: 'local',
        target: { chatId: localProj.id, rootId: thread.id },
        input: { message: 'Thread ping', schedule: { time: '10:00' } },
      })) as Routine
      expect(threadRoutine.rootId).toBe(thread.id)

      const listed = (await handleDesktopRoutineRequest(rt, undefined, {
        method: 'listRoutines',
        channel: 'local',
        chatId: localProj.id,
      })) as { routines: Routine[] }
      expect(
        listed.routines.find((r) => r.id === threadRoutine.id)?.rootId,
      ).toBe(thread.id)

      const edited = (await handleDesktopRoutineRequest(rt, undefined, {
        method: 'editRoutine',
        channel: 'local',
        chatId: localProj.id,
        id: threadRoutine.id,
        input: { message: 'Thread ping updated' },
      })) as Routine
      expect(edited.rootId).toBe(thread.id)

      const larkProj = await rt.projects.create({
        name: 'Group',
        hubSessionId: true,
      })
      const topicSession = await rt.sessions.create({
        projectId: larkProj.id,
        kind: 'work',
        name: 'Topic A',
      })
      await rt.bindings.upsert({
        channel: 'lark',
        externalId: 'oc_group_1',
        kind: 'group',
        projectId: larkProj.id,
        sessionId: larkProj.hubSessionId,
        enabled: true,
      })
      await rt.bindings.upsert({
        channel: 'lark',
        externalId: 'oc_group_1',
        threadId: 'omt_thread_9',
        kind: 'group',
        projectId: larkProj.id,
        sessionId: topicSession.id,
        config: { rootId: 'om_root_99' },
        enabled: true,
      })
      const larkRoutine = (await handleDesktopRoutineRequest(rt, undefined, {
        method: 'createRoutine',
        channel: 'lark',
        target: { chatId: 'oc_group_1', rootId: 'om_root_99' },
        input: { message: 'Topic check', schedule: { time: '11:00' } },
      })) as Routine
      expect(larkRoutine.rootId).toBe('om_root_99')
    } finally {
      await rt.dispose()
    }
  })

  test('projectLiveTurnSnapshot projects P1 LiveTurnSnapshotDto and LiveStreamState into CanonicalLiveTurn', () => {
    expect(projectLiveTurnSnapshot(undefined, null)).toBeNull()
    expect(
      projectLiveTurnSnapshot(undefined, {
        sessionId: 's1',
        runId: 'r1',
        revision: 4,
        durableThroughSeq: 12,
        status: 'streaming',
        text: 'Partial reply',
        thinking: 'Reasoning',
        thinkingActive: true,
        blocks: [],
        tools: [],
      }),
    ).toEqual({
      turn: 4,
      phase: 'streaming',
      text: 'Partial reply',
      thinking: 'Reasoning',
      showHeader: true,
    })
    expect(
      projectLiveTurnSnapshot(undefined, {
        sessionId: 's1',
        runId: 'r1',
        revision: 5,
        durableThroughSeq: 14,
        status: 'committed',
        text: '',
        thinking: '',
        thinkingActive: false,
        blocks: [],
        tools: [],
      }),
    ).toBeNull()
    expect(
      projectLiveTurnSnapshot({
        channel: 'local',
        runId: 'r2',
        revision: 2,
        text: 'Waiting',
        thinking: '',
        thinkingActive: false,
        suspended: true,
        tools: [],
      }),
    ).toEqual({
      turn: 2,
      phase: 'settling',
      text: 'Waiting',
      thinking: null,
      showHeader: true,
    })
    const emptySource = buildEmptyDaemonSource({
      sessionId: 'p1',
      place: 'project:p1',
      label: 'Project chat',
      emptyContent: null,
    })
    expect(emptySource.kind).toBe('daemon')
    expect(emptySource.turns).toEqual([])
  })
})
