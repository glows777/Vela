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

type Scope = 'verify-herdr-live' | 'verify-surfaces-live'
type Cleanup = () => Promise<unknown>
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

function assertZeroVelaDaemon(agentDir: string) {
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

type Terminal = {
  address: string
  state: string
  pid: number
  argv: string[]
  cols: number
  rows: number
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
      args: [root, `--user-data-dir=${profile}`],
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

async function terminalTypography(
  page: Page,
  report: LiveRun['report'],
  snapshot: LiveRun['snapshot'],
) {
  const code = page.locator('[data-terminal-visible=true] .xterm-rows')
  const fonts = []
  for (const locale of ['en', 'zh-Hans', 'en'] as const) {
    await page.evaluate(
      (value) => window.vela.savePreferences({ locale: value }),
      locale,
    )
    await page.waitForFunction(
      (value) => document.documentElement.lang === value,
      locale,
    )
    await code.waitFor()
    await page
      .getByRole('button', {
        name: locale === 'en' ? 'Home' : '首页',
        exact: true,
      })
      .waitFor()
    const family = await code.evaluate((el) => getComputedStyle(el).fontFamily)
    fonts.push({ locale, family })
    report.terminalFonts = fonts
    assert.match(family.split(',')[0]!, /mono|Menlo|Consolas/i)
    assert.equal(family, fonts[0]!.family, `terminal font changed in ${locale}`)
    if (locale === 'zh-Hans') await snapshot('terminal-zh-Hans')
  }
}

async function surfaces(run: LiveRun) {
  const { env, scratch, launch, report, snapshot } = run
  const binary = Bun.which('hc')
  const core = binary ? startCore(run, env.HOME!, binary) : null
  const repoDir = join(scratch, 'demo-repo')
  await mkdir(repoDir, { recursive: true })
  await Bun.write(
    join(repoDir, 'README.md'),
    '# Single-Core Surface Verification\n',
  )

  const page = await launch()
  await snapshot('home')

  // Verify direct ~/.vela Models config read works with zero vela daemon.
  const modelsState = await page.evaluate(() =>
    window.vela.modelsConfig.getState(),
  )
  assert.equal(typeof modelsState.files.config, 'string')
  report.modelsConfigDirect = { configPath: modelsState.files.config }

  // Verify Projects v2 creation, Library file browser, and 3-tab Project Settings.
  const created = await page.evaluate(
    async (path) =>
      window.vela.projects.createProject({
        name: 'Previews',
        goal: 'Verify single-core Desktop surfaces',
        repos: [{ id: 'repo-1', path, machine: null, defaultBranch: 'main' }],
      }),
    repoDir,
  )
  await page.evaluate(
    async (slug) =>
      window.vela.projects.library({
        action: 'upload',
        projectSlug: slug,
        relativePath: 'spec.md',
        content: '# Spec\nSingle-core library preview.\n',
        encoding: 'utf8',
      }),
    created.slug,
  )
  await page
    .getByLabel('Sidebar')
    .getByRole('button', { name: /Previews/ })
    .click()
  await page
    .getByRole('heading', { level: 1, name: 'Previews', exact: true })
    .waitFor()
  const overviewToggle = page.getByRole('button', { name: /Overview/i }).first()
  if ((await overviewToggle.getAttribute('aria-pressed')) !== 'true') {
    await overviewToggle.click()
  }
  await page.getByRole('tab', { name: 'Library', exact: true }).click()
  await page.getByText('spec.md', { exact: true }).waitFor()
  await snapshot('project-v2')

  await page.getByRole('button', { name: /Project settings/i }).click()
  const settingsDialog = page.getByRole('dialog')
  await settingsDialog.waitFor()
  const settingsNav = settingsDialog.getByRole('navigation', {
    name: 'Project settings sections',
  })
  for (const tab of ['General', 'Memory', 'Repositories']) {
    await settingsNav.getByRole('button', { name: tab, exact: true }).waitFor()
  }
  await page.keyboard.press('Escape')
  await settingsDialog.waitFor({ state: 'hidden' })
  report.projectV2 = { slug: created.slug, libraryFile: 'spec.md' }

  // Verify top-level Memory, Routines, and Settings › Models pages render cleanly.
  const sidebar = page.getByLabel('Sidebar')
  await sidebar.getByRole('button', { name: 'Memory', exact: true }).click()
  await page
    .getByRole('heading', { name: 'Memory', exact: true })
    .first()
    .waitFor()
  await sidebar.getByRole('button', { name: 'Routines', exact: true }).click()
  await page
    .getByRole('heading', { name: 'Routines', exact: true })
    .first()
    .waitFor()
  await sidebar.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Models', exact: true }).click()
  await snapshot('settings-models')

  if (core) {
    const { address } = JSON.parse(
      core.hc(
        'run',
        '--bg',
        '--no-parent',
        '--',
        '/bin/sh',
        '-c',
        'echo VelaTerminal1183 && exec cat',
      ),
    )
    await page.locator('[data-terminals-chip]').click()
    await page
      .locator(`[data-popover-terminal-row][title$="(${address})"]`)
      .click()
    const rows = page.locator(
      `[data-terminal-address="${address}"][data-terminal-visible=true] .xterm-rows`,
    )
    await rows.filter({ hasText: 'VelaTerminal1183' }).waitFor()
    await terminalTypography(page, report, snapshot)
    await snapshot('terminal')
  } else {
    report.terminalFonts = 'SKIPPED: hc not installed'
  }
  assertZeroVelaDaemon(env.VELA_DIR!)
  report.zeroVelaDaemon = true
}

if (import.meta.main) await managedScript('verify-surfaces-live')(surfaces)
