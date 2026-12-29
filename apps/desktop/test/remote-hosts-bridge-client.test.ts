import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPairingUri } from '../src/bridge/pair-model.ts'
import { bootstrapBridgeProjectRuntime } from '../src/bridge/projects-bootstrap.ts'
import type { BridgeInfo } from '../src/bridge/protocol.ts'
import { type BridgeServer, createBridgeServer } from '../src/bridge/server.ts'
import {
  encodeResize,
  FRAME_AUTOMATIC_INPUT,
  FRAME_DATA,
  FRAME_RESIZE,
} from '../src/main/herdr/framing.ts'
import {
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import {
  createMobileBridgeController,
  type MobileBridgeController,
} from '../src/main/mobile-bridge/controller.ts'
import { ProjectRuntime } from '../src/main/projects/runtime.ts'
import {
  RemoteBridgeClientError,
  RemoteBridgeRpcError,
  RemoteHostBridgeClient,
} from '../src/main/remote-hosts/bridge-client.ts'
import {
  assertValidRemoteHostId,
  deriveRemoteHostId,
  isValidRemoteHostId,
  LOCAL_PROJECT_HOST_ID,
  REMOTE_HOST_ID_RE,
} from '../src/main/remote-hosts/types.ts'
import {
  assertAllowedRemoteBridgeBaseUrl,
  assertAllowedRemoteBridgeWebSocketUrl,
  formatSanitizedBridgeError,
  parsePairingUri,
  redactBridgeSecrets,
  sanitizeBridgeError,
  toBridgeWebSocketUrl,
} from '../src/main/remote-hosts/url-policy.ts'
import type { HerdrAttachEvent, HerdrSnapshot } from '../src/shared/herdr.ts'
import type { ProjectBridgeEvent } from '../src/shared/protocol/projects-wire-results.ts'
import type { WorkspaceDirListing } from '../src/shared/workspace-inspector.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const activeClients: RemoteHostBridgeClient[] = []
const activeBridges: BridgeServer[] = []
const activeControllers: MobileBridgeController[] = []
const activeProjectRuntimes: ProjectRuntime[] = []
const activeHerdrRuntimes: HerdrRuntime[] = []
const activeCores: FakeHerdrCore[] = []
const activeHttpServers: Server[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function trackClient(client: RemoteHostBridgeClient): RemoteHostBridgeClient {
  activeClients.push(client)
  return client
}

function trackBridge(bridge: BridgeServer): BridgeServer {
  activeBridges.push(bridge)
  return bridge
}

function trackCore(core: FakeHerdrCore): FakeHerdrCore {
  activeCores.push(core)
  return core
}

function initTempGitRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# Remote Projects Test\n', 'utf8')
}

async function startTempHttpServer(
  handler: Parameters<typeof createServer>[0],
): Promise<{ server: Server; port: number; baseUrl: string }> {
  const server = createServer(handler)
  activeHttpServers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  return { server, port, baseUrl: `http://127.0.0.1:${port}` }
}

afterEach(async () => {
  for (const client of activeClients.splice(0)) client.dispose()
  for (const controller of activeControllers.splice(0)) {
    await controller.dispose()
  }
  for (const bridge of activeBridges.splice(0)) await bridge.dispose()
  for (const pr of activeProjectRuntimes.splice(0)) await pr.dispose()
  for (const hr of activeHerdrRuntimes.splice(0)) hr.dispose()
  for (const core of activeCores.splice(0)) await core.close()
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

describe('Remote host IDs, fail-closed URL policy, pairing URI parsing, and secret redaction', () => {
  test('validates remote host IDs and derives collision-free IDs', () => {
    expect(LOCAL_PROJECT_HOST_ID).toBe('local')
    expect(REMOTE_HOST_ID_RE.test('mbp_1')).toBe(true)
    expect(isValidRemoteHostId('mbp_1')).toBe(true)
    expect(isValidRemoteHostId('a'.repeat(48))).toBe(true)
    expect(isValidRemoteHostId('local')).toBe(false)
    expect(isValidRemoteHostId('UpperCase')).toBe(false)
    expect(isValidRemoteHostId('-leading-dash')).toBe(false)
    expect(isValidRemoteHostId('a'.repeat(49))).toBe(false)
    expect(isValidRemoteHostId('bad/slash')).toBe(false)
    expect(() => assertValidRemoteHostId('local')).toThrow(TypeError)

    const id1 = deriveRemoteHostId('ABCDEF12-3456-7890-abcd-ef1234567890')
    expect(id1).toBe('abcdef123456')
    const id2 = deriveRemoteHostId('ABCDEF12-3456-7890-abcd-ef1234567890', [
      id1,
    ])
    expect(id2).toBe('abcdef123456-2')
    expect(deriveRemoteHostId('local')).toBe('remote')
  })

  test('enforces strict https / Tailscale CGNAT / loopback URL policy and rejects plaintext LAN/public/credentials/controls', () => {
    expect(
      assertAllowedRemoteBridgeBaseUrl(
        'https://mac-studio.tailnet.ts.net:8443/v1/ws',
      ),
    ).toBe('https://mac-studio.tailnet.ts.net:8443')
    expect(assertAllowedRemoteBridgeBaseUrl('http://100.64.0.1:4747/')).toBe(
      'http://100.64.0.1:4747',
    )
    expect(
      assertAllowedRemoteBridgeBaseUrl('http://100.127.255.254:4747'),
    ).toBe('http://100.127.255.254:4747')
    expect(
      assertAllowedRemoteBridgeBaseUrl('http://127.0.0.1:4747/v1/health'),
    ).toBe('http://127.0.0.1:4747')
    expect(assertAllowedRemoteBridgeBaseUrl('http://localhost:4747')).toBe(
      'http://localhost:4747',
    )
    expect(assertAllowedRemoteBridgeBaseUrl('http://[::1]:4747')).toBe(
      'http://[::1]:4747',
    )

    expect(
      toBridgeWebSocketUrl('https://mac.tailnet.ts.net:8443', { delta: true }),
    ).toBe('wss://mac.tailnet.ts.net:8443/v1/ws?delta=1')
    expect(toBridgeWebSocketUrl('http://100.75.47.115:4747')).toBe(
      'ws://100.75.47.115:4747/v1/ws?delta=1',
    )

    const disallowedBaseUrls = [
      'http://example.com:4747',
      'http://192.168.1.15:4747',
      'http://10.0.0.8:4747',
      'http://172.16.0.9:4747',
      'http://100.63.255.255:4747',
      'http://100.128.0.1:4747',
      'http://0.0.0.0:4747',
      'http://127.0.0.2:4747',
      'https://user:secretpass@mac.tailnet.ts.net:8443',
      'http://127.0.0.1:4747?token=secret123',
      'http://127.0.0.1:4747#frag',
      'http://127.0.0.1:4747\r\nX-Injected: 1',
      'https://evil.com\\@127.0.0.1:4747',
      'ftp://127.0.0.1:4747',
      'ws://example.com/v1/ws',
    ]
    for (const bad of disallowedBaseUrls) {
      expect(() => assertAllowedRemoteBridgeBaseUrl(bad), bad).toThrow(
        TypeError,
      )
    }

    const disallowedWsUrls = [
      'ws://example.com/v1/ws',
      'ws://192.168.1.5:4747/v1/ws',
      'ws://100.64.0.1:4747/v1/ws?token=leaked',
      'wss://user:pass@mac.tailnet.ts.net/v1/ws',
      'http://127.0.0.1:4747/v1/ws',
    ]
    for (const badWs of disallowedWsUrls) {
      expect(() => assertAllowedRemoteBridgeWebSocketUrl(badWs), badWs).toThrow(
        TypeError,
      )
    }
  })

  test('parses vela://pair URIs and redacts Bearer tokens, query tokens, and credentials from errors', () => {
    const rawSecret = 'super-secret-token-value-1234567890abcdef'
    const pairUri = buildPairingUri({
      baseUrl: 'https://studio.tailnet.ts.net:8443',
      token: rawSecret,
      name: 'Mac Studio',
    })
    expect(parsePairingUri(pairUri)).toEqual({
      baseUrl: 'https://studio.tailnet.ts.net:8443',
      token: rawSecret,
      name: 'Mac Studio',
    })

    // Rejects plaintext public URL embedded in pairing URI.
    expect(() =>
      parsePairingUri(
        `vela://pair?url=${encodeURIComponent('http://public.example.com:4747')}&token=${rawSecret}`,
      ),
    ).toThrow(TypeError)
    expect(() =>
      parsePairingUri('https://pair?url=https://a.ts.net&token=abc'),
    ).toThrow(TypeError)
    expect(() =>
      parsePairingUri('vela://other?url=https://a.ts.net&token=abc'),
    ).toThrow(TypeError)

    const messy = `Header Authorization: Bearer ${rawSecret} failed at vela://pair?url=https%3A%2F%2Fa.ts.net&token=${rawSecret} json={"token":"${rawSecret}"} user=https://alice:pw@host.ts.net`
    const redacted = redactBridgeSecrets(messy, [rawSecret])
    expect(redacted).not.toContain(rawSecret)
    expect(redacted).not.toContain('alice:pw')
    expect(redacted).toContain('Bearer [REDACTED]')
    expect(redacted).toContain('token=[REDACTED]')
    expect(redacted).toContain('"token":"[REDACTED]"')

    const err = sanitizeBridgeError(new Error(`boom ${rawSecret}`), [rawSecret])
    expect(err.message).not.toContain(rawSecret)
    expect(
      formatSanitizedBridgeError(`token=${rawSecret}`, [rawSecret]),
    ).not.toContain(rawSecret)
  })
})

describe('RemoteHostBridgeClient against real createBridgeServer', () => {
  test('exercises WS ?delta=1 snapshot+delta, projects/herdr/workspace RPC, live project events, and binary PTY round-trip', async () => {
    const dir = makeTempDir('vela-rp-bc-e2e-')
    const repoDir = join(dir, 'repo')
    execFileSync('mkdir', ['-p', repoDir])
    initTempGitRepo(repoDir)

    const core = trackCore(new FakeHerdrCore())
    core.terminals.set(
      't1',
      makeTerminalRecord('t1', {
        cwd: repoDir,
        argv: ['claude'],
        labels: { 'vela.project': 'alpha' },
        status: { state: 'working', app: 'claude-code' },
        status_ms: 100,
        turn: 1,
      }),
    )
    await core.listen()

    const bridge = trackBridge(
      await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        serverName: 'Remote Studio',
        configOptions: { configPath: join(dir, 'mobile-bridge.json') },
        herdrOptions: { socketPath: core.socketPath, home: dir },
        velaAgentDir: join(dir, '.vela'),
        enableProjects: true,
        enableProjectsSocket: false,
      }),
    )
    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3_000,
      'bridge connected to fake core',
    )

    const snapshots: HerdrSnapshot[] = []
    const projectEvents: ProjectBridgeEvent[] = []
    const attachEvents: Array<{ streamId: string; event: HerdrAttachEvent }> =
      []
    const ptyChunks: Array<{ streamId: string; text: string }> = []

    const client = trackClient(
      new RemoteHostBridgeClient({
        hostId: 'remote-studio',
        baseUrl: bridge.baseUrl,
        token: bridge.getToken(),
        heartbeatIntervalMs: 80,
        readTimeoutMs: 2_000,
      }),
    )
    client.on('snapshot', (snap) => snapshots.push(snap))
    client.on('project', (evt) => projectEvents.push(evt))
    client.on('attach', (evt) => attachEvents.push(evt))
    client.on('pty', ({ streamId, data }) =>
      ptyChunks.push({ streamId, text: new TextDecoder().decode(data) }),
    )

    await client.connect()
    await waitFor(
      () =>
        snapshots.length >= 1 && client.getSnapshot()?.terminals.length === 1,
      2_000,
      'initial snapshot received',
    )
    expect(client.getSnapshot()?.terminals[0]?.address).toBe('t1')

    // Trigger incremental `snapshot_delta` by updating t1's title on core.
    core.latestConnection().sendEvent({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        seq: ++core.seq,
        type: 'title',
        terminal: 't1',
        data: { title: 'Remote Delta Title' },
      },
    })
    await waitFor(
      () => client.getSnapshot()?.terminals[0]?.title === 'Remote Delta Title',
      2_000,
      'snapshot_delta applied to update t1 title',
    )
    expect(client.getSnapshot()?.terminals[0]?.title).toBe('Remote Delta Title')

    // Verify bridge, herdr, workspace, and projects RPC scopes.
    const info = await client.request<BridgeInfo>('bridge', {
      method: 'getBridgeInfo',
    })
    expect(info.serverId).toBe(bridge.config.serverId)
    expect(info.connectedClients).toBe(1)

    const listing = await client.request<WorkspaceDirListing>('workspace', {
      method: 'listDir',
      target: { kind: 'herdr', address: 't1' },
      path: '.',
    })
    expect(listing.entries.some((e) => e.name === 'README.md')).toBe(true)

    const created = await client.request<{ slug: string; name: string }>(
      'projects',
      {
        method: 'createProject',
        name: 'Alpha Project',
        slug: 'alpha',
        repos: [
          {
            id: 'repo-1',
            label: 'repo',
            path: repoDir,
            machine: null,
            defaultBranch: 'main',
          },
        ],
      },
    )
    expect(created.slug).toBe('alpha')

    const listed = await client.request<Array<{ slug: string }>>('projects', {
      method: 'listProjects',
    })
    expect(listed.map((p) => p.slug)).toEqual(['alpha'])

    await waitFor(
      () =>
        projectEvents.some(
          (evt) =>
            evt.type === 'project_created' && evt.project.slug === 'alpha',
        ),
      2_000,
      'live project_created event delivered',
    )

    // Verify binary PTY round-trip (0x01 out, 0x02 in, 0x03 auto-in) + attachControl resize.
    await client.request('herdr', {
      method: 'attach',
      streamId: 'pty-t1',
      opts: { terminal: 't1', cols: 80, rows: 24, resizeNotifications: true },
    })
    const conn = core.latestConnection()
    const streamChannel = [...conn.streams.keys()].find(
      (ch) => ch !== conn.eventChannel,
    )!

    conn.sendStreamData(streamChannel, 'remote-pty-banner\n')
    conn.sendRaw(encodeResize(streamChannel, 110, 32))
    await waitFor(
      () =>
        ptyChunks.some(
          (c) =>
            c.streamId === 'pty-t1' && c.text.includes('remote-pty-banner'),
        ) &&
        attachEvents.some(
          (e) =>
            e.streamId === 'pty-t1' &&
            e.event.type === 'resize' &&
            e.event.cols === 110 &&
            e.event.rows === 32,
        ),
      2_000,
      'binary PTY output and attach resize event received',
    )

    expect(client.sendPtyInput('pty-t1', 'pwd\r', false)).toBe(true)
    expect(client.sendPtyInput('pty-t1', 'y\r', true)).toBe(true)
    expect(
      client.sendAttachControl({
        type: 'resize',
        streamId: 'pty-t1',
        cols: 120,
        rows: 40,
      }),
    ).toBe(true)

    await waitFor(
      () =>
        conn.frames.some(
          (f) =>
            f.channel === streamChannel &&
            f.kind === FRAME_DATA &&
            new TextDecoder().decode(f.payload) === 'pwd\r',
        ) &&
        conn.frames.some(
          (f) =>
            f.channel === streamChannel &&
            f.kind === FRAME_AUTOMATIC_INPUT &&
            new TextDecoder().decode(f.payload) === 'y\r',
        ) &&
        conn.frames.some(
          (f) => f.channel === streamChannel && f.kind === FRAME_RESIZE,
        ),
      2_000,
      'binary PTY input, automatic input, and resize frames forwarded to core',
    )

    // Verify heartbeat ping/pong populates latencyMs.
    await waitFor(
      () => client.getStatus().latencyMs !== null,
      1_000,
      'heartbeat pong updates latencyMs',
    )
    expect(client.getStatus().latencyMs).toBeGreaterThanOrEqual(0)

    client.dispose()
    await waitFor(
      () => bridge.getClientCount() === 0,
      2_000,
      'disposed client disconnects cleanly from bridge',
    )
  })

  test('halts retries immediately on 401 Unauthorized and WS close 4001 token rotation, then recovers after updateToken', async () => {
    const dir = makeTempDir('vela-rp-bc-auth-')
    const core = trackCore(new FakeHerdrCore())
    await core.listen()

    const bridge = trackBridge(
      await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        configOptions: { configPath: join(dir, 'mobile-bridge.json') },
        herdrOptions: { socketPath: core.socketPath, home: dir },
        enableProjects: false,
      }),
    )

    const wrongToken = 'wrong-token-value-must-never-leak-into-errors-9999'
    const statusHistory: string[] = []
    const client = trackClient(
      new RemoteHostBridgeClient({
        baseUrl: bridge.baseUrl,
        token: wrongToken,
        autoReconnect: true,
        reconnectBaseDelayMs: 20,
        reconnectMaxDelayMs: 40,
      }),
    )
    client.on('status', (s) => statusHistory.push(s.state))

    let rejected: unknown
    try {
      await client.connect()
    } catch (error) {
      rejected = error
    }
    expect(rejected).toBeInstanceOf(RemoteBridgeClientError)
    expect((rejected as RemoteBridgeClientError).code).toBe('unauthorized')
    expect((rejected as Error).message).not.toContain(wrongToken)
    expect(client.getStatus().state).toBe('auth_required')

    // Confirm zero reconnect retries fire while auth_required.
    const countAfter401 = statusHistory.length
    await new Promise((r) => setTimeout(r, 120))
    expect(statusHistory.length).toBe(countAfter401)
    expect(client.getStatus().state).toBe('auth_required')

    // Recover by updating to the real token.
    await client.updateToken(bridge.getToken(), { reconnect: true })
    expect(client.isConnected()).toBe(true)
    expect(client.getStatus().state).toBe('connected')

    // Calling projects RPC when bridge has enableProjects:false records diagnostic projectsError.
    let projErr: unknown
    try {
      await client.request('projects', { method: 'listProjects' })
    } catch (error) {
      projErr = error
    }
    expect(projErr).toBeInstanceOf(RemoteBridgeRpcError)
    expect((projErr as RemoteBridgeRpcError).code).toBe('not_configured')
    expect(client.getStatus().projectsError).toContain(
      '.projects-controller.lock',
    )

    // Rotate token mid-session -> Bridge sends WS close 4001 -> halts retry in auth_required.
    const rotated = bridge.rotateToken()
    await waitFor(
      () => client.getStatus().state === 'auth_required',
      2_000,
      'WS close 4001 transitions to auth_required',
    )
    const countAfter4001 = statusHistory.length
    await new Promise((r) => setTimeout(r, 120))
    expect(statusHistory.length).toBe(countAfter4001)

    await client.updateToken(rotated.token, { reconnect: true })
    expect(client.isConnected()).toBe(true)
    const info = await client.request<BridgeInfo>('bridge', {
      method: 'getBridgeInfo',
    })
    expect(info.serverId).toBe(bridge.config.serverId)
  })

  test('rejects HTTP redirects on WS upgrade without leaking Bearer token to redirect target', async () => {
    const token = 'secret-redirect-probe-token-0123456789abcdef'
    let targetHits = 0
    const target = await startTempHttpServer((_req, res) => {
      targetHits += 1
      res.writeHead(200)
      res.end('nope')
    })
    const redirector = await startTempHttpServer((_req, res) => {
      res.writeHead(302, {
        Location: `${target.baseUrl}/v1/ws?token=${token}`,
      })
      res.end()
    })

    const client = trackClient(
      new RemoteHostBridgeClient({
        baseUrl: redirector.baseUrl,
        token,
        autoReconnect: true,
        reconnectBaseDelayMs: 20,
      }),
    )

    let caught: unknown
    try {
      await client.connect()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(RemoteBridgeClientError)
    expect((caught as RemoteBridgeClientError).code).toBe('redirect_disallowed')
    expect((caught as Error).message).not.toContain(token)
    expect(client.getStatus().state).toBe('error')

    await new Promise((r) => setTimeout(r, 100))
    expect(targetHits).toBe(0)
  })

  test('rejects pending RPCs on disconnect and automatically reconnects with bounded backoff when Bridge restarts', async () => {
    const dir = makeTempDir('vela-rp-bc-reconn-')
    const configPath = join(dir, 'mobile-bridge.json')
    const core = trackCore(new FakeHerdrCore())
    await core.listen()

    const bridge1 = trackBridge(
      await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        configOptions: { configPath },
        herdrOptions: { socketPath: core.socketPath, home: dir },
        enableProjects: false,
      }),
    )
    const savedPort = bridge1.port
    const token = bridge1.getToken()

    const client = trackClient(
      new RemoteHostBridgeClient({
        baseUrl: bridge1.baseUrl,
        token,
        autoReconnect: true,
        reconnectBaseDelayMs: 30,
        reconnectMaxDelayMs: 80,
        random: () => 0.5,
      }),
    )
    await client.connect()
    expect(client.isConnected()).toBe(true)

    // Shut down bridge1; client must transition to reconnecting and reject RPCs cleanly.
    await bridge1.dispose()
    await waitFor(
      () => client.getStatus().state === 'reconnecting',
      2_000,
      'client enters reconnecting state',
    )
    await expect(
      client.request('bridge', { method: 'getBridgeInfo' }),
    ).rejects.toMatchObject({ code: 'disconnected' })

    // Restart Bridge on the same port; client must recover automatically.
    const bridge2 = trackBridge(
      await createBridgeServer({
        host: '127.0.0.1',
        port: savedPort,
        configOptions: { configPath },
        herdrOptions: { socketPath: core.socketPath, home: dir },
        enableProjects: false,
      }),
    )
    await waitFor(
      () => client.isConnected() && client.getStatus().state === 'connected',
      3_000,
      'client auto-reconnected to restarted bridge',
    )
    const info = await client.request<BridgeInfo>('bridge', {
      method: 'getBridgeInfo',
    })
    expect(info.serverId).toBe(bridge2.config.serverId)
  })

  test('terminates stalled connections on readTimeoutMs and rejects in-flight RPCs cleanly', async () => {
    const { WebSocketServer } = await import('ws')
    const token = 'read-timeout-token-0123456789abcdef0123456789abcdef'
    const server = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    activeHttpServers.push(server)
    const wss = new WebSocketServer({ noServer: true })
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        // Silent blackhole peer: accepts WS upgrade, never answers pings or RPCs.
        ws.on('message', () => {})
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const port = (server.address() as AddressInfo).port

    const errors: Array<{ ctx: string; message: string }> = []
    const client = trackClient(
      new RemoteHostBridgeClient({
        baseUrl: `http://127.0.0.1:${port}`,
        token,
        autoReconnect: false,
        heartbeatIntervalMs: 40,
        readTimeoutMs: 120,
        onError: (ctx, err) => errors.push({ ctx, message: err.message }),
      }),
    )

    try {
      await client.connect()
      const rpcPromise = client.request('bridge', { method: 'getBridgeInfo' })
      await expect(rpcPromise).rejects.toMatchObject({
        code: 'disconnected',
      })
      await waitFor(
        () =>
          client.getStatus().state === 'disconnected' &&
          errors.some((e) => e.ctx === 'ws:read-timeout'),
        1_500,
        'read timeout terminates stalled socket',
      )
      expect(client.getStatus().error).toContain('read timeout after 120ms')
      expect(client.getStatus().error).not.toContain(token)
    } finally {
      for (const ws of wss.clients) ws.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  })

  test('terminates previously detached sockets immediately when dispose() follows disconnect() against a stalled peer', async () => {
    const token = 'stalled-dispose-token-0123456789abcdef0123456789abcdef'
    let peerEndedAt: number | null = null
    let peerSocket: import('node:stream').Duplex | null = null
    const server = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    activeHttpServers.push(server)
    server.on('upgrade', (req, socket) => {
      peerSocket = socket
      const key = req.headers['sec-websocket-key'] ?? ''
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      // Stalled peer: never replies to WebSocket close frames.
      socket.on('data', () => {})
      socket.on('end', () => {
        peerEndedAt = Date.now()
      })
      socket.on('close', () => {
        peerEndedAt ??= Date.now()
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const port = (server.address() as AddressInfo).port

    const client = trackClient(
      new RemoteHostBridgeClient({
        baseUrl: `http://127.0.0.1:${port}`,
        token,
        autoReconnect: false,
      }),
    )
    try {
      await client.connect()

      const startedAt = Date.now()
      client.disconnect()
      // Dispose immediately within the 250ms close grace window: must terminate the detached socket right away.
      client.dispose()

      await waitFor(
        () => peerEndedAt !== null,
        1_500,
        'detached stalled socket terminated on dispose()',
      )
      expect(peerEndedAt! - startedAt).toBeLessThan(150)
    } finally {
      peerSocket?.destroy()
    }
  })
})

describe('Embedded Desktop Bridge setBaseUrl / setRemoteApiBaseUrl synchronization', () => {
  test('projects-bootstrap suppresses loopback URLs and publishes/clears reachable non-loopback URLs; MobileBridgeController has zero loopback race window during Tailscale inspection', async () => {
    const dir = makeTempDir('vela-rp-baseurl-')
    const core = trackCore(new FakeHerdrCore())
    await core.listen()

    const herdrRuntime = createHerdrRuntime(
      { socketPath: core.socketPath, home: dir },
      { userDataDir: dir, velaAgentDir: join(dir, '.vela') },
    )
    activeHerdrRuntimes.push(herdrRuntime)

    const projectRuntime = new ProjectRuntime({
      herdr: {
        client: herdrRuntime.client,
        worktreeService: herdrRuntime.worktreeService,
        transcriptService: herdrRuntime.transcriptService,
        sleepService: herdrRuntime.sleepService,
        clientPresence: herdrRuntime.clientPresence,
        subscribeSnapshot: (listener) =>
          herdrRuntime.subscribeSnapshot(listener),
      },
      paths: { agentDir: join(dir, '.vela') },
      controllerOwner: 'test-embedded',
    })
    activeProjectRuntimes.push(projectRuntime)
    await projectRuntime.start()
    expect(projectRuntime.getRemoteApiBaseUrl()).toBeNull()

    // 1. Direct bootstrapBridgeProjectRuntime({ providedProjectRuntime }) suppresses loopback and syncs Tailnet/HTTPS URLs.
    const bootstrap = await bootstrapBridgeProjectRuntime({
      runtime: herdrRuntime,
      providedProjectRuntime: projectRuntime,
    })
    bootstrap.setBaseUrl('http://127.0.0.1:4747')
    expect(projectRuntime.getRemoteApiBaseUrl()).toBeNull()
    bootstrap.setBaseUrl('http://100.75.47.115:4747/')
    expect(projectRuntime.getRemoteApiBaseUrl()).toBe(
      'http://100.75.47.115:4747/v1/projects/rpc',
    )
    await bootstrap.dispose()
    expect(projectRuntime.getRemoteApiBaseUrl()).toBeNull()

    // Direct loopback createBridgeServer never leaks 127.0.0.1 into remoteApiBaseUrl.
    const directBridge = trackBridge(
      await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        runtime: herdrRuntime,
        projectRuntime,
        configOptions: { configPath: join(dir, 'direct-bridge.json') },
      }),
    )
    expect(projectRuntime.getRemoteApiBaseUrl()).toBeNull()
    await directBridge.dispose()

    // 2. MobileBridgeController never transiently publishes 127.0.0.1 while async Tailscale inspect is in flight.
    let tsConnected = false
    const observedDuringInspect: Array<string | null> = []
    const controller = createMobileBridgeController({
      runtime: herdrRuntime,
      projectRuntime,
      workspaceResolver: () => ({ getHerdrClient: () => herdrRuntime.client }),
      bridgeVersion: '0.17.0',
      userDataDir: dir,
      configOptions: { configPath: join(dir, 'controller-bridge.json') },
      port: 0,
      tailscale: {
        inspect: async () => {
          observedDuringInspect.push(projectRuntime.getRemoteApiBaseUrl())
          await new Promise((r) => setTimeout(r, 25))
          observedDuringInspect.push(projectRuntime.getRemoteApiBaseUrl())
          return tsConnected
            ? {
                status: 'connected',
                httpsUrl: 'https://studio.tailnet.ts.net:8443',
                httpsPort: 8443,
                canDisable: true,
              }
            : {
                status: 'not_configured',
                httpsUrl: null,
                httpsPort: 8443,
                canDisable: false,
              }
        },
        enable: async () => {
          tsConnected = true
          return {
            status: 'connected',
            httpsUrl: 'https://studio.tailnet.ts.net:8443',
            httpsPort: 8443,
            canDisable: true,
          }
        },
        disable: async () => {
          tsConnected = false
          return {
            status: 'not_configured',
            httpsUrl: null,
            httpsPort: 8443,
            canDisable: false,
          }
        },
      },
    })
    activeControllers.push(controller)

    await controller.setEnabled(true)
    expect(projectRuntime.getRemoteApiBaseUrl()).toBeNull()
    expect(observedDuringInspect.every((v) => v === null)).toBe(true)

    // Enabling Tailscale Serve immediately promotes remoteApiBaseUrl to the private HTTPS endpoint.
    await controller.enableTailscale()
    expect(projectRuntime.getRemoteApiBaseUrl()).toBe(
      'https://studio.tailnet.ts.net:8443/v1/projects/rpc',
    )

    // Disabling Tailscale Serve clears remoteApiBaseUrl.
    await controller.disableTailscale()
    expect(projectRuntime.getRemoteApiBaseUrl()).toBeNull()

    // Re-enabling Tailscale Serve then disabling Bridge clears remoteApiBaseUrl on stop.
    await controller.enableTailscale()
    expect(projectRuntime.getRemoteApiBaseUrl()).toBe(
      'https://studio.tailnet.ts.net:8443/v1/projects/rpc',
    )
    await controller.setEnabled(false)
    expect(projectRuntime.getRemoteApiBaseUrl()).toBeNull()

    // Starting Bridge while Tailscale Serve is already active immediately syncs HTTPS URL.
    await controller.setEnabled(true)
    expect(projectRuntime.getRemoteApiBaseUrl()).toBe(
      'https://studio.tailnet.ts.net:8443/v1/projects/rpc',
    )
    await controller.dispose()
    expect(projectRuntime.getRemoteApiBaseUrl()).toBeNull()
  })
})
