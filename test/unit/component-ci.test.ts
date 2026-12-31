import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse } from 'yaml'
import {
  evaluateChangelogPr,
  parsePrLabels,
} from '../../scripts/check-changelog-pr.ts'
import { testArgs } from '../../scripts/test-args.ts'
import {
  buildTimingsPayload,
  checkOffline,
  DEFAULT_OFFLINE_SHARDS,
  DESKTOP_WEIGHTS,
  extractJunitFileTimings,
  FILE_WEIGHTS,
  validateWeightManifest,
} from '../../scripts/test-offline.ts'

const componentWorkflows = await Promise.all(
  ['ci', 'ci-cli', 'ci-desktop', 'ci-docs', 'ci-macos'].map(async (file) =>
    parse(
      await Bun.file(
        new URL(`../../.github/workflows/${file}.yml`, import.meta.url),
      ).text(),
    ),
  ),
)

test('every main push runs 6-shard full offline CI with cancel-in-progress and cached timings', async () => {
  const workflow = parse(
    await Bun.file(
      new URL('../../.github/workflows/ci-offline.yml', import.meta.url),
    ).text(),
  )
  expect(workflow.on.push).toEqual({ branches: ['main'] })
  expect(workflow.on).toHaveProperty('workflow_dispatch')
  const selected = (path: string) =>
    workflow.on.pull_request.paths.some((pattern: string) =>
      new Bun.Glob(pattern).match(path),
    )
  expect(selected('scripts/test.ts')).toBe(true)
  expect(selected('README.md')).toBe(false)
  expect(workflow.concurrency.group).toMatch(
    /^ci-full-offline-\$\{\{ github\.ref \}\}$/,
  )
  expect(workflow.concurrency['cancel-in-progress']).toBe(true)
  const job = workflow.jobs.shard
  expect(job['runs-on']).toBe('ubuntu-latest')
  expect(job.strategy.matrix.index).toEqual([1, 2, 3, 4, 5, 6])
  expect(job.strategy['fail-fast']).toBe(false)
  expect(job.steps.at(-1).if).toBe('always()')
  expect(job.steps.at(-1).with.name).toMatch(
    /^offline-shard-\$\{\{ matrix\.index \}\}$/,
  )
  expect(job.steps.at(-1).with.overwrite).toBe(true)
  expect(workflow.jobs.plan.outputs['cache-key']).toContain('cache-matched-key')
  expect(workflow.jobs.plan.outputs.skip).toContain('steps.skip.outputs.skip')
  const skipStep = workflow.jobs.plan.steps.find(
    (step: { id?: string }) => step.id === 'skip',
  )
  expect(skipStep?.run).toContain(
    '[ -n "$BEFORE_SHA" ] && [ "$parent_sha" = "$BEFORE_SHA" ]',
  )
  expect(skipStep?.run).not.toContain('[ -z "$BEFORE_SHA" ]')
  expect(workflow.jobs.shard.needs).toBe('plan')
  expect(workflow.jobs.shard.if).toContain("needs.plan.outputs.skip != 'true'")
  expect(workflow.jobs.offline.needs).toBe('shard')
  expect(workflow.jobs.offline.if).toContain('!cancelled()')
  expect(workflow.jobs.offline.if).not.toContain('always()')
  const downloadStep = workflow.jobs.offline.steps.find(
    (step: { uses?: string }) =>
      step.uses?.startsWith('actions/download-artifact@'),
  )
  expect(downloadStep?.with?.pattern).toBe('offline-shard-*')
  const offlineRuns = workflow.jobs.offline.steps
    .map((step: { run?: string }) => step.run)
    .filter(Boolean)
    .join('\n')
  expect(offlineRuns).toContain('needs.shard.result')

  const run = job.steps.map((step: { run?: string }) => step.run).join('\n')
  expect(run).toMatch(/bun run test --shard=\$\{\{ matrix\.index \}\}\/6/)
  expect(run).toContain("start=$(node -p 'Date.now()')\nenv ")
  expect(run).toContain("|| status=$?\nend=$(node -p 'Date.now()')")
  expect(run).toContain('|| status=$?')
  expect(run.indexOf('wall.json')).toBeGreaterThan(run.indexOf('|| status=$?'))
  expect(run).toContain('exit "$status"')

  const local = await testArgs('all', [])
  expect(local.flags).toContain('--parallel=4')
  for (const flags of [['--shard=1/6'], ['--shard', '2/6']]) {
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
      '--parallel=3',
    ])
    expect(desktopExplicitParallel.flags).toContain('--parallel=3')
    expect(desktopExplicitParallel.flags).not.toContain('--isolate')
  } finally {
    if (prevCi === undefined) delete process.env.CI
    else process.env.CI = prevCi
  }
})

test('PR workflows are Linux-first, skip heavy tests on draft PRs, and avoid redundant push:main runs', async () => {
  const byName = Object.fromEntries(
    componentWorkflows.map((w) => [w.name as string, w]),
  )

  // CI Desktop has zero macOS jobs and runs desktop-check (3 shards) + desktop-verify (3 suites) on Ubuntu.
  const desktop = byName['CI Desktop']!
  expect(desktop.on.push).toBeUndefined()
  expect(desktop.on.pull_request.types).toContain('ready_for_review')
  for (const job of Object.values(desktop.jobs) as Array<{
    'runs-on': string
  }>) {
    expect(job['runs-on']).toStartWith('ubuntu-')
  }
  expect(desktop.jobs['desktop-check'].if).toContain('draft == false')
  expect(desktop.jobs['desktop-verify'].if).toContain('draft == false')
  expect(desktop.jobs['linux-package'].if).toContain('draft == false')
  expect(desktop.jobs['lint-quality'].if).toBeUndefined()
  expect(desktop.jobs['bridge-bun-floor'].if).toBeUndefined()
  const bunFloorSetup = desktop.jobs['bridge-bun-floor'].steps.find(
    (step: { uses?: string }) => step.uses?.startsWith('oven-sh/setup-bun@'),
  )
  expect(String(bunFloorSetup?.with?.['bun-version'])).toBe('1.4.4')
  const bunFloorRuns = desktop.jobs['bridge-bun-floor'].steps
    .map((step: { run?: string }) => step.run)
    .filter(Boolean)
    .join('\n')
  expect(bunFloorRuns).toContain('bun run --cwd apps/desktop bridge --help')
  expect(
    desktop.jobs['lint-quality'].steps.some((step: { run?: string }) =>
      step.run?.includes('scripts/check-changelog-pr.ts'),
    ),
  ).toBe(false)

  // CI Core and CI CLI default macos-runner on for manual dispatch and off for workflow_call (so release.yml skips slow macOS queues).
  for (const name of ['CI Core', 'CI CLI']) {
    const wf = byName[name]!
    expect(wf.on.push).toBeUndefined()
    expect(wf.on.pull_request.types).toContain('ready_for_review')
    expect(wf.on.workflow_dispatch.inputs.run_macos).toMatchObject({
      type: 'boolean',
      default: true,
    })
    expect(wf.on.workflow_call.inputs.run_macos).toEqual({
      type: 'boolean',
      default: false,
    })
    expect(wf.jobs['macos-runner']['runs-on']).toStartWith('macos-')
    expect(wf.jobs['macos-runner'].if).toBe('inputs.run_macos == true')
    expect(
      wf.jobs.check.steps.some((step: { run?: string }) =>
        step.run?.includes('scripts/check-changelog-pr.ts'),
      ),
    ).toBe(false)
  }

  // Dedicated lightweight CI Changelog workflow re-evaluates on label changes without slowing heavy suites.
  const changelogWf = parse(
    await Bun.file(
      new URL('../../.github/workflows/ci-changelog.yml', import.meta.url),
    ).text(),
  )
  expect(changelogWf.on).toHaveProperty('workflow_dispatch')
  expect(changelogWf.on.pull_request.types).toContain('labeled')
  expect(changelogWf.on.pull_request.types).toContain('unlabeled')
  expect(changelogWf.concurrency['cancel-in-progress']).toBe(true)
  expect(changelogWf.jobs.changelog.if).toBe(
    "github.event_name == 'pull_request'",
  )
  const changelogCheckout = changelogWf.jobs.changelog.steps.find(
    (step: { uses?: string }) => step.uses?.startsWith('actions/checkout@'),
  )
  expect(changelogCheckout?.with?.['fetch-depth']).toBe(0)
  const changelogStep = changelogWf.jobs.changelog.steps.find(
    (step: { run?: string }) =>
      step.run?.includes('scripts/check-changelog-pr.ts'),
  )
  expect(changelogStep?.run).not.toMatch(/\$\{\{/)
  expect(changelogStep?.env).toHaveProperty('BASE_SHA')
  expect(changelogStep?.env).toHaveProperty('HEAD_SHA')
  expect(changelogStep?.env).toHaveProperty('VELA_PR_LABELS')

  // Dedicated macOS workflow handles macOS-native/packaging paths + nightly schedule.
  const macos = byName['CI macOS']!
  expect(macos.on.schedule).toBeDefined()
  expect(macos.on.pull_request.types).toContain('ready_for_review')
  expect(macos.jobs['macos-desktop']['runs-on']).toStartWith('macos-')
  expect(macos.jobs['macos-core-cli']['runs-on']).toStartWith('macos-')

  // Retired wake-route workflow is gone; ci-required.yml is reduced to a minimal
  // zero-Docker `integrations` placeholder until removed from Ruleset #27524316.
  expect(
    existsSync(
      resolve(import.meta.dir, '../../.github/workflows/wake-route.yml'),
    ),
  ).toBe(false)
  const requiredWf = parse(
    await Bun.file(
      new URL('../../.github/workflows/ci-required.yml', import.meta.url),
    ).text(),
  )
  expect(Object.keys(requiredWf.jobs)).toEqual(['integrations'])
  expect(requiredWf.jobs.integrations['runs-on']).toBe('ubuntu-24.04')
  expect(requiredWf.jobs.integrations['timeout-minutes']).toBe(5)
  expect(requiredWf.jobs.integrations.steps).toHaveLength(1)
  expect(requiredWf.jobs.integrations.steps[0].uses).toBeUndefined()
  expect(requiredWf.jobs.integrations.steps[0].run).toContain(
    'Ruleset #27524316',
  )
})

test('offline accounting includes launch skew, nested cases, skipped tests, and 6-shard validation', () => {
  expect(DEFAULT_OFFLINE_SHARDS).toBe(6)
  const files = ['a', 'b', 'c', 'd', 'e', 'f']
  const reports = files
    .map((file, i) => ({
      run: 'current',
      shard: i + 1,
      start: 1000 + i * 18000,
      end: 90999 + i * 18000,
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
    return checkOffline([first, ...reports.slice(1)], 'current', files, 6)
  }
  expect(check({})).toEqual({ files: 6, tests: 12, skipped: 6, wall: 179999 })
  expect(() => check({ start: 999 })).toThrow('180000')
  // Recorded offsets and managed durations from run 49457966355 (4-shard scenario).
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
  expect(() =>
    checkOffline(staggered, 'current', files.slice(0, 4), 4),
  ).toThrow('212390')
  expect(() => check({ end: 1000 + 76520, test: 77176, cleanup: 8 })).toThrow(
    'mistimed',
  )
  expect(() => checkOffline(reports.slice(1), 'current', files, 6)).toThrow(
    'distinct',
  )
  expect(() => checkOffline(reports, 'current', [...files, 'g'], 6)).toThrow(
    'Missing',
  )
  // Partial `--failed` reruns keep attempt-1 shards alongside attempt-2 shards, enforcing <180s per attempt group.
  const rerunReports = reports.map((r, i) =>
    i === 1
      ? {
          ...r,
          attempt: 2,
          start: 1_000_000,
          end: 1_090_000,
          test: 89_000,
          cleanup: 500,
        }
      : { ...r, attempt: 1 },
  )
  expect(checkOffline(rerunReports, 'current', files, 6)).toEqual({
    files: 6,
    tests: 12,
    skipped: 6,
    wall: 179999,
  })
  const slowRerunAttempt = rerunReports.map((r, i) =>
    i === 2
      ? {
          ...r,
          attempt: 2,
          start: 1_100_000,
          end: 1_190_000,
          test: 89_000,
          cleanup: 500,
        }
      : r,
  )
  expect(() => checkOffline(slowRerunAttempt, 'current', files, 6)).toThrow(
    'attempt 2',
  )
  const xml = reports[0]!.junit
  for (const patch of [
    { shard: 2 },
    { shard: 7 },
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

test('PR path filters route Desktop, Core, CLI, Docs, and macOS changes cleanly and each supports manual dispatch', () => {
  const coreCliDesktop = ['CI Core', 'CI CLI', 'CI Desktop']
  const cases: [string, string[]][] = [
    ['apps/desktop/src/renderer/App.tsx', ['CI Desktop']],
    ['apps/desktop/src/main/index.ts', ['CI Desktop', 'CI macOS']],
    [
      'apps/desktop/src/main/remote-hosts/registry.ts',
      ['CI Desktop', 'CI macOS'],
    ],
    ['apps/desktop/src/main/updates/controller.ts', ['CI Desktop', 'CI macOS']],
    ['apps/desktop/src/main/updates/macos.ts', ['CI Desktop', 'CI macOS']],
    ['apps/desktop/scripts/check.ts', ['CI Desktop', 'CI macOS']],
    ['apps/desktop/package.json', ['CI Desktop', 'CI macOS']],
    ['apps/desktop/README.md', ['CI Docs']],
    ['docs/cli.md', ['CI Docs']],
    ['docs/desktop.md', ['CI Docs']],
    ['CONTRIBUTING.md', ['CI Docs']],
    ['packages/vela/src/cli/main.ts', ['CI CLI']],
    ['test/e2e/setup-wizard.test.ts', ['CI CLI']],
    ['packages/vela/test/unit/daemon/server.test.ts', ['CI Core']],
    ['packages/vela/src/daemon/server.ts', coreCliDesktop],
    ['.github/actions/verify-linux-desktop/action.yml', ['CI Desktop']],
    ['bun.lock', coreCliDesktop],
    ['bunfig.toml', coreCliDesktop],
    ['scripts/test.ts', coreCliDesktop],
    ['scripts/test-args.ts', coreCliDesktop],
    ['scripts/managed-script.ts', coreCliDesktop],
    ['scripts/check-changelog-pr.ts', ['CI Core']],
    ['test/unit/desktop-drafts.test.ts', ['CI Desktop']],
    ['apps/desktop/test/macos-update.test.ts', ['CI Desktop', 'CI macOS']],
    ['test/unit/managed-run.test.ts', ['CI Core', 'CI CLI', 'CI macOS']],
  ]
  for (const workflow of componentWorkflows)
    expect(workflow.on).toHaveProperty('workflow_dispatch')
  for (const [path, expected] of cases) {
    const selected = componentWorkflows.filter((workflow) => {
      let matches = false
      for (const pattern of workflow.on.pull_request.paths as string[]) {
        const exclude = pattern.startsWith('!')
        if (new Bun.Glob(exclude ? pattern.slice(1) : pattern).match(path))
          matches = !exclude
      }
      return matches
    })
    expect(selected.map((workflow) => workflow.name)).toEqual(expected)
  }
})

test('shard weight manifests contain no deleted files, merge cached timings, and extract JUnit timings', () => {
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

  const merged = JSON.parse(
    buildTimingsPayload(['test/e2e/cli.test.ts', 'test/unit/new.test.ts'], {
      'test/e2e/cli.test.ts': 12345.6,
      'test/unit/new.test.ts': 10,
    }),
  ) as { version: number; files: Record<string, number> }
  expect(merged).toEqual({
    version: 1,
    files: {
      'test/e2e/cli.test.ts': 12346,
      'test/unit/new.test.ts': 100,
    },
  })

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

test('PR changelog gate validates labels, Desktop/Core Unreleased updates, and rejects misplaced Desktop entries', () => {
  expect(parsePrLabels(undefined)).toEqual([])
  expect(parsePrLabels('bug, skip-changelog , docs')).toEqual([
    'bug',
    'skip-changelog',
    'docs',
  ])
  expect(parsePrLabels('["enhancement","skip-changelog"]')).toEqual([
    'enhancement',
    'skip-changelog',
  ])
  expect(parsePrLabels('[{"name":"skip-changelog"}]')).toEqual([
    'skip-changelog',
  ])

  const baseLog =
    '# Changelog\n\n## [Unreleased]\n\n## [0.17.1] - 2026-12-30\n- Old.\n'
  const updatedLog =
    '# Changelog\n\n## [Unreleased]\n\n- Added feature X.\n\n## [0.17.1] - 2026-12-30\n- Old.\n'
  const touchedOldSectionOnly =
    '# Changelog\n\n## [Unreleased]\n\n## [0.17.1] - 2026-12-30\n- Old (typo fix).\n'
  const twoEntriesLog =
    '# Changelog\n\n## [Unreleased]\n\n- Existing entry A.\n- Existing entry B.\n\n## [0.17.1] - 2026-12-30\n- Old.\n'
  const deletedOneEntryLog =
    '# Changelog\n\n## [Unreleased]\n\n- Existing entry A.\n\n## [0.17.1] - 2026-12-30\n- Old.\n'

  // Bypass via skip-changelog label.
  expect(
    evaluateChangelogPr({
      changedFiles: ['apps/desktop/src/main/index.ts'],
      labels: ['skip-changelog'],
      rootChangelogBase: baseLog,
      rootChangelogHead: baseLog,
      desktopChangelogBase: baseLog,
      desktopChangelogHead: baseLog,
    }),
  ).toMatchObject({ ok: true, skipped: true })

  // Desktop src requires apps/desktop/CHANGELOG.md under ## [Unreleased].
  expect(
    evaluateChangelogPr({
      changedFiles: ['apps/desktop/src/main/index.ts'],
      labels: [],
      rootChangelogBase: baseLog,
      rootChangelogHead: baseLog,
      desktopChangelogBase: baseLog,
      desktopChangelogHead: baseLog,
    }).ok,
  ).toBe(false)

  expect(
    evaluateChangelogPr({
      changedFiles: [
        'apps/desktop/src/main/index.ts',
        'apps/desktop/CHANGELOG.md',
      ],
      labels: [],
      rootChangelogBase: baseLog,
      rootChangelogHead: baseLog,
      desktopChangelogBase: baseLog,
      desktopChangelogHead: touchedOldSectionOnly,
    }).ok,
  ).toBe(false)

  // Deleting an existing line from a non-empty [Unreleased] section without adding a new line must fail.
  expect(
    evaluateChangelogPr({
      changedFiles: [
        'apps/desktop/src/main/index.ts',
        'apps/desktop/CHANGELOG.md',
      ],
      labels: [],
      rootChangelogBase: baseLog,
      rootChangelogHead: baseLog,
      desktopChangelogBase: twoEntriesLog,
      desktopChangelogHead: deletedOneEntryLog,
    }).ok,
  ).toBe(false)

  expect(
    evaluateChangelogPr({
      changedFiles: [
        'apps/desktop/src/main/index.ts',
        'apps/desktop/CHANGELOG.md',
      ],
      labels: [],
      rootChangelogBase: baseLog,
      rootChangelogHead: baseLog,
      desktopChangelogBase: baseLog,
      desktopChangelogHead: updatedLog,
    }),
  ).toEqual({ ok: true, skipped: false, errors: [] })

  // apps/desktop/src/main/testing/** and test-only/docs-only PRs do not require CHANGELOG entries.
  expect(
    evaluateChangelogPr({
      changedFiles: [
        'apps/desktop/src/main/testing/harness.ts',
        'apps/desktop/test/desktop-security.test.ts',
      ],
      labels: [],
      rootChangelogBase: baseLog,
      rootChangelogHead: baseLog,
      desktopChangelogBase: baseLog,
      desktopChangelogHead: baseLog,
    }),
  ).toEqual({ ok: true, skipped: false, errors: [] })

  // Desktop-only PR modifying root CHANGELOG.md instead of apps/desktop/CHANGELOG.md fails loudly (#1276).
  const misplaced = evaluateChangelogPr({
    changedFiles: ['apps/desktop/src/renderer/App.tsx', 'CHANGELOG.md'],
    labels: [],
    rootChangelogBase: baseLog,
    rootChangelogHead: updatedLog,
    desktopChangelogBase: baseLog,
    desktopChangelogHead: baseLog,
  })
  expect(misplaced.ok).toBe(false)
  expect(misplaced.errors.join('\n')).toContain('apps/desktop/CHANGELOG.md')

  // Core/CLI src requires root CHANGELOG.md under ## [Unreleased].
  expect(
    evaluateChangelogPr({
      changedFiles: ['packages/vela/src/cli/main.ts'],
      labels: [],
      rootChangelogBase: baseLog,
      rootChangelogHead: baseLog,
      desktopChangelogBase: baseLog,
      desktopChangelogHead: baseLog,
    }).ok,
  ).toBe(false)

  expect(
    evaluateChangelogPr({
      changedFiles: ['packages/vela/src/cli/main.ts', 'CHANGELOG.md'],
      labels: [],
      rootChangelogBase: baseLog,
      rootChangelogHead: updatedLog,
      desktopChangelogBase: baseLog,
      desktopChangelogHead: baseLog,
    }),
  ).toEqual({ ok: true, skipped: false, errors: [] })
})
