import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { $ } from 'bun'
import { z } from 'zod'
import { testArgs } from './test-args.ts'

// Fallback Linux --isolate wall-time weights (ms) measured from CI Full Offline runs.
// CI Full Offline also caches real JUnit timings across main runs so shards auto-balance;
// FILE_WEIGHTS provides deterministic defaults on cold cache or newly added suites.
export const FILE_WEIGHTS: Readonly<Record<string, number>> = {
  'apps/desktop/test/renderer-herdr-and-mobile.test.ts': 45_000,
  'apps/desktop/test/workspace-inspector-ui.test.tsx': 78_000,
  'packages/vela/test/unit/daemon/installation.test.ts': 44_000,
  'test/e2e/update.test.ts': 35_500,
  'test/e2e/cli.test.ts': 34_500,
  'test/e2e/daemon.test.ts': 28_000,
  'apps/desktop/test/herdr-model-picker.test.ts': 24_500,
  'apps/desktop/test/terminal-xterm-ui.test.ts': 23_500,
  'test/unit/runner-recovery.test.ts': 21_000,
  'apps/desktop/test/herdr-resume-launch.test.ts': 18_000,
  'test/e2e/docker-environment.test.ts': 17_500,
  'apps/desktop/test/artifacts-enhancements-ui.test.ts': 17_500,
  'test/e2e/tui-program-status.test.ts': 15_500,
  'test/e2e/github-setup.test.ts': 15_000,
  'apps/desktop/test/herdr-ops-sleep.test.ts': 14_000,
  'apps/desktop/test/inspector-state-preservation.test.ts': 13_000,
  'test/e2e/tui.test.ts': 13_000,
  'apps/desktop/test/herdr-approval-ux-coyote.test.ts': 12_500,
  'apps/desktop/test/herdr-transcript-search.test.ts': 6_000,
  'apps/desktop/test/herdr-permission-tiers.test.ts': 6_000,
  'apps/desktop/test/herdr-lifecycle-ui.test.ts': 12_000,
  'apps/desktop/test/herdr-workflow-ui.test.ts': 10_000,
  'apps/desktop/test/herdr-worktree-ui.test.ts': 10_000,
  'apps/desktop/test/language-menu.test.tsx': 12_000,
  'apps/desktop/test/message-actions.test.tsx': 12_000,
  'apps/desktop/test/herdr/session-identity.test.ts': 11_000,
  'apps/desktop/test/ux-smoothness.test.ts': 11_000,
  'scripts/eval/graders.test.ts': 10_000,
  'apps/desktop/test/composer-ergonomics.test.ts': 10_000,
  'apps/desktop/test/artifacts-stage-ui.test.ts': 10_000,
  'apps/desktop/test/projects/runtime.test.ts': 10_000,
  'apps/desktop/test/herdr-gaps-e2e.test.ts': 9_500,
  'apps/desktop/test/artifacts-final-e2e.test.ts': 9_500,
  'apps/desktop/test/herdr-inspector-integration.test.ts': 9_500,
  'apps/desktop/test/herdr-clipboard-and-find.test.ts': 9_000,
  'apps/desktop/test/projects/projects-e2e.test.ts': 9_000,
  'apps/desktop/test/projects/projects-library-routines-e2e.test.ts': 9_000,
  'test/e2e/memory-dream.test.ts': 8_000,
  'apps/desktop/test/herdr-pi-approval-live.test.ts': 8_000,
  'apps/desktop/test/herdr-hold-park-live-hc.test.ts': 8_000,
  'apps/desktop/test/herdr-disconnected-hc-live.test.ts': 8_000,
  'apps/desktop/test/herdr-unreported-hc-live.test.ts': 8_000,
  'test/e2e/lark-approval-restart.test.ts': 7_500,
  'apps/desktop/test/artifacts-pan-zoom-ui.test.ts': 7_500,
  'test/e2e/tools.test.ts': 7_000,
  'apps/desktop/test/intelligent-ui-e2e.test.ts': 6_500,
  'apps/desktop/test/herdr-queue-ui.test.ts': 6_500,
  'test/e2e/hook-note-restart.test.ts': 6_000,
  'test/e2e/resume-prompt-restart.test.ts': 6_000,
  'test/e2e/images.test.ts': 5_500,
  'test/e2e/steer-restart.test.ts': 5_500,
  'apps/desktop/test/herdr-cmd-context.test.ts': 5_500,
  'apps/desktop/test/reading-diff-annotate-ui.test.tsx': 5_500,
  'apps/desktop/test/integrations-e2e.test.ts': 5_000,
  'apps/desktop/test/intelligent-ui-primitives.test.ts': 5_000,
  'test/unit/package-boundaries.test.ts': 4_500,
  'test/unit/workspaces.test.ts': 4_500,
}

// Keep heavy Electron, isolated-herdr, and Projects suites spread across
// 3-way Linux Desktop shards so no single shard stalls behind a heavy suite.
export const DESKTOP_WEIGHTS: Readonly<Record<string, number>> = {
  'test/workspace-inspector-ui.test.tsx': 78_000,
  'test/renderer-herdr-and-mobile.test.ts': 45_000,
  'test/herdr-model-picker.test.ts': 28_000,
  'test/terminal-xterm-ui.test.ts': 23_500,
  'test/herdr-resume-launch.test.ts': 18_000,
  'test/artifacts-enhancements-ui.test.ts': 17_500,
  'test/herdr-cmd-context.test.ts': 14_000,
  'test/herdr-ops-sleep.test.ts': 14_000,
  'test/inspector-state-preservation.test.ts': 13_000,
  'test/herdr-approval-ux-coyote.test.ts': 12_500,
  'test/herdr-lifecycle-ui.test.ts': 12_000,
  'test/herdr-workflow-ui.test.ts': 10_000,
  'test/herdr-worktree-ui.test.ts': 10_000,
  'test/herdr-transcript-search.test.ts': 6_000,
  'test/herdr-permission-tiers.test.ts': 6_000,
  'test/herdr/session-identity.test.ts': 11_000,
  'test/projects/runtime.test.ts': 10_000,
  'test/projects/projects-e2e.test.ts': 9_000,
  'test/projects/projects-library-routines-e2e.test.ts': 9_000,
}

export const DEFAULT_OFFLINE_SHARDS = 6

const TEST_FILE_PATTERN = new Bun.Glob(
  '**/*{.test,.spec,_test,_spec}.{ts,js,tsx,jsx,mjs,cjs,mts,cts}',
)

export interface JunitFileTiming {
  file: string
  ms: number
  tests: number
}

export function validateWeightManifest(
  weights: Readonly<Record<string, number>>,
  manifest: readonly string[],
  label = 'FILE_WEIGHTS',
): void {
  const valid = new Set(manifest)
  const stale = Object.keys(weights)
    .filter((file) => !valid.has(file))
    .sort()
  if (stale.length > 0) {
    throw Error(
      `${label} references ${stale.length} non-existent test file(s): ${stale.join(', ')}`,
    )
  }
}

export function extractJunitFileTimings(
  junits: readonly string[],
): JunitFileTiming[] {
  const totals = new Map<string, { ms: number; tests: number }>()
  for (const xml of junits) {
    const root = Bun.XML.parse(xml, { compact: false })
    if (root.name !== 'testsuites') {
      throw Error(`Expected <testsuites> root in JUnit XML, got <${root.name}>`)
    }
    for (const suite of elements(root)) {
      if (suite.name !== 'testsuite') continue
      const file = suite.attributes.file
      if (!file) continue
      const seconds = Number(suite.attributes.time ?? '0')
      const ms =
        Number.isFinite(seconds) && seconds >= 0
          ? Math.round(seconds * 1000)
          : 0
      const tests = Number(suite.attributes.tests ?? '0') || 0
      const prev = totals.get(file)
      if (prev) {
        prev.ms += ms
        prev.tests += tests
      } else {
        totals.set(file, { ms, tests })
      }
    }
  }
  return [...totals.entries()]
    .map(([file, stats]) => ({ file, ...stats }))
    .sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file))
}

function toDesktopWeightKey(file: string): string {
  return file.startsWith('apps/desktop/')
    ? file.slice('apps/desktop/'.length)
    : `../../${file}`
}

async function listTrackedTestFiles(
  roots: readonly string[],
): Promise<string[]> {
  return (await $`git ls-files -z -- ${roots}`.text())
    .split('\0')
    .filter((f) => TEST_FILE_PATTERN.match(f))
    .sort()
}

function fallbackWeight(file: string) {
  const known = FILE_WEIGHTS[file]
  if (known !== undefined) return known
  if (file.startsWith('test/e2e/')) return 1100
  if (file.startsWith('packages/vela/test/unit/s')) return 900
  if (file.startsWith('packages/vela/test/unit/')) return 500
  return 300
}

const cachedTimingsSchema = z.object({
  version: z.literal(1),
  files: z.record(z.string(), z.number().finite().positive()),
})

async function loadCachedWeights(
  cachePath?: string,
): Promise<Readonly<Record<string, number>>> {
  if (!cachePath || !existsSync(cachePath)) return {}
  try {
    const parsed = cachedTimingsSchema.parse(await Bun.file(cachePath).json())
    return parsed.files
  } catch (error) {
    console.warn(
      `[test-offline] Ignoring unreadable cached timings at ${cachePath}: ${String(error)}`,
    )
    return {}
  }
}

export function buildTimingsPayload(
  manifest: readonly string[],
  cachedWeights: Readonly<Record<string, number>> = {},
): string {
  return JSON.stringify({
    version: 1,
    files: Object.fromEntries(
      manifest.map((f) => [
        f,
        Math.max(100, Math.round(cachedWeights[f] ?? fallbackWeight(f))),
      ]),
    ),
  })
}

const count = z.int().nonnegative()
const report = z.object({
  run: z.string().min(1),
  shard: z.int().min(1).max(16),
  attempt: count.positive().default(1),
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
  expectedShards = DEFAULT_OFFLINE_SHARDS,
) {
  const reports = input.map((r) => report.parse(r))
  if (
    reports.length !== expectedShards ||
    new Set(reports.map((r) => r.shard)).size !== expectedShards ||
    reports.some((r) => r.shard > expectedShards)
  )
    throw Error(`Expected ${expectedShards} distinct offline shards`)
  const byAttempt = new Map<number, typeof reports>()
  for (const r of reports) {
    const group = byAttempt.get(r.attempt)
    if (group) group.push(r)
    else byAttempt.set(r.attempt, [r])
  }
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
  let wall = 0
  for (const [attempt, group] of byAttempt) {
    const attemptWall = elapsed(group)
    if (attemptWall >= 180000)
      throw Error(
        `Offline wall time ${attemptWall} ms (attempt ${attempt}) exceeds the strict <180s budget`,
      )
    wall = Math.max(wall, attemptWall)
  }
  return { files: manifest.length, tests, skipped, wall }
}

function parseShardCount(raw: string | undefined): number {
  const total = raw ? Number(raw) : DEFAULT_OFFLINE_SHARDS
  if (!Number.isInteger(total) || total < 1 || total > 16) {
    throw Error(`Invalid offline shard count: ${raw}`)
  }
  return total
}

if (import.meta.main) {
  const [action, ...rest] = process.argv.slice(2)
  if (action === 'check-weights') {
    const roots = (await testArgs('all', [])).selected
    const manifest = await listTrackedTestFiles(roots)
    validateWeightManifest(FILE_WEIGHTS, manifest, 'FILE_WEIGHTS')
    const desktopManifest = (
      await listTrackedTestFiles([
        'apps/desktop/test',
        'test/unit/desktop-drafts.test.ts',
      ])
    ).map(toDesktopWeightKey)
    validateWeightManifest(DESKTOP_WEIGHTS, desktopManifest, 'DESKTOP_WEIGHTS')
    console.log(
      `Weight manifests ok: FILE_WEIGHTS=${Object.keys(FILE_WEIGHTS).length}/${manifest.length}, DESKTOP_WEIGHTS=${Object.keys(DESKTOP_WEIGHTS).length}/${desktopManifest.length}`,
    )
    process.exit(0)
  }
  if (action === 'timings') {
    if (rest.length === 0) {
      throw Error(
        'Usage: bun scripts/test-offline.ts timings <junit.xml|dir> [...]',
      )
    }
    const xmlPaths: string[] = []
    for (const target of rest) {
      if (!existsSync(target)) throw Error(`Path does not exist: ${target}`)
      if (lstatSync(target).isDirectory()) {
        for (const found of new Bun.Glob('**/*.xml').scanSync({
          cwd: target,
          absolute: true,
        })) {
          xmlPaths.push(found)
        }
      } else {
        xmlPaths.push(target)
      }
    }
    if (xmlPaths.length === 0) {
      throw Error(`No JUnit XML files found in: ${rest.join(', ')}`)
    }
    const junits = await Promise.all(xmlPaths.map((p) => Bun.file(p).text()))
    const measured = extractJunitFileTimings(junits)
    const totalMs = measured.reduce((sum, entry) => sum + entry.ms, 0)
    console.log(
      JSON.stringify(
        { files: measured.length, totalMs, entries: measured },
        null,
        2,
      ),
    )
    process.exit(0)
  }
  const [dir, arg2, arg3, arg4] = rest
  if (!dir) throw Error('Expected offline report directory')
  if (action === 'prepare-desktop') {
    const desktopManifest = (
      await listTrackedTestFiles([
        'apps/desktop/test',
        'test/unit/desktop-drafts.test.ts',
      ])
    ).map(toDesktopWeightKey)
    validateWeightManifest(DESKTOP_WEIGHTS, desktopManifest, 'DESKTOP_WEIGHTS')
    const files = Object.fromEntries(
      desktopManifest.map((key) => [key, DESKTOP_WEIGHTS[key] ?? 500]),
    )
    await Bun.write(dir, JSON.stringify({ version: 1, files }))
    process.exit(0)
  }
  const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_SHA } = process.env
  const sha = (await $`git rev-parse HEAD`.text()).trim()
  if (!GITHUB_RUN_ID || !GITHUB_RUN_ATTEMPT || sha !== GITHUB_SHA)
    throw Error('Missing run identity or wrong checkout')
  const roots = (await testArgs('all', [])).selected
  const manifest = await listTrackedTestFiles(roots)
  validateWeightManifest(FILE_WEIGHTS, manifest, 'FILE_WEIGHTS')
  const attempt = count.positive().parse(Number(GITHUB_RUN_ATTEMPT))
  if (action === 'prepare') {
    const expectedShards = parseShardCount(arg3)
    const shard = report.shape.shard.parse(Number(arg2))
    if (shard > expectedShards)
      throw Error(`Shard ${shard} exceeds shard count ${expectedShards}`)
    const cachedWeights = await loadCachedWeights(arg4)
    const timings = buildTimingsPayload(manifest, cachedWeights)
    const run = `${GITHUB_RUN_ID}/${sha}/${Bun.SHA256.hash(timings, 'hex')}`
    mkdirSync(dir)
    await Bun.write(join(dir, 'timings.json'), timings)
    await Bun.write(
      join(dir, 'identity.json'),
      JSON.stringify({ run, shard, attempt }),
    )
  } else if (action === 'check') {
    const expectedShards = parseShardCount(arg2)
    const measuredOutPath = arg3
    // A failed invocation can exit before producing XML or cleanup metrics.
    const runs = await Promise.all(
      readdirSync(dir).map(async (name) => {
        const file = (key: string) => Bun.file(join(dir, name, key))
        const { start, end, status } = await file('wall.json').json()
        return { name, file, start, end, status }
      }),
    )
    let canonicalTimings: string | undefined
    const reports = await Promise.all(
      runs.map(async ({ name, file, start, end, status }) => {
        const {
          run: source,
          shard,
          attempt: shardAttempt = 1,
        } = await file('identity.json').json()
        const shardTimings = await file('timings.json').text()
        if (canonicalTimings === undefined) canonicalTimings = shardTimings
        if (
          name !== `offline-shard-${shard}` ||
          shardTimings !== canonicalTimings ||
          !Number.isInteger(shardAttempt) ||
          shardAttempt < 1 ||
          shardAttempt > attempt
        )
          throw Error(`Unexpected or mismatched timings artifact ${name}`)
        const { test, cleanup, leaks, junitHash } =
          await file('cleanup.json').json()
        return {
          run: source,
          shard,
          attempt: shardAttempt,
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
    if (canonicalTimings === undefined)
      throw Error('No offline shard artifacts found')
    const run = `${GITHUB_RUN_ID}/${sha}/${Bun.SHA256.hash(canonicalTimings, 'hex')}`
    for (const r of reports)
      console.log(
        `Shard ${r.shard} (attempt ${r.attempt}): test=${r.test}ms cleanup=${r.cleanup}ms wall=${r.end - r.start}ms leaks=${r.leaks} exit=${r.status}`,
      )
    console.log(
      'Full offline coverage',
      checkOffline(reports, run, manifest, expectedShards),
    )
    if (measuredOutPath) {
      const measured = extractJunitFileTimings(reports.map((r) => r.junit))
      const files = Object.fromEntries(
        measured.map((entry) => [entry.file, Math.max(100, entry.ms)]),
      )
      await Bun.write(measuredOutPath, JSON.stringify({ version: 1, files }))
    }
  } else throw Error(`Unknown offline command ${action}`)
}
