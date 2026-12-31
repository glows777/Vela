import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  analyzeTestSource,
  checkTestHygiene,
  countBunSleepCalls,
  isSliceOrRoundNamedSpec,
  TEST_LINE_LIMIT,
  type TestHygieneRatchet,
} from '../../scripts/check-test-hygiene.ts'

const REPO_ROOT = resolve(import.meta.dir, '../..')
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createFixtureRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'vela-test-hygiene-'))
  tempDirs.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  return root
}

function emptyRatchet(
  overrides: Partial<TestHygieneRatchet> = {},
): TestHygieneRatchet {
  return {
    version: 1,
    dedicatedContractTests: [],
    legacySliceNamedTests: [],
    inFlightSliceNamedTests: [],
    oversizedTestCeilings: {},
    inFlightOversizedTestCeilings: {},
    legacyInlineStaticGuardTests: [],
    legacySourceReadTests: [],
    bunSleepCeiling: 0,
    ...overrides,
  }
}

describe('isSliceOrRoundNamedSpec', () => {
  test('rejects slice, wave, review-round, and ticket-numbered spec filenames across delimiters and subdirectories', () => {
    for (const bad of [
      'apps/desktop/test/herdr-delivery-round2.test.ts',
      'apps/desktop/test/herdr-b3-worktree.test.ts',
      'apps/desktop/test/herdr-engine-parity-s3-live.test.ts',
      'apps/desktop/test/wave2-polish.test.ts',
      'apps/desktop/test/wave-b-parity.test.ts',
      'apps/desktop/test/artifacts-slice3-ui.test.ts',
      'apps/desktop/test/foo_slice2.test.ts',
      'apps/desktop/test/foo.round2.test.ts',
      'apps/desktop/test/slice2/foo.test.ts',
      'apps/desktop/test/projects/runtime-c2.test.ts',
      'apps/desktop/test/issue-1336.test.ts',
      'apps/desktop/test/pr-1337-regression.test.ts',
      'apps/desktop/test/a5b-guardrails.test.ts',
      'apps/desktop/test/projects/projects-v3-e1-ui.test.ts',
      'packages/vela/test/unit/s4b2-round1-regressions.test.ts',
      'packages/vela/test/unit/daemon-post-fix.test.ts',
      'packages/vela/test/unit/lark-fix-regressions.test.ts',
      'packages/vela/test/unit/lark-acceptance-fixes.test.ts',
      'apps/desktop/test/herdr_round2_test.mjs',
    ]) {
      expect(isSliceOrRoundNamedSpec(bad), bad).toBe(true)
    }
  })

  test('allows domain-named spec files including waveform, a2a, a4, a11y, s3v4, and support helpers', () => {
    for (const ok of [
      'apps/desktop/test/audio-waveform.test.tsx',
      'apps/desktop/test/waveform-canvas.test.ts',
      'apps/desktop/test/waveform-ui/renderer.test.ts',
      'packages/vela/test/unit/wave-audio.test.ts',
      'apps/desktop/test/waves.test.ts',
      'packages/vela/test/unit/a2a-client.test.ts',
      'apps/desktop/test/a4-print.test.ts',
      'packages/vela/test/unit/s3v4-signer.test.ts',
      'apps/desktop/test/a11y.test.ts',
      'apps/desktop/test/i18n.test.ts',
      'apps/desktop/test/oauth2-refresh.test.ts',
      'apps/desktop/test/projects/prompts.test.ts',
      'apps/desktop/test/projects/memory-occ.test.ts',
      'apps/desktop/test/herdr-delivery-parity.test.ts',
      'packages/vela/test/unit/sqlite-v2.test.ts',
      'test/e2e/cli.test.ts',
      'test/e2e/daemon.test.ts',
      'apps/desktop/test/fixtures/s1-sample-helper.ts',
    ]) {
      expect(isSliceOrRoundNamedSpec(ok), ok).toBe(false)
    }
  })
})

describe('analyzeTestSource', () => {
  test('flags inline <=800-line and tokens.json scans via direct calls, destructuring, .map(), and wrappers', () => {
    const tokensScanner = `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import tokensJson from '../design/tokens.json'
const DESKTOP_ROOT = resolve(import.meta.dir, '..')
const files = [['src/renderer/herdr/view.tsx', 800]] as const
for (const [rel, maxLines] of files) {
  const src = readFileSync(resolve(DESKTOP_ROOT, rel), 'utf8')
  expect(src.split('\\n').length).toBeLessThanOrEqual(maxLines)
  for (const m of src.matchAll(/var\\(\\s*(--[\\w-]+)/g)) {
    expect(m[1]).toBeDefined()
  }
}
`
    expect(
      analyzeTestSource('apps/desktop/test/sample.test.ts', tokensScanner),
    ).toEqual({
      inlineStaticGuard: true,
      readsRepoSrc: true,
    })

    const wrapperLineCap = `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const DESKTOP_ROOT = resolve(import.meta.dir, '..')
function countLines(filePath: string) {
  return readFileSync(filePath, 'utf8').split('\\n').length
}
const files = ['src/main/usage/service.ts'].map((r) => resolve(DESKTOP_ROOT, r))
for (const f of files) {
  expect(countLines(f)).toBeLessThanOrEqual(800)
}
`
    expect(
      analyzeTestSource('apps/desktop/test/wrapper.test.ts', wrapperLineCap),
    ).toEqual({
      inlineStaticGuard: true,
      readsRepoSrc: true,
    })
  })

  test('flags multi-segment join, spread arrays, local-hop wrappers, fs.promises, aliased imports, and fileURLToPath', () => {
    const multiSegmentJoin = `
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
for (const relDir of [join('..', 'src', 'main', 'mobile-bridge')]) {
  const dirPath = join(import.meta.dir, relDir)
  for (const file of readdirSync(dirPath)) {
    const src = readFileSync(join(dirPath, file), 'utf8')
    expect(src).not.toContain('forbidden')
  }
}
`
    expect(
      analyzeTestSource('apps/desktop/test/seg.test.ts', multiSegmentJoin),
    ).toEqual({ inlineStaticGuard: false, readsRepoSrc: true })

    const spreadAndLocalHop = `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const DESKTOP_ROOT = resolve(import.meta.dir, '..')
const a = ['src/main/a.ts']
const b = ['src/main/b.ts']
const visit = (rel: string) => {
  const abs = resolve(DESKTOP_ROOT, rel)
  return readFileSync(abs, 'utf8')
}
for (const rel of [...a, ...b]) {
  expect(visit(rel)).toContain('export')
}
`
    expect(
      analyzeTestSource('apps/desktop/test/spread.test.ts', spreadAndLocalHop),
    ).toEqual({ inlineStaticGuard: false, readsRepoSrc: true })

    const fsPromisesAndAlias = `
import * as fs from 'node:fs'
import { readFileSync as readRaw } from 'node:fs'
import { fileURLToPath } from 'node:url'
const p = fileURLToPath(new URL('../src/main/index.ts', import.meta.url))
expect(readRaw(p, 'utf8')).toContain('x')
expect(await fs.promises.readFile(p, 'utf8')).toContain('x')
`
    expect(
      analyzeTestSource('apps/desktop/test/url.test.ts', fsPromisesAndAlias),
    ).toEqual({ inlineStaticGuard: false, readsRepoSrc: true })

    const rootRelativePackagesSrc = `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const files = ['../../packages/vela/src/cli/main.ts']
for (const rel of files) {
  const src = readFileSync(resolve(import.meta.dir, rel), 'utf8')
  expect(src).toContain('foo')
}
`
    expect(
      analyzeTestSource('test/unit/pkg-src.test.ts', rootRelativePackagesSrc),
    ).toEqual({ inlineStaticGuard: false, readsRepoSrc: true })

    const templateRootAndRel = `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const DESKTOP_ROOT = resolve(import.meta.dir, '..')
const rel = 'src/main/index.ts'
expect(readFileSync(\`\${DESKTOP_ROOT}/\${rel}\`, 'utf8')).toContain('main')
`
    expect(
      analyzeTestSource('apps/desktop/test/tpl.test.ts', templateRootAndRel),
    ).toEqual({ inlineStaticGuard: false, readsRepoSrc: true })
  })

  test('does not false-positive on temp workspaces, fixture src/ folders, reused helper/var names across tests, dynamic imports, or CLI spawning', () => {
    const tempWorkspaceAndScope = `
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test, expect } from 'bun:test'
const mod = await import('../src/main/herdr/client.ts')

test('pure path helper and CLI entry spawn', () => {
  const file = 'src/main/index.ts'
  const entry = join(import.meta.dir, '../../packages/vela/src/cli/main.ts')
  const res = spawnCli(entry)
  const read = (p: string) => readFileSync(p, 'utf8')
  expect(file.endsWith('.ts')).toBe(true)
  expect(file.split('\\n').length).toBeLessThan(10)
  expect(read(join(res.dir, 'packages/vela/src/foo.ts'))).toContain('ok')
})

test('reads temp fixtures, repo fixture src/ dirs, and redeclares non-fs helper with same name', () => {
  const tmpDir = mkdtempSync('/tmp/vela-tmp-')
  const file = join(tmpDir, 'src/main/index.ts')
  const entry = resolve(tmpDir, 'src/cli/main.ts')
  const read = (p: string) => p.toUpperCase()
  expect(read('src/main/index.ts')).toBe('SRC/MAIN/INDEX.TS')
  writeFileSync(file, 'export const a = 1')
  expect(readFileSync(file, 'utf8')).toContain('a = 1')
  expect(readFileSync(entry, 'utf8')).toContain('cli')
  expect(readFileSync(join(tmpDir, 'src', 'shared', 'util.ts'), 'utf8')).toBe('u')
  expect(readFileSync(join(import.meta.dir, '../fixtures/sample/src/index.ts'), 'utf8')).toBe('f')
  expect(readFileSync(join(import.meta.dir, 'fixtures', 'src', 'app.ts'), 'utf8')).toBe('f')
  expect(mod).toBeDefined()
})
`
    expect(
      analyzeTestSource('test/e2e/sample-cli.test.ts', tempWorkspaceAndScope),
    ).toEqual({
      inlineStaticGuard: false,
      readsRepoSrc: false,
    })
  })
})

describe('checkTestHygiene', () => {
  test('blocks new violations across all 4 gates while honoring ceilings and contract exemptions', async () => {
    const oversizedBody = `${'export const line = 1\n'.repeat(TEST_LINE_LIMIT + 1)}`
    const repo = createFixtureRepo({
      'apps/desktop/test/clean-domain.test.ts':
        "import { expect, test } from 'bun:test'\ntest('ok', () => expect(1).toBe(1))\n",
      'apps/desktop/test/herdr-new-round2.test.ts':
        "import { test } from 'bun:test'\ntest('bad name', () => {})\n",
      'apps/desktop/test/too-big.test.ts': oversizedBody,
      'apps/desktop/test/inline-static.test.ts': `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const src = readFileSync(resolve(import.meta.dir, '../src/main/index.ts'), 'utf8')
expect(src.split('\\n').length).toBeLessThanOrEqual(800)
`,
      'apps/desktop/test/raw-grep.test.ts': `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const src = readFileSync(resolve(import.meta.dir, '../src/renderer/app.tsx'), 'utf8')
expect(src).toContain('useEffect')
`,
      'test/unit/contract-ok.test.ts': `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const src = readFileSync(resolve(import.meta.dir, '../../packages/vela/src/index.ts'), 'utf8')
expect(src).toContain('export')
`,
      'apps/desktop/test/grandfathered-big.test.ts': oversizedBody,
      'apps/desktop/test/grandfathered-static.test.ts': `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const src = readFileSync(resolve(import.meta.dir, '../src/main/index.ts'), 'utf8')
expect(src.split('\\n').length).toBeLessThanOrEqual(800)
`,
    })

    const failures = await checkTestHygiene(
      repo,
      emptyRatchet({
        dedicatedContractTests: ['test/unit/contract-ok.test.ts'],
        oversizedTestCeilings: {
          'apps/desktop/test/grandfathered-big.test.ts': TEST_LINE_LIMIT + 1,
        },
        legacyInlineStaticGuardTests: [
          'apps/desktop/test/grandfathered-static.test.ts',
        ],
      }),
    )

    expect(failures).toHaveLength(4)
    expect(failures[0]).toContain('apps/desktop/test/herdr-new-round2.test.ts')
    expect(failures[1]).toContain('apps/desktop/test/inline-static.test.ts')
    expect(failures[2]).toContain('apps/desktop/test/raw-grep.test.ts')
    expect(failures[3]).toContain('apps/desktop/test/too-big.test.ts')
  })

  test('blocks a grandfathered oversized file from growing past its ceiling and validates strict ratchet schema', async () => {
    const repo = createFixtureRepo({
      'apps/desktop/test/legacy-big.test.ts': 'export const n = 1\n'.repeat(
        1305,
      ),
    })

    const failures = await checkTestHygiene(
      repo,
      emptyRatchet({
        oversizedTestCeilings: {
          'apps/desktop/test/legacy-big.test.ts': 1300,
        },
      }),
    )
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain('exceeds its grandfathered ceiling of 1300')

    await expect(
      checkTestHygiene(
        repo,
        emptyRatchet({
          oversizedTestCeilings: { 'apps/desktop/test/small.test.ts': 900 },
        }),
      ),
    ).rejects.toThrow()

    await expect(
      checkTestHygiene(
        repo,
        emptyRatchet({
          legacySliceNamedTests: ['dup.test.ts', 'dup.test.ts'],
        }),
      ),
    ).rejects.toThrow()
  })

  test('fails closed on stale allowlist entries, shrunk oversized ceilings, and legacy/inFlight overlaps', async () => {
    const cleanSpec =
      "import { expect, test } from 'bun:test'\ntest('clean', () => expect(1).toBe(1))\n"
    const oversized1250 = 'export const x = 1\n'.repeat(1250)
    const repo = createFixtureRepo({
      'apps/desktop/test/domain-clean.test.ts': cleanSpec,
      'apps/desktop/test/shrunk-below-limit.test.ts': cleanSpec,
      'apps/desktop/test/shrunk-still-over.test.ts': oversized1250,
      'apps/desktop/test/herdr-s1-dup.test.ts': cleanSpec,
      'apps/desktop/test/contract-overlap.test.ts': `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const src = readFileSync(resolve(import.meta.dir, '../src/main/index.ts'), 'utf8')
expect(src.split('\\n').length).toBeLessThanOrEqual(800)
`,
    })

    const failures = await checkTestHygiene(
      repo,
      emptyRatchet({
        dedicatedContractTests: [
          'apps/desktop/test/missing-contract.test.ts',
          'apps/desktop/test/contract-overlap.test.ts',
        ],
        legacySliceNamedTests: [
          'apps/desktop/test/missing-slice.test.ts',
          'apps/desktop/test/domain-clean.test.ts',
          'apps/desktop/test/herdr-s1-dup.test.ts',
        ],
        inFlightSliceNamedTests: ['apps/desktop/test/herdr-s1-dup.test.ts'],
        oversizedTestCeilings: {
          'apps/desktop/test/missing-big.test.ts': 1400,
          'apps/desktop/test/shrunk-below-limit.test.ts': 1300,
          'apps/desktop/test/shrunk-still-over.test.ts': 1300,
        },
        inFlightOversizedTestCeilings: {
          'apps/desktop/test/shrunk-still-over.test.ts': 1300,
        },
        legacyInlineStaticGuardTests: [
          'apps/desktop/test/missing-static.test.ts',
          'apps/desktop/test/domain-clean.test.ts',
          'apps/desktop/test/contract-overlap.test.ts',
        ],
        legacySourceReadTests: [
          'apps/desktop/test/missing-src-read.test.ts',
          'apps/desktop/test/domain-clean.test.ts',
          'apps/desktop/test/contract-overlap.test.ts',
        ],
      }),
    )

    expect(
      failures.some((f) =>
        f.includes('missing-contract.test.ts: stale dedicatedContractTests'),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes('missing-slice.test.ts: stale legacySliceNamedTests'),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes('domain-clean.test.ts: stale legacySliceNamedTests'),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes(
          'herdr-s1-dup.test.ts: listed in both legacySliceNamedTests and inFlightSliceNamedTests',
        ),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes('missing-big.test.ts: stale oversizedTestCeilings'),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes('shrunk-below-limit.test.ts: 2 lines is now within'),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes(
          'shrunk-still-over.test.ts: 1250 lines, 50 under its ceiling of 1300; lower oversizedTestCeilings',
        ),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes(
          'shrunk-still-over.test.ts: listed in both oversizedTestCeilings and inFlightOversizedTestCeilings',
        ),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes(
          'missing-static.test.ts: stale legacyInlineStaticGuardTests',
        ),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes(
          'domain-clean.test.ts: no longer duplicates inline static guardrails',
        ),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes(
          'contract-overlap.test.ts: listed in both dedicatedContractTests and legacyInlineStaticGuardTests',
        ),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes('missing-src-read.test.ts: stale legacySourceReadTests'),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes(
          'domain-clean.test.ts: no longer reads production src/ text',
        ),
      ),
    ).toBe(true)
    expect(
      failures.some((f) =>
        f.includes(
          'contract-overlap.test.ts: listed in both dedicatedContractTests and legacySourceReadTests',
        ),
      ),
    ).toBe(true)
  })

  test('enforces Bun.sleep() count ratchet via AST while ignoring comments and string literals', async () => {
    expect(
      countBunSleepCalls(
        'apps/desktop/test/sample.test.ts',
        `// Bun.sleep(10) in comment
const text = "await Bun.sleep(20)"
await Bun.sleep(5)
await Bun.sleep(15)
`,
      ),
    ).toBe(2)

    const repo = createFixtureRepo({
      'apps/desktop/test/sleepy.test.ts':
        "import { test } from 'bun:test'\ntest('sleeps', async () => { await Bun.sleep(10); await Bun.sleep(20) })\n",
      'apps/desktop/test/clean.test.ts':
        "import { expect, test } from 'bun:test'\ntest('ignores text', () => expect('Bun.sleep(1)').toContain('sleep'))\n",
    })

    const over = await checkTestHygiene(
      repo,
      emptyRatchet({ bunSleepCeiling: 1 }),
    )
    expect(over).toHaveLength(1)
    expect(over[0]).toContain('2 exceeds ceiling of 1')
    expect(over[0]).toContain('apps/desktop/test/sleepy.test.ts:2')

    const exact = await checkTestHygiene(
      repo,
      emptyRatchet({ bunSleepCeiling: 2 }),
    )
    expect(exact).toEqual([])

    const under = await checkTestHygiene(
      repo,
      emptyRatchet({ bunSleepCeiling: 4 }),
    )
    expect(under).toHaveLength(1)
    expect(under[0]).toContain('lower bunSleepCeiling')
    expect(under[0]).toContain('to 2')
  })

  test('live repository passes checkTestHygiene cleanly', async () => {
    const failures = await checkTestHygiene(REPO_ROOT)
    expect(failures).toEqual([])
  }, 20_000)
})
