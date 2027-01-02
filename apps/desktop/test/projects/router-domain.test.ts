import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { generateSwiftFiles } from '../../../../scripts/generate-host-protocol.ts'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../../src/bridge/server.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectRuntime } from '../../src/main/projects/runtime.ts'
import { createHostServiceRouter } from '../../src/main/protocol-router/index.ts'
import { HOST_PROTOCOL_CONTRACTS } from '../../src/shared/protocol/index.ts'
import {
  isBridgeExposed,
  PROJECTS_METHODS,
} from '../../src/shared/protocol/methods.ts'
import { FakeHerdrCore } from '../herdr-fake-core.ts'
import { createTempDirTracker } from '../support/fixtures.ts'

const activeBridges: BridgeServerHandle[] = []
const activeCores: FakeHerdrCore[] = []
const activeRuntimes: ProjectRuntime[] = []
const tempDirs = createTempDirTracker()
const makeTempDir = (prefix: string) =>
  tempDirs.makeTempDir(prefix, { realpath: true })

afterEach(async () => {
  for (const bridge of activeBridges.splice(0)) await bridge.dispose()
  for (const runtime of activeRuntimes.splice(0)) await runtime.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  tempDirs.cleanup()
})

describe('Projects domain HostServiceRouter coverage', () => {
  test('projects domain mounts onto HostServiceRouter with exact Bridge + Swift exposure matrix', async () => {
    const homeDir = makeTempDir('vp-rcov-')
    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()

    const projectRuntime = new ProjectRuntime({
      herdr: {
        worktreeService: new GitWorktreeService({ home: homeDir }),
        client: {
          getSnapshot: () => ({
            connection: 'disconnected',
            socketPath: core.socketPath,
            version: '0.1.23',
            coreName: 'local',
            features: [],
            terminals: [],
            machines: [],
            docs: {},
            templates: [],
            herdrAppAvailable: false,
            sessionTitles: {},
          }),
          run: async () => {
            throw new Error('unused')
          },
          get: async () => {
            throw new Error('unused')
          },
          label: async () => {
            throw new Error('unused')
          },
        },
        subscribeSnapshot: () => () => {},
      },
      paths: { agentDir: join(homeDir, 'agent') },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    activeRuntimes.push(projectRuntime)

    const sharedRouter = createHostServiceRouter()
    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'F2 Router Cov Host',
      router: sharedRouter,
      projectRuntime,
      configOptions: { configPath: join(homeDir, 'bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home: homeDir },
      userDataDir: homeDir,
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(bridge)

    const contract = HOST_PROTOCOL_CONTRACTS.projects
    expect(Object.keys(contract.methods)).toEqual([...PROJECTS_METHODS])
    expect(sharedRouter.hasDomain('projects')).toBe(true)

    const generatedFiles = generateSwiftFiles()
    const swiftProjectsFile = generatedFiles.find((f) =>
      f.path.endsWith('ProjectsProtocol.generated.swift'),
    )
    expect(swiftProjectsFile).toBeDefined()
    const swiftContent = swiftProjectsFile!.content
    expect(swiftContent).toContain('enum ProjectsRpcMethod:')
    expect(swiftContent).toContain('enum ProjectsScopeRequest:')
    expect(swiftContent).toContain('public extension BridgeRPCClientHost')
    expect(swiftContent).not.toContain('case deleteProject')
    expect(swiftContent).not.toContain('case libraryLinkFolder')
    expect(swiftContent).not.toContain('case libraryUnlinkFolder')
    expect(swiftContent).not.toContain('sourcePath:')

    const swiftByFilename = new Map(
      generatedFiles.map((f) => [f.path.split('/').pop()!, f.content]),
    )
    expect(swiftByFilename.get('BridgeProtocol.generated.swift')).toContain(
      'public protocol BridgeRPCClientHost',
    )
    expect(swiftByFilename.get('BridgeProtocol.generated.swift')).toContain(
      'public enum BridgeScopeRequest:',
    )
    expect(swiftByFilename.get('BridgeProtocol.generated.swift')).toContain(
      'public enum UIScopeRequest:',
    )
    expect(swiftByFilename.get('WorkspaceProtocol.generated.swift')).toContain(
      'enum WorkspaceScopeRequest:',
    )
    expect(swiftByFilename.get('HerdrProtocol.generated.swift')).toContain(
      'enum HerdrScopeRequest:',
    )
    expect(swiftByFilename.get('UsageProtocol.generated.swift')).toContain(
      'enum UsageScopeRequest:',
    )

    let bridgeExposedCount = 0
    let localOnlyCount = 0

    for (const [method, spec] of Object.entries(contract.methods)) {
      expect(
        sharedRouter.canInvoke('projects', method, 'local-electron-only'),
      ).toBe(true)

      if (isBridgeExposed(spec.exposure)) {
        bridgeExposedCount++
        expect(sharedRouter.canInvoke('projects', method, 'bridge')).toBe(true)
        expect(swiftContent).toContain(`case ${method}`)
      } else {
        localOnlyCount++
        expect(isBridgeExposed(spec.exposure)).toBe(false)
        expect(sharedRouter.canInvoke('projects', method, 'bridge')).toBe(false)
        await expect(
          sharedRouter.dispatch('projects', { method }, { caller: 'bridge' }),
        ).rejects.toMatchObject({ code: 'unauthorized' })
      }
    }

    // Desktop-local host filesystem operations under `library` fail closed for Bridge callers.
    for (const forbidden of [
      { method: 'library', action: 'linkFolder', hostPath: '/tmp' },
      { method: 'library', action: 'unlinkFolder', idOrTarget: 'lnk_1' },
      { method: 'library', action: 'upload', sourcePath: '/etc/hosts' },
      {
        method: 'library',
        action: 'registerArtifact',
        relativePath: 'secret.txt',
        sourcePath: '/etc/hosts',
        sourceThreadId: 'thr_1',
      },
      { method: 'library', action: 'removeEntry', targetPath: '@linked/foo' },
    ]) {
      await expect(
        sharedRouter.dispatch('projects', forbidden, { caller: 'bridge' }),
      ).rejects.toMatchObject({ code: 'unauthorized' })
    }

    expect(bridgeExposedCount).toBe(39)
    expect(localOnlyCount).toBe(1)

    // Removed legacy #1300 / #1480 methods (`report`, `pendingMainUpdates`, `propose`) fail closed for all callers.
    for (const removed of [
      { method: 'report', summary: 'Removed method' },
      { method: 'pendingMainUpdates', action: 'list', projectSlug: 'alpha' },
      { method: 'propose', projectSlug: 'alpha', proposals: [{ title: 'X' }] },
    ]) {
      for (const caller of ['local-electron-only', 'bridge'] as const) {
        await expect(
          sharedRouter.dispatch('projects', removed, { caller }),
        ).rejects.toMatchObject({ code: 'invalid_request' })
      }
    }

    // Projects v3 message/subscription/presence RPCs are exposed to local + bridge callers.
    for (const v3Method of [
      'listMessages',
      'sendMessage',
      'stopTurn',
      'promoteQueuedMessage',
      'cancelQueuedMessage',
      'listRewindPoints',
      'previewRewind',
      'rewindMessage',
      'listSubscriptions',
      'setPresenceView',
    ] as const) {
      expect(sharedRouter.canInvoke('projects', v3Method, 'bridge')).toBe(true)
      expect(
        sharedRouter.canInvoke('projects', v3Method, 'local-electron-only'),
      ).toBe(true)
    }

    // projects.info returns pending proposals + resolved proposals with failed items, excluding settled proposals.
    const repoPath = makeTempDir('vp-info-repo-')
    await projectRuntime.createProject({
      name: 'Info Actionable',
      slug: 'info-actionable',
      goal: 'Verify actionable proposal hydration',
      repos: [{ id: 'repo-1', path: repoPath, defaultBranch: 'main' }],
    })
    const pendingProp = await projectRuntime.proposeThreads('info-actionable', [
      { title: 'Pending', prompt: 'Do pending' },
    ])
    const failedProp = await projectRuntime.proposeThreads('info-actionable', [
      { title: 'Failed', prompt: 'Do failed' },
    ])
    await projectRuntime.store.mutateProposals('info-actionable', (list) => ({
      next: list.map((p) =>
        p.id === failedProp.id
          ? {
              ...p,
              status: 'resolved' as const,
              items: p.items.map((item) => ({
                ...item,
                status: 'failed' as const,
                error: 'spawn boom',
              })),
            }
          : p,
      ),
      result: undefined,
    }))
    const settledProp = await projectRuntime.proposeThreads('info-actionable', [
      { title: 'Settled', prompt: 'Do settled' },
    ])
    await projectRuntime.dismissProposedThread(
      'info-actionable',
      settledProp.id,
    )

    const info = (await sharedRouter.dispatch(
      'projects',
      { method: 'info', projectSlug: 'info-actionable' },
      { caller: 'local-electron-only' },
    )) as { pendingProposals: Array<{ id: string }> }
    expect(info.pendingProposals.map((p) => p.id).sort()).toEqual(
      [pendingProp.id, failedProp.id].sort(),
    )
  })
})
