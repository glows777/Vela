import { afterEach, describe, expect, it, mock } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import * as realSetupHooks from '../../../../packages/vela/src/cli/setup-hooks.ts'
import { createBridgeServer } from '../../src/bridge/server.ts'
import { inspectHarnessDiagnostics } from '../../src/main/integrations/harness-doctor.ts'
import {
  manageSafetyGuard,
  type SafetyGuardOptions,
} from '../../src/main/integrations/safety-guard.ts'
import { SAFETY_GUARD_MJS_HEADER } from '../../src/main/integrations/safety-guard-script.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

mock.module('@glows777/vela/internal/cli/setup-hooks', () => realSetupHooks)

const { IntegrationsService } = await import(
  '../../src/main/integrations/service.ts'
)
const { createHostServiceRouter } = await import(
  '../../src/main/protocol-router/index.ts'
)
const { registerIntegrationsDomain } = await import(
  '../../src/main/protocol-router/integrations-domain.ts'
)
const { manageManagedSkill } = await import(
  '../../src/main/integrations/intelligent-ui-skill.ts'
)
const { manageAgyHostContextHook, resolveAgyHostContextPluginDir } =
  await import('../../src/main/herdr/adapters/agy/host-context-hook.ts')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  return makeTrackedTempDir(tempDirs, prefix)
}

afterEach(() => {
  cleanupTrackedTempDirs(tempDirs)
})

function snapshotFsTree(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    const entries = readdirSync(dir).sort((a, b) => a.localeCompare(b))
    for (const name of entries) {
      const full = join(dir, name)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) {
        out.push(`L:${full}->${readlinkSync(full)}`)
      } else if (st.isDirectory()) {
        out.push(`D:${full}`)
        walk(full)
      } else {
        out.push(`F:${full}:${st.size}:${st.mtimeMs}`)
      }
    }
  }
  walk(root)
  return out
}

describe('harness-doctor: strictly read-only pure-FS cross-engine inspection', () => {
  it('detects broken/dangling symlinks across ~/.agents/skills and all 5 engine skill dirs, unreadable dirs, and cross-engine drift without mutating disk', () => {
    const home = makeTempDir('vela-doctor-skills-')
    const sharedSkills = join(home, '.agents', 'skills')
    const engineSkillDirs = [
      join(home, '.vela', 'skills'),
      join(home, '.claude', 'skills'),
      join(home, '.codex', 'skills'),
      join(home, '.gemini', 'antigravity-cli', 'skills'),
      join(home, '.pi', 'agent', 'skills'),
    ]
    mkdirSync(sharedSkills, { recursive: true })
    for (const dir of engineSkillDirs) {
      mkdirSync(dir, { recursive: true })
    }

    // Seed 2 valid shared skills + 1 broken symlink in ~/.agents/skills
    const skillAlpha = join(sharedSkills, 'alpha')
    const skillBeta = join(sharedSkills, 'beta')
    mkdirSync(skillAlpha, { recursive: true })
    mkdirSync(skillBeta, { recursive: true })
    writeFileSync(join(skillAlpha, 'SKILL.md'), '# alpha\n')
    writeFileSync(join(skillBeta, 'SKILL.md'), '# beta\n')
    symlinkSync(
      join(home, 'missing-shared-target'),
      join(sharedSkills, 'dangling-shared'),
    )

    // Claude has alpha symlinked (missing beta -> drift!) + 1 dangling symlink
    symlinkSync(skillAlpha, join(home, '.claude', 'skills', 'alpha'))
    symlinkSync(
      join(home, 'missing-claude-target'),
      join(home, '.claude', 'skills', 'broken-claude'),
    )

    // Antigravity has both alpha & beta (no drift), plus 1 dangling symlink
    symlinkSync(
      skillAlpha,
      join(home, '.gemini', 'antigravity-cli', 'skills', 'alpha'),
    )
    symlinkSync(
      skillBeta,
      join(home, '.gemini', 'antigravity-cli', 'skills', 'beta'),
    )
    symlinkSync(
      join(home, 'missing-agy-target'),
      join(home, '.gemini', 'antigravity-cli', 'skills', 'broken-agy'),
    )

    // Pi has no skills (missing alpha, beta -> drift!) + 1 dangling symlink
    symlinkSync(
      join(home, 'missing-pi-target'),
      join(home, '.pi', 'agent', 'skills', 'broken-pi'),
    )

    // Vela & Codex have their own dangling symlinks (but native shared -> zero drift warning)
    symlinkSync(
      join(home, 'missing-vela-target'),
      join(home, '.vela', 'skills', 'broken-vela'),
    )
    symlinkSync(
      join(home, 'missing-codex-target'),
      join(home, '.codex', 'skills', 'broken-codex'),
    )

    const beforeTree = snapshotFsTree(home)
    const startedAt = performance.now()
    const diag = inspectHarnessDiagnostics({
      home,
      env: { HOME: home },
      platform: 'darwin',
      now: () => 1_700_000_000_000,
    })
    const elapsedMs = performance.now() - startedAt
    const afterTree = snapshotFsTree(home)

    // Strictly read-only: zero files created or modified (including ~/.agents/).
    expect(afterTree).toEqual(beforeTree)
    expect(elapsedMs).toBeLessThan(200)
    expect(diag.checkedAt).toBe(1_700_000_000_000)

    // Verify all 6 skill directory summaries.
    expect(diag.engineSkillCounts.map((c) => c.id)).toEqual([
      'shared',
      'claude',
      'codex',
      'agy',
      'pi',
      'vela',
    ])
    const byId = new Map(diag.engineSkillCounts.map((c) => [c.id, c]))
    expect(byId.get('shared')).toMatchObject({
      exists: true,
      skillCount: 2,
      brokenSymlinkCount: 1,
    })
    expect(byId.get('claude')).toMatchObject({
      exists: true,
      skillCount: 1,
      brokenSymlinkCount: 1,
    })
    expect(byId.get('agy')).toMatchObject({
      exists: true,
      skillCount: 2,
      brokenSymlinkCount: 1,
    })
    expect(byId.get('pi')).toMatchObject({
      exists: true,
      skillCount: 0,
      brokenSymlinkCount: 1,
    })
    expect(byId.get('vela')?.brokenSymlinkCount).toBe(1)
    expect(byId.get('codex')?.brokenSymlinkCount).toBe(1)

    // All 6 broken symlinks reported as `error`.
    const brokenFindings = diag.findings.filter(
      (f) => f.code === 'skill_broken_symlink',
    )
    expect(brokenFindings).toHaveLength(6)
    expect(brokenFindings.every((f) => f.severity === 'error')).toBe(true)

    // Cross-engine skill drift flagged strictly for non-native engines missing shared skills (claude & pi, not agy/vela/codex).
    const driftFindings = diag.findings.filter(
      (f) => f.code === 'skill_cross_engine_drift',
    )
    expect(driftFindings.map((f) => f.engine).sort()).toEqual(['claude', 'pi'])
    expect(driftFindings.every((f) => f.severity === 'warning')).toBe(true)

    // Unreadable directory produces a `warning` cleanly without throwing
    // AND does NOT emit a spurious `skill_cross_engine_drift` for that unreadable dir.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const unreadableDir = join(home, '.pi', 'agent', 'skills')
      chmodSync(unreadableDir, 0o000)
      try {
        const unreadableDiag = inspectHarnessDiagnostics({
          home,
          env: { HOME: home },
          platform: 'darwin',
        })
        expect(
          unreadableDiag.findings.some(
            (f) =>
              f.code === 'skill_dir_unreadable' &&
              f.severity === 'warning' &&
              f.engine === 'pi',
          ),
        ).toBe(true)
        expect(
          unreadableDiag.findings.some(
            (f) => f.code === 'skill_cross_engine_drift' && f.engine === 'pi',
          ),
        ).toBe(false)
      } finally {
        chmodSync(unreadableDir, 0o755)
      }
    }
  })

  it('scans Antigravity ~/.gemini/config/skills and ~/.gemini/skills in union, catches broken symlinks there, and ignores plain non-skill folders lacking SKILL.md', () => {
    const home = makeTempDir('vela-doctor-agy-union-')
    const sharedSkills = join(home, '.agents', 'skills')
    const agyConfigSkills = join(home, '.gemini', 'config', 'skills')
    const agyLegacySkills = join(home, '.gemini', 'skills')
    const claudeSkills = join(home, '.claude', 'skills')
    mkdirSync(join(sharedSkills, 'alpha'), { recursive: true })
    mkdirSync(join(sharedSkills, 'beta'), { recursive: true })
    mkdirSync(join(sharedSkills, 'archive'), { recursive: true }) // No SKILL.md -> must be ignored!
    writeFileSync(join(sharedSkills, 'alpha', 'SKILL.md'), '# alpha\n')
    writeFileSync(join(sharedSkills, 'beta', 'SKILL.md'), '# beta\n')

    mkdirSync(agyConfigSkills, { recursive: true })
    mkdirSync(agyLegacySkills, { recursive: true })
    mkdirSync(join(claudeSkills, 'scripts'), { recursive: true }) // No SKILL.md -> must NOT count or mask drift!
    mkdirSync(join(claudeSkills, 'alpha'), { recursive: true }) // Empty dir without SKILL.md -> must NOT mask missing alpha!

    // Antigravity has alpha in ~/.gemini/config/skills, beta in ~/.gemini/skills, plus a broken symlink in ~/.gemini/skills.
    symlinkSync(join(sharedSkills, 'alpha'), join(agyConfigSkills, 'alpha'))
    symlinkSync(join(sharedSkills, 'beta'), join(agyLegacySkills, 'beta'))
    symlinkSync(
      join(home, 'missing-agy-legacy-target'),
      join(agyLegacySkills, 'dangling-legacy'),
    )

    const diag = inspectHarnessDiagnostics({
      home,
      env: { HOME: home },
      platform: 'darwin',
    })
    const byId = new Map(diag.engineSkillCounts.map((c) => [c.id, c]))
    expect(byId.get('shared')?.skillCount).toBe(2)
    expect(byId.get('agy')).toMatchObject({
      exists: true,
      skillCount: 2,
      brokenSymlinkCount: 1,
    })
    expect(byId.get('claude')?.skillCount).toBe(0)

    // Antigravity satisfied both shared skills across union dirs -> zero drift, 1 broken symlink error.
    expect(
      diag.findings.some(
        (f) => f.code === 'skill_cross_engine_drift' && f.engine === 'agy',
      ),
    ).toBe(false)
    expect(
      diag.findings.some(
        (f) =>
          f.code === 'skill_broken_symlink' &&
          f.engine === 'agy' &&
          f.path === join(agyLegacySkills, 'dangling-legacy'),
      ),
    ).toBe(true)

    // Claude's empty alpha/ + scripts/ without SKILL.md must NOT mask missing alpha & beta.
    const claudeDrift = diag.findings.find(
      (f) => f.code === 'skill_cross_engine_drift' && f.engine === 'claude',
    )
    expect(claudeDrift?.params?.missingCount).toBe(2)
  })

  it('reports safety guard invalid_json/outdated/absent/untrusted-repo and Vela managed integration drift cleanly', () => {
    const home = makeTempDir('vela-doctor-guards-')
    const bundledDir = makeTempDir('vela-doctor-bundled-')
    const bundledFile = join(bundledDir, 'SKILL.md')
    writeFileSync(bundledFile, '# v1\n')

    const repoDir = join(home, 'untrusted-repo')
    mkdirSync(join(repoDir, '.git'), { recursive: true })
    mkdirSync(join(repoDir, '.vela', 'guards'), { recursive: true })
    writeFileSync(
      join(repoDir, '.vela', 'guards', 'repo-check.mjs'),
      'export default {}\n',
    )

    // Install safety guards on codex & vela, then drift runner so they become outdated.
    const sgOpts: SafetyGuardOptions = {
      home,
      env: { HOME: home },
      platform: 'darwin',
      cwd: repoDir,
    }
    expect(manageSafetyGuard('codex', 'install', sgOpts).ok).toBe(true)
    const installedVela = manageSafetyGuard('vela', 'install', sgOpts)
    expect(installedVela.ok).toBe(true)
    writeFileSync(
      installedVela.snapshot.scriptPath,
      `#!/usr/bin/env node\n${SAFETY_GUARD_MJS_HEADER}\n// version: 0.0.1\n`,
    )

    // Seed invalid JSON in Claude settings.json (detected engine -> invalid_json error for both safety guard & hook).
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', 'settings.json'), '{ invalid json')

    // Seed detected pi directory without safety guard -> safety_guard_absent warning.
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })

    // Seed outdated intelligent-ui managed skill & outdated agy plugin.
    expect(
      manageManagedSkill('intelligent-ui', 'shared', 'install', {
        home,
        env: { HOME: home },
        bundledSkillPath: bundledFile,
        appVersion: '0.18.0',
      }).ok,
    ).toBe(true)
    writeFileSync(bundledFile, '# v2\n')
    expect(
      manageAgyHostContextHook('install', {
        home,
        env: { HOME: home },
        platform: 'darwin',
      }).ok,
    ).toBe(true)
    writeFileSync(
      join(
        resolveAgyHostContextPluginDir({ home, env: { HOME: home } }),
        'plugin.json',
      ),
      JSON.stringify({ name: 'vela-desktop-host', version: '1.0.0' }),
    )

    const beforeTree = snapshotFsTree(home)
    const diag = inspectHarnessDiagnostics({
      home,
      env: { HOME: home },
      platform: 'darwin',
      bundledSkillPath: bundledFile,
      safetyGuardCwd: repoDir,
      openArtifactsSnapshot: {
        runtimeVersion: '0.32.1',
        available: true,
        agents: (
          [
            ['codex', 'Codex', 'outdated'],
            ['claude-code', 'Claude Code', 'broken'],
          ] as const
        ).map(([id, title, state]) => ({
          id,
          title,
          found: true,
          state,
          version: '0.31.0',
          actions: ['update', 'uninstall'] as ('update' | 'uninstall')[],
        })),
      },
    })
    expect(snapshotFsTree(home)).toEqual(beforeTree)

    const codes = new Set(diag.findings.map((f) => f.code))
    expect(codes.has('safety_guard_invalid_json')).toBe(true)
    expect(codes.has('safety_guard_outdated')).toBe(true)
    expect(codes.has('safety_guard_absent')).toBe(true)
    expect(codes.has('safety_guard_untrusted_repo_skipped')).toBe(true)
    expect(codes.has('integration_skill_outdated')).toBe(true)
    expect(codes.has('integration_hook_outdated')).toBe(true)
    expect(codes.has('integration_hook_invalid_json')).toBe(true)
    expect(codes.has('integration_open_artifacts_outdated')).toBe(true)
    expect(codes.has('integration_open_artifacts_broken')).toBe(true)

    expect(diag.counts.error).toBe(
      diag.findings.filter((f) => f.severity === 'error').length,
    )
    expect(diag.counts.warning).toBe(
      diag.findings.filter((f) => f.severity === 'warning').length,
    )
    expect(diag.counts.error).toBeGreaterThanOrEqual(3)
  })
})

describe('integrations-domain & service: local-electron-only enforcement and safety-guard/diagnostics RPCs', () => {
  it('enforces local-electron-only on all 3 new methods and validates manageSafetyGuard, setSafetyGuardRepoTrust, and getHarnessDiagnostics', async () => {
    const home = makeTempDir('vela-int-rpc-b3a-')
    const gitRepo = join(home, 'valid-repo')
    const nonGitDir = join(home, 'not-a-git-repo')
    mkdirSync(join(gitRepo, '.git'), { recursive: true })
    mkdirSync(nonGitDir, { recursive: true })

    const service = new IntegrationsService({
      home,
      env: { HOME: home },
      platform: 'darwin',
      safetyGuardCwd: gitRepo,
    })
    const router = createHostServiceRouter()
    registerIntegrationsDomain(router, service)

    // 1. Bridge callers MUST be rejected with unauthorized on every new method.
    for (const req of [
      { method: 'manageSafetyGuard', target: 'claude', action: 'install' },
      { method: 'setSafetyGuardRepoTrust', repoPath: gitRepo, trusted: true },
      { method: 'getHarnessDiagnostics' },
    ]) {
      await expect(
        router.dispatch('integrations', req, { caller: 'bridge' }),
      ).rejects.toMatchObject({ code: 'unauthorized' })
    }

    // Mobile Bridge server itself never registers `integrations`.
    const bridgeCfgDir = makeTempDir('vela-int-b3a-bridge-')
    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Safety Guard Isolation Test',
      heartbeatIntervalMs: 0,
      notificationEnv: { VELA_OPEN_ARTIFACTS: 'off' },
      herdrOptions: { socketPath: join(bridgeCfgDir, 'no-herdr.sock') },
      configOptions: { configPath: join(bridgeCfgDir, 'bridge-cfg.json') },
    })
    try {
      expect(bridge.router.hasDomain('integrations' as never)).toBe(false)
      await expect(
        bridge.router.dispatch(
          'integrations' as never,
          { method: 'getHarnessDiagnostics' },
          { caller: 'bridge' },
        ),
      ).rejects.toMatchObject({ code: 'unauthorized' })
    } finally {
      await bridge.dispose()
    }

    // 2. Invalid payloads throw TypeError at Zod boundary (control chars, NUL, empty, >4096 chars, invalid target/action).
    const invalidPayloads: unknown[] = [
      { method: 'manageSafetyGuard', target: 'cursor', action: 'install' },
      { method: 'manageSafetyGuard', target: 'claude', action: 'replace' },
      { method: 'setSafetyGuardRepoTrust', repoPath: '', trusted: true },
      { method: 'setSafetyGuardRepoTrust', repoPath: '   ', trusted: true },
      { method: 'setSafetyGuardRepoTrust', repoPath: '.', trusted: true },
      { method: 'setSafetyGuardRepoTrust', repoPath: '..', trusted: true },
      {
        method: 'setSafetyGuardRepoTrust',
        repoPath: 'relative/dir',
        trusted: true,
      },
      { method: 'setSafetyGuardRepoTrust', repoPath: '~', trusted: true },
      {
        method: 'setSafetyGuardRepoTrust',
        repoPath: `${gitRepo}\0`,
        trusted: true,
      },
      {
        method: 'setSafetyGuardRepoTrust',
        repoPath: `${gitRepo}\n`,
        trusted: true,
      },
      {
        method: 'setSafetyGuardRepoTrust',
        repoPath: `\t${gitRepo}`,
        trusted: true,
      },
      {
        method: 'setSafetyGuardRepoTrust',
        repoPath: 'a'.repeat(4097),
        trusted: true,
      },
      {
        method: 'setSafetyGuardRepoTrust',
        repoPath: gitRepo,
        trusted: 'yes',
      },
    ]
    for (const payload of invalidPayloads) {
      await expect(
        router.dispatch('integrations', payload, {
          caller: 'local-electron-only',
        }),
      ).rejects.toThrow(TypeError)
    }

    // 3. Non-git directory fails loudly with an actionable error and writes zero allowlist entries.
    const nonGitRes = (await router.dispatch(
      'integrations',
      {
        method: 'setSafetyGuardRepoTrust',
        repoPath: nonGitDir,
        trusted: true,
      },
      { caller: 'local-electron-only' },
    )) as {
      ok: boolean
      error?: string
      snapshot: { safetyGuards?: { trustedGuardRepos: string[] } }
    }
    expect(nonGitRes.ok).toBe(false)
    expect(nonGitRes.error).toContain('Git repository')
    expect(nonGitRes.snapshot.safetyGuards?.trustedGuardRepos).toEqual([])

    // 3b. Direct service call rejects relative paths fail-closed (never resolves against process.cwd()).
    for (const rel of ['.', '..', 'relative/dir']) {
      const relRes = await service.setSafetyGuardRepoTrust(rel, true)
      expect(relRes.ok, `relative rejected: ${rel}`).toBe(false)
      expect(relRes.error).toContain('absolute path')
    }

    // 4. Tilde path `~/valid-repo` expands strictly against isolated homeDir (never process.cwd()),
    // writes 0600 allowlist, and revoking still succeeds even if the repo path is replaced by a file/symlink!
    const tildeTrustRes = (await router.dispatch(
      'integrations',
      {
        method: 'setSafetyGuardRepoTrust',
        repoPath: '  ~/valid-repo  ',
        trusted: true,
      },
      { caller: 'local-electron-only' },
    )) as {
      ok: boolean
      snapshot: { safetyGuards?: { trustedGuardRepos: string[] } }
    }
    expect(tildeTrustRes.ok).toBe(true)
    expect(tildeTrustRes.snapshot.safetyGuards?.trustedGuardRepos).toHaveLength(
      1,
    )
    const trustedCanonical =
      tildeTrustRes.snapshot.safetyGuards!.trustedGuardRepos[0]!
    const allowlistPath = join(home, '.vela', 'guards', 'trusted-repos.json')
    expect(existsSync(allowlistPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(allowlistPath).mode & 0o777).toBe(0o600)
    }

    // Replace trusted repo path with a regular file -> Revoke must still succeed cleanly!
    const replacedPath = join(home, 'replaced-repo')
    mkdirSync(join(replacedPath, '.git'), { recursive: true })
    const replacedTrust = await service.setSafetyGuardRepoTrust(
      replacedPath,
      true,
    )
    expect(replacedTrust.ok).toBe(true)
    const replacedCanonical =
      replacedTrust.snapshot.safetyGuards!.trustedGuardRepos.find((p) =>
        p.endsWith('replaced-repo'),
      )!
    const { rmSync } = await import('node:fs')
    rmSync(replacedPath, { recursive: true, force: true })
    writeFileSync(replacedPath, 'now a regular file\n')
    const revokeDamaged = await service.setSafetyGuardRepoTrust(
      replacedCanonical,
      false,
    )
    expect(revokeDamaged.ok).toBe(true)
    expect(
      revokeDamaged.snapshot.safetyGuards?.trustedGuardRepos.includes(
        replacedCanonical,
      ),
    ).toBe(false)

    const revokeRes = (await router.dispatch(
      'integrations',
      {
        method: 'setSafetyGuardRepoTrust',
        repoPath: trustedCanonical,
        trusted: false,
      },
      { caller: 'local-electron-only' },
    )) as {
      ok: boolean
      snapshot: { safetyGuards?: { trustedGuardRepos: string[] } }
    }
    expect(revokeRes.ok).toBe(true)
    expect(revokeRes.snapshot.safetyGuards?.trustedGuardRepos).toEqual([])

    // 5. manageSafetyGuard + getHarnessDiagnostics work cleanly over local-electron-only router without touching ~/.agents/.
    const installRes = (await router.dispatch(
      'integrations',
      { method: 'manageSafetyGuard', target: 'pi', action: 'install' },
      { caller: 'local-electron-only' },
    )) as {
      ok: boolean
      snapshot: {
        safetyGuards?: { engines: Array<{ id: string; state: string }> }
      }
    }
    expect(installRes.ok).toBe(true)
    expect(
      installRes.snapshot.safetyGuards?.engines.find((e) => e.id === 'pi')
        ?.state,
    ).toBe('installed')
    expect(existsSync(join(home, '.agents'))).toBe(false)

    const diagRes = (await router.dispatch(
      'integrations',
      { method: 'getHarnessDiagnostics' },
      { caller: 'local-electron-only' },
    )) as {
      checkedAt: number
      counts: { healthy: number; warning: number; error: number }
      engineSkillCounts: Array<{ id: string }>
    }
    expect(typeof diagRes.checkedAt).toBe('number')
    expect(diagRes.engineSkillCounts).toHaveLength(6)
    expect(diagRes.counts.error).toBe(0)
    expect(existsSync(join(home, '.agents'))).toBe(false)
  })

  it('reinspects Open Artifacts filesystem state freshly on getHarnessDiagnostics() even after getSnapshot() loaded an earlier snapshot', async () => {
    const home = makeTempDir('vela-int-oa-rescan-')
    const claudePluginDir = join(home, '.claude', 'oa-plugin')
    const installsDir = join(home, '.agents', 'open-artifacts', 'agent-plugins')
    mkdirSync(claudePluginDir, { recursive: true })
    mkdirSync(installsDir, { recursive: true })
    const installsPath = join(installsDir, 'installs.json')
    writeFileSync(
      installsPath,
      JSON.stringify({
        version: 1,
        apps: {
          'claude-code': { version: '0.31.0', path: claudePluginDir },
        },
      }),
    )

    const staleOaBridge = {
      listAgentIntegrations: async () => ({
        runtimeVersion: '0.32.1',
        available: true,
        agents: [
          {
            id: 'claude-code' as const,
            title: 'Claude Code',
            found: true,
            state: 'outdated' as const,
            version: '0.31.0',
            actions: ['update' as const, 'uninstall' as const],
          },
        ],
      }),
      manageAgentIntegration: async () => {
        throw new Error('not expected')
      },
    }

    const service = new IntegrationsService({
      home,
      env: { HOME: home },
      platform: 'darwin',
      openArtifactsRuntimeVersion: '0.32.1',
      openArtifactsAgents: staleOaBridge,
    })

    // Populate Settings snapshot first, then verify diagnostics sees outdated OA on disk.
    await service.getSnapshot()
    const before = await service.getHarnessDiagnostics()
    expect(
      before.findings.some(
        (f) => f.code === 'integration_open_artifacts_outdated',
      ),
    ).toBe(true)

    // External repair/upgrade updates installs.json on disk while Settings stays open.
    writeFileSync(
      installsPath,
      JSON.stringify({
        version: 1,
        apps: {
          'claude-code': { version: '0.32.1', path: claudePluginDir },
        },
      }),
    )

    const after = await service.getHarnessDiagnostics()
    expect(
      after.findings.some(
        (f) => f.code === 'integration_open_artifacts_outdated',
      ),
    ).toBe(false)
  })
})
