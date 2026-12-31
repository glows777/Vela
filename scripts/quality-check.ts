/**
 * Quality ratchet: checks that stop the codebase from getting more tangled than it is today.
 *
 * - knip reports no unused files, exports or dependencies;
 * - madge finds no circular dependencies, including type-only imports;
 * - no owned package, desktop TS/TSX, or mobile Swift source file (excluding Generated/) passes
 *   800 lines, except files already over it when the limit landed: each is pinned at its size that
 *   day and may only shrink, so a ceiling above its file must be lowered in the same change;
 * - per-source code duplication (jscpd token clones >=10 lines and >=50 tokens across TS/TSX and
 *   mobile Swift) plus cross-package `packages/vela/src` <-> `apps/desktop/src` duplication stay at
 *   or below their ceilings so large files are refactored rather than split into copy-pasted twins;
 * - relative links in the Markdown docs point at a file and, with a #fragment, at a heading.
 *
 * The ceilings are numbers in this file. Lowering one is a normal edit; raising one should be
 * visible in review. `bun run quality` runs this locally, CI runs it after lint.
 */

import { readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { $, Glob } from 'bun'
import { getJscpdReport, type JscpdDuplicate } from 'jscpd'
// @ts-expect-error madge ships no type definitions
import madge from 'madge'
import desktopConfig from '../apps/desktop/tsconfig.json'
import desktopMainConfig from '../apps/desktop/tsconfig.main.json'
import { checkBoundaries } from './check-boundaries.ts'
import { checkDocLinks } from './check-doc-links.ts'
import { checkDocsConsistency } from './check-docs-consistency.ts'
import { checkExecutionBoundaries } from './check-execution-boundaries.ts'
import { checkRepoHygiene } from './check-repo-hygiene.ts'
import { checkTestHygiene } from './check-test-hygiene.ts'
import { readWorkspaces } from './workspaces.ts'

const ROOT = resolve(import.meta.dir, '..')
const SOURCES = [
  join(ROOT, 'packages/vela/src'),
  join(ROOT, 'apps/desktop/src'),
]
const SWIFT_SOURCES = [join(ROOT, 'apps/mobile/Packages/VelaMobile/Sources')]
const SWIFT_GENERATED_RE = /(?:^|\/)Generated\/|\.generated\.swift$/
const LINE_LIMIT = 800

/** Zero since #131 removed the last cycle. */
const MAX_CYCLES = 0

/** Files that were already over the limit when the ratchet landed, pinned at their size that day. */
const LINE_CEILINGS = new Map<string, number>()

const DUPLICATION_MIN_LINES = 10
const DUPLICATION_MIN_TOKENS = 50
const DUPLICATION_IGNORE = [
  '**/*.txt',
  '**/*.generated.*',
  '**/catalog.generated.ts',
].join(',')
const SWIFT_DUPLICATION_IGNORE = [
  '**/Generated/**',
  '**/*.generated.swift',
].join(',')

/**
 * Per-source upper ceilings on jscpd token clones (>=10 lines, >=50 tokens across .ts/.tsx).
 * Stops dodging the 800-line file limit via copy-pasted twin files; ceilings only come down.
 */
const DUPLICATION_CEILINGS: Readonly<Record<string, number>> = {
  'packages/vela/src': 51,
  'apps/desktop/src': 38,
  'packages/vela/test': 108,
  'apps/desktop/test': 926,
}

/**
 * Per-source upper ceilings on Swift jscpd token clones (>=10 lines, >=50 tokens, excluding Generated/).
 * Ratcheted from the 2026-12-31 baseline; ceilings only come down.
 */
const SWIFT_DUPLICATION_CEILINGS: Readonly<Record<string, number>> = {
  'apps/mobile/Packages/VelaMobile/Sources': 74,
}

/**
 * Upper ceiling on cross-package TS/TSX jscpd token clones bridging `packages/vela/src` and
 * `apps/desktop/src` (lowered from 15 after deduplicating the 5 copied workspace primitives in #1416).
 */
const CROSS_PACKAGE_TS_CEILING = 1

interface CheckResult {
  ok: boolean
  summary: string
  details?: string[]
}

const failures: string[] = []
let checks = 0

function report({ ok, summary, details = [] }: CheckResult) {
  checks++
  console.log(`${ok ? '✓' : '✗'} ${summary}`)
  for (const line of details) console.log(`  ${line}`.trimEnd())
  if (!ok) failures.push(summary)
}

/** Lines in a source file, counted the way `wc -l` counts, plus a last line without a newline. */
function countLines(source: string): number {
  const newlines = source.split('\n').length - 1
  return source.endsWith('\n') ? newlines : newlines + 1
}

async function checkDeadCode(): Promise<CheckResult> {
  // --no-install: run the knip from the lockfile and never download one mid-check
  const knip = await $`bunx --no-install knip`.cwd(ROOT).quiet().nothrow()
  const output = `${knip.stdout.toString()}${knip.stderr.toString()}`.trim()
  if (knip.exitCode === 0) {
    return {
      ok: true,
      summary: 'knip: no unused files, exports or dependencies',
    }
  }
  return {
    ok: false,
    summary: 'knip: unused code found (the ratchet allows none)',
    details: [
      ...output.split('\n'),
      '',
      'Remove what knip lists. If the code is really reached from an entry knip cannot see, declare that',
      'entry in knip.json and say why in the PR; do not configure away a finding that is actually unused.',
    ],
  }
}

async function checkRuntimeDependencies(): Promise<CheckResult> {
  const result =
    await $`bunx --no-install knip --production --strict --workspace 'packages/*'`
      .cwd(ROOT)
      .quiet()
      .nothrow()
  const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim()
  return {
    ok: result.exitCode === 0,
    summary:
      'strict workspace runtime dependencies: ' +
      (result.exitCode === 0 ? 'ok' : 'failed'),
    details: result.exitCode === 0 ? [] : output.split('\n'),
  }
}

/**
 * Desktop production exports temporarily still reachable only from tests while
 * sibling PRs own those files (#1448, #1450). Shrinks strictly toward empty.
 */
const DESKTOP_DEAD_PRODUCTION_EXPORT_ALLOWLIST = new Set<string>([
  'apps/desktop/src/main/herdr/worktree-trust-toml.ts:applyManagedTrustArgv',
  'apps/desktop/src/main/projects/socket-lock.ts:inspectProjectsControllerLock',
])

/** Desktop exports used by root `scripts/` (outside `--workspace apps/desktop`). */
const DESKTOP_ROOT_SCRIPT_EXPORTS = new Set<string>([
  'apps/desktop/src/shared/protocol/methods.ts:isBridgeExposed',
])

const TEST_ONLY_HOOK_EXPORT_RE = /ForTest$|^reset[A-Z]|^clear[A-Z].*Cache/
const VALUE_EXPORT_DECL_RE =
  /^export\s+(?:async\s+)?(?:function|const|let|var|class|enum)\b/

async function checkDesktopProductionSurface(): Promise<CheckResult> {
  const result =
    await $`bunx --no-install knip --production --workspace apps/desktop --include files,exports --reporter json`
      .cwd(ROOT)
      .quiet()
      .nothrow()
  const raw = result.stdout.toString().trim()
  if (!raw) {
    return {
      ok: false,
      summary: 'desktop production surface: knip produced no JSON output',
      details: result.stderr.toString().trim().split('\n'),
    }
  }
  const parsed = JSON.parse(raw) as {
    files?: string[]
    issues?: Array<{
      file: string
      exports?: Array<{ name: string; line: number }>
    }>
  }
  const unusedFiles = parsed.files ?? []
  const deadExports: string[] = []
  const seenAllowlisted = new Set<string>()
  for (const issue of parsed.issues ?? []) {
    const file = issue.file.replaceAll('\\', '/')
    if (!file.startsWith('apps/desktop/src/')) continue
    const content = readFileSync(resolve(ROOT, file), 'utf8')
    const lines = content.split('\n')
    for (const exp of issue.exports ?? []) {
      const name = exp.name
      if (TEST_ONLY_HOOK_EXPORT_RE.test(name)) continue
      const lineText = (lines[exp.line - 1] ?? '').trim()
      if (!VALUE_EXPORT_DECL_RE.test(lineText)) continue
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const selfMatches = content.match(new RegExp(`\\b${escaped}\\b`, 'g'))
      if ((selfMatches?.length ?? 0) > 1) continue
      const key = `${file}:${name}`
      if (DESKTOP_ROOT_SCRIPT_EXPORTS.has(key)) continue
      if (DESKTOP_DEAD_PRODUCTION_EXPORT_ALLOWLIST.has(key)) {
        seenAllowlisted.add(key)
        continue
      }
      deadExports.push(`${file}:${exp.line} ${name}`)
    }
  }
  const staleAllowlist = [...DESKTOP_DEAD_PRODUCTION_EXPORT_ALLOWLIST].filter(
    (entry) => !seenAllowlisted.has(entry),
  )
  const details: string[] = []
  if (unusedFiles.length > 0) {
    details.push(
      'Unused production files:',
      ...unusedFiles.map((f) => `  ${f}`),
    )
  }
  if (deadExports.length > 0) {
    details.push(
      'Test-masked dead production exports (0 production callers, 0 self refs):',
      ...deadExports.sort().map((d) => `  ${d}`),
      'Delete dead code or rename genuine test-only hooks with a *ForTest / reset* / clear*Cache name.',
    )
  }
  if (staleAllowlist.length > 0) {
    details.push(
      'Remove resolved entries from DESKTOP_DEAD_PRODUCTION_EXPORT_ALLOWLIST in scripts/quality-check.ts:',
      ...staleAllowlist.sort().map((s) => `  ${s}`),
    )
  }
  const ok =
    unusedFiles.length === 0 &&
    deadExports.length === 0 &&
    staleAllowlist.length === 0
  return {
    ok,
    summary: ok
      ? `desktop production surface: ok (${seenAllowlisted.size} sibling-held allowlisted)`
      : `desktop production surface: ${unusedFiles.length} unused file(s), ${deadExports.length} dead export(s), ${staleAllowlist.length} stale allowlist`,
    details,
  }
}

async function checkCycles(): Promise<CheckResult> {
  const paths: Record<string, string[]> = {}
  for (const [alias, targets] of Object.entries(
    desktopConfig.compilerOptions.paths,
  ))
    paths[alias] = targets.map((target) =>
      relative(ROOT, resolve(ROOT, 'apps/desktop', target)),
    )
  for (const [alias, targets] of Object.entries(
    desktopMainConfig.compilerOptions.paths,
  ))
    paths[alias] = targets.map((target) =>
      relative(
        ROOT,
        resolve(
          ROOT,
          'apps/desktop',
          target.replace('/dist/', '/src/').replace(/\.d\.ts$/, '.ts'),
        ),
      ),
    )
  for (const pkg of await readWorkspaces(ROOT))
    for (const [subpath, entry] of Object.entries(
      pkg.manifest.exports as Record<string, { import: string }>,
    ))
      paths[pkg.name + (subpath === '.' ? '' : subpath.slice(1))] = [
        relative(
          ROOT,
          resolve(
            pkg.dir,
            entry.import.replace('./dist/', 'src/').replace(/\.js$/, '.ts'),
          ),
        ),
      ]
  const graph = await madge(SOURCES, {
    baseDir: ROOT,
    fileExtensions: ['ts', 'tsx'],
    tsConfig: { compilerOptions: { baseUrl: ROOT, paths } },
    detectiveOptions: {
      ts: { skipTypeImports: false },
      tsx: { skipTypeImports: false },
    },
  })
  const cycles: string[][] = graph.circular()
  if (cycles.length <= MAX_CYCLES) {
    return {
      ok: true,
      summary: `circular dependencies: ${cycles.length}, ceiling ${MAX_CYCLES}`,
    }
  }
  return {
    ok: false,
    summary: `circular dependencies: ${cycles.length}, ceiling ${MAX_CYCLES}`,
    details: [
      ...cycles.map((cycle) => {
        const path = cycle.map((file) => relative(ROOT, resolve(ROOT, file)))
        return [...path, path[0]].join(' → ')
      }),
      '',
      'These modules now depend on each other, so a change in one reaches the other and neither can be',
      'reasoned about, tested or deleted on its own.',
      'Move the shared code into a module both import, or pass the value in (#131 removed the last cycle).',
    ],
  }
}

async function checkFileSizes(): Promise<CheckResult> {
  const grown: string[] = []
  const shrunk: string[] = []
  const untracked: string[] = []
  let largest: { path: string; lines: number; ceiling: number } | undefined
  let files = 0
  let swiftFiles = 0

  const inspectFile = async (absPath: string) => {
    const path = relative(ROOT, absPath).replaceAll('\\', '/')
    files++
    const lines = countLines(await Bun.file(absPath).text())
    const ceiling = LINE_CEILINGS.get(path)
    if (ceiling === undefined) {
      if (lines > LINE_LIMIT)
        untracked.push(
          `${path}: ${lines} lines, over the ${LINE_LIMIT}-line limit`,
        )
      return
    }
    if (lines > ceiling)
      grown.push(
        `${path}: ${lines} lines, ${lines - ceiling} over its ceiling of ${ceiling}`,
      )
    else if (lines < ceiling)
      shrunk.push(
        `${path}: ${lines} lines, ${ceiling - lines} under its ceiling of ${ceiling}; lower the ceiling to ${lines}`,
      )
    if (!largest || lines > largest.lines) largest = { path, lines, ceiling }
  }

  for (const source of SOURCES)
    for await (const file of new Glob('**/*.{ts,tsx}').scan(source)) {
      await inspectFile(join(source, file))
    }

  for (const source of SWIFT_SOURCES)
    for await (const file of new Glob('**/*.swift').scan(source)) {
      const normalized = file.replaceAll('\\', '/')
      if (SWIFT_GENERATED_RE.test(normalized)) continue
      swiftFiles++
      await inspectFile(join(source, file))
    }

  if (swiftFiles === 0) {
    untracked.push(
      'apps/mobile/Packages/VelaMobile/Sources: matched 0 Swift files; check SWIFT_SOURCES path',
    )
  }

  const outside = [...grown, ...shrunk, ...untracked].sort()
  if (outside.length === 0) {
    const closest = largest
      ? `, largest ${largest.path} at ${largest.lines}/${largest.ceiling}`
      : ''
    return {
      ok: true,
      summary: `file size: ${files} files within limits${closest}`,
    }
  }

  const details = [...outside, '']
  if (grown.length > 0) {
    details.push(
      'Split the file and lower its ceiling in scripts/quality-check.ts; ceilings only come down.',
    )
  }
  if (shrunk.length > 0) {
    details.push(
      'Lower each ceiling in scripts/quality-check.ts to the size shown; ceilings only come down.',
    )
  }
  if (untracked.length > 0) {
    details.push(
      `Split files before they reach ${LINE_LIMIT} lines; the allowlist only holds files that were already over it.`,
    )
  }
  return {
    ok: false,
    summary: `file size: ${outside.length} file(s) outside their limits`,
    details,
  }
}

function formatClonePair(clone: JscpdDuplicate): string {
  const firstPath = relative(
    ROOT,
    resolve(ROOT, clone.firstFile.name),
  ).replaceAll('\\', '/')
  const secondPath = relative(
    ROOT,
    resolve(ROOT, clone.secondFile.name),
  ).replaceAll('\\', '/')
  const first = `${firstPath}:${clone.firstFile.start}-${clone.firstFile.end}`
  const second = `${secondPath}:${clone.secondFile.start}-${clone.secondFile.end}`
  const [left, right] = first <= second ? [first, second] : [second, first]
  return `${left} ↔ ${right} (${clone.lines} lines, ${clone.tokens} tokens)`
}

async function checkDuplication(): Promise<CheckResult> {
  await Promise.resolve()

  const counts: string[] = []
  const errors: string[] = []
  const reminders: string[] = []

  for (const sourceAbs of SOURCES) {
    const relSource = relative(ROOT, sourceAbs).replaceAll('\\', '/')
    if (!Object.hasOwn(DUPLICATION_CEILINGS, relSource)) {
      errors.push(
        `${relSource}: missing entry in DUPLICATION_CEILINGS in scripts/quality-check.ts; every SOURCES directory must be tracked`,
      )
    }
  }

  for (const sourceAbs of SWIFT_SOURCES) {
    const relSource = relative(ROOT, sourceAbs).replaceAll('\\', '/')
    if (!Object.hasOwn(SWIFT_DUPLICATION_CEILINGS, relSource)) {
      errors.push(
        `${relSource}: missing entry in SWIFT_DUPLICATION_CEILINGS in scripts/quality-check.ts; every SWIFT_SOURCES directory must be tracked`,
      )
    }
  }

  for (const [source, ceiling] of Object.entries(DUPLICATION_CEILINGS)) {
    const report = getJscpdReport(
      [
        '--absolute',
        '--mode',
        'mild',
        '--min-lines',
        String(DUPLICATION_MIN_LINES),
        '--min-tokens',
        String(DUPLICATION_MIN_TOKENS),
        '--format',
        'typescript,tsx',
        '--pattern',
        '**/*.{ts,tsx}',
        '--ignore',
        DUPLICATION_IGNORE,
        source,
      ],
      { cwd: ROOT },
    )

    const total = report.statistics.total
    const clones = report.duplicates.length
    counts.push(`${source} ${clones}/${ceiling}`)

    if (total.sources === 0) {
      errors.push(
        `${source}: jscpd analyzed 0 files; check source path and filter patterns`,
      )
      continue
    }

    if (clones > ceiling) {
      if (errors.length > 0) errors.push('')
      errors.push(
        `${source}: ${clones} clone(s), ${clones - ceiling} over its ceiling of ${ceiling} (${total.duplicatedLines} duplicated lines, ${total.percentage.toFixed(2)}%)`,
      )
      const pairs = report.duplicates.map(formatClonePair).sort()
      for (const pair of pairs) errors.push(`  ${pair}`)
    } else if (clones < ceiling) {
      reminders.push(
        `${source}: ${clones} clone(s), ${ceiling - clones} under its ceiling of ${ceiling}; lower DUPLICATION_CEILINGS in scripts/quality-check.ts to ${clones}`,
      )
    }
  }

  for (const [source, ceiling] of Object.entries(SWIFT_DUPLICATION_CEILINGS)) {
    const report = getJscpdReport(
      [
        '--absolute',
        '--mode',
        'mild',
        '--min-lines',
        String(DUPLICATION_MIN_LINES),
        '--min-tokens',
        String(DUPLICATION_MIN_TOKENS),
        '--format',
        'swift',
        '--pattern',
        '**/*.swift',
        '--ignore',
        SWIFT_DUPLICATION_IGNORE,
        source,
      ],
      { cwd: ROOT },
    )

    const total = report.statistics.total
    const clones = report.duplicates.length
    counts.push(`mobile-swift ${clones}/${ceiling}`)

    if (total.sources === 0) {
      errors.push(
        `${source}: jscpd analyzed 0 Swift files; check source path and filter patterns`,
      )
      continue
    }

    if (clones > ceiling) {
      if (errors.length > 0) errors.push('')
      errors.push(
        `${source}: ${clones} Swift clone(s), ${clones - ceiling} over its ceiling of ${ceiling} (${total.duplicatedLines} duplicated lines, ${total.percentage.toFixed(2)}%)`,
      )
      const pairs = report.duplicates.map(formatClonePair).sort()
      for (const pair of pairs) errors.push(`  ${pair}`)
    } else if (clones < ceiling) {
      reminders.push(
        `${source}: ${clones} Swift clone(s), ${ceiling - clones} under its ceiling of ${ceiling}; lower SWIFT_DUPLICATION_CEILINGS in scripts/quality-check.ts to ${clones}`,
      )
    }
  }

  const crossReport = getJscpdReport(
    [
      '--absolute',
      '--mode',
      'mild',
      '--min-lines',
      String(DUPLICATION_MIN_LINES),
      '--min-tokens',
      String(DUPLICATION_MIN_TOKENS),
      '--format',
      'typescript,tsx',
      '--pattern',
      '**/*.{ts,tsx}',
      '--ignore',
      DUPLICATION_IGNORE,
      'packages/vela/src',
      'apps/desktop/src',
    ],
    { cwd: ROOT },
  )
  const crossClones = crossReport.duplicates.filter((clone) => {
    const firstPath = relative(
      ROOT,
      resolve(ROOT, clone.firstFile.name),
    ).replaceAll('\\', '/')
    const secondPath = relative(
      ROOT,
      resolve(ROOT, clone.secondFile.name),
    ).replaceAll('\\', '/')
    return (
      firstPath.startsWith('packages/vela/src/') !==
      secondPath.startsWith('packages/vela/src/')
    )
  })
  counts.push(`cross-pkg-ts ${crossClones.length}/${CROSS_PACKAGE_TS_CEILING}`)
  if (crossReport.statistics.total.sources === 0) {
    errors.push(
      'cross-package TS: jscpd analyzed 0 files; check packages/vela/src and apps/desktop/src paths',
    )
  } else if (crossClones.length > CROSS_PACKAGE_TS_CEILING) {
    if (errors.length > 0) errors.push('')
    errors.push(
      `cross-package (packages/vela/src ↔ apps/desktop/src): ${crossClones.length} clone(s), ${crossClones.length - CROSS_PACKAGE_TS_CEILING} over its ceiling of ${CROSS_PACKAGE_TS_CEILING}`,
    )
    const pairs = crossClones.map(formatClonePair).sort()
    for (const pair of pairs) errors.push(`  ${pair}`)
  } else if (crossClones.length < CROSS_PACKAGE_TS_CEILING) {
    reminders.push(
      `cross-package (packages/vela/src ↔ apps/desktop/src): ${crossClones.length} clone(s), ${CROSS_PACKAGE_TS_CEILING - crossClones.length} under its ceiling of ${CROSS_PACKAGE_TS_CEILING}; lower CROSS_PACKAGE_TS_CEILING in scripts/quality-check.ts to ${crossClones.length}`,
    )
  }

  const summaryCounts = counts.join(', ')
  if (errors.length === 0) {
    return {
      ok: true,
      summary: `code duplication: ${summaryCounts}`,
      details: reminders,
    }
  }

  return {
    ok: false,
    summary: `code duplication: ${summaryCounts}`,
    details: [
      ...errors,
      '',
      'Extract shared primitives or helpers instead of copy-pasting twin code; DUPLICATION_CEILINGS in scripts/quality-check.ts only come down.',
    ],
  }
}

const started = performance.now()
const [
  deadCode,
  runtimeDeps,
  desktopProdFiles,
  cycles,
  fileSizes,
  duplication,
  boundaries,
  execution,
  links,
  docs,
  hygiene,
  testHygiene,
] = await Promise.all([
  checkDeadCode(),
  checkRuntimeDependencies(),
  checkDesktopProductionSurface(),
  checkCycles(),
  checkFileSizes(),
  checkDuplication(),
  checkBoundaries(ROOT),
  checkExecutionBoundaries(ROOT),
  checkDocLinks(ROOT),
  checkDocsConsistency(ROOT),
  checkRepoHygiene(ROOT),
  checkTestHygiene(ROOT),
])
report(deadCode)
report(runtimeDeps)
report(desktopProdFiles)
report(cycles)
report(fileSizes)
report(duplication)
report({
  ok: boundaries.length === 0,
  summary: `package boundaries: ${boundaries.length === 0 ? 'ok' : 'failed'}`,
  details: boundaries,
})
report({
  ok: execution.length === 0,
  summary: `execution boundaries: ${execution.length === 0 ? 'ok' : 'failed'}`,
  details: execution,
})
report({
  ok: links.length === 0,
  summary: `doc links: ${links.length === 0 ? 'ok' : `${links.length} broken`}`,
  details: links,
})
report({
  ok: docs.length === 0,
  summary: `docs consistency: ${docs.length === 0 ? 'ok' : `${docs.length} mismatch(es)`}`,
  details: docs,
})
report({
  ok: hygiene.length === 0,
  summary: `repo hygiene: ${hygiene.length === 0 ? 'ok' : `${hygiene.length} issue(s)`}`,
  details: hygiene,
})
report({
  ok: testHygiene.length === 0,
  summary: `test hygiene: ${testHygiene.length === 0 ? 'ok' : `${testHygiene.length} issue(s)`}`,
  details: testHygiene,
})
const elapsed = ((performance.now() - started) / 1000).toFixed(1)

if (failures.length > 0) {
  console.error(
    `\nquality: ${failures.length} of ${checks} checks failed in ${elapsed}s`,
  )
  process.exit(1)
}
console.log(`\nquality: all ${checks} checks passed in ${elapsed}s`)
