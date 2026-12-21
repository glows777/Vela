import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenArtifactsAgentManager } from '../src/main/artifacts/open-artifacts-agents.ts'
import { resolveBundledOpenArtifactsRuntime } from '../src/main/artifacts/open-artifacts-runtime.ts'
import {
  dispatchOpenArtifactsRequest,
  validateOpenArtifactsRequest,
} from '../src/main/artifacts/open-artifacts-security.ts'
import type { OpenArtifactsClientBridge } from '../src/shared/open-artifacts.ts'

describe('OpenArtifacts opt-in agent integrations manager and IPC validation (#1112)', () => {
  const tempDirs: string[] = []
  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('validates listAgentIntegrations and manageAgentIntegration strictly against allowlists', async () => {
    expect(
      validateOpenArtifactsRequest({ method: 'listAgentIntegrations' }),
    ).toEqual({ method: 'listAgentIntegrations' })

    for (const id of ['vela', 'claude-code', 'codex', 'antigravity', 'pi']) {
      for (const action of ['install', 'update', 'uninstall']) {
        expect(
          validateOpenArtifactsRequest({
            method: 'manageAgentIntegration',
            id,
            action,
          }),
        ).toEqual({
          method: 'manageAgentIntegration',
          id,
          action,
        })
      }
    }

    for (const bad of [
      { method: 'manageAgentIntegration', id: 'cursor', action: 'install' },
      { method: 'manageAgentIntegration', id: '../evil', action: 'install' },
      { method: 'manageAgentIntegration', id: 'vela', action: 'repair' },
      { method: 'manageAgentIntegration', id: 'codex', action: '--replace' },
      { method: 'manageAgentIntegration', id: '', action: 'install' },
    ]) {
      expect(() => validateOpenArtifactsRequest(bad)).toThrow()
    }

    const noopClient = {} as OpenArtifactsClientBridge
    expect(
      await dispatchOpenArtifactsRequest(noopClient, {
        method: 'listAgentIntegrations',
      }),
    ).toEqual({ runtimeVersion: null, available: false, agents: [] })
    await expect(
      dispatchOpenArtifactsRequest(noopClient, {
        method: 'manageAgentIntegration',
        id: 'vela',
        action: 'install',
      }),
    ).rejects.toThrow(/not configured/)
  })

  test('fails closed when disabled or when no bundled runtime is available', async () => {
    const disabledMgr = new OpenArtifactsAgentManager({
      runtime: resolveBundledOpenArtifactsRuntime(),
      env: { VELA_OPEN_ARTIFACTS: 'off' },
    })
    expect(await disabledMgr.listAgentIntegrations()).toEqual({
      runtimeVersion: null,
      available: false,
      agents: [],
    })
    const disabledMut = await disabledMgr.manageAgentIntegration(
      'vela',
      'install',
    )
    expect(disabledMut.ok).toBe(false)
    expect(disabledMut.error).toMatch(/disabled/i)

    const missingMgr = new OpenArtifactsAgentManager({
      runtime: null,
      env: {},
    })
    expect(await missingMgr.listAgentIntegrations()).toEqual({
      runtimeVersion: null,
      available: false,
      agents: [],
    })
    const missingMut = await missingMgr.manageAgentIntegration(
      'vela',
      'install',
    )
    expect(missingMut.ok).toBe(false)
    expect(missingMut.error).toMatch(/runtime/i)
  })

  test('real bundled @openartifactsai/cli lists all 5 engines and installs/updates/removes Vela skill in isolated $HOME even when parent env has agent markers', async () => {
    const runtime = resolveBundledOpenArtifactsRuntime()
    expect(runtime).not.toBeNull()

    const fakeHome = makeTempDir('vela-oa-agents-home-')
    const fakeVelaDir = join(fakeHome, '.vela')
    const isolatedEnv: Record<string, string | undefined> = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      VELA_DIR: fakeVelaDir,
      OPEN_ARTIFACTS_HOME: join(fakeHome, '.agents', 'open-artifacts'),
      PATH: process.env.PATH,
      TMPDIR: tmpdir(),
      SHELL: process.env.SHELL,
      // Simulate Desktop launched from an agent terminal: Settings GUI must strip these!
      ANTIGRAVITY_AGENT: '1',
      ANTIGRAVITY_CONVERSATION_ID: 'conv-parent',
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: 'claude-parent',
    }

    const mgr = new OpenArtifactsAgentManager({
      runtime,
      env: isolatedEnv,
    })

    // 1. Read-only list returns all 5 engines in canonical order; Vela starts not_installed.
    const initial = await mgr.listAgentIntegrations()
    expect(initial.available).toBe(true)
    expect(initial.runtimeVersion).toBe(runtime!.version)
    expect(initial.agents.map((a) => a.id)).toEqual([
      'vela',
      'claude-code',
      'codex',
      'antigravity',
      'pi',
    ])
    const velaBefore = initial.agents[0]!
    expect(velaBefore.state).toBe('not_installed')
    expect(velaBefore.actions).toEqual(['install'])
    // Nothing was auto-installed on list!
    const skillDir = join(fakeVelaDir, 'skills', 'open-artifacts')
    expect(existsSync(skillDir)).toBe(false)
    expect(
      existsSync(join(fakeHome, '.agents', 'skills', 'open-artifacts')),
    ).toBe(false)

    // 2. Explicit Install writes ONLY into `<VELA_DIR>/skills/open-artifacts`.
    const installed = await mgr.manageAgentIntegration('vela', 'install')
    expect(installed.ok).toBe(true)
    expect(existsSync(join(skillDir, 'SKILL.md'))).toBe(true)
    expect(
      existsSync(join(fakeHome, '.agents', 'skills', 'open-artifacts')),
    ).toBe(false)
    const velaInstalled = installed.snapshot.agents.find(
      (a) => a.id === 'vela',
    )!
    expect(velaInstalled.state).toBe('installed')
    expect(velaInstalled.version).toBe(runtime!.version)
    expect(velaInstalled.actions).toEqual(['uninstall'])

    // 3. Explicit Update on managed skill succeeds cleanly.
    const updated = await mgr.manageAgentIntegration('vela', 'update')
    expect(updated.ok).toBe(true)
    expect(existsSync(join(skillDir, 'SKILL.md'))).toBe(true)

    // 4. Explicit Uninstall removes `<VELA_DIR>/skills/open-artifacts` cleanly.
    const removed = await mgr.manageAgentIntegration('vela', 'uninstall')
    expect(removed.ok).toBe(true)
    expect(existsSync(skillDir)).toBe(false)
    const velaAfter = removed.snapshot.agents.find((a) => a.id === 'vela')!
    expect(velaAfter.state).toBe('not_installed')
    expect(velaAfter.actions).toEqual(['install'])

    // 5. Manually placed unmanaged skill is detected honestly and NEVER overwritten or deleted.
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '# custom manual skill\n', 'utf8')
    const manualList = await mgr.listAgentIntegrations()
    const velaManual = manualList.agents.find((a) => a.id === 'vela')!
    expect(velaManual.state).toBe('installed')
    expect(velaManual.actions).toEqual([])
    expect(velaManual.note).toBe('Installed manually')
    const refusedRemove = await mgr.manageAgentIntegration('vela', 'uninstall')
    expect(refusedRemove.ok).toBe(false)
    expect(existsSync(join(skillDir, 'SKILL.md'))).toBe(true)
  }, 30_000)

  test('maps external agent plugin states (legacy migrate, broken repair, dev, not_found) and serializes CLI commands', async () => {
    const calls: string[][] = []
    let codexState = 'legacy'
    let codexActions = ['migrate', 'remove-legacy']
    let piState = 'broken'
    let piActions = ['repair', 'uninstall']

    const mgr = new OpenArtifactsAgentManager({
      env: { HOME: makeTempDir('vela-oa-mock-home-') },
      runCli: async (args) => {
        calls.push([...args])
        if (args[0] === 'agents' && args[1] === 'list') {
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              version: '0.32.1',
              apps: [
                {
                  id: 'claude-code',
                  title: 'Claude Code',
                  app: { found: true },
                  plugin: { state: 'current', version: '0.32.1' },
                  actions: ['uninstall', 'repair'],
                  notes: [],
                },
                {
                  id: 'codex',
                  title: 'Codex',
                  app: { found: true },
                  plugin: { state: codexState, version: '0.20.0' },
                  actions: codexActions,
                  notes: [],
                },
                {
                  id: 'antigravity',
                  title: 'Antigravity',
                  app: { found: false },
                  plugin: { state: 'absent', version: null },
                  actions: [],
                  notes: [],
                },
                {
                  id: 'pi',
                  title: 'Pi',
                  app: { found: true },
                  plugin: { state: piState, version: '0.31.0' },
                  actions: piActions,
                  notes: [],
                },
              ],
              skills: [],
            }),
          }
        }
        if (args[1] === 'migrate' && args[2] === 'codex') {
          codexState = 'current'
          codexActions = ['uninstall', 'repair']
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({ ok: true }),
          }
        }
        if (args[1] === 'repair' && args[2] === 'pi') {
          piState = 'current'
          piActions = ['uninstall', 'repair']
          return {
            ok: true,
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({ ok: true }),
          }
        }
        return {
          ok: false,
          exitCode: 1,
          stderr: 'unexpected command',
          stdout: '',
        }
      },
    })

    const initial = await mgr.listAgentIntegrations()
    expect(initial.agents.find((a) => a.id === 'claude-code')).toEqual({
      id: 'claude-code',
      title: 'Claude Code',
      found: true,
      state: 'installed',
      version: '0.32.1',
      actions: ['uninstall'],
    })
    expect(initial.agents.find((a) => a.id === 'codex')).toEqual({
      id: 'codex',
      title: 'Codex',
      found: true,
      state: 'outdated',
      version: '0.20.0',
      actions: ['update', 'uninstall'],
      note: 'Older plugin version detected',
    })
    expect(initial.agents.find((a) => a.id === 'antigravity')).toEqual({
      id: 'antigravity',
      title: 'Antigravity',
      found: false,
      state: 'not_found',
      version: null,
      actions: [],
    })
    expect(initial.agents.find((a) => a.id === 'pi')).toEqual({
      id: 'pi',
      title: 'Pi',
      found: true,
      state: 'broken',
      version: '0.31.0',
      actions: ['update', 'uninstall'],
      note: 'Plugin files need repair',
    })

    // Updating a legacy Codex plugin dispatches `agents migrate codex --json`.
    const migrated = await mgr.manageAgentIntegration('codex', 'update')
    expect(migrated.ok).toBe(true)
    expect(migrated.snapshot.agents.find((a) => a.id === 'codex')?.state).toBe(
      'installed',
    )
    expect(calls).toContainEqual(['agents', 'migrate', 'codex', '--json'])

    // Updating a broken Pi plugin dispatches `agents repair pi --json`.
    const repaired = await mgr.manageAgentIntegration('pi', 'update')
    expect(repaired.ok).toBe(true)
    expect(repaired.snapshot.agents.find((a) => a.id === 'pi')?.state).toBe(
      'installed',
    )
    expect(calls).toContainEqual(['agents', 'repair', 'pi', '--json'])

    // Installing an absent app that is not detected refuses cleanly.
    const refused = await mgr.manageAgentIntegration('antigravity', 'install')
    expect(refused.ok).toBe(false)
    expect(refused.error).toMatch(/not currently available/i)
  })
})
