import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse } from 'yaml'
import { testArgs } from '../../scripts/test-args.ts'
import {
  checkOffline,
  DESKTOP_WEIGHTS,
  extractJunitFileTimings,
  FILE_WEIGHTS,
  validateWeightManifest,
} from '../../scripts/test-offline.ts'

const workflows = await Promise.all(
  ['ci', 'ci-cli', 'ci-desktop'].map(async (file) =>
    parse(
      await Bun.file(
        new URL(`../../.github/workflows/${file}.yml`, import.meta.url),
      ).text(),
    ),
  ),
)

test('every main push runs the full offline command and PRs select it by runner paths', async () => {
  const workflow = parse(
    await Bun.file(
      new URL('../../.github/workflows/ci-offline.yml', import.meta.url),
    ).text(),
  )
  expect(workflow.on.push).toEqual({ branches: ['main'] })
  const selected = (path: string) =>
    workflow.on.pull_request.paths.some((pattern: string) =>
      new Bun.Glob(pattern).match(path),
    )
  expect(selected('scripts/test.ts')).toBe(true)
  expect(selected('README.md')).toBe(false)
  expect(workflow.concurrency).toEqual({
    group: 'ci-full-offline',
    queue: 'max',
  })
  const job = workflow.jobs.shard
  expect(job['runs-on']).toBe('ubuntu-latest')
  expect(job.strategy.matrix.index).toEqual([1, 2, 3, 4])
  expect(job.strategy['fail-fast']).toBe(false)
  expect(job.steps.at(-1).if).toBe('always()')
  expect(workflow.jobs.offline.needs).toBe('shard')
  expect(workflow.jobs.offline.if).toBe('always()')
  expect(workflow.jobs.offline.steps.at(-1).run).toContain('needs.shard.result')
  for (const workflow of workflows) {
    const mac =
      workflow.jobs['macos-runner'] ?? workflow.jobs['desktop-package']
    expect(mac['runs-on']).toStartWith('macos-')
  }
  const run = job.steps.map((step: { run?: string }) => step.run).join('\n')
  expect(run).toMatch(/bun run test --shard=\$\{\{ matrix\.index \}\}\/4/)
  expect(run).toContain("start=$(node -p 'Date.now()')\nenv ")
  expect(run).toContain("|| status=$?\nend=$(node -p 'Date.now()')")
  expect(run).toContain('|| status=$?')
  expect(run.indexOf('wall.json')).toBeGreaterThan(run.indexOf('|| status=$?'))
  expect(run).toContain('exit "$status"')
  const local = await testArgs('all', [])
  expect(local.flags).toContain('--parallel=4')
  for (const flags of [['--shard=1/4'], ['--shard', '2/4']]) {
    const part = await testArgs('all', flags)
    expect(part.selected).toEqual(local.selected)
    expect(part.flags).toContain('--isolate')
    expect(part.flags).not.toContain('--parallel=4')
    expect(part.explicit).toBe(true)
  }
  const prevCi = process.env.CI
  try {
    delete process.env.CI
    const desktopLocal = await testArgs('desktop', [])
    expect(desktopLocal.flags).toContain('--parallel=4')
    process.env.CI = 'true'
    const desktopCi = await testArgs('desktop', [])
    expect(desktopCi.flags).toContain(
      process.platform === 'darwin' ? '--parallel=2' : '--parallel=4',
    )
    const desktopSharded = await testArgs('desktop', ['--shard=2/3'])
    expect(desktopSharded.flags).toContain('--isolate')
    const desktopExplicitParallel = await testArgs('desktop', [
      '--shard=1/3',
      '--parallel=2',
    ])
    expect(desktopExplicitParallel.flags).toContain('--parallel=2')
    expect(desktopExplicitParallel.flags).not.toContain('--isolate')
  } finally {
    if (prevCi === undefined) delete process.env.CI
    else process.env.CI = prevCi
  }
})

test('offline accounting includes launch skew, nested cases and skipped tests', () => {
  const files = ['a', 'b', 'c', 'd']
  const reports = files
    .map((file, i) => ({
      run: 'current',
      shard: i + 1,
      start: 1000 + i * 30000,
      end: 90999 + i * 30000,
      status: 0,
      test: 89000,
      cleanup: 500,
      leaks: 0,
      junit: `<testsuites tests="2" skipped="1" failures="0"><testsuite file="${file}" tests="2" skipped="1" failures="0"><testsuite file="${file}" failures="0"><testcase file="${file}" name="run"/><testcase file="${file}" name="skip"><skipped/></testcase></testsuite></testsuite></testsuites>`,
    }))
    .map((r) => ({ ...r, junitHash: Bun.SHA256.hash(r.junit, 'hex') }))
  const check = (patch: Record<string, unknown>) => {
    const first = { ...reports[0]!, ...patch }
    if (typeof patch.junit === 'string')
      first.junitHash = Bun.SHA256.hash(patch.junit, 'hex')
    return checkOffline([first, ...reports.slice(1)], 'current', files)
  }
  expect(check({})).toEqual({ files: 4, tests: 8, skipped: 4, wall: 179999 })
  expect(() => check({ start: 999 })).toThrow('180000')
  // Recorded offsets and managed durations from run 49457966355.
  const staggered = [
    { start: 0, end: 89155, test: 88970, cleanup: 118 },
    { start: 98060, end: 212390, test: 113892, cleanup: 78 },
    { start: 93901, end: 203136, test: 109142, cleanup: 28 },
    { start: 59196, end: 150085, test: 90764, cleanup: 74 },
  ].map((timing, i) => ({
    ...reports[i]!,
    ...timing,
    start: 1000 + timing.start,
    end: 1000 + timing.end,
  }))
  expect(() => checkOffline(staggered, 'current', files)).toThrow('212390')
  expect(() => check({ end: 1000 + 76520, test: 77176, cleanup: 8 })).toThrow(
    'mistimed',
  )
  expect(() => checkOffline(reports.slice(1), 'current', files)).toThrow(
    'distinct',
  )
  expect(() => checkOffline(reports, 'current', [...files, 'e'])).toThrow(
    'Missing',
  )
  const xml = reports[0]!.junit
  for (const patch of [
    { shard: 2 },
    { shard: 5 },
    { run: 'previous' },
    { junitHash: reports[1]!.junitHash },
    { status: 1 },
    { leaks: 1 },
    { cleanup: -1 },
    { cleanup: undefined },
    { leaks: undefined },
    { end: 1000 },
    { test: undefined },
    { junit: '' },
    { junit: '<broken>' },
    { junit: reports[1]!.junit },
    { junit: xml.replace('tests="2"', 'tests="1"') },
    { junit: xml.replace('skipped="1"', 'skipped="0"') },
    { junit: xml.replace('<skipped/>', '<failure/>') },
  ])
    expect(() => check(patch)).toThrow()
})

test('PR and main push filters select the affected CI workflows and each can be run manually', () => {
  const all = ['CI Core', 'CI CLI', 'CI Desktop']
  const cases: [string, string[]][] = [
    ['apps/desktop/src/main/index.ts', ['CI Desktop']],
    ['docs/cli.md', ['CI CLI']],
    ['packages/vela/src/cli/main.ts', ['CI CLI']],
    ['test/e2e/setup-wizard.test.ts', ['CI CLI']],
    ['packages/vela/test/unit/daemon/server.test.ts', ['CI Core']],
    ['packages/vela/src/daemon/server.ts', all],
    ['CONTRIBUTING.md', ['CI Core']],
    ['.github/actions/verify-linux-desktop/action.yml', ['CI Desktop']],
    ['bun.lock', all],
    ['bunfig.toml', all],
    ['scripts/test.ts', all],
    ['scripts/test-args.ts', all],
    ['scripts/managed-script.ts', all],
    ['test/unit/desktop-drafts.test.ts', ['CI Desktop']],
    ['apps/desktop/test/macos-update.test.ts', ['CI Desktop']],
  ]
  for (const workflow of workflows)
    expect(workflow.on).toHaveProperty('workflow_dispatch')
  for (const event of ['pull_request', 'push']) {
    for (const [path, expected] of cases) {
      const selected = workflows.filter((workflow) => {
        let matches = false
        for (const pattern of workflow.on[event].paths as string[]) {
          const exclude = pattern.startsWith('!')
          if (new Bun.Glob(exclude ? pattern.slice(1) : pattern).match(path))
            matches = !exclude
        }
        return matches
      })
      expect(selected.map((workflow) => workflow.name)).toEqual(expected)
    }
  }
})

test('shard weight manifests contain no deleted files and extractJunitFileTimings parses per-file durations', () => {
  const repoRoot = resolve(import.meta.dir, '../..')
  const existingAll = Object.keys(FILE_WEIGHTS).filter((file) =>
    existsSync(join(repoRoot, file)),
  )
  expect(() =>
    validateWeightManifest(FILE_WEIGHTS, existingAll, 'FILE_WEIGHTS'),
  ).not.toThrow()

  const existingDesktop = Object.keys(DESKTOP_WEIGHTS).filter((file) =>
    existsSync(join(repoRoot, 'apps/desktop', file)),
  )
  expect(() =>
    validateWeightManifest(DESKTOP_WEIGHTS, existingDesktop, 'DESKTOP_WEIGHTS'),
  ).not.toThrow()

  expect(() =>
    validateWeightManifest(
      { 'apps/desktop/test/deleted-suite.test.ts': 5000, 'a.test.ts': 1000 },
      ['a.test.ts'],
      'FILE_WEIGHTS',
    ),
  ).toThrow('apps/desktop/test/deleted-suite.test.ts')

  const timings = extractJunitFileTimings([
    '<testsuites tests="5" failures="0"><testsuite file="b.test.ts" tests="2" time="1.25"/><testsuite file="a.test.ts" tests="3" time="12.345"/></testsuites>',
    '<testsuites tests="4" failures="0"><testsuite file="c.test.ts" tests="4" time="4.5"/></testsuites>',
  ])
  expect(timings).toEqual([
    { file: 'a.test.ts', ms: 12345, tests: 3 },
    { file: 'c.test.ts', ms: 4500, tests: 4 },
    { file: 'b.test.ts', ms: 1250, tests: 2 },
  ])
})
