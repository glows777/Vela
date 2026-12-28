import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import type { HerdrIpcSender } from '../src/main/herdr/ipc-dispatch.ts'
import type { HerdrNotificationPayload } from '../src/main/herdr/notifications.ts'
import { encodeClaudeCwd } from '../src/main/herdr/parsers/normalize.ts'
import {
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import { dispatchWorkspaceInspectorRequest } from '../src/main/workspace-inspector/dispatch.ts'
import type { Message } from '../src/shared/bridge.ts'
import type {
  HerdrAttachEvent,
  HerdrSnapshot,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  WorkspaceDirListing,
  WorkspaceFilePreview,
  WorkspaceGitStatus,
} from '../src/shared/workspace-inspector.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const UUID_1 = '11111111-2222-3333-4444-555555555551'
const UUID_2 = '11111111-2222-3333-4444-555555555552'

const activeCores: FakeHerdrCore[] = []
const activeRuntimes: HerdrRuntime[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function trackCore(core: FakeHerdrCore): FakeHerdrCore {
  activeCores.push(core)
  return core
}

function makeFileReadingCore(): FakeHerdrCore {
  return trackCore(
    new FakeHerdrCore({
      onRpc: (call) => {
        if (call.method !== 'file.read') return undefined
        const targetPath = String(call.params.path ?? '')
        const raw = readFileSync(targetPath, 'utf8')
        const allLines = raw.split('\n').filter((line) => line.length > 0)
        const offset =
          typeof call.params.offset === 'number' ? call.params.offset : 1
        const limit =
          typeof call.params.limit === 'number'
            ? call.params.limit
            : allLines.length
        const startIdx = Math.max(0, offset - 1)
        const slice = allLines.slice(startIdx, startIdx + Math.max(0, limit))
        return {
          text: slice.length > 0 ? `${slice.join('\n')}\n` : '',
          first: slice.length > 0 ? startIdx + 1 : 0,
          last: slice.length > 0 ? startIdx + slice.length : 0,
          lines: allLines.length,
        }
      },
    }),
  )
}

function trackRuntime(runtime: HerdrRuntime): HerdrRuntime {
  activeRuntimes.push(runtime)
  return runtime
}

function makeSender(id: number): {
  sender: HerdrIpcSender
  events: Array<{ streamId: string; event: HerdrAttachEvent }>
  destroy(): void
} {
  let destroyed = false
  const events: Array<{ streamId: string; event: HerdrAttachEvent }> = []
  return {
    sender: {
      id,
      isDestroyed: () => destroyed,
      sendEvent: (streamId, event) => {
        events.push({ streamId, event })
      },
    },
    events,
    destroy: () => {
      destroyed = true
    },
  }
}

function claudeLine(role: 'user' | 'assistant', text: string, uuid: string) {
  if (role === 'user') {
    return JSON.stringify({
      type: 'user',
      uuid,
      timestamp: '2026-12-20T00:00:00.000Z',
      message: { role: 'user', content: text },
    })
  }
  return JSON.stringify({
    type: 'assistant',
    uuid,
    timestamp: '2026-12-20T00:00:01.000Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  })
}

function createClaudeTranscriptFile(
  homeDir: string,
  cwd: string,
  sessionId: string,
  initialText: string,
): string {
  const dir = join(homeDir, '.claude', 'projects', encodeClaudeCwd(cwd))
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, `${sessionId}.jsonl`)
  writeFileSync(
    filePath,
    `${claudeLine('user', 'hello', `u-${sessionId}`)}\n${claudeLine('assistant', initialText, `a-${sessionId}`)}\n`,
    'utf8',
  )
  return filePath
}

function collectTransitiveElectronImports(entryPath: string): string[] {
  const visited = new Set<string>()
  const violations: string[] = []

  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const source = readFileSync(abs, 'utf8')
    const { importedFiles } = ts.preProcessFile(source, true, true)
    for (const imported of importedFiles) {
      const spec = imported.fileName
      if (spec === 'electron' || spec.startsWith('electron/')) {
        violations.push(`${abs} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const base = resolve(dirname(abs), spec)
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        join(base, 'index.ts'),
      ]
      const target = candidates.find((candidate) => existsSync(candidate))
      if (target) visit(target)
    }
  }

  visit(entryPath)
  return violations
}

afterEach(async () => {
  for (const runtime of activeRuntimes.splice(0)) runtime.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Electron-free HerdrRuntime and Workspace Inspector dispatch', () => {
  test('runtime.ts and workspace-inspector/dispatch.ts have zero direct or transitive electron imports', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const runtimePath = resolve(desktopRoot, 'src/main/herdr/runtime.ts')
    const dispatchPath = resolve(
      desktopRoot,
      'src/main/workspace-inspector/dispatch.ts',
    )
    expect(collectTransitiveElectronImports(runtimePath)).toEqual([])
    expect(collectTransitiveElectronImports(dispatchPath)).toEqual([])
  })

  test('refcounts multi-client transcript watches and isolates attach streams on disconnect', async () => {
    const homeDir = makeTempDir('vela-herdr-rt-home-')
    const userDataDir = makeTempDir('vela-herdr-rt-data-')
    const cwd = '/workspace/shared-app'
    const t1Path = createClaudeTranscriptFile(homeDir, cwd, UUID_1, 'first t1')
    createClaudeTranscriptFile(homeDir, cwd, UUID_2, 'first t2')

    const core = makeFileReadingCore()
    core.terminals.set(
      't1',
      makeTerminalRecord('t1', {
        cwd,
        argv: ['claude', '--session-id', UUID_1],
        labels: { 'vela.session': `claude:id:${UUID_1}` },
        status: { state: 'idle', app: 'claude-code' },
        foreground: { pid: 201, name: 'claude', argv: ['claude'], cwd },
      }),
    )
    core.terminals.set(
      't2',
      makeTerminalRecord('t2', {
        cwd,
        argv: ['claude', '--session-id', UUID_2],
        labels: { 'vela.session': `claude:id:${UUID_2}` },
        status: { state: 'idle', app: 'claude-code' },
        foreground: { pid: 202, name: 'claude', argv: ['claude'], cwd },
      }),
    )
    await core.listen()

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: homeDir },
        { userDataDir },
      ),
    )
    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      3000,
      'runtime connected',
    )

    const unwatchSpy = spyOn(runtime.transcriptService, 'unwatch')
    const updates: HerdrTranscriptState<Message>[] = []
    const unsubTranscript = runtime.subscribeTranscript((state) => {
      updates.push(state)
    })

    const clientA = makeSender(101)
    const clientB = makeSender(202)
    const clientC = makeSender(303)

    // Client A watches t1 (twice, idempotent) and t2; Client B also watches t1.
    const stateA1 = (await runtime.handleRequest(clientA.sender, {
      method: 'getTranscript',
      terminal: 't1',
      watch: true,
    })) as HerdrTranscriptState<Message>
    expect(stateA1.binding.kind).toBe('file')
    expect(stateA1.messages.some((m) => m.text.includes('first t1'))).toBe(true)
    await runtime.handleRequest(clientA.sender, {
      method: 'getTranscript',
      terminal: 't1',
      watch: true,
    })
    await runtime.handleRequest(clientA.sender, {
      method: 'getTranscript',
      terminal: 't2',
      watch: true,
    })
    await runtime.handleRequest(clientB.sender, {
      method: 'getTranscript',
      terminal: 't1',
      watch: true,
    })

    // Open interactive Desktop attach streams for both clients plus an observe-only
    // stream on Client A to verify observe streams close immediately on disconnect
    // while non-observe Desktop holds park cleanly and stay isolated from the sender.
    await runtime.handleRequest(clientA.sender, {
      method: 'attach',
      streamId: 'stream-a',
      opts: { terminal: 't2', cols: 80, rows: 24 },
    })
    await runtime.handleRequest(clientA.sender, {
      method: 'attach',
      streamId: 'stream-a-obs',
      opts: { terminal: 't2', cols: 0, rows: 0, observe: true },
    })
    await runtime.handleRequest(clientB.sender, {
      method: 'attach',
      streamId: 'stream-b',
      opts: { terminal: 't1', cols: 80, rows: 24 },
    })
    const conn = core.latestConnection()
    const streamChannels = [...conn.streams.keys()].filter(
      (ch) => ch !== conn.eventChannel,
    )
    expect(streamChannels.length).toBe(3)
    const [channelA, channelAObs, channelB] = streamChannels as [
      number,
      number,
      number,
    ]

    // Unrelated Client C calling unwatchTranscript must not affect active watchers.
    await runtime.handleRequest(clientC.sender, {
      method: 'unwatchTranscript',
      terminal: 't1',
    })
    expect(unwatchSpy).not.toHaveBeenCalled()

    // Client A disconnects: t2 (exclusive to A) is unwatched, Client A's observe
    // stream closes immediately, and its non-observe Desktop hold is parked
    // (isolated from Client A) while Client B's t1 watch & stream-b stay live.
    const eventsBeforeA = clientA.events.length
    runtime.disconnectClient(clientA.sender.id)

    expect(unwatchSpy.mock.calls.map((args) => args[0])).toEqual(['t2'])
    await waitFor(
      () => conn.streams.get(channelAObs)?.closed === true,
      2000,
      'client A observe attach closed',
    )
    expect(conn.streams.get(channelA)?.closed).toBe(false)
    conn.sendStreamData(channelA, 'parked-ignored')
    await Bun.sleep(20)
    expect(clientA.events.length).toBe(eventsBeforeA)
    expect(conn.streams.get(channelB)?.closed).toBe(false)

    // Client B's attach stream still delivers PTY output and accepts control writes.
    conn.sendStreamData(channelB, 'still-alive')
    await waitFor(
      () =>
        clientB.events.some(
          (entry) =>
            entry.streamId === 'stream-b' &&
            entry.event.type === 'data' &&
            new TextDecoder().decode(entry.event.data).includes('still-alive'),
        ),
      2000,
      'client B still receives attach output',
    )
    runtime.handleAttachControl(clientB.sender.id, {
      type: 'resize',
      streamId: 'stream-b',
      cols: 100,
      rows: 30,
    })

    // Confirm t1 is genuinely still watched on disk for Client B.
    appendFileSync(
      t1Path,
      `${claudeLine('assistant', 'second t1 after A left', 'a-follow-up')}\n`,
      'utf8',
    )
    await waitFor(
      () =>
        updates.some(
          (state) =>
            state.terminal === 't1' &&
            state.messages.some((m) =>
              m.text.includes('second t1 after A left'),
            ),
        ),
      3000,
      't1 live update after client A disconnect',
    )

    // Client B unwatches t1 -> last watcher leaves, so transcriptService.unwatch('t1') fires once.
    await runtime.handleRequest(clientB.sender, {
      method: 'unwatchTranscript',
      terminal: 't1',
    })
    expect(unwatchSpy.mock.calls.map((args) => args[0])).toEqual(['t2', 't1'])

    // Duplicate unwatch / disconnect from Client B does not fire unwatch('t1') again.
    await runtime.handleRequest(clientB.sender, {
      method: 'unwatchTranscript',
      terminal: 't1',
    })
    const eventsBeforeB = clientB.events.length
    runtime.disconnectClient(clientB.sender.id)
    expect(unwatchSpy.mock.calls.map((args) => args[0])).toEqual(['t2', 't1'])
    expect(conn.streams.get(channelB)?.closed).toBe(false)
    conn.sendStreamData(channelB, 'parked-ignored-b')
    await Bun.sleep(20)
    expect(clientB.events.length).toBe(eventsBeforeB)

    // Disposing the runtime closes all parked holds with zero leaks.
    runtime.dispose()
    expect(runtime.registry.parkedSize).toBe(0)
    await waitFor(
      () =>
        conn.streams.get(channelA)?.closed === true &&
        conn.streams.get(channelB)?.closed === true,
      2000,
      'parked holds closed on dispose',
    )

    unsubTranscript()
    unwatchSpy.mockRestore()
  })

  test('disconnecting while getTranscript(watch: true) is in flight unwatches cleanly', async () => {
    const homeDir = makeTempDir('vela-herdr-rt-race-home-')
    const userDataDir = makeTempDir('vela-herdr-rt-race-data-')
    const cwd = '/workspace/race-app'
    const core = trackCore(new FakeHerdrCore())
    core.terminals.set(
      'box/t-race',
      makeTerminalRecord('box/t-race', {
        cwd,
        argv: ['claude', '--session-id', UUID_1],
        labels: { 'vela.session': `claude:id:${UUID_1}` },
        status: { state: 'idle', app: 'claude-code' },
        foreground: { pid: 205, name: 'claude', argv: ['claude'], cwd },
      }),
    )
    await core.listen()

    let releaseRead!: () => void
    const readStarted = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let unblockRead!: () => void
    const gate = new Promise<void>((resolve) => {
      unblockRead = resolve
    })

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: homeDir },
        {
          userDataDir,
          transcriptOptions: {
            io: {
              homeDir,
              isLocal: () => false,
              readLines: async () => {
                releaseRead()
                await gate
                return { lines: [], nextOffset: 0, eof: true }
              },
              readLocalFile: async () => null,
              exec: async () => ({
                code: 0,
                stdout: '',
                stderr: '',
                timedOut: false,
                truncated: false,
              }),
            },
          },
        },
      ),
    )
    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      3000,
      'race runtime connected',
    )

    const unwatchSpy = spyOn(runtime.transcriptService, 'unwatch')
    const clientA = makeSender(501)
    const pending = runtime.handleRequest(clientA.sender, {
      method: 'getTranscript',
      terminal: 'box/t-race',
      watch: true,
    })

    await readStarted
    runtime.disconnectClient(clientA.sender.id)
    expect(unwatchSpy.mock.calls.map((args) => args[0])).toEqual(['box/t-race'])

    unblockRead()
    await pending
    unwatchSpy.mockRestore()
  })

  test('tracks per-client active terminals, persists settings, pauses/resumes, and disposes cleanly', async () => {
    const homeDir = makeTempDir('vela-herdr-rt-notify-home-')
    const userDataDir = makeTempDir('vela-herdr-rt-notify-data-')
    const core = trackCore(new FakeHerdrCore())
    core.terminals.set(
      't1',
      makeTerminalRecord('t1', {
        status: { state: 'working', app: 'claude-code' },
        status_ms: 100,
        turn: 1,
      }),
    )
    core.terminals.set(
      't2',
      makeTerminalRecord('t2', {
        status: { state: 'working', app: 'claude-code' },
        status_ms: 100,
        turn: 1,
      }),
    )
    await core.listen()

    const presented: HerdrNotificationPayload[] = []
    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: homeDir },
        {
          userDataDir,
          notifications: {
            present: (payload) => {
              presented.push(payload)
              return undefined
            },
            onNavigateTerminal: () => {},
            isWindowFocused: () => true,
            isHerdrFrontmost: async () => false,
            env: {},
          },
        },
      ),
    )
    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      3000,
      'notify runtime connected',
    )

    const clientA = makeSender(11)
    const clientB = makeSender(22)

    // Client A focuses t1, then Client B focuses t2; disconnecting B restores focus to A's t1.
    await runtime.handleRequest(clientA.sender, {
      method: 'setActiveTerminal',
      terminal: 't1',
    })
    await runtime.handleRequest(clientB.sender, {
      method: 'setActiveTerminal',
      terminal: 't2',
    })
    runtime.disconnectClient(clientB.sender.id)

    const conn = core.latestConnection()
    const emitStatus = (
      terminal: string,
      status: Record<string, unknown>,
      statusMs: number,
    ) => {
      conn.sendEvent({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          seq: ++core.seq,
          type: 'status',
          terminal,
          data: { status, status_ms: statusMs },
        },
      })
    }
    emitStatus(
      't1',
      { state: 'blocked', app: 'claude-code', msg: 'Approve t1' },
      200,
    )
    await waitFor(
      () =>
        runtime.client.getSnapshot().terminals.find((t) => t.address === 't1')
          ?.status?.state === 'blocked',
      2000,
      't1 blocked snapshot',
    )
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(presented).toEqual([])

    // Disconnecting Client A clears active terminal so t2 entering blocked notifies.
    runtime.disconnectClient(clientA.sender.id)
    emitStatus(
      't2',
      { state: 'blocked', app: 'claude-code', msg: 'Approve t2' },
      300,
    )
    await waitFor(
      () => presented.some((item) => item.address === 't2'),
      2000,
      't2 blocked notification',
    )

    // Settings round-trip via runtime API and request dispatch.
    const saved = runtime.saveSettings({ notifyOnTurnComplete: true })
    expect(saved.notifyOnTurnComplete).toBe(true)
    expect(runtime.getSettings().notifyOnTurnComplete).toBe(true)
    const viaRequest = await runtime.handleRequest(clientA.sender, {
      method: 'getSettings',
    })
    expect(viaRequest).toEqual(saved)

    // Pause suppresses snapshot fan-out; resume emits current snapshot.
    const snapshots: HerdrSnapshot[] = []
    const unsubSnap = runtime.subscribeSnapshot((snap) => snapshots.push(snap))
    const unsubPreview = runtime.subscribeLivePreview(() => {})
    runtime.setPaused(true)
    const beforePausedCount = snapshots.length
    emitStatus('t2', { state: 'idle', app: 'claude-code' }, 400)
    await waitFor(
      () =>
        runtime.client.getSnapshot().terminals.find((t) => t.address === 't2')
          ?.status?.state === 'idle',
      2000,
      't2 updated while paused',
    )
    expect(snapshots.length).toBe(beforePausedCount)

    runtime.setPaused(false)
    expect(snapshots.length).toBe(beforePausedCount + 1)

    // Vela notification forwards safely without throwing.
    runtime.notifyVelaSessionChanged('sess-1')
    runtime.notifyVelaStreamDelta({
      sessionId: 'sess-1',
      runId: 'run-1',
      type: 'text',
      delta: 'hi',
    })

    unsubSnap()
    unsubPreview()
    runtime.dispose()
    await expect(
      runtime.handleRequest(clientA.sender, { method: 'getSnapshot' }),
    ).rejects.toThrow('Herdr runtime is disposed')
  })

  test('dispatchWorkspaceInspectorRequest executes directly without Electron', async () => {
    const repo = makeTempDir('vela-inspector-dispatch-')
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
    })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo })
    writeFileSync(join(repo, 'hello.txt'), 'hello workspace\n', 'utf8')

    const deps = {
      resolveSessionCwd: async (sessionId: string) => {
        if (sessionId !== 'sess-direct') {
          throw new Error(`Unknown session: ${sessionId}`)
        }
        return repo
      },
    }
    const target = { kind: 'session' as const, sessionId: 'sess-direct' }

    const listing = (await dispatchWorkspaceInspectorRequest(
      { method: 'listDir', target },
      deps,
    )) as WorkspaceDirListing
    expect(listing.entries.map((entry) => entry.name)).toContain('hello.txt')

    const preview = (await dispatchWorkspaceInspectorRequest(
      { method: 'readFile', target, path: 'hello.txt' },
      deps,
    )) as WorkspaceFilePreview
    expect(preview.content).toBe('hello workspace\n')

    const status = (await dispatchWorkspaceInspectorRequest(
      { method: 'gitStatus', target },
      deps,
    )) as WorkspaceGitStatus
    expect(status.isRepo).toBe(true)
    expect(status.files.some((entry) => entry.path === 'hello.txt')).toBe(true)

    await expect(
      dispatchWorkspaceInspectorRequest(
        { method: 'readFile', target, path: '../escape.txt' },
        deps,
      ),
    ).rejects.toThrow('path traversal')
  })

  test('suppresses notifications concurrently for all clients active terminals', async () => {
    const homeDir = makeTempDir('vela-herdr-rt-multi-focus-home-')
    const userDataDir = makeTempDir('vela-herdr-rt-multi-focus-data-')
    const core = trackCore(new FakeHerdrCore())
    core.terminals.set(
      't1',
      makeTerminalRecord('t1', {
        status: { state: 'working', app: 'claude-code' },
        status_ms: 100,
        turn: 1,
      }),
    )
    core.terminals.set(
      't2',
      makeTerminalRecord('t2', {
        status: { state: 'working', app: 'claude-code' },
        status_ms: 100,
        turn: 1,
      }),
    )
    await core.listen()

    const presented: HerdrNotificationPayload[] = []
    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: homeDir },
        {
          userDataDir,
          notifications: {
            present: (payload) => {
              presented.push(payload)
              return undefined
            },
            onNavigateTerminal: () => {},
            isWindowFocused: () => true,
            isHerdrFrontmost: async () => false,
            env: {},
          },
        },
      ),
    )
    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      3000,
      'multi-focus runtime connected',
    )

    const clientA = makeSender(31)
    const clientB = makeSender(32)
    await runtime.handleRequest(clientA.sender, {
      method: 'setActiveTerminal',
      terminal: 't1',
    })
    await runtime.handleRequest(clientB.sender, {
      method: 'setActiveTerminal',
      terminal: 't2',
    })

    const conn = core.latestConnection()
    const emitStatus = (
      terminal: string,
      status: Record<string, unknown>,
      statusMs: number,
    ) => {
      conn.sendEvent({
        jsonrpc: '2.0',
        method: 'event',
        params: {
          seq: ++core.seq,
          type: 'status',
          terminal,
          data: { status, status_ms: statusMs },
        },
      })
    }

    // Both t1 (focused by Client A) and t2 (focused by Client B) enter blocked simultaneously.
    emitStatus(
      't1',
      { state: 'blocked', app: 'claude-code', msg: 'Approve t1' },
      200,
    )
    emitStatus(
      't2',
      { state: 'blocked', app: 'claude-code', msg: 'Approve t2' },
      201,
    )
    await waitFor(
      () => {
        const terminals = runtime.client.getSnapshot().terminals
        return (
          terminals.find((t) => t.address === 't1')?.status?.state ===
            'blocked' &&
          terminals.find((t) => t.address === 't2')?.status?.state === 'blocked'
        )
      },
      2000,
      'both terminals blocked',
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(presented).toEqual([])

    // Client A disconnects: t1 must now notify on next transition while t2 stays suppressed for Client B.
    runtime.disconnectClient(clientA.sender.id)
    emitStatus(
      't1',
      { state: 'blocked', app: 'claude-code', msg: 'Approve t1 again' },
      300,
    )
    emitStatus(
      't2',
      { state: 'blocked', app: 'claude-code', msg: 'Approve t2 again' },
      301,
    )
    await waitFor(
      () => presented.some((item) => item.address === 't1'),
      2000,
      't1 notifies after client A leaves',
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(presented.map((item) => item.address)).toEqual(['t1'])
  })

  test('prunes stale watch refcounts and active terminals when a terminal disappears from snapshots', async () => {
    const homeDir = makeTempDir('vela-herdr-rt-prune-home-')
    const userDataDir = makeTempDir('vela-herdr-rt-prune-data-')
    const cwd = '/workspace/prune-app'
    createClaudeTranscriptFile(homeDir, cwd, UUID_1, 'initial t1')

    const core = makeFileReadingCore()
    const makeT1 = (statusMs: number, statusState = 'working') =>
      makeTerminalRecord('t1', {
        cwd,
        argv: ['claude', '--session-id', UUID_1],
        labels: { 'vela.session': `claude:id:${UUID_1}` },
        status: { state: statusState, app: 'claude-code' },
        status_ms: statusMs,
        turn: 1,
        foreground: { pid: 401, name: 'claude', argv: ['claude'], cwd },
      })
    core.terminals.set('t1', makeT1(100))
    await core.listen()

    const presented: HerdrNotificationPayload[] = []
    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: homeDir },
        {
          userDataDir,
          notifications: {
            present: (payload) => {
              presented.push(payload)
              return undefined
            },
            onNavigateTerminal: () => {},
            isWindowFocused: () => true,
            isHerdrFrontmost: async () => false,
            env: {},
          },
        },
      ),
    )
    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      3000,
      'prune runtime connected',
    )

    const clientA = makeSender(41)
    const clientB = makeSender(42)

    await runtime.handleRequest(clientA.sender, {
      method: 'getTranscript',
      terminal: 't1',
      watch: true,
    })
    await runtime.handleRequest(clientA.sender, {
      method: 'setActiveTerminal',
      terminal: 't1',
    })

    const conn = core.latestConnection()
    core.terminals.delete('t1')
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: { seq: ++core.seq, type: 'removed', terminal: 't1' },
    })
    await waitFor(
      () =>
        !runtime.client.getSnapshot().terminals.some((t) => t.address === 't1'),
      2000,
      't1 removed from snapshot',
    )

    // Recreate t1; Client B watches and unwatches t1 while Client A stays connected.
    const recreated = makeT1(200)
    core.terminals.set('t1', recreated)
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'created',
        terminal: 't1',
        data: recreated,
      },
    })
    await waitFor(
      () =>
        runtime.client.getSnapshot().terminals.some((t) => t.address === 't1'),
      2000,
      't1 recreated in snapshot',
    )

    const unwatchSpy = spyOn(runtime.transcriptService, 'unwatch')
    await runtime.handleRequest(clientB.sender, {
      method: 'getTranscript',
      terminal: 't1',
      watch: true,
    })
    await runtime.handleRequest(clientB.sender, {
      method: 'unwatchTranscript',
      terminal: 't1',
    })
    expect(unwatchSpy.mock.calls.map((args) => args[0])).toEqual(['t1'])
    unwatchSpy.mockRestore()

    // Client A's stale activeTerminal for removed t1 was pruned, so recreated t1 entering blocked notifies.
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't1',
        data: {
          status: { state: 'blocked', app: 'claude-code', msg: 'Approve new' },
          status_ms: 300,
        },
      },
    })
    await waitFor(
      () => presented.some((item) => item.address === 't1'),
      2000,
      'recreated t1 notifies after stale activeTerminal pruned',
    )
  })

  test('ignores stale in-flight watchTranscript rollback after reused senderId reconnects', async () => {
    const homeDir = makeTempDir('vela-herdr-rt-reload-home-')
    const userDataDir = makeTempDir('vela-herdr-rt-reload-data-')
    const cwd = '/workspace/reload-app'
    const core = trackCore(new FakeHerdrCore())
    core.terminals.set(
      'box/t-reload',
      makeTerminalRecord('box/t-reload', {
        cwd,
        argv: ['claude', '--session-id', UUID_1],
        labels: { 'vela.session': `claude:id:${UUID_1}` },
        status: { state: 'idle', app: 'claude-code' },
        foreground: { pid: 501, name: 'claude', argv: ['claude'], cwd },
      }),
    )
    await core.listen()

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: homeDir },
        { userDataDir },
      ),
    )
    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      3000,
      'reload runtime connected',
    )

    let failFirstCall!: (error: Error) => void
    const firstCallGate = new Promise<HerdrTranscriptState<Message>>(
      (_resolve, reject) => {
        failFirstCall = reject
      },
    )
    const okState: HerdrTranscriptState<Message> = {
      terminal: 'box/t-reload',
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: UUID_1,
        source: 'label',
      },
      messages: [],
      hasEarlier: false,
      totalLines: 0,
    }
    let callCount = 0
    const getTranscriptSpy = spyOn(
      runtime.transcriptService,
      'getTranscript',
    ).mockImplementation(() => {
      callCount += 1
      return callCount === 1 ? firstCallGate : Promise.resolve(okState)
    })

    const sender = makeSender(701)
    const staleWatch = runtime.handleRequest(sender.sender, {
      method: 'getTranscript',
      terminal: 'box/t-reload',
      watch: true,
    })

    // Simulate Electron main-frame reload: disconnectClient(701), then same senderId re-watches.
    runtime.disconnectClient(sender.sender.id)
    const postReload = await runtime.handleRequest(sender.sender, {
      method: 'getTranscript',
      terminal: 'box/t-reload',
      watch: true,
    })
    expect(postReload).toEqual(okState)

    const unwatchSpy = spyOn(runtime.transcriptService, 'unwatch')
    failFirstCall(new Error('pre-reload transport aborted'))
    await expect(staleWatch).rejects.toThrow('pre-reload transport aborted')

    // Stale pre-reload failure must NOT tear down the post-reload watch.
    expect(unwatchSpy).not.toHaveBeenCalled()

    // Explicit post-reload unwatch still releases the watch cleanly.
    await runtime.handleRequest(sender.sender, {
      method: 'unwatchTranscript',
      terminal: 'box/t-reload',
    })
    expect(unwatchSpy.mock.calls.map((args) => args[0])).toEqual([
      'box/t-reload',
    ])
    unwatchSpy.mockRestore()
    getTranscriptSpy.mockRestore()
  })
})
