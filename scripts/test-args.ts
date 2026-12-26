import { componentTests } from './component-tests.ts'

const valueFlags = new Set([
  '--timeout',
  '--rerun-each',
  '--retry',
  '--seed',
  '--coverage-reporter',
  '--coverage-dir',
  '--reporter',
  '--reporter-outfile',
  '--max-concurrency',
  '--path-ignore-patterns',
  '--parallel-delay',
  '--shard',
  '--timings',
  '--preload',
  '--require',
  '--import',
  '-r',
  '--config',
  '-c',
  '--tsconfig-override',
])

async function defaults(scope: string) {
  if (scope === 'core' || scope === 'cli') return componentTests(scope)
  if (scope === 'live') return ['./test/live']
  if (scope === 'e2e') return ['./test/e2e']
  if (scope === 'desktop')
    return ['./test', '../../test/unit/desktop-drafts.test.ts']
  const unit = [
    ...new Bun.Glob('packages/*/test').scanSync({ onlyFiles: false }),
    './test/unit',
  ]
  if (scope === 'unit') return unit
  if (scope === 'all')
    return [...unit, './test/e2e', './scripts/eval', './apps/desktop/test']
  throw Error(`Unknown test scope: ${scope}`)
}

export async function testArgs(scope: string, args: string[]) {
  const files: string[] = []
  const flags: string[] = []
  let reportOutput: string | undefined
  let shard = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') continue
    if (arg === '--shard' || arg.startsWith('--shard=')) shard = true
    if (arg === '--reporter-outfile' || arg.startsWith('--reporter-outfile=')) {
      reportOutput = arg.includes('=')
        ? arg.slice(arg.indexOf('=') + 1)
        : args[i + 1]
      if (!reportOutput?.trim())
        throw Error('Expected a path after --reporter-outfile')
    }
    if (
      arg === '-t' ||
      arg === '--test-name-pattern' ||
      arg.startsWith('--test-name-pattern=')
    ) {
      const pattern = arg.includes('=')
        ? arg.slice(arg.indexOf('=') + 1)
        : args[++i]
      if (!pattern?.trim())
        throw Error('Expected a non-empty test name pattern after -t')
      flags.push('-t', pattern)
    } else if (
      valueFlags.has(arg) ||
      (['--parallel', '--bail'].includes(arg) &&
        /^\d+$/.test(args[i + 1] ?? ''))
    ) {
      const value = args[++i]
      if (!value?.trim() || value.startsWith('--'))
        throw Error(`Expected a value after ${arg}`)
      flags.push(arg, value)
    } else if (arg.startsWith('-')) flags.push(arg)
    else {
      if (!arg.trim()) throw Error('Expected a non-empty test path')
      files.push(arg)
    }
  }
  const selected = files.length ? files : await defaults(scope)
  const hasParallel = flags.some(
    (flag) => flag === '--parallel' || flag.startsWith('--parallel='),
  )
  const hasMaxConcurrency = flags.some(
    (flag) =>
      flag === '--max-concurrency' || flag.startsWith('--max-concurrency='),
  )
  if (scope === 'all' && !hasParallel)
    flags.push(shard ? '--isolate' : '--parallel=4')
  // Two concurrent workers leave 1 vCPU headroom for macOS WindowServer/Chromium
  // on 3-vCPU CI runners (matching ci-desktop.yml shard 1/3 and core/cli darwin CI)
  // while keeping worker-process isolation needed by in-process Bun.build plugins;
  // keep Linux CI and local runs at 4.
  if (scope === 'desktop' && !hasParallel)
    flags.push(
      shard
        ? '--isolate'
        : process.env.CI && process.platform === 'darwin'
          ? '--parallel=2'
          : '--parallel=4',
    )
  if (scope === 'core' || scope === 'cli') {
    flags.push('--isolate')
    if (!hasParallel && !shard && files.length !== 1)
      flags.push(
        process.env.CI && process.platform === 'darwin'
          ? '--parallel=2'
          : '--parallel=4',
      )
  }
  // Four workers can each start 20 concurrent CLI or daemon cases by default.
  // Keep parallel runs within a single Bun process's usual total of 20 cases.
  if (
    (scope === 'all' || scope === 'core' || scope === 'cli') &&
    !hasMaxConcurrency
  )
    flags.push('--max-concurrency=5')
  const explicit = shard || files.length > 0 || flags.includes('-t')
  return { selected, flags, explicit, reportOutput }
}
