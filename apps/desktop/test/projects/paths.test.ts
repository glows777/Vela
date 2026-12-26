import { afterEach, describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertContainedPath,
  assertNotSymlinkOrHardlink,
  assertValidProjectSlug,
  hasLinuxDeletedSegment,
  isPathInsideOrEqual,
  isPathStrictlyInside,
  physicalPath,
  resolveContainedPath,
  resolveProjectLayout,
  resolveProjectsRootLayout,
  resolveVelaDataRoot,
  slugifyProjectName,
} from '../../src/main/projects/paths.ts'

const scratchDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('projects paths and isolation', () => {
  test('resolves data root with deterministic precedence and dev/packaged isolation', () => {
    const fakeHome = makeTempDir('vela-paths-home-')
    const explicitDir = join(fakeHome, 'explicit-agent')
    const envAgentDir = join(fakeHome, 'env-agent')
    const envVelaDir = join(fakeHome, 'env-vela')
    const testRoot = join(fakeHome, 'test-root')
    const checkoutRoot = makeTempDir('vela-checkout-')

    // Default packaged path: ~/.vela
    expect(resolveVelaDataRoot({ homeDir: fakeHome, env: {} })).toBe(
      physicalPath(join(fakeHome, '.vela')),
    )

    // Explicit agentDir > entryEnvironment > VELA_AGENT_DIR > VELA_DIR > VELA_TEST_ROOT
    expect(
      resolveVelaDataRoot({
        homeDir: fakeHome,
        agentDir: explicitDir,
        entryEnvironment: { name: 'Vela Dev', agentDir: envAgentDir },
        env: { VELA_AGENT_DIR: envAgentDir, VELA_DIR: envVelaDir },
      }),
    ).toBe(physicalPath(explicitDir))

    expect(
      resolveVelaDataRoot({
        homeDir: fakeHome,
        entryEnvironment: { name: 'Vela Dev', agentDir: envAgentDir },
        env: { VELA_DIR: envVelaDir },
      }),
    ).toBe(physicalPath(envAgentDir))

    expect(
      resolveVelaDataRoot({
        homeDir: fakeHome,
        env: { VELA_AGENT_DIR: '~/custom-agent', VELA_DIR: envVelaDir },
      }),
    ).toBe(physicalPath(join(fakeHome, 'custom-agent')))

    expect(
      resolveVelaDataRoot({
        homeDir: fakeHome,
        env: { VELA_DIR: envVelaDir },
      }),
    ).toBe(physicalPath(envVelaDir))

    expect(
      resolveVelaDataRoot({
        homeDir: fakeHome,
        env: { VELA_TEST_ROOT: testRoot },
      }),
    ).toBe(physicalPath(join(testRoot, 'data')))

    // Dev mode isolates into ~/.vela-dev/<checkoutId>
    const devById = resolveVelaDataRoot({
      homeDir: fakeHome,
      env: {},
      isDev: true,
      checkoutId: 'abc12345',
    })
    expect(devById).toBe(physicalPath(join(fakeHome, '.vela-dev', 'abc12345')))

    const devByRoot = resolveVelaDataRoot({
      homeDir: fakeHome,
      env: {},
      isDev: true,
      checkoutRoot,
    })
    expect(
      isPathStrictlyInside(
        physicalPath(join(fakeHome, '.vela-dev')),
        devByRoot,
      ),
    ).toBe(true)

    // Dev mode without explicit isolation target fails loudly instead of falling back to ~/.vela
    expect(() =>
      resolveVelaDataRoot({ homeDir: fakeHome, env: {}, isDev: true }),
    ).toThrow(/isolated from ~\/\.vela/i)

    // Dev/test mode refuses production ~/.vela even when VELA_DIR / VELA_AGENT_DIR / agentDir point to it
    expect(() =>
      resolveVelaDataRoot({
        homeDir: fakeHome,
        env: {},
        isDev: true,
        agentDir: join(fakeHome, '.vela'),
      }),
    ).toThrow(/production data directory/i)

    expect(() =>
      resolveVelaDataRoot({
        homeDir: fakeHome,
        env: { VELA_TEST_ROOT: testRoot, VELA_DIR: '~/.vela' },
      }),
    ).toThrow(/production data directory/i)

    expect(() =>
      resolveVelaDataRoot({
        homeDir: fakeHome,
        env: {
          VELA_TEST_ROOT: testRoot,
          VELA_AGENT_DIR: join(fakeHome, '.vela'),
        },
      }),
    ).toThrow(/production data directory/i)

    expect(() =>
      resolveVelaDataRoot({
        homeDir: fakeHome,
        env: { VELA_TEST_ROOT: testRoot },
        agentDir: join(fakeHome, '.vela'),
      }),
    ).toThrow(/production data directory/i)

    // Production mode refuses ~/.vela-dev
    expect(() =>
      resolveVelaDataRoot({
        homeDir: fakeHome,
        env: {},
        entryEnvironment: {
          name: 'Vela',
          agentDir: join(fakeHome, '.vela-dev', 'abc'),
        },
      }),
    ).toThrow(/reserved development directory/i)

    // Environment marker mismatch rejects cross-opening
    const markedDir = join(fakeHome, 'marked')
    mkdirSync(markedDir, { recursive: true })
    writeFileSync(join(markedDir, '.vela-environment'), 'Vela Dev\n')
    expect(() =>
      resolveVelaDataRoot({
        homeDir: fakeHome,
        env: {},
        entryEnvironment: { name: 'Vela', agentDir: markedDir },
      }),
    ).toThrow(/belongs to "Vela Dev"/i)
  })

  test('validates slugs strictly and slugifies display names safely', () => {
    expect(assertValidProjectSlug('vela-v2')).toBe('vela-v2')
    expect(assertValidProjectSlug('a')).toBe('a')
    expect(assertValidProjectSlug('0-alpha-9')).toBe('0-alpha-9')

    for (const invalid of [
      '',
      '../escape',
      'a/b',
      'a\\b',
      '.hidden',
      '-leading',
      'trailing-',
      'UpperCase',
      'has space',
      'p2p-grants',
      'con',
      'nul',
      'a'.repeat(65),
      'bad\0slug',
    ]) {
      expect(() => assertValidProjectSlug(invalid)).toThrow()
    }

    expect(slugifyProjectName('Vela Projects v2!')).toBe('vela-projects-v2')
    const cjkSlug = slugifyProjectName('飞书协作空间')
    expect(cjkSlug).toMatch(/^project-[0-9a-f]{8}$/)
    expect(assertValidProjectSlug(cjkSlug)).toBe(cjkSlug)
    expect(() => slugifyProjectName('   ')).toThrow()
  })

  test('enforces path containment and rejects traversal, symlinks, dangling links, and hardlinks', () => {
    const base = makeTempDir('vela-contain-')
    const root = join(base, 'root')
    const outside = join(base, 'outside')
    mkdirSync(root, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'secret')

    expect(isPathInsideOrEqual(root, root)).toBe(true)
    expect(isPathStrictlyInside(root, root)).toBe(false)
    expect(isPathStrictlyInside(root, join(root, 'child'))).toBe(true)

    const insideFile = resolveContainedPath(root, 'nested', 'file.md')
    expect(insideFile).toBe(physicalPath(join(root, 'nested', 'file.md')))

    // Lexical traversal & absolute segment rejected
    expect(() =>
      resolveContainedPath(root, '..', 'outside', 'secret.txt'),
    ).toThrow(/escapes boundary/i)
    expect(() => resolveContainedPath(root, '/etc/passwd')).toThrow(
      /Relative path segment required/i,
    )
    expect(() => resolveContainedPath(root, 'bad\0name')).toThrow(/NUL bytes/i)

    // Symlinked directory inside boundary rejected
    symlinkSync(outside, join(root, 'link-dir'))
    expect(() => resolveContainedPath(root, 'link-dir', 'secret.txt')).toThrow(
      /symbolic link/i,
    )

    // Dangling symlink inside boundary rejected
    symlinkSync(join(outside, 'does-not-exist'), join(root, 'dangling'))
    expect(() => resolveContainedPath(root, 'dangling', 'child.md')).toThrow(
      /symbolic link/i,
    )

    // Hard-linked file inside boundary rejected
    const orig = join(outside, 'hard-orig.txt')
    writeFileSync(orig, 'data')
    const hardLink = join(root, 'hard.txt')
    linkSync(orig, hardLink)
    expect(() => assertNotSymlinkOrHardlink(hardLink)).toThrow(/hard-linked/i)
    expect(() => assertContainedPath(root, hardLink)).toThrow(/hard-linked/i)

    // Symlinked agentDir itself rejected
    const symlinkAgent = join(base, 'agent-link')
    symlinkSync(outside, symlinkAgent)
    expect(() =>
      resolveVelaDataRoot({ agentDir: symlinkAgent, env: {} }),
    ).toThrow(/symbolic link/i)

    // Root and project layouts resolve cleanly
    const rootLayout = resolveProjectsRootLayout({ agentDir: root, env: {} })
    const projectLayout = resolveProjectLayout(rootLayout, 'demo-proj')
    expect(projectLayout.projectFile).toBe(
      join(rootLayout.projectsRoot, 'demo-proj', 'project.json'),
    )
    expect(projectLayout.memoryIndexFile).toBe(
      join(rootLayout.projectsRoot, 'demo-proj', 'memory', 'MEMORY.md'),
    )
    expect(projectLayout.artifactsDir).toBe(
      join(rootLayout.projectsRoot, 'demo-proj', 'library', 'Artifacts'),
    )
    expect(projectLayout.libraryLockFile).toBe(
      join(rootLayout.projectsRoot, '.library-demo-proj.lock'),
    )

    // Detects Linux /proc/self/fd "(deleted)" realpath segments without false positives on real folders
    expect(
      hasLinuxDeletedSegment(
        '/tmp/p/toctou-lib-12',
        '/tmp/p/toctou-lib-12 (deleted)',
      ),
    ).toBe(true)
    expect(
      hasLinuxDeletedSegment(
        '/tmp/p/toctou-lib-12/instructions.md',
        '/tmp/p/toctou-lib-12 (deleted)/instructions.md',
      ),
    ).toBe(true)
    expect(
      hasLinuxDeletedSegment(
        '/tmp/p/notes (deleted)/a.md',
        '/tmp/p/notes (deleted)/a.md',
      ),
    ).toBe(false)
    expect(
      hasLinuxDeletedSegment(
        '/tmp/p/normal/a.md',
        '/private/tmp/p/normal/a.md',
      ),
    ).toBe(false)

    // A legitimate directory literally named "archive (deleted)" stays cleanly contained
    const literalDeletedDir = join(root, 'archive (deleted)')
    mkdirSync(literalDeletedDir, { recursive: true })
    expect(resolveContainedPath(root, 'archive (deleted)', 'doc.md')).toBe(
      physicalPath(join(literalDeletedDir, 'doc.md')),
    )
  })
})
