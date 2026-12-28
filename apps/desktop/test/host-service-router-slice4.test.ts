import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createBridgeUiCompiler } from '../src/bridge/intelligent-ui.ts'
import { type BridgeServer, createBridgeServer } from '../src/bridge/server.ts'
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
  registerArtifactsDomain,
  registerModelsDomain,
  registerOpenArtifactsDomain,
  registerUiDomain,
} from '../src/main/protocol-router/index.ts'
import { createPoolMdxPreviewRenderer } from '../src/shared/intelligent-ui/mdx-preview.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '..')
const activePools: IntelligentUiPool[] = []
const activeOaClients: OpenArtifactsClient[] = []
const activeBridges: BridgeServer[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const bridge of activeBridges.splice(0)) {
    await bridge.dispose()
  }
  for (const pool of activePools.splice(0)) {
    await pool.dispose()
  }
  for (const client of activeOaClients.splice(0)) {
    await client.dispose()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Slice 4 (#1308): single IntelligentUiPool + Electron-free models/artifacts/openArtifacts/ui router domains', () => {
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

    // Functional check: one shared pool serves HUD preview + local ui.render/dispose + bridge ui.compile.
    const pool = createIntelligentUiPool({ disabled: false })
    activePools.push(pool)
    const router = createHostServiceRouter()
    const uiHandle = registerUiDomain(router, {
      compiler: createBridgeUiCompiler(),
      pool,
    })

    // 1. Bridge caller can invoke ui.compile, but is rejected on local-electron-only pool methods.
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

    // 2. Local Electron caller renders & disposes through the exact same pool.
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

    // 3. HUD preview renderer evaluates ephemeral MDX on the exact same pool cleanly.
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

    // 1. models domain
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

    const updatedDriver = (await router.dispatch(
      'models',
      { method: 'setDefaultDriver', driver: 'codex' },
      { caller: 'bridge' },
    )) as { defaultDriver: string }
    expect(updatedDriver.defaultDriver).toBe('codex')
    expect(mutatedCount).toBe(1)

    const drivers = (await router.dispatch(
      'models',
      { method: 'listDrivers' },
      { caller: 'local-electron-only' },
    )) as unknown[]
    expect(Array.isArray(drivers)).toBe(true)

    // 2. artifacts domain (data plane on bridge, popout/native dialogs strictly local-electron-only)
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

    // 3. openArtifacts domain (client/status on bridge, host agent installer strictly local-electron-only)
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

    for (const localMethod of [
      'listAgentIntegrations',
      'manageAgentIntegration',
    ]) {
      await expect(
        router.dispatch(
          'openArtifacts',
          { method: localMethod },
          { caller: 'bridge' },
        ),
      ).rejects.toMatchObject({ code: 'unauthorized' })
    }

    const localIntegrations = (await router.dispatch(
      'openArtifacts',
      { method: 'listAgentIntegrations' },
      { caller: 'local-electron-only' },
    )) as { available: boolean; agents: unknown[] }
    expect(localIntegrations.available).toBe(false)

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
})
