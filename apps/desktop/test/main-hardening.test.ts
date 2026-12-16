import { afterEach, describe, expect, spyOn, test } from 'bun:test'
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
import type {
  RuntimeEvent,
  RuntimeSettingsState,
  VelaRuntime,
} from '@glows777/vela'
import {
  invalidatesLocalProjectCache,
  localProjectRootsFrom,
  tryHandleLocalRequest,
} from '../src/main/desktop-maintenance.ts'
import { createReconnectableEventCatchUp } from '../src/main/event-catchup.ts'
import {
  loadPreferences,
  pinWorkspacePreference,
} from '../src/main/preferences.ts'
import { logAndBuildDroppedEventError } from '../src/main/runtime-events.ts'
import type { AppInfo, DesktopPreferences } from '../src/shared/bridge.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const makeEvent = (seq: number): RuntimeEvent => ({
  seq,
  sessionId: 'sess-1',
  projectId: null,
  timestamp: '2026-12-16T00:00:00.000Z',
  type: 'notify',
  level: 'info',
  message: `evt-${seq}`,
})

describe('event-catchup hardening (#941)', () => {
  test('retries poison pill with capped backoff, skips after 3 non-disconnect failures, calls onDropped once, and preserves replay flag', async () => {
    const delays: number[] = []
    const origSetTimeout = globalThis.setTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => {
      delays.push(Number(ms) || 0)
      return origSetTimeout(fn, 0)
    }) as typeof setTimeout)
    try {
      const catchUp = createReconnectableEventCatchUp({
        retryDelayMs: 10,
        maxRetryDelayMs: 25,
        maxEventAttempts: 3,
      })
      let live!: (e: RuntimeEvent) => void
      const db: RuntimeEvent[] = []
      const rt = {
        events: {
          subscribe: (fn: (e: RuntimeEvent) => void) => {
            live = fn
            return () => {}
          },
          list: async ({ afterSeq = 0 }: { afterSeq?: number } = {}) =>
            db.filter((e) => e.seq > afterSeq),
        },
      } as unknown as VelaRuntime

      // Baseline + live delivery sets replayed: false.
      const seen: Array<{ seq: number; replayed: boolean }> = []
      const dropped: Array<{ seq: number; message: string }> = []
      const skipped: number[] = []
      let attemptsOn2 = 0
      const unsub1 = catchUp.bind(
        rt,
        (event, meta) => {
          if (event.seq === 2) {
            attemptsOn2 += 1
            throw new Error('bad payload')
          }
          seen.push({ seq: event.seq, replayed: meta.replayed })
        },
        () => true,
        {
          onSkipped: (event) => skipped.push(event.seq),
          onDropped: (event, err) =>
            dropped.push({
              seq: event.seq,
              message: err instanceof Error ? err.message : String(err),
            }),
        },
      )
      await catchUp.drain()

      db.push(makeEvent(1))
      live(makeEvent(1))
      await catchUp.drain()
      expect(seen).toEqual([{ seq: 1, replayed: false }])

      // Poison pill seq=2 followed by healthy seq=3.
      db.push(makeEvent(2), makeEvent(3))
      live(makeEvent(2))
      live(makeEvent(3))
      await catchUp.drain()
      expect(attemptsOn2).toBe(3)
      expect(delays).toEqual([10, 20])
      expect(dropped).toEqual([{ seq: 2, message: 'bad payload' }])
      expect(skipped).toContain(2)
      expect(seen).toEqual([
        { seq: 1, replayed: false },
        { seq: 3, replayed: true },
      ])

      // Backoff reset after successful delivery of seq=3: next poison pill starts back at 10ms.
      delays.length = 0
      let attemptsOn4 = 0
      unsub1()
      db.push(makeEvent(4), makeEvent(5))
      const unsub2 = catchUp.bind(
        rt,
        (event, meta) => {
          if (event.seq === 4 && ++attemptsOn4 < 4) {
            throw new Error('still bad')
          }
          seen.push({ seq: event.seq, replayed: meta.replayed })
        },
        () => true,
      )
      await catchUp.drain()
      expect(delays).toEqual([10, 20])
      expect(seen.at(-1)).toEqual({ seq: 5, replayed: true })
      unsub2()
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  test('transport disconnect errors and events.list failures never skip events and cap exponential backoff', async () => {
    const delays: number[] = []
    const origSetTimeout = globalThis.setTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => {
      delays.push(Number(ms) || 0)
      return origSetTimeout(fn, 0)
    }) as typeof setTimeout)
    try {
      const catchUp = createReconnectableEventCatchUp({
        retryDelayMs: 10,
        maxRetryDelayMs: 35,
        maxEventAttempts: 2,
      })
      const db = [makeEvent(1)]
      let listFails = 2
      let handlerDisconnectFails = 3
      const delivered: number[] = []
      const dropped: number[] = []
      const rt = {
        events: {
          subscribe: () => () => {},
          list: async ({ afterSeq = 0 }: { afterSeq?: number } = {}) => {
            if (listFails > 0) {
              listFails -= 1
              throw new Error('sqlite busy')
            }
            return db.filter((e) => e.seq > afterSeq)
          },
        },
      } as unknown as VelaRuntime

      // First bind completes empty baseline so second bind runs in sync mode.
      const unsubBase = catchUp.bind(
        {
          events: {
            subscribe: () => () => {},
            list: async () => [],
          },
        } as unknown as VelaRuntime,
        () => {},
        () => true,
      )
      await catchUp.drain()
      unsubBase()

      const unsub = catchUp.bind(
        rt,
        (event) => {
          if (handlerDisconnectFails > 0) {
            handlerDisconnectFails -= 1
            throw Object.assign(new Error('socket reset'), {
              code: 'ECONNRESET',
            })
          }
          delivered.push(event.seq)
        },
        () => true,
        { onDropped: (e) => dropped.push(e.seq) },
      )
      await catchUp.drain()
      unsub()

      expect(delivered).toEqual([1])
      expect(dropped).toEqual([])
      expect(delays).toEqual([10, 20, 35, 35, 35])
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  test('logAndBuildDroppedEventError names sessionId, seq, and type', () => {
    const spy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const evt = logAndBuildDroppedEventError(
        makeEvent(42),
        new Error('corrupt frame'),
      )
      expect(evt).toMatchObject({
        type: 'error',
        channel: 'local',
        value: { code: 'EVENT_DROPPED' },
      })
      if (evt.type === 'error') {
        expect(evt.value.message).toContain('notify')
        expect(evt.value.message).toContain('42')
        expect(evt.value.message).toContain('sess-1')
        expect(evt.value.message).toContain('corrupt frame')
      }
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('offline local requests (#941)', () => {
  const appInfo: AppInfo = {
    name: 'Vela',
    version: '0.13.2',
    sdkVersion: '0.13.2',
    description: '',
    copyright: '',
    license: 'MIT',
    homepage: 'https://velab.si',
    repository: 'https://github.com/glows777/Vela',
    electron: '45',
    chrome: '130',
    node: '24',
    platform: process.platform,
    arch: process.arch,
  }
  const runtimeSettings = {
    folder: '/tmp/agent',
    lark: { enabled: false },
  } as unknown as RuntimeSettingsState

  test('allows safe local ops offline and fails closed on unapproved paths or driver edits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vela-offline-'))
    dirs.push(root)
    const agentDir = join(root, 'agent')
    const userDataDir = join(root, 'user')
    const pinnedDir = join(root, 'pinned')
    const projectDir = join(root, 'project')
    const outsideDir = join(root, 'outside')
    for (const d of [agentDir, userDataDir, pinnedDir, projectDir, outsideDir])
      mkdirSync(d)
    writeFileSync(join(agentDir, 'vela.db'), 'sqlite-bytes')
    const escapeLink = join(agentDir, 'escape')
    symlinkSync(outsideDir, escapeLink)
    pinWorkspacePreference(pinnedDir, userDataDir)

    const copied: string[] = []
    const links: string[] = []
    const revealed: string[] = []
    const opened: Array<{ dir: string; target: string }> = []
    const savedPrefs: DesktopPreferences[] = []

    const cachedRoots = localProjectRootsFrom([
      {
        id: 'p1',
        channel: 'local',
        cwd: projectDir,
        name: 'Local',
        location: { environment: 'local', cwd: projectDir },
      },
      {
        id: 'p2',
        channel: 'local',
        cwd: outsideDir,
        name: 'Docker',
        location: { environment: 'docker', cwd: '/workspace' },
      },
      { id: 'oc_1', channel: 'lark', sessionId: 's1' },
    ])
    expect(cachedRoots).toEqual([projectDir])
    expect(
      invalidatesLocalProjectCache({
        method: 'updateProject',
        projectId: 'p1',
        patch: { archived: true },
      }),
    ).toBe(true)
    expect(
      invalidatesLocalProjectCache({
        method: 'updateProject',
        projectId: 'p1',
        patch: { defaultEnvironment: 'docker' },
      }),
    ).toBe(true)
    expect(
      invalidatesLocalProjectCache({
        method: 'updateProject',
        projectId: 'p1',
        patch: { defaultEnvironment: 'local' },
      }),
    ).toBe(false)
    expect(
      invalidatesLocalProjectCache({
        method: 'updateProject',
        projectId: 'p1',
        patch: { name: 'Renamed' },
      }),
    ).toBe(false)

    const makeDeps = (
      disconnected: boolean,
      lastRuntimeSettings: RuntimeSettingsState | undefined,
    ) => ({
      disconnected,
      agentDir,
      userDataDir,
      appInfo,
      lastRuntimeSettings,
      cachedLocalProjectRoots: cachedRoots,
      copyText: (t: string) => copied.push(t),
      openExternalUrl: async (u: string) => {
        links.push(u)
      },
      chooseFolder: async () => '/picked/folder',
      chooseFiles: async () => [],
      revealFile: (p: string) => revealed.push(p),
      openFolder: async (dir: string, target: string) => {
        opened.push({ dir, target })
      },
      onPreferencesSaved: (p: DesktopPreferences) => savedPrefs.push(p),
    })

    // Always-local ops work both offline and online.
    for (const offline of [true, false]) {
      expect(
        await tryHandleLocalRequest(
          { method: 'copyMessageCode', text: 'abc' },
          makeDeps(offline, runtimeSettings),
        ),
      ).toEqual({ handled: true, value: undefined })
      expect(
        await tryHandleLocalRequest(
          { method: 'openMessageLink', url: 'https://example.com' },
          makeDeps(offline, runtimeSettings),
        ),
      ).toEqual({ handled: true, value: undefined })
      expect(
        await tryHandleLocalRequest(
          { method: 'chooseFolder' },
          makeDeps(offline, runtimeSettings),
        ),
      ).toEqual({ handled: true, value: '/picked/folder' })
      expect(
        await tryHandleLocalRequest(
          { method: 'chooseFiles' },
          makeDeps(offline, runtimeSettings),
        ),
      ).toEqual({ handled: true, value: [] })
    }
    expect(copied).toEqual(['abc', 'abc'])
    expect(links).toEqual(['https://example.com', 'https://example.com'])

    // Offline-only fallbacks are skipped when connected.
    expect(
      await tryHandleLocalRequest(
        { method: 'databaseSize' },
        makeDeps(false, runtimeSettings),
      ),
    ).toEqual({ handled: false })
    expect(
      await tryHandleLocalRequest(
        { method: 'revealPath', path: agentDir },
        makeDeps(false, runtimeSettings),
      ),
    ).toEqual({ handled: false })
    expect(
      await tryHandleLocalRequest(
        { method: 'openFolderInApp', path: pinnedDir, target: 'terminal' },
        makeDeps(false, runtimeSettings),
      ),
    ).toEqual({ handled: false })
    expect(
      await tryHandleLocalRequest(
        { method: 'savePreferences', input: { theme: 'dark' } },
        makeDeps(false, runtimeSettings),
      ),
    ).toEqual({ handled: false })

    // Offline databaseSize reads agentDir directly.
    expect(
      await tryHandleLocalRequest(
        { method: 'databaseSize' },
        makeDeps(true, runtimeSettings),
      ),
    ).toMatchObject({
      handled: true,
      value: { exists: true, bytes: 12 },
    })

    // Offline revealPath allows strictly inside agentDir and rejects outside/symlink escapes.
    await tryHandleLocalRequest(
      { method: 'revealPath', path: join(agentDir, 'vela.db') },
      makeDeps(true, runtimeSettings),
    )
    expect(revealed).toEqual([join(realpathSync(agentDir), 'vela.db')])
    for (const bad of ['/etc/passwd', outsideDir, escapeLink]) {
      await expect(
        tryHandleLocalRequest(
          { method: 'revealPath', path: bad },
          makeDeps(true, runtimeSettings),
        ),
      ).rejects.toThrow(/outside/i)
    }

    // Offline openFolderInApp allows pinned + cached local projects, rejects outside/docker.
    await tryHandleLocalRequest(
      { method: 'openFolderInApp', path: pinnedDir, target: 'terminal' },
      makeDeps(true, runtimeSettings),
    )
    await tryHandleLocalRequest(
      { method: 'openFolderInApp', path: projectDir, target: 'editor' },
      makeDeps(true, runtimeSettings),
    )
    expect(opened).toEqual([
      { dir: realpathSync(pinnedDir), target: 'terminal' },
      { dir: realpathSync(projectDir), target: 'editor' },
    ])
    await expect(
      tryHandleLocalRequest(
        { method: 'openFolderInApp', path: outsideDir, target: 'terminal' },
        makeDeps(true, runtimeSettings),
      ),
    ).rejects.toThrow(/outside/i)

    // Offline savePreferences rejects defaultDriver and missing cached runtime settings.
    await expect(
      tryHandleLocalRequest(
        { method: 'savePreferences', input: { defaultDriver: 'codex' } },
        makeDeps(true, runtimeSettings),
      ),
    ).rejects.toThrow(/default engine/i)
    await expect(
      tryHandleLocalRequest(
        { method: 'savePreferences', input: { theme: 'dark' } },
        makeDeps(true, undefined),
      ),
    ).rejects.toThrow(/before settings have been loaded/i)
    expect(loadPreferences(userDataDir).theme).toBe('system')

    // Local-only savePreferences succeeds offline using cached runtime settings.
    const saved = await tryHandleLocalRequest(
      {
        method: 'savePreferences',
        input: { theme: 'dark', notificationsMuted: true },
      },
      makeDeps(true, runtimeSettings),
    )
    expect(saved).toMatchObject({
      handled: true,
      value: { theme: 'dark', notificationsMuted: true },
    })
    expect(savedPrefs.at(-1)?.theme).toBe('dark')
    expect(loadPreferences(userDataDir).theme).toBe('dark')
  })
})

test('macOS fullscreen Cmd+W waits for leave-full-screen and cancels when reopened (#941)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-fs-hide-'))
  dirs.push(dir)
  const fixture = join(import.meta.dir, 'fixtures/fullscreen-hide.ts')
  const result = await Bun.$`${process.execPath} ${fixture}`
    .env({ PATH: process.env.PATH, HOME: dir, VELA_DIR: dir })
    .json()
  expect(result).toEqual({ ok: true })
})
