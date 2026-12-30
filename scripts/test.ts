import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  builtCheckout,
  checkoutBuild,
} from '../packages/vela/src/shared/environment.ts'
import {
  createRun,
  finishRun,
  isolatedEnv,
} from '../test/support/managed-run.ts'
import { recoverRuns, registerRun } from '../test/support/run-registry.ts'
import { scripts } from './managed-script.ts'
import { testArgs } from './test-args.ts'

const [scope = 'all', ...args] = process.argv.slice(2)
const repo = resolve(import.meta.dir, '..')

function electronInstallScript(repoRoot: string): string | undefined {
  if (process.env.ELECTRON_OVERRIDE_DIST_PATH) return undefined
  const desktopRequire = createRequire(
    join(repoRoot, 'apps/desktop/package.json'),
  )
  let electronDir: string
  try {
    electronDir = dirname(desktopRequire.resolve('electron/package.json'))
  } catch {
    return undefined
  }
  const pathFile = join(electronDir, 'path.txt')
  if (existsSync(pathFile)) {
    const executable = readFileSync(pathFile, 'utf8').trim()
    if (executable && existsSync(join(electronDir, 'dist', executable)))
      return undefined
  }
  const installScript = join(electronDir, 'install.js')
  return existsSync(installScript) ? installScript : undefined
}
const script = Object.hasOwn(scripts, scope)
  ? scripts[scope as keyof typeof scripts]
  : undefined
const tests = script ? undefined : await testArgs(scope, args)
const desktop =
  scope === 'verify' ||
  scope === 'quit' ||
  scope === 'desktop' ||
  tests?.selected.some((file) =>
    resolve(file).startsWith(join(repo, 'apps/desktop/test')),
  )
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
let junitHash: string | undefined
let escalation: ReturnType<typeof setTimeout> | undefined
function interrupt(code: number) {
  if (interrupted) return
  interrupted = code
  if (!worker || worker.exitCode !== null) return
  worker.kill('SIGTERM')
  escalation = setTimeout(
    () => {
      if (worker && worker.exitCode === null) worker.kill('SIGKILL')
    },
    desktop ? 12_000 : 1500,
  )
}
process.on('SIGINT', () => interrupt(130))
process.on('SIGTERM', () => interrupt(143))
try {
  const home = join(root, 'home')
  const agentDir = join(root, 'agent')
  mkdirSync(home)
  mkdirSync(agentDir)
  const env: NodeJS.ProcessEnv = isolatedEnv(root, runId, home, agentDir)
  function inherit(...keys: string[]) {
    for (const key of keys)
      if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  inherit(
    'CI',
    'TERM',
    'NO_COLOR',
    'FORCE_COLOR',
    'VELA_TEST_CODEX',
    'VELA_TEST_CLAUDE',
    'VELA_TEST_PI',
    'VELA_TEST_REQUESTS',
    'VELA_TEST_DOCKER_IMAGE',
    'VELA_TEST_DOCKER_VOLUME_IMAGE',
  )
  // Force POSIX C locale so git and CLI subprocesses emit deterministic English messages across hosts.
  env.LC_ALL = 'C'
  if (scope === 'live') {
    if (process.env.VELA_LIVE === '1' || process.env.VELA_LIVE_TESTS === '1')
      inherit(
        'VELA_LIVE',
        'VELA_LIVE_TESTS',
        'OPENAI_API_KEY',
        'OPENAI_API_BASE_URL',
        'OPENAI_API_MODEL_NAME',
      )
    if (process.env.VELA_LARK_HOST_LIVE === '1')
      inherit(
        'VELA_LARK_HOST_LIVE',
        'VELA_LARK_TEST_CHAT_ID',
        'LARK_APP_ID',
        'LARK_APP_SECRET',
      )
  }
  if (
    scope === 'eval' &&
    args.includes('--max-cost-usd') &&
    !args.includes('--help')
  )
    inherit(
      'OPENAI_KEY',
      'VELA_EVAL_TODO',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
      'no_proxy',
    )
  if (scope === 'journeys') {
    inherit('VELA_EVIDENCE_ROOT')
    env.VELA_EVIDENCE_ROOT ??= join(root, 'evidence')
  }
  if (desktop) {
    inherit(
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'XAUTHORITY',
      'ELECTRON_OVERRIDE_DIST_PATH',
      'VELA_TEST_RENDERER_DIR',
    )
    env.VELA_TEST_RENDERER_DIR ??= join(root, 'renderer-bundle')
  }
  if (scope === 'verify' || scope === 'quit') {
    inherit(
      'GITHUB_ACTIONS',
      'VELA_DESKTOP_CI_NO_SANDBOX',
      'VELA_DESKTOP_EVIDENCE',
      'VELA_DESKTOP_RELEASE',
      'VELA_DESKTOP_VERIFY_BAD_CONFIG',
      'VELA_DESKTOP_VERIFY_DISABLED',
      'VELA_DESKTOP_VERIFY_STALE_MODEL',
      'VELA_DESKTOP_VERIFY_BROKEN_AUTH',
      'VELA_DESKTOP_VERIFY_BRANCHING',
      'VELA_DESKTOP_VERIFY_MESSAGE_SEARCH',
      'VELA_DESKTOP_VERIFY_LARK_DISCOVERY',
      'VELA_DESKTOP_VERIFY_DISCOVERY_TIMEOUT',
    )
    env.VELA_DESKTOP_EVIDENCE ??= join(root, 'evidence')
    mkdirSync(env.VELA_DESKTOP_EVIDENCE, { recursive: true })
  }
  env.VELA_TEST_PARENT = String(process.pid)
  env.NODE_DISABLE_COMPILE_CACHE = '1'
  const report = join(root, 'results.xml')
  if (tests?.explicit)
    tests.flags.push('--reporter=junit', `--reporter-outfile=${report}`)
  const commands: Array<{ argv: string[]; env?: NodeJS.ProcessEnv }> = []
  if (desktop) {
    // Desktop resolves the SDK through its built exports. A fresh checkout
    // also needs the Docker asset for the daemon bundle test.
    const distReady =
      existsSync(join(repo, 'packages/vela/dist/index.js')) &&
      existsSync(join(repo, 'packages/vela/dist/docker/guest.cjs')) &&
      builtCheckout(repo).revision === checkoutBuild(repo).revision
    if (!distReady)
      commands.push({
        argv: [
          process.execPath,
          '--no-env-file',
          join(repo, 'scripts/build.ts'),
        ],
      })
    // Warm the Electron binary once before parallel test workers start;
    // otherwise concurrent workers race `electron/install.js` inside isolated
    // TMPDIRs, missing the host cache and leaking `electron-download-*` dirs.
    const installElectron = electronInstallScript(repo)
    if (installElectron) {
      console.error('[vela-test] warming electron binary')
      commands.push({
        argv: [process.execPath, '--no-env-file', installElectron],
        env: process.env,
      })
    }
    if (scope === 'desktop' && process.env.VELA_TEST_SKIP_STATIC !== '1')
      commands.push({ argv: [process.execPath, 'run', 'check:static'] })
  }
  commands.push({
    argv: tests
      ? [
          process.execPath,
          '--no-env-file',
          'test',
          `--preload=${fileURLToPath(import.meta.resolve('../test/support/worker.ts'))}`,
          ...tests.flags,
          ...tests.selected,
        ]
      : [
          process.execPath,
          '--no-env-file',
          '--no-orphans',
          resolve(import.meta.dir, script!),
          ...args,
        ],
  })
  for (const command of commands) {
    if (interrupted) break
    const child = Bun.spawn(command.argv, {
      env: command.env ?? env,
      detached: process.platform !== 'win32',
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    })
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
    // Keep the selection check private so an old IDE report cannot make an
    // empty run pass. Publish this run's report even when a test failed.
    if (tests?.explicit && tests.reportOutput && existsSync(report)) {
      copyFileSync(report, tests.reportOutput)
      if (process.env.VELA_TEST_METRICS)
        junitHash = Bun.SHA256.hash(readFileSync(report), 'hex')
    }
    if (code === 0 && tests?.explicit && command === commands.at(-1)) {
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
    if (process.exitCode) break
  }
} finally {
  const end = testEnd ?? performance.now()
  let leaks: number | undefined
  try {
    leaks = await finishRun(run, undefined, workerPid)
    if (!existsSync(root)) registration.complete()
    if (interrupted) process.exitCode = interrupted
    else if (leaks && !process.exitCode) process.exitCode = 1
  } finally {
    const test = Math.round(end - start)
    const cleanup = Math.round(performance.now() - end)
    console.error(
      `[vela-test] test=${test}ms cleanup=${cleanup}ms leaks=${leaks ?? 'unknown'}`,
    )
    if (scope === 'all' && process.env.VELA_TEST_METRICS)
      await Bun.write(
        process.env.VELA_TEST_METRICS,
        JSON.stringify({ test, cleanup, leaks, junitHash }),
      )
  }
}
