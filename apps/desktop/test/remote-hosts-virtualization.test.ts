import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { WebSocketServer } from 'ws'
import type { BridgeInfo } from '../src/bridge/protocol.ts'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../src/bridge/server.ts'
import {
  FRAME_AUTOMATIC_INPUT,
  FRAME_DATA,
  FRAME_RESIZE,
} from '../src/main/herdr/framing.ts'
import type { HerdrIpcSender } from '../src/main/herdr/ipc-dispatch.ts'
import {
  openTerminalInHerdr,
  validateHerdrAddress,
} from '../src/main/herdr/open-herdr.ts'
import {
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import {
  createRemoteHerdrProxy,
  type RemoteHerdrProxy,
} from '../src/main/remote-hosts/herdr-proxy.ts'
import {
  createRemoteHostRegistry,
  type RemoteHostRegistry,
} from '../src/main/remote-hosts/registry.ts'
import {
  applyHerdrResponseRewrite,
  overlayRemoteProjectSnapshot,
} from '../src/main/remote-hosts/snapshot-overlay.ts'
import { resolveUsageDbPath, UsageStore } from '../src/main/usage/store.ts'
import { buildHerdrSidebarModel } from '../src/renderer/herdr/herdr-sidebar-model.ts'
import type {
  HerdrAttachEvent,
  HerdrAttachInfo,
  HerdrLivePreview,
  HerdrReplySuggestionsState,
  HerdrSnapshot,
  HerdrStepSummaryUpdate,
  HerdrTerminal,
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

const activeProxies: RemoteHerdrProxy[] = []
const activeRegistries: RemoteHostRegistry[] = []
const activeBridges: BridgeServerHandle[] = []
const activeHerdrRuntimes: HerdrRuntime[] = []
const activeCores: FakeHerdrCore[] = []
const activeWsServers: Array<{ server: Server; wss: WebSocketServer }> = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function initTempGitRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# Remote Workspace Repo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# Modified Remote Repo\n', 'utf8')
}

function makeMockSender(id: number): {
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

function makeBaseSnapshot(
  terminals: HerdrTerminal[],
  extra?: Partial<HerdrSnapshot>,
): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/fake.sock',
    version: '0.1.23',
    coreName: 'hc',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
    ...extra,
  }
}

afterEach(async () => {
  for (const proxy of activeProxies.splice(0)) proxy.dispose()
  for (const reg of activeRegistries.splice(0)) reg.dispose()
  for (const bridge of activeBridges.splice(0)) await bridge.dispose()
  for (const hr of activeHerdrRuntimes.splice(0)) hr.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  for (const entry of activeWsServers.splice(0)) {
    for (const sock of entry.wss.clients) sock.terminate()
    await new Promise<void>((resolve) => entry.wss.close(() => resolve()))
    await new Promise<void>((resolve) => {
      entry.server.close(() => resolve())
      entry.server.closeAllConnections?.()
    })
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Snapshot overlay, AGENTS non-pollution, and openTerminalInHerdr fail-closed guardrail', () => {
  test('overlays ONLY vela.project remote terminals + 9 keyed maps without mutating local snapshot or polluting AGENTS sidebar', () => {
    const localTerm = makeTerminalRecord('t-local', {
      title: 'Local Agent',
    }) as unknown as HerdrTerminal
    localTerm.machine = null
    localTerm.engine = 'claude'
    localTerm.identity = 'id-local'
    localTerm.template = null
    localTerm.first_message = null

    const localSnap = makeBaseSnapshot([localTerm], {
      sessionTitles: { 't-local': 'Local Session' },
      queues: { 't-local': { items: [], paused: false } },
    })
    const localBefore = structuredClone(localSnap)

    const remoteProj = makeTerminalRecord('t-proj', {
      title: 'Project Worker',
      parent: 't-main',
      labels: { 'vela.project': 'demo', 'vela.role': 'thread' },
    }) as unknown as HerdrTerminal
    remoteProj.machine = null
    remoteProj.engine = 'codex'
    remoteProj.identity = 'id-proj'
    remoteProj.template = null
    remoteProj.first_message = null

    const remotePlain = makeTerminalRecord('t-plain', {
      title: 'Ordinary Remote Agent',
      labels: {},
    }) as unknown as HerdrTerminal
    remotePlain.machine = null
    remotePlain.engine = 'claude'
    remotePlain.identity = 'id-plain'
    remotePlain.template = null
    remotePlain.first_message = null

    const remoteSnap = makeBaseSnapshot([remoteProj, remotePlain], {
      sessionTitles: {
        't-proj': 'Proj Title',
        't-plain': 'Plain Title',
      },
      sleeping: {
        't-proj': {
          agent: 'codex',
          sessionId: 's1',
          sleptAtMs: 1,
          resting: true,
        },
        't-plain': {
          agent: 'claude',
          sessionId: 's2',
          sleptAtMs: 2,
          resting: true,
        },
      },
      disconnected: {
        't-proj': { agent: 'codex', reason: 'exit' },
        't-plain': { agent: 'claude', reason: 'exit' },
      },
      snoozed: {
        't-proj': {
          terminal: 't-proj',
          resumeAtMs: 100,
          snoozedAtMs: 50,
          reason: 'manual',
          auto: false,
        },
        't-plain': {
          terminal: 't-plain',
          resumeAtMs: 200,
          snoozedAtMs: 60,
          reason: 'manual',
          auto: false,
        },
      },
      ongoing: {
        't-proj': { blocksAutoSleep: true },
        't-plain': { blocksAutoSleep: true },
      },
      queues: {
        't-proj': { items: [], paused: true, pausedReason: 'blocked' },
        't-plain': { items: [], paused: false },
      },
      activeSubagents: {
        't-proj': { count: 1, entries: [], checkedAtMs: 10 },
        't-plain': { count: 2, entries: [], checkedAtMs: 20 },
      },
      transportRetries: {
        't-proj': {
          attempt: 1,
          maxAttempts: 3,
          nextRetryAtMs: 50,
          error: 'net',
          exhausted: false,
        },
        't-plain': {
          attempt: 1,
          maxAttempts: 3,
          nextRetryAtMs: 60,
          error: 'net',
          exhausted: false,
        },
      },
      scheduledSends: {
        't-proj': {
          terminal: 't-proj',
          text: 'ping',
          sendAt: 500,
          createdAt: 100,
        },
        't-plain': {
          terminal: 't-plain',
          text: 'ignored',
          sendAt: 600,
          createdAt: 100,
        },
      },
    })

    const merged = overlayRemoteProjectSnapshot(localSnap, [
      { hostId: 'macb', snapshot: remoteSnap },
    ])

    // Local snapshot MUST NOT be mutated.
    expect(localSnap).toEqual(localBefore)

    // Overlaid terminals contain local + ONLY remote `vela.project` terminal.
    expect(merged.terminals.map((t) => t.address)).toEqual([
      't-local',
      'bridge:macb:t-proj',
    ])
    expect(merged.terminals[1]!.parent).toBe('bridge:macb:t-main')

    // All 9 auxiliary maps contain `bridge:macb:t-proj` and EXCLUDE `t-plain`.
    expect(merged.sessionTitles['bridge:macb:t-proj']).toBe('Proj Title')
    expect(merged.sessionTitles['bridge:macb:t-plain']).toBeUndefined()
    expect(merged.sessionTitles['t-plain']).toBeUndefined()

    expect(merged.sleeping?.['bridge:macb:t-proj']?.sessionId).toBe('s1')
    expect(merged.sleeping?.['bridge:macb:t-plain']).toBeUndefined()
    expect(merged.disconnected?.['bridge:macb:t-proj']?.agent).toBe('codex')
    expect(merged.disconnected?.['bridge:macb:t-plain']).toBeUndefined()
    expect(merged.snoozed?.['bridge:macb:t-proj']?.terminal).toBe(
      'bridge:macb:t-proj',
    )
    expect(merged.snoozed?.['bridge:macb:t-plain']).toBeUndefined()
    expect(merged.ongoing?.['bridge:macb:t-proj']?.blocksAutoSleep).toBe(true)
    expect(merged.ongoing?.['bridge:macb:t-plain']).toBeUndefined()
    expect(merged.queues?.['bridge:macb:t-proj']?.paused).toBe(true)
    expect(merged.queues?.['bridge:macb:t-plain']).toBeUndefined()
    expect(merged.activeSubagents?.['bridge:macb:t-proj']?.count).toBe(1)
    expect(merged.activeSubagents?.['bridge:macb:t-plain']).toBeUndefined()
    expect(merged.transportRetries?.['bridge:macb:t-proj']?.attempt).toBe(1)
    expect(merged.transportRetries?.['bridge:macb:t-plain']).toBeUndefined()
    expect(merged.scheduledSends?.['bridge:macb:t-proj']?.terminal).toBe(
      'bridge:macb:t-proj',
    )
    expect(merged.scheduledSends?.['bridge:macb:t-plain']).toBeUndefined()

    // AGENTS sidebar projection excludes ALL `vela.project` terminals (including `bridge:*`).
    const sidebar = buildHerdrSidebarModel(merged)
    const allSidebarAddrs = [
      ...sidebar.other.map((i) => i.terminal.address),
      ...sidebar.machines.flatMap((m) =>
        m.spaces.flatMap((s) =>
          [...s.items, ...s.terminals].map((i) => i.terminal.address),
        ),
      ),
    ]
    expect(allSidebarAddrs).toContain('t-local')
    expect(allSidebarAddrs.some((a) => a.startsWith('bridge:'))).toBe(false)
  })

  test('validateHerdrAddress permits bridge:* while openTerminalInHerdr fails closed without executing herdr-app', async () => {
    expect(validateHerdrAddress('bridge:macb:linux2/t1')).toBe(
      'bridge:macb:linux2/t1',
    )
    let executed = false
    await expect(
      openTerminalInHerdr('bridge:macb:t1', {
        binaryPath: '/usr/bin/true',
        execFileFn: (_file, _args, _opts, cb) => {
          executed = true
          cb(null, '', '')
        },
      }),
    ).rejects.toThrow(/remote host bridge terminal/i)
    expect(executed).toBe(false)
  })
})

describe('Live bridge:<hostId>: Herdr RPC, Binary PTY Attach Proxy, Workspace Inspector, and Leak-Free Teardown', () => {
  test('proxies Herdr RPCs, special shapes, Workspace Inspector target, and multi-sender binary PTY over real BridgeServerHandle with leaks=0', async () => {
    const repoDir = makeTempDir('vela-rp-repo-')
    initTempGitRepo(repoDir)

    const remoteCore = new FakeHerdrCore({
      attachEarlyPaint: 'EARLY-PAINT:',
    })
    activeCores.push(remoteCore)
    remoteCore.terminals.set(
      't-proj',
      makeTerminalRecord('t-proj', {
        cwd: repoDir,
        title: 'Remote Project Main',
        argv: ['claude'],
        labels: { 'vela.project': 'demo', 'vela.role': 'main' },
      }),
    )
    remoteCore.terminals.set(
      't-ordinary',
      makeTerminalRecord('t-ordinary', {
        cwd: repoDir,
        title: 'Ordinary Remote Terminal',
        argv: ['claude'],
      }),
    )
    await remoteCore.listen()

    const remoteAgentDir = makeTempDir('vela-rp-rem-agent-')
    const remoteUserDataDir = makeTempDir('vela-rp-rem-ud-')
    const remoteRuntime = createHerdrRuntime(
      { socketPath: remoteCore.socketPath },
      { velaAgentDir: remoteAgentDir, userDataDir: remoteUserDataDir },
    )
    activeHerdrRuntimes.push(remoteRuntime)
    await waitFor(
      () => remoteRuntime.client.getSnapshot().connection === 'connected',
    )

    const bridge = await createBridgeServer({
      runtime: remoteRuntime,
      workspaceResolver: () => ({ getHerdrClient: () => remoteRuntime.client }),
      userDataDir: remoteUserDataDir,
      velaAgentDir: remoteAgentDir,
      config: {
        schemaVersion: 1,
        serverId: 'srv-virt-macb-1234',
        serverName: 'Mac Virt B',
        token: 'tok_virt_secret_123456',
        enabled: true,
      },
      host: '127.0.0.1',
      port: 0,
      bridgeVersion: '0.17.0-test',
      heartbeatIntervalMs: 0,
      getBridgeInfo: (): BridgeInfo => ({
        bridgeVersion: '0.17.0-test',
        serverId: 'srv-virt-macb-1234',
        serverName: 'Mac Virt B',
        coreVersion: remoteRuntime.client.getSnapshot().version,
        coreName: remoteRuntime.client.getSnapshot().coreName,
        connection: remoteRuntime.client.getSnapshot().connection,
        connectedClients: 1,
        endpoint: null,
        endpointVia: null,
        pairingUri: null,
      }),
    })
    activeBridges.push(bridge)

    const localUserDataDir = makeTempDir('vela-rp-local-ud-')
    const registry = createRemoteHostRegistry({
      userDataDir: localUserDataDir,
      allowPrivateFileFallback: true,
    })
    activeRegistries.push(registry)
    await registry.upsertHost({
      id: 'macb',
      name: 'Mac Virt B',
      baseUrl: bridge.baseUrl,
      serverId: bridge.config.serverId,
      token: bridge.config.token,
      source: 'pair_uri',
    })
    const client = await registry.connectHost('macb')
    await waitFor(() => (client.getSnapshot()?.terminals.length ?? 0) >= 2)

    const proxy = createRemoteHerdrProxy({ registry })
    activeProxies.push(proxy)

    let overlayChanges = 0
    proxy.subscribeOverlayChanged(() => {
      overlayChanges++
    })

    const localDispatches: unknown[] = []
    const localTerm = makeTerminalRecord('t-local', {
      title: 'Local',
    }) as unknown as HerdrTerminal
    localTerm.machine = null
    localTerm.engine = null
    localTerm.identity = 'id-loc'
    localTerm.template = null
    localTerm.first_message = null
    const localSnapshot = makeBaseSnapshot([localTerm])
    const dispatchLocal = async (req: unknown) => {
      localDispatches.push(req)
      if (
        typeof req === 'object' &&
        req !== null &&
        (req as { method?: string }).method === 'getSnapshot'
      ) {
        return localSnapshot
      }
      return { local: true, req }
    }

    const sender1 = makeMockSender(101)
    const sender2 = makeMockSender(102)

    // 1. getSnapshot overlay merges ONLY `vela.project` terminal.
    const overlaid = (await proxy.interceptHerdrRequest(
      sender1.sender,
      { method: 'getSnapshot' },
      dispatchLocal,
    )) as HerdrSnapshot
    expect(overlaid.terminals.map((t) => t.address)).toEqual([
      't-local',
      'bridge:macb:t-proj',
    ])

    // 2. Top-level terminal RPCs strip prefix on request and re-prefix response.
    const fetched = (await proxy.interceptHerdrRequest(
      sender1.sender,
      { method: 'get', terminal: 'bridge:macb:t-proj' },
      dispatchLocal,
    )) as HerdrTerminal
    expect(fetched.address).toBe('bridge:macb:t-proj')

    const sendRes = (await proxy.interceptHerdrRequest(
      sender1.sender,
      { method: 'send', terminal: 'bridge:macb:t-proj', text: 'hello remote' },
      dispatchLocal,
    )) as { turn: number }
    expect(typeof sendRes.turn).toBe('number')
    expect(
      remoteCore.calls.some(
        (r) =>
          r.method === 'terminal.send' &&
          r.params?.terminal === 't-proj' &&
          r.params?.text === 'hello remote',
      ),
    ).toBe(true)

    // 3. Special shapes: openInHerdr fail-closed, setActiveTerminal, setDraftTerminals, getSubagentTranscript.
    await expect(
      proxy.interceptHerdrRequest(
        sender1.sender,
        { method: 'openInHerdr', terminal: 'bridge:macb:t-proj' },
        dispatchLocal,
      ),
    ).rejects.toThrow(/remote host bridge terminal/i)

    localDispatches.length = 0
    await proxy.interceptHerdrRequest(
      sender1.sender,
      { method: 'setActiveTerminal', terminal: 'bridge:macb:t-proj' },
      dispatchLocal,
    )
    expect(localDispatches).toEqual([
      { method: 'setActiveTerminal', terminal: null },
    ])
    expect(remoteRuntime.clientPresence.activeTerminals()).toContain('t-proj')

    // Switching back to local clears remote active terminal.
    localDispatches.length = 0
    await proxy.interceptHerdrRequest(
      sender1.sender,
      { method: 'setActiveTerminal', terminal: 't-local' },
      dispatchLocal,
    )
    expect(localDispatches).toEqual([
      { method: 'setActiveTerminal', terminal: 't-local' },
    ])
    await waitFor(
      () => !remoteRuntime.clientPresence.activeTerminals().includes('t-proj'),
    )

    // setDraftTerminals partitions local vs remote hosts and unions across senders.
    localDispatches.length = 0
    await proxy.interceptHerdrRequest(
      sender1.sender,
      {
        method: 'setDraftTerminals',
        terminals: ['t-local', 'bridge:macb:t-proj'],
      },
      dispatchLocal,
    )
    expect(localDispatches).toEqual([
      { method: 'setDraftTerminals', terminals: ['t-local'] },
    ])
    expect(remoteRuntime.clientPresence.hasGuiDraft('t-proj')).toBe(true)

    // Sender 2 clearing its own drafts must NOT clobber Sender 1's remote draft.
    await proxy.interceptHerdrRequest(
      sender2.sender,
      { method: 'setDraftTerminals', terminals: [] },
      dispatchLocal,
    )
    expect(remoteRuntime.clientPresence.hasGuiDraft('t-proj')).toBe(true)

    // Clearing Sender 1's drafts clears remote host cleanly.
    await proxy.interceptHerdrRequest(
      sender1.sender,
      { method: 'setDraftTerminals', terminals: [] },
      dispatchLocal,
    )
    expect(remoteRuntime.clientPresence.hasGuiDraft('t-proj')).toBe(false)

    // Nested `input.terminal` (`getSubagentTranscript`) strips prefix and forwards cleanly.
    const subagentRes = (await proxy.interceptHerdrRequest(
      sender1.sender,
      {
        method: 'getSubagentTranscript',
        input: { terminal: 'bridge:macb:t-proj', toolUseId: 'toolu_abc123' },
      },
      dispatchLocal,
    )) as { status: string; toolUseId: string }
    expect(subagentRes.toolUseId).toBe('toolu_abc123')
    expect(['missing', 'unsupported', 'ready', 'error']).toContain(
      subagentRes.status,
    )

    // 4. Transcript watch returns re-prefixed terminal address.
    const transcriptState = (await proxy.interceptHerdrRequest(
      sender1.sender,
      { method: 'getTranscript', terminal: 'bridge:macb:t-proj', watch: true },
      dispatchLocal,
    )) as HerdrTranscriptState
    expect(transcriptState.terminal).toBe('bridge:macb:t-proj')

    // 5. Workspace Inspector interception via `request.target` (`kind: 'herdr'`).
    const localWsCalls: unknown[] = []
    const dispatchLocalWs = async (req: unknown) => {
      localWsCalls.push(req)
      return { localWs: true }
    }
    const dirListing = (await proxy.interceptWorkspaceRequest(
      {
        method: 'listDir',
        target: { kind: 'herdr', address: 'bridge:macb:t-proj' },
      },
      dispatchLocalWs,
    )) as WorkspaceDirListing
    expect(localWsCalls).toHaveLength(0)
    expect(dirListing.entries.some((e) => e.name === 'README.md')).toBe(true)

    const gitStatus = (await proxy.interceptWorkspaceRequest(
      {
        method: 'gitStatus',
        target: { kind: 'herdr', address: 'bridge:macb:t-proj' },
      },
      dispatchLocalWs,
    )) as WorkspaceGitStatus
    expect(gitStatus.isRepo).toBe(true)
    expect(gitStatus.files.some((f) => f.path === 'README.md')).toBe(true)

    const filePreview = (await proxy.interceptWorkspaceRequest(
      {
        method: 'readFile',
        target: { kind: 'herdr', address: 'bridge:macb:t-proj' },
        path: 'README.md',
      },
      dispatchLocalWs,
    )) as WorkspaceFilePreview
    expect(filePreview.content).toContain('# Modified Remote Repo')

    // Local workspace target still falls through to local dispatcher.
    const localWsRes = await proxy.interceptWorkspaceRequest(
      {
        method: 'listDir',
        target: { kind: 'herdr', address: 't-local' },
      },
      dispatchLocalWs,
    )
    expect(localWsRes).toEqual({ localWs: true })
    expect(localWsCalls).toHaveLength(1)

    // 6. Multi-sender binary PTY attach over HERDR_ATTACH_CONTROL (same local `hs-1` on two windows!).
    const attach1 = (await proxy.interceptHerdrRequest(
      sender1.sender,
      {
        method: 'attach',
        streamId: 'hs-1',
        opts: { terminal: 'bridge:macb:t-proj', cols: 80, rows: 24 },
      },
      dispatchLocal,
    )) as HerdrAttachInfo
    const attach2 = (await proxy.interceptHerdrRequest(
      sender2.sender,
      {
        method: 'attach',
        streamId: 'hs-1',
        opts: { terminal: 'bridge:macb:t-proj', cols: 80, rows: 24 },
      },
      dispatchLocal,
    )) as HerdrAttachInfo
    expect(attach1.streamId).toBe('hs-1')
    expect(attach1.terminal.address).toBe('bridge:macb:t-proj')
    expect(attach2.streamId).toBe('hs-1')
    expect(attach2.terminal.address).toBe('bridge:macb:t-proj')
    expect(proxy.attachRegistry.activeCount).toBe(2)

    // Early paint frames queued before `attach` resolved are delivered cleanly.
    await waitFor(() =>
      sender1.events.some(
        (e) =>
          e.event.type === 'data' &&
          new TextDecoder().decode(e.event.data).includes('EARLY-PAINT:'),
      ),
    )

    const conn = remoteCore.latestConnection()
    const streamChannels = [...conn.streams.entries()]
      .filter(([, s]) => s.terminal === 't-proj')
      .map(([ch]) => ch)
    expect(streamChannels.length).toBeGreaterThanOrEqual(2)
    const ch1 = streamChannels[0]!
    const ch2 = streamChannels[1]!

    // Binary write (regular + automatic) and resize arrive over HERDR_ATTACH_CONTROL.
    expect(
      proxy.handleAttachControl(sender1.sender.id, {
        type: 'write',
        streamId: 'hs-1',
        data: new TextEncoder().encode('echo hi\n'),
        automatic: false,
      }),
    ).toBe(true)
    expect(
      proxy.handleAttachControl(sender1.sender.id, {
        type: 'write',
        streamId: 'hs-1',
        data: new TextEncoder().encode('y'),
        automatic: true,
      }),
    ).toBe(true)
    expect(
      proxy.handleAttachControl(sender1.sender.id, {
        type: 'resize',
        streamId: 'hs-1',
        cols: 120,
        rows: 40,
      }),
    ).toBe(true)
    // Unowned streamId returns false so local HerdrAttachRegistry handles it.
    expect(
      proxy.handleAttachControl(sender1.sender.id, {
        type: 'resize',
        streamId: 'hs-local-only',
        cols: 80,
        rows: 24,
      }),
    ).toBe(false)

    await waitFor(
      () =>
        remoteCore.acceptedViewerInput.some(
          (i) =>
            i.channel === ch1 &&
            i.kind === FRAME_DATA &&
            new TextDecoder().decode(i.payload) === 'echo hi\n',
        ) &&
        remoteCore.acceptedViewerInput.some(
          (i) =>
            i.channel === ch1 &&
            i.kind === FRAME_AUTOMATIC_INPUT &&
            new TextDecoder().decode(i.payload) === 'y',
        ) &&
        remoteCore.frames.some(
          (f) => f.channel === ch1 && f.kind === FRAME_RESIZE,
        ),
    )

    // Remote binary PTY output delivers ONCE to the exact owning sender (no duplicate from pty+attach).
    conn.sendStreamData(ch1, 'OUT-1')
    conn.sendStreamData(ch2, 'OUT-2')
    await waitFor(() =>
      sender1.events.some(
        (e) =>
          e.event.type === 'data' &&
          new TextDecoder().decode(e.event.data).includes('OUT-1'),
      ),
    )
    await waitFor(() =>
      sender2.events.some(
        (e) =>
          e.event.type === 'data' &&
          new TextDecoder().decode(e.event.data).includes('OUT-2'),
      ),
    )
    const s1Out1Count = sender1.events.filter(
      (e) =>
        e.event.type === 'data' &&
        new TextDecoder().decode(e.event.data).includes('OUT-1'),
    ).length
    expect(s1Out1Count).toBe(1)
    expect(
      sender1.events.some(
        (e) =>
          e.event.type === 'data' &&
          new TextDecoder().decode(e.event.data).includes('OUT-2'),
      ),
    ).toBe(false)

    // 7. Leak-free teardown: sender 1 closes -> only sender 1 detaches; bridge WS disconnects -> sender 2 receives closed & activeCount === 0.
    proxy.closeSender(sender1.sender.id)
    expect(proxy.attachRegistry.activeCount).toBe(1)
    expect(proxy.attachRegistry.hasStream(sender1.sender.id, 'hs-1')).toBe(
      false,
    )
    expect(proxy.attachRegistry.hasStream(sender2.sender.id, 'hs-1')).toBe(true)

    const overlayBeforeDisconnect = overlayChanges
    await bridge.dispose()
    await waitFor(() => proxy.attachRegistry.activeCount === 0)
    await waitFor(() =>
      sender2.events.some(
        (e) => e.streamId === 'hs-1' && e.event.type === 'closed',
      ),
    )
    expect(overlayChanges).toBeGreaterThan(overlayBeforeDisconnect)

    // Disconnected host's terminals drop cleanly from overlaySnapshot.
    const afterDisconnectSnap = proxy.overlaySnapshot(localSnapshot)
    expect(afterDisconnectSnap.terminals.map((t) => t.address)).toEqual([
      't-local',
    ])
  })

  test('re-prefixes incoming remote transcript, livePreview, replySuggestions, and stepSummary events over live WebSocket', async () => {
    const server = createServer()
    const wss = new WebSocketServer({ server })
    activeWsServers.push({ server, wss })

    wss.on('connection', (ws) => {
      ws.send(
        JSON.stringify({
          type: 'event',
          event: 'transcript',
          data: {
            terminal: 'linux2/t7',
            binding: { kind: 'unbound', engine: 'claude', reason: 'test' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          } satisfies HerdrTranscriptState,
        }),
      )
      ws.send(
        JSON.stringify({
          type: 'event',
          event: 'livePreview',
          data: {
            terminal: 'linux2/t7',
            engine: 'claude',
            text: 'Streaming chunk',
            phase: 'streaming',
            baseTotalLines: 1,
            baseLastMessageId: null,
            turn: 1,
            updatedAt: 100,
          } satisfies HerdrLivePreview,
        }),
      )
      ws.send(
        JSON.stringify({
          type: 'event',
          event: 'replySuggestions',
          data: {
            terminal: 'linux2/t7',
            turnHash: 'h1',
            chips: ['Ship it'],
            pending: false,
          } satisfies HerdrReplySuggestionsState,
        }),
      )
      ws.send(
        JSON.stringify({
          type: 'event',
          event: 'stepSummary',
          data: {
            terminal: 'linux2/t7',
            segmentKey: 'seg-1',
            summary: { en: 'Ran tests', 'zh-Hans': '运行测试' },
          } satisfies HerdrStepSummaryUpdate,
        }),
      )
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const port = (server.address() as AddressInfo).port

    const userDataDir = makeTempDir('vela-rp-ev-ud-')
    const registry = createRemoteHostRegistry({
      userDataDir,
      allowPrivateFileFallback: true,
    })
    activeRegistries.push(registry)
    await registry.upsertHost({
      id: 'macb',
      name: 'Mac B',
      baseUrl: `http://127.0.0.1:${port}`,
      serverId: 'srv-ev-001',
      token: 'tok_ev_secret_1234',
      source: 'pair_uri',
    })

    const proxy = createRemoteHerdrProxy({ registry })
    activeProxies.push(proxy)

    const transcripts: HerdrTranscriptState[] = []
    const previews: HerdrLivePreview[] = []
    const suggestions: HerdrReplySuggestionsState[] = []
    const summaries: HerdrStepSummaryUpdate[] = []
    proxy.subscribeTranscript((s) => transcripts.push(s))
    proxy.subscribeLivePreview((p) => previews.push(p))
    proxy.subscribeReplySuggestions((r) => suggestions.push(r))
    proxy.subscribeStepSummary((u) => summaries.push(u))

    await registry.connectHost('macb')
    await waitFor(
      () =>
        transcripts.length === 1 &&
        previews.length === 1 &&
        suggestions.length === 1 &&
        summaries.length === 1,
    )

    expect(transcripts[0]!.terminal).toBe('bridge:macb:linux2/t7')
    expect(previews[0]!.terminal).toBe('bridge:macb:linux2/t7')
    expect(suggestions[0]!.terminal).toBe('bridge:macb:linux2/t7')
    expect(summaries[0]!.terminal).toBe('bridge:macb:linux2/t7')
  })

  test('rewrites getModelControl and applyModelChange terminal addresses and replays remote draft/active presence on Bridge restart reconnect', async () => {
    // 1. Verify getModelControl and applyModelChange response rewriting.
    const modelState = {
      terminal: 'linux2/t4',
      via: 'claude',
      binding: 'claude:id:abc',
      capabilities: { model: 'live', effort: 'live', mode: 'live' },
      models: [],
      efforts: [],
      modes: [],
      current: { model: 'opus', effort: 'high', mode: 'default' },
    }
    expect(
      (
        applyHerdrResponseRewrite('terminal-field', modelState, 'macb') as {
          terminal: string
        }
      ).terminal,
    ).toBe('bridge:macb:linux2/t4')
    expect(
      (
        applyHerdrResponseRewrite(
          'state-terminal-field',
          { ok: true, applied: true, state: modelState },
          'macb',
        ) as { state: { terminal: string } }
      ).state.terminal,
    ).toBe('bridge:macb:linux2/t4')
    expect(
      (
        applyHerdrResponseRewrite(
          'state-terminal-field',
          { ok: false, code: 'busy', message: 'busy', state: modelState },
          'macb',
        ) as { state: { terminal: string } }
      ).state.terminal,
    ).toBe('bridge:macb:linux2/t4')

    // 2. Verify real Bridge restart auto-reconnect replays remote activeTerminal & draftTerminals.
    const core1 = new FakeHerdrCore()
    activeCores.push(core1)
    core1.terminals.set(
      't-proj',
      makeTerminalRecord('t-proj', {
        labels: { 'vela.project': 'demo', 'vela.role': 'main' },
      }),
    )
    await core1.listen()
    const runtime1 = createHerdrRuntime(
      { socketPath: core1.socketPath },
      {
        velaAgentDir: makeTempDir('vela-rp-rc1-a-'),
        userDataDir: makeTempDir('vela-rp-rc1-u-'),
      },
    )
    activeHerdrRuntimes.push(runtime1)
    await waitFor(
      () => runtime1.client.getSnapshot().connection === 'connected',
    )

    const bridgeConfig = {
      schemaVersion: 1 as const,
      serverId: 'srv-rc-macb-777',
      serverName: 'Mac Reconnect B',
      token: 'tok_reconnect_presence_12345',
      enabled: true,
    }
    const bridge1 = await createBridgeServer({
      runtime: runtime1,
      workspaceResolver: () => ({ getHerdrClient: () => runtime1.client }),
      userDataDir: makeTempDir('vela-rp-rc1-b-'),
      config: bridgeConfig,
      host: '127.0.0.1',
      port: 0,
      bridgeVersion: '0.17.0-test',
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(bridge1)
    const fixedPort = bridge1.port

    const registry = createRemoteHostRegistry({
      userDataDir: makeTempDir('vela-rp-rc-local-'),
      allowPrivateFileFallback: true,
      clientOptions: {
        autoReconnect: true,
        reconnectBaseDelayMs: 30,
        reconnectMaxDelayMs: 80,
      },
    })
    activeRegistries.push(registry)
    await registry.upsertHost({
      id: 'macb',
      name: 'Mac Reconnect B',
      baseUrl: bridge1.baseUrl,
      serverId: bridgeConfig.serverId,
      token: bridgeConfig.token,
      source: 'pair_uri',
    })
    await registry.connectHost('macb')

    const proxy = createRemoteHerdrProxy({ registry })
    activeProxies.push(proxy)
    const sender = makeMockSender(201)
    const dispatchLocal = async () => undefined

    await proxy.interceptHerdrRequest(
      sender.sender,
      { method: 'setActiveTerminal', terminal: 'bridge:macb:t-proj' },
      dispatchLocal,
    )
    await proxy.interceptHerdrRequest(
      sender.sender,
      { method: 'setDraftTerminals', terminals: ['bridge:macb:t-proj'] },
      dispatchLocal,
    )
    expect(runtime1.clientPresence.activeTerminals()).toContain('t-proj')
    expect(runtime1.clientPresence.hasGuiDraft('t-proj')).toBe(true)

    // Tear down Bridge #1 and start Bridge #2 on the exact same port with a fresh HerdrRuntime.
    await bridge1.dispose()
    const idx = activeBridges.indexOf(bridge1)
    if (idx >= 0) activeBridges.splice(idx, 1)

    const core2 = new FakeHerdrCore()
    activeCores.push(core2)
    core2.terminals.set(
      't-proj',
      makeTerminalRecord('t-proj', {
        labels: { 'vela.project': 'demo', 'vela.role': 'main' },
      }),
    )
    await core2.listen()
    const runtime2 = createHerdrRuntime(
      { socketPath: core2.socketPath },
      {
        velaAgentDir: makeTempDir('vela-rp-rc2-a-'),
        userDataDir: makeTempDir('vela-rp-rc2-u-'),
      },
    )
    activeHerdrRuntimes.push(runtime2)
    await waitFor(
      () => runtime2.client.getSnapshot().connection === 'connected',
    )

    const bridge2 = await createBridgeServer({
      runtime: runtime2,
      workspaceResolver: () => ({ getHerdrClient: () => runtime2.client }),
      userDataDir: makeTempDir('vela-rp-rc2-b-'),
      config: bridgeConfig,
      host: '127.0.0.1',
      port: fixedPort,
      bridgeVersion: '0.17.0-test',
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(bridge2)

    await waitFor(
      () =>
        runtime2.clientPresence.hasGuiDraft('t-proj') &&
        runtime2.clientPresence.activeTerminals().includes('t-proj'),
      4000,
      'remote draft & active terminal replay after Bridge restart',
    )
    expect(runtime2.clientPresence.hasGuiDraft('t-proj')).toBe(true)
    expect(runtime2.clientPresence.activeTerminals()).toContain('t-proj')
  })

  test('rejects empty or relative usage DB paths and keeps in-memory Bridge configs from leaking usage-index-v1.sqlite into cwd', async () => {
    expect(() => resolveUsageDbPath('')).toThrow('absolute userDataDir')
    expect(() => resolveUsageDbPath('.')).toThrow('absolute userDataDir')
    expect(() => resolveUsageDbPath('relative/dir')).toThrow(
      'absolute userDataDir',
    )
    expect(() => new UsageStore('')).toThrow('absolute dbPath')
    expect(() => new UsageStore('usage-index-v1.sqlite')).toThrow(
      'absolute dbPath',
    )
    const memStore = new UsageStore(':memory:')
    expect(memStore.getTotalEventCount()).toBe(0)
    memStore.close()

    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()
    const isolatedAgentDir = makeTempDir('vela-bridge-memcfg-agent-')
    const runtime = createHerdrRuntime(
      { socketPath: core.socketPath },
      {
        velaAgentDir: isolatedAgentDir,
        userDataDir: makeTempDir('vela-bridge-memcfg-ud-'),
      },
    )
    activeHerdrRuntimes.push(runtime)
    await waitFor(() => runtime.client.getSnapshot().connection === 'connected')

    const leakedPath = join(process.cwd(), 'usage-index-v1.sqlite')
    const existedBefore = existsSync(leakedPath)
    const bridge = await createBridgeServer({
      runtime,
      velaAgentDir: isolatedAgentDir,
      config: {
        version: 1,
        serverId: 'srv-mem-noleak-1',
        serverName: 'No Leak Host',
        token: 'tok_noleak_secret_0123456789abcdef',
        notifications: {
          enabled: false,
          bark: { enabled: false, url: '' },
          feishu: { enabled: false, webhookUrl: '', secret: '' },
        },
      },
      host: '127.0.0.1',
      port: 0,
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(bridge)
    expect(existsSync(join(isolatedAgentDir, 'usage-index-v1.sqlite'))).toBe(
      true,
    )
    if (!existedBefore) {
      expect(existsSync(leakedPath)).toBe(false)
    }

    // Relative configPath and relative velaAgentDir resolve cleanly without crashing,
    // while explicit relative options.userDataDir still fails loudly.
    const relConfigDir = makeTempDir('vela-bridge-rel-cfg-')
    const relConfigPath = relative(
      process.cwd(),
      join(relConfigDir, 'mobile-bridge.json'),
    )
    const relCfgBridge = await createBridgeServer({
      runtime,
      configOptions: { configPath: relConfigPath },
      host: '127.0.0.1',
      port: 0,
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(relCfgBridge)
    expect(existsSync(join(relConfigDir, 'usage-index-v1.sqlite'))).toBe(true)

    const relAgentDir = makeTempDir('vela-bridge-rel-agent-')
    const relAgentBridge = await createBridgeServer({
      runtime,
      velaAgentDir: relative(process.cwd(), relAgentDir),
      config: {
        version: 1,
        serverId: 'srv-rel-agent-1',
        serverName: 'Rel Agent Host',
        token: 'tok_rel_agent_secret_0123456789abc',
        notifications: {
          enabled: false,
          bark: { enabled: false, url: '' },
          feishu: { enabled: false, webhookUrl: '', secret: '' },
        },
      },
      host: '127.0.0.1',
      port: 0,
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(relAgentBridge)
    expect(existsSync(join(relAgentDir, 'usage-index-v1.sqlite'))).toBe(true)

    await expect(
      createBridgeServer({
        runtime,
        userDataDir: '.',
        velaAgentDir: isolatedAgentDir,
        config: {
          version: 1,
          serverId: 'srv-bad-ud-1',
          serverName: 'Bad UD Host',
          token: 'tok_bad_ud_secret_0123456789abcdef',
          notifications: {
            enabled: false,
            bark: { enabled: false, url: '' },
            feishu: { enabled: false, webhookUrl: '', secret: '' },
          },
        },
        host: '127.0.0.1',
        port: 0,
        heartbeatIntervalMs: 0,
      }),
    ).rejects.toThrow('absolute userDataDir')
  })
})
