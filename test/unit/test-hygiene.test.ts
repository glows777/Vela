import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  analyzeTestSource,
  checkTestHygiene,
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
    legacyInlineStaticGuardTests: [],
    legacySourceReadTests: [],
    ...overrides,
  }
}

describe('isSliceOrRoundNamedSpec', () => {
  test('rejects slice, wave, review-round, and ticket-numbered spec filenames', () => {
    for (const bad of [
      'apps/desktop/test/herdr-delivery-round2.test.ts',
      'apps/desktop/test/herdr-b3-worktree.test.ts',
      'apps/desktop/test/herdr-engine-parity-s3-live.test.ts',
      'apps/desktop/test/wave2-polish.test.ts',
      'apps/desktop/test/artifacts-slice3-ui.test.ts',
      'apps/desktop/test/issue-1336.test.ts',
      'apps/desktop/test/pr-1337-regression.test.ts',
      'apps/desktop/test/a5c-guardrails.test.ts',
      'apps/desktop/test/projects/projects-v3-e1-ui.test.ts',
      'packages/vela/test/unit/s4b2-round1-regressions.test.ts',
      'packages/vela/test/unit/daemon-post-fix.test.ts',
      'packages/vela/test/unit/lark-fix-regressions.test.ts',
      'packages/vela/test/unit/lark-acceptance-fixes.test.ts',
    ]) {
      expect(isSliceOrRoundNamedSpec(bad), bad).toBe(true)
    }
  })

  test('allows domain-named spec files and support helpers', () => {
    for (const ok of [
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
const files = [['src/renderer/herdr/view.tsx', 800]] as const
for (const [rel, maxLines] of files) {
  const src = readFileSync(resolve(import.meta.dir, '..', rel), 'utf8')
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
function countLines(filePath: string) {
  return readFileSync(filePath, 'utf8').split('\\n').length
}
const files = ['src/main/usage/service.ts'].map((r) => resolve(import.meta.dir, '..', r))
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

  test('flags behavioral source-text grepping of repo src/ files', () => {
    const srcGrep = `
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
const src = readFileSync(resolve(import.meta.dir, '../src/renderer/herdr/pill.tsx'), 'utf8')
expect(src).toContain('[open, selectedId]')
`
    expect(
      analyzeTestSource('apps/desktop/test/grep.test.ts', srcGrep),
    ).toEqual({
      inlineStaticGuard: false,
      readsRepoSrc: true,
    })
  })

  test('does not false-positive on temp fixture files, dynamic imports, or CLI entry spawning', () => {
    const tempWorkspace = `
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const mod = await import('../src/main/herdr/client.ts')
const entry = join(import.meta.dir, '../../packages/vela/src/cli/main.ts')
const res = spawnCli(entry)
writeFileSync(join(res.dir, 'src/app.ts'), 'export const x = 1')
expect(readFileSync(join(res.dir, 'src/app.ts'), 'utf8')).toContain('x = 1')
expect(mod).toBeDefined()
`
    expect(
      analyzeTestSource('test/e2e/sample-cli.test.ts', tempWorkspace),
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

  test('blocks a grandfathered oversized file from growing past its ceiling', async () => {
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
  })

  test('live repository passes checkTestHygiene cleanly', async () => {
    const failures = await checkTestHygiene(REPO_ROOT)
    expect(failures).toEqual([])
  })
})
