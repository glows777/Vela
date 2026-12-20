import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { type AddressInfo, connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeClaudeCwd } from '../src/main/herdr/parsers/normalize.ts'
import {
  createHerdrPauseState,
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import {
  createMobileBridgeController,
  type MobileBridgeController,
  resolveMobileBridgePort,
} from '../src/main/mobile-bridge/controller.ts'
import {
  disableTailscaleServe,
  enableTailscaleServe,
  inspectTailscaleServe,
  type TailscaleExecFn,
} from '../src/main/mobile-bridge/tailscale.ts'
import { loadPreferences } from '../src/main/preferences.ts'
import type { HerdrAttachEvent } from '../src/shared/herdr.ts'
import type { MobileBridgeState } from '../src/shared/mobile-bridge.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const UUID_SHARED = '11111111-2222-3333-4444-555555555571'

const activeControllers: MobileBridgeController[] = []
const activeRuntimes: HerdrRuntime[] = []
const activeCores: FakeHerdrCore[] = []
const activeSockets: WebSocket[] = []
const activeRawSockets: Socket[] = []
const activeHttpServers: Server[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function trackController(
  controller: MobileBridgeController,
): MobileBridgeController {
  activeControllers.push(controller)
  return controller
}

function trackRuntime(runtime: HerdrRuntime): HerdrRuntime {
  activeRuntimes.push(runtime)
  return runtime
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

function createClaudeTranscriptFile(
  homeDir: string,
  cwd: string,
  sessionId: string,
  text: string,
): string {
  const dir = join(homeDir, '.claude', 'projects', encodeClaudeCwd(cwd))
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, `${sessionId}.jsonl`)
  writeFileSync(
    filePath,
    `${JSON.stringify({
      type: 'user',
      uuid: `u-${sessionId}`,
      timestamp: '2026-12-20T00:00:00.000Z',
      message: { role: 'user', content: 'hi' },
    })}\n${JSON.stringify({
      type: 'assistant',
      uuid: `a-${sessionId}`,
      timestamp: '2026-12-20T00:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    })}\n`,
    'utf8',
  )
  return filePath
}

async function openMobileWs(
  port: number,
  token: string,
): Promise<{
  ws: WebSocket
  textFrames: Array<Record<string, unknown>>
  closeEvent: Promise<{ code: number; reason: string }>
  request: (
    scope: 'herdr' | 'workspace' | 'bridge',
    payload: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>
}> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
    headers: { Authorization: `Bearer ${token}` },
  } as unknown as string[])
  activeSockets.push(ws)

  const textFrames: Array<Record<string, unknown>> = []
  const pending = new Map<string, (frame: Record<string, unknown>) => void>()
  let seq = 0

  const closeEvent = new Promise<{ code: number; reason: string }>(
    (resolve) => {
      ws.addEventListener(
        'close',
        (event) => resolve({ code: event.code, reason: event.reason }),
        { once: true },
      )
    },
  )

  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    const parsed = JSON.parse(event.data) as Record<string, unknown>
    textFrames.push(parsed)
    if (parsed.type === 'res' && typeof parsed.id === 'string') {
      const resolve = pending.get(parsed.id)
      if (resolve) {
        pending.delete(parsed.id)
        resolve(parsed)
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener(
      'error',
      () => reject(new Error('WebSocket failed to open')),
      { once: true },
    )
  })

  return {
    ws,
    textFrames,
    closeEvent,
    request(scope, payload) {
      const id = `m-${++seq}`
      return new Promise((resolve) => {
        pending.set(id, resolve)
        ws.send(JSON.stringify({ type: 'req', id, scope, payload }))
      })
    },
  }
}

afterEach(async () => {
  for (const ws of activeSockets.splice(0)) {
    try {
      ws.close()
    } catch {
      // Ignore already-closed sockets.
    }
  }
  for (const raw of activeRawSockets.splice(0)) {
    raw.destroy()
  }
  for (const controller of activeControllers.splice(0)) {
    await controller.dispose()
  }
  for (const runtime of activeRuntimes.splice(0)) {
    runtime.dispose()
  }
  for (const core of activeCores.splice(0)) {
    await core.close()
  }
  for (const srv of activeHttpServers.splice(0)) {
    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
      srv.closeAllConnections?.()
    })
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Mobile Bridge controller, shared HerdrRuntime isolation, pause guard, and Tailscale Serve', () => {
  test('isolates negative mobile client IDs from positive Desktop IDs and keeps shared HerdrRuntime alive after bridge stop', async () => {
    const dir = makeTempDir('vela-mb-shared-')
    const configPath = join(dir, 'mobile-bridge.json')
    const transcriptPath = createClaudeTranscriptFile(
      dir,
      dir,
      UUID_SHARED,
      'initial reply',
    )

    const core = makeFileReadingCore()
    core.terminals.set(
      't1',
      makeTerminalRecord('t1', {
        cwd: dir,
        argv: ['claude', '--session-id', UUID_SHARED],
        labels: { 'vela.session': `claude:id:${UUID_SHARED}` },
        status: { state: 'working', app: 'claude-code' },
        status_ms: 100,
        turn: 1,
        foreground: { pid: 401, name: 'claude', argv: ['claude'], cwd: dir },
      }),
    )
    await core.listen()

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: dir },
        { userDataDir: dir },
      ),
    )
    await waitFor(
      () => runtime.client.getSnapshot().connection === 'connected',
      3000,
      'shared HerdrRuntime connected',
    )

    const disposeSpy = spyOn(runtime, 'dispose')
    const unwatchSpy = spyOn(runtime.transcriptService, 'unwatch')

    // Positive Electron WebContents ID = 1 opens attach stream 'shared-stream' and watches 't1'.
    const desktopEvents: HerdrAttachEvent[] = []
    const desktopSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: (_streamId: string, event: HerdrAttachEvent) => {
        desktopEvents.push(event)
      },
    }
    const conn = core.latestConnection()
    const channelsBeforeDesktopAttach = new Set(conn.streams.keys())
    await runtime.handleRequest(desktopSender, {
      method: 'attach',
      streamId: 'shared-stream',
      opts: { terminal: 't1', cols: 80, rows: 24 },
    })
    const desktopChannel = [...conn.streams.keys()].find(
      (ch) => !channelsBeforeDesktopAttach.has(ch),
    )!
    expect(desktopChannel).toBeDefined()
    await runtime.handleRequest(desktopSender, {
      method: 'getTranscript',
      terminal: 't1',
      watch: true,
    })

    const desktopTranscriptUpdates: string[] = []
    const unsubDesktopTranscript = runtime.subscribeTranscript((state) => {
      desktopTranscriptUpdates.push(JSON.stringify(state.messages))
    })

    const controller = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath },
        port: 0,
        tailscale: {
          inspect: async (port) => ({
            status: 'connected',
            httpsUrl: `https://mac-studio.tailnet.ts.net:8443`,
            httpsPort: 8443,
            canDisable: true,
            ...(port > 0 ? {} : {}),
          }),
        },
      }),
    )

    // Default opt-in preference is false: startIfEnabled must NOT bind or create config file.
    await controller.startIfEnabled()
    expect(existsSync(configPath)).toBe(false)
    const initial = await controller.getState()
    expect(initial.enabled).toBe(false)
    expect(initial.status).toBe('stopped')
    expect(initial.token).toBeNull()
    expect(initial.qrMatrix).toBeNull()

    // Enable bridge -> persists preference, starts server, generates pairing URI + QR matrix.
    const started = await controller.setEnabled(true)
    expect(started.enabled).toBe(true)
    expect(started.status).toBe('running')
    expect(started.port).toBeGreaterThan(0)
    expect(started.token).toMatch(/^[0-9a-f]{64}$/)
    expect(started.pairingUri).toContain('vela://pair?url=')
    expect(started.qrMatrix).not.toBeNull()
    expect(started.qrMatrix!.length).toBeGreaterThanOrEqual(21)
    expect(loadPreferences(dir).mobileBridgeEnabled).toBe(true)

    // Mobile client connects and uses the EXACT SAME streamId 'shared-stream' and watches 't1'.
    const mobile = await openMobileWs(started.port, started.token!)
    await waitFor(
      async () => (await controller.getState()).connectedClients === 1,
      2000,
      'mobile client counted',
    )
    const mobileWatch = await mobile.request('herdr', {
      method: 'getTranscript',
      terminal: 't1',
      watch: true,
    })
    expect(mobileWatch.ok).toBe(true)
    const channelsBeforeMobileAttach = new Set(conn.streams.keys())
    const mobileAttach = await mobile.request('herdr', {
      method: 'attach',
      streamId: 'shared-stream',
      opts: { terminal: 't1', cols: 80, rows: 24 },
    })
    expect(mobileAttach.ok).toBe(true)

    const mobileChannel = [...conn.streams.keys()].find(
      (ch) => !channelsBeforeMobileAttach.has(ch),
    )!
    expect(mobileChannel).toBeDefined()
    expect(mobileChannel).not.toBe(desktopChannel)

    // Stopping embedded bridge disconnects Mobile (1001) without disposing shared HerdrRuntime or Desktop's stream/watch.
    const stopped = await controller.setEnabled(false)
    expect(stopped.status).toBe('stopped')
    expect(stopped.connectedClients).toBe(0)
    expect(loadPreferences(dir).mobileBridgeEnabled).toBeUndefined()

    const closedInfo = await mobile.closeEvent
    expect(closedInfo.code).toBe(1001)
    expect(disposeSpy).not.toHaveBeenCalled()
    expect(unwatchSpy).not.toHaveBeenCalled()
    expect(runtime.client.getSnapshot().connection).toBe('connected')

    await waitFor(
      () => conn.streams.get(mobileChannel)?.closed === true,
      2000,
      'mobile attach stream closed on bridge stop',
    )

    // Desktop's attach stream is still open and receiving PTY output.
    expect(conn.streams.get(desktopChannel)?.closed).toBe(false)
    conn.sendStreamData(desktopChannel, 'desktop-still-alive')
    await waitFor(
      () =>
        desktopEvents.some(
          (ev) =>
            ev.type === 'data' &&
            new TextDecoder().decode(ev.data).includes('desktop-still-alive'),
        ),
      2000,
      'desktop PTY stream survived mobile bridge stop',
    )

    // Desktop's transcript watch on 't1' is still active too!
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: 'assistant',
        uuid: 'a-after-stop',
        timestamp: '2026-12-20T00:00:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'after-mobile-stop' }],
        },
      })}\n`,
      'utf8',
    )
    await waitFor(
      () =>
        desktopTranscriptUpdates.some((item) =>
          item.includes('after-mobile-stop'),
        ),
      3000,
      'desktop transcript watch survived mobile bridge stop',
    )

    unsubDesktopTranscript()
    disposeSpy.mockRestore()
    unwatchSpy.mockRestore()
  })

  test('Herdr pause guard keeps runtime unpaused when windows hide while Mobile Bridge is active', async () => {
    const dir = makeTempDir('vela-mb-pause-')
    const core = makeFileReadingCore()
    await core.listen()

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: dir },
        { userDataDir: dir },
      ),
    )
    const setPausedCalls: boolean[] = []
    const pauseState = createHerdrPauseState((paused) => {
      setPausedCalls.push(paused)
      runtime.setPaused(paused)
    })

    // Closing Desktop windows without Mobile Bridge pauses runtime.
    pauseState.setWindowsVisible(false)
    expect(pauseState.isPaused()).toBe(true)

    const controller = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath: join(dir, 'mobile-bridge.json') },
        port: 0,
        onActiveChange: (active) => pauseState.setExternalActive(active),
        tailscale: {
          inspect: async () => ({
            status: 'not_configured',
            httpsUrl: null,
            httpsPort: 8443,
            canDisable: false,
          }),
        },
      }),
    )

    // Starting Mobile Bridge while windows are hidden immediately unpauses runtime.
    await controller.setEnabled(true)
    expect(pauseState.isPaused()).toBe(false)

    // Showing and hiding Desktop windows again keeps runtime unpaused while bridge runs.
    pauseState.setWindowsVisible(true)
    expect(pauseState.isPaused()).toBe(false)
    pauseState.setWindowsVisible(false)
    expect(pauseState.isPaused()).toBe(false)

    // Stopping Mobile Bridge while windows remain hidden pauses runtime again.
    await controller.setEnabled(false)
    expect(pauseState.isPaused()).toBe(true)
    expect(setPausedCalls[setPausedCalls.length - 1]).toBe(true)
  })

  test('reports EADDRINUSE port conflicts cleanly and recovers on refresh after port frees', async () => {
    const dir = makeTempDir('vela-mb-port-busy-')
    const core = makeFileReadingCore()
    await core.listen()

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: dir },
        { userDataDir: dir },
      ),
    )

    const blocker = createServer((_req, res) => {
      res.writeHead(200)
      res.end('occupied')
    })
    activeHttpServers.push(blocker)
    await new Promise<void>((resolve) =>
      blocker.listen(0, '127.0.0.1', resolve),
    )
    const busyPort = (blocker.address() as AddressInfo).port

    const activeTransitions: boolean[] = []
    const controller = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath: join(dir, 'mobile-bridge.json') },
        port: busyPort,
        onActiveChange: (active) => activeTransitions.push(active),
        tailscale: {
          inspect: async () => ({
            status: 'not_configured',
            httpsUrl: null,
            httpsPort: 8443,
            canDisable: false,
          }),
        },
      }),
    )

    const conflict = await controller.setEnabled(true)
    expect(conflict.enabled).toBe(true)
    expect(conflict.status).toBe('error')
    expect(conflict.errorCode).toBe('port_in_use')
    expect(conflict.errorMessage).toContain(`127.0.0.1:${busyPort}`)
    expect(activeTransitions).toEqual([false])

    // Free the port and refresh -> controller recovers cleanly to running.
    await new Promise<void>((resolve) => {
      blocker.close(() => resolve())
      blocker.closeAllConnections?.()
    })
    activeHttpServers.pop()

    const recovered = await controller.refresh()
    expect(recovered.status).toBe('running')
    expect(recovered.errorCode).toBeUndefined()
    expect(recovered.port).toBe(busyPort)
    expect(activeTransitions).toEqual([false, true])
  })

  test('Tailscale Serve manager enforces private --https=8443 args, ignores Funnel, and verifies truth', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    let serveActive = false

    const exec: TailscaleExecFn = async (file, args) => {
      calls.push({ file, args })
      if (args[0] === 'serve' && args[1] === 'status') {
        const status = serveActive
          ? {
              AllowFunnel: { 'public.tailnet.ts.net:443': true },
              Web: {
                'public.tailnet.ts.net:443': {
                  Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
                },
                'private.tailnet.ts.net:8443': {
                  Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
                },
              },
            }
          : {
              AllowFunnel: { 'public.tailnet.ts.net:443': true },
              Web: {
                'public.tailnet.ts.net:443': {
                  Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
                },
              },
            }
        return { stdout: JSON.stringify(status), stderr: '' }
      }
      if (args[0] === 'serve' && args[1] === '--bg') {
        serveActive = true
        return { stdout: '', stderr: '' }
      }
      if (args[0] === 'serve' && args[2] === 'off') {
        serveActive = false
        return { stdout: '', stderr: '' }
      }
      throw new Error(`Unexpected tailscale args: ${args.join(' ')}`)
    }

    // Funnel-only status is ignored -> not_configured.
    const before = await inspectTailscaleServe(4747, { exec })
    expect(before).toEqual({
      status: 'not_configured',
      httpsUrl: null,
      httpsPort: 8443,
      canDisable: false,
    })

    // Enable runs exact private args (never --funnel, never :443) and verifies status.
    const enabled = await enableTailscaleServe(4747, 8443, { exec })
    expect(enabled).toEqual({
      status: 'connected',
      httpsUrl: 'https://private.tailnet.ts.net:8443',
      httpsPort: 8443,
      canDisable: true,
    })
    expect(calls[1]).toEqual({
      file: 'tailscale',
      args: ['serve', '--bg', '--https=8443', 'http://127.0.0.1:4747'],
    })
    expect(calls[2]).toEqual({
      file: 'tailscale',
      args: ['serve', 'status', '--json'],
    })

    // Disable runs exact --https=8443 off and verifies status.
    const disabled = await disableTailscaleServe(4747, 8443, { exec })
    expect(disabled).toEqual({
      status: 'not_configured',
      httpsUrl: null,
      httpsPort: 8443,
      canDisable: false,
    })
    expect(calls[3]).toEqual({
      file: 'tailscale',
      args: ['serve', '--https=8443', 'off'],
    })

    // Refuses port 443 explicitly.
    await expect(enableTailscaleServe(4747, 443, { exec })).rejects.toThrow(
      '443',
    )
    await expect(disableTailscaleServe(4747, 443, { exec })).rejects.toThrow(
      '443',
    )

    // ENOENT maps cleanly to unavailable with actionable message.
    const missing = await inspectTailscaleServe(4747, {
      exec: async () => {
        const err = new Error('spawn tailscale ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      },
    })
    expect(missing.status).toBe('unavailable')
    expect(missing.error).toContain('Tailscale CLI was not found')
  })

  test('rotateToken disconnects active clients with 4001 and regenerates pairing QR matrix', async () => {
    const dir = makeTempDir('vela-mb-rotate-')
    const configPath = join(dir, 'mobile-bridge.json')
    const core = makeFileReadingCore()
    await core.listen()

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: dir },
        { userDataDir: dir },
      ),
    )

    const emitted: MobileBridgeState[] = []
    const controller = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath },
        port: 0,
        tailscale: {
          inspect: async () => ({
            status: 'connected',
            httpsUrl: 'https://studio.tailnet.ts.net:8443',
            httpsPort: 8443,
            canDisable: true,
          }),
        },
      }),
    )
    controller.subscribe((s) => emitted.push(s))

    const started = await controller.setEnabled(true)
    const oldToken = started.token!
    const oldUri = started.pairingUri!
    const oldMatrix = JSON.stringify(started.qrMatrix)

    const client = await openMobileWs(started.port, oldToken)
    await waitFor(
      () => emitted.some((s) => s.connectedClients === 1),
      2000,
      'client count broadcast',
    )

    const rotated = await controller.rotateToken()
    expect(rotated.token).not.toBe(oldToken)
    expect(rotated.pairingUri).not.toBe(oldUri)
    expect(JSON.stringify(rotated.qrMatrix)).not.toBe(oldMatrix)
    expect(rotated.connectedClients).toBe(0)

    const closed = await client.closeEvent
    expect(closed.code).toBe(4001)

    // New token connects cleanly immediately.
    const nextClient = await openMobileWs(started.port, rotated.token!)
    await waitFor(
      async () => (await controller.getState()).connectedClients === 1,
      2000,
      'rotated token accepted',
    )
    nextClient.ws.close()
  })

  test('saves, preserves, signs with, and explicitly clears Lark webhook secret without leaking raw secrets', async () => {
    const dir = makeTempDir('vela-mb-notify-')
    const configPath = join(dir, 'mobile-bridge.json')
    const core = makeFileReadingCore()
    await core.listen()

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: dir },
        { userDataDir: dir },
      ),
    )

    const webhookBodies: Array<{ url: string; body: Record<string, unknown> }> =
      []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      webhookBodies.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return new Response(JSON.stringify({ code: 0, msg: 'ok' }), {
        status: 200,
      })
    }) as typeof fetch

    const controller = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath },
        port: 0,
        fetchFn,
        tailscale: {
          inspect: async () => ({
            status: 'not_configured',
            httpsUrl: null,
            httpsPort: 8443,
            canDisable: false,
          }),
        },
      }),
    )

    // Save URL + signing secret even while bridge is stopped.
    const saved = await controller.saveNotifications({
      larkEnabled: true,
      larkWebhookUrl:
        'https://open.feishu.example.test/open-apis/bot/v2/hook/1',
      larkWebhookSecret: 'top-secret-signing-key',
    })
    expect(saved.notifications.larkHasSecret).toBe(true)
    expect(JSON.stringify(saved)).not.toContain('top-secret-signing-key')
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600)
    }

    // Test notification signs payload with exact Feishu HMAC-SHA256 formula.
    const test1 = await controller.testNotification('lark')
    expect(test1).toEqual({ ok: true })
    expect(webhookBodies.length).toBe(1)
    const signedBody = webhookBodies[0]!.body
    expect(typeof signedBody.timestamp).toBe('string')
    const expectedSign = createHmac(
      'sha256',
      `${String(signedBody.timestamp)}\ntop-secret-signing-key`,
    )
      .update('')
      .digest('base64')
    expect(signedBody.sign).toBe(expectedSign)

    // Updating Bark URL or toggling Lark without passing larkWebhookSecret preserves the saved secret!
    const afterBarkEdit = await controller.saveNotifications({
      barkEnabled: true,
      barkUrl: 'https://api.day.example.test/device-1',
    })
    expect(afterBarkEdit.notifications.larkHasSecret).toBe(true)

    const afterUrlEdit = await controller.saveNotifications({
      larkWebhookUrl:
        'https://open.feishu.example.test/open-apis/bot/v2/hook/2',
    })
    expect(afterUrlEdit.notifications.larkHasSecret).toBe(true)

    // Start bridge and verify WS RPC getNotificationSettings never leaks raw secret either.
    const running = await controller.setEnabled(true)
    const wsClient = await openMobileWs(running.port, running.token!)
    const wsSettings = await wsClient.request('bridge', {
      method: 'getNotificationSettings',
    })
    expect(wsSettings.ok).toBe(true)
    expect(JSON.stringify(wsSettings)).not.toContain('top-secret-signing-key')

    const test2 = await controller.testNotification('lark')
    expect(test2).toEqual({ ok: true })
    expect(webhookBodies.length).toBe(2)
    expect(typeof webhookBodies[1]!.body.sign).toBe('string')

    // Explicit clear (`larkWebhookSecret: null`) removes saved secret.
    const cleared = await controller.saveNotifications({
      larkWebhookSecret: null,
    })
    expect(cleared.notifications.larkHasSecret).toBe(false)
    const diskAfterClear = JSON.parse(readFileSync(configPath, 'utf8')) as {
      notifications: { larkWebhookSecret?: string | null }
    }
    expect(diskAfterClear.notifications.larkWebhookSecret ?? null).toBeNull()

    const test3 = await controller.testNotification('lark')
    expect(test3).toEqual({ ok: true })
    expect(webhookBodies.length).toBe(3)
    expect(webhookBodies[2]!.body.sign).toBeUndefined()
    expect(webhookBodies[2]!.body.timestamp).toBeUndefined()

    wsClient.ws.close()
  })

  test('respects persisted mobileBridgeEnabled opt-in and autoStartAllowed guard on boot', async () => {
    const dir = makeTempDir('vela-mb-autostart-')
    const configPath = join(dir, 'mobile-bridge.json')
    const core = makeFileReadingCore()
    await core.listen()

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: dir },
        { userDataDir: dir },
      ),
    )

    const first = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath },
        port: 0,
        tailscale: {
          inspect: async () => ({
            status: 'not_configured',
            httpsUrl: null,
            httpsPort: 8443,
            canDisable: false,
          }),
        },
      }),
    )
    await first.setEnabled(true)
    await first.dispose()

    // Specimen / disabled auto-start mode must NOT bind even when preference is true.
    const suppressed = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath },
        port: 0,
        autoStartAllowed: false,
        tailscale: {
          inspect: async () => ({
            status: 'not_configured',
            httpsUrl: null,
            httpsPort: 8443,
            canDisable: false,
          }),
        },
      }),
    )
    await suppressed.startIfEnabled()
    expect((await suppressed.getState()).status).toBe('stopped')
    await suppressed.dispose()

    // Normal boot auto-starts when mobileBridgeEnabled === true.
    const resumed = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath },
        port: 0,
        autoStartAllowed: true,
        tailscale: {
          inspect: async () => ({
            status: 'not_configured',
            httpsUrl: null,
            httpsPort: 8443,
            canDisable: false,
          }),
        },
      }),
    )
    await resumed.startIfEnabled()
    expect((await resumed.getState()).status).toBe('running')
  })

  test('disposes and rotates tokens promptly (< 1000ms) even with paused/half-open raw TCP WebSocket clients and rejects invalid upgrades cleanly', async () => {
    const dir = makeTempDir('vela-mb-halfopen-')
    const configPath = join(dir, 'mobile-bridge.json')
    const core = makeFileReadingCore()
    await core.listen()

    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: dir },
        { userDataDir: dir },
      ),
    )

    const openRawPausedWs = async (port: number, token: string) => {
      const sock = connect({ host: '127.0.0.1', port })
      activeRawSockets.push(sock)
      await new Promise<void>((resolve, reject) => {
        let headers = ''
        const onData = (chunk: Buffer) => {
          headers += chunk.toString('utf8')
          if (headers.includes('\r\n\r\n')) {
            sock.off('data', onData)
            sock.off('error', reject)
            if (!headers.startsWith('HTTP/1.1 101 ')) {
              reject(new Error(`Expected 101 upgrade, got: ${headers}`))
              return
            }
            // Pause TCP reads so peer never replies to WS close frames.
            sock.pause()
            resolve()
          }
        }
        sock.once('error', reject)
        sock.on('data', onData)
        sock.once('connect', () => {
          sock.write(
            'GET /v1/ws HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${port}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              'Sec-WebSocket-Version: 13\r\n' +
              `Authorization: Bearer ${token}\r\n\r\n`,
          )
        })
      })
      return sock
    }

    const controller = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath },
        port: 0,
        tailscale: {
          inspect: async () => ({
            status: 'not_configured',
            httpsUrl: null,
            httpsPort: 8443,
            canDisable: false,
          }),
        },
      }),
    )

    const started = await controller.setEnabled(true)

    // Unauthorized raw upgrade returns HTTP 401 cleanly and closes without crashing server.
    const rejectedResponse = await new Promise<string>((resolve, reject) => {
      const sock = connect({ host: '127.0.0.1', port: started.port })
      activeRawSockets.push(sock)
      let response = ''
      sock.once('error', reject)
      sock.on('data', (chunk) => {
        response += chunk.toString('utf8')
      })
      sock.once('end', () => resolve(response))
      sock.once('connect', () => {
        sock.write(
          'GET /v1/ws HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${started.port}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
            'Sec-WebSocket-Version: 13\r\n' +
            'Authorization: Bearer wrong-token\r\n\r\n',
        )
      })
    })
    expect(rejectedResponse).toContain('HTTP/1.1 401 Unauthorized')

    // Token rotation terminates a half-open peer via bounded grace fallback.
    const staleRaw = await openRawPausedWs(started.port, started.token!)
    await waitFor(
      async () => (await controller.getState()).connectedClients === 1,
      2000,
      'stale raw ws counted',
    )
    const staleClosed = new Promise<void>((resolve) => {
      staleRaw.once('close', () => resolve())
      staleRaw.resume()
    })
    const rotateStart = Date.now()
    const rotated = await controller.rotateToken()
    await staleClosed
    expect(Date.now() - rotateStart).toBeLessThan(1_000)

    // Dispose / toggle-OFF must NOT hang 30s when a raw WS peer is paused and ignores 1001.
    const halfOpen = await openRawPausedWs(started.port, rotated.token!)
    await waitFor(
      async () => (await controller.getState()).connectedClients === 1,
      2000,
      'half-open raw ws counted',
    )
    const disposeStart = Date.now()
    const stopped = await controller.setEnabled(false)
    const elapsedMs = Date.now() - disposeStart
    expect(stopped.status).toBe('stopped')
    expect(elapsedMs).toBeLessThan(1_000)
    halfOpen.destroy()
  })

  test('parses VELA_MOBILE_BRIDGE_PORT, reports default :443 Tailscale HTTPS port, and exposes truthful velaDaemonConnected', async () => {
    expect(resolveMobileBridgePort({})).toBe(4747)
    expect(resolveMobileBridgePort({ VELA_MOBILE_BRIDGE_PORT: '' })).toBe(4747)
    expect(resolveMobileBridgePort({ VELA_MOBILE_BRIDGE_PORT: '4848' })).toBe(
      4848,
    )
    expect(
      resolveMobileBridgePort({ VELA_MOBILE_BRIDGE_PORT: ' 65535 ' }),
    ).toBe(65_535)
    for (const invalid of ['0', '-1', '65536', '4747abc', '4747.5', 'nope']) {
      expect(
        resolveMobileBridgePort({ VELA_MOBILE_BRIDGE_PORT: invalid }),
      ).toBe(4747)
    }

    // Default :443 HTTPS Tailscale Serve URL reports httpsPort 443 rather than 8443.
    const status443 = JSON.stringify({
      Web: {
        'private.tailnet.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
        },
      },
    })
    const inspected443 = await inspectTailscaleServe(4747, {
      exec: async () => ({ stdout: status443, stderr: '' }),
    })
    expect(inspected443).toEqual({
      status: 'connected',
      httpsUrl: 'https://private.tailnet.ts.net',
      httpsPort: 443,
      canDisable: false,
    })

    // Truthful velaDaemonConnected in embedded mode via injected callback.
    const dir = makeTempDir('vela-mb-daemon-status-')
    const core = makeFileReadingCore()
    await core.listen()
    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: dir },
        { userDataDir: dir },
      ),
    )
    let daemonConnected = true
    const controller = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.13',
        userDataDir: dir,
        configOptions: { configPath: join(dir, 'mobile-bridge.json') },
        port: 0,
        isVelaDaemonConnected: () => daemonConnected,
        tailscale: {
          inspect: async () => ({
            status: 'not_configured',
            httpsUrl: null,
            httpsPort: 8443,
            canDisable: false,
          }),
        },
      }),
    )

    const started = await controller.setEnabled(true)
    const wsClient = await openMobileWs(started.port, started.token!)
    const infoOnline = await wsClient.request('bridge', {
      method: 'getBridgeInfo',
    })
    expect(infoOnline.ok).toBe(true)
    expect(
      (infoOnline.data as { velaDaemonConnected?: boolean })
        .velaDaemonConnected,
    ).toBe(true)

    daemonConnected = false
    const infoOffline = await wsClient.request('bridge', {
      method: 'getBridgeInfo',
    })
    expect(infoOffline.ok).toBe(true)
    expect(
      (infoOffline.data as { velaDaemonConnected?: boolean })
        .velaDaemonConnected,
    ).toBe(false)
    wsClient.ws.close()
  })

  test('gates disableTailscale strictly to managed :8443 listeners, rejects external :443/:9443 without invoking off, and fails if listener stays active', async () => {
    const dir = makeTempDir('vela-mb-ts-disable-')
    const core = makeFileReadingCore()
    await core.listen()
    const runtime = trackRuntime(
      createHerdrRuntime(
        { socketPath: core.socketPath, home: dir },
        { userDataDir: dir },
      ),
    )

    // External :443 and :9443 listeners report canDisable: false and reject without calling disable().
    for (const externalPort of [443, 9443] as const) {
      let disableCalls = 0
      const controller = trackController(
        createMobileBridgeController({
          runtime,
          workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
          bridgeVersion: '0.14.14',
          userDataDir: dir,
          configOptions: {
            configPath: join(dir, `bridge-${externalPort}.json`),
          },
          port: 0,
          tailscale: {
            inspect: async () => ({
              status: 'connected',
              httpsUrl:
                externalPort === 443
                  ? 'https://ext.tailnet.ts.net'
                  : `https://ext.tailnet.ts.net:${externalPort}`,
              httpsPort: externalPort,
              // Even if an inspect stub lies with canDisable: true, controller normalizes it to false.
              canDisable: true,
            }),
            disable: async () => {
              disableCalls += 1
              return {
                status: 'not_configured',
                httpsUrl: null,
                httpsPort: 8443,
                canDisable: false,
              }
            },
          },
        }),
      )

      const state = await controller.getState()
      expect(state.tailscale.status).toBe('connected')
      expect(state.tailscale.httpsPort).toBe(externalPort)
      expect(state.tailscale.canDisable).toBe(false)

      await expect(controller.disableTailscale()).rejects.toThrow(
        `Cannot disable externally managed Tailscale HTTPS listener on port :${externalPort}. Manage it directly with tailscale serve.`,
      )
      expect(disableCalls).toBe(0)
      await controller.dispose()
    }

    // Managed :8443 listener sets canDisable: true and succeeds only when post-check is disconnected.
    let active8443 = true
    const disableArgs: Array<{ port: number; httpsPort?: number }> = []
    const managed = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.14',
        userDataDir: dir,
        configOptions: { configPath: join(dir, 'bridge-8443.json') },
        port: 0,
        tailscale: {
          inspect: async () =>
            active8443
              ? {
                  status: 'connected',
                  httpsUrl: 'https://managed.tailnet.ts.net:8443',
                  httpsPort: 8443,
                  canDisable: true,
                }
              : {
                  status: 'not_configured',
                  httpsUrl: null,
                  httpsPort: 8443,
                  canDisable: false,
                },
          disable: async (port, httpsPort) => {
            disableArgs.push({ port, httpsPort })
            active8443 = false
            return {
              status: 'not_configured',
              httpsUrl: null,
              httpsPort: 8443,
              canDisable: false,
            }
          },
        },
      }),
    )

    const beforeDisable = await managed.getState()
    expect(beforeDisable.tailscale.canDisable).toBe(true)
    const afterDisable = await managed.disableTailscale()
    expect(disableArgs.length).toBe(1)
    expect(disableArgs[0]!.httpsPort).toBe(8443)
    expect(afterDisable.tailscale.status).toBe('not_configured')
    expect(afterDisable.tailscale.canDisable).toBe(false)

    // If disabling :8443 still leaves an active listener (e.g. another proxy remains), reject loudly.
    const stuck = trackController(
      createMobileBridgeController({
        runtime,
        workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
        bridgeVersion: '0.14.14',
        userDataDir: dir,
        configOptions: { configPath: join(dir, 'bridge-stuck.json') },
        port: 0,
        tailscale: {
          inspect: async () => ({
            status: 'connected',
            httpsUrl: 'https://managed.tailnet.ts.net:8443',
            httpsPort: 8443,
            canDisable: true,
          }),
          disable: async () => ({
            status: 'connected',
            httpsUrl: 'https://managed.tailnet.ts.net',
            httpsPort: 443,
            canDisable: false,
          }),
        },
      }),
    )

    await expect(stuck.disableTailscale()).rejects.toThrow(
      'Tailscale Serve listener on port :443 is still active after disabling :8443.',
    )
  })
})
