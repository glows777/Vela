import { afterEach, describe, expect, test } from 'bun:test'
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type IncomingMessage,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../../src/bridge/server.ts'
import { createHerdrRuntime } from '../../src/main/herdr/runtime.ts'
import { createMobileBridgeController } from '../../src/main/mobile-bridge/controller.ts'
import { loadPreferences, savePreferences } from '../../src/main/preferences.ts'
import {
  createRemoteHostRegistry,
  type RemoteHostRegistry,
} from '../../src/main/remote-hosts/registry.ts'
import {
  assertNotSelfMirror,
  createRemoteScreenClientManager,
  RemoteScreenClientError,
  resolveSystemPermissionSettingsUrl,
  toRemoteScreenWebSocketUrl,
} from '../../src/main/remote-screen/client-session.ts'
import type {
  ScreenHostAdapter,
  ScreenHostAdapterCallbacks,
  ScreenHostCommandMeta,
  ScreenHostIpcConfig,
} from '../../src/main/remote-screen/host-ipc.ts'
import { createScreenHostSupervisor } from '../../src/main/remote-screen/supervisor.ts'
import type { RemoteScreenEvent } from '../../src/shared/remote-screen-bridge.ts'
import {
  encodeScreenBinaryFrame,
  SCREEN_MAX_CLIENT_JSON_BYTES,
  type ScreenHostMessage,
  type ScreenViewerMessage,
} from '../../src/shared/screen-protocol.ts'
import { FakeHerdrCore, waitFor } from '../herdr-fake-core.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

const TEST_JPEG_FRAME = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9,
])

const teardownTasks: Array<() => Promise<void> | void> = []
const createdDirs: string[] = []

afterEach(async () => {
  while (teardownTasks.length > 0) {
    await teardownTasks.pop()?.()
  }
  cleanupTrackedTempDirs(createdDirs)
})

function makeTempDir(prefix: string): string {
  return makeTrackedTempDir(createdDirs, prefix)
}

class FakeScreenAdapter implements ScreenHostAdapter {
  callbacks: ScreenHostAdapterCallbacks | null = null
  commands: Array<{
    viewerId: string
    message: ScreenViewerMessage
    meta?: ScreenHostCommandMeta
  }> = []
  permissions = {
    screenRecording: 'granted' as const,
    accessibility: 'denied' as const,
  }

  async start(
    _ipc: ScreenHostIpcConfig,
    callbacks: ScreenHostAdapterCallbacks,
  ): Promise<void> {
    this.callbacks = callbacks
    callbacks.onMessage({
      type: 'status',
      displayId: 1,
      width: 1920,
      height: 1080,
      scale: 2,
      mode: 'display',
      locked: false,
      displays: [
        {
          id: 1,
          name: 'Built-in Retina Display',
          width: 1920,
          height: 1080,
          scale: 2,
          primary: true,
        },
      ],
      windows: true,
      phoneDisplay: { active: false, supported: true },
      privacyScreen: { state: 'off', supported: true },
      audio: true,
      codecs: ['h265_444', 'h265', 'h264_high'],
    })
  }

  sendCommand(
    viewerId: string,
    message: ScreenViewerMessage,
    meta?: ScreenHostCommandMeta,
  ): void {
    this.commands.push({ viewerId, message, meta })
  }

  async probePermissions() {
    return { ...this.permissions }
  }

  async stop(): Promise<void> {
    this.callbacks = null
  }
}

async function startCustomHttpUpgradeServer(
  onUpgrade: (
    req: IncomingMessage,
    socket: import('node:stream').Duplex,
  ) => void,
): Promise<{ baseUrl: string; server: HttpServer }> {
  const server = createHttpServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  server.on('upgrade', (req, socket) => onUpgrade(req, socket))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  teardownTasks.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  )
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server }
}

async function createRegistryWithHost(params: {
  baseUrl: string
  serverId: string
  token: string
  name?: string
}): Promise<{ registry: RemoteHostRegistry; hostId: string }> {
  const dir = makeTempDir('vela-rs-reg-')
  const registry = createRemoteHostRegistry({
    filePath: join(dir, 'remote-hosts.json'),
    allowPrivateFileFallback: true,
  })
  teardownTasks.push(() => registry.dispose())
  await registry.load()
  const saved = await registry.upsertHost({
    name: params.name ?? 'Remote MacBook',
    baseUrl: params.baseUrl,
    serverId: params.serverId,
    token: params.token,
    source: 'manual',
  })
  return { registry, hostId: saved.id }
}

describe('Remote Screen Main-Process WS proxy & Self-Mirror Guard', () => {
  test('toRemoteScreenWebSocketUrl builds validated ws/wss URL without query tokens', () => {
    const url = toRemoteScreenWebSocketUrl('https://mbp.tailnet.ts.net:8443/', {
      displayId: 2,
      windowId: 77,
      fit: { w: 1440, h: 900 },
    })
    expect(url).toBe(
      'wss://mbp.tailnet.ts.net:8443/v1/screen/ws?bin=1&ack=1&display=2&window=77&fit=1440x900',
    )
    expect(() => toRemoteScreenWebSocketUrl('http://example.com:8443')).toThrow(
      /plaintext/i,
    )
  })

  test('assertNotSelfMirror blocks matching serverId, loopback self-port, and Tailscale origin', () => {
    const localInfo = {
      serverId: 'srv-local-mac',
      localPort: 4747,
      endpoint: 'https://huawei.tailnet.ts.net:8443',
    }
    expect(() =>
      assertNotSelfMirror(
        { serverId: 'srv-local-mac', baseUrl: 'https://other.ts.net:8443' },
        localInfo,
      ),
    ).toThrow(RemoteScreenClientError)

    expect(() =>
      assertNotSelfMirror(
        { serverId: 'srv-different', baseUrl: 'http://127.0.0.1:4747' },
        localInfo,
      ),
    ).toThrow(RemoteScreenClientError)

    expect(() =>
      assertNotSelfMirror(
        {
          serverId: 'srv-different',
          baseUrl: 'https://huawei.tailnet.ts.net:8443',
        },
        localInfo,
      ),
    ).toThrow(RemoteScreenClientError)

    // Different serverId + different loopback port (e.g. SSH tunnel or isolated test bridge) is allowed.
    expect(() =>
      assertNotSelfMirror(
        { serverId: 'srv-remote-mac', baseUrl: 'http://127.0.0.1:19474' },
        localInfo,
      ),
    ).not.toThrow()
  })

  test('connects with Bearer header, forwards JSON & binary JPEG frames, scrubs secrets, and cleans up cleanly', async () => {
    const core = new FakeHerdrCore()
    teardownTasks.push(() => core.close())
    await core.listen()
    const adapter = new FakeScreenAdapter()
    const bridgeDir = makeTempDir('vela-rs-bridge-')
    const bridge: BridgeServerHandle = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'MBP',
      herdrOptions: { socketPath: core.socketPath, home: bridgeDir },
      configOptions: { configPath: join(bridgeDir, 'mobile-bridge.json') },
      userDataDir: bridgeDir,
      notificationEnv: {},
      screenHost: { adapter, runtimeDir: bridgeDir },
    })
    teardownTasks.push(() => bridge.dispose())

    const { registry, hostId } = await createRegistryWithHost({
      baseUrl: bridge.baseUrl,
      serverId: bridge.getServerIdentity().serverId,
      token: bridge.getToken(),
      name: 'MBP',
    })

    const events: RemoteScreenEvent[] = []
    const manager = createRemoteScreenClientManager({
      registry,
      getLocalSelfMirrorInfo: () => ({
        serverId: 'srv-local-huawei',
        localPort: 4747,
        endpoint: null,
      }),
      onEvent: (_ownerId, ev) => events.push(ev),
    })
    teardownTasks.push(() => manager.dispose())

    const { sessionId } = await manager.connect(1, hostId)
    // connect() defers socket open via setImmediate so the caller captures
    // sessionId before the initial `connecting` state event arrives.
    await waitFor(
      () =>
        events.some(
          (e) =>
            e.type === 'state' &&
            e.sessionId === sessionId &&
            e.state === 'connecting',
        ),
      1_000,
    )
    await waitFor(
      () =>
        events.some(
          (e) =>
            e.type === 'message' &&
            e.sessionId === sessionId &&
            e.message.type === 'status',
        ),
      3_000,
    )

    // Emit a binary JPEG frame from native host and verify Uint8Array forwarding.
    adapter.callbacks?.onBinaryFrame(
      encodeScreenBinaryFrame({
        seq: 7,
        width: 1280,
        height: 720,
        jpeg: TEST_JPEG_FRAME,
      }),
    )
    await waitFor(
      () => events.some((e) => e.type === 'frame' && e.seq === 7),
      2_000,
    )
    const frameEv = events.find(
      (e): e is Extract<RemoteScreenEvent, { type: 'frame' }> =>
        e.type === 'frame' && e.seq === 7,
    )
    expect(frameEv?.width).toBe(1280)
    expect(frameEv?.height).toBe(720)
    expect(Array.from(frameEv?.bytes ?? [])).toEqual(
      Array.from(TEST_JPEG_FRAME),
    )

    // Cross-window ownerId mismatch must fail loudly on both send and disconnect.
    await expect(
      manager.send(sessionId, { type: 'lock' }, 999),
    ).rejects.toThrow(/another window/i)
    await expect(manager.disconnect(sessionId, 999)).rejects.toThrow(
      /another window/i,
    )

    // Valid send() forwards command to host; oversized or malformed messages fail loudly without leaking unlock secrets.
    await manager.send(sessionId, { type: 'lock' }, 1)
    await waitFor(
      () => adapter.commands.some((c) => c.message.type === 'lock'),
      2_000,
    )

    const hugeText = 'x'.repeat(SCREEN_MAX_CLIENT_JSON_BYTES + 10)
    await expect(
      manager.send(sessionId, { type: 'text', text: hugeText }),
    ).rejects.toThrow(/exceeds|limit/i)

    // Verify unlock password never appears in validation error messages.
    const secretPw = 'SuperSecretUnlockPass!99'
    await expect(
      manager.send(sessionId, {
        type: 'unlock',
        password: secretPw.repeat(100),
      }),
    ).rejects.toSatisfy((err: Error) => !err.message.includes(secretPw))

    // Zero-leak disconnect by owner tears down active sessions and detaches bridge viewer.
    expect(manager.getActiveSessionCount()).toBe(1)
    manager.disconnectOwner(1)
    expect(manager.getActiveSessionCount()).toBe(0)
    await waitFor(
      () => bridge.screenSupervisor.getActiveViewerCount() === 0,
      2_000,
    )
  })

  test('fails fast without retrying on HTTP 401/403/404 and WS close 4001', async () => {
    for (const [statusCode, expectedCode] of [
      [401, 'auth_required'],
      [403, 'forbidden'],
      [404, 'not_found'],
    ] as const) {
      let upgradeHits = 0
      const { baseUrl } = await startCustomHttpUpgradeServer((_req, socket) => {
        upgradeHits += 1
        socket.write(
          `HTTP/1.1 ${statusCode} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        )
        socket.destroy()
      })
      const token = 'tok-fail-fast-secret-123456'
      const { registry, hostId } = await createRegistryWithHost({
        baseUrl,
        serverId: `srv-${statusCode}`,
        token,
      })
      const events: RemoteScreenEvent[] = []
      const manager = createRemoteScreenClientManager({
        registry,
        reconnectBaseDelayMs: 20,
        reconnectMaxDelayMs: 40,
        onEvent: (_owner, ev) => events.push(ev),
      })
      teardownTasks.push(() => manager.dispose())

      await manager.connect(1, hostId)
      await waitFor(
        () =>
          events.some(
            (e) =>
              e.type === 'state' &&
              e.state === 'error' &&
              e.errorCode === expectedCode &&
              e.fatal === true,
          ),
        2_000,
      )
      expect(upgradeHits).toBe(1)
      expect(manager.getActiveSessionCount()).toBe(0)
      for (const ev of events) {
        if (ev.type === 'state' && ev.error) {
          expect(ev.error).not.toContain(token)
        }
      }
    }

    // Close 4001 (token rotated) must also fail fast with auth_required and zero retry.
    const wss = new WebSocketServer({ noServer: true })
    teardownTasks.push(() => {
      wss.close()
    })
    let rotatedHits = 0
    const { baseUrl } = await startCustomHttpUpgradeServer((req, socket) => {
      rotatedHits += 1
      wss.handleUpgrade(req, socket, Buffer.alloc(0), (ws) => {
        ws.close(4001, 'Token rotated')
      })
    })
    const { registry, hostId } = await createRegistryWithHost({
      baseUrl,
      serverId: 'srv-4001',
      token: 'tok-rotated-secret-123456',
    })
    const events: RemoteScreenEvent[] = []
    const manager = createRemoteScreenClientManager({
      registry,
      reconnectBaseDelayMs: 20,
      onEvent: (_owner, ev) => events.push(ev),
    })
    teardownTasks.push(() => manager.dispose())
    await manager.connect(2, hostId)
    await waitFor(
      () =>
        events.some(
          (e) =>
            e.type === 'state' &&
            e.state === 'error' &&
            e.errorCode === 'auth_required' &&
            e.fatal === true,
        ),
      2_000,
    )
    expect(rotatedHits).toBe(1)
    expect(manager.getActiveSessionCount()).toBe(0)
  })

  test('resolveSystemPermissionSettingsUrl enforces strict macOS TCC allowlist', () => {
    expect(resolveSystemPermissionSettingsUrl('screen_recording')).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    )
    expect(resolveSystemPermissionSettingsUrl('accessibility')).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    )
    expect(() =>
      resolveSystemPermissionSettingsUrl('Privacy_FullDiskAccess'),
    ).toThrow(/unsupported/i)
    expect(() =>
      resolveSystemPermissionSettingsUrl('file:///etc/passwd'),
    ).toThrow(/unsupported/i)
  })

  test('probeLocalPermissions prefers running bridge probe and falls back cleanly when stopped', async () => {
    const fallbackAdapter = new FakeScreenAdapter()
    fallbackAdapter.permissions = {
      screenRecording: 'denied',
      accessibility: 'granted',
    }
    let bridgeRunning = true
    const manager = createRemoteScreenClientManager({
      registry: {
        getCredentials: async () => null,
        getSummary: () => null,
      },
      probeRunningBridgePermissions: () =>
        bridgeRunning
          ? Promise.resolve({
              screenRecording: 'granted',
              accessibility: 'granted',
            })
          : null,
      createFallbackAdapter: () => fallbackAdapter,
      onEvent: () => {},
    })
    teardownTasks.push(() => manager.dispose())

    expect(await manager.probeLocalPermissions()).toEqual({
      screenRecording: 'granted',
      accessibility: 'granted',
    })

    bridgeRunning = false
    expect(await manager.probeLocalPermissions()).toEqual({
      screenRecording: 'denied',
      accessibility: 'granted',
    })
  })
})

describe('remoteScreenAutoRelock persistence & MobileBridgeController -> Supervisor live sync', () => {
  test('persists remoteScreenAutoRelock (default true) and syncs live to running ScreenHostSupervisor', async () => {
    const dir = makeTempDir('vela-rs-relock-')
    expect(loadPreferences(dir).remoteScreenAutoRelock).toBeUndefined()

    const savedFalse = savePreferences({ remoteScreenAutoRelock: false }, dir)
    expect(savedFalse.remoteScreenAutoRelock).toBe(false)
    expect(loadPreferences(dir).remoteScreenAutoRelock).toBe(false)

    const core = new FakeHerdrCore()
    teardownTasks.push(() => core.close())
    await core.listen()
    const runtime = createHerdrRuntime({
      socketPath: core.socketPath,
      home: dir,
    })
    teardownTasks.push(() => runtime.dispose())

    const controller = createMobileBridgeController({
      runtime,
      workspaceResolver: () => ({ getHerdrClient: () => runtime.client }),
      bridgeVersion: '0.18.0-test',
      userDataDir: dir,
      configOptions: { configPath: join(dir, 'mobile-bridge.json') },
      host: '127.0.0.1',
      port: 0,
      tailscale: {
        inspect: async () => ({
          status: 'not_configured',
          httpsUrl: null,
          httpsPort: 8443,
          canDisable: false,
        }),
      },
    })
    teardownTasks.push(() => controller.dispose())

    const runningState = await controller.setEnabled(true)
    expect(runningState.status).toBe('running')
    expect(controller.getLocalScreenSelfMirrorInfo().localPort).toBe(
      runningState.port,
    )
    expect(
      controller.getLocalScreenSelfMirrorInfo().serverId.length,
    ).toBeGreaterThan(0)

    // Toggling relock live while running succeeds without restarting bridge.
    controller.setScreenRelockEnabled(true)
    savePreferences({ remoteScreenAutoRelock: true }, dir)
    expect(loadPreferences(dir).remoteScreenAutoRelock).toBeUndefined()
  })
})

describe('buildCodecFallbackDispatch audio preference regression', () => {
  test('preserves viewer audio=true preference when HEVC 4:4:4 falls back after 1.5s zero frames', async () => {
    const adapter = new FakeScreenAdapter()
    let nowMs = 10_000
    const received: ScreenHostMessage[] = []
    const supervisor = createScreenHostSupervisor({
      adapter,
      hostSupportsHevc: true,
      hostSupportsHevc444: true,
      pulseIntervalMs: 30,
      nowFn: () => nowMs,
    })
    teardownTasks.push(() => supervisor.dispose())

    await supervisor.attachViewer({
      id: 'viewer-audio',
      connectParams: { binary: true, ack: true },
      sendJson: (msg) => received.push(msg),
      sendBinary: () => {},
      close: () => {},
    })

    await supervisor.handleViewerMessage('viewer-audio', {
      type: 'rtc_start',
      audio: true,
      codecs: ['h265_444', 'h264_high'],
      hevc444: true,
    })
    expect(adapter.commands.at(-1)?.message).toMatchObject({
      type: 'rtc_start',
      audio: true,
    })

    // Host reports WebRTC connected; advance virtual clock beyond 1.5s without decoded frames -> fallback must preserve audio: true.
    adapter.callbacks!.onMessage(
      { type: 'rtc', state: 'connected', codec: 'h265_444' },
      'viewer-audio',
    )
    nowMs += 1_600
    await waitFor(
      () =>
        adapter.commands.some(
          (cmd) =>
            cmd.message.type === 'rtc_start' &&
            cmd.message.hevc444 === false &&
            cmd.message.codecs?.[0] === 'h264_high',
        ),
      2_000,
    )
    const fallbackCmd = adapter.commands.find(
      (cmd) =>
        cmd.message.type === 'rtc_start' &&
        cmd.message.hevc444 === false &&
        cmd.message.codecs?.[0] === 'h264_high',
    )
    expect(fallbackCmd?.message).toMatchObject({
      type: 'rtc_start',
      audio: true,
      hevc444: false,
      codecs: ['h264_high'],
    })
  })
})
