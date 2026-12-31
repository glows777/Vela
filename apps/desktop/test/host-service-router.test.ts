import { afterEach, describe, expect, mock, test } from 'bun:test'
import { execFile } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import ts from 'typescript'
import { z } from 'zod'
import * as realSetupHooks from '../../../packages/vela/src/cli/setup-hooks.ts'
import { generateSwiftFiles } from '../../../scripts/generate-host-protocol.ts'
import { createBridgeUiCompiler } from '../src/bridge/intelligent-ui.ts'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../src/bridge/server.ts'
import { OpenArtifactsClient } from '../src/main/artifacts/open-artifacts-client.ts'
import { createArtifactRegistry } from '../src/main/artifacts/registry.ts'
import { createArtifactWorkspaceProxy } from '../src/main/artifacts/workspace-proxy.ts'
import {
  createIntelligentUiPool,
  type IntelligentUiPool,
} from '../src/main/intelligent-ui/pool.ts'
import {
  createHeadlessArtifactTextReader,
  createHostServiceRouter,
  type HostServiceRouter,
  registerArtifactsDomain,
  registerModelsDomain,
  registerOpenArtifactsDomain,
  registerUiDomain,
} from '../src/main/protocol-router/index.ts'
import { registerIntegrationsDomain } from '../src/main/protocol-router/integrations-domain.ts'
import { createContractMethodProxy } from '../src/preload/contract-proxy.ts'
import { createPoolMdxPreviewRenderer } from '../src/shared/intelligent-ui/mdx-preview.ts'
import {
  defineRpcContract,
  parseContractRequest,
} from '../src/shared/protocol/contract.ts'
import { HOST_PROTOCOL_CONTRACTS } from '../src/shared/protocol/index.ts'
import { isBridgeExposed } from '../src/shared/protocol/methods.ts'
import {
  FakeHerdrCore,
  makeTerminalRecord,
  waitFor,
} from './herdr-fake-core.ts'

mock.module('@glows777/vela/internal/cli/setup-hooks', () => realSetupHooks)
const { IntegrationsService } = await import(
  '../src/main/integrations/service.ts'
)

const DESKTOP_ROOT = resolve(import.meta.dir, '..')
const execFileAsync = promisify(execFile)

const activeBridges: BridgeServerHandle[] = []
const activeCores: FakeHerdrCore[] = []
const activeSockets: WebSocket[] = []
const activePools: IntelligentUiPool[] = []
const activeOaClients: OpenArtifactsClient[] = []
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
    const source = readFileSync(abs, 'utf8')
    const { importedFiles } = ts.preProcessFile(source, true, true)
    for (const imported of importedFiles) {
      const spec = imported.fileName
      if (spec === 'electron' || spec.startsWith('electron/')) {
        violations.push(`${abs} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const base = resolve(dirname(abs), spec)
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        join(base, 'index.ts'),
      ]
      const target = candidates.find((candidate) => existsSync(candidate))
      if (target) visit(target)
    }
  }

  for (const entry of entryPaths) visit(entry)
  return violations
}

function collectRuntimeZodImports(entryPaths: string[]): string[] {
  const visited = new Set<string>()
  const violations: string[] = []

  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const source = readFileSync(abs, 'utf8')
    const sf = ts.createSourceFile(abs, source, ts.ScriptTarget.Latest, true)
    const inspect = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text
        let typeOnly = ts.isExportDeclaration(node) && node.isTypeOnly
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause
          typeOnly =
            Boolean(clause?.isTypeOnly) ||
            Boolean(
              clause &&
                !clause.name &&
                clause.namedBindings &&
                ts.isNamedImports(clause.namedBindings) &&
                clause.namedBindings.elements.length > 0 &&
                clause.namedBindings.elements.every((el) => el.isTypeOnly),
            )
        }
        if (!typeOnly) {
          if (spec === 'zod' || spec.startsWith('zod/')) {
            violations.push(`${abs} -> ${spec}`)
          } else if (spec.startsWith('.')) {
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
      }
      ts.forEachChild(node, inspect)
    }
    inspect(sf)
  }

  for (const entry of entryPaths) visit(entry)
  return violations
}

function extractSwiftEnumCases(
  swiftSource: string,
  enumName: string,
): string[] {
  const startPattern = new RegExp(
    `enum\\s+${enumName}\\s*:[^{]*\\{([\\s\\S]*?)\\n\\s*\\}`,
  )
  const match = startPattern.exec(swiftSource)
  if (!match) return []
  const body = match[1]!
  const cases: string[] = []
  for (const line of body.split('\n')) {
    const m = /^\s*case\s+`?([A-Za-z0-9_]+)`?(?:\s*=\s*"([^"]+)")?/.exec(line)
    if (!m) continue
    cases.push(m[2] ?? m[1]!)
  }
  return cases
}

type WsRes =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string } }

async function openRawWsClient(bridge: BridgeServerHandle): Promise<{
  request(scope: string, payload: Record<string, unknown>): Promise<WsRes>
  close(): Promise<void>
}> {
  const wsUrl = `${bridge.baseUrl.replace(/^http/, 'ws')}/v1/ws`
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${bridge.config.token}` },
  } as unknown as string[])
  activeSockets.push(ws)

  const pending = new Map<string, (res: WsRes) => void>()
  let seq = 0

  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    const parsed = JSON.parse(event.data) as Record<string, unknown>
    if (parsed.type === 'res' && typeof parsed.id === 'string') {
      const resolveFn = pending.get(parsed.id)
      if (!resolveFn) return
      pending.delete(parsed.id)
      resolveFn(
        parsed.ok === true
          ? { ok: true, data: parsed.data }
          : {
              ok: false,
              error: parsed.error as { code: string; message: string },
            },
      )
    }
  })

  await new Promise<void>((resolveOpen, rejectOpen) => {
    const timer = setTimeout(
      () => rejectOpen(new Error('WS connect timeout')),
      5000,
    )
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer)
        resolveOpen()
      },
      { once: true },
    )
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer)
        rejectOpen(new Error('WS connect error'))
      },
      { once: true },
    )
  })

  return {
    request(scope: string, payload: Record<string, unknown>): Promise<WsRes> {
      const id = `cov-${++seq}`
      return new Promise<WsRes>((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectReq(
            new Error(`Timeout waiting for ${scope}.${String(payload.method)}`),
          )
        }, 5000)
        pending.set(id, (res) => {
          clearTimeout(timer)
          resolveReq(res)
        })
        ws.send(JSON.stringify({ type: 'req', id, scope, payload }))
      })
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return
      await new Promise<void>((resolveClose) => {
        const timer = setTimeout(resolveClose, 1000)
        ws.addEventListener(
          'close',
          () => {
            clearTimeout(timer)
            resolveClose()
          },
          { once: true },
        )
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
      // Ignore already-closed sockets.
    }
  }
  for (const bridge of activeBridges.splice(0)) {
    await bridge.dispose()
  }
  for (const pool of activePools.splice(0)) {
    await pool.dispose()
  }
  for (const client of activeOaClients.splice(0)) {
    await client.dispose()
  }
  for (const core of activeCores.splice(0)) {
    await core.close()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Slice H3: HostServiceRouter, generic preload proxy, hub ceilings, and 100% Bridge + Swift coverage', () => {
  test('all 5 permanent single-core hubs and every new vertical split stay strictly < 550 lines', () => {
    const permanentHubs = [
      'src/shared/protocol/herdr-contract.ts',
      'src/shared/herdr.ts',
      'src/main/herdr/ipc-dispatch.ts',
      'src/main/herdr/runtime.ts',
      'src/bridge/server.ts',
    ]
    const splitFiles = [
      'src/shared/protocol/herdr-core-contract.ts',
      'src/shared/protocol/herdr-transcript-contract.ts',
      'src/shared/protocol/herdr-model-contract.ts',
      'src/shared/protocol/herdr-ops-rewind-contract.ts',
      'src/shared/protocol/ui-contract.ts',
      'src/shared/protocol/integrations-contract.ts',
      'src/shared/protocol/models-contract.ts',
      'src/shared/protocol/artifacts-contract.ts',
      'src/shared/protocol/open-artifacts-contract.ts',
      'src/shared/protocol/projects-contract.ts',
      'src/shared/protocol/projects-schemas.ts',
      'src/shared/protocol/projects-wire-schemas.ts',
      'src/shared/protocol/projects-wire-resources.ts',
      'src/shared/protocol/projects-wire-results.ts',
      'src/shared/herdr-types.ts',
      'src/shared/herdr-helpers.ts',
      'src/main/herdr/attach-registry.ts',
      'src/main/herdr/dispatch-types.ts',
      'src/main/herdr/dispatch-core.ts',
      'src/main/herdr/dispatch-transcript.ts',
      'src/main/herdr/dispatch-ops-rewind.ts',
      'src/main/herdr/runtime-services.ts',
      'src/main/protocol-router/router.ts',
      'src/main/protocol-router/domains.ts',
      'src/main/protocol-router/integrations-domain.ts',
      'src/main/protocol-router/models-domain.ts',
      'src/main/protocol-router/artifacts-domain.ts',
      'src/main/protocol-router/open-artifacts-domain.ts',
      'src/main/protocol-router/index.ts',
      'src/main/projects/router-domain.ts',
      'src/main/projects/router-domain-resources.ts',
      'src/bridge/server-router.ts',
      'src/bridge/server-events.ts',
      'src/bridge/server-http.ts',
      'src/bridge/projects-bootstrap.ts',
      'src/preload/contract-proxy.ts',
    ]
    for (const rel of [...permanentHubs, ...splitFiles]) {
      const lines = countFileLines(resolve(DESKTOP_ROOT, rel))
      expect(
        lines,
        `${rel} must stay strictly < 550 lines (got ${lines})`,
      ).toBeLessThan(550)
    }
  })

  test('protocol-router, herdr dispatch/runtime, and bridge have zero Electron imports; preload has zero runtime zod imports', () => {
    const electronFreeEntries = [
      'src/main/protocol-router/index.ts',
      'src/main/protocol-router/router.ts',
      'src/main/protocol-router/domains.ts',
      'src/main/protocol-router/integrations-domain.ts',
      'src/main/protocol-router/models-domain.ts',
      'src/main/protocol-router/artifacts-domain.ts',
      'src/main/protocol-router/open-artifacts-domain.ts',
      'src/main/herdr/runtime.ts',
      'src/main/herdr/runtime-services.ts',
      'src/main/herdr/ipc-dispatch.ts',
      'src/bridge/server.ts',
      'src/bridge/server-router.ts',
      'src/bridge/server-events.ts',
      'src/bridge/server-http.ts',
      'src/bridge/projects-bootstrap.ts',
      'src/bridge/intelligent-ui.ts',
      'src/main/projects/router-domain.ts',
      'src/main/remote-hosts/contract-router.ts',
      'src/main/remote-hosts/herdr-proxy.ts',
      'src/main/remote-hosts/herdr-sender-state.ts',
      'src/main/remote-hosts/projects-router.ts',
      'src/main/remote-hosts/snapshot-overlay.ts',
      'src/main/remote-hosts/event-normalizer.ts',
      'src/shared/protocol/routing.ts',
      'src/shared/protocol/preload-specs.ts',
    ].map((rel) => resolve(DESKTOP_ROOT, rel))
    expect(collectTransitiveElectronImports(electronFreeEntries)).toEqual([])

    const preloadEntries = [
      'src/preload/contract-proxy.ts',
      'src/preload/herdr.ts',
      'src/preload/workspace-inspector.ts',
      'src/preload/integrations.ts',
      'src/preload/models-config.ts',
      'src/preload/artifacts.ts',
      'src/preload/open-artifacts.ts',
      'src/preload/intelligent-ui.ts',
      'src/preload/usage.ts',
      'src/shared/protocol/routing.ts',
      'src/shared/protocol/preload-specs.ts',
    ].map((rel) => resolve(DESKTOP_ROOT, rel))
    expect(collectRuntimeZodImports(preloadEntries)).toEqual([])
  })

  test('100% of non-local-electron-only methods are routable on HostServiceRouter + Mobile Bridge + Swift codegen, and 100% of local-electron-only methods are rejected by Bridge', async () => {
    const homeDir = makeTempDir('vela-h3-cov-home-')
    const repoDir = makeTempDir('vela-h3-cov-repo-')
    await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    })
    await execFileAsync('git', ['config', 'user.name', 'Test User'], {
      cwd: repoDir,
    })
    writeFileSync(join(repoDir, 'hello.txt'), 'hello router\n', 'utf8')
    await execFileAsync('git', ['add', 'hello.txt'], { cwd: repoDir })
    await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

    const core = new FakeHerdrCore()
    activeCores.push(core)
    core.terminals.set('t1', makeTerminalRecord('t1', { cwd: repoDir }))
    await core.listen()

    // Share one HostServiceRouter across local-electron-only `integrations` AND Mobile Bridge.
    const sharedRouter: HostServiceRouter = createHostServiceRouter()
    const integrationsService = new IntegrationsService({
      home: homeDir,
      env: { HOME: homeDir },
      platform: 'darwin',
    })
    const integrationsHandle = registerIntegrationsDomain(
      sharedRouter,
      integrationsService,
    )

    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'H3 Coverage Host',
      router: sharedRouter,
      configOptions: { configPath: join(homeDir, 'mobile-bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home: homeDir },
      userDataDir: homeDir,
      velaAgentDir: join(homeDir, 'agent'),
      enableProjects: true,
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(bridge)
    expect(bridge.router).toBe(sharedRouter)
    expect(bridge.isProjectsEnabled()).toBe(true)

    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3000,
      'bridge connected to fake hc',
    )

    const client = await openRawWsClient(bridge)

    // Collect generated Swift RPC method enums directly from `scripts/generate-host-protocol.ts`.
    const swiftFiles = generateSwiftFiles()
    const swiftEnum = (suffix: string, name: string) =>
      new Set(
        extractSwiftEnumCases(
          swiftFiles.find((f) => f.path.endsWith(suffix))!.content,
          name,
        ),
      )
    const swiftByScope: Record<string, Set<string>> = {
      bridge: swiftEnum('BridgeProtocol.generated.swift', 'BridgeRpcMethod'),
      ui: swiftEnum('BridgeProtocol.generated.swift', 'UiRpcMethod'),
      workspace: swiftEnum(
        'WorkspaceProtocol.generated.swift',
        'WorkspaceRpcMethod',
      ),
      herdr: swiftEnum('HerdrProtocol.generated.swift', 'HerdrRpcMethod'),
      projects: swiftEnum(
        'ProjectsProtocol.generated.swift',
        'ProjectsRpcMethod',
      ),
      usage: swiftEnum('UsageProtocol.generated.swift', 'UsageRpcMethod'),
      models: swiftEnum('BridgeProtocol.generated.swift', 'ModelsRpcMethod'),
      artifacts: swiftEnum(
        'BridgeProtocol.generated.swift',
        'ArtifactsRpcMethod',
      ),
      openArtifacts: swiftEnum(
        'BridgeProtocol.generated.swift',
        'OpenArtifactsRpcMethod',
      ),
    }

    const bridgeExposedCount = { total: 0 }
    const localOnlyCount = { total: 0 }

    for (const [scope, contract] of Object.entries(HOST_PROTOCOL_CONTRACTS)) {
      const routerBridgeMethods = new Set(
        sharedRouter
          .listMethods({ scope, caller: 'bridge' })
          .map((m) => m.method),
      )

      for (const [method, spec] of Object.entries(contract.methods)) {
        // Every method must be registered on the shared router for local Electron callers.
        expect(
          sharedRouter.canInvoke(scope, method, 'local-electron-only'),
          `${scope}.${method} must be invokable from local-electron-only`,
        ).toBe(true)

        if (isBridgeExposed(spec.exposure)) {
          bridgeExposedCount.total++

          // (a) Registered & routable on HostServiceRouter for 'bridge' caller.
          expect(
            sharedRouter.canInvoke(scope, method, 'bridge'),
            `${scope}.${method} must be invokable on HostServiceRouter for bridge`,
          ).toBe(true)
          expect(routerBridgeMethods.has(method)).toBe(true)

          // (b) Routable through Mobile Bridge WS (must NEVER return unauthorized or unsupported method/scope).
          const wsRes = await client.request(scope, { method })
          if (!wsRes.ok) {
            expect(
              wsRes.error.code,
              `${scope}.${method} over Bridge must not fail with unauthorized`,
            ).not.toBe('unauthorized')
            expect(
              wsRes.error.message,
              `${scope}.${method} over Bridge must be a recognized method`,
            ).not.toMatch(/Unsupported .* method/i)
            expect(
              wsRes.error.message,
              `${scope}.${method} over Bridge must be a recognized scope`,
            ).not.toMatch(/Unsupported request scope/i)
          }

          // (c) Present in scripts/generate-host-protocol.ts Swift output.
          expect(
            swiftByScope[scope]?.has(method),
            `${scope}.${method} must be emitted in Swift generated protocol`,
          ).toBe(true)
        } else {
          expect(isBridgeExposed(spec.exposure)).toBe(false)
          localOnlyCount.total++

          // Local-only methods must NOT be authorized for 'bridge'.
          expect(sharedRouter.canInvoke(scope, method, 'bridge')).toBe(false)
          expect(routerBridgeMethods.has(method)).toBe(false)

          // Explicitly REJECTED by HostServiceRouter for 'bridge' caller.
          await expect(
            sharedRouter.dispatch(scope, { method }, { caller: 'bridge' }),
          ).rejects.toMatchObject({ code: 'unauthorized' })

          // Explicitly REJECTED by Mobile Bridge WS with code: 'unauthorized'.
          const wsRes = await client.request(scope, {
            method,
            ...(scope === 'herdr' ? { terminal: 't1' } : {}),
          })
          expect(wsRes.ok).toBe(false)
          if (!wsRes.ok) {
            expect(
              wsRes.error.code,
              `local-electron-only ${scope}.${method} must be rejected with unauthorized over Bridge WS`,
            ).toBe('unauthorized')
          }

          // Absent from Swift generated RPC method enums.
          expect(swiftByScope[scope]?.has(method) ?? false).toBe(false)
        }
      }
    }

    expect(bridgeExposedCount.total).toBeGreaterThanOrEqual(105)
    expect(localOnlyCount.total).toBeGreaterThanOrEqual(15)

    // Local-only Herdr rename/worktree mutations remain local-only and fail closed over Bridge WS.
    for (const method of [
      'renameSpace',
      'listWorktreeBranches',
      'inspectWorktree',
      'removeWorktree',
      'lookupWorktreePr',
      'checkoutPrWorktree',
    ]) {
      expect(sharedRouter.canInvoke('herdr', method, 'bridge')).toBe(false)
      expect(
        sharedRouter.canInvoke('herdr', method, 'local-electron-only'),
      ).toBe(true)
    }

    // Removed dead Bridge RPCs must be rejected as invalid requests over Bridge WS.
    for (const [scope, method] of [
      ['models', 'upsertProvider'],
      ['models', 'listDrivers'],
      ['models', 'setDefaultDriver'],
      ['projects', 'propose'],
    ] as const) {
      const removed = await client.request(scope, { method })
      expect(removed.ok).toBe(false)
      if (!removed.ok) expect(removed.error.code).toBe('invalid_request')
    }

    // Desktop-only local filesystem library mutations MUST fail closed with unauthorized over Bridge WS.
    for (const restricted of [
      { method: 'library', action: 'linkFolder', hostPath: repoDir },
      { method: 'library', action: 'unlinkFolder', idOrTarget: 'lnk_1' },
      { method: 'library', action: 'upload', sourcePath: '/etc/hosts' },
      {
        method: 'library',
        action: 'registerArtifact',
        relativePath: 'x.md',
        sourcePath: '/etc/hosts',
        sourceThreadId: 'thr_1',
      },
      { method: 'library', action: 'removeEntry', targetPath: '@linked/docs' },
    ]) {
      const denied = await client.request('projects', restricted)
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.error.code).toBe('unauthorized')
    }

    // Verify local-electron-only methods SUCCEED through the exact same shared router when called locally.
    const localBadge = (await sharedRouter.dispatch(
      'integrations',
      { method: 'getBadge' },
      { caller: 'local-electron-only' },
    )) as { outdatedCount: number }
    expect(localBadge.outdatedCount).toBe(0)

    // Verify live Wave A/B/C + Worktree + Workspace + Bridge + UI + Projects execution over Bridge WS.
    const smokeCalls: Array<[string, Record<string, unknown>]> = [
      ['herdr', { method: 'getSnapshot' }],
      ['herdr', { method: 'getSettings' }],
      ['herdr', { method: 'listArchivedChats' }],
      ['herdr', { method: 'listRewindPoints', terminal: 't1' }],
      ['herdr', { method: 'getPermissionState', terminal: 't1' }],
      ['herdr', { method: 'listCommands', terminal: 't1' }],
      ['herdr', { method: 'setDraftTerminals', terminals: ['t1'] }],
      [
        'workspace',
        { method: 'gitStatus', target: { kind: 'herdr', address: 't1' } },
      ],
      ['ui', { method: 'compile', source: 'return (<Text>router ok</Text>)' }],
      ['bridge', { method: 'getBridgeInfo' }],
      ['projects', { method: 'listProjects' }],
      ['usage', { method: 'getPreferences' }],
      ['usage', { method: 'getStats', period: 'week' }],
      ['models', { method: 'getState' }],
      ['models', { method: 'listVelaModels' }],
      ['artifacts', { method: 'list' }],
      ['openArtifacts', { method: 'getStatus' }],
    ]
    for (const [scope, payload] of smokeCalls) {
      const res = await client.request(scope, payload)
      expect(res.ok, `${scope}.${String(payload.method)} should succeed`).toBe(
        true,
      )
    }

    await client.close()
    integrationsHandle.dispose()
  }, 15_000)

  test('enforces declarative bridge vs local-electron-only exposure and clean domain mounting/disposal', async () => {
    const router = createHostServiceRouter()
    const projectsContract = defineRpcContract({
      scope: 'projects',
      channel: 'vela:projects:request',
      label: 'Projects IPC',
      methods: {
        listThreads: {
          exposure: ['local-electron-only', 'bridge'] as const,
          params: z.object({
            method: z.literal('listThreads'),
            projectId: z.string(),
          }),
          result: z.array(z.string()),
        },
        deleteProject: {
          exposure: 'bridge' as const,
          params: z.object({
            method: z.literal('deleteProject'),
            projectId: z.string(),
          }),
          result: z.boolean(),
        },
        revealInFinder: {
          exposure: 'local-electron-only' as const,
          params: z.object({
            method: z.literal('revealInFinder'),
            projectId: z.string(),
          }),
          result: z.void(),
        },
      },
    })

    const handle = router.registerDomain({
      contract: projectsContract,
      handler: (req) => {
        if (req.method === 'listThreads') return [`${req.projectId}:t1`]
        if (req.method === 'deleteProject') return true
        return undefined
      },
    })

    // bridge caller: allowed on bridge-exposed methods, rejected on local-electron-only.
    expect(
      await router.dispatch(
        'projects',
        { method: 'listThreads', projectId: 'proj-alpha' },
        { caller: 'bridge' },
      ),
    ).toEqual(['proj-alpha:t1'])
    expect(
      await router.dispatch(
        'projects',
        { method: 'deleteProject', projectId: 'proj-alpha' },
        { caller: 'bridge' },
      ),
    ).toBe(true)
    await expect(
      router.dispatch(
        'projects',
        { method: 'revealInFinder', projectId: 'proj-alpha' },
        { caller: 'bridge' },
      ),
    ).rejects.toMatchObject({ code: 'unauthorized' })

    // local-electron-only caller: full access to all exposures.
    expect(
      await router.dispatch(
        'projects',
        { method: 'revealInFinder', projectId: 'proj-alpha' },
        { caller: 'local-electron-only' },
      ),
    ).toBeUndefined()

    // Duplicate registration fails loudly unless replace: true; dispose cleans up cleanly.
    expect(() =>
      router.registerDomain({
        contract: projectsContract,
        handler: () => null,
      }),
    ).toThrow(/already registered/)

    handle.dispose()
    expect(router.hasDomain('projects')).toBe(false)
    expect(router.listDomains()).toEqual([])
  })

  test('createContractMethodProxy produces contextBridge-safe plain method tables with exact wire payloads', async () => {
    const sent: Array<Record<string, unknown>> = []
    const invoke = async <TResult = unknown>(
      request: Record<string, unknown> & { method: string },
    ): Promise<TResult> => {
      sent.push(request)
      return request as TResult
    }

    type SampleBridge = {
      ping(): Promise<unknown>
      rename(terminal: string, title: string): Promise<unknown>
      markSeen(terminal: string, again?: boolean): Promise<unknown>
      setActiveTerminal(terminal: string | null): Promise<unknown>
      readScreen(
        terminal: string,
        opts?: { styled?: boolean },
      ): Promise<unknown>
    }
    type SampleReq =
      | { method: 'ping' }
      | { method: 'rename'; terminal: string; title: string }
      | { method: 'markSeen'; terminal: string; again?: boolean }
      | { method: 'setActiveTerminal'; terminal: string | null }
      | { method: 'readScreen'; terminal: string; styled?: boolean }

    const proxy = createContractMethodProxy<SampleBridge, SampleReq>(invoke, {
      ping: [],
      rename: ['terminal', 'title'],
      markSeen: ['terminal', 'again'],
      setActiveTerminal: ['terminal'],
      readScreen: (terminal, opts) => {
        const styled = (opts as { styled?: boolean } | undefined)?.styled
        return { terminal, ...(styled !== undefined ? { styled } : {}) }
      },
    })

    // Plain enumerable own-property object (safe for Electron contextBridge.exposeInMainWorld).
    expect(Object.keys(proxy).sort()).toEqual([
      'markSeen',
      'ping',
      'readScreen',
      'rename',
      'setActiveTerminal',
    ])

    await proxy.ping()
    await proxy.rename('t1', 'Demo')
    await proxy.markSeen('t1')
    await proxy.markSeen('t1', true)
    await proxy.setActiveTerminal(null)
    await proxy.readScreen('t1')
    await proxy.readScreen('t1', { styled: true })

    expect(sent).toEqual([
      { method: 'ping' },
      { method: 'rename', terminal: 't1', title: 'Demo' },
      { method: 'markSeen', terminal: 't1' },
      { method: 'markSeen', terminal: 't1', again: true },
      { method: 'setActiveTerminal', terminal: null },
      { method: 'readScreen', terminal: 't1' },
      { method: 'readScreen', terminal: 't1', styled: true },
    ])
  })
})

describe('Single IntelligentUiPool + Electron-free models/artifacts/openArtifacts/ui router domains', () => {
  test('Desktop main creates exactly one IntelligentUiPool and shares it across HUD preview, Desktop IPC, and HostServiceRouter ui domain', async () => {
    const mainIndex = readFileSync(
      resolve(DESKTOP_ROOT, 'src/main/index.ts'),
      'utf8',
    )
    const desktopBundle = readFileSync(
      resolve(DESKTOP_ROOT, 'src/main/artifacts/desktop-bundle.ts'),
      'utf8',
    )
    expect(mainIndex.match(/createIntelligentUiPool\(/g)?.length ?? 0).toBe(1)
    expect(desktopBundle).not.toContain('createIntelligentUiPool(')
    expect(desktopBundle).toContain('pool: intelligentUiPool')
    expect(desktopBundle).toContain('router: herdrController.router')

    const pool = createIntelligentUiPool({ disabled: false })
    activePools.push(pool)
    const router = createHostServiceRouter()
    const uiHandle = registerUiDomain(router, {
      compiler: createBridgeUiCompiler(),
      pool,
    })

    const compiled = (await router.dispatch(
      'ui',
      { method: 'compile', source: 'return (<Text>bridge ok</Text>)' },
      { caller: 'bridge' },
    )) as { status: string }
    expect(compiled.status).toBe('ok')

    for (const localMethod of [
      'render',
      'dispatch',
      'dispose',
      'disposeScope',
    ]) {
      await expect(
        router.dispatch('ui', { method: localMethod }, { caller: 'bridge' }),
      ).rejects.toMatchObject({ code: 'unauthorized' })
    }

    const rendered = (await router.dispatch(
      'ui',
      {
        method: 'render',
        input: {
          instanceId: 'inst-shared-1',
          scope: 'scope-shared',
          source: 'return (<Text>local ok</Text>)',
          streaming: false,
        },
      },
      { caller: 'local-electron-only' },
    )) as { status: string; tree: unknown }
    expect(rendered.status).toBe('ready')
    expect(rendered.tree).toBeTruthy()

    const renderMdxPreview = createPoolMdxPreviewRenderer(() => pool)
    const previewTree = await renderMdxPreview('Hello **HUD** preview')
    expect(previewTree).toBeTruthy()

    const disposedCount = await router.dispatch(
      'ui',
      { method: 'disposeScope', scope: 'scope-shared' },
      { caller: 'local-electron-only' },
    )
    expect(disposedCount).toBe(1)
    uiHandle.dispose()
  })

  test('models, artifacts, and openArtifacts domains dispatch cleanly on HostServiceRouter without Electron', async () => {
    const agentDir = makeTempDir('vela-s4-agent-')
    const userDataDir = makeTempDir('vela-s4-userdata-')
    const router = createHostServiceRouter()

    let mutatedCount = 0
    const modelsHandle = registerModelsDomain(router, {
      getOptions: () => ({ agentDir, userDataDir }),
      onConfigMutated: () => {
        mutatedCount++
      },
    })

    const initialModels = (await router.dispatch(
      'models',
      { method: 'getState' },
      { caller: 'bridge' },
    )) as { folder: string; defaultDriver: string }
    expect(initialModels.folder).toBe(agentDir)
    expect(initialModels.defaultDriver).toBeTruthy()

    const updatedUtility = (await router.dispatch(
      'models',
      { method: 'setUtilityModel', utilityModel: null },
      { caller: 'bridge' },
    )) as { folder: string }
    expect(updatedUtility.folder).toBe(agentDir)
    expect(mutatedCount).toBe(1)

    const velaModels = (await router.dispatch(
      'models',
      { method: 'listVelaModels' },
      { caller: 'local-electron-only' },
    )) as unknown[]
    expect(Array.isArray(velaModels)).toBe(true)

    for (const removedModelMethod of [
      'upsertProvider',
      'listDrivers',
      'setDefaultDriver',
    ]) {
      await expect(
        router.dispatch(
          'models',
          { method: removedModelMethod },
          { caller: 'bridge' },
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' })
      await expect(
        router.dispatch(
          'models',
          { method: removedModelMethod },
          { caller: 'local-electron-only' },
        ),
      ).rejects.toThrow(/Unsupported Models config IPC method/i)
    }

    const registry = createArtifactRegistry()
    const workspaceProxy = createArtifactWorkspaceProxy(() => ({}))
    const artifactsHandle = registerArtifactsDomain(router, {
      registry,
      readText: createHeadlessArtifactTextReader(registry, workspaceProxy),
    })

    const registered = (await router.dispatch(
      'artifacts',
      {
        method: 'register',
        input: {
          scope: 's4-scope',
          title: 'Hello SVG',
          source: {
            kind: 'inline',
            messageId: 'm1',
            blockIndex: 0,
            language: 'svg',
          },
          content: '<svg><text>hi</text></svg>',
        },
      },
      { caller: 'bridge' },
    )) as { token: string; title: string }
    expect(registered.token).toMatch(/^[0-9a-f]{32}$/)

    const readBack = await router.dispatch(
      'artifacts',
      { method: 'readText', token: registered.token },
      { caller: 'bridge' },
    )
    expect(readBack).toBe('<svg><text>hi</text></svg>')

    for (const electronOnlyMethod of [
      'openPopout',
      'openPopoutUrl',
      'openMcpAppPopout',
      'openInBrowser',
      'saveFile',
      'copyImage',
    ]) {
      await expect(
        router.dispatch(
          'artifacts',
          { method: electronOnlyMethod },
          { caller: 'bridge' },
        ),
      ).rejects.toMatchObject({ code: 'unauthorized' })
    }

    expect(
      await router.dispatch(
        'artifacts',
        { method: 'revoke', token: registered.token },
        { caller: 'bridge' },
      ),
    ).toBe(true)

    const oaClient = new OpenArtifactsClient({
      autoStart: false,
      env: { VELA_OPEN_ARTIFACTS: 'off' },
    })
    activeOaClients.push(oaClient)
    const oaHandle = registerOpenArtifactsDomain(router, { client: oaClient })

    const oaStatus = (await router.dispatch(
      'openArtifacts',
      { method: 'getStatus' },
      { caller: 'bridge' },
    )) as { state: string }
    expect(oaStatus.state).toBe('disabled')

    for (const removedMethod of [
      'listAgentIntegrations',
      'manageAgentIntegration',
    ]) {
      await expect(
        router.dispatch(
          'openArtifacts',
          { method: removedMethod },
          { caller: 'bridge' },
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' })
      await expect(
        router.dispatch(
          'openArtifacts',
          { method: removedMethod },
          { caller: 'local-electron-only' },
        ),
      ).rejects.toThrow(/Unsupported Open Artifacts IPC method/)
    }

    oaHandle.dispose()
    artifactsHandle.dispose()
    registry.dispose()
    modelsHandle.dispose()
  })

  test('standalone createBridgeServer resolves default VELA_AGENT_DIR for models domain when velaAgentDir and herdrOptions.home are omitted', async () => {
    const configDir = makeTempDir('vela-s4-bridge-cfg-')
    const fallbackAgentDir = makeTempDir('vela-s4-default-agent-')
    const prevAgentDir = process.env.VELA_AGENT_DIR
    process.env.VELA_AGENT_DIR = fallbackAgentDir
    try {
      const bridge = await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        serverName: 'Standalone Default AgentDir Test',
        configOptions: { configPath: join(configDir, 'mobile-bridge.json') },
        herdrOptions: { socketPath: join(configDir, 'missing.sock') },
        notificationEnv: { VELA_OPEN_ARTIFACTS: 'off' },
        heartbeatIntervalMs: 0,
      })
      activeBridges.push(bridge)

      expect(bridge.router.hasDomain('models')).toBe(true)
      expect(bridge.router.hasDomain('artifacts')).toBe(true)
      expect(bridge.router.hasDomain('openArtifacts')).toBe(true)

      const state = (await bridge.router.dispatch(
        'models',
        { method: 'getState' },
        { caller: 'bridge' },
      )) as { folder: string }
      expect(state.folder).toBe(fallbackAgentDir)

      const oaStatus = (await bridge.router.dispatch(
        'openArtifacts',
        { method: 'getStatus' },
        { caller: 'bridge' },
      )) as { state: string }
      expect(oaStatus.state).toBe('disabled')
    } finally {
      if (prevAgentDir === undefined) delete process.env.VELA_AGENT_DIR
      else process.env.VELA_AGENT_DIR = prevAgentDir
    }
  })

  test('artifacts, openArtifacts, and models contracts validate structured input schemas directly via Zod', () => {
    const validToken = '0123456789abcdef0123456789abcdef'

    // artifacts contract rejects malformed inputs instead of passing opaque records.
    for (const bad of [
      { method: 'register', input: {} },
      { method: 'register', input: { scope: 's1', source: { kind: 'bogus' } } },
      { method: 'update', input: { token: 'not-hex' } },
      { method: 'openPopoutUrl', input: { scope: 's1' } },
      {
        method: 'openMcpAppPopout',
        input: { token: validToken, theme: 'neon' },
      },
      { method: 'saveFile', input: { token: validToken, text: 'both' } },
      { method: 'copyImage', input: { token: validToken, pngBase64: 'AAAA' } },
    ]) {
      expect(() =>
        parseContractRequest(HOST_PROTOCOL_CONTRACTS.artifacts, bad),
      ).toThrow()
    }

    // openArtifacts contract rejects malformed filter/command/caller/options/meta/theme.
    for (const bad of [
      { method: 'listArtifacts', filter: { session: 123 } },
      {
        method: 'sendShellCommand',
        view: 'v1',
        command: { openArtifacts: 'bogus' },
      },
      {
        method: 'getContext',
        url: 'open-artifacts://artifact/a1',
        caller: { nativeBinding: { harness: 'evil', sessionId: 'x' } },
      },
      { method: 'reconnect', options: { start: 'yes' } },
      { method: 'attachSession', caller: {} },
      {
        method: 'attachSession',
        caller: { session: 'herdr:t1' },
        meta: { status: 'paused' },
      },
      { method: 'detachSession', caller: {} },
      { method: 'setSessionStatus', caller: {}, status: 'idle' },
      { method: 'setTheme', theme: { scheme: 'sepia' } },
    ]) {
      expect(() =>
        parseContractRequest(HOST_PROTOCOL_CONTRACTS.openArtifacts, bad),
      ).toThrow()
    }

    // models contract rejects malformed saveModel inputs directly.
    for (const bad of [
      { method: 'saveModel', input: {} },
      { method: 'saveModel', input: { provider: 'openai', model: '' } },
      {
        method: 'saveModel',
        input: { provider: 'openai', model: 'gpt-4o', thinkingLevel: 'turbo' },
      },
      {
        method: 'saveModel',
        input: {
          provider: 'custom',
          model: 'm1',
          custom: { api: 'bogus', baseUrl: 'https://x.test' },
        },
      },
    ]) {
      expect(() =>
        parseContractRequest(HOST_PROTOCOL_CONTRACTS.models, bad),
      ).toThrow()
    }
  })
})
