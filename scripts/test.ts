import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createRun,
  finishRun,
  isolatedEnv,
} from '../test/support/managed-run.ts'
import { recoverRuns, registerRun } from '../test/support/run-registry.ts'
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
await recoverRuns()
const run = createRun()
const registration = registerRun(run)
const { root, runId } = run
console.error(`[vela-test] root=${root} runId=${runId}`)
const start = performance.now()
let interrupted = 0
let worker: Bun.Subprocess | undefined
let workerPid: number | undefined
let testEnd: number | undefined
let escalation: ReturnType<typeof setTimeout> | undefined
function interrupt(code: number) {
  if (interrupted) return
  interrupted = code
  if (!worker || worker.exitCode !== null) return
  worker.kill('SIGTERM')
  escalation = setTimeout(() => {
    if (worker && worker.exitCode === null) worker.kill('SIGKILL')
  }, 1500)
}
process.on('SIGINT', () => interrupt(130))
process.on('SIGTERM', () => interrupt(143))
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
  env.VELA_TEST_PARENT = String(process.pid)
  env.NODE_DISABLE_COMPILE_CACHE = '1'
  const report = join(root, 'results.xml')
  const explicit = files.length > 0 || flags.includes('-t')
  if (explicit) flags.push('--reporter=junit', `--reporter-outfile=${report}`)
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      'test',
      `--preload=${fileURLToPath(import.meta.resolve('../test/support/worker.ts'))}`,
      ...flags,
      ...selected,
    ],
    {
      env,
      detached: process.platform !== 'win32',
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )
  worker = child
  workerPid = child.pid
  try {
    registration.started(child.pid)
  } catch (error) {
    child.kill('SIGKILL')
    await child.exited
    throw error
  }
  const code = await child.exited
  testEnd = performance.now()
  clearTimeout(escalation)
  worker = undefined
  if (process.platform !== 'win32') {
    // The detached child led a new process group. Only act on that live
    // group's remaining members immediately after reaping our own child.
    try {
      process.kill(-child.pid, 0)
      process.exitCode = 1
      console.error(
        `[vela-test] leaked worker descendants in group ${child.pid}`,
      )
      process.kill(-child.pid, 'SIGTERM')
      const until = Date.now() + 1000
      while (Date.now() < until) {
        await Bun.sleep(25)
        process.kill(-child.pid, 0)
      }
      process.kill(-child.pid, 'SIGKILL')
      const deadline = Date.now() + 1000
      while (Date.now() < deadline) {
        await Bun.sleep(25)
        process.kill(-child.pid, 0)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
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
  process.exitCode =
    interrupted || (child.signalCode ? 1 : code) || process.exitCode || 0
} finally {
  const end = testEnd ?? performance.now()
  const leaks = await finishRun(run, console.error, workerPid)
  if (!existsSync(root)) registration.complete()
  if (interrupted) process.exitCode = interrupted
  else if (leaks && !process.exitCode) process.exitCode = 1
  console.error(
    `[vela-test] test=${Math.round(end - start)}ms cleanup=${Math.round(performance.now() - end)}ms leaks=${leaks}`,
  )
}
