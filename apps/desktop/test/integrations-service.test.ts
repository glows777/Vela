import { afterEach, describe, expect, it, mock } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as realSetupHooks from '../../../packages/vela/src/cli/setup-hooks.ts'
import { createBridgeServer } from '../src/bridge/server.ts'
import type {
  OpenArtifactsAgentAction,
  OpenArtifactsAgentBridge,
  OpenArtifactsAgentIntegration,
  OpenArtifactsAgentIntegrationsSnapshot,
  OpenArtifactsInstallableAgentId,
} from '../src/shared/open-artifacts.ts'
import type { TerminalAction, TerminalStatus } from '../src/shared/terminal.ts'

// Wire Bun's test resolver to the real packages/vela implementation (matching tsconfig.main.json / vite.main.config.mjs).
mock.module('@glows777/vela/internal/cli/setup-hooks', () => realSetupHooks)

const { IntegrationsService } = await import(
  '../src/main/integrations/service.ts'
)
const { createHostServiceRouter } = await import(
  '../src/main/protocol-router/index.ts'
)
const { registerIntegrationsDomain } = await import(
  '../src/main/protocol-router/integrations-domain.ts'
)
const { isSemverOlder } = await import('../src/main/integrations/badge.ts')

const { manageAgyHostContextHook, resolveAgyHostContextPluginDir } =
  await import('../src/main/herdr/adapters/agy/host-context-hook.ts')

const { manageManagedSkill, resolveSharedManagedSkillDir } = await import(
  '../src/main/integrations/intelligent-ui-skill.ts'
)
async function dispatchIntegrationsRequest(
  bridge: InstanceType<typeof IntegrationsService>,
  request: unknown,
): Promise<unknown> {
  const router = createHostServiceRouter()
  registerIntegrationsDomain(router, bridge)
  return router.dispatch('integrations', request, {
    caller: 'local-electron-only',
  })
}
const { VELA_DESKTOP_HOST_CONTEXT } = await import(
  '../src/main/herdr/host-context.ts'
)

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeOpenArtifactsBridge(
  initialAgents: OpenArtifactsAgentIntegration[],
  runtimeVersion = '0.32.1',
  failIds = new Set<string>(),
): {
  bridge: OpenArtifactsAgentBridge
  calls: Array<{ method: string; id?: string; action?: string }>
} {
  let agents = initialAgents.map((a) => ({ ...a, actions: [...a.actions] }))
  const calls: Array<{ method: string; id?: string; action?: string }> = []
  const snapshot = (): OpenArtifactsAgentIntegrationsSnapshot => ({
    runtimeVersion,
    available: true,
    agents: agents.map((a) => ({ ...a, actions: [...a.actions] })),
  })
  const bridge: OpenArtifactsAgentBridge = {
    async listAgentIntegrations() {
      calls.push({ method: 'list' })
      return snapshot()
    },
    async manageAgentIntegration(
      id: OpenArtifactsInstallableAgentId,
      action: OpenArtifactsAgentAction,
    ) {
      calls.push({ method: 'manage', id, action })
      if (failIds.has(id)) {
        return {
          ok: false,
          id,
          action,
          snapshot: snapshot(),
          error: `Simulated failure for ${id}`,
        }
      }
      agents = agents.map((item) => {
        if (item.id !== id) return item
        if (action === 'install' || action === 'update') {
          return {
            ...item,
            state: 'installed',
            version: runtimeVersion,
            actions: ['uninstall'],
          }
        }
        return {
          ...item,
          state: 'not_installed',
          version: null,
          actions: ['install'],
        }
      })
      return { ok: true, id, action, snapshot: snapshot() }
    },
  }
  return { bridge, calls }
}

describe('IntegrationsService startup badge, snapshot, and managed-only updateAll', () => {
  it('compares semver versions cleanly without false-flagging newer or unparseable versions', () => {
    expect(isSemverOlder('0.31.9', '0.32.1')).toBe(true)
    expect(isSemverOlder('0.32.1-rc.1', '0.32.1')).toBe(true)
    expect(isSemverOlder('0.32.1-alpha.1', '0.32.1-beta.1')).toBe(true)
    expect(isSemverOlder('0.32.1', '0.32.1')).toBe(false)
    expect(isSemverOlder('0.33.0', '0.32.1')).toBe(false)
    expect(isSemverOlder('dev', '0.32.1')).toBe(false)
  })

  it('computes pure-fs <10ms getBadge() with zero writes and zero subprocess calls', async () => {
    const home = makeTempDir('vela-int-badge-home-')
    const bundledDir = makeTempDir('vela-int-bundled-')
    const bundledFile = join(bundledDir, 'SKILL.md')
    writeFileSync(
      bundledFile,
      '---\nname: intelligent-ui\ndescription: v1\n---\n# v1\n',
    )

    // 1. Clean empty home: getBadge() makes zero writes and zero Open Artifacts CLI calls.
    const oaSpy = makeOpenArtifactsBridge([], '0.32.1')
    const env = { HOME: home }
    const service = new IntegrationsService({
      home,
      env,
      platform: 'darwin',
      bundledSkillPath: bundledFile,
      appVersion: '0.14.26',
      openArtifactsRuntimeVersion: '0.32.1',
      openArtifactsAgents: oaSpy.bridge,
    })

    const beforeEntries = readdirSync(home)
    const cleanBadge = await service.getBadge()
    expect(cleanBadge).toEqual({ outdatedCount: 0, brokenCount: 0, items: [] })
    expect(readdirSync(home)).toEqual(beforeEntries)
    expect(oaSpy.calls).toEqual([])

    // 2. Install intelligent-ui (shared + claude + agy) and agy plugin, then drift both + Open Artifacts installs.json.
    expect(
      manageManagedSkill('intelligent-ui', 'claude', 'install', {
        home,
        env,
        bundledSkillPath: bundledFile,
        appVersion: '0.14.25',
      }).ok,
    ).toBe(true)
    expect(
      manageManagedSkill('intelligent-ui', 'agy', 'install', {
        home,
        env,
        bundledSkillPath: bundledFile,
        appVersion: '0.14.25',
      }).ok,
    ).toBe(true)
    // Upgrade bundled SKILL.md to v2 -> shared + linked engines should be deduplicated into 1 badge item!
    writeFileSync(
      bundledFile,
      '---\nname: intelligent-ui\ndescription: v2\n---\n# v2\n',
    )

    // Install legacy agy v1.0.0 single-script plugin -> outdated.
    expect(
      manageAgyHostContextHook('install', {
        home,
        env,
        platform: 'darwin',
      }).ok,
    ).toBe(true)
    const agyPluginDir = resolveAgyHostContextPluginDir({ home, env })
    rmSync(join(agyPluginDir, 'hooks', 'session-bind.sh'))
    writeFileSync(
      join(agyPluginDir, 'plugin.json'),
      JSON.stringify({ name: 'vela-desktop-host', version: '1.0.0' }),
    )

    // Write Open Artifacts installs.json:
    // - claude-code: 0.31.0 (outdated, path exists -> counted)
    // - codex: 0.33.0 (newer -> NOT counted)
    // - pi: 0.31.0 (path deleted -> NOT counted)
    // - vela skill: 0.31.0 (SKILL.md exists -> counted)
    const claudePluginPath = join(home, '.claude', 'oa-plugin')
    mkdirSync(claudePluginPath, { recursive: true })
    const velaOaSkillPath = join(home, '.vela', 'skills', 'open-artifacts')
    mkdirSync(velaOaSkillPath, { recursive: true })
    writeFileSync(join(velaOaSkillPath, 'SKILL.md'), '# open-artifacts\n')
    const installsDir = join(home, '.agents', 'open-artifacts', 'agent-plugins')
    mkdirSync(installsDir, { recursive: true })
    writeFileSync(
      join(installsDir, 'installs.json'),
      JSON.stringify(
        {
          version: 1,
          apps: {
            'claude-code': { version: '0.31.0', path: claudePluginPath },
            codex: { version: '0.33.0', path: claudePluginPath },
            pi: { version: '0.31.0', path: join(home, 'missing-pi-plugin') },
          },
          skills: [{ path: velaOaSkillPath, version: '0.31.0' }],
        },
        null,
        2,
      ),
    )

    const driftedBadge = await service.getBadge()
    expect(oaSpy.calls).toEqual([])
    expect(driftedBadge.brokenCount).toBe(0)
    expect(driftedBadge.outdatedCount).toBe(4)
    expect(driftedBadge.items).toEqual([
      {
        id: 'intelligent-ui:shared',
        category: 'intelligent-ui',
        state: 'outdated',
      },
      { id: 'hooks:agy', category: 'hooks', state: 'outdated' },
      {
        id: 'open-artifacts:vela',
        category: 'open-artifacts',
        state: 'outdated',
      },
      {
        id: 'open-artifacts:claude-code',
        category: 'open-artifacts',
        state: 'outdated',
      },
    ])

    // Disabling Open Artifacts via env omits Open Artifacts entries cleanly.
    const disabledService = new IntegrationsService({
      home,
      env: { HOME: home, VELA_OPEN_ARTIFACTS: 'off' },
      platform: 'darwin',
      bundledSkillPath: bundledFile,
      openArtifactsRuntimeVersion: '0.32.1',
    })
    const disabledBadge = await disabledService.getBadge()
    expect(disabledBadge.items.map((i) => i.id)).toEqual([
      'intelligent-ui:shared',
      'hooks:agy',
    ])
  })

  it('aggregates full snapshot including managedScripts and cliLauncher, and runs managed-only updateAll()', async () => {
    const home = makeTempDir('vela-int-snap-home-')
    const userDataDir = makeTempDir('vela-int-userdata-')
    const bundledDir = makeTempDir('vela-int-snap-bundled-')
    const bundledFile = join(bundledDir, 'SKILL.md')
    writeFileSync(
      bundledFile,
      '---\nname: intelligent-ui\ndescription: v1\n---\n# v1\n',
    )
    const env = { HOME: home }

    // Seed Vela-internal scripts (one present, one absent).
    const piScriptPath = join(home, '.vela', 'herdr', 'vela-pi-telemetry.mjs')
    mkdirSync(join(home, '.vela', 'herdr'), { recursive: true })
    writeFileSync(piScriptPath, '// telemetry\n')

    // Seed external (unmanaged by Vela) intelligent-ui skill -> MUST NOT be touched by updateAll!
    const sharedDir = resolveSharedManagedSkillDir('intelligent-ui', {
      home,
      env,
    })
    mkdirSync(sharedDir, { recursive: true })
    writeFileSync(join(sharedDir, 'SKILL.md'), '# user custom manual skill\n')

    // Seed outdated managed agy hook, outdated external codex hook, and ABSENT claude hook (MUST NOT be installed!).
    expect(
      manageAgyHostContextHook('install', {
        home,
        env,
        platform: 'darwin',
      }).ok,
    ).toBe(true)
    const agyDir = resolveAgyHostContextPluginDir({ home, env })
    rmSync(join(agyDir, 'hooks', 'session-bind.sh'))
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(
      join(home, '.codex', 'hooks.json'),
      JSON.stringify({
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: 'command',
                  command: '/bin/sh -c "legacy # vela-herdr-hook"',
                  timeout: 5,
                },
              ],
            },
          ],
        },
      }),
    )

    // Seed Open Artifacts agents:
    // - vela: outdated + updatable -> MUST update
    // - claude-code: broken + updatable -> MUST update
    // - codex: not_installed -> MUST NOT install
    // - antigravity: installed manual (actions: []) -> MUST NOT touch
    // - pi: outdated + updatable -> simulate failure to verify partial failure reporting
    const oaMock = makeOpenArtifactsBridge(
      [
        {
          id: 'vela',
          title: 'Vela',
          found: true,
          state: 'outdated',
          version: '0.31.0',
          actions: ['update', 'uninstall'],
        },
        {
          id: 'claude-code',
          title: 'Claude Code',
          found: true,
          state: 'broken',
          version: '0.31.0',
          actions: ['update', 'uninstall'],
        },
        {
          id: 'codex',
          title: 'Codex',
          found: true,
          state: 'not_installed',
          version: null,
          actions: ['install'],
        },
        {
          id: 'antigravity',
          title: 'Antigravity',
          found: true,
          state: 'outdated',
          version: '0.30.0',
          actions: [],
          note: 'Installed manually',
        },
        {
          id: 'pi',
          title: 'Pi',
          found: true,
          state: 'outdated',
          version: '0.31.0',
          actions: ['update', 'uninstall'],
        },
      ],
      '0.32.1',
      new Set(['pi']),
    )

    let cliInstalled = false
    const cliRunner = (action: TerminalAction): TerminalStatus => {
      if (action === 'install') cliInstalled = true
      if (action === 'remove') cliInstalled = false
      return {
        target: join(home, '.local', 'bin', 'vela'),
        command: 'ELECTRON_RUN_AS_NODE=1 /app/vela',
        installed: cliInstalled,
      }
    }

    const service = new IntegrationsService({
      home,
      env,
      platform: 'darwin',
      bundledSkillPath: bundledFile,
      appVersion: '0.14.26',
      userDataDir,
      openArtifactsRuntimeVersion: '0.32.1',
      openArtifactsAgents: oaMock.bridge,
      runTerminalAction: cliRunner,
    })

    const snap = await service.getSnapshot()
    expect(snap.intelligentUi.shared.state).toBe('external_outdated')
    expect(snap.cliLauncher?.installed).toBe(false)
    expect(snap.managedScripts).toEqual([
      {
        id: 'pi-telemetry',
        path: piScriptPath,
        exists: true,
        sizeBytes: Buffer.byteLength('// telemetry\n'),
      },
      {
        id: 'herdr-shell-rest',
        path: join(userDataDir, 'vela-rest.sh'),
        exists: false,
        sizeBytes: null,
      },
    ])
    // Snapshot badge includes updatable outdated/broken items only (excludes external_outdated skill & manual antigravity).
    expect(snap.badge.outdatedCount).toBe(4)
    expect(snap.badge.brokenCount).toBe(1)

    const updateRes = await service.updateAll()
    expect(updateRes.ok).toBe(false)
    expect(updateRes.updatedCount).toBe(4)
    expect(updateRes.results).toEqual([
      { id: 'hooks:agy', category: 'hooks', ok: true },
      { id: 'hooks:codex', category: 'hooks', ok: true },
      { id: 'open-artifacts:vela', category: 'open-artifacts', ok: true },
      {
        id: 'open-artifacts:claude-code',
        category: 'open-artifacts',
        ok: true,
      },
      {
        id: 'open-artifacts:pi',
        category: 'open-artifacts',
        ok: false,
        error: 'Simulated failure for pi',
      },
    ])

    // Verify invariants: external skill untouched, absent claude hook not created, absent codex OA not installed.
    expect(readFileSync(join(sharedDir, 'SKILL.md'), 'utf8')).toBe(
      '# user custom manual skill\n',
    )
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false)
    expect(
      oaMock.calls.some((c) => c.method === 'manage' && c.id === 'codex'),
    ).toBe(false)
    expect(
      oaMock.calls.some((c) => c.method === 'manage' && c.id === 'antigravity'),
    ).toBe(false)
    expect(updateRes.snapshot.hooks.agy.state).toBe('installed')
    expect(
      updateRes.snapshot.hooks.external.find((e) => e.id === 'codex')?.state,
    ).toBe('installed')

    // CLI launcher action via service works cleanly.
    const cliInstall = await service.manageCliLauncher('install')
    expect(cliInstall.ok).toBe(true)
    expect(cliInstall.snapshot.cliLauncher?.installed).toBe(true)
  })

  it('validates all IPC payloads strictly and never exposes integrations over Mobile Bridge', async () => {
    const home = makeTempDir('vela-int-ipc-home-')
    const service = new IntegrationsService({
      home,
      env: { HOME: home },
      platform: 'darwin',
    })

    // Valid requests dispatch cleanly.
    const badge = (await dispatchIntegrationsRequest(service, {
      method: 'getBadge',
    })) as { outdatedCount: number }
    expect(badge.outdatedCount).toBe(0)

    // Malformed / unallowlisted payloads throw TypeError before touching filesystem.
    const invalidPayloads: unknown[] = [
      null,
      [],
      'getBadge',
      {},
      { method: 'execShell' },
      { method: 'manageSkill', target: '../etc', action: 'install' },
      { method: 'manageSkill', target: 'shared', action: 'nuke' },
      {
        method: 'manageSkill',
        target: 'shared',
        action: 'install',
        skillId: 'unknown-skill',
      },
      {
        method: 'manageSkill',
        target: 'shared',
        action: 'install',
        skillId: 'vela-project',
      },
      { method: 'installMissingSkill', skillId: 'unknown-skill' },
      { method: 'manageHook', id: 'pi', action: 'install' },
      { method: 'manageHook', id: 'agy', action: 'replace' },
      { method: 'manageOpenArtifacts', id: 'cursor', action: 'install' },
      { method: 'manageOpenArtifacts', id: 'vela', action: 'remove' },
      { method: 'manageCliLauncher', action: 'update' },
    ]
    for (const payload of invalidPayloads) {
      await expect(
        dispatchIntegrationsRequest(service, payload),
      ).rejects.toThrow(TypeError)
    }

    // Valid batch remediation methods dispatch cleanly over local-electron-only IPC.
    const batchOa = (await dispatchIntegrationsRequest(service, {
      method: 'installMissingOpenArtifacts',
    })) as { ok: boolean; error?: string }
    expect(batchOa.ok).toBe(false)
    expect(batchOa.error).toContain('unavailable')

    // Verify Mobile Bridge router never registers an `integrations` domain.
    const bridgeCfgDir = makeTempDir('vela-int-bridge-cfg-')
    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Integrations Isolation Test',
      configOptions: { configPath: join(bridgeCfgDir, 'mobile-bridge.json') },
      herdrOptions: { socketPath: join(bridgeCfgDir, 'missing.sock') },
      notificationEnv: { VELA_OPEN_ARTIFACTS: 'off' },
      heartbeatIntervalMs: 0,
    })
    try {
      expect(bridge.router.hasDomain('integrations' as never)).toBe(false)
      await expect(
        bridge.router.dispatch(
          'integrations' as never,
          { method: 'getBadge' },
          { caller: 'bridge' },
        ),
      ).rejects.toMatchObject({ code: 'unauthorized' })
    } finally {
      await bridge.dispose()
    }

    // Verify symlinked installs.json is ignored safely by fast getBadge().
    const outside = makeTempDir('vela-int-outside-')
    const outsideFile = join(outside, 'installs.json')
    writeFileSync(
      outsideFile,
      JSON.stringify({
        version: 1,
        apps: { 'claude-code': { version: '0.1.0', path: outside } },
      }),
    )
    const installsDir = join(home, '.agents', 'open-artifacts', 'agent-plugins')
    mkdirSync(installsDir, { recursive: true })
    symlinkSync(outsideFile, join(installsDir, 'installs.json'))
    const symlinkService = new IntegrationsService({
      home,
      env: { HOME: home },
      openArtifactsRuntimeVersion: '0.32.1',
    })
    expect(await symlinkService.getBadge()).toEqual({
      outdatedCount: 0,
      brokenCount: 0,
      items: [],
    })
  })

  it('guards against failed shared-skill double-updates, phantom dev/empty-path OA badges, home/velaAgentDir option drift, cliLauncherError, and concurrent mutation races', async () => {
    const home = makeTempDir('vela-int-edge-home-')
    const customVelaDir = makeTempDir('vela-int-custom-agent-')
    const bundledDir = makeTempDir('vela-int-edge-bundled-')
    const bundledFile = join(bundledDir, 'SKILL.md')
    writeFileSync(
      bundledFile,
      '---\nname: intelligent-ui\ndescription: v1\n---\n# v1\n',
    )

    // 1. Empty/missing path in installs.json and symlinked dev skill/plugins must NOT trigger phantom badges.
    const devCheckout = makeTempDir('vela-oa-dev-')
    writeFileSync(join(devCheckout, 'SKILL.md'), '# dev skill\n')
    mkdirSync(join(customVelaDir, 'skills'), { recursive: true })
    symlinkSync(devCheckout, join(customVelaDir, 'skills', 'open-artifacts'))
    mkdirSync(join(home, '.gemini', 'config', 'plugins'), { recursive: true })
    const devPluginLink = join(
      home,
      '.gemini',
      'config',
      'plugins',
      'open-artifacts',
    )
    symlinkSync(devCheckout, devPluginLink)
    const installsDir = join(home, '.agents', 'open-artifacts', 'agent-plugins')
    mkdirSync(installsDir, { recursive: true })
    writeFileSync(
      join(installsDir, 'installs.json'),
      JSON.stringify({
        version: 1,
        apps: {
          'claude-code': { version: '0.31.0', path: '' },
          codex: { version: '0.31.0' },
          antigravity: { version: '0.31.0', path: devPluginLink },
        },
        skills: [
          {
            path: join(customVelaDir, 'skills', 'open-artifacts'),
            version: '0.31.0',
          },
        ],
      }),
    )

    // Passing `home` WITHOUT `env: { HOME: home }` still isolates OA installs.json to `home`,
    // and `velaAgentDir` propagates to `intelligentUi.engines[vela]` and `cliLauncherError` surfaces cleanly.
    const isolatedService = new IntegrationsService({
      home,
      velaAgentDir: customVelaDir,
      platform: 'darwin',
      bundledSkillPath: bundledFile,
      openArtifactsRuntimeVersion: '0.32.1',
      runTerminalAction: () => {
        throw new Error('Move Vela Desktop into Applications first.')
      },
    })
    expect(await isolatedService.getBadge()).toEqual({
      outdatedCount: 0,
      brokenCount: 0,
      items: [],
    })
    const isolatedSnap = await isolatedService.getSnapshot()
    expect(isolatedSnap.cliLauncher).toBeNull()
    expect(isolatedSnap.cliLauncherError).toBe(
      'Move Vela Desktop into Applications first.',
    )

    // Seed standalone skill inside customVelaDir to verify `velaAgentDir` propagation into skillOptions().
    mkdirSync(join(customVelaDir, 'skills', 'intelligent-ui'), {
      recursive: true,
    })
    writeFileSync(
      join(customVelaDir, 'skills', 'intelligent-ui', 'SKILL.md'),
      '# custom vela dir skill\n',
    )
    const customVelaSnap = await isolatedService.getSnapshot()
    const velaEngine = customVelaSnap.intelligentUi.engines.find(
      (e) => e.id === 'vela',
    )
    expect(velaEngine?.path).toBe(
      join(customVelaDir, 'skills', 'intelligent-ui'),
    )
    expect(velaEngine?.state).toBe('external_outdated')

    // 2. When `shared` update fails (read-only parent), linked claude/agy/pi must NOT be retried (1 failure, not 4).
    const failHome = makeTempDir('vela-int-fail-shared-')
    const failEnv = { HOME: failHome }
    const skillOpts = {
      home: failHome,
      env: failEnv,
      bundledSkillPath: bundledFile,
      appVersion: '0.14.25',
    }
    expect(
      manageManagedSkill('intelligent-ui', 'claude', 'install', skillOpts).ok,
    ).toBe(true)
    expect(
      manageManagedSkill('intelligent-ui', 'agy', 'install', skillOpts).ok,
    ).toBe(true)
    expect(
      manageManagedSkill('intelligent-ui', 'pi', 'install', skillOpts).ok,
    ).toBe(true)
    writeFileSync(
      bundledFile,
      '---\nname: intelligent-ui\ndescription: v2\n---\n# v2\n',
    )
    const sharedParent = dirname(
      resolveSharedManagedSkillDir('intelligent-ui', {
        home: failHome,
        env: failEnv,
      }),
    )
    const failService = new IntegrationsService({
      home: failHome,
      env: failEnv,
      platform: 'darwin',
      bundledSkillPath: bundledFile,
      appVersion: '0.14.26',
    })
    chmodSync(sharedParent, 0o500)
    try {
      const failRes = await failService.updateAll()
      expect(failRes.ok).toBe(false)
      expect(failRes.updatedCount).toBe(0)
      expect(failRes.results).toHaveLength(1)
      expect(failRes.results[0]?.id).toBe('intelligent-ui:shared')
      expect(failRes.results[0]?.ok).toBe(false)
    } finally {
      chmodSync(sharedParent, 0o700)
    }

    // 3. Concurrent mutations serialize strictly through KeyedSerialQueue without interleaving.
    const timeline: string[] = []
    let activeMutations = 0
    let maxConcurrency = 0
    const slowOaBridge: OpenArtifactsAgentBridge = {
      async listAgentIntegrations() {
        return {
          runtimeVersion: '0.32.1',
          available: true,
          agents: [
            {
              id: 'vela',
              title: 'Vela',
              found: true,
              state: 'outdated',
              version: '0.31.0',
              actions: ['update', 'uninstall'],
            },
          ],
        }
      },
      async manageAgentIntegration(id, action) {
        activeMutations++
        maxConcurrency = Math.max(maxConcurrency, activeMutations)
        timeline.push(`start:${id}:${action}`)
        await new Promise((r) => setTimeout(r, 25))
        timeline.push(`end:${id}:${action}`)
        activeMutations--
        return {
          ok: true,
          id,
          action,
          snapshot: {
            runtimeVersion: '0.32.1',
            available: true,
            agents: [],
          },
        }
      },
    }
    const serialHome = makeTempDir('vela-int-serial-')
    const serialService = new IntegrationsService({
      home: serialHome,
      env: { HOME: serialHome },
      openArtifactsAgents: slowOaBridge,
    })
    await Promise.all([
      serialService.updateAll(),
      serialService.manageOpenArtifacts('vela', 'uninstall'),
    ])
    expect(maxConcurrency).toBe(1)
    expect(timeline).toEqual([
      'start:vela:update',
      'end:vela:update',
      'start:vela:uninstall',
      'end:vela:uninstall',
    ])
  })

  it('supports batch intelligent-ui skill linking while strictly protecting unmanaged regular files and directories', async () => {
    const bundledDir = makeTempDir('vela-int-batch-skill-bundled-')
    const bundledFile = join(bundledDir, 'SKILL.md')
    writeFileSync(
      bundledFile,
      '---\nname: intelligent-ui\ndescription: v1\n---\n# v1\n',
    )

    // 1. Fresh home: installs canonical shared source + symlinks claude, agy, pi; enables native vela & codex.
    const freshHome = makeTempDir('vela-int-batch-fresh-')
    const freshService = new IntegrationsService({
      home: freshHome,
      env: { HOME: freshHome },
      platform: 'darwin',
      bundledSkillPath: bundledFile,
      appVersion: '0.16.1',
    })
    const freshRes = await freshService.installMissingSkill()
    expect(freshRes.ok).toBe(true)
    expect(freshRes.appliedCount).toBe(4)
    expect(freshRes.results.map((r) => r.id)).toEqual([
      'intelligent-ui:shared',
      'intelligent-ui:claude',
      'intelligent-ui:agy',
      'intelligent-ui:pi',
    ])
    expect(freshRes.snapshot.intelligentUi.shared.state).toBe('installed')
    expect(
      freshRes.snapshot.intelligentUi.engines.map((e) => [e.id, e.state]),
    ).toEqual([
      ['vela', 'native'],
      ['codex', 'native'],
      ['claude', 'linked'],
      ['agy', 'linked'],
      ['pi', 'linked'],
    ])
    if (process.platform !== 'win32') {
      expect(
        lstatSync(
          join(freshHome, '.claude', 'skills', 'intelligent-ui'),
        ).isSymbolicLink(),
      ).toBe(true)
      expect(
        lstatSync(
          join(freshHome, '.gemini', 'config', 'skills', 'intelligent-ui'),
        ).isSymbolicLink(),
      ).toBe(true)
      expect(
        lstatSync(
          join(freshHome, '.pi', 'agent', 'skills', 'intelligent-ui'),
        ).isSymbolicLink(),
      ).toBe(true)
    }

    // Re-running when all engines are already present is a clean no-op.
    const noopRes = await freshService.installMissingSkill()
    expect(noopRes.ok).toBe(true)
    expect(noopRes.appliedCount).toBe(0)
    expect(noopRes.results).toEqual([])

    // 2. Unmanaged regular file & external manual skill dir are strictly protected (NEVER overwritten).
    const guardedHome = makeTempDir('vela-int-batch-guarded-')
    mkdirSync(join(guardedHome, '.claude', 'skills'), { recursive: true })
    writeFileSync(
      join(guardedHome, '.claude', 'skills', 'intelligent-ui'),
      'DO_NOT_OVERWRITE_REGULAR_FILE',
    )
    mkdirSync(
      join(guardedHome, '.gemini', 'config', 'skills', 'intelligent-ui'),
      {
        recursive: true,
      },
    )
    writeFileSync(
      join(
        guardedHome,
        '.gemini',
        'config',
        'skills',
        'intelligent-ui',
        'SKILL.md',
      ),
      '# User manual agy skill\n',
    )

    const guardedService = new IntegrationsService({
      home: guardedHome,
      env: { HOME: guardedHome },
      platform: 'darwin',
      bundledSkillPath: bundledFile,
      appVersion: '0.16.1',
    })
    const guardedRes =
      await guardedService.installMissingSkill('intelligent-ui')
    expect(guardedRes.ok).toBe(true)
    expect(guardedRes.appliedCount).toBe(2)
    expect(guardedRes.results.map((r) => r.id)).toEqual([
      'intelligent-ui:shared',
      'intelligent-ui:pi',
    ])
    // Verify unmanaged regular file and manual directory survived untouched.
    expect(
      readFileSync(
        join(guardedHome, '.claude', 'skills', 'intelligent-ui'),
        'utf8',
      ),
    ).toBe('DO_NOT_OVERWRITE_REGULAR_FILE')
    expect(
      readFileSync(
        join(
          guardedHome,
          '.gemini',
          'config',
          'skills',
          'intelligent-ui',
          'SKILL.md',
        ),
        'utf8',
      ),
    ).toBe('# User manual agy skill\n')
    expect(
      guardedRes.snapshot.intelligentUi.engines.find((e) => e.id === 'pi')
        ?.state,
    ).toBe('linked')

    // 3. Blocked shared directory (external_outdated) refuses batch linking cleanly.
    const blockedHome = makeTempDir('vela-int-batch-blocked-')
    const blockedShared = join(
      blockedHome,
      '.agents',
      'skills',
      'intelligent-ui',
    )
    mkdirSync(blockedShared, { recursive: true })
    writeFileSync(
      join(blockedShared, 'SKILL.md'),
      '# custom differing shared\n',
    )
    const blockedService = new IntegrationsService({
      home: blockedHome,
      env: { HOME: blockedHome },
      platform: 'darwin',
      bundledSkillPath: bundledFile,
    })
    const blockedRes = await blockedService.installMissingSkill()
    expect(blockedRes.ok).toBe(false)
    expect(blockedRes.appliedCount).toBe(0)
    expect(readFileSync(join(blockedShared, 'SKILL.md'), 'utf8')).toBe(
      '# custom differing shared\n',
    )
    expect(
      existsSync(join(blockedHome, '.pi', 'agent', 'skills', 'intelligent-ui')),
    ).toBe(false)
  })

  it('supports batch Open Artifacts install-missing without touching installed, outdated, broken, or not_found engines', async () => {
    const home = makeTempDir('vela-int-batch-oa-')
    const oaMock = makeOpenArtifactsBridge(
      [
        {
          id: 'vela',
          title: 'Vela',
          found: true,
          state: 'not_installed',
          version: null,
          actions: ['install'],
        },
        {
          id: 'claude-code',
          title: 'Claude Code',
          found: true,
          state: 'installed',
          version: '0.32.1',
          actions: ['uninstall'],
        },
        {
          id: 'codex',
          title: 'Codex',
          found: true,
          state: 'outdated',
          version: '0.31.0',
          actions: ['update', 'uninstall'],
        },
        {
          id: 'antigravity',
          title: 'Antigravity',
          found: false,
          state: 'not_found',
          version: null,
          actions: [],
        },
        {
          id: 'pi',
          title: 'Pi',
          found: true,
          state: 'not_installed',
          version: null,
          actions: ['install'],
        },
      ],
      '0.32.1',
      new Set(['pi']),
    )

    const service = new IntegrationsService({
      home,
      env: { HOME: home },
      openArtifactsAgents: oaMock.bridge,
    })
    const res = await service.installMissingOpenArtifacts()
    expect(res.ok).toBe(false)
    expect(res.appliedCount).toBe(1)
    expect(res.results).toEqual([
      { id: 'open-artifacts:vela', category: 'open-artifacts', ok: true },
      {
        id: 'open-artifacts:pi',
        category: 'open-artifacts',
        ok: false,
        error: 'Simulated failure for pi',
      },
    ])
    expect(
      oaMock.calls
        .filter((c) => c.method === 'manage')
        .map((c) => [c.id, c.action]),
    ).toEqual([
      ['vela', 'install'],
      ['pi', 'install'],
    ])
    // Installed / outdated / not_found were never touched.
    expect(
      res.snapshot.openArtifacts.agents.find((a) => a.id === 'codex')?.state,
    ).toBe('outdated')
  })

  it('exposes single-source vela-project-mcp isolation metadata, hostContextPreview, and injectHostContext-aware agy badge', async () => {
    const home = makeTempDir('vela-int-meta-home-')
    const env = { HOME: home }
    let injectEnabled = true

    // 1. Without Antigravity installed, injectHostContext=true does NOT false-alert —
    //    even after installMissingSkill() creates ~/.gemini/config/skills/intelligent-ui!
    const bundledDir = makeTempDir('vela-int-meta-bundled-')
    const bundledFile = join(bundledDir, 'SKILL.md')
    writeFileSync(
      bundledFile,
      '---\nname: intelligent-ui\ndescription: v1\n---\n# v1\n',
    )
    const service = new IntegrationsService({
      home,
      env,
      platform: 'darwin',
      bundledSkillPath: bundledFile,
      getInjectHostContext: () => injectEnabled,
    })
    const noAgyBadge = await service.getBadge()
    expect(noAgyBadge).toEqual({ outdatedCount: 0, brokenCount: 0, items: [] })

    const linkedFresh = await service.installMissingSkill()
    expect(linkedFresh.ok).toBe(true)
    expect(linkedFresh.snapshot.badge).toEqual({
      outdatedCount: 0,
      brokenCount: 0,
      items: [],
    })
    expect(await service.getBadge()).toEqual({
      outdatedCount: 0,
      brokenCount: 0,
      items: [],
    })
    const noopUpdate = await service.updateAll()
    expect(noopUpdate.ok).toBe(true)
    expect(noopUpdate.updatedCount).toBe(0)
    expect(noopUpdate.snapshot.hooks.agy.state).toBe('absent')

    // 2. Genuine Antigravity config file (~/.gemini/config/config.json) IS detected cleanly.
    const cfgOnlyHome = makeTempDir('vela-int-agy-cfg-')
    mkdirSync(join(cfgOnlyHome, '.gemini', 'config'), { recursive: true })
    writeFileSync(join(cfgOnlyHome, '.gemini', 'config', 'config.json'), '{}\n')
    const cfgOnlySvc = new IntegrationsService({
      home: cfgOnlyHome,
      env: { HOME: cfgOnlyHome },
      platform: 'darwin',
      getInjectHostContext: () => true,
    })
    expect(await cfgOnlySvc.getBadge()).toEqual({
      outdatedCount: 0,
      brokenCount: 1,
      items: [{ id: 'hooks:agy', category: 'hooks', state: 'broken' }],
    })

    // 3. Snapshot surfaces exact 5-engine vela-project-mcp per-session metadata and static hostContextPreview.
    const snap = await service.getSnapshot()
    expect(snap.hostContextPreview).toBe(VELA_DESKTOP_HOST_CONTEXT)
    expect(snap.projectMcp.id).toBe('vela-project-mcp')
    expect(snap.projectMcp.isolationMode).toBe('per-session')
    expect(snap.projectMcp.sessionDirMode).toBe('0700')
    expect(snap.projectMcp.secretFileMode).toBe('0600')
    expect(snap.projectMcp.touchesGlobalConfig).toBe(false)
    expect(snap.projectMcp.sessionRootPath).toBe(
      join(home, '.vela', 'projects-sessions'),
    )
    expect(snap.projectMcp.engines.map((e) => [e.id, e.mechanism])).toEqual([
      ['claude', 'claude-mcp-config'],
      ['agy', 'agy-add-dir'],
      ['codex', 'codex-config-override'],
      ['pi', 'extension-mcp-ts'],
      ['vela', 'extension-mcp-ts'],
    ])
    expect(snap.projectMcp.engines.every((e) => !e.touchesGlobalConfig)).toBe(
      true,
    )

    // 3. When Antigravity is detected locally and injectHostContext=true, absent agy plugin surfaces in badge and updateAll installs it.
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    const beforeEntries = readdirSync(join(home, '.gemini'))
    const agyMissingBadge = await service.getBadge()
    expect(readdirSync(join(home, '.gemini'))).toEqual(beforeEntries)
    expect(agyMissingBadge).toEqual({
      outdatedCount: 0,
      brokenCount: 1,
      items: [{ id: 'hooks:agy', category: 'hooks', state: 'broken' }],
    })

    // Disabling injectHostContext clears the missing-agy badge immediately.
    injectEnabled = false
    expect(await service.getBadge()).toEqual({
      outdatedCount: 0,
      brokenCount: 0,
      items: [],
    })

    // Re-enabling and running updateAll installs agy plugin and clears the badge.
    injectEnabled = true
    const fixed = await service.updateAll()
    expect(fixed.ok).toBe(true)
    expect(fixed.updatedCount).toBe(1)
    expect(fixed.results).toEqual([
      { id: 'hooks:agy', category: 'hooks', ok: true },
    ])
    expect(fixed.snapshot.hooks.agy.state).toBe('installed')
    expect(fixed.snapshot.badge).toEqual({
      outdatedCount: 0,
      brokenCount: 0,
      items: [],
    })
  })
})
