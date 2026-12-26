import { afterEach, describe, expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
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
import ts from 'typescript'
import { z } from 'zod'
import * as realSetupHooks from '../../../packages/vela/src/cli/setup-hooks.ts'
import { generateSwiftFiles } from '../../../scripts/generate-host-protocol.ts'
import { type BridgeServer, createBridgeServer } from '../src/bridge/server.ts'
import { GitWorktreeService } from '../src/main/herdr/worktree-service.ts'
import { ProjectRuntime } from '../src/main/projects/runtime.ts'
import {
  createHostServiceRouter,
  type HostServiceRouter,
} from '../src/main/protocol-router/index.ts'
import { registerIntegrationsDomain } from '../src/main/protocol-router/integrations-domain.ts'
import { createContractMethodProxy } from '../src/preload/contract-proxy.ts'
import { defineRpcContract } from '../src/shared/protocol/contract.ts'
import { HOST_PROTOCOL_CONTRACTS } from '../src/shared/protocol/index.ts'
import {
  BridgeRpcError,
  isBridgeExposed,
  isExposureAllowed,
  isLocalElectronOnly,
} from '../src/shared/protocol/methods.ts'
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

const activeBridges: BridgeServer[] = []
const activeCores: FakeHerdrCore[] = []
const activeSockets: WebSocket[] = []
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

async function openRawWsClient(bridge: BridgeServer): Promise<{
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
      'src/main/protocol-router/index.ts',
      'src/bridge/server-router.ts',
      'src/bridge/server-events.ts',
      'src/bridge/server-http.ts',
      'src/preload/contract-proxy.ts',
      'src/shared/protocol/projects-contract.ts',
      'src/shared/protocol/projects-schemas.ts',
      'src/main/projects/p2p-store.ts',
      'src/main/projects/p2p-delivery.ts',
      'src/main/projects/rpc-auth.ts',
      'src/main/projects/rpc-http.ts',
      'src/main/projects/rpc-server.ts',
      'src/main/projects/router-domain.ts',
      'src/main/projects/router-domain-resources.ts',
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
      'src/main/herdr/runtime.ts',
      'src/main/herdr/runtime-services.ts',
      'src/main/herdr/ipc-dispatch.ts',
      'src/bridge/server.ts',
      'src/bridge/server-router.ts',
      'src/bridge/server-events.ts',
      'src/bridge/server-http.ts',
      'src/bridge/intelligent-ui.ts',
      'src/main/projects/p2p-gateway.ts',
      'src/main/projects/p2p-store.ts',
      'src/main/projects/p2p-delivery.ts',
      'src/main/projects/rpc-auth.ts',
      'src/main/projects/rpc-http.ts',
      'src/main/projects/rpc-server.ts',
      'src/main/projects/router-domain.ts',
      'src/main/projects/router-domain-resources.ts',
    ].map((rel) => resolve(DESKTOP_ROOT, rel))
    expect(collectTransitiveElectronImports(electronFreeEntries)).toEqual([])

    const preloadEntries = [
      'src/preload/contract-proxy.ts',
      'src/preload/herdr.ts',
      'src/preload/workspace-inspector.ts',
      'src/preload/integrations.ts',
    ].map((rel) => resolve(DESKTOP_ROOT, rel))
    expect(collectRuntimeZodImports(preloadEntries)).toEqual([])
  })

  test('100% of non-local-electron-only methods are routable on HostServiceRouter + Mobile Bridge + Swift codegen, and 100% of local-electron-only methods are rejected by Bridge', async () => {
    const homeDir = makeTempDir('vela-h3-cov-home-')
    const repoDir = makeTempDir('vela-h3-cov-repo-')
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'hello.txt'), 'hello router\n', 'utf8')
    execFileSync('git', ['add', 'hello.txt'], { cwd: repoDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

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
            throw new Error('unused in coverage test')
          },
          get: async () => {
            throw new Error('unused in coverage test')
          },
          label: async () => {
            throw new Error('unused in coverage test')
          },
        },
        subscribeSnapshot: () => () => {},
      },
      paths: { agentDir: join(homeDir, 'vela-projects-cov') },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })

    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'H3 Coverage Host',
      router: sharedRouter,
      projectRuntime,
      configOptions: { configPath: join(homeDir, 'mobile-bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home: homeDir },
      userDataDir: homeDir,
      enableVelaDaemon: false,
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(bridge)
    expect(bridge.router).toBe(sharedRouter)

    await waitFor(
      () => bridge.runtime.client.getSnapshot().connection === 'connected',
      3000,
      'bridge connected to fake hc',
    )

    const client = await openRawWsClient(bridge)

    // Collect generated Swift RPC method enums directly from `scripts/generate-host-protocol.ts`.
    const swiftFiles = generateSwiftFiles()
    const swiftByScope: Record<string, Set<string>> = {
      bridge: new Set(
        extractSwiftEnumCases(
          swiftFiles.find((f) =>
            f.path.endsWith('BridgeProtocol.generated.swift'),
          )!.content,
          'BridgeRpcMethod',
        ),
      ),
      ui: new Set(
        extractSwiftEnumCases(
          swiftFiles.find((f) =>
            f.path.endsWith('BridgeProtocol.generated.swift'),
          )!.content,
          'UiRpcMethod',
        ),
      ),
      workspace: new Set(
        extractSwiftEnumCases(
          swiftFiles.find((f) =>
            f.path.endsWith('WorkspaceProtocol.generated.swift'),
          )!.content,
          'WorkspaceRpcMethod',
        ),
      ),
      herdr: new Set(
        extractSwiftEnumCases(
          swiftFiles.find((f) =>
            f.path.endsWith('HerdrProtocol.generated.swift'),
          )!.content,
          'HerdrRpcMethod',
        ),
      ),
    }

    const bridgeExposedCount = { total: 0 }
    const projectTokenOnlyCount = { total: 0 }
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
        } else if (isExposureAllowed(spec.exposure, 'project-token')) {
          projectTokenOnlyCount.total++

          // Exposed to local-electron-only & project-token, NOT Mobile Bridge WS yet (F2).
          expect(sharedRouter.canInvoke(scope, method, 'project-token')).toBe(
            true,
          )
          expect(sharedRouter.canInvoke(scope, method, 'bridge')).toBe(false)
          expect(routerBridgeMethods.has(method)).toBe(false)
          await expect(
            sharedRouter.dispatch(scope, { method }, { caller: 'bridge' }),
          ).rejects.toMatchObject({ code: 'unauthorized' })
          expect(swiftByScope[scope]?.has(method) ?? false).toBe(false)
        } else {
          expect(isLocalElectronOnly(spec.exposure)).toBe(true)
          localOnlyCount.total++

          // Local-only methods must NOT be authorized for 'bridge' or 'project-token'.
          expect(sharedRouter.canInvoke(scope, method, 'bridge')).toBe(false)
          expect(sharedRouter.canInvoke(scope, method, 'project-token')).toBe(
            false,
          )
          expect(routerBridgeMethods.has(method)).toBe(false)

          // Explicitly REJECTED by HostServiceRouter for 'bridge' caller.
          await expect(
            sharedRouter.dispatch(scope, { method }, { caller: 'bridge' }),
          ).rejects.toMatchObject({ code: 'unauthorized' })

          // Explicitly REJECTED by Mobile Bridge WS with code: 'unauthorized' (except non-bridge scopes).
          if (scope !== 'projects') {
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
          }

          // Absent from Swift generated RPC method enums.
          expect(swiftByScope[scope]?.has(method) ?? false).toBe(false)
        }
      }
    }

    expect(bridgeExposedCount.total).toBeGreaterThanOrEqual(90)
    expect(projectTokenOnlyCount.total).toBeGreaterThanOrEqual(16)
    expect(localOnlyCount.total).toBeGreaterThanOrEqual(8)

    // Verify local-electron-only methods SUCCEED through the exact same shared router when called locally.
    const localBadge = (await sharedRouter.dispatch(
      'integrations',
      { method: 'getBadge' },
      { caller: 'local-electron-only' },
    )) as { outdatedCount: number }
    expect(localBadge.outdatedCount).toBe(0)

    // Verify live Wave A/B/C + Worktree + Workspace + Bridge + UI end-to-end execution over Bridge WS.
    const snapRes = await client.request('herdr', { method: 'getSnapshot' })
    expect(snapRes.ok).toBe(true)

    const settingsRes = await client.request('herdr', { method: 'getSettings' })
    expect(settingsRes.ok).toBe(true)

    const archivesRes = await client.request('herdr', {
      method: 'listArchivedChats',
    })
    expect(archivesRes.ok).toBe(true)

    const rewindRes = await client.request('herdr', {
      method: 'listRewindPoints',
      terminal: 't1',
    })
    expect(rewindRes.ok).toBe(true)

    const permRes = await client.request('herdr', {
      method: 'getPermissionState',
      terminal: 't1',
    })
    expect(permRes.ok).toBe(true)

    const commandsRes = await client.request('herdr', {
      method: 'listCommands',
      terminal: 't1',
    })
    expect(commandsRes.ok).toBe(true)

    const draftRes = await client.request('herdr', {
      method: 'setDraftTerminals',
      terminals: ['t1'],
    })
    expect(draftRes.ok).toBe(true)

    const gitRes = await client.request('workspace', {
      method: 'gitStatus',
      target: { kind: 'herdr', address: 't1' },
    })
    expect(gitRes.ok).toBe(true)

    const uiRes = await client.request('ui', {
      method: 'compile',
      source: 'return (<Text>router ok</Text>)',
    })
    expect(uiRes.ok).toBe(true)

    const infoRes = await client.request('bridge', { method: 'getBridgeInfo' })
    expect(infoRes.ok).toBe(true)

    await client.close()
    await projectRuntime.dispose()
    integrationsHandle.dispose()
  })

  test('supports declarative project-token exposure, custom authorize hook, and clean domain mounting for future projects domain', async () => {
    const router = createHostServiceRouter()
    const projectsContract = defineRpcContract({
      scope: 'projects',
      channel: 'vela:projects:request',
      label: 'Projects IPC',
      methods: {
        listThreads: {
          exposure: 'project-token' as const,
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

    // project-token caller: allowed on 'project-token' with matching authorize hook, rejected on others.
    const authChecks: string[] = []
    const threads = await router.dispatch(
      'projects',
      { method: 'listThreads', projectId: 'proj-alpha' },
      {
        caller: 'project-token',
        projectId: 'proj-alpha',
        authorize: ({ scope, method, request }) => {
          authChecks.push(`${scope}.${method}`)
          if (request.projectId !== 'proj-alpha') {
            throw new BridgeRpcError(
              'unauthorized',
              'Project token scope mismatch',
            )
          }
        },
      },
    )
    expect(threads).toEqual(['proj-alpha:t1'])
    expect(authChecks).toEqual(['projects.listThreads'])

    // Cross-project token attempt fails loudly via authorize hook.
    await expect(
      router.dispatch(
        'projects',
        { method: 'listThreads', projectId: 'proj-beta' },
        {
          caller: 'project-token',
          projectId: 'proj-alpha',
          authorize: ({ request }) => {
            if (request.projectId !== 'proj-alpha') {
              throw new BridgeRpcError(
                'unauthorized',
                'Project token scope mismatch',
              )
            }
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'unauthorized' })

    // project-token rejected on bridge-only and local-electron-only methods.
    await expect(
      router.dispatch(
        'projects',
        { method: 'deleteProject', projectId: 'proj-alpha' },
        { caller: 'project-token', projectId: 'proj-alpha' },
      ),
    ).rejects.toMatchObject({ code: 'unauthorized' })
    await expect(
      router.dispatch(
        'projects',
        { method: 'revealInFinder', projectId: 'proj-alpha' },
        { caller: 'project-token', projectId: 'proj-alpha' },
      ),
    ).rejects.toMatchObject({ code: 'unauthorized' })

    // bridge caller: allowed on project-token & bridge, rejected on local-electron-only.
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

    // local-electron-only caller: full access to all 3 exposures.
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
