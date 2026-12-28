import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { generateSwiftFiles } from '../../../../scripts/generate-host-protocol.ts'
import {
  type BridgeServer,
  createBridgeServer,
} from '../../src/bridge/server.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectRuntime } from '../../src/main/projects/runtime.ts'
import { createHostServiceRouter } from '../../src/main/protocol-router/index.ts'
import { HOST_PROTOCOL_CONTRACTS } from '../../src/shared/protocol/index.ts'
import {
  isBridgeExposed,
  isExposureAllowed,
  isLocalElectronOnly,
  PROJECTS_METHODS,
} from '../../src/shared/protocol/methods.ts'
import { FakeHerdrCore } from '../herdr-fake-core.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '../..')

const activeBridges: BridgeServer[] = []
const activeCores: FakeHerdrCore[] = []
const activeRuntimes: ProjectRuntime[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function countFileLines(filePath: string): number {
  const raw = readFileSync(filePath, 'utf8')
  const newlines = raw.split('\n').length - 1
  return raw.endsWith('\n') ? newlines : newlines + 1
}

function collectTransitiveElectronImports(entryPaths: string[]): string[] {
  const visited = new Set<string>()
  const violations: string[] = []
  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const { importedFiles } = ts.preProcessFile(
      readFileSync(abs, 'utf8'),
      true,
      true,
    )
    for (const imported of importedFiles) {
      const spec = imported.fileName
      if (spec === 'electron' || spec.startsWith('electron/')) {
        violations.push(`${abs} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const base = resolve(dirname(abs), spec)
      const target = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        join(base, 'index.ts'),
      ].find((candidate) => existsSync(candidate))
      if (target) visit(target)
    }
  }
  for (const entry of entryPaths) visit(entry)
  return violations
}

afterEach(async () => {
  for (const bridge of activeBridges.splice(0)) await bridge.dispose()
  for (const runtime of activeRuntimes.splice(0)) await runtime.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Projects domain HostServiceRouter coverage, ceilings, and Electron-free isolation (Slice C3 + F2)', () => {
  test('all C3 + F2 split modules stay strictly < 550 lines and Electron-free', () => {
    const strict550Files = [
      'src/shared/protocol/projects-contract.ts',
      'src/shared/protocol/projects-schemas.ts',
      'src/shared/protocol/projects-wire-schemas.ts',
      'src/shared/protocol/projects-wire-resources.ts',
      'src/shared/protocol/projects-wire-results.ts',
      'src/main/projects/p2p-store.ts',
      'src/main/projects/p2p-delivery.ts',
      'src/main/projects/rpc-auth.ts',
      'src/main/projects/rpc-http.ts',
      'src/main/projects/rpc-server.ts',
      'src/main/projects/router-domain.ts',
      'src/main/projects/router-domain-resources.ts',
      'src/bridge/server.ts',
      'src/bridge/server-router.ts',
      'src/bridge/server-events.ts',
      'src/bridge/projects-bootstrap.ts',
    ]
    for (const rel of strict550Files) {
      const lines = countFileLines(resolve(DESKTOP_ROOT, rel))
      expect(
        lines,
        `${rel} must stay strictly < 550 lines (got ${lines})`,
      ).toBeLessThan(550)
    }
    expect(
      countFileLines(resolve(DESKTOP_ROOT, 'src/main/projects/p2p-gateway.ts')),
    ).toBeLessThanOrEqual(800)

    const electronFree = [
      ...strict550Files,
      'src/main/projects/p2p-gateway.ts',
      'src/main/projects/runtime.ts',
    ].map((rel) => resolve(DESKTOP_ROOT, rel))
    expect(collectTransitiveElectronImports(electronFree)).toEqual([])
  })

  test('projects domain mounts onto HostServiceRouter with exact F2 Bridge + Swift + project-token exposure matrix', async () => {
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

    const swiftProjectsFile = generateSwiftFiles().find((f) =>
      f.path.endsWith('ProjectsProtocol.generated.swift'),
    )
    expect(swiftProjectsFile).toBeDefined()
    const swiftContent = swiftProjectsFile!.content
    expect(swiftContent).toContain('enum ProjectsRpcMethod:')
    expect(swiftContent).not.toContain('case deleteProject')

    let projectTokenCount = 0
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
        expect(isLocalElectronOnly(spec.exposure)).toBe(true)
        expect(sharedRouter.canInvoke('projects', method, 'bridge')).toBe(false)
        await expect(
          sharedRouter.dispatch('projects', { method }, { caller: 'bridge' }),
        ).rejects.toMatchObject({ code: 'unauthorized' })
      }

      if (isExposureAllowed(spec.exposure, 'project-token')) {
        projectTokenCount++
        expect(
          sharedRouter.canInvoke('projects', method, 'project-token'),
        ).toBe(true)
      } else {
        expect(
          sharedRouter.canInvoke('projects', method, 'project-token'),
        ).toBe(false)
        await expect(
          sharedRouter.dispatch(
            'projects',
            { method },
            { caller: 'project-token', projectId: 'proj_any' },
          ),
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

    expect(projectTokenCount).toBe(17)
    expect(bridgeExposedCount).toBe(29)
    expect(localOnlyCount).toBe(1)

    // `projects.report` boundary validation & fail-closed caller handling:
    // - local-electron-only & bridge callers require projectSlug and threadId, valid summary, and non-archived project
    for (const caller of ['local-electron-only', 'bridge'] as const) {
      await expect(
        sharedRouter.dispatch(
          'projects',
          { method: 'report', summary: 'Missing slug and threadId' },
          { caller },
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' })
      await expect(
        sharedRouter.dispatch(
          'projects',
          {
            method: 'report',
            projectSlug: 'alpha',
            summary: 'Missing threadId',
          },
          { caller },
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' })
      await expect(
        sharedRouter.dispatch(
          'projects',
          {
            method: 'report',
            projectSlug: 'alpha',
            threadId: 'thr_1',
            summary: '   ',
          },
          { caller },
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' })
      await expect(
        sharedRouter.dispatch(
          'projects',
          {
            method: 'report',
            projectSlug: 'alpha',
            threadId: 'thr_1',
            summary: 'x'.repeat(2_001),
          },
          { caller },
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' })
    }

    // Defense in depth: even if invoked without ctx.authorize, router handler rejects role='main'
    // and spoofed threadId/projectSlug for project-token callers with 403 unauthorized.
    await expect(
      sharedRouter.dispatch(
        'projects',
        { method: 'report', summary: 'Main should fail closed' },
        {
          caller: 'project-token',
          projectId: 'proj_a',
          sender: {
            tokenId: 'ptok_main',
            projectId: 'proj_a',
            projectSlug: 'alpha',
            threadId: 'main_1',
            role: 'main',
            issuedAt: Date.now(),
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'unauthorized', statusCode: 403 })

    await expect(
      sharedRouter.dispatch(
        'projects',
        {
          method: 'report',
          threadId: 'thr_other',
          summary: 'Spoofed thread should fail closed',
        },
        {
          caller: 'project-token',
          projectId: 'proj_a',
          sender: {
            tokenId: 'ptok_thr',
            projectId: 'proj_a',
            projectSlug: 'alpha',
            threadId: 'thr_self',
            role: 'thread',
            issuedAt: Date.now(),
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'unauthorized', statusCode: 403 })
  })
})
