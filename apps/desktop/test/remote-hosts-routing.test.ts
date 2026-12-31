import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildPairingUri } from '../src/bridge/pair-model.ts'
import type { BridgeInfo } from '../src/bridge/protocol.ts'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../src/bridge/server.ts'
import {
  createHerdrRuntime,
  type HerdrRuntime,
} from '../src/main/herdr/runtime.ts'
import {
  buildProjectHudAlertInput,
  createDesktopProjectsWiring,
  type DesktopProjectsWiring,
} from '../src/main/projects/desktop-wiring.ts'
import { ProjectRuntime } from '../src/main/projects/runtime.ts'
import { normalizeRemoteProjectBridgeEvent } from '../src/main/remote-hosts/event-normalizer.ts'
import {
  createHostAwareProjectsRouter,
  type HostAwareProjectsRouter,
} from '../src/main/remote-hosts/projects-router.ts'
import {
  createRemoteHostRegistry,
  type RemoteHostRegistry,
} from '../src/main/remote-hosts/registry.ts'
import {
  createGuardedRemoteHostsHandler,
  createRemoteHostsService,
  dispatchRemoteHostsRequest,
} from '../src/main/remote-hosts/service.ts'
import {
  applyProjectsBridgeEvent,
  getProjectsStoreSnapshot,
  refreshProjectsList,
  resetProjectsStoreForTest,
} from '../src/renderer/projects/projects-store.ts'
import type { HerdrExecResult, HerdrSnapshot } from '../src/shared/herdr.ts'
import type { ProjectRecord } from '../src/shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../src/shared/projects-bridge.ts'
import type { ProjectBridgeEvent } from '../src/shared/protocol/projects-wire-results.ts'
import {
  formatBridgeTerminalAddress,
  formatProjectKey,
  isBridgeTerminalAddress,
  LOCAL_PROJECT_HOST_ID,
  parseBridgeTerminalAddress,
  parseProjectKey,
  REMOTE_HOSTS_EVENT,
  REMOTE_HOSTS_REQUEST,
} from '../src/shared/remote-hosts.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '..')

const activeRouters: HostAwareProjectsRouter[] = []
const activeRegistries: RemoteHostRegistry[] = []
const activeWirings: DesktopProjectsWiring[] = []
const activeBridges: BridgeServerHandle[] = []
const activeProjectRuntimes: ProjectRuntime[] = []
const activeHerdrRuntimes: HerdrRuntime[] = []
const activeCores: FakeHerdrCore[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

async function startHostStack(options: {
  label: string
  withProjects?: boolean
  serverId?: string
  serverName?: string
  token?: string
}): Promise<{
  core: FakeHerdrCore
  herdrRuntime: HerdrRuntime
  projectRuntime?: ProjectRuntime
  bridge: BridgeServerHandle
  agentDir: string
}> {
  const core = new FakeHerdrCore()
  activeCores.push(core)
  await core.listen()

  const agentDir = makeTempDir(`vela-rp-agent-${options.label}-`)
  const userDataDir = makeTempDir(`vela-rp-ud-${options.label}-`)
  const herdrRuntime = createHerdrRuntime(
    { socketPath: core.socketPath },
    { velaAgentDir: agentDir, userDataDir },
  )
  activeHerdrRuntimes.push(herdrRuntime)
  await waitFor(
    () => herdrRuntime.client.getSnapshot().connection === 'connected',
  )

  let projectRuntime: ProjectRuntime | undefined
  if (options.withProjects !== false) {
    projectRuntime = new ProjectRuntime({
      herdr: {
        client: herdrRuntime.client,
        worktreeService: herdrRuntime.worktreeService,
        clientPresence: herdrRuntime.clientPresence,
        transcriptService: herdrRuntime.transcriptService,
        sleepService: herdrRuntime.sleepService,
        subscribeSnapshot: (listener) =>
          herdrRuntime.subscribeSnapshot(listener),
      },
      paths: { agentDir },
      controllerOwner: `test-${options.label}`,
      v3Options: { mcpServer: { enabled: false } },
    })
    activeProjectRuntimes.push(projectRuntime)
    await projectRuntime.start()
  }

  const serverId = options.serverId ?? `srv-${options.label}-123456`
  const serverName = options.serverName ?? `Host ${options.label}`
  const token = options.token ?? `tok_${options.label}_secret_99887766`
  const bridge = await createBridgeServer({
    runtime: herdrRuntime,
    projectRuntime,
    workspaceResolver: () => ({ getHerdrClient: () => herdrRuntime.client }),
    userDataDir,
    velaAgentDir: agentDir,
    config: {
      schemaVersion: 1,
      serverId,
      serverName,
      token,
      enabled: true,
    },
    host: '127.0.0.1',
    port: 0,
    bridgeVersion: '0.17.0-test',
    heartbeatIntervalMs: 0,
    getBridgeInfo: (): BridgeInfo => ({
      bridgeVersion: '0.17.0-test',
      serverId,
      serverName,
      coreVersion: herdrRuntime.client.getSnapshot().version,
      coreName: herdrRuntime.client.getSnapshot().coreName,
      connection: herdrRuntime.client.getSnapshot().connection,
      connectedClients: 1,
      endpoint: null,
      endpointVia: null,
      pairingUri: null,
    }),
  })
  activeBridges.push(bridge)
  return { core, herdrRuntime, projectRuntime, bridge, agentDir }
}

afterEach(async () => {
  for (const router of activeRouters.splice(0)) router.dispose()
  for (const reg of activeRegistries.splice(0)) reg.dispose()
  for (const wiring of activeWirings.splice(0)) await wiring.dispose()
  for (const bridge of activeBridges.splice(0)) await bridge.dispose()
  for (const pr of activeProjectRuntimes.splice(0)) await pr.dispose()
  for (const hr of activeHerdrRuntimes.splice(0)) hr.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Shared ProjectKey, bridge terminal virtualization helpers, and preload bridge', () => {
  test('formats and parses composite ProjectKey and bridge:<hostId>:<addr> safely', () => {
    expect(LOCAL_PROJECT_HOST_ID).toBe('local')
    expect(formatProjectKey(undefined, 'demo')).toBe('demo')
    expect(formatProjectKey('local', 'demo')).toBe('demo')
    expect(formatProjectKey('mbp_1', 'demo')).toBe('@mbp_1/demo')
    expect(() => formatProjectKey('Bad Host', 'demo')).toThrow(TypeError)

    expect(parseProjectKey('demo')).toEqual({ hostId: 'local', slug: 'demo' })
    expect(parseProjectKey('@mbp_1/demo')).toEqual({
      hostId: 'mbp_1',
      slug: 'demo',
    })
    // Invalid `@local/demo` never silently aliases local `demo`.
    expect(parseProjectKey('@local/demo')).toEqual({
      hostId: 'local',
      slug: '@local/demo',
    })

    expect(formatBridgeTerminalAddress('mbp', 'linux2/t3')).toBe(
      'bridge:mbp:linux2/t3',
    )
    expect(parseBridgeTerminalAddress('bridge:mbp:linux2/t3')).toEqual({
      hostId: 'mbp',
      remoteAddress: 'linux2/t3',
    })
    expect(parseBridgeTerminalAddress('bridge:local:t1')).toBeNull()
    expect(parseBridgeTerminalAddress('t1')).toBeNull()
    expect(isBridgeTerminalAddress('bridge:anything:t1')).toBe(true)
    expect(isBridgeTerminalAddress('linux2/t1')).toBe(false)
  })

  test('preload window.vela.remoteHosts forwards sanitized IPC requests and subscribes to REMOTE_HOSTS_EVENT', async () => {
    const preloadPath = resolve(DESKTOP_ROOT, 'src/preload/remote-hosts.ts')
    const script = `
      import { mock } from 'bun:test';
      const invoked = [];
      const listeners = new Map();
      mock.module('electron', () => ({
        ipcRenderer: {
          invoke: async (channel, payload) => {
            invoked.push({ channel, payload });
            return { ok: true };
          },
          on: (channel, fn) => {
            const set = listeners.get(channel) ?? new Set();
            set.add(fn);
            listeners.set(channel, set);
          },
          off: (channel, fn) => {
            listeners.get(channel)?.delete(fn);
          },
        },
      }));
      const { createRemoteHostsBridge } = await import(${JSON.stringify(preloadPath)});
      const bridge = createRemoteHostsBridge();
      await bridge.list();
      await bridge.addPairingUri('vela://pair?url=https%3A%2F%2Fmac.ts.net&token=abc', 'Mac B');
      await bridge.discoverFromHc('100.75.47.115', 4747);
      await bridge.importFromHc('100.75.47.115', { name: 'Studio' });
      await bridge.reconnect('macb');
      await bridge.updateToken('macb', { token: 'newtok' });
      await bridge.remove('macb');
      const received = [];
      const unsub = bridge.onEvent((ev) => received.push(ev));
      for (const fn of listeners.get(${JSON.stringify(REMOTE_HOSTS_EVENT)}) ?? []) {
        fn({}, { type: 'hosts_updated', hosts: [] });
      }
      unsub();
      for (const fn of listeners.get(${JSON.stringify(REMOTE_HOSTS_EVENT)}) ?? []) {
        fn({}, { type: 'hosts_updated', hosts: [{ id: 'ignored' }] });
      }
      console.log(JSON.stringify({ invoked, received }));
    `
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: DESKTOP_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode, stderr).toBe(0)
    const parsed = JSON.parse(stdout.trim()) as {
      invoked: Array<{ channel: string; payload: Record<string, unknown> }>
      received: unknown[]
    }
    expect(
      parsed.invoked.every((i) => i.channel === REMOTE_HOSTS_REQUEST),
    ).toBe(true)
    expect(parsed.invoked.map((i) => i.payload.method)).toEqual([
      'list',
      'addPairingUri',
      'discoverFromHc',
      'importFromHc',
      'reconnect',
      'updateToken',
      'remove',
    ])
    expect(parsed.received).toEqual([{ type: 'hosts_updated', hosts: [] }])
  })
})

describe('Dual-host Projects routing, aggregation, v3 messaging, normalization, and HUD alerts', () => {
  test('coexists same-slug projects across real local + remote ProjectRuntime, aggregates listProjects, routes v3 messages, and normalizes events', async () => {
    // Local Host A
    const localCore = new FakeHerdrCore()
    activeCores.push(localCore)
    await localCore.listen()
    const localAgentDir = makeTempDir('vela-rp-local-agent-')
    const localUserDataDir = makeTempDir('vela-rp-local-ud-')
    const localHerdr = createHerdrRuntime(
      { socketPath: localCore.socketPath },
      { velaAgentDir: localAgentDir, userDataDir: localUserDataDir },
    )
    activeHerdrRuntimes.push(localHerdr)
    await waitFor(
      () => localHerdr.client.getSnapshot().connection === 'connected',
    )
    const localWiring = createDesktopProjectsWiring({
      herdrRuntime: localHerdr,
      agentDir: localAgentDir,
      runtimeOptions: { v3Options: { mcpServer: { enabled: false } } },
    })
    activeWirings.push(localWiring)
    await localWiring.start()

    // Remote Host B (real ProjectRuntime + real BridgeServerHandle)
    const hostB = await startHostStack({
      label: 'macb',
      serverId: 'macb-server-001',
      serverName: 'Mac Studio B',
    })

    // Host C (real BridgeServerHandle with Projects disabled -> `not_configured`)
    const hostC = await startHostStack({
      label: 'noproj',
      withProjects: false,
      serverId: 'noproj-server-002',
      serverName: 'Headless C',
    })

    const registry = createRemoteHostRegistry({
      userDataDir: localUserDataDir,
      allowPrivateFileFallback: true,
    })
    activeRegistries.push(registry)
    const macB = await registry.upsertHost({
      id: 'macb',
      name: 'Mac Studio B',
      baseUrl: hostB.bridge.baseUrl,
      serverId: hostB.bridge.config.serverId,
      token: hostB.bridge.config.token,
      source: 'pair_uri',
    })
    const hostCSummary = await registry.upsertHost({
      id: 'headlessc',
      name: 'Headless C',
      baseUrl: hostC.bridge.baseUrl,
      serverId: hostC.bridge.config.serverId,
      token: hostC.bridge.config.token,
      source: 'pair_uri',
    })
    await registry.connectHost(macB.id)
    await registry.connectHost(hostCSummary.id)

    const events: ProjectsBridgeEvent[] = []
    let windowFocused = true
    const router = createHostAwareProjectsRouter({
      registry,
      dispatchLocalRequest: (req) => localWiring.dispatchLocalRequest(req),
      subscribeLocalEvents: (fn) => localWiring.subscribeEvents(fn),
      isMainWindowFocused: () => windowFocused,
    })
    activeRouters.push(router)
    router.subscribeEvents((ev) => events.push(ev))

    // Seed identical slug `demo` on BOTH local and remote hosts.
    await router.dispatchRequest({
      method: 'createProject',
      hostId: 'local',
      name: 'Local Demo',
      slug: 'demo',
      goal: 'Local goal',
    })
    const remoteCreated = (await router.dispatchRequest({
      method: 'createProject',
      hostId: 'macb',
      name: 'Remote Demo',
      slug: 'demo',
      goal: 'Remote goal',
    })) as ProjectRecord
    expect(remoteCreated.slug).toBe('demo')
    expect(remoteCreated.hostId).toBe('macb')
    expect(remoteCreated.hostName).toBe('Mac Studio B')

    // Give remote project a main terminal & thread to verify address prefixing.
    hostB.core.terminals.set(
      't-main-b',
      makeTerminalRecord('t-main-b', {
        labels: { 'vela.project': 'demo', 'vela.role': 'main' },
      }),
    )
    hostB.core.terminals.set(
      't-worker-b',
      makeTerminalRecord('t-worker-b', {
        labels: {
          'vela.project': 'demo',
          'vela.role': 'thread',
          'vela.thread': 'th-b1',
        },
      }),
    )
    await hostB.projectRuntime!.store.updateProject('demo', {
      mainTerminalAddress: 't-main-b',
      previousMainSessions: [
        {
          id: 'prev-1',
          terminalAddress: 't-old-main',
          engine: 'claude',
          startedAt: 1,
          handedOffAt: 2,
          readOnly: true,
        },
      ],
    })
    await hostB.projectRuntime!.store.upsertThread('demo', {
      id: 'th-b1',
      title: 'Remote Worker',
      terminalAddress: 't-worker-b',
      machine: null,
      engine: 'claude',
      status: 'working',
      pinned: false,
      createdAt: 10,
      updatedAt: 10,
    })

    // Unfiltered `listProjects` aggregates local + connected remote hosts, tolerating `not_configured` Host C.
    const allProjects = (await router.dispatchRequest({
      method: 'listProjects',
    })) as ProjectRecord[]
    expect(allProjects.length).toBe(2)
    const localEntry = allProjects.find((p) => p.hostId === undefined)
    const remoteEntry = allProjects.find((p) => p.hostId === 'macb')
    expect(localEntry?.name).toBe('Local Demo')
    expect(remoteEntry?.name).toBe('Remote Demo')
    expect(remoteEntry?.hostName).toBe('Mac Studio B')
    expect(remoteEntry?.mainTerminalAddress).toBe('bridge:macb:t-main-b')
    expect(remoteEntry?.previousMainSessions?.[0]?.terminalAddress).toBe(
      'bridge:macb:t-old-main',
    )

    // Verify Host C surfaced clear `not_configured` diagnostic on its host status.
    const hostCAfter = registry.getSummary('headlessc')
    expect(hostCAfter?.status.projectsError).toContain(
      '.projects-controller.lock',
    )

    // Explicit `hostId` filters cleanly.
    const localOnly = (await router.dispatchRequest({
      method: 'listProjects',
      hostId: 'local',
    })) as ProjectRecord[]
    expect(localOnly).toHaveLength(1)
    expect(localOnly[0]!.name).toBe('Local Demo')

    const remoteOnly = (await router.dispatchRequest({
      method: 'listProjects',
      hostId: 'macb',
    })) as ProjectRecord[]
    expect(remoteOnly).toHaveLength(1)
    expect(remoteOnly[0]!.hostId).toBe('macb')

    // `info` on remote rewrites project + thread addresses; local `info` strips `hostId` before Zod validation.
    const localInfo = (await router.dispatchRequest({
      method: 'info',
      hostId: 'local',
      projectSlug: 'demo',
    })) as { project: ProjectRecord }
    expect(localInfo.project.name).toBe('Local Demo')

    const remoteInfo = (await router.dispatchRequest({
      method: 'info',
      hostId: 'macb',
      projectSlug: 'demo',
    })) as {
      project: ProjectRecord
      threads: Array<{ terminalAddress: string }>
    }
    expect(remoteInfo.project.name).toBe('Remote Demo')
    expect(remoteInfo.project.mainTerminalAddress).toBe('bridge:macb:t-main-b')
    expect(remoteInfo.threads[0]!.terminalAddress).toBe(
      'bridge:macb:t-worker-b',
    )

    // Projects v3 `sendMessage`, `listMessages`, `listSubscriptions`, `setPresenceView` + live event.
    await router.dispatchRequest({
      method: 'sendMessage',
      hostId: 'macb',
      projectSlug: 'demo',
      target: 'channel',
      content: 'Hello remote channel v3',
    })
    const remoteMsgs = (await router.dispatchRequest({
      method: 'listMessages',
      hostId: 'macb',
      projectSlug: 'demo',
      target: 'channel',
    })) as { messages: Array<{ content: string }> }
    expect(
      remoteMsgs.messages.some((m) => m.content === 'Hello remote channel v3'),
    ).toBe(true)
    const localMsgs = (await router.dispatchRequest({
      method: 'listMessages',
      hostId: 'local',
      projectSlug: 'demo',
      target: 'channel',
    })) as { messages: Array<{ content: string }> }
    expect(localMsgs.messages).toHaveLength(0)

    const subs = (await router.dispatchRequest({
      method: 'listSubscriptions',
      hostId: 'macb',
      projectSlug: 'demo',
    })) as { projectSlug: string; subscriptions: unknown[] }
    expect(subs.projectSlug).toBe('demo')
    expect(Array.isArray(subs.subscriptions)).toBe(true)

    await waitFor(() =>
      events.some(
        (e) =>
          e.type === 'project_message_appended' &&
          e.hostId === 'macb' &&
          e.projectSlug === 'demo' &&
          e.message.content === 'Hello remote channel v3',
      ),
    )

    // Remote presence tracking is isolated per host+slug for HUD suppression.
    await router.dispatchRequest({
      method: 'setPresenceView',
      hostId: 'macb',
      projectSlug: 'demo',
      view: 'channel',
    })
    expect(router.isFocusedViewingRemoteChannel('macb', 'demo')).toBe(true)
    expect(router.isFocusedViewingRemoteChannel('macb', 'other')).toBe(false)
    windowFocused = false
    expect(router.isFocusedViewingRemoteChannel('macb', 'demo')).toBe(false)

    // Fail-closed cross-host `adoptTerminal` and local-only `deleteProject`.
    await expect(
      router.dispatchRequest({
        method: 'adoptTerminal',
        hostId: 'local',
        projectSlug: 'demo',
        terminalAddress: 'bridge:macb:t-worker-b',
      }),
    ).rejects.toThrow(/Cross-host terminal adoption/i)

    await expect(
      router.dispatchRequest({
        method: 'adoptTerminal',
        hostId: 'macb',
        projectSlug: 'demo',
        terminalAddress: 't-local-1',
      }),
    ).rejects.toThrow(/Cross-host terminal adoption/i)

    await expect(
      router.dispatchRequest({
        method: 'adoptTerminal',
        hostId: 'macb',
        projectSlug: 'demo',
        terminalAddress: 'bridge:headlessc:t-other',
      }),
    ).rejects.toThrow(/Cross-host terminal adoption/i)

    await expect(
      router.dispatchRequest({
        method: 'deleteProject',
        hostId: 'macb',
        projectSlug: 'demo',
      }),
    ).rejects.toThrow(/restricted to local projects/i)

    // Empty/whitespace hostId fails closed instead of aliasing local.
    await expect(
      router.dispatchRequest({
        method: 'listProjects',
        hostId: '   ',
      }),
    ).rejects.toThrow(/non-empty string/i)
  })

  test('normalizes Bridge WS event schema differences and builds remote HUD alert payloads with host-scoped dedupeKey', () => {
    const reconciled = normalizeRemoteProjectBridgeEvent(
      {
        type: 'project_reconciled',
        projectSlug: 'demo',
        mainStatus: 'reattached',
        mainTerminalAddress: 't1',
        addedThreads: [],
        updatedThreads: [],
        disappearedThreadIds: [],
      } satisfies ProjectBridgeEvent,
      'macb',
      'Mac B',
    )
    expect(reconciled).toEqual({
      type: 'reconciled',
      projectSlugs: ['demo'],
      changedProjectSlugs: ['demo'],
      hostId: 'macb',
    })

    const handoff = normalizeRemoteProjectBridgeEvent(
      {
        type: 'main_handed_off',
        projectSlug: 'demo',
        project: {
          schemaVersion: 1,
          id: 'p1',
          slug: 'demo',
          name: 'Demo',
          goal: '',
          repos: [],
          engineDefaults: {
            coordinator: { engine: 'claude' },
            defaultThread: { engine: 'claude' },
          },
          useAccountMemory: true,
          p2pEnabled: false,
          autoSleepIdleThreads: true,
          worktreeSetupScript: '.vela/worktree-setup.sh',
          pinned: false,
          archived: false,
          mainTerminalAddress: 't2',
          createdAt: 1,
          updatedAt: 2,
        },
        threadId: 'main-2',
        terminalAddress: 't2',
        engine: 'claude',
        previousMain: {
          id: 'main-1',
          terminalAddress: 't1',
          engine: 'claude',
          startedAt: 1,
          handedOffAt: 2,
          readOnly: true,
        },
      } satisfies ProjectBridgeEvent,
      'macb',
      'Mac B',
    )
    expect(handoff).toEqual({
      type: 'main_handed_off',
      projectSlug: 'demo',
      previousTerminalAddress: 'bridge:macb:t1',
      terminalAddress: 'bridge:macb:t2',
      threadId: 'main-2',
      hostId: 'macb',
    })

    const woken = normalizeRemoteProjectBridgeEvent(
      {
        type: 'thread_woken',
        projectSlug: 'demo',
        mode: 'zero_pty_resume',
        thread: {
          id: 'th-9',
          title: 'Woken Thread',
          terminalAddress: 'linux2/t9',
          machine: 'linux2',
          engine: 'codex',
          status: 'working',
          pinned: false,
          createdAt: 1,
          updatedAt: 2,
        },
      } satisfies ProjectBridgeEvent,
      'macb',
      'Mac B',
    )
    expect(woken).toEqual({
      type: 'thread_woken',
      projectSlug: 'demo',
      threadId: 'th-9',
      terminalAddress: 'bridge:macb:linux2/t9',
      mode: 'zero_pty_resume',
      hostId: 'macb',
    })

    const subsChanged = normalizeRemoteProjectBridgeEvent(
      {
        type: 'project_subscriptions_changed',
        projectSlug: 'demo',
        subscriptions: [],
      } satisfies ProjectBridgeEvent,
      'macb',
      'Mac B',
    )
    expect(subsChanged).toEqual({
      type: 'project_subscriptions_changed',
      projectSlug: 'demo',
      subscriptions: [],
      hostId: 'macb',
    })

    const notifEvent = normalizeRemoteProjectBridgeEvent(
      {
        type: 'project_notification',
        notification: {
          id: 'n1',
          projectSlug: 'demo',
          projectId: 'p1',
          projectName: 'Demo',
          kind: 'waiting_human',
          title: 'Demo · Auth PR',
          body: 'Approve tool call?',
          count: 1,
          waitingCount: 1,
          completedCount: 0,
          failedCount: 0,
          items: [
            {
              threadId: 'th-9',
              threadTitle: 'Auth PR',
              terminalAddress: 't9',
              engine: 'codex',
              kind: 'waiting_human',
              summary: 'Approve tool call?',
              observedAt: 100,
            },
          ],
          createdAt: 100,
        },
      } satisfies ProjectBridgeEvent,
      'macb',
      'Mac B',
    )
    expect(notifEvent.type).toBe('project_notification')
    if (notifEvent.type === 'project_notification') {
      expect(notifEvent.hostId).toBe('macb')
      expect(notifEvent.notification.items[0]?.terminalAddress).toBe(
        'bridge:macb:t9',
      )
      const hud = buildProjectHudAlertInput(notifEvent.notification, {
        locale: 'en',
        hostId: notifEvent.hostId,
        hostName: 'Mac B',
      })
      expect(hud.dedupeKey).toBe('project:macb:demo:th-9')
      expect(hud.subtitle).toBe('Demo · Mac B')
      expect(hud.navigation).toEqual({
        projectSlug: 'demo',
        threadId: 'th-9',
        hostId: 'macb',
      })
    }
  })

  test('RemoteHostsService enforces zero token leakage across list, addPairingUri, discoverFromHc, importFromHc, updateToken, reconnect, and errors', async () => {
    const secretToken = 'tok_super_secret_never_leak_987654'
    const rotatedToken = 'tok_rotated_secret_never_leak_112233'
    const hostB = await startHostStack({
      label: 'ipc-b',
      serverId: 'srv-ipc-b-9999',
      serverName: 'Mac IPC B',
      token: secretToken,
    })

    const userDataDir = makeTempDir('vela-rp-svc-ud-')
    const registry = createRemoteHostRegistry({
      userDataDir,
      allowPrivateFileFallback: true,
      clientOptions: { handshakeTimeoutMs: 200, autoReconnect: false },
    })
    activeRegistries.push(registry)

    const fakeSnapshot: Pick<HerdrSnapshot, 'machines'> = {
      machines: [
        {
          name: 'studio-b',
          target: 'user@100.75.47.115',
          id: 'm1',
          host: '100.75.47.115',
          version: '0.1.23',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: 1,
          why: null,
        },
      ],
    }
    const port = Number(new URL(hostB.bridge.baseUrl).port)
    const service = createRemoteHostsService({
      registry,
      getHerdrClient: () => ({
        getSnapshot: () => fakeSnapshot,
        machineExec: async (): Promise<HerdrExecResult> => {
          const payload = JSON.stringify({
            ok: true,
            serverId: hostB.bridge.config.serverId,
            serverName: 'Mac IPC B',
            token: secretToken,
            hostname: 'mac-ipc-b',
            configuredPort: port,
            tailscaleServeJson: null,
            tailscaleIpv4s: ['100.75.47.115'],
          })
          return {
            stdout: payload,
            stderr: '',
            stdoutBytes: new TextEncoder().encode(payload),
            stderrBytes: new Uint8Array(),
            stdoutBase64: Buffer.from(payload).toString('base64'),
            stderrBase64: '',
            code: 0,
            signal: null,
            truncated: false,
            timed_out: false,
            ms: 5,
          }
        },
      }),
      fetchFn: (input, init) => {
        const rawUrl = typeof input === 'string' ? input : input.toString()
        const rewritten = rawUrl.replace('100.75.47.115', '127.0.0.1')
        return fetch(rewritten, init)
      },
    })

    // 1. discoverFromHc strips token completely.
    const probe = await dispatchRemoteHostsRequest(service, {
      method: 'discoverFromHc',
      machine: 'studio-b',
    })
    const probeJson = JSON.stringify(probe)
    expect(probeJson).not.toContain(secretToken)
    expect(probeJson).not.toContain('"token"')
    expect((probe as { ok: boolean; serverId: string }).ok).toBe(true)

    // 2. addPairingUri persists, connects, and returns sanitized summary without token.
    const pairUri = buildPairingUri({
      baseUrl: hostB.bridge.baseUrl,
      token: secretToken,
      name: 'Mac IPC B',
    })
    const added = (await dispatchRemoteHostsRequest(service, {
      method: 'addPairingUri',
      uri: pairUri,
    })) as { id: string; status: { state: string }; hasToken: boolean }
    expect(added.hasToken).toBe(true)
    expect(added.status.state).toBe('connected')
    expect(JSON.stringify(added)).not.toContain(secretToken)

    // 3. list never leaks tokens.
    const listed = await dispatchRemoteHostsRequest(service, { method: 'list' })
    expect(JSON.stringify(listed)).not.toContain(secretToken)

    // 4. Failed updateToken (bad token -> HTTP 401) must never leak candidate token in error.
    let errText = ''
    try {
      await dispatchRemoteHostsRequest(service, {
        method: 'updateToken',
        hostId: added.id,
        token: rotatedToken,
      })
    } catch (error) {
      errText = error instanceof Error ? error.message : String(error)
    }
    expect(errText).toContain('401')
    expect(errText).not.toContain(rotatedToken)

    // 5. Rotate token on Bridge (WS close 4001 -> auth_required) -> updateToken recovers cleanly with zero token leakage.
    const { token: freshToken } = hostB.bridge.rotateToken()
    await waitFor(
      () => registry.getSummary(added.id)?.status.state === 'auth_required',
    )
    const updated = (await dispatchRemoteHostsRequest(service, {
      method: 'updateToken',
      hostId: added.id,
      token: freshToken,
    })) as { status: { state: string } }
    expect(updated.status.state).toBe('connected')
    expect(JSON.stringify(updated)).not.toContain(freshToken)

    // 6. Reconnect + remove + importFromHc (token never leaks across IPC).
    const reconnected = (await dispatchRemoteHostsRequest(service, {
      method: 'reconnect',
      hostId: added.id,
    })) as { status: { state: string } }
    expect(reconnected.status.state).toBe('connected')
    expect(
      await dispatchRemoteHostsRequest(service, {
        method: 'remove',
        hostId: added.id,
      }),
    ).toBe(true)
    expect(
      await dispatchRemoteHostsRequest(service, { method: 'list' }),
    ).toEqual([])

    // Update probe mock token to match rotated Bridge token, then run importFromHc.
    const importService = createRemoteHostsService({
      registry,
      getHerdrClient: () => ({
        getSnapshot: () => fakeSnapshot,
        machineExec: async (): Promise<HerdrExecResult> => {
          const payload = JSON.stringify({
            ok: true,
            serverId: hostB.bridge.config.serverId,
            serverName: 'Mac IPC B',
            token: freshToken,
            hostname: 'mac-ipc-b',
            configuredPort: port,
            tailscaleServeJson: null,
            tailscaleIpv4s: ['100.75.47.115'],
          })
          return {
            stdout: payload,
            stderr: '',
            stdoutBytes: new TextEncoder().encode(payload),
            stderrBytes: new Uint8Array(),
            stdoutBase64: Buffer.from(payload).toString('base64'),
            stderrBase64: '',
            code: 0,
            signal: null,
            truncated: false,
            timed_out: false,
            ms: 5,
          }
        },
      }),
      fetchFn: (input, init) => {
        const rawUrl = typeof input === 'string' ? input : input.toString()
        const rewritten = rawUrl.replace('100.75.47.115', '127.0.0.1')
        return fetch(rewritten, init)
      },
    })
    const imported = (await dispatchRemoteHostsRequest(importService, {
      method: 'importFromHc',
      machine: 'studio-b',
      name: 'Studio Imported',
    })) as {
      id: string
      name: string
      source: string
      hcMachine?: string
      hasToken: boolean
    }
    expect(imported.name).toBe('Studio Imported')
    expect(imported.source).toBe('hc_import')
    expect(imported.hcMachine).toBe('studio-b')
    expect(imported.hasToken).toBe(true)
    expect(JSON.stringify(imported)).not.toContain(freshToken)
    expect(JSON.stringify(imported)).not.toContain('"token"')
    await dispatchRemoteHostsRequest(importService, {
      method: 'remove',
      hostId: imported.id,
    })
  })

  test('fails closed on REMOTE_HOSTS_REQUEST when remote-hosts.json fails to load, preventing silent credential clobbering', async () => {
    const userDataDir = makeTempDir('vela-rp-corrupt-ud-')
    const registryPath = join(userDataDir, 'remote-hosts.json')
    const rawOriginal = '{"schemaVersion":1,"hosts":[{"id":"macb"'
    writeFileSync(registryPath, rawOriginal, { mode: 0o600 })
    chmodSync(registryPath, 0o600)

    const registry = createRemoteHostRegistry({
      userDataDir,
      allowPrivateFileFallback: true,
    })
    activeRegistries.push(registry)
    const service = createRemoteHostsService({ registry })
    const loggedErrors: string[] = []
    const guarded = createGuardedRemoteHostsHandler({
      registry,
      service,
      autoConnect: false,
      onError: (ctx, err) => loggedErrors.push(`${ctx}:${err.message}`),
    })

    await guarded.ready
    expect(loggedErrors.some((e) => e.startsWith('remote-hosts:load:'))).toBe(
      true,
    )
    await expect(guarded.handleRequest({ method: 'list' })).rejects.toThrow(
      /Remote hosts registry failed to load/i,
    )
    await expect(
      guarded.handleRequest({
        method: 'addPairingUri',
        uri: 'vela://pair?url=https%3A%2F%2Fmac.ts.net&token=tok_abc123',
      }),
    ).rejects.toThrow(/Remote hosts registry failed to load/i)
    // Original corrupt/unreadable file MUST remain untouched on disk.
    expect(readFileSync(registryPath, 'utf8')).toBe(rawOriginal)
  })

  test('isolates same-slug local and remote projects in renderer projects-store via composite ProjectKey', async () => {
    const listCalls: unknown[] = []
    const localProj: ProjectRecord = {
      schemaVersion: 1,
      id: 'proj-local-1',
      slug: 'demo',
      name: 'Local Demo',
      goal: 'Local goal',
      repos: [],
      engineDefaults: {
        coordinator: { engine: 'claude' },
        defaultThread: { engine: 'claude' },
      },
      useAccountMemory: true,
      p2pEnabled: false,
      autoSleepIdleThreads: true,
      worktreeSetupScript: '.vela/worktree-setup.sh',
      pinned: false,
      archived: false,
      mainTerminalAddress: 't-local-main',
      createdAt: 1,
      updatedAt: 2,
    }
    const remoteProj: ProjectRecord = {
      ...localProj,
      id: 'proj-remote-1',
      name: 'Remote Demo',
      hostId: 'macb',
      hostName: 'Mac B',
      mainTerminalAddress: 'bridge:macb:t-remote-main',
    }
    const prevWindow = (globalThis as { window?: unknown }).window
    resetProjectsStoreForTest()
    try {
      const fakeBridge = {
        listProjects: async (params?: unknown) => {
          listCalls.push(params)
          return [localProj, remoteProj]
        },
        info: async (params: { projectSlug: string; hostId?: string }) => ({
          project: params.hostId === 'macb' ? remoteProj : localProj,
          instructions: '',
          threads: [],
          pendingProposals: [],
          pendingP2PApprovals: [],
          p2pGrants: [],
        }),
        onEvent: () => () => {},
      } as unknown as ProjectsBridge
      ;(globalThis as { window?: unknown }).window = {
        vela: { projects: fakeBridge },
      }

      await refreshProjectsList()
      expect(listCalls).toEqual([{ includeArchived: false }])
      expect(getProjectsStoreSnapshot().projects).toHaveLength(2)
      expect(getProjectsStoreSnapshot().detailsByKey.demo?.project.name).toBe(
        'Local Demo',
      )
      expect(
        getProjectsStoreSnapshot().detailsByKey['@macb/demo']?.project.name,
      ).toBe('Remote Demo')

      // Remote events with same slug `demo` update ONLY `@macb/demo` without touching local `demo`.
      applyProjectsBridgeEvent({
        type: 'project_updated',
        project: { ...remoteProj, name: 'Remote Demo Updated' },
        hostId: 'macb',
      })
      expect(getProjectsStoreSnapshot().detailsByKey.demo?.project.name).toBe(
        'Local Demo',
      )
      expect(
        getProjectsStoreSnapshot().detailsByKey['@macb/demo']?.project.name,
      ).toBe('Remote Demo Updated')

      applyProjectsBridgeEvent({
        type: 'project_deleted',
        slug: 'demo',
        hostId: 'macb',
      })
      expect(getProjectsStoreSnapshot().projects).toEqual([localProj])
      expect(getProjectsStoreSnapshot().detailsByKey.demo?.project.name).toBe(
        'Local Demo',
      )
      expect(
        getProjectsStoreSnapshot().detailsByKey['@macb/demo'],
      ).toBeUndefined()
    } finally {
      resetProjectsStoreForTest()
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        ;(globalThis as { window?: unknown }).window = prevWindow
      }
    }
  })

  test('normalizes remote project_turn_state_changed events with hostId intact', () => {
    const normalized = normalizeRemoteProjectBridgeEvent(
      {
        type: 'project_turn_state_changed',
        projectSlug: 'demo',
        target: 'channel',
        status: {
          projectSlug: 'demo',
          target: 'channel',
          phase: 'error',
          updatedAt: 1_700_000_000_000,
          error: 'Coordinator exited mid-turn',
        },
      },
      'macb',
    )
    expect(normalized).toEqual({
      type: 'project_turn_state_changed',
      projectSlug: 'demo',
      target: 'channel',
      status: {
        projectSlug: 'demo',
        target: 'channel',
        phase: 'error',
        updatedAt: 1_700_000_000_000,
        error: 'Coordinator exited mid-turn',
      },
      hostId: 'macb',
    })
  })
})
