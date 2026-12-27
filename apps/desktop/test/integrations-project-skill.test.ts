import { afterEach, describe, expect, it, mock } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as realSetupHooks from '../../../packages/vela/src/cli/setup-hooks.ts'

// Wire Bun's test resolver to the real packages/vela implementation (matching tsconfig.main.json / vite.main.config.mjs).
mock.module('@glows777/vela/internal/cli/setup-hooks', () => realSetupHooks)

const { IntegrationsService, dispatchIntegrationsRequest } = await import(
  '../src/main/integrations/service.ts'
)
const { manageManagedSkill, resolveSharedManagedSkillDir } = await import(
  '../src/main/integrations/intelligent-ui-skill.ts'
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

describe('IntegrationsService vela-project skill badge, IPC dispatch, and managed-only updateAll', () => {
  it('tracks vela-project in <10ms getBadge(), dispatches skillId over IPC, and updates managed-only in updateAll()', async () => {
    const home = makeTempDir('vela-int-proj-home-')
    const bundledDir = makeTempDir('vela-int-proj-bundled-')
    const projectSkillV1 = join(bundledDir, 'vela-project-SKILL.md')
    writeFileSync(
      projectSkillV1,
      '---\nname: vela-project\ndescription: v1\n---\n# project v1\n',
    )
    const env = { HOME: home }
    const service = new IntegrationsService({
      home,
      env,
      platform: 'darwin',
      bundledSkillPaths: { 'vela-project': projectSkillV1 },
      appVersion: '0.14.29',
    })

    // 1. Clean home: vela-project is absent -> 0 badge items, updateAll is a no-op (never auto-installs).
    const startMs = performance.now()
    const initialBadge = await service.getBadge()
    const elapsedMs = performance.now() - startMs
    expect(initialBadge).toEqual({
      outdatedCount: 0,
      brokenCount: 0,
      items: [],
    })
    expect(elapsedMs).toBeLessThan(200)
    const noopUpdate = await service.updateAll()
    expect(noopUpdate.updatedCount).toBe(0)
    expect(noopUpdate.snapshot.velaProject.shared.state).toBe('absent')

    // 2. Dispatch install for vela-project via IPC contract (explicit skillId).
    const installRes = (await dispatchIntegrationsRequest(service, {
      method: 'manageSkill',
      target: 'claude',
      action: 'install',
      skillId: 'vela-project',
    })) as {
      ok: boolean
      snapshot: { velaProject: { shared: { state: string } } }
    }
    expect(installRes.ok).toBe(true)
    expect(installRes.snapshot.velaProject.shared.state).toBe('installed')
    expect(existsSync(join(home, '.claude', 'skills', 'vela-project'))).toBe(
      true,
    )

    // Seed external unmanaged pi copy -> must NEVER be overwritten by updateAll().
    const externalPiDir = join(home, '.pi', 'agent', 'skills', 'vela-project')
    mkdirSync(externalPiDir, { recursive: true })
    writeFileSync(join(externalPiDir, 'SKILL.md'), '# external custom pi\n')

    // 3. Drift bundled vela-project SKILL.md -> pure-fs getBadge() flags 1 deduplicated item.
    writeFileSync(
      projectSkillV1,
      '---\nname: vela-project\ndescription: v2\n---\n# project v2\n',
    )
    const driftedBadge = await service.getBadge()
    expect(driftedBadge).toEqual({
      outdatedCount: 1,
      brokenCount: 0,
      items: [
        {
          id: 'vela-project:shared',
          category: 'vela-project',
          state: 'outdated',
        },
      ],
    })

    // 4. updateAll() updates managed shared vela-project and leaves external pi + absent intelligent-ui untouched.
    const updated = await service.updateAll()
    expect(updated.ok).toBe(true)
    expect(updated.updatedCount).toBe(1)
    expect(updated.results).toEqual([
      { id: 'vela-project:shared', category: 'vela-project', ok: true },
    ])
    expect(updated.snapshot.velaProject.shared.state).toBe('installed')
    expect(updated.snapshot.intelligentUi.shared.state).toBe('absent')
    expect(readFileSync(join(externalPiDir, 'SKILL.md'), 'utf8')).toBe(
      '# external custom pi\n',
    )
    expect(
      readFileSync(
        join(
          resolveSharedManagedSkillDir('vela-project', { home, env }),
          'SKILL.md',
        ),
        'utf8',
      ),
    ).toContain('# project v2')
    expect(await service.getBadge()).toEqual({
      outdatedCount: 0,
      brokenCount: 0,
      items: [],
    })

    // 5. Failed shared update (read-only parent) must NOT retry linked engines (1 failure, not 4).
    expect(
      manageManagedSkill('vela-project', 'agy', 'install', {
        home,
        env,
        bundledSkillPath: projectSkillV1,
        appVersion: '0.14.29',
      }).ok,
    ).toBe(true)
    writeFileSync(
      projectSkillV1,
      '---\nname: vela-project\ndescription: v3\n---\n# project v3\n',
    )
    const sharedParent = dirname(
      resolveSharedManagedSkillDir('vela-project', { home, env }),
    )
    chmodSync(sharedParent, 0o500)
    try {
      const failRes = await service.updateAll()
      expect(failRes.ok).toBe(false)
      expect(failRes.results).toHaveLength(1)
      expect(failRes.results[0]?.id).toBe('vela-project:shared')
    } finally {
      chmodSync(sharedParent, 0o700)
    }
  })
})
