import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../../src/bridge/server.ts'
import type {
  ScreenHostAdapter,
  ScreenHostAdapterCallbacks,
  ScreenHostCommandMeta,
  ScreenHostIpcConfig,
} from '../../src/main/remote-screen/host-ipc.ts'
import {
  decodeScreenBinaryFrame,
  encodeScreenBinaryFrame,
  SCREEN_MOTION_CHANNEL_ID,
  type ScreenBinaryFrame,
  type ScreenDiagSnapshot,
  type ScreenHostMessage,
  type ScreenViewerMessage,
} from '../../src/shared/screen-protocol.ts'
import { FakeHerdrCore, waitFor } from '../herdr-fake-core.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

const SAMPLE_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
])

const liveHandles: {
  bridges: BridgeServerHandle[]
  cores: FakeHerdrCore[]
  sockets: WebSocket[]
  dirs: string[]
} = { bridges: [], cores: [], sockets: [], dirs: [] }

afterEach(async () => {
  liveHandles.sockets.splice(0).forEach((sock) => {
    try {
      sock.close()
    } catch {}
  })
  await Promise.all(liveHandles.bridges.splice(0).map((b) => b.dispose()))
  await Promise.all(liveHandles.cores.splice(0).map((c) => c.close()))
  cleanupTrackedTempDirs(liveHandles.dirs)
})

type RecordedHostCommand = {
  viewerId: string
  message: ScreenViewerMessage
  meta?: ScreenHostCommandMeta
}

class FakeNativeScreenHost implements ScreenHostAdapter {
  ipc: ScreenHostIpcConfig | null = null
  callbacks: ScreenHostAdapterCallbacks | null = null
  commands: RecordedHostCommand[] = []
  starts = 0
  stops = 0
  locked = true
  unlockBehavior: 'succeed' | 'echo_error' | 'throw_secret' = 'succeed'

  async start(
    ipc: ScreenHostIpcConfig,
    callbacks: ScreenHostAdapterCallbacks,
  ): Promise<void> {
    this.starts += 1
    this.ipc = ipc
    this.callbacks = callbacks
    callbacks.onMessage({
      type: 'status',
      displayId: 2,
      width: 3840,
      height: 2160,
      scale: 2,
      mode: this.locked ? 'locked' : 'display',
      locked: this.locked,
      displays: [
        {
          id: 2,
          name: 'Studio Display',
          width: 1920,
          height: 1080,
          scale: 2,
          primary: true,
        },
      ],
      windows: false,
      phoneDisplay: { active: false, supported: true },
      privacyScreen: { state: 'off', supported: true },
      audio: false,
      codecs: ['h265_444', 'h265', 'h264_high'],
    })
  }

  sendCommand(
    viewerId: string,
    message: ScreenViewerMessage,
    meta?: ScreenHostCommandMeta,
  ): void {
    this.commands.push({ viewerId, message, meta })
    if (!this.callbacks) return
    if (message.type === 'rtc_start') {
      const selectedCodec = meta?.codecPlan?.selected.codec ?? 'h264_high'
      this.callbacks.onMessage(
        {
          type: 'rtc_offer',
          sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
          codec: selectedCodec,
          hevc444: selectedCodec === 'h265_444',
        },
        viewerId,
      )
      return
    }
    if (message.type === 'rtc_answer') {
      this.callbacks.onMessage(
        { type: 'rtc', state: 'connected', codec: 'h265_444' },
        viewerId,
      )
      this.callbacks.onMessage(
        {
          type: 'rtc_stats',
          width: 1920,
          height: 1080,
          fps: 58.6,
          kbps: 9400,
          rttMs: 24.5,
          codec: 'h265_444',
          captureAgeMs: 11,
          framesDecoded: 120,
          packetsLost: 0,
        },
        viewerId,
      )
      return
    }
    if (message.type === 'unlock') {
      if (this.unlockBehavior === 'throw_secret') {
        throw new Error(`helper crashed with password=${message.password}`)
      }
      if (this.unlockBehavior === 'echo_error') {
        this.callbacks.onError(
          new Error(`stderr leak attempt: ${message.password}`),
        )
        this.callbacks.onMessage(
          {
            type: 'unlock_result',
            status: 'still_locked',
            message: `rejected secret=${message.password}`,
          },
          viewerId,
        )
        return
      }
      this.locked = false
      this.callbacks.onMessage(
        { type: 'unlock_result', status: 'unlocked' },
        viewerId,
      )
      return
    }
    if (message.type === 'lock') {
      this.locked = true
    }
  }

  emitFrame(seq: number, width = 1280, height = 720): void {
    this.callbacks?.onBinaryFrame(
      encodeScreenBinaryFrame({ seq, width, height, jpeg: SAMPLE_JPEG }),
    )
  }

  async stop(): Promise<void> {
    this.stops += 1
    this.callbacks = null
  }
}

type ScreenWsClient = {
  ws: WebSocket
  jsonMessages: ScreenHostMessage[]
  binaryFrames: ScreenBinaryFrame[]
  closed: Promise<{ code: number; reason: string }>
  send(message: ScreenViewerMessage): void
  close(): Promise<void>
}

async function connectScreenWs(
  baseUrl: string,
  pathAndQuery: string,
  headers: Record<string, string>,
): Promise<ScreenWsClient> {
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}${pathAndQuery}`
  const ws = new WebSocket(wsUrl, { headers } as unknown as string[])
  liveHandles.sockets.push(ws)
  ws.binaryType = 'arraybuffer'

  const jsonMessages: ScreenHostMessage[] = []
  const binaryFrames: ScreenBinaryFrame[] = []
  let resolveClosed!: (info: { code: number; reason: string }) => void
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClosed = resolve
  })

  ws.addEventListener('message', (event) => {
    if (typeof event.data === 'string') {
      jsonMessages.push(JSON.parse(event.data) as ScreenHostMessage)
      return
    }
    const raw =
      event.data instanceof ArrayBuffer
        ? new Uint8Array(event.data)
        : new Uint8Array(event.data as Uint8Array)
    binaryFrames.push(decodeScreenBinaryFrame(raw))
  })
  ws.addEventListener('close', (event) => {
    resolveClosed({ code: event.code, reason: event.reason })
  })

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      cleanup()
      resolve()
    }
    const onErr = () => {
      cleanup()
      reject(new Error('Screen WebSocket upgrade rejected'))
    }
    const onClose = () => {
      cleanup()
      reject(new Error('Screen WebSocket closed before open'))
    }
    const cleanup = () => {
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onErr)
      ws.removeEventListener('close', onClose)
    }
    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onErr)
    ws.addEventListener('close', onClose)
  })

  return {
    ws,
    jsonMessages,
    binaryFrames,
    closed,
    send(message) {
      ws.send(JSON.stringify(message))
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return
      ws.close()
      await closed
    },
  }
}

async function rawUpgradeStatus(
  baseUrl: string,
  pathAndQuery: string,
  headers: Record<string, string> = {},
): Promise<number> {
  const res = await fetch(`${baseUrl}${pathAndQuery}`, {
    method: 'GET',
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version': '13',
      ...headers,
    },
  })
  return res.status
}

async function startTestBridge(
  fakeHost: FakeNativeScreenHost,
  onError?: (ctx: string, err: unknown) => void,
): Promise<{ bridge: BridgeServerHandle; dir: string }> {
  const dir = makeTrackedTempDir(liveHandles.dirs, 'vela-screen-bridge-', {
    realpath: true,
  })
  const core = new FakeHerdrCore()
  liveHandles.cores.push(core)
  await core.listen()

  const bridge = await createBridgeServer({
    host: '127.0.0.1',
    port: 0,
    serverName: 'Screen Lab Host',
    configOptions: { configPath: join(dir, 'mobile-bridge.json') },
    herdrOptions: { socketPath: core.socketPath, home: dir },
    userDataDir: dir,
    notificationEnv: {},
    onError,
    screenHost: {
      adapter: fakeHost,
      runtimeDir: dir,
      hostSupportsHevc: true,
      hostSupportsHevc444: true,
      pulseIntervalMs: 40,
      stallTimeoutMs: 6_000,
      relockGraceMs: 0,
      permissionProbe: async () => ({
        screenRecording: 'granted',
        accessibility: 'granted',
      }),
    },
  })
  liveHandles.bridges.push(bridge)
  return { bridge, dir }
}

async function connectUnlockedClient(
  fakeHost: FakeNativeScreenHost,
): Promise<ScreenWsClient> {
  fakeHost.locked = false
  const { bridge } = await startTestBridge(fakeHost)
  const client = await connectScreenWs(bridge.baseUrl, '/v1/screen/ws', {
    Authorization: `Bearer ${bridge.getToken()}`,
  })
  await waitFor(
    () => client.jsonMessages.some((m) => m.type === 'status'),
    2_000,
    'initial status message',
  )
  return client
}

describe('Host Bridge /v1/screen/ws & /v1/screen/diag live integration', () => {
  test('enforces Bearer auth, rejects missing/wrong/query-only tokens with 401 and Origin with 403, preserving /v1/health', async () => {
    const fakeHost = new FakeNativeScreenHost()
    const { bridge } = await startTestBridge(fakeHost)
    const token = bridge.getToken()

    // Existing /v1/health remains untouched and functional
    const healthRes = await fetch(`${bridge.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(healthRes.status).toBe(200)

    // /v1/screen/diag auth matrix
    expect((await fetch(`${bridge.baseUrl}/v1/screen/diag`)).status).toBe(401)
    expect(
      (
        await fetch(`${bridge.baseUrl}/v1/screen/diag`, {
          headers: { Authorization: 'Bearer wrong-token' },
        })
      ).status,
    ).toBe(401)
    expect(
      (await fetch(`${bridge.baseUrl}/v1/screen/diag?token=${token}`)).status,
    ).toBe(401)
    expect(
      (
        await fetch(`${bridge.baseUrl}/v1/screen/diag?token=${token}`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await fetch(`${bridge.baseUrl}/v1/screen/diag`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Origin: 'https://evil.example',
          },
        })
      ).status,
    ).toBe(403)

    // /v1/screen/ws upgrade auth matrix
    expect(await rawUpgradeStatus(bridge.baseUrl, '/v1/screen/ws')).toBe(401)
    expect(
      await rawUpgradeStatus(bridge.baseUrl, '/v1/screen/ws', {
        Authorization: 'Bearer wrong-token',
      }),
    ).toBe(401)
    expect(
      await rawUpgradeStatus(bridge.baseUrl, `/v1/screen/ws?token=${token}`),
    ).toBe(401)
    expect(
      await rawUpgradeStatus(bridge.baseUrl, `/v1/screen/ws?token=${token}`, {
        Authorization: `Bearer ${token}`,
      }),
    ).toBe(401)
    expect(
      await rawUpgradeStatus(bridge.baseUrl, '/v1/screen/ws', {
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
      }),
    ).toBe(403)

    // Valid Bearer on /v1/screen/diag succeeds when idle
    const diagRes = await fetch(`${bridge.baseUrl}/v1/screen/diag`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(diagRes.status).toBe(200)
    const diag = (await diagRes.json()) as ScreenDiagSnapshot
    expect(diag.ok).toBe(true)
    expect(diag.hostState).toBe('idle')
    expect(diag.activeViewers).toBe(0)
  })

  test('streams binary JPEG frames with frame_ack latest-only backpressure and completes full rtc_start/offer/answer/ice/pulse/diag flow', async () => {
    const fakeHost = new FakeNativeScreenHost()
    fakeHost.locked = false
    const { bridge } = await startTestBridge(fakeHost)
    const token = bridge.getToken()
    await bridge.screenSupervisor.probePermissions()

    const client = await connectScreenWs(
      bridge.baseUrl,
      '/v1/screen/ws?display=1&fit=1920x1080&bin=1&ack=1',
      { Authorization: `Bearer ${token}` },
    )

    await waitFor(
      () => client.jsonMessages.some((m) => m.type === 'status'),
      2_000,
      'initial status frame',
    )
    expect(
      fakeHost.commands.some(
        (c) => c.message.type === 'select_display' && c.message.displayId === 1,
      ),
    ).toBe(true)

    // Binary JPEG latest-only backpressure: emit seq 1..4 before any ack
    fakeHost.emitFrame(1)
    fakeHost.emitFrame(2)
    fakeHost.emitFrame(3)
    fakeHost.emitFrame(4)

    await waitFor(
      () => client.binaryFrames.length === 1,
      2_000,
      'first binary JPEG frame',
    )
    expect(client.binaryFrames[0]!.seq).toBe(1)

    // Ack seq 1 -> seq 4 arrives immediately (seq 2 and 3 dropped)
    client.send({ type: 'frame_ack', seq: 1 })
    await waitFor(
      () => client.binaryFrames.length === 2,
      2_000,
      'latest buffered binary JPEG frame',
    )
    expect(client.binaryFrames[1]!.seq).toBe(4)

    // Full WebRTC signaling + input channel routing + background quality
    client.send({
      type: 'rtc_start',
      audio: true,
      view: { w: 1920, h: 1080 },
      quality: { fps: 60, kbps: 35_000, hold: true },
      codecs: ['h265_444', 'h265', 'h264_high'],
      hevc444: true,
    })

    await waitFor(
      () => client.jsonMessages.some((m) => m.type === 'rtc_offer'),
      2_000,
      'rtc_offer',
    )
    const offer = client.jsonMessages.find(
      (m): m is Extract<ScreenHostMessage, { type: 'rtc_offer' }> =>
        m.type === 'rtc_offer',
    )!
    expect(offer.codec).toBe('h265_444')
    expect(offer.hevc444).toBe(true)
    expect(offer.motionChannelId).toBe(SCREEN_MOTION_CHANNEL_ID)

    client.send({ type: 'rtc_answer', sdp: 'v=0\r\n' })
    client.send({
      type: 'rtc_ice',
      candidate: 'candidate:1 1 UDP 2122252543 100.64.0.1 54321 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    })
    client.send({ type: 'pointer', action: 'move', x: 0.5, y: 0.5, seq: 1 })
    client.send({
      type: 'pointer',
      action: 'click',
      x: 0.5,
      y: 0.5,
      fresh: true,
    })
    client.send({ type: 'rtc_quality', background: true })

    await waitFor(
      () =>
        client.jsonMessages.some((m) => m.type === 'pulse') &&
        fakeHost.commands.some((c) => c.message.type === 'rtc_quality'),
      2_000,
      'pulse and rtc_quality',
    )

    const moveCmd = fakeHost.commands.find(
      (c) => c.message.type === 'pointer' && c.message.action === 'move',
    )
    const clickCmd = fakeHost.commands.find(
      (c) => c.message.type === 'pointer' && c.message.action === 'click',
    )
    const bgCmd = fakeHost.commands.find(
      (c) => c.message.type === 'rtc_quality',
    )
    expect(moveCmd?.meta?.channel).toBe('motion')
    expect(clickCmd?.meta?.channel).toBe('input')
    expect(bgCmd?.meta?.limits?.fps).toBe(5)

    // GET /v1/screen/diag reflects live metrics & dropped frames, zero secrets
    const diagRes = await fetch(`${bridge.baseUrl}/v1/screen/diag`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const diag = (await diagRes.json()) as ScreenDiagSnapshot
    expect(diag.hostState).toBe('running')
    expect(diag.activeViewers).toBe(1)
    expect(diag.codec).toBe('h265_444')
    expect(diag.fps).toBe(58.6)
    expect(diag.bitrateKbps).toBe(9400)
    expect(diag.rttMs).toBe(24.5)
    expect(diag.droppedFrames).toBe(2)
    expect(diag.pulseSeq).toBeGreaterThanOrEqual(1)
    expect(diag.permissions).toEqual({
      screenRecording: 'granted',
      accessibility: 'granted',
    })

    await client.close()
  })

  test('enforces 128 KiB inbound maxPayload (WS 1009) while allowing >128 KiB outbound JPEG binary frames', async () => {
    const fakeHost = new FakeNativeScreenHost()
    const client = await connectUnlockedClient(fakeHost)

    // Outbound >128 KiB JPEG frame streams cleanly
    const bigJpeg = new Uint8Array(200 * 1024)
    bigJpeg[0] = 0xff
    bigJpeg[1] = 0xd8
    bigJpeg[bigJpeg.length - 2] = 0xff
    bigJpeg[bigJpeg.length - 1] = 0xd9
    fakeHost.callbacks!.onBinaryFrame(
      encodeScreenBinaryFrame({
        seq: 99,
        width: 2560,
        height: 1440,
        jpeg: bigJpeg,
      }),
    )
    await waitFor(
      () => client.binaryFrames.length === 1,
      2_000,
      '200 KiB outbound JPEG received',
    )
    expect(client.binaryFrames[0]!.jpeg.byteLength).toBe(200 * 1024)

    // Inbound >128 KiB text payload is rejected at WS framing layer with 1009
    client.ws.send(JSON.stringify({ type: 'text', text: 'x'.repeat(140_000) }))
    const closeInfo = await client.closed
    expect(closeInfo.code).toBe(1009)
  })

  test('redacts unlock canary password across stdout, stderr, onError, WS payloads, and /v1/screen/diag', async () => {
    const canary = 'VelaCanary!Unlock#2027$Secret'
    const fakeHost = new FakeNativeScreenHost()
    const errorLogs: string[] = []
    const capturedStd: string[] = []

    const origStdoutWrite = process.stdout.write.bind(process.stdout)
    const origStderrWrite = process.stderr.write.bind(process.stderr)
    process.stdout.write = ((chunk: string | Uint8Array) => {
      capturedStd.push(String(chunk))
      return origStdoutWrite(chunk)
    }) as typeof process.stdout.write
    process.stderr.write = ((chunk: string | Uint8Array) => {
      capturedStd.push(String(chunk))
      return origStderrWrite(chunk)
    }) as typeof process.stderr.write

    try {
      const { bridge } = await startTestBridge(fakeHost, (ctx, err) => {
        errorLogs.push(
          `${ctx}:${err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)}`,
        )
      })
      const token = bridge.getToken()
      const client = await connectScreenWs(bridge.baseUrl, '/v1/screen/ws', {
        Authorization: `Bearer ${token}`,
      })

      // Case 1: Fake host echoes canary in onError & unlock_result.message
      fakeHost.unlockBehavior = 'echo_error'
      client.send({ type: 'unlock', password: canary })
      await waitFor(
        () => client.jsonMessages.some((m) => m.type === 'unlock_result'),
        2_000,
        'echo_error unlock_result',
      )

      // Case 2: Fake host throws an Error containing canary
      fakeHost.unlockBehavior = 'throw_secret'
      client.send({ type: 'unlock', password: canary })
      await waitFor(
        () =>
          client.jsonMessages.filter((m) => m.type === 'unlock_result')
            .length >= 2,
        2_000,
        'throw_secret unlock_result',
      )

      const diagText = await (
        await fetch(`${bridge.baseUrl}/v1/screen/diag`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).text()

      const allCaptured = [
        ...capturedStd,
        ...errorLogs,
        JSON.stringify(client.jsonMessages),
        diagText,
      ].join('\n')

      expect(allCaptured).not.toContain(canary)
      expect(allCaptured).toContain('[REDACTED]')
      await client.close()
    } finally {
      process.stdout.write = origStdoutWrite
      process.stderr.write = origStderrWrite
    }
  })

  test('triggers auto-relock only when last viewer leaves after remote unlock, drops stale clients on token rotation, and disposes with zero residue', async () => {
    const fakeHost = new FakeNativeScreenHost()
    const { bridge } = await startTestBridge(fakeHost)
    const token = bridge.getToken()

    const viewer1 = await connectScreenWs(bridge.baseUrl, '/v1/screen/ws', {
      Authorization: `Bearer ${token}`,
    })
    // Second viewer joining active host receives current status immediately
    const viewer2 = await connectScreenWs(bridge.baseUrl, '/v1/screen/ws', {
      Authorization: `Bearer ${token}`,
    })
    await waitFor(
      () => viewer2.jsonMessages.some((m) => m.type === 'status'),
      2_000,
      'viewer2 initial cached status',
    )

    const socketDir = fakeHost.ipc!.socketDir!
    expect(existsSync(socketDir)).toBe(true)

    // Remote unlock arms auto-relock
    viewer1.send({ type: 'unlock', password: 'valid-unlock-password' })
    await waitFor(
      () =>
        viewer1.jsonMessages.some(
          (m) => m.type === 'unlock_result' && m.status === 'unlocked',
        ),
      2_000,
      'remote unlock succeeded',
    )
    expect(bridge.screenSupervisor.getDiagSnapshot().relockArmed).toBe(true)

    // First viewer disconnects -> second still connected, no lock yet
    await viewer1.close()
    await waitFor(
      () => bridge.screenSupervisor.getActiveViewerCount() === 1,
      2_000,
      'viewer1 detached',
    )
    expect(fakeHost.commands.some((c) => c.message.type === 'lock')).toBe(false)

    // Last viewer disconnects -> auto-relock dispatches { type: 'lock' } and stops host cleanly
    await viewer2.close()
    await waitFor(
      () =>
        fakeHost.commands.some((c) => c.message.type === 'lock') &&
        fakeHost.stops === 1,
      2_000,
      'auto-relock and host stop',
    )
    expect(existsSync(socketDir)).toBe(false)
    expect(bridge.screenSupervisor.getDiagSnapshot().hostState).toBe('idle')

    // Token rotation forcibly disconnects stale /v1/screen/ws viewers with 4001
    const viewer3 = await connectScreenWs(bridge.baseUrl, '/v1/screen/ws', {
      Authorization: `Bearer ${token}`,
    })
    bridge.rotateToken()
    const closeInfo = await viewer3.closed
    expect(closeInfo.code).toBe(4001)

    // Remote unlock + bridge.dispose() while viewer is still connected preserves auto-relock
    const rotatedToken = bridge.getToken()
    const viewer4 = await connectScreenWs(bridge.baseUrl, '/v1/screen/ws', {
      Authorization: `Bearer ${rotatedToken}`,
    })
    const lockCountBeforeDispose = fakeHost.commands.filter(
      (c) => c.message.type === 'lock',
    ).length
    viewer4.send({ type: 'unlock', password: 'valid-unlock-password' })
    await waitFor(
      () =>
        viewer4.jsonMessages.some(
          (m) => m.type === 'unlock_result' && m.status === 'unlocked',
        ),
      2_000,
      'viewer4 remote unlock succeeded',
    )

    await bridge.dispose()
    expect(
      fakeHost.commands.filter((c) => c.message.type === 'lock').length,
    ).toBe(lockCountBeforeDispose + 1)
    expect(bridge.screenSupervisor.getActiveViewerCount()).toBe(0)
  })

  test('routes Slice 3 window controls, windows broadcasts, and bidirectional clipboard messages cleanly', async () => {
    const fakeHost = new FakeNativeScreenHost()
    const client = await connectUnlockedClient(fakeHost)

    // Host -> Viewer windows list & clipboard broadcast pass schema validation
    fakeHost.callbacks!.onMessage({
      type: 'windows',
      windows: [
        {
          id: 404,
          pid: 999,
          app: 'Vela Test',
          bundleId: 'dev.vela.test',
          title: 'Harness',
          bounds: { x: 100, y: 100, width: 640, height: 480 },
          displayId: 2,
          focused: true,
        },
      ],
    })
    fakeHost.callbacks!.onMessage({
      type: 'clipboard',
      text: 'from-mac-clipboard',
    })

    await waitFor(
      () =>
        client.jsonMessages.some((m) => m.type === 'windows') &&
        client.jsonMessages.some(
          (m) => m.type === 'clipboard' && m.text === 'from-mac-clipboard',
        ),
      2_000,
      'windows and clipboard host messages received',
    )

    // Viewer -> Host window & clipboard & scroll_to & text & key commands reach host
    client.send({ type: 'focus_window', windowId: 404 })
    client.send({ type: 'close_window', windowId: 404 })
    client.send({ type: 'focus_previous' })
    client.send({ type: 'clipboard', text: 'from-viewer-clipboard' })
    client.send({ type: 'scroll_to', value: 0.4, axis: 'vertical' })
    client.send({ type: 'text', text: '你好Vela' })
    client.send({ type: 'key', key: 'k', action: 'press', modifiers: ['cmd'] })

    await waitFor(
      () =>
        fakeHost.commands.some((c) => c.message.type === 'key') &&
        fakeHost.commands.some((c) => c.message.type === 'focus_previous'),
      2_000,
      'Slice 3 commands forwarded to host',
    )

    const types = fakeHost.commands.map((c) => c.message.type)
    expect(types).toContain('focus_window')
    expect(types).toContain('close_window')
    expect(types).toContain('focus_previous')
    expect(types).toContain('clipboard')
    expect(types).toContain('scroll_to')
    expect(types).toContain('text')
    expect(types).toContain('key')

    await client.close()
  })

  test('synchronizes phone_display and host-driven privacy_screen lifecycle (on -> heartbeat -> local_escape -> lock) with /v1/screen/diag', async () => {
    const fakeHost = new FakeNativeScreenHost()
    fakeHost.locked = false
    const { bridge } = await startTestBridge(fakeHost)
    const token = bridge.getToken()

    const client = await connectScreenWs(bridge.baseUrl, '/v1/screen/ws', {
      Authorization: `Bearer ${token}`,
    })
    await waitFor(
      () => client.jsonMessages.some((m) => m.type === 'status'),
      2_000,
      'initial status',
    )

    // 1. Viewer requests phone_display -> host activates virtual display & updates status
    client.send({
      type: 'phone_display',
      enabled: true,
      width: 393,
      height: 852,
      scale: 2,
    })
    await waitFor(
      () => fakeHost.commands.some((c) => c.message.type === 'phone_display'),
      2_000,
      'phone_display forwarded to host',
    )
    fakeHost.callbacks!.onMessage({
      type: 'status',
      displayId: 42,
      width: 786,
      height: 1704,
      scale: 2,
      mode: 'phone',
      locked: false,
      displays: [
        {
          id: 2,
          name: 'Studio Display',
          width: 1920,
          height: 1080,
          scale: 2,
          primary: true,
        },
        {
          id: 42,
          name: 'Vela Phone 1',
          width: 786,
          height: 1704,
          scale: 2,
          primary: false,
          virtual: true,
          bounds: { x: -786, y: 0, width: 786, height: 1704 },
        },
      ],
      windows: true,
      phoneDisplay: {
        active: true,
        supported: true,
        displayId: 42,
        width: 786,
        height: 1704,
        scale: 2,
      },
      privacyScreen: { state: 'off', supported: true, ttlMs: 8000 },
      audio: false,
      codecs: ['h265_444', 'h265', 'h264_high'],
    })
    await waitFor(
      () =>
        client.jsonMessages.some(
          (m) =>
            m.type === 'status' &&
            m.mode === 'phone' &&
            m.phoneDisplay.active &&
            m.phoneDisplay.displayId === 42,
        ),
      2_000,
      'phone_display active status broadcast',
    )

    // 2. Viewer requests privacy_screen -> host self-proof passes -> 'on' synced to /v1/screen/diag
    const emitPhonePrivacy = (
      privacyScreen: Extract<
        ScreenHostMessage,
        { type: 'status' }
      >['privacyScreen'],
    ) => {
      fakeHost.callbacks!.onMessage({
        type: 'status',
        displayId: 42,
        width: 786,
        height: 1704,
        scale: 2,
        mode: 'phone',
        locked: false,
        displays: [],
        windows: true,
        phoneDisplay: { active: true, supported: true, displayId: 42 },
        privacyScreen,
        audio: false,
        codecs: ['h264_high'],
      })
    }
    client.send({ type: 'privacy_screen', on: true })
    await waitFor(
      () => fakeHost.commands.some((c) => c.message.type === 'privacy_screen'),
      2_000,
      'privacy_screen forwarded to host',
    )
    emitPhonePrivacy({ state: 'on', supported: true, ttlMs: 8000 })
    await waitFor(
      () =>
        client.jsonMessages.some(
          (m) => m.type === 'status' && m.privacyScreen.state === 'on',
        ),
      2_000,
      'privacy_screen on broadcast',
    )

    const diagOn = (await (
      await fetch(`${bridge.baseUrl}/v1/screen/diag`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as ScreenDiagSnapshot
    expect(diagOn.mode).toBe('phone')
    expect(diagOn.privacyState).toBe('on')

    // 3. Host reports local_escape -> /v1/screen/diag immediately reflects privacyState='off'
    emitPhonePrivacy({
      state: 'off',
      supported: true,
      ttlMs: 8000,
      reason: 'local_escape',
    })
    await waitFor(
      () =>
        client.jsonMessages.some(
          (m) =>
            m.type === 'status' &&
            m.privacyScreen.state === 'off' &&
            m.privacyScreen.reason === 'local_escape',
        ),
      2_000,
      'local_escape status broadcast',
    )
    const diagOff = (await (
      await fetch(`${bridge.baseUrl}/v1/screen/diag`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as ScreenDiagSnapshot
    expect(diagOff.privacyState).toBe('off')

    await client.close()
  })
})
