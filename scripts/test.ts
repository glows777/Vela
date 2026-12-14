import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createRun,
  finishRun,
  isolatedEnv,
} from '../test/support/managed-run.ts'
import { componentTests } from './component-tests.ts'

async function defaults(scope: string) {
  if (scope === 'core' || scope === 'cli') return componentTests(scope)
  if (scope === 'live') return ['test/live']
  if (scope === 'e2e') return ['test/e2e']
  const unit = [
    ...new Bun.Glob('packages/*/test').scanSync({ onlyFiles: false }),
    'test/unit',
  ]
  if (scope === 'unit') return unit
  if (scope === 'all') return [...unit, 'test/e2e', 'scripts/eval']
  throw Error(`Unknown test scope: ${scope}`)
}

const [scope, ...args] = process.argv.slice(2)
const files: string[] = []
const flags: string[] = []
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!
  if (arg === '--') continue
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
  } else if (arg.startsWith('-')) flags.push(arg)
  else {
    if (!arg.trim()) throw Error('Expected a non-empty test path')
    files.push(arg)
  }
}
const selected = files.length ? files : await defaults(scope!)
if (scope === 'all') flags.push('--parallel=4')
if (scope === 'core' || scope === 'cli') flags.push('--isolate')
const run = createRun()
const { root, runId } = run
console.error(`[vela-test] root=${root} runId=${runId}`)
const start = performance.now()
try {
  const home = join(root, 'home')
  const agentDir = join(root, 'agent')
  mkdirSync(home)
  mkdirSync(agentDir)
  const env: NodeJS.ProcessEnv = isolatedEnv(root, runId, home, agentDir)
  for (const key of [
    'CI',
    'LANG',
    'LC_ALL',
    'TERM',
    'NO_COLOR',
    'FORCE_COLOR',
    'VELA_TEST_CODEX',
    'VELA_TEST_DOCKER_IMAGE',
    'VELA_TEST_DOCKER_VOLUME_IMAGE',
  ])
    if (process.env[key] !== undefined) env[key] = process.env[key]
  if (scope === 'live') {
    env.VELA_LIVE = '1'
    for (const key of [
      'OPENAI_API_KEY',
      'OPENAI_API_BASE_URL',
      'OPENAI_API_MODEL_NAME',
      'VELA_LARK_HOST_LIVE',
      'VELA_LARK_TEST_CHAT_ID',
      'LARK_APP_ID',
      'LARK_APP_SECRET',
    ])
      if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  const report = join(root, 'results.xml')
  const explicit = files.length > 0 || flags.includes('-t')
  if (explicit) flags.push('--reporter=junit', `--reporter-outfile=${report}`)
  const child = Bun.spawn(
    [process.execPath, '--no-env-file', 'test', ...flags, ...selected],
    {
      env,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )
  const code = await child.exited
  if (code === 0 && explicit) {
    // Bun exits successfully without emitting JUnit for a file with no tests.
    const suite = existsSync(report)
      ? readFileSync(report, 'utf8').match(/<testsuites\b[^>]*>/)?.[0]
      : undefined
    const count = Number(suite?.match(/\btests="(\d+)"/)?.[1])
    const skipped = Number(suite?.match(/\bskipped="(\d+)"/)?.[1])
    if (!(count > skipped))
      throw Error(`No runnable tests matched ${args.join(' ')}`)
  }
  process.exitCode = code
} finally {
  const end = performance.now()
  const leaks = await finishRun(run)
  if (leaks && !process.exitCode) process.exitCode = 1
  console.error(
    `[vela-test] test=${Math.round(end - start)}ms cleanup=${Math.round(performance.now() - end)}ms leaks=${leaks}`,
  )
}
