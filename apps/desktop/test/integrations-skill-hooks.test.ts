import { afterEach, describe, expect, it, mock } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as realSetupHooks from '../../../packages/vela/src/cli/setup-hooks.ts'
import { SkillLoader } from '../../../packages/vela/src/driver/skills/loader.ts'

// Wire Bun's test resolver to the real packages/vela implementation (matching tsconfig.main.json / vite.main.config.mjs).
mock.module('@glows777/vela/internal/cli/setup-hooks', () => realSetupHooks)

const {
  inspectIntelligentUiSkill,
  inspectManagedSkill,
  manageIntelligentUiSkill,
  manageManagedSkill,
  resolveBundledIntelligentUiSkillPath,
  resolveBundledManagedSkillPath,
  resolveSharedIntelligentUiSkillDir,
  resolveSharedManagedSkillDir,
  INTELLIGENT_UI_SKILL_META_FILE,
} = await import('../src/main/integrations/intelligent-ui-skill.ts')

const { inspectDesktopEngineHooks, manageDesktopEngineHook } = await import(
  '../src/main/integrations/external-hooks.ts'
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

describe('intelligent-ui cross-engine skill manager (Decision 2A)', () => {
  it('resolves bundled SKILL.md from both dev checkout and packaged resourcesPath', () => {
    const devPath = resolveBundledIntelligentUiSkillPath()
    expect(devPath).not.toBeNull()
    expect(
      devPath!.endsWith(
        join('examples', 'skills', 'intelligent-ui', 'SKILL.md'),
      ),
    ).toBe(true)

    const fakeResources = makeTempDir('vela-resources-')
    const packagedSkill = join(
      fakeResources,
      'examples',
      'skills',
      'intelligent-ui',
      'SKILL.md',
    )
    mkdirSync(join(fakeResources, 'examples', 'skills', 'intelligent-ui'), {
      recursive: true,
    })
    writeFileSync(packagedSkill, '# Packaged Skill\n')
    expect(
      resolveBundledIntelligentUiSkillPath({
        isPackaged: true,
        resourcesPath: fakeResources,
      }),
    ).toBe(resolve(packagedSkill))
    expect(
      resolveBundledIntelligentUiSkillPath({
        isPackaged: true,
        resourcesPath: makeTempDir('vela-empty-resources-'),
      }),
    ).toBeNull()
  })

  it('installs shared source, enables native vela/codex, links claude/agy/pi, detects drift, updates, and removes cleanly', () => {
    const home = makeTempDir('vela-skill-home-')
    const bundledDir = makeTempDir('vela-bundled-skill-')
    const bundledV1 = join(bundledDir, 'SKILL.md')
    writeFileSync(
      bundledV1,
      '---\nname: intelligent-ui\ndescription: v1\n---\n# v1\n',
    )
    const opts = {
      home,
      env: { HOME: home },
      bundledSkillPath: bundledV1,
      appVersion: '0.14.26',
    }

    const initial = inspectIntelligentUiSkill(opts)
    expect(initial.available).toBe(true)
    expect(initial.shared.state).toBe('absent')
    expect(initial.engines.map((e) => [e.id, e.state])).toEqual([
      ['vela', 'absent'],
      ['codex', 'absent'],
      ['claude', 'absent'],
      ['agy', 'absent'],
      ['pi', 'absent'],
    ])

    // Installing for Claude creates shared source + Claude symlink; Vela & Codex become native automatically.
    const claudeRes = manageIntelligentUiSkill('claude', 'install', opts)
    expect(claudeRes.ok).toBe(true)
    expect(claudeRes.snapshot.shared.state).toBe('installed')
    expect(claudeRes.snapshot.shared.managed).toBe(true)
    expect(claudeRes.snapshot.engines.map((e) => [e.id, e.state])).toEqual([
      ['vela', 'native'],
      ['codex', 'native'],
      ['claude', 'linked'],
      ['agy', 'absent'],
      ['pi', 'absent'],
    ])
    expect(
      lstatSync(
        join(home, '.claude', 'skills', 'intelligent-ui'),
      ).isSymbolicLink(),
    ).toBe(true)

    // Install for agy (fresh installs to ~/.gemini/config/skills/intelligent-ui) and pi.
    expect(manageIntelligentUiSkill('agy', 'install', opts).ok).toBe(true)
    expect(manageIntelligentUiSkill('pi', 'install', opts).ok).toBe(true)
    expect(
      lstatSync(
        join(home, '.gemini', 'config', 'skills', 'intelligent-ui'),
      ).isSymbolicLink(),
    ).toBe(true)
    expect(
      lstatSync(
        join(home, '.pi', 'agent', 'skills', 'intelligent-ui'),
      ).isSymbolicLink(),
    ).toBe(true)

    // Bundled SKILL.md updates to v2 -> managed shared & all 5 engines report outdated.
    writeFileSync(
      bundledV1,
      '---\nname: intelligent-ui\ndescription: v2\n---\n# v2\n',
    )
    const drifted = inspectIntelligentUiSkill({
      ...opts,
      appVersion: '0.14.27',
    })
    expect(drifted.shared.state).toBe('outdated')
    expect(drifted.hasOutdatedManaged).toBe(true)
    expect(drifted.engines.every((e) => e.state === 'outdated')).toBe(true)

    // Updating shared updates all 5 engines in one atomic swap.
    const updated = manageIntelligentUiSkill('shared', 'update', {
      ...opts,
      appVersion: '0.14.27',
    })
    expect(updated.ok).toBe(true)
    expect(updated.snapshot.shared.state).toBe('installed')
    expect(updated.snapshot.shared.installedAppVersion).toBe('0.14.27')
    expect(updated.snapshot.hasOutdatedManaged).toBe(false)
    expect(
      readFileSync(
        join(resolveSharedIntelligentUiSkillDir(opts), 'SKILL.md'),
        'utf8',
      ),
    ).toContain('# v2')

    // Removing native vela while claude/agy/pi are linked refuses rather than breaking symlinks.
    const blockedVelaRemove = manageIntelligentUiSkill('vela', 'remove', opts)
    expect(blockedVelaRemove.ok).toBe(false)
    expect(blockedVelaRemove.error).toContain('still linked by')

    // Removing single linked engine only removes its symlink.
    const rmPi = manageIntelligentUiSkill('pi', 'remove', opts)
    expect(rmPi.ok).toBe(true)
    expect(
      existsSync(join(home, '.pi', 'agent', 'skills', 'intelligent-ui')),
    ).toBe(false)
    expect(rmPi.snapshot.shared.state).toBe('installed')

    // Removing shared cleans up remaining managed symlinks and the shared dir.
    const rmShared = manageIntelligentUiSkill('shared', 'remove', opts)
    expect(rmShared.ok).toBe(true)
    expect(rmShared.snapshot.shared.state).toBe('absent')
    expect(rmShared.snapshot.engines.every((e) => e.state === 'absent')).toBe(
      true,
    )
    expect(existsSync(join(home, '.claude', 'skills', 'intelligent-ui'))).toBe(
      false,
    )
    expect(
      existsSync(join(home, '.gemini', 'config', 'skills', 'intelligent-ui')),
    ).toBe(false)
  })

  it('respects external manual skills, user-edited managed skills, agy ~/.gemini/skills dedupe, and rejects unsafe symlinks', () => {
    const home = makeTempDir('vela-skill-external-')
    const bundledDir = makeTempDir('vela-bundled-ext-')
    const bundledFile = join(bundledDir, 'SKILL.md')
    const bundledBody =
      '---\nname: intelligent-ui\ndescription: current\n---\n# current\n'
    writeFileSync(bundledFile, bundledBody)
    const opts = { home, env: { HOME: home }, bundledSkillPath: bundledFile }

    // 1. User manually maintains ~/.agents/skills/intelligent-ui matching bundled,
    //    plus ~/.gemini/skills/intelligent-ui symlink (e.g. sync-agents.sh).
    const sharedDir = resolveSharedIntelligentUiSkillDir(opts)
    mkdirSync(sharedDir, { recursive: true })
    writeFileSync(join(sharedDir, 'SKILL.md'), bundledBody)
    mkdirSync(join(home, '.gemini', 'skills'), { recursive: true })
    symlinkSync(sharedDir, join(home, '.gemini', 'skills', 'intelligent-ui'))

    const snap = inspectIntelligentUiSkill(opts)
    expect(snap.shared.state).toBe('external_current')
    expect(snap.shared.managed).toBe(false)
    expect(snap.shared.actions).toEqual([])
    expect(snap.hasOutdatedManaged).toBe(false)
    const agy = snap.engines.find((e) => e.id === 'agy')!
    expect(agy.path).toBe(join(home, '.gemini', 'skills', 'intelligent-ui'))
    expect(agy.state).toBe('linked')
    // Must not touch or remove external shared dir.
    expect(manageIntelligentUiSkill('shared', 'remove', opts).ok).toBe(false)
    expect(existsSync(join(sharedDir, 'SKILL.md'))).toBe(true)

    // 2. External shared differs from bundled -> external_outdated (NOT counted as hasOutdatedManaged!).
    writeFileSync(join(sharedDir, 'SKILL.md'), '# custom older manual skill\n')
    const extDiff = inspectIntelligentUiSkill(opts)
    expect(extDiff.shared.state).toBe('external_outdated')
    expect(extDiff.hasOutdatedManaged).toBe(false)
    expect(extDiff.shared.actions).toEqual(['replace'])
    expect(manageIntelligentUiSkill('shared', 'update', opts).ok).toBe(false)

    // Explicit replace adopts it as Vela-managed.
    const replaced = manageIntelligentUiSkill('shared', 'replace', opts)
    expect(replaced.ok).toBe(true)
    expect(replaced.snapshot.shared.state).toBe('installed')
    expect(replaced.snapshot.shared.managed).toBe(true)
    expect(existsSync(join(sharedDir, INTELLIGENT_UI_SKILL_META_FILE))).toBe(
      true,
    )

    // 3. Hand-editing a Vela-managed SKILL.md turns it into unmanaged (refuses silent update/remove).
    writeFileSync(join(sharedDir, 'SKILL.md'), '# hand edited by user\n')
    const edited = inspectIntelligentUiSkill(opts)
    expect(edited.shared.state).toBe('unmanaged')
    expect(edited.shared.managed).toBe(false)
    expect(edited.hasOutdatedManaged).toBe(false)
    expect(manageIntelligentUiSkill('shared', 'update', opts).ok).toBe(false)
    expect(manageIntelligentUiSkill('shared', 'remove', opts).ok).toBe(false)

    // 4. Symlinked parent dir (~/.claude/skills -> outside) is rejected safely.
    const outside = makeTempDir('vela-outside-')
    mkdirSync(join(home, '.claude'), { recursive: true })
    symlinkSync(outside, join(home, '.claude', 'skills'))
    const symSnap = inspectIntelligentUiSkill(opts)
    expect(symSnap.engines.find((e) => e.id === 'claude')?.state).toBe(
      'unmanaged',
    )
    expect(manageIntelligentUiSkill('claude', 'install', opts).ok).toBe(false)
  })

  it('guards replace, symlinked parents on remove, ENOTDIR file ancestors, and unavailable bundled skill', () => {
    const home = makeTempDir('vela-skill-guards-')
    const bundledDir = makeTempDir('vela-bundled-guards-')
    const bundledFile = join(bundledDir, 'SKILL.md')
    writeFileSync(
      bundledFile,
      '---\nname: intelligent-ui\ndescription: v1\n---\n# v1\n',
    )
    const opts = { home, env: { HOME: home }, bundledSkillPath: bundledFile }

    // 1. External symlink at ~/.claude/skills/intelligent-ui must NOT let replace hijack shared.
    const externalTarget = makeTempDir('vela-ext-custom-')
    writeFileSync(join(externalTarget, 'SKILL.md'), '# external custom\n')
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true })
    symlinkSync(
      externalTarget,
      join(home, '.claude', 'skills', 'intelligent-ui'),
    )
    const hijackRes = manageIntelligentUiSkill('claude', 'replace', opts)
    expect(hijackRes.ok).toBe(false)
    expect(existsSync(resolveSharedIntelligentUiSkillDir(opts))).toBe(false)

    // 2. Calling replace on an absent engine must fail and never create a standalone copy.
    const absentReplace = manageIntelligentUiSkill('pi', 'replace', opts)
    expect(absentReplace.ok).toBe(false)
    expect(
      existsSync(join(home, '.pi', 'agent', 'skills', 'intelligent-ui')),
    ).toBe(false)

    // 3. Calling replace on an unmanaged shared dir (with extra files) must refuse and preserve files.
    const sharedDir = resolveSharedIntelligentUiSkillDir(opts)
    mkdirSync(sharedDir, { recursive: true })
    writeFileSync(join(sharedDir, 'SKILL.md'), '# old custom\n')
    writeFileSync(join(sharedDir, 'notes.txt'), 'keep me')
    expect(inspectIntelligentUiSkill(opts).shared.state).toBe('unmanaged')
    expect(manageIntelligentUiSkill('shared', 'replace', opts).ok).toBe(false)
    expect(readFileSync(join(sharedDir, 'notes.txt'), 'utf8')).toBe('keep me')
    rmSync(sharedDir, { recursive: true, force: true })

    // 4. Removing managed shared must NOT unlink a symlink inside a symlinked parent dir (~/.pi/agent/skills -> outside).
    expect(manageIntelligentUiSkill('shared', 'install', opts).ok).toBe(true)
    const outsideDotfiles = makeTempDir('vela-outside-dotfiles-')
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    symlinkSync(outsideDotfiles, join(home, '.pi', 'agent', 'skills'))
    symlinkSync(sharedDir, join(outsideDotfiles, 'intelligent-ui'))
    expect(manageIntelligentUiSkill('shared', 'remove', opts).ok).toBe(true)
    expect(
      lstatSync(join(outsideDotfiles, 'intelligent-ui')).isSymbolicLink(),
    ).toBe(true)

    // 5. Regular file at ancestor paths (~/.gemini/skills, ~/.codex) must NOT throw ENOTDIR.
    const enotdirHome = makeTempDir('vela-skill-enotdir-')
    const enotdirOpts = {
      home: enotdirHome,
      env: { HOME: enotdirHome },
      bundledSkillPath: bundledFile,
    }
    writeFileSync(join(enotdirHome, '.claude'), 'regular-file')
    mkdirSync(join(enotdirHome, '.gemini'), { recursive: true })
    writeFileSync(join(enotdirHome, '.gemini', 'skills'), 'regular-file')
    const safeSnap = inspectIntelligentUiSkill(enotdirOpts)
    expect(safeSnap.engines.find((e) => e.id === 'claude')?.state).toBe(
      'unmanaged',
    )
    expect(safeSnap.engines.find((e) => e.id === 'agy')?.state).toBe('absent')
    expect(manageIntelligentUiSkill('vela', 'install', enotdirOpts).ok).toBe(
      true,
    )
    expect(manageIntelligentUiSkill('vela', 'remove', enotdirOpts).ok).toBe(
      true,
    )

    // 6. Unavailable bundled SKILL.md must NOT flip installed managed skill to outdated.
    expect(manageIntelligentUiSkill('shared', 'install', enotdirOpts).ok).toBe(
      true,
    )
    const missingBundledSnap = inspectIntelligentUiSkill({
      home: enotdirHome,
      env: { HOME: enotdirHome },
      isPackaged: true,
      resourcesPath: makeTempDir('vela-empty-res-'),
    })
    expect(missingBundledSnap.available).toBe(false)
    expect(missingBundledSnap.shared.state).toBe('installed')
    expect(missingBundledSnap.hasOutdatedManaged).toBe(false)

    // 7. Installing a non-native engine while managed shared is outdated refreshes shared cleanly.
    writeFileSync(
      bundledFile,
      '---\nname: intelligent-ui\ndescription: v2\n---\n# v2\n',
    )
    const installOnOutdated = manageIntelligentUiSkill(
      'pi',
      'install',
      enotdirOpts,
    )
    expect(installOnOutdated.ok).toBe(true)
    expect(installOnOutdated.snapshot.shared.state).toBe('installed')
    expect(
      installOnOutdated.snapshot.engines.find((e) => e.id === 'pi')?.state,
    ).toBe('linked')
    expect(installOnOutdated.snapshot.hasOutdatedManaged).toBe(false)
  })

  it('ships static <=100-line vela-project SKILL.md and manages 5 engines non-destructively alongside intelligent-ui', () => {
    const devPath = resolveBundledManagedSkillPath('vela-project')
    expect(devPath).not.toBeNull()
    expect(
      devPath!.endsWith(join('examples', 'skills', 'vela-project', 'SKILL.md')),
    ).toBe(true)

    // Verify bundled vela-project SKILL.md invariants: <85 lines, static, valid frontmatter, role split.
    const rawSkill = readFileSync(devPath!, 'utf8')
    const lineCount = rawSkill.trimEnd().split('\n').length
    expect(lineCount).toBeLessThan(85)
    expect(rawSkill).not.toMatch(/\{\{|\$\{/)
    expect(rawSkill).toContain('VELA_PROJECT_ROLE=main')
    expect(rawSkill).toContain('VELA_PROJECT_ROLE=thread')
    expect(rawSkill).toContain('[[thread:<id>]]')
    expect(rawSkill).toContain('vela project propose')
    expect(rawSkill).toContain('vela project spawn')
    expect(rawSkill).toContain('--notify-main')
    expect(rawSkill).toContain('vela project report')
    expect(rawSkill).toContain('vela project memory')
    expect(rawSkill).toContain('vela project library')
    expect(rawSkill).toContain('vela project message')
    expect(rawSkill).toContain('vela project handoff')
    expect(rawSkill).toContain('VELA_PROJECT_TOKEN')

    // Real SkillLoader parses bundled vela-project SKILL.md with zero diagnostics.
    const loader = new SkillLoader([devPath!])
    const loaded = loader.load()
    expect(loader.diagnostics).toEqual([])
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.name).toBe('vela-project')

    // Packaged resourcesPath lookup works for vela-project alongside intelligent-ui.
    const fakeResources = makeTempDir('vela-project-resources-')
    const packagedSkill = join(
      fakeResources,
      'examples',
      'skills',
      'vela-project',
      'SKILL.md',
    )
    mkdirSync(join(fakeResources, 'examples', 'skills', 'vela-project'), {
      recursive: true,
    })
    writeFileSync(packagedSkill, rawSkill)
    expect(
      resolveBundledManagedSkillPath('vela-project', {
        isPackaged: true,
        resourcesPath: fakeResources,
      }),
    ).toBe(resolve(packagedSkill))

    // 5-engine lifecycle (install, drift, update, non-destructive external protection, isolation from intelligent-ui).
    const home = makeTempDir('vela-project-skill-home-')
    const bundledDir = makeTempDir('vela-project-bundled-')
    const bundledV1 = join(bundledDir, 'SKILL.md')
    writeFileSync(
      bundledV1,
      '---\nname: vela-project\ndescription: v1\n---\n# vela-project v1\n',
    )
    const opts = {
      home,
      env: { HOME: home },
      bundledSkillPath: bundledV1,
      appVersion: '0.14.29',
    }

    expect(
      manageManagedSkill('vela-project', 'claude', 'install', opts).ok,
    ).toBe(true)
    expect(manageManagedSkill('vela-project', 'agy', 'install', opts).ok).toBe(
      true,
    )
    expect(manageManagedSkill('vela-project', 'pi', 'install', opts).ok).toBe(
      true,
    )
    const installed = inspectManagedSkill('vela-project', opts)
    expect(installed.shared.state).toBe('installed')
    expect(installed.shared.path).toBe(
      join(home, '.agents', 'skills', 'vela-project'),
    )
    expect(installed.engines.map((e) => [e.id, e.state])).toEqual([
      ['vela', 'native'],
      ['codex', 'native'],
      ['claude', 'linked'],
      ['agy', 'linked'],
      ['pi', 'linked'],
    ])
    // intelligent-ui remains completely untouched (absent).
    expect(
      inspectManagedSkill('intelligent-ui', { home, env: { HOME: home } })
        .shared.state,
    ).toBe('absent')

    // Drift -> update shared atomically refreshes all 5 engines.
    writeFileSync(
      bundledV1,
      '---\nname: vela-project\ndescription: v2\n---\n# vela-project v2\n',
    )
    expect(inspectManagedSkill('vela-project', opts).hasOutdatedManaged).toBe(
      true,
    )
    const updated = manageManagedSkill('vela-project', 'shared', 'update', {
      ...opts,
      appVersion: '0.14.30',
    })
    expect(updated.ok).toBe(true)
    expect(updated.snapshot.hasOutdatedManaged).toBe(false)
    expect(
      readFileSync(
        join(resolveSharedManagedSkillDir('vela-project', opts), 'SKILL.md'),
        'utf8',
      ),
    ).toContain('# vela-project v2')

    // Cross-skill metadata sidecar mismatch is treated as unmanaged (never overwritten).
    const sharedDir = resolveSharedManagedSkillDir('vela-project', opts)
    const wrongSkillMeta = JSON.parse(
      readFileSync(join(sharedDir, INTELLIGENT_UI_SKILL_META_FILE), 'utf8'),
    ) as Record<string, unknown>
    wrongSkillMeta.skill = 'intelligent-ui'
    writeFileSync(
      join(sharedDir, INTELLIGENT_UI_SKILL_META_FILE),
      JSON.stringify(wrongSkillMeta, null, 2),
    )
    expect(inspectManagedSkill('vela-project', opts).shared.state).toBe(
      'unmanaged',
    )
    expect(
      manageManagedSkill('vela-project', 'shared', 'remove', opts).ok,
    ).toBe(false)

    // Restore valid sidecar and remove cleanly across all engines.
    wrongSkillMeta.skill = 'vela-project'
    writeFileSync(
      join(sharedDir, INTELLIGENT_UI_SKILL_META_FILE),
      JSON.stringify(wrongSkillMeta, null, 2),
    )
    const removed = manageManagedSkill('vela-project', 'shared', 'remove', opts)
    expect(removed.ok).toBe(true)
    expect(removed.snapshot.shared.state).toBe('absent')
    expect(existsSync(join(home, '.claude', 'skills', 'vela-project'))).toBe(
      false,
    )
    expect(
      existsSync(join(home, '.gemini', 'config', 'skills', 'vela-project')),
    ).toBe(false)
    expect(
      existsSync(join(home, '.pi', 'agent', 'skills', 'vela-project')),
    ).toBe(false)

    // External unmanaged directory & external symlink are never overwritten or removed.
    const extTarget = makeTempDir('vela-project-ext-link-')
    writeFileSync(join(extTarget, 'SKILL.md'), '# custom external link\n')
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true })
    symlinkSync(extTarget, join(home, '.claude', 'skills', 'vela-project'))
    expect(
      manageManagedSkill('vela-project', 'claude', 'replace', opts).ok,
    ).toBe(false)
    expect(
      manageManagedSkill('vela-project', 'claude', 'remove', opts).ok,
    ).toBe(false)
    expect(
      lstatSync(
        join(home, '.claude', 'skills', 'vela-project'),
      ).isSymbolicLink(),
    ).toBe(true)
  })
})

describe('unified Desktop engine hooks manager (agy v1.4.0 + external claude/codex)', () => {
  it('inspects, installs, detects drift, and removes agy, claude, and codex hooks cleanly', () => {
    const home = makeTempDir('vela-hooks-home-')
    const opts = { home, env: { HOME: home }, platform: 'darwin' as const }

    const initial = inspectDesktopEngineHooks(opts)
    expect(initial.agy.state).toBe('absent')
    expect(initial.external.map((e) => [e.id, e.state])).toEqual([
      ['claude', 'absent'],
      ['codex', 'absent'],
    ])
    expect(initial.hasOutdatedManaged).toBe(false)

    // Install all three.
    expect(manageDesktopEngineHook('agy', 'install', opts).ok).toBe(true)
    expect(manageDesktopEngineHook('claude', 'install', opts).ok).toBe(true)
    const afterAll = manageDesktopEngineHook('codex', 'install', opts)
    expect(afterAll.ok).toBe(true)
    expect(afterAll.snapshot.agy.state).toBe('installed')
    expect(
      afterAll.snapshot.external.every((e) => e.state === 'installed'),
    ).toBe(true)
    expect(afterAll.snapshot.hasOutdatedManaged).toBe(false)

    // Simulate outdated Codex hook -> hasOutdatedManaged flips true.
    const codexPath = join(home, '.codex', 'hooks.json')
    writeFileSync(
      codexPath,
      JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: '/bin/sh -c "old # vela-herdr-hook"',
                    timeout: 5,
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
    )
    expect(inspectDesktopEngineHooks(opts).hasOutdatedManaged).toBe(true)
    expect(manageDesktopEngineHook('codex', 'update', opts).ok).toBe(true)
    expect(inspectDesktopEngineHooks(opts).hasOutdatedManaged).toBe(false)

    // Remove all three cleanly.
    expect(manageDesktopEngineHook('agy', 'remove', opts).ok).toBe(true)
    expect(manageDesktopEngineHook('claude', 'remove', opts).ok).toBe(true)
    const cleaned = manageDesktopEngineHook('codex', 'remove', opts)
    expect(cleaned.ok).toBe(true)
    expect(cleaned.snapshot.agy.state).toBe('absent')
    expect(cleaned.snapshot.external.every((e) => e.state === 'absent')).toBe(
      true,
    )
    expect(() =>
      manageDesktopEngineHook('agy', 'bogus' as unknown as 'install', opts),
    ).toThrow(TypeError)
  })
})
