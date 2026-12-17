import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { $ } from 'bun'
import { z } from 'zod'
import { testArgs } from './test-args.ts'

// Coarse Linux --isolate wall-time weights (ms) measured from CI Full Offline runs.
// Bun partitions the sorted manifest into four contiguous slices by cumulative weight,
// so keep weights aligned with real isolated wall times (not summed concurrent test times).
const FILE_WEIGHTS: Record<string, number> = {
  'apps/desktop/test/renderer-state.test.ts': 68_000,
  'apps/desktop/test/renderer-state-drafts.test.ts': 63_000,
  'apps/desktop/test/renderer-state-waves.test.ts': 46_000,
  'test/e2e/cli.test.ts': 28_000,
  'packages/vela/test/unit/daemon/installation.test.ts': 27_000,
  'apps/desktop/test/issue-961-962-965.test.ts': 17_000,
  'test/e2e/update.test.ts': 15_000,
  'test/e2e/daemon.test.ts': 13_000,
  'test/e2e/docker-environment.test.ts': 9_000,
  'test/unit/runner-recovery.test.ts': 9_000,
  'test/e2e/tui-program-status.test.ts': 8_000,
  'test/e2e/tui.test.ts': 8_000,
  'packages/vela/test/unit/s5b-lark-acceptance-fixes.test.ts': 7_000,
  'test/e2e/github-setup.test.ts': 7_000,
  'apps/desktop/test/verify-quick-chat-trace.test.ts': 6_000,
}

function weight(file: string) {
  const known = FILE_WEIGHTS[file]
  if (known !== undefined) return known
  if (file.startsWith('test/e2e/')) return 1100
  if (file.startsWith('packages/vela/test/unit/s')) return 900
  if (file.startsWith('packages/vela/test/unit/')) return 500
  return 300
}

const count = z.int().nonnegative()
const report = z.object({
  run: z.string().min(1),
  shard: z.int().min(1).max(4),
  start: count.positive(),
  end: count.positive(),
  status: count,
  test: count.positive(),
  cleanup: count,
  leaks: count,
  junitHash: z.string().length(64),
  junit: z.string().min(1),
})

function elements(node: Bun.XML.Node) {
  return node.children.filter(
    (c): c is Bun.XML.Node => typeof c !== 'string' && 'name' in c,
  )
}

// Bun nests describe blocks under the single top-level suite for each file.
function cases(node: Bun.XML.Node, file: string): Bun.XML.Node[] {
  if (node.attributes.file !== file) throw Error(`Wrong JUnit file in ${file}`)
  if (node.name === 'testcase') {
    if (
      !node.attributes.name ||
      elements(node).some((c) => c.name !== 'skipped')
    )
      throw Error(`Invalid or failed case in ${file}`)
    return [node]
  }
  if (node.name !== 'testsuite' || node.attributes.failures !== '0')
    throw Error(`Invalid suite in ${file}`)
  return elements(node).flatMap((c) => cases(c, file))
}

function elapsed(times: { start: number; end: number }[]) {
  return (
    Math.max(...times.map((r) => r.end)) -
    Math.min(...times.map((r) => r.start))
  )
}

export function checkOffline(
  input: unknown[],
  run: string,
  manifest: string[],
) {
  const reports = input.map((r) => report.parse(r))
  if (reports.length !== 4 || new Set(reports.map((r) => r.shard)).size !== 4)
    throw Error('Expected four distinct offline shards')
  const wall = elapsed(reports)
  const remaining = new Set(manifest)
  let tests = 0
  let skipped = 0
  for (const r of reports) {
    if (r.run !== run || Bun.SHA256.hash(r.junit, 'hex') !== r.junitHash)
      throw Error(`Stale report for shard ${r.shard}`)
    if (
      r.status ||
      r.leaks ||
      r.end <= r.start ||
      r.end - r.start + 1 < r.test + r.cleanup
    )
      throw Error(`Failed, leaking or mistimed shard ${r.shard}`)
    const root = Bun.XML.parse(r.junit, { compact: false })
    let total = 0
    let skips = 0
    for (const suite of elements(root)) {
      const file = suite.attributes.file
      if (suite.name !== 'testsuite' || !file || !remaining.delete(file))
        throw Error(`Duplicate or unexpected file ${file}`)
      const entries = cases(suite, file)
      const ignored = entries.filter((c) => elements(c).length).length
      if (
        !entries.length ||
        suite.attributes.tests !== String(entries.length) ||
        suite.attributes.skipped !== String(ignored)
      )
        throw Error(`Inconsistent counts for ${file}`)
      total += entries.length
      skips += ignored
    }
    if (
      root.name !== 'testsuites' ||
      root.attributes.failures !== '0' ||
      total <= skips ||
      root.attributes.tests !== String(total) ||
      root.attributes.skipped !== String(skips)
    )
      throw Error(`Invalid JUnit report for shard ${r.shard}`)
    tests += total
    skipped += skips
  }
  if (remaining.size)
    throw Error(`Missing offline files: ${[...remaining].join(', ')}`)
  if (wall >= 180000)
    throw Error(`Offline wall time ${wall} ms exceeds the strict <180s budget`)
  return { files: manifest.length, tests, skipped, wall }
}

if (import.meta.main) {
  const [action, dir, index] = process.argv.slice(2)
  if (!dir) throw Error('Expected offline report directory')
  const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_SHA } = process.env
  const sha = (await $`git rev-parse HEAD`.text()).trim()
  if (!GITHUB_RUN_ID || !GITHUB_RUN_ATTEMPT || sha !== GITHUB_SHA)
    throw Error('Missing run identity or wrong checkout')
  const roots = (await testArgs('all', [])).selected
  const pattern = new Bun.Glob(
    '**/*{.test,.spec,_test,_spec}.{ts,js,tsx,jsx,mjs,cjs,mts,cts}',
  )
  const manifest = (await $`git ls-files -z -- ${roots}`.text())
    .split('\0')
    .filter((f) => pattern.match(f))
    .sort()
  const timings = JSON.stringify({
    version: 1,
    files: Object.fromEntries(manifest.map((f) => [f, weight(f)])),
  })
  const run = `${GITHUB_RUN_ID}/${GITHUB_RUN_ATTEMPT}/${sha}/${Bun.SHA256.hash(timings, 'hex')}`
  if (action === 'prepare') {
    const shard = report.shape.shard.parse(Number(index))
    mkdirSync(dir)
    await Bun.write(join(dir, 'timings.json'), timings)
    await Bun.write(join(dir, 'identity.json'), JSON.stringify({ run, shard }))
  } else if (action === 'check') {
    // A failed invocation can exit before producing XML or cleanup metrics.
    const runs = await Promise.all(
      readdirSync(dir).map(async (name) => {
        const file = (key: string) => Bun.file(join(dir, name, key))
        const { start, end, status } = await file('wall.json').json()
        return { name, file, start, end, status }
      }),
    )
    if (runs.length === 4)
      console.log(`Offline wall time = ${elapsed(runs)} ms`)
    const reports = await Promise.all(
      runs.map(async ({ name, file, start, end, status }) => {
        const { run: source, shard } = await file('identity.json').json()
        if (
          name !== `offline-${GITHUB_RUN_ATTEMPT}-${shard}` ||
          (await file('timings.json').text()) !== timings
        )
          throw Error(`Unexpected artifact ${name}`)
        const { test, cleanup, leaks, junitHash } =
          await file('cleanup.json').json()
        return {
          run: source,
          shard,
          start,
          end,
          status,
          test,
          cleanup,
          leaks,
          junitHash,
          junit: await file('results.xml').text(),
        }
      }),
    )
    for (const r of reports)
      console.log(
        `Shard ${r.shard}: test=${r.test}ms cleanup=${r.cleanup}ms wall=${r.end - r.start}ms leaks=${r.leaks} exit=${r.status}`,
      )
    console.log('Full offline coverage', checkOffline(reports, run, manifest))
  } else throw Error(`Unknown offline command ${action}`)
}
