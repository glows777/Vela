import { afterEach, describe, expect, test } from 'bun:test'
import {
  applyProjectMessageEvent,
  getProjectMessagesSnapshotForTest,
  loadProjectMessages,
  loadProjectSubscriptions,
  projectMessageFeedKey,
  reportProjectPresenceView,
  resetProjectMessagesStoreForTest,
  sendProjectMessageV3,
} from '../../src/renderer/projects/project-messages-store.ts'
import {
  adoptTerminalIntoProject,
  archiveProject,
  createProject,
  deleteProject,
  handoffProjectMain,
  reopenProjectThread,
  resolveP2PApproval,
  resolveProjectThread,
  sendP2PMessage,
  spawnProjectThread,
  startAllProposedThreads,
  startProposedThread,
  steerProjectThread,
  updateProject,
  wakeProjectThread,
} from '../../src/renderer/projects/projects-actions.ts'
import {
  createProjectLibraryFolder,
  deleteProjectMemoryEntry,
  deleteProjectRoutine,
  linkProjectLibraryFolder,
  listProjectLibraryTree,
  listProjectMemoryFiles,
  listProjectRoutines,
  quickAddProjectMemoryNote,
  readProjectInstructions,
  readProjectLibraryFile,
  removeProjectLibraryEntry,
  revokeProjectP2PGrant,
  runProjectRoutineNow,
  saveProjectMemoryEntry,
  uploadProjectLibraryFile,
  upsertProjectRoutine,
  writeProjectInstructions,
} from '../../src/renderer/projects/projects-resources-actions.ts'
import {
  applyProjectsBridgeEvent,
  getProjectsStoreSnapshot,
  loadProjectDetail,
  refreshProjectsList,
  refreshRemoteHostProjects,
  resetProjectsStoreForTest,
  startProjectsStore,
  totalProjectsWaitingCount,
} from '../../src/renderer/projects/projects-store.ts'
import {
  applyRemoteHostsEvent,
  getRemoteHostsStoreSnapshot,
  reconnectRemoteHost,
  resetRemoteHostsStoreForTest,
  startRemoteHostsStore,
} from '../../src/renderer/projects/remote-hosts-store.ts'
import { resolveProjectMainSlugForTerminal } from '../../src/renderer/projects/use-app-projects.tsx'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadProposal,
  type ProjectThreadRef,
} from '../../src/shared/projects.ts'
import type { ProjectsBridge } from '../../src/shared/projects-bridge.ts'
import type {
  RemoteHostsBridge,
  RemoteHostsEvent,
} from '../../src/shared/remote-hosts.ts'

const origWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  resetProjectsStoreForTest()
  resetProjectMessagesStoreForTest()
  resetRemoteHostsStoreForTest()
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = origWindow
  }
})

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

import {
  makeRemoteHost as makeHost,
  makeRemoteProjectMessage as makeMessage,
  makeRemoteProject as makeProject,
  makeRemoteTerminal as makeTerminal,
  makeRemoteThread as makeThread,
} from './remote-projects-fixtures.ts'

describe('Remote Projects multi-host store, RPC routing, and reconnect lifecycle', () => {
  test('isolates same-slug local and remote projects across details, overview, messages, subscriptions, and events', async () => {
    const localProj = makeProject('vela-core', {
      name: 'Local Vela',
      mainTerminalAddress: 't-local-main',
    })
    const remoteProj = makeProject('vela-core', {
      name: 'Remote Vela',
      hostId: 'mbp',
      hostName: 'MacBook Pro',
      mainTerminalAddress: 'bridge:mbp:t-remote-main',
    })
    const localThread = makeThread('th-local', {
      title: 'Local Worker',
      status: 'waiting_human',
      terminalAddress: 't-local-1',
    })
    const remoteThread = makeThread('th-remote', {
      title: 'Remote Worker',
      status: 'working',
      terminalAddress: 'bridge:mbp:t-remote-1',
    })

    const calls: Array<{ method: string; params: unknown }> = []
    const projectsBridge = {
      listProjects: async (params?: unknown) => {
        calls.push({ method: 'listProjects', params })
        const hostId = (params as { hostId?: string } | undefined)?.hostId
        if (hostId === 'mbp') return [remoteProj]
        return [localProj, remoteProj]
      },
      info: async (params: { projectSlug: string; hostId?: string }) => {
        calls.push({ method: 'info', params })
        const isRemote = params.hostId === 'mbp'
        return {
          project: isRemote ? remoteProj : localProj,
          instructions: isRemote ? 'remote inst' : 'local inst',
          threads: [isRemote ? remoteThread : localThread],
          pendingProposals: [],
          pendingP2PApprovals: [],
          p2pGrants: [],
        }
      },
      listMessages: async (params: {
        projectSlug: string
        target: string
        hostId?: string
      }) => {
        calls.push({ method: 'listMessages', params })
        const msg =
          params.hostId === 'mbp'
            ? makeMessage('m-remote', 'vela-core', 'Hello from MacBook Pro')
            : makeMessage('m-local', 'vela-core', 'Hello from local Mac')
        return {
          projectSlug: params.projectSlug,
          target: params.target,
          messages: [msg],
          hasMore: false,
        }
      },
      sendMessage: async (params: {
        projectSlug: string
        target: string
        content: string
        hostId?: string
      }) => {
        calls.push({ method: 'sendMessage', params })
        return {
          projectSlug: params.projectSlug,
          target: params.target,
          message: makeMessage(
            params.hostId === 'mbp' ? 'm-remote-2' : 'm-local-2',
            params.projectSlug,
            params.content,
            params.target,
          ),
        }
      },
      listSubscriptions: async (params: {
        projectSlug: string
        hostId?: string
      }) => {
        calls.push({ method: 'listSubscriptions', params })
        return {
          projectSlug: params.projectSlug,
          subscriptions: [
            {
              id: params.hostId === 'mbp' ? 'sub-remote' : 'sub-local',
              kind: 'url' as const,
              projectSlug: params.projectSlug,
              threadId: params.hostId === 'mbp' ? 'th-remote' : 'th-local',
              url: 'https://example.com',
              intervalSec: 60,
              createdAt: 1,
              lastPolledAt: null,
              lastStatus: 200,
              lastHash: 'abc',
            },
          ],
        }
      },
      setPresenceView: async (params: unknown) => {
        calls.push({ method: 'setPresenceView', params })
        return { projectSlug: 'vela-core', ok: true }
      },
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    const remoteHostsBridge: RemoteHostsBridge = {
      list: async () => [makeHost('mbp')],
      addPairingUri: async () => makeHost('mbp'),
      discoverFromHc: async () => ({
        ok: false,
        machine: 'mbp',
        code: 'bridge_not_configured',
        message: 'not configured',
      }),
      importFromHc: async () => makeHost('mbp'),
      reconnect: async () => makeHost('mbp'),
      updateToken: async () => makeHost('mbp'),
      remove: async () => true,
      onEvent: () => () => {},
    }

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: projectsBridge, remoteHosts: remoteHostsBridge },
    }

    await refreshProjectsList()
    await loadProjectMessages('vela-core', 'channel')
    await loadProjectMessages('@mbp/vela-core', 'channel')
    await loadProjectSubscriptions('vela-core')
    await loadProjectSubscriptions('@mbp/vela-core')
    await sendProjectMessageV3('@mbp/vela-core', 'channel', 'Ping remote')
    reportProjectPresenceView('@mbp/vela-core', {
      view: 'channel',
      threadId: null,
      hasMainDraft: false,
    })

    const snap = getProjectsStoreSnapshot()
    expect(snap.projects).toHaveLength(2)
    expect(snap.detailsByKey['vela-core']?.project.name).toBe('Local Vela')
    expect(snap.detailsByKey['@mbp/vela-core']?.project.name).toBe(
      'Remote Vela',
    )
    expect(snap.detailsByKey['vela-core']?.instructions).toBe('local inst')
    expect(snap.detailsByKey['@mbp/vela-core']?.instructions).toBe(
      'remote inst',
    )

    const msgSnap = getProjectMessagesSnapshotForTest()
    expect(
      msgSnap.feedsByKey[
        projectMessageFeedKey('vela-core', 'channel')
      ]?.messages.map((m) => m.id),
    ).toEqual(['m-local'])
    expect(
      msgSnap.feedsByKey[
        projectMessageFeedKey('@mbp/vela-core', 'channel')
      ]?.messages.map((m) => m.id),
    ).toEqual(['m-remote', 'm-remote-2'])
    expect(
      msgSnap.subscriptionsByKey['vela-core']?.items.map((s) => s.id),
    ).toEqual(['sub-local'])
    expect(
      msgSnap.subscriptionsByKey['@mbp/vela-core']?.items.map((s) => s.id),
    ).toEqual(['sub-remote'])

    // Verify pure slug + explicit hostId on remote v3 RPCs, no hostId on local.
    expect(calls).toContainEqual({
      method: 'sendMessage',
      params: {
        projectSlug: 'vela-core',
        target: 'channel',
        content: 'Ping remote',
        hostId: 'mbp',
      },
    })
    expect(calls).toContainEqual({
      method: 'setPresenceView',
      params: {
        projectSlug: 'vela-core',
        hostId: 'mbp',
        view: 'channel',
        threadId: null,
        hasMainDraft: false,
      },
    })

    // Remote event updates ONLY `@mbp/vela-core`, never local `vela-core`.
    applyProjectMessageEvent({
      type: 'project_message_appended',
      hostId: 'mbp',
      projectSlug: 'vela-core',
      target: 'channel',
      message: makeMessage('m-remote-3', 'vela-core', 'Live remote event'),
    })
    expect(
      getProjectMessagesSnapshotForTest().feedsByKey[
        projectMessageFeedKey('vela-core', 'channel')
      ]?.messages.map((m) => m.id),
    ).toEqual(['m-local'])
    expect(
      getProjectMessagesSnapshotForTest().feedsByKey[
        projectMessageFeedKey('@mbp/vela-core', 'channel')
      ]?.messages.map((m) => m.id),
    ).toEqual(['m-remote', 'm-remote-2', 'm-remote-3'])

    // Waiting count aggregates across local + remote projects.
    expect(totalProjectsWaitingCount(getProjectsStoreSnapshot())).toBe(1)

    // Terminal resolution disambiguates local vs bridge:<hostId>: main terminals.
    const terminals = [
      makeTerminal('t-local-main', {
        labels: {
          [PROJECT_LABEL_KEY]: 'vela-core',
          [PROJECT_ROLE_LABEL_KEY]: 'main',
        },
      }),
      makeTerminal('bridge:mbp:t-remote-main', {
        labels: {
          [PROJECT_LABEL_KEY]: 'vela-core',
          [PROJECT_ROLE_LABEL_KEY]: 'main',
        },
      }),
    ]
    expect(
      resolveProjectMainSlugForTerminal(
        'bridge:mbp:t-remote-main',
        snap.projects,
        terminals,
      ),
    ).toBe('@mbp/vela-core')
    expect(
      resolveProjectMainSlugForTerminal(
        't-local-main',
        snap.projects,
        terminals,
      ),
    ).toBe('vela-core')
  })

  test('retains cached remote project data while disconnected, auto-refreshes on reconnect, and prunes on host removal', async () => {
    const remoteProj = makeProject('vela-core', {
      name: 'Remote Vela',
      hostId: 'mbp',
      hostName: 'MacBook Pro',
    })
    let hostListener: ((event: RemoteHostsEvent) => void) | null = null
    let remoteOnline = true
    let listHostCalls = 0
    let listMsgCalls = 0

    const projectsBridge = {
      listProjects: async (params?: { hostId?: string }) => {
        if (params?.hostId === 'mbp') {
          listHostCalls += 1
          return remoteOnline
            ? [{ ...remoteProj, name: 'Remote Vela Reconnected' }]
            : []
        }
        return remoteOnline ? [remoteProj] : []
      },
      info: async (params: { projectSlug: string; hostId?: string }) => {
        if (params.hostId === 'mbp' && !remoteOnline) {
          throw new Error('Remote host disconnected')
        }
        return {
          project:
            listHostCalls > 0
              ? { ...remoteProj, name: 'Remote Vela Reconnected' }
              : remoteProj,
          instructions: 'cached instructions',
          threads: [],
          pendingProposals: [],
          pendingP2PApprovals: [],
          p2pGrants: [],
        }
      },
      listMessages: async (params: {
        projectSlug: string
        target: string
        hostId?: string
      }) => {
        if (params.hostId === 'mbp') {
          listMsgCalls += 1
          if (!remoteOnline) throw new Error('Remote host disconnected')
          return {
            projectSlug: 'vela-core',
            target: 'channel',
            messages: [
              makeMessage(
                `m-r-${listMsgCalls}`,
                'vela-core',
                `Message #${listMsgCalls}`,
              ),
            ],
            hasMore: false,
          }
        }
        return {
          projectSlug: params.projectSlug,
          target: params.target,
          messages: [],
          hasMore: false,
        }
      },
      listSubscriptions: async () => ({
        projectSlug: 'vela-core',
        subscriptions: [],
      }),
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    const mbpConnected = makeHost('mbp')
    const remoteHostsBridge: RemoteHostsBridge = {
      list: async () => [mbpConnected],
      addPairingUri: async () => mbpConnected,
      discoverFromHc: async () => ({
        ok: false,
        machine: 'mbp',
        code: 'bridge_not_configured',
        message: 'none',
      }),
      importFromHc: async () => mbpConnected,
      reconnect: async () => mbpConnected,
      updateToken: async () => mbpConnected,
      remove: async () => true,
      onEvent: (listener) => {
        hostListener = listener
        return () => {
          hostListener = null
        }
      },
    }

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: projectsBridge, remoteHosts: remoteHostsBridge },
    }

    startRemoteHostsStore()
    startProjectsStore()
    await waitUntil(
      () => Boolean(getProjectsStoreSnapshot().detailsByKey['@mbp/vela-core']),
      'initial remote project detail hydration',
    )
    await loadProjectMessages('@mbp/vela-core', 'channel')
    expect(
      getProjectsStoreSnapshot().detailsByKey['@mbp/vela-core'],
    ).toBeDefined()
    expect(
      getProjectMessagesSnapshotForTest().feedsByKey['@mbp/vela-core:channel']
        ?.messages.length,
    ).toBe(1)

    // Disconnect host: cached project, detail, and messages stay readable even across refreshProjectsList().
    remoteOnline = false
    hostListener?.({
      type: 'hosts_updated',
      hosts: [
        makeHost('mbp', {
          status: {
            state: 'disconnected',
            latencyMs: null,
            lastConnectedAt: 2000,
            error: 'socket closed',
          },
        }),
      ],
    })
    await refreshProjectsList()
    expect(
      getProjectsStoreSnapshot().projects.some(
        (p) => p.hostId === 'mbp' && p.slug === 'vela-core',
      ),
    ).toBe(true)
    expect(
      getProjectsStoreSnapshot().detailsByKey['@mbp/vela-core']?.instructions,
    ).toBe('cached instructions')
    expect(
      getProjectMessagesSnapshotForTest().feedsByKey['@mbp/vela-core:channel']
        ?.messages[0]?.content,
    ).toBe('Message #1')

    // Reconnect host: auto-refreshes host projects, details, and loaded message feeds!
    remoteOnline = true
    const beforeHostCalls = listHostCalls
    const beforeMsgCalls = listMsgCalls
    await reconnectRemoteHost('mbp')
    await waitUntil(
      () =>
        listHostCalls > beforeHostCalls &&
        listMsgCalls > beforeMsgCalls &&
        getProjectsStoreSnapshot().detailsByKey['@mbp/vela-core']?.project
          .name === 'Remote Vela Reconnected',
      'remote host reconnect auto-refresh',
    )
    expect(listHostCalls).toBeGreaterThan(beforeHostCalls)
    expect(listMsgCalls).toBeGreaterThan(beforeMsgCalls)
    expect(
      getProjectsStoreSnapshot().detailsByKey['@mbp/vela-core']?.project.name,
    ).toBe('Remote Vela Reconnected')

    // Remove host: prunes remote projects, details, and messages cleanly.
    hostListener?.({ type: 'hosts_updated', hosts: [] })
    expect(getRemoteHostsStoreSnapshot().hosts).toHaveLength(0)
    expect(getProjectsStoreSnapshot().projects).toHaveLength(0)
    expect(
      getProjectsStoreSnapshot().detailsByKey['@mbp/vela-core'],
    ).toBeUndefined()
    expect(
      getProjectMessagesSnapshotForTest().feedsByKey['@mbp/vela-core:channel'],
    ).toBeUndefined()
  })

  test('coordinates per-host refresh generations, prevents removed-host resurrection, surfaces host refresh errors, and clears failed presence cache', async () => {
    const localProj = makeProject('vela-core', { name: 'Local Vela' })
    const remoteProj = makeProject('vela-core', {
      name: 'Remote Vela',
      hostId: 'mbp',
      hostName: 'MacBook Pro',
    })

    // 1. Stale aggregate refreshProjectsList() must NOT erase a host already populated by a newer refreshRemoteHostProjects().
    const staleAggregate = createDeferred<ProjectRecord[]>()
    let failHostRefresh = false
    let hostDetailDeferred: ReturnType<
      typeof createDeferred<{
        project: ProjectRecord
        instructions: string
        threads: ProjectThreadRef[]
        pendingProposals: []
        pendingP2PApprovals: []
        p2pGrants: []
      }>
    > | null = null
    let hostListDeferred: ReturnType<
      typeof createDeferred<ProjectRecord[]>
    > | null = null

    let presenceCalls = 0
    let failPresence = true

    const projectsBridge = {
      listProjects: async (params?: { hostId?: string }) => {
        if (params?.hostId === 'mbp') {
          if (hostListDeferred) return hostListDeferred.promise
          if (failHostRefresh) throw new Error('Bridge RPC timed out')
          return [remoteProj]
        }
        return staleAggregate.promise
      },
      info: async (params: { projectSlug: string; hostId?: string }) => {
        if (params.hostId === 'mbp' && hostDetailDeferred) {
          return hostDetailDeferred.promise
        }
        return {
          project: params.hostId === 'mbp' ? remoteProj : localProj,
          instructions: 'ok',
          threads: [],
          pendingProposals: [],
          pendingP2PApprovals: [],
          p2pGrants: [],
        }
      },
      setPresenceView: async () => {
        presenceCalls += 1
        if (failPresence) throw new Error('Host still connecting')
        return { projectSlug: 'vela-core', ok: true }
      },
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: {
        projects: projectsBridge,
        remoteHosts: {
          list: async () => [
            makeHost('mbp', {
              status: {
                state: 'connecting',
                latencyMs: null,
                lastConnectedAt: null,
              },
            }),
          ],
          addPairingUri: async () => makeHost('mbp'),
          discoverFromHc: async () => ({
            ok: false,
            machine: 'mbp',
            code: 'bridge_not_configured',
            message: 'none',
          }),
          importFromHc: async () => makeHost('mbp'),
          reconnect: async () => makeHost('mbp'),
          updateToken: async () => makeHost('mbp'),
          remove: async () => true,
          onEvent: () => () => {},
        } as RemoteHostsBridge,
      },
    }

    // Cold startup triggers aggregate refreshProjectsList() while mbp is still connecting.
    startProjectsStore()
    await waitUntil(
      () => getRemoteHostsStoreSnapshot().ready,
      'remote hosts store startup',
    )

    // mbp finishes connecting -> handleRemoteHostsTransition auto-refreshes mbp BEFORE aggregate resolves.
    applyRemoteHostsEvent({
      type: 'hosts_updated',
      hosts: [makeHost('mbp')],
    })
    await waitUntil(
      () =>
        getProjectsStoreSnapshot().projects.some(
          (p) => p.hostId === 'mbp' && p.slug === 'vela-core',
        ),
      'per-host refresh populates mbp project',
    )

    // Older aggregate snapshot resolves without mbp -> mbp project is preserved!
    staleAggregate.resolve([localProj])
    await waitUntil(
      () =>
        !getProjectsStoreSnapshot().loading &&
        getProjectsStoreSnapshot().projects.some(
          (p) => !p.hostId && p.slug === 'vela-core',
        ),
      'stale aggregate refresh finishes without erasing mbp',
    )
    expect(
      getProjectsStoreSnapshot().projects.map(
        (p) => `${p.hostId ?? 'local'}:${p.slug}`,
      ),
    ).toEqual(['local:vela-core', 'mbp:vela-core'])

    // 2. Host refresh error preserves cached projects and surfaces hostErrorsByHostId; retry clears it.
    failHostRefresh = true
    await refreshRemoteHostProjects('mbp')
    expect(getProjectsStoreSnapshot().hostErrorsByHostId.mbp).toContain(
      'Bridge RPC timed out',
    )
    expect(
      getProjectsStoreSnapshot().projects.some((p) => p.hostId === 'mbp'),
    ).toBe(true)
    failHostRefresh = false
    await refreshRemoteHostProjects('mbp')
    expect(getProjectsStoreSnapshot().hostErrorsByHostId.mbp).toBeUndefined()

    // 3. Removing a host while refreshRemoteHostProjects + loadProjectDetail are in flight must never resurrect it.
    hostListDeferred = createDeferred<ProjectRecord[]>()
    hostDetailDeferred = createDeferred()
    const inflightList = refreshRemoteHostProjects('mbp')
    const inflightDetail = loadProjectDetail('@mbp/vela-core')

    applyRemoteHostsEvent({ type: 'hosts_updated', hosts: [] })
    expect(
      getProjectsStoreSnapshot().projects.some((p) => p.hostId === 'mbp'),
    ).toBe(false)
    hostListDeferred.resolve([remoteProj])
    hostDetailDeferred.resolve({
      project: remoteProj,
      instructions: 'zombie',
      threads: [],
      pendingProposals: [],
      pendingP2PApprovals: [],
      p2pGrants: [],
    })
    await Promise.all([inflightList, inflightDetail])
    expect(
      getProjectsStoreSnapshot().projects.some((p) => p.hostId === 'mbp'),
    ).toBe(false)
    expect(
      getProjectsStoreSnapshot().detailsByKey['@mbp/vela-core'],
    ).toBeUndefined()

    // 4. Failed reportProjectPresenceView clears lastPresenceByKey so retry without force succeeds.
    reportProjectPresenceView('@mbp/vela-core', {
      view: 'channel',
      threadId: null,
      hasMainDraft: false,
    })
    await waitUntil(() => presenceCalls === 1, 'initial failed presence call')
    failPresence = false
    reportProjectPresenceView('@mbp/vela-core', {
      view: 'channel',
      threadId: null,
      hasMainDraft: false,
    })
    await waitUntil(
      () => presenceCalls === 2,
      'retried presence call after failure',
    )
    expect(presenceCalls).toBe(2)
  })

  test('forwards hostId on all remote RPC actions and enforces fail-closed local-only client guards', async () => {
    const seen: Array<{ method: string; params: Record<string, unknown> }> = []
    const record =
      (method: string, result: unknown = {}) =>
      async (params: Record<string, unknown>) => {
        seen.push({ method, params })
        return result
      }
    const remoteProj = makeProject('api', {
      hostId: 'mbp',
      hostName: 'MacBook Pro',
    })
    const fakeBridge = {
      createProject: record('createProject', remoteProj),
      updateProject: record('updateProject', remoteProj),
      archiveProject: record('archiveProject', remoteProj),
      deleteProject: record('deleteProject', { deleted: true }),
      info: record('info', {
        project: remoteProj,
        instructions: '',
        threads: [],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
      }),
      handoff: record('handoff'),
      spawn: record('spawn', { thread: makeThread('th-1') }),
      startProposedThread: record('startProposedThread', {}),
      resolve: record('resolve', makeThread('th-1', { status: 'done' })),
      reopen: record('reopen', makeThread('th-1', { status: 'working' })),
      steer: record('steer', { wokeThread: false }),
      wakeThread: record('wakeThread', { woken: true }),
      adoptTerminal: record('adoptTerminal', { thread: makeThread('th-2') }),
      message: record('message', { status: 'delivered' }),
      library: record('library', { nodes: [], removed: true }),
      routines: record('routines', { routines: [], deleted: true }),
      instructions: record('instructions', { content: 'rules' }),
      memory: record('memory', []),
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: fakeBridge },
    }

    await createProject({ name: 'API', hostId: 'mbp' })
    await updateProject('@mbp/api', { pinned: true })
    await archiveProject('@mbp/api')
    await handoffProjectMain('@mbp/api')
    await spawnProjectThread('@mbp/api', { title: 'Worker' })
    await startProposedThread('@mbp/api', 'prop-1', 'item-1')
    await resolveProjectThread('@mbp/api', 'th-1')
    await reopenProjectThread('@mbp/api', 'th-1')
    await steerProjectThread('@mbp/api', 'th-1', 'continue')
    await wakeProjectThread('@mbp/api', 'th-1')
    await sendP2PMessage({
      fromProjectSlug: '@mbp/api',
      toProjectSlug: '@mbp/web',
      mode: 'notify',
      body: 'sync',
    })
    await resolveP2PApproval('p2p-1', 'allow_once', '@mbp/api')
    await listProjectLibraryTree('@mbp/api')
    await uploadProjectLibraryFile('@mbp/api', {
      relativePath: 'spec.md',
      content: 'aGVsbG8=',
      encoding: 'base64',
    })
    await createProjectLibraryFolder('@mbp/api', 'docs')
    await readProjectLibraryFile('@mbp/api', 'spec.md')
    await removeProjectLibraryEntry('@mbp/api', 'spec.md')
    await listProjectRoutines('@mbp/api')
    await upsertProjectRoutine('@mbp/api', {
      name: 'Nightly',
      prompt: 'Check',
      enabled: true,
      trigger: { kind: 'cron', expression: '0 9 * * *' },
    })
    await deleteProjectRoutine('@mbp/api', 'rt-1')
    await runProjectRoutineNow('@mbp/api', 'rt-1')
    await readProjectInstructions('@mbp/api')
    await writeProjectInstructions('@mbp/api', 'be strict')
    await listProjectMemoryFiles({ layer: 'project', projectSlug: '@mbp/api' })
    await saveProjectMemoryEntry({
      layer: 'project',
      projectSlug: '@mbp/api',
      name: 'Rule',
      type: 'project',
      content: 'Keep tests green',
    })
    await quickAddProjectMemoryNote({
      layer: 'project',
      projectSlug: '@mbp/api',
      text: 'Remember this',
    })
    await deleteProjectMemoryEntry({
      layer: 'project',
      projectSlug: '@mbp/api',
      filename: 'rule.md',
    })
    await revokeProjectP2PGrant('@mbp/api', '@mbp/web')

    // Every single remote call passed hostId: 'mbp' and pure projectSlug without `@mbp/`!
    for (const call of seen) {
      expect(call.params.hostId).toBe('mbp')
      if (typeof call.params.projectSlug === 'string') {
        expect(call.params.projectSlug).not.toContain('@')
        expect(['api', 'web']).toContain(call.params.projectSlug)
      }
    }

    // Fail-closed local-only client guards reject remote calls BEFORE IPC.
    const countBeforeGuards = seen.length
    await expect(deleteProject('@mbp/api')).rejects.toThrow(/local host/i)
    await expect(
      linkProjectLibraryFolder('@mbp/api', '/tmp/local'),
    ).rejects.toThrow(/local projects/i)
    await expect(
      uploadProjectLibraryFile('@mbp/api', { sourcePath: '/tmp/secret.txt' }),
    ).rejects.toThrow(/inline content upload/i)
    await expect(
      adoptTerminalIntoProject({
        projectSlug: '@mbp/api',
        terminalAddress: 't-local-1',
      }),
    ).rejects.toThrow(/Cross-host terminal adoption/i)
    await expect(
      adoptTerminalIntoProject({
        projectSlug: '@mbp/api',
        terminalAddress: 'bridge:studio:t-remote-2',
      }),
    ).rejects.toThrow(/Cross-host terminal adoption/i)
    await expect(
      sendP2PMessage({
        fromProjectSlug: '@mbp/api',
        toProjectSlug: 'web',
        mode: 'notify',
        body: 'cross-host',
      }),
    ).rejects.toThrow(/Cross-host P2P messaging/i)
    await expect(
      sendP2PMessage({
        fromProjectSlug: '@mbp/api',
        toProjectSlug: '@studio/web',
        mode: 'ask',
        body: 'cross-host-remote',
      }),
    ).rejects.toThrow(/Cross-host P2P messaging/i)
    await expect(
      revokeProjectP2PGrant('@mbp/api', '@studio/web'),
    ).rejects.toThrow(/Cross-host P2P grant revocation/i)
    expect(seen).toHaveLength(countBeforeGuards)
  })

  test('in-flight stale loadProjectDetail never clobbers live thread_launched or startAllProposedThreads results', async () => {
    const proj = makeProject('vela-core', { name: 'Vela Core' })
    const th1 = makeThread('th-1', { title: 'Open Me' })
    const th2 = makeThread('th-2', { title: 'Immediate Alpha' })
    const resolvedProposal: ProjectThreadProposal = {
      id: 'prop-race',
      projectSlug: 'vela-core',
      status: 'resolved',
      createdAt: 1,
      updatedAt: 2,
      items: [
        {
          id: 'pi-1',
          title: 'Open Me',
          status: 'started',
          threadId: th1.id,
        },
        {
          id: 'pi-2',
          title: 'Immediate Alpha',
          status: 'started',
          threadId: th2.id,
        },
      ],
    }

    let infoCallCount = 0
    let staleInfo1: ReturnType<
      typeof createDeferred<ProjectThreadRef[]>
    > | null = null
    let staleInfo2: ReturnType<
      typeof createDeferred<ProjectThreadRef[]>
    > | null = null
    let latestServerThreads: ProjectThreadRef[] = []

    const bridge = {
      info: async () => {
        infoCallCount += 1
        let threads: ProjectThreadRef[]
        if (infoCallCount === 2 && staleInfo1) {
          threads = await staleInfo1.promise
        } else if (infoCallCount === 4 && staleInfo2) {
          threads = await staleInfo2.promise
        } else {
          threads = [...latestServerThreads]
        }
        return {
          project: proj,
          instructions: '',
          threads,
          pendingProposals: [],
          pendingP2PApprovals: [],
          p2pGrants: [],
        }
      },
      startAllProposedThreads: async () => {
        latestServerThreads = [th1, th2]
        return {
          proposal: resolvedProposal,
          started: [{ thread: th1 }, { thread: th2 }],
          failed: [],
        }
      },
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }

    // 1. Seed initial empty detail (info call #1)
    await loadProjectDetail('vela-core')
    expect(
      getProjectsStoreSnapshot().detailsByKey['vela-core']?.threads,
    ).toEqual([])

    // 2. Start stale info call #2 -> live thread_launched arrives mid-flight -> stale resolves with []
    staleInfo1 = createDeferred<ProjectThreadRef[]>()
    const inflight1 = loadProjectDetail('vela-core')
    latestServerThreads = [th1]
    applyProjectsBridgeEvent({
      type: 'thread_launched',
      projectSlug: 'vela-core',
      thread: th1,
    })
    expect(
      getProjectsStoreSnapshot().detailsByKey['vela-core']?.threads.map(
        (t) => t.id,
      ),
    ).toEqual(['th-1'])

    staleInfo1.resolve([])
    await inflight1
    expect(
      getProjectsStoreSnapshot().detailsByKey['vela-core']?.threads.map(
        (t) => t.id,
      ),
    ).toEqual(['th-1'])

    // 3. Start another stale info call (#4) -> startAllProposedThreads bypasses stale coalescing
    //    via force: true and applies started threads immediately; stale #4 resolving later is discarded.
    staleInfo2 = createDeferred<ProjectThreadRef[]>()
    const inflight2 = loadProjectDetail('vela-core')
    const batchRes = await startAllProposedThreads('vela-core', 'prop-race')
    expect(batchRes).toEqual({ startedCount: 2, failedCount: 0 })
    expect(
      getProjectsStoreSnapshot()
        .detailsByKey['vela-core']?.threads.map((t) => t.id)
        .sort(),
    ).toEqual(['th-1', 'th-2'])

    staleInfo2.resolve([th1])
    await inflight2
    expect(
      getProjectsStoreSnapshot()
        .detailsByKey['vela-core']?.threads.map((t) => t.id)
        .sort(),
    ).toEqual(['th-1', 'th-2'])
    expect(infoCallCount).toBe(5)
  })
})
