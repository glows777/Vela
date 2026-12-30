import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron, type Page } from 'playwright'
import {
  managedScript as managedWorker,
  scripts,
} from '../../../scripts/managed-script.ts'
import { PRESET_TOKEN_OVERRIDES } from '../src/shared/theme-palette-tokens.ts'
import { startDevSession } from './dev-session.ts'
import { verificationEnv } from './verification-env.ts'
import { withTimeout } from './verification-timeout.ts'

export type Scope = 'verify-herdr-live' | 'verify-surfaces-live'
export type Cleanup = () => Promise<unknown>

export interface CoreRun {
  scratch: string
  env: Record<string, string>
  report: Record<string, unknown>
  defer: (cleanup: Cleanup) => void
}

export interface LiveRun extends CoreRun {
  evidence: string
  launch: () => Promise<Page>
  snapshot: (name: string) => Promise<void>
}

export type Terminal = {
  address: string
  state: string
  pid: number
  argv: string[]
  cols: number
  rows: number
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

export async function waitForExit(pid: number, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (alive(pid) && Date.now() < deadline) await Bun.sleep(50)
  assert(!alive(pid), `Isolated process ${pid} still running`)
}

export function assertZeroVelaDaemon(agentDir: string) {
  const listing = spawnSync('ps', ['-Aww', '-o', 'pid=,command='], {
    encoding: 'utf8',
  }).stdout
  const matches = listing
    .split('\n')
    .filter((line) => line.includes(`daemon.mjs --agent-dir ${agentDir}`))
  assert.deepEqual(
    matches,
    [],
    `Single-core Desktop must spawn zero vela daemon processes for ${agentDir}`,
  )
  const records = new Bun.Glob('**/daemon.{owner,pid,lock}').scanSync({
    cwd: agentDir,
    dot: true,
  })
  assert(
    records.next().done,
    `Single-core Desktop must not create daemon records in ${agentDir}`,
  )
}

export async function captureTerminalFailure(
  page: Page,
  evidence: string,
  prefix: string,
  list: () => Terminal[],
  hc: (...args: string[]) => string,
  screenshotOptions?: { scale?: 'css' },
) {
  await page.screenshot({
    path: join(evidence, `${prefix}-failed.png`),
    ...screenshotOptions,
  })
  await Bun.write(
    join(evidence, `${prefix}.txt`),
    [
      await page.locator('body').ariaSnapshot(),
      ...list().map((t) => `${JSON.stringify(t)}\n${hc('read', t.address)}`),
    ].join('\n'),
  )
}

export function startCore(
  { env, report, defer, scratch }: CoreRun,
  work: string,
  binary: string,
) {
  const socket = join(scratch, 'hc.sock')
  env.HC_SOCKET = socket
  env.VELA_HERDR_SOCKET = socket
  const invoke = (...args: string[]) =>
    execFileSync(binary, args, {
      cwd: work,
      env,
      encoding: 'utf8',
      timeout: 10000,
    })
  const list = (): Terminal[] =>
    JSON.parse(hc('ls', '--all')).terminals.map(
      ({ address }: { address: string }) => JSON.parse(hc('get', address)),
    )
  function identity() {
    const stat = lstatSync(socket)
    assert(
      stat.isSocket() && stat.uid === process.getuid!(),
      'Unowned hc socket',
    )
    return `${stat.dev}:${stat.ino}`
  }
  let owned: string
  function hc(...args: string[]) {
    assert.equal(identity(), owned, 'Isolated hc socket replaced')
    return invoke(...args)
  }
  assert(!existsSync(socket), 'Expected a fresh private socket')
  let output: string
  let pid: number | undefined
  try {
    output = invoke('server', 'start')
  } finally {
    if (existsSync(socket)) {
      owned = identity()
      defer(async () => {
        hc('server', 'stop')
        if (pid) await waitForExit(pid)
        assert(!existsSync(socket), 'Isolated hc socket did not close')
      })
      defer(async () => {
        const pids = []
        for (const terminal of list()) {
          if (terminal.state === 'live') {
            pids.push(terminal.pid)
            hc('kill', terminal.address)
          }
        }
        for (const pid of pids) await waitForExit(pid)
        for (const terminal of list()) hc('rm', terminal.address)
        assert.equal(list().length, 0, 'Leaked Herdr terminals')
      })
    }
  }
  assert(existsSync(socket), 'hc failed to create the scratch socket')
  const core = JSON.parse(output)
  assert(Number.isSafeInteger(core.pid) && core.pid > 1)
  pid = core.pid
  report.core = { binary, socket, pid, version: core.version }
  assert.equal(list().length, 0, 'Expected a fresh hc daemon')
  return { list, hc }
}

export function managedScript(scope: Scope) {
  return async (journey: (run: LiveRun) => Promise<void>) => {
    if (process.env.VELA_TEST_PARENT !== String(process.ppid)) {
      const evidence = resolve(
        process.env.VELA_DESKTOP_EVIDENCE ||
          `/tmp/vela-${scope.slice(7)}-${Date.now()}`,
      )
      process.env.VELA_DESKTOP_EVIDENCE = evidence
      console.log(`${scope} evidence: ${evidence}`)
      Object.assign(scripts, { verify: `../apps/desktop/scripts/${scope}.ts` })
      process.argv.splice(2, 0, 'verify')
      await import('../../../scripts/test.ts')
      return
    }
    managedWorker('verify')
    await runDesktop(journey)
  }
}

async function runDesktop(journey: (run: LiveRun) => Promise<void>) {
  const evidence = process.env.VELA_DESKTOP_EVIDENCE!
  const scratch = await mkdtemp(join(tmpdir(), 'live-'))
  const profile = join(scratch, 'profile')
  const env: Record<string, string> = {
    ...verificationEnv(scratch),
    HOME: join(scratch, 'home'),
    VELA_DIR: join(scratch, 'data'),
    TMPDIR: join(scratch, 'tmp'),
    XDG_CONFIG_HOME: join(scratch, 'config'),
    XDG_STATE_HOME: join(scratch, 'state'),
    XDG_DATA_HOME: join(scratch, 'xdg'),
    XDG_RUNTIME_DIR: join(scratch, 'runtime'),
    XDG_CACHE_HOME: join(scratch, 'cache'),
    VELA_DESKTOP_DISABLE_NOTIFICATIONS: '1',
    VELA_OFFLINE: '1',
    LANG: 'en_US.UTF-8',
  }
  const report: Record<string, unknown> = {
    platform: process.platform,
    scratch,
  }
  const errors: string[] = []
  const cleanupErrors: string[] = []
  const cleanups: Cleanup[] = []
  const defer = (cleanup: Cleanup) => {
    cleanups.push(cleanup)
  }
  let page: Page | undefined
  const controller = new AbortController()
  const { signal } = controller
  let closeWindow: Cleanup | undefined
  for (const name of ['SIGINT', 'SIGTERM'] as const) {
    process.once(name, () => {
      controller.abort(Error(name))
      if (closeWindow)
        void closeWindow().catch((error) => errors.push(String(error)))
    })
  }
  const launch = async () => {
    signal.throwIfAborted()
    const root = resolve(import.meta.dir, '..')
    const cancel = () => {
      const rows = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], {
        encoding: 'utf8',
      })
      for (const row of rows.split('\n')) {
        const [pid, ppid, ...command] = row.trim().split(/\s+/)
        if (
          Number(ppid) === process.pid &&
          command.join(' ').includes('dev-session-worker.mjs')
        )
          process.kill(Number(pid), 'SIGTERM')
      }
    }
    signal.addEventListener('abort', cancel, { once: true })
    const dev = await startDevSession(root).finally(() =>
      signal.removeEventListener('abort', cancel),
    )
    defer(dev.close)
    signal.throwIfAborted()
    const app = await _electron.launch({
      executablePath: dev.electronPath,
      cwd: root,
      args: [root, `--user-data-dir=${profile}`, '--use-mock-keychain'],
      env,
      timeout: 45000,
    })
    const electron = app.process()
    const electronExited =
      electron.exitCode !== null || electron.signalCode !== null
        ? Promise.resolve({
            code: electron.exitCode,
            signal: electron.signalCode,
          })
        : new Promise<{
            code: number | null
            signal: NodeJS.Signals | null
          }>((done) => {
            electron.once('exit', (code, signal) => done({ code, signal }))
          })
    let playwrightClose: Promise<void> | undefined
    let closing: Promise<void> | undefined
    closeWindow = () =>
      (closing ??= (async () => {
        playwrightClose = app.close()
        playwrightClose.catch(() => {})
        await withTimeout(
          Promise.race([
            playwrightClose.then(() => 'closed' as const),
            electronExited,
          ]),
          8000,
          'Electron close',
        )
        const exited = await electronExited
        assert(
          exited.code === 0 && exited.signal === null,
          `Electron exited with ${exited.signal ?? exited.code}`,
        )
        if (electron.pid) await waitForExit(electron.pid, 5000)
      })())
    defer(async () => {
      if (!playwrightClose) return
      await withTimeout(playwrightClose, 5000, 'Playwright Electron cleanup')
    })
    defer(async () => {
      try {
        await closeWindow!()
      } catch (error) {
        electron.kill('SIGKILL')
        if (electron.pid) await waitForExit(electron.pid, 3000).catch(() => {})
        throw error
      }
    })
    signal.throwIfAborted()
    page = await app.firstWindow()
    page.setDefaultTimeout(30000)
    page.on('pageerror', (error) => errors.push(error.message))
    await page
      .getByRole('navigation', { name: 'Pages' })
      .waitFor({ timeout: 60000 })
    assertZeroVelaDaemon(env.VELA_DIR!)
    report.window = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }))
    return page
  }
  async function snapshot(name: string) {
    assert(page)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.waitForFunction(
        (expected) =>
          getComputedStyle(document.documentElement)
            .getPropertyValue('--vela-ink')
            .trim() === expected,
        PRESET_TOKEN_OVERRIDES.mono[colorScheme]['vela-ink'],
      )
      await page.screenshot({
        path: join(evidence, `${name}-${colorScheme}.png`),
        animations: 'disabled',
        scale: 'css',
      })
    }
    await page.emulateMedia({ colorScheme: null })
  }
  try {
    for (const path of [
      profile,
      env.HOME!,
      env.VELA_DIR!,
      env.TMPDIR!,
      env.XDG_RUNTIME_DIR!,
    ])
      await mkdir(path, { mode: 0o700 })
    await Bun.write(
      join(profile, 'desktop-preferences.json'),
      JSON.stringify({ locale: 'en' }),
    )
    signal.throwIfAborted()
    await journey({ env, report, evidence, scratch, defer, launch, snapshot })
    signal.throwIfAborted()
  } catch (error) {
    errors.push(String(signal.reason ?? error))
    console.error(error)
    if (page && !page.isClosed()) {
      try {
        await page.screenshot({
          path: join(evidence, 'failure.png'),
          timeout: 3000,
        })
        await Bun.write(
          join(evidence, 'failure.txt'),
          await page.locator('body').ariaSnapshot({ timeout: 2000 }),
        )
      } catch (error) {
        errors.push(String(error))
      }
    }
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch (error) {
        cleanupErrors.push(String(error))
      }
    }
    try {
      assertZeroVelaDaemon(env.VELA_DIR!)
      if (!cleanupErrors.length) {
        await rm(scratch, { recursive: true, maxRetries: 3 })
        assert(!existsSync(scratch))
      }
    } catch (error) {
      cleanupErrors.push(String(error))
    }
    const failed = errors.length || cleanupErrors.length
    const status = failed ? 'FAIL' : (report.status ?? 'PASS')
    const summary = {
      ...report,
      status,
      errors,
      cleanupErrors,
      leaks: cleanupErrors.length,
    }
    await Bun.write(
      join(evidence, 'summary.json'),
      `${JSON.stringify(summary, null, 2)}\n`,
    )
    console.log(summary)
    if (failed || status === 'BLOCKED') process.exitCode = 1
  }
}
