import { afterEach, describe, expect, it, mock } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as realSetupHooks from '../../../packages/vela/src/cli/setup-hooks.ts'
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

const { IntegrationsService, dispatchIntegrationsRequest, isSemverOlder } =
  await import('../src/main/integrations/service.ts')

const { manageAgyHostContextHook, resolveAgyHostContextPluginDir } =
  await import('../src/main/herdr/adapters/agy/host-context-hook.ts')

const { manageIntelligentUiSkill, resolveSharedIntelligentUiSkillDir } =
  await import('../src/main/integrations/intelligent-ui-skill.ts')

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
      manageIntelligentUiSkill('claude', 'install', {
        home,
        env,
        bundledSkillPath: bundledFile,
        appVersion: '0.14.25',
      }).ok,
    ).toBe(true)
    expect(
      manageIntelligentUiSkill('agy', 'install', {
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
    const sharedDir = resolveSharedIntelligentUiSkillDir({ home, env })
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
      { method: 'manageHook', id: 'pi', action: 'install' },
      { method: 'manageHook', id: 'agy', action: 'replace' },
      { method: 'manageOpenArtifacts', id: 'cursor', action: 'install' },
      { method: 'manageOpenArtifacts', id: 'vela', action: 'remove' },
      { method: 'manageCliLauncher', action: 'update' },
    ]
    for (const payload of invalidPayloads) {
      expect(() => dispatchIntegrationsRequest(service, payload)).toThrow(
        TypeError,
      )
    }

    // Verify `vela:integrations:request` is strictly absent from Mobile Bridge sources.
    const mobileBridgeDir = join(
      import.meta.dir,
      '..',
      'src',
      'main',
      'mobile-bridge',
    )
    for (const file of readdirSync(mobileBridgeDir)) {
      if (!file.endsWith('.ts')) continue
      const content = readFileSync(join(mobileBridgeDir, file), 'utf8')
      expect(content).not.toContain('vela:integrations')
      expect(content).not.toContain('IntegrationsService')
    }

    // Verify symlinked installs.json is ignored safely by fast getBadge().
    const outside = makeTempDir('vela-int-outside-')
    const outsideFile = join(outside, 'installs.json')
    writeFileSync(
      outsideFile,
      JSON.stringify({
        version: 1,
        apps: { 'claude-code': { version: '0.1.0' } },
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
})
