import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalExecutionEnv } from '../../../src/driver/execution/local.ts'
import { loadEnvironmentSkills } from '../../../src/driver/skills/environment-skills.ts'
import { SkillLoader } from '../../../src/driver/skills/loader.ts'
import {
  isMacTccSymlinkSafe,
  isMacTccSymlinkSafeSync,
  type MacTccCacheEntry,
} from '../../../src/shared/macos-tcc-guard.ts'

const cleanupPaths: Array<{ path: string; chmod?: string }> = []

afterEach(() => {
  for (const item of cleanupPaths.splice(0).reverse()) {
    if (item.chmod) {
      try {
        chmodSync(item.chmod, 0o755)
      } catch {}
    }
    rmSync(item.path, { recursive: true, force: true })
  }
})

function makeTccFixture() {
  const root = mkdtempSync(join(tmpdir(), 'vela-tcc-guard-'))
  const fakeHome = join(root, 'home')
  const docsDir = join(fakeHome, 'Documents')
  const secretSkillDir = join(docsDir, 'secret-doc-skill')
  const skillsDir = join(root, 'skills')
  const workspaceDir = join(root, 'workspace')
  mkdirSync(secretSkillDir, { recursive: true })
  mkdirSync(skillsDir, { recursive: true })
  mkdirSync(join(workspaceDir, '.skills'), { recursive: true })
  writeFileSync(
    join(secretSkillDir, 'SKILL.md'),
    '---\nname: secret-doc-skill\ndescription: Lives under Documents\n---\nSecret body\n',
  )
  symlinkSync(secretSkillDir, join(skillsDir, 'doc-link'))
  symlinkSync(secretSkillDir, join(workspaceDir, '.skills', 'doc-link'))
  // 0o111 (traverse-only, non-readable): direct stat/realpath on child succeeds,
  // while `/bin/ls -f ~/Documents` fails — simulating macOS TCC denial without locking screen.
  chmodSync(docsDir, 0o111)
  cleanupPaths.push({ path: root, chmod: docsDir })
  return { root, fakeHome, docsDir, skillsDir, workspaceDir }
}

test('SkillLoader and loadEnvironmentSkills skip symlinks into unreadable macOS TCC roots without traversing them', async () => {
  if (process.platform !== 'darwin') return
  const { fakeHome, skillsDir, workspaceDir } = makeTccFixture()
  const prevHome = process.env.HOME
  process.env.HOME = fakeHome
  try {
    const loader = new SkillLoader([skillsDir], fakeHome)
    const loaded = loader.load()
    expect(loaded.map((s) => s.name)).not.toContain('secret-doc-skill')

    const env = createLocalExecutionEnv({ cwd: workspaceDir })
    try {
      const diagnostics: Array<{ path: string; message: string }> = []
      const envSkills = await loadEnvironmentSkills(
        env,
        workspaceDir,
        undefined,
        true,
        (d) => diagnostics.push(d),
        [],
        fakeHome,
      )
      expect(envSkills.map((s) => s.name)).not.toContain('secret-doc-skill')
      expect(diagnostics.some((d) => d.message.includes('TCC-protected'))).toBe(
        true,
      )
    } finally {
      await env.cleanup()
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
  }
})

test('macOS TCC guard covers all 4 roots, intermediate/chained symlinks, loops, TTL cache, single-flight, and non-darwin bypass', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vela-tcc-unit-'))
  cleanupPaths.push({ path: root })
  const fakeHome = join(root, 'home')
  const docsTarget = join(fakeHome, 'Documents', 'proj')
  const desktopTarget = join(fakeHome, 'Desktop', 'notes')
  const downloadsTarget = join(fakeHome, 'Downloads', 'bundle')
  const icloudTarget = join(
    fakeHome,
    'Library',
    'Mobile Documents',
    'com~apple~CloudDocs',
  )
  const libDir = join(fakeHome, 'Library')
  const safeTarget = join(root, 'safe-dir')
  const ws = join(root, 'ws')
  for (const dir of [
    docsTarget,
    desktopTarget,
    downloadsTarget,
    icloudTarget,
    safeTarget,
    ws,
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(docsTarget, 'nested.txt'), 'secret')

  const docLink = join(ws, 'doc-link')
  const desktopLink = join(ws, 'desktop-link')
  const downloadsLink = join(ws, 'downloads-link')
  const icloudLink = join(ws, 'icloud-link')
  const libLink = join(ws, 'lib-link')
  const hop1 = join(ws, 'hop1')
  const hop2 = join(ws, 'hop2')
  const loopA = join(ws, 'loop-a')
  const loopB = join(ws, 'loop-b')
  const safeLink = join(ws, 'safe-link')
  symlinkSync(docsTarget, docLink)
  symlinkSync(desktopTarget, desktopLink)
  symlinkSync(downloadsTarget, downloadsLink)
  symlinkSync(icloudTarget, icloudLink)
  symlinkSync(libDir, libLink)
  symlinkSync(hop2, hop1)
  symlinkSync(docsTarget, hop2)
  symlinkSync(loopB, loopA)
  symlinkSync(loopA, loopB)
  symlinkSync(safeTarget, safeLink)

  // Non-darwin bypasses TCC probes completely.
  let linuxProbes = 0
  expect(
    isMacTccSymlinkSafeSync(docLink, {
      platform: 'linux',
      homeDir: fakeHome,
      probeSync: () => {
        linuxProbes++
        return false
      },
    }),
  ).toBe(true)
  expect(linuxProbes).toBe(0)

  // Safe non-TCC symlink never probes.
  let safeProbes = 0
  expect(
    isMacTccSymlinkSafeSync(safeLink, {
      platform: 'darwin',
      homeDir: fakeHome,
      probeSync: () => {
        safeProbes++
        return false
      },
    }),
  ).toBe(true)
  expect(safeProbes).toBe(0)

  // Symlink loops fail closed without hanging.
  expect(
    isMacTccSymlinkSafeSync(loopA, { platform: 'darwin', homeDir: fakeHome }),
  ).toBe(false)
  expect(
    await isMacTccSymlinkSafe(loopA, { platform: 'darwin', homeDir: fakeHome }),
  ).toBe(false)

  // All 4 protected roots + intermediate component (`doc-link/nested.txt`) +
  // `lib-link/Mobile Documents/...` + chained symlinks trigger probes and fail closed.
  const probedSync: string[] = []
  const deniedCache = new Map<string, MacTccCacheEntry>()
  for (const candidate of [
    docLink,
    join(docLink, 'nested.txt'),
    desktopLink,
    downloadsLink,
    icloudLink,
    join(libLink, 'Mobile Documents', 'com~apple~CloudDocs'),
    hop1,
  ]) {
    expect(
      isMacTccSymlinkSafeSync(candidate, {
        platform: 'darwin',
        homeDir: fakeHome,
        cache: deniedCache,
        probeSync: (tccRoot) => {
          probedSync.push(tccRoot)
          return false
        },
      }),
    ).toBe(false)
  }
  // 4 distinct roots cached -> exactly 4 probes total across all 7 candidates.
  expect(probedSync).toHaveLength(4)

  // TTL cache hits until expiry, then re-probes.
  let nowMs = 10_000
  let ttlProbes = 0
  const ttlCache = new Map<string, MacTccCacheEntry>()
  const opts = {
    platform: 'darwin' as const,
    homeDir: fakeHome,
    cache: ttlCache,
    ttlMs: 5_000,
    now: () => nowMs,
    probeSync: () => {
      ttlProbes++
      return ttlProbes >= 2
    },
  }
  expect(isMacTccSymlinkSafeSync(docLink, opts)).toBe(false)
  expect(isMacTccSymlinkSafeSync(docLink, opts)).toBe(false)
  expect(ttlProbes).toBe(1)
  nowMs += 5_001
  expect(isMacTccSymlinkSafeSync(docLink, opts)).toBe(true)
  expect(ttlProbes).toBe(2)

  // Async single-flight deduplicates concurrent probes for the same TCC root.
  let asyncProbes = 0
  const sfCache = new Map<string, MacTccCacheEntry>()
  const results = await Promise.all([
    isMacTccSymlinkSafe(docLink, {
      platform: 'darwin',
      homeDir: fakeHome,
      cache: sfCache,
      probeAsync: async () => {
        asyncProbes++
        await Bun.sleep(25)
        return true
      },
    }),
    isMacTccSymlinkSafe(join(docLink, 'nested.txt'), {
      platform: 'darwin',
      homeDir: fakeHome,
      cache: sfCache,
      probeAsync: async () => {
        asyncProbes++
        await Bun.sleep(25)
        return true
      },
    }),
    isMacTccSymlinkSafe(hop1, {
      platform: 'darwin',
      homeDir: fakeHome,
      cache: sfCache,
      probeAsync: async () => {
        asyncProbes++
        await Bun.sleep(25)
        return true
      },
    }),
  ])
  expect(results).toEqual([true, true, true])
  expect(asyncProbes).toBe(1)

  // Authorized TCC root (`0o755`) passes real `/bin/ls -f` probe on macOS.
  if (process.platform === 'darwin') {
    const liveCache = new Map<string, MacTccCacheEntry>()
    expect(
      await isMacTccSymlinkSafe(docLink, {
        homeDir: fakeHome,
        cache: liveCache,
      }),
    ).toBe(true)
  }
})
