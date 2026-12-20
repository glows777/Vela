import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type {
  RuntimeEventListener,
  StreamDeltaListener,
  VelaRuntime,
} from '@glows777/vela'
import { rotateBridgeToken } from '../src/bridge/auth.ts'
import {
  decodePtyFrame,
  encodePtyFrame,
  PTY_FRAME_KIND_AUTO_IN,
  PTY_FRAME_KIND_IN,
  PTY_FRAME_KIND_OUT,
  type PtyFrame,
} from '../src/bridge/binary-pty.ts'
import type {
  BridgeHealthResponse,
  BridgeInfo,
  BridgeNotificationSettings,
  BridgeTestNotificationResult,
} from '../src/bridge/protocol.ts'
import { type BridgeServer, createBridgeServer } from '../src/bridge/server.ts'
import { createVelaDaemonBridge } from '../src/bridge/vela-daemon-bridge.ts'
import {
  encodeResize,
  FRAME_AUTOMATIC_INPUT,
  FRAME_DATA,
  FRAME_RESIZE,
} from '../src/main/herdr/framing.ts'
import { encodeClaudeCwd } from '../src/main/herdr/parsers/normalize.ts'
import type {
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

const UUID_1 = '11111111-2222-3333-4444-555555555561'
const UUID_2 = '11111111-2222-3333-4444-555555555562'

const activeBridges: BridgeServer[] = []
const activeCores: FakeHerdrCore[] = []
const activeSockets: WebSocket[] = []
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

function trackBridge(bridge: BridgeServer): BridgeServer {
  activeBridges.push(bridge)
  return bridge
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
    message: { role: 'assistant', content: [{ type: 'text', text }] },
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

type TestWsClient = {
  ws: WebSocket
  textFrames: Array<Record<string, unknown>>
  binaryFrames: PtyFrame[]
  request<T = unknown>(
    scope: 'herdr' | 'workspace' | 'bridge',
    payload: Record<string, unknown>,
  ): Promise<
    | { ok: true; data: T }
    | { ok: false; error: { code: string; message: string } }
  >
  sendJson(frame: Record<string, unknown>): void
  sendPty(frame: PtyFrame): void
  close(): Promise<void>
}

async function openWsClient(
  bridge: Pick<BridgeServer, 'baseUrl'> & { config?: { token: string } },
  token = bridge.config?.token ?? '',
): Promise<TestWsClient> {
  const wsUrl = `${bridge.baseUrl.replace(/^http/, 'ws')}/v1/ws`
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${token}` },
  } as unknown as string[])
  activeSockets.push(ws)

  const textFrames: Array<Record<string, unknown>> = []
  const binaryFrames: PtyFrame[] = []
  const pending = new Map<
    string,
    (
      res:
        | { ok: true; data: unknown }
        | { ok: false; error: { code: string; message: string } },
    ) => void
  >()
  let seq = 0

  ws.binaryType = 'arraybuffer'
  ws.addEventListener('message', (event) => {
    if (typeof event.data === 'string') {
      const parsed = JSON.parse(event.data) as Record<string, unknown>
      textFrames.push(parsed)
      if (parsed.type === 'res' && typeof parsed.id === 'string') {
        const resolve = pending.get(parsed.id)
        if (resolve) {
          pending.delete(parsed.id)
          resolve(
            parsed.ok === true
              ? { ok: true, data: parsed.data }
              : {
                  ok: false,
                  error: parsed.error as { code: string; message: string },
                },
          )
        }
      }
      return
    }
    const raw =
      event.data instanceof ArrayBuffer
        ? new Uint8Array(event.data)
        : new Uint8Array(event.data as Uint8Array)
    binaryFrames.push(decodePtyFrame(raw))
  })

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      cleanup()
      resolve()
    }
    const onErr = () => {
      cleanup()
      reject(new Error('WebSocket connection failed'))
    }
    const cleanup = () => {
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onErr)
    }
    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onErr)
  })

  return {
    ws,
    textFrames,
    binaryFrames,
    request<T = unknown>(
      scope: 'herdr' | 'workspace' | 'bridge',
      payload: Record<string, unknown>,
    ): Promise<
      | { ok: true; data: T }
      | { ok: false; error: { code: string; message: string } }
    > {
      const id = `r${++seq}`
      return new Promise((resolve) => {
        pending.set(id, resolve as never)
        ws.send(JSON.stringify({ type: 'req', id, scope, payload }))
      })
    },
    sendJson(frame) {
      ws.send(JSON.stringify(frame))
    },
    sendPty(frame) {
      ws.send(encodePtyFrame(frame))
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return
      await new Promise<void>((resolve) => {
        ws.addEventListener('close', () => resolve(), { once: true })
        ws.close()
      })
    },
  }
}

afterEach(async () => {
  for (const ws of activeSockets.splice(0)) {
    try {
      ws.close()
    } catch {
      // Ignore already-closed test sockets.
    }
  }
  for (const bridge of activeBridges.splice(0)) {
    await bridge.dispose()
  }
  for (const core of activeCores.splice(0)) {
    await core.close()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Host Bridge HTTP/WS server, binary PTY, multi-client refcount, webhooks, and Vela daemon adapter', () => {
  test('enforces Bearer auth on /v1/health and /v1/ws, pushes initial snapshot, handles ping/pong and bridge RPCs', async () => {
    const dir = makeTempDir('vela-bridge-basic-')
    const configPath = join(dir, 'mobile-bridge.json')
    const core = trackCore(new FakeHerdrCore())
    core.terminals.set('t1', makeTerminalRecord('t1', { cwd: dir }))
    await core.listen()

    const webhookCalls: Array<{ url: string; body: Record<string, unknown> }> =
      []
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      webhookCalls.push({
        url,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      const payload = url.includes('bark')
        ? { code: 200, message: 'success' }
        : { StatusCode: 0, code: 0, msg: 'ok' }
      return new Response(JSON.stringify(payload), { status: 200 })
    }) as typeof fetch

    const bridge = trackBridge(
      await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        serverName: 'Lab Host',
        configOptions: { configPath },
        herdrOptions: { socketPath: core.socketPath, home: dir },
        userDataDir: dir,
        enableVelaDaemon: false,
        fetchFn: mockFetch,
        isHerdrFrontmost: async () => false,
        notificationEnv: {},
      }),
    )

    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3000,
      'bridge connected to fake hc',
    )

    // Unauthenticated / wrong token health checks return 401.
    const noAuth = await fetch(`${bridge.baseUrl}/v1/health`)
    expect(noAuth.status).toBe(401)
    const badAuth = await fetch(`${bridge.baseUrl}/v1/health`, {
      headers: { Authorization: 'Bearer wrong-token' },
    })
    expect(badAuth.status).toBe(401)

    // Unauthenticated WS upgrade fails with HTTP 401.
    const wsUnauth = await fetch(`${bridge.baseUrl}/v1/ws`)
    expect(wsUnauth.status).toBe(401)

    // Authorized health returns locked §3.1 BridgeHealthResponse.
    const okHealth = await fetch(`${bridge.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${bridge.config.token}` },
    })
    expect(okHealth.status).toBe(200)
    const health = (await okHealth.json()) as BridgeHealthResponse
    expect(health.ok).toBe(true)
    expect(health.serverName).toBe('Lab Host')
    expect(health.serverId).toBe(bridge.config.serverId)
    expect(health.connection).toBe('connected')
    expect(health.coreName).toBe('test-core')

    // Connecting WS immediately receives initial snapshot event.
    const client = await openWsClient(bridge)
    await waitFor(
      () =>
        client.textFrames.some(
          (f) => f.type === 'event' && f.event === 'snapshot',
        ),
      2000,
      'initial snapshot push',
    )
    const initialSnap = client.textFrames.find(
      (f) => f.type === 'event' && f.event === 'snapshot',
    )?.data as HerdrSnapshot
    expect(initialSnap.terminals.map((t) => t.address)).toEqual(['t1'])

    // Application-level ping <-> pong.
    client.sendJson({ type: 'ping' })
    await waitFor(
      () => client.textFrames.some((f) => f.type === 'pong'),
      2000,
      'pong reply',
    )

    // bridge scope: getBridgeInfo.
    const infoRes = await client.request<BridgeInfo>('bridge', {
      method: 'getBridgeInfo',
    })
    expect(infoRes.ok).toBe(true)
    if (infoRes.ok) {
      expect(infoRes.data.serverName).toBe('Lab Host')
      expect(infoRes.data.connectedClients).toBe(1)
      expect(infoRes.data.velaDaemonConnected).toBe(false)
      expect(Number.isInteger(infoRes.data.uptimeMs)).toBe(true)
    }

    // bridge scope: testNotification fails loudly with not_configured when nothing enabled.
    const unconfiguredTest = await client.request('bridge', {
      method: 'testNotification',
    })
    expect(unconfiguredTest).toEqual({
      ok: false,
      error: {
        code: 'not_configured',
        message: 'No webhook notification channel is enabled and configured.',
      },
    })

    // bridge scope: saveNotificationSettings persists and testNotification delivers to Bark + Lark.
    const savedRes = await client.request<BridgeNotificationSettings>(
      'bridge',
      {
        method: 'saveNotificationSettings',
        patch: {
          barkEnabled: true,
          barkUrl: 'https://bark.example.test/key-1',
          barkGroup: 'Vela',
          larkEnabled: true,
          larkWebhookUrl: 'https://open.feishu.example.test/hook/abc',
          notifyOnBlocked: true,
          notifyOnTurnComplete: false,
        },
      },
    )
    expect(savedRes.ok).toBe(true)
    const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as {
      notifications: BridgeNotificationSettings
    }
    expect(persisted.notifications.barkEnabled).toBe(true)
    expect(persisted.notifications.notifyOnTurnComplete).toBe(false)

    const testRes = await client.request<BridgeTestNotificationResult>(
      'bridge',
      { method: 'testNotification', channel: 'all' },
    )
    expect(testRes.ok).toBe(true)
    if (testRes.ok) {
      expect(testRes.data.ok).toBe(true)
      expect(testRes.data.delivered.sort()).toEqual(['bark', 'lark'])
      expect(testRes.data.errors).toEqual([])
    }
    expect(webhookCalls.length).toBe(2)

    // Void RPC returns data: null.
    const voidRes = await client.request('herdr', {
      method: 'setActiveTerminal',
      terminal: null,
    })
    expect(voidRes).toEqual({ ok: true, data: null })

    // Malformed req frames with a valid string id fail fast with correlated invalid_request responses.
    client.sendJson({
      type: 'req',
      id: 'bad-scope-1',
      scope: 'unknown',
      payload: {},
    })
    client.sendJson({
      type: 'req',
      id: 'bad-payload-2',
      scope: 'bridge',
      payload: 'not-an-object',
    })
    await waitFor(
      () =>
        client.textFrames.some(
          (f) => f.type === 'res' && f.id === 'bad-scope-1' && f.ok === false,
        ) &&
        client.textFrames.some(
          (f) => f.type === 'res' && f.id === 'bad-payload-2' && f.ok === false,
        ),
      1500,
      'malformed req frames fail fast with correlated errors',
    )
    const badScope = client.textFrames.find(
      (f) => f.type === 'res' && f.id === 'bad-scope-1',
    )
    const badPayload = client.textFrames.find(
      (f) => f.type === 'res' && f.id === 'bad-payload-2',
    )
    expect((badScope?.error as { code?: string })?.code).toBe('invalid_request')
    expect((badPayload?.error as { code?: string })?.code).toBe(
      'invalid_request',
    )
  })

  test('streams binary PTY (0x01/0x02/0x03), CREDIT ack, attach events, multi-client refcount, workspace scope, and webhook dedup', async () => {
    const homeDir = makeTempDir('vela-bridge-e2e-home-')
    const repoDir = makeTempDir('vela-bridge-e2e-repo-')
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'README.md'), '# Bridge Repo\n', 'utf8')

    const t1Path = createClaudeTranscriptFile(
      homeDir,
      repoDir,
      UUID_1,
      'initial t1',
    )
    createClaudeTranscriptFile(homeDir, repoDir, UUID_2, 'initial t2')

    const core = trackCore(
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
    core.terminals.set(
      't1',
      makeTerminalRecord('t1', {
        cwd: repoDir,
        argv: ['claude', '--session-id', UUID_1],
        labels: { 'vela.session': `claude:id:${UUID_1}` },
        status: { state: 'working', app: 'claude-code' },
        status_ms: 100,
        turn: 1,
        foreground: {
          pid: 301,
          name: 'claude',
          argv: ['claude'],
          cwd: repoDir,
        },
      }),
    )
    core.terminals.set(
      't2',
      makeTerminalRecord('t2', {
        cwd: repoDir,
        argv: ['claude', '--session-id', UUID_2],
        labels: { 'vela.session': `claude:id:${UUID_2}` },
        status: { state: 'working', app: 'claude-code' },
        status_ms: 100,
        turn: 1,
        foreground: {
          pid: 302,
          name: 'claude',
          argv: ['claude'],
          cwd: repoDir,
        },
      }),
    )
    await core.listen()

    const deliveredWebhooks: Array<{
      url: string
      body: Record<string, unknown>
    }> = []
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      deliveredWebhooks.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      return new Response(JSON.stringify({ code: 200 }), { status: 200 })
    }) as typeof fetch

    const bridge = trackBridge(
      await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        serverName: 'Workstation',
        configOptions: { configPath: join(homeDir, 'mobile-bridge.json') },
        herdrOptions: { socketPath: core.socketPath, home: homeDir },
        userDataDir: homeDir,
        enableVelaDaemon: false,
        fetchFn: mockFetch,
        isHerdrFrontmost: async () => false,
        notificationEnv: {},
      }),
    )
    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3000,
      'e2e bridge connected',
    )

    const clientA = await openWsClient(bridge)
    const clientB = await openWsClient(bridge)

    // Enable Bark notifications for blocked events.
    await clientA.request('bridge', {
      method: 'saveNotificationSettings',
      patch: {
        barkEnabled: true,
        barkUrl: 'https://bark.example.test/device-1',
        barkGroup: 'Vela',
        notifyOnBlocked: true,
      },
    })

    // Client A watches t1 + t2 and focuses t1; Client B watches t1.
    const unwatchSpy = spyOn(bridge.runtime.transcriptService, 'unwatch')
    const t1A = await clientA.request<HerdrTranscriptState>('herdr', {
      method: 'getTranscript',
      terminal: 't1',
      watch: true,
    })
    expect(t1A.ok).toBe(true)
    await clientA.request('herdr', {
      method: 'getTranscript',
      terminal: 't2',
      watch: true,
    })
    await clientB.request('herdr', {
      method: 'getTranscript',
      terminal: 't1',
      watch: true,
    })
    await clientA.request('herdr', {
      method: 'setActiveTerminal',
      terminal: 't1',
    })

    // Client A opens attach on t2; verify binary PTY 0x01 out, 0x02 in, 0x03 auto-in, CREDIT ack, and JSON resize event.
    const attachRes = await clientA.request('herdr', {
      method: 'attach',
      streamId: 'st-t2',
      opts: { terminal: 't2', cols: 80, rows: 24, resizeNotifications: true },
    })
    expect(attachRes.ok).toBe(true)

    const conn = core.latestConnection()
    const streamChannel = [...conn.streams.keys()].find(
      (ch) => ch !== conn.eventChannel,
    )!
    const stream = conn.streams.get(streamChannel)!

    conn.sendStreamData(streamChannel, 'hello-from-pty')
    conn.sendRaw(encodeResize(streamChannel, 90, 28))
    await waitFor(
      () =>
        clientA.binaryFrames.some(
          (f) =>
            f.kind === PTY_FRAME_KIND_OUT &&
            f.streamId === 'st-t2' &&
            new TextDecoder().decode(f.payload).includes('hello-from-pty'),
        ) &&
        clientA.textFrames.some(
          (f) =>
            f.type === 'event' &&
            f.event === 'attach' &&
            f.streamId === 'st-t2' &&
            (f.data as { type?: string; cols?: number; rows?: number })
              ?.type === 'resize' &&
            (f.data as { cols?: number }).cols === 90 &&
            (f.data as { rows?: number }).rows === 28,
        ),
      2000,
      'binary PTY output and JSON attach resize event delivered',
    )

    clientA.sendPty({
      kind: PTY_FRAME_KIND_IN,
      streamId: 'st-t2',
      payload: new TextEncoder().encode('ls\r'),
    })
    clientA.sendPty({
      kind: PTY_FRAME_KIND_AUTO_IN,
      streamId: 'st-t2',
      payload: new TextEncoder().encode('1\r'),
    })
    clientA.sendJson({
      type: 'attachControl',
      payload: { type: 'ack', streamId: 'st-t2', bytes: 4096 },
    })
    clientA.sendJson({
      type: 'attachControl',
      payload: { type: 'resize', streamId: 'st-t2', cols: 100, rows: 32 },
    })

    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
    await waitFor(
      () =>
        conn.frames.some(
          (f) =>
            f.channel === streamChannel &&
            f.kind === FRAME_DATA &&
            decode(f.payload) === 'ls\r',
        ) &&
        conn.frames.some(
          (f) =>
            f.channel === streamChannel &&
            f.kind === FRAME_AUTOMATIC_INPUT &&
            decode(f.payload) === '1\r',
        ) &&
        (conn.creditByChannel.get(streamChannel) ?? 0) >= 4096 &&
        conn.frames.some(
          (f) => f.channel === streamChannel && f.kind === FRAME_RESIZE,
        ),
      2000,
      'binary PTY writes, CREDIT ack, and resize reached hc',
    )

    // Webhook dedup: t1 (focused by Client A) is suppressed; t2 (unfocused) delivers Bark webhook with deep link.
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't1',
        data: {
          status: { state: 'blocked', app: 'claude-code', msg: 'Approve t1' },
          status_ms: 200,
        },
      },
    })
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't2',
        data: {
          status: { state: 'blocked', app: 'claude-code', msg: 'Approve t2' },
          status_ms: 201,
        },
      },
    })
    await waitFor(
      () => deliveredWebhooks.length === 1,
      2000,
      'unfocused t2 triggers Bark webhook',
    )
    expect(deliveredWebhooks[0]!.url).toContain(
      'url=vela%3A%2F%2Fterminal%2Ft2',
    )
    expect(deliveredWebhooks[0]!.url).toContain('group=Vela')
    expect(deliveredWebhooks[0]!.body.url).toBe('vela://terminal/t2')

    // Workspace scope executes against Herdr terminal target and rejects Vela session target.
    const dirRes = await clientB.request<WorkspaceDirListing>('workspace', {
      method: 'listDir',
      target: { kind: 'herdr', address: 't1' },
    })
    expect(dirRes.ok).toBe(true)
    if (dirRes.ok) {
      expect(dirRes.data.entries.map((e) => e.name)).toContain('README.md')
    }
    const gitRes = await clientB.request<WorkspaceGitStatus>('workspace', {
      method: 'gitStatus',
      target: { kind: 'herdr', address: 't1' },
    })
    expect(gitRes.ok).toBe(true)
    if (gitRes.ok) expect(gitRes.data.isRepo).toBe(true)

    const sessionTargetRes = await clientB.request('workspace', {
      method: 'listDir',
      target: { kind: 'session', sessionId: 'sess-unsupported' },
    })
    expect(sessionTargetRes.ok).toBe(false)

    // Client A disconnects: t2 unwatched + attach closed; t1 remains watched for Client B!
    await clientA.close()
    await waitFor(
      () => stream.closed === true && bridge.connectedClientCount() === 1,
      2000,
      'client A disconnect cleans up attach stream',
    )
    expect(unwatchSpy.mock.calls.map((args) => args[0])).toEqual(['t2'])

    appendFileSync(
      t1Path,
      `${claudeLine('assistant', 'after-client-a-closed', 'a-2')}\n`,
      'utf8',
    )
    await waitFor(
      () =>
        clientB.textFrames.some(
          (f) =>
            f.type === 'event' &&
            f.event === 'transcript' &&
            JSON.stringify(f.data).includes('after-client-a-closed'),
        ),
      3000,
      'client B still receives t1 transcript update',
    )

    // Client B disconnects -> last watcher leaves, t1 unwatched cleanly.
    await clientB.close()
    await waitFor(
      () =>
        bridge.connectedClientCount() === 0 &&
        unwatchSpy.mock.calls.map((args) => args[0]).includes('t1'),
      2000,
      'client B disconnect unwatches t1',
    )
    unwatchSpy.mockRestore()
  })

  test('vela-daemon-bridge degrades smoothly when daemon is absent and forwards events when connected', async () => {
    const absent = createVelaDaemonBridge({
      retryIntervalMs: 0,
      connectFn: async () => {
        throw new Error('No Vela daemon listening')
      },
    })
    await absent.start()
    expect(absent.isConnected()).toBe(false)
    expect(await absent.fetchVelaSessionTitle('s-1')).toBeUndefined()
    expect(await absent.listVelaCandidates('/tmp', 5)).toEqual([])
    expect(await absent.listLocalVelaModels()).toEqual([])
    expect(await absent.deleteLocalVelaSideSession('s-1', 's-2')).toBe(false)
    await expect(
      absent.fetchVelaMessages({ sessionId: 's-1', recent: true }),
    ).rejects.toThrow('Local Vela daemon is not running')
    await absent.dispose()

    const sessionChanges: string[] = []
    const deltas: string[] = []
    let eventCb: RuntimeEventListener | undefined
    let deltaCb: StreamDeltaListener | undefined
    let triggerDisconnect: ((err: Error) => void) | undefined
    let rtDisposed = false

    const fakeRuntime = {
      agentDir: '/tmp/fake-vela',
      ready: async () => {},
      models: async () => [
        { ref: 'openai/gpt-5', provider: 'openai', name: 'GPT-5' },
      ],
      events: {
        subscribe: (cb: RuntimeEventListener) => {
          eventCb = cb
          return () => {
            eventCb = undefined
          }
        },
        subscribeDeltas: (cb: StreamDeltaListener) => {
          deltaCb = cb
          return () => {
            deltaCb = undefined
          }
        },
      },
      sessions: {
        get: async (id: string) => ({ id, name: 'Local Vela Task' }),
      },
      dispose: async () => {
        rtDisposed = true
      },
    } as unknown as VelaRuntime

    const connected = createVelaDaemonBridge({
      retryIntervalMs: 0,
      onSessionChanged: (id) => sessionChanges.push(id),
      onStreamDelta: (delta) => deltas.push(delta.sessionId),
      connectFn: async (opts) => {
        expect(opts.autoStart).toBe(false)
        triggerDisconnect = opts.onDisconnect
        return fakeRuntime
      },
    })
    await connected.start()
    expect(connected.isConnected()).toBe(true)
    expect(await connected.fetchVelaSessionTitle('s-9')).toBe('Local Vela Task')
    expect((await connected.listLocalVelaModels()).map((m) => m.id)).toEqual([
      'openai/gpt-5',
    ])

    eventCb?.({
      seq: 1,
      time: '2026-12-20T00:00:00.000Z',
      type: 'message_committed',
      sessionId: 's-9',
      projectId: null,
    } as Parameters<RuntimeEventListener>[0])
    deltaCb?.({
      sessionId: 's-9',
      runId: 'run-1',
      type: 'text',
      delta: 'hi',
    })
    expect(sessionChanges).toEqual(['s-9'])
    expect(deltas).toEqual(['s-9'])

    triggerDisconnect?.(new Error('socket closed'))
    expect(connected.isConnected()).toBe(false)
    await connected.dispose()
    expect(rtDisposed).toBe(false)
  })

  test('sweeps silent WebSocket clients on heartbeat timeout and suppresses webhooks when Herdr.app is frontmost', async () => {
    const dir = makeTempDir('vela-bridge-hb-')
    const core = trackCore(new FakeHerdrCore())
    core.terminals.set(
      't1',
      makeTerminalRecord('t1', {
        cwd: dir,
        status: { state: 'working', app: 'claude-code' },
        status_ms: 100,
        turn: 1,
      }),
    )
    await core.listen()

    let webhookHits = 0
    const bridge = trackBridge(
      await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        configOptions: { configPath: join(dir, 'mobile-bridge.json') },
        herdrOptions: { socketPath: core.socketPath, home: dir },
        userDataDir: dir,
        enableVelaDaemon: false,
        heartbeatIntervalMs: 30,
        heartbeatTimeoutMs: 75,
        fetchFn: (async () => {
          webhookHits += 1
          return new Response(JSON.stringify({ code: 200 }), { status: 200 })
        }) as typeof fetch,
        isHerdrFrontmost: async () => true,
        notificationEnv: {},
      }),
    )
    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3000,
      'hb bridge connected',
    )

    const client = await openWsClient(bridge)
    await client.request('bridge', {
      method: 'saveNotificationSettings',
      patch: {
        barkEnabled: true,
        barkUrl: 'https://bark.example.test/key-frontmost',
        notifyOnBlocked: true,
      },
    })

    // Trigger blocked while Herdr.app is frontmost -> webhook stays suppressed.
    const conn = core.latestConnection()
    conn.sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'status',
        terminal: 't1',
        data: {
          status: { state: 'blocked', app: 'claude-code', msg: 'Approve' },
          status_ms: 200,
        },
      },
    })
    await waitFor(
      () =>
        bridge.runtime.client
          .getSnapshot()
          .terminals.find((t) => t.address === 't1')?.status?.state ===
        'blocked',
      2000,
      't1 blocked',
    )
    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(webhookHits).toBe(0)

    // Client stops answering server pings -> swept automatically after heartbeatTimeoutMs.
    await waitFor(
      () =>
        client.textFrames.some((f) => f.type === 'ping') &&
        bridge.connectedClientCount() === 0,
      2000,
      'silent client swept on heartbeat timeout',
    )
  })

  test('parses >240-char HTTP-200 webhook rejections before truncating and hot-reloads rotated tokens without clobbering', async () => {
    const dir = makeTempDir('vela-bridge-rotate-')
    const configPath = join(dir, 'mobile-bridge.json')
    const core = trackCore(new FakeHerdrCore())
    core.terminals.set('t1', makeTerminalRecord('t1', { cwd: dir }))
    await core.listen()

    const longPadding = 'p'.repeat(320)
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('bark')) {
        return new Response(
          JSON.stringify({
            detail: longPadding,
            code: 400,
            message: 'invalid device key',
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          extra: longPadding,
          code: 19001,
          msg: 'signature verification failed',
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const bridge = trackBridge(
      await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        configOptions: { configPath },
        herdrOptions: { socketPath: core.socketPath, home: dir },
        userDataDir: dir,
        enableVelaDaemon: false,
        fetchFn: mockFetch,
        isHerdrFrontmost: async () => false,
        notificationEnv: {},
      }),
    )
    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3000,
      'rotate bridge connected',
    )

    const oldToken = bridge.config.token
    const client1 = await openWsClient(bridge, oldToken)
    await client1.request('bridge', {
      method: 'saveNotificationSettings',
      patch: {
        barkEnabled: true,
        barkUrl: 'https://bark.example.test/key-bad',
        larkEnabled: true,
        larkWebhookUrl: 'https://open.feishu.example.test/hook/bad',
      },
    })

    // Long (>300-char) HTTP-200 JSON rejections must NOT be silently treated as delivered.
    const testRes = await client1.request<BridgeTestNotificationResult>(
      'bridge',
      { method: 'testNotification', channel: 'all' },
    )
    expect(testRes.ok).toBe(true)
    if (testRes.ok) {
      expect(testRes.data.ok).toBe(false)
      expect(testRes.data.delivered).toEqual([])
      expect(testRes.data.errors.length).toBe(2)
      expect(
        testRes.data.errors.find((e) => e.channel === 'lark')?.message,
      ).toContain('signature verification failed')
      expect(
        testRes.data.errors.find((e) => e.channel === 'bark')?.message,
      ).toContain('invalid device key')
    }

    // Rotate token on disk while bridge is running.
    const rotated = rotateBridgeToken({ configPath })
    const newToken = rotated.config.token
    expect(newToken).not.toBe(oldToken)

    // Old token is immediately rejected; new token is immediately accepted without restarting bridge.
    const oldHealth = await fetch(`${bridge.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    })
    expect(oldHealth.status).toBe(401)
    await waitFor(
      () => bridge.connectedClientCount() === 0,
      2000,
      'stale token client disconnected after rotation',
    )

    const newHealth = await fetch(`${bridge.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${newToken}` },
    })
    expect(newHealth.status).toBe(200)

    // Saving notification settings after rotation must preserve the rotated token on disk.
    const client2 = await openWsClient(bridge, newToken)
    const saveAfterRotate = await client2.request<BridgeNotificationSettings>(
      'bridge',
      {
        method: 'saveNotificationSettings',
        patch: { barkEnabled: false, larkEnabled: false },
      },
    )
    expect(saveAfterRotate.ok).toBe(true)
    const onDisk = JSON.parse(readFileSync(configPath, 'utf8')) as {
      token: string
      notifications: BridgeNotificationSettings
    }
    expect(onDisk.token).toBe(newToken)
    expect(onDisk.notifications.barkEnabled).toBe(false)
  })

  test('standalone bridge subprocess resolves local workspace Git and file RPCs without module mocks', async () => {
    const dir = makeTempDir('vela-bridge-subprocess-')
    const repoDir = join(dir, 'repo')
    const configPath = join(dir, 'mobile-bridge.json')
    mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'README.md'), 'hello\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'dirty.txt'), 'line1\nline2\n', 'utf8')

    const token = 'b'.repeat(64)
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        serverId: 'subprocess-test',
        serverName: 'Subprocess Bridge',
        token,
      }),
      { mode: 0o600 },
    )

    const core = trackCore(new FakeHerdrCore())
    core.terminals.set(
      'local-1',
      makeTerminalRecord('local-1', { cwd: repoDir }),
    )
    await core.listen()

    const desktopDir = resolve(import.meta.dir, '..')
    const proc = spawn(
      process.execPath,
      [
        'run',
        '--cwd',
        desktopDir,
        'bridge',
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--no-vela-daemon',
        '--config',
        configPath,
      ],
      {
        env: { ...process.env, VELA_HERDR_SOCKET: core.socketPath },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      },
    )

    let stdout = ''
    let stderr = ''
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })

    const stopProc = async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return
      const exitPromise = new Promise<void>((resolveExit) => {
        proc.once('exit', () => resolveExit())
      })
      const signalTarget = (sig: NodeJS.Signals) => {
        try {
          if (process.platform !== 'win32' && proc.pid) {
            process.kill(-proc.pid, sig)
          } else {
            proc.kill(sig)
          }
        } catch {
          // Process already exited.
        }
      }
      signalTarget('SIGTERM')
      const killTimer = setTimeout(() => signalTarget('SIGKILL'), 2_000)
      killTimer.unref?.()
      try {
        await exitPromise
      } finally {
        clearTimeout(killTimer)
      }
    }

    try {
      const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
        const timeout = setTimeout(() => {
          rejectUrl(
            new Error(
              `Timed out starting standalone bridge subprocess.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
            ),
          )
        }, 15_000)
        proc.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
          const match = /listening on (http:\/\/[^\s]+)/.exec(stdout)
          if (match) {
            clearTimeout(timeout)
            resolveUrl(match[1]!)
          }
        })
        proc.once('exit', (code, signal) => {
          clearTimeout(timeout)
          rejectUrl(
            new Error(
              `Standalone bridge exited early (code=${code}, signal=${signal}).\nstdout:\n${stdout}\nstderr:\n${stderr}`,
            ),
          )
        })
      })

      const client = await openWsClient({ baseUrl }, token)
      await waitFor(
        () =>
          client.textFrames.some(
            (frame) =>
              frame.type === 'event' &&
              frame.event === 'snapshot' &&
              (frame.data as HerdrSnapshot).connection === 'connected' &&
              (frame.data as HerdrSnapshot).terminals.some(
                (t) => t.address === 'local-1',
              ),
          ),
        5_000,
        'subprocess bridge herdr snapshot connected',
      )

      const gitStatus = await client.request<WorkspaceGitStatus>('workspace', {
        method: 'gitStatus',
        target: { kind: 'herdr', address: 'local-1' },
      })
      expect(gitStatus.ok).toBe(true)
      if (gitStatus.ok) {
        expect(gitStatus.data.isRepo).toBe(true)
        expect(gitStatus.data.branch).toBe('main')
        expect(
          gitStatus.data.files.some(
            (f) =>
              f.path === 'dirty.txt' && f.status === '?' && f.additions === 2,
          ),
        ).toBe(true)
      }

      const listDir = await client.request<WorkspaceDirListing>('workspace', {
        method: 'listDir',
        target: { kind: 'herdr', address: 'local-1' },
        dir: '',
      })
      expect(listDir.ok).toBe(true)
      if (listDir.ok) {
        expect(listDir.data.entries.map((entry) => entry.name)).toEqual([
          'dirty.txt',
          'README.md',
        ])
      }

      const readFile = await client.request<WorkspaceFilePreview>('workspace', {
        method: 'readFile',
        target: { kind: 'herdr', address: 'local-1' },
        path: 'README.md',
      })
      expect(readFile.ok).toBe(true)
      if (readFile.ok) {
        expect(readFile.data.content).toBe('hello\n')
        expect(readFile.data.lineCount).toBe(1)
      }

      await client.close()
    } finally {
      await stopProc()
    }
  }, 15_000)
})
