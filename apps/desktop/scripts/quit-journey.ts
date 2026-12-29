/**
 * #651 + Single-Core Cutover: quitting a real zero-daemon Vela window.
 *
 * Each check launches the app the way a reader does, verifies it spawns ZERO
 * `vela daemon` child processes, then asks it to quit via SIGTERM, SIGINT, and
 * ⌘Q (Quit menu item of this pid via System Events, or verified single-instance
 * bundle-id AppleEvent) and reads the process table and shutdown trace.
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { getDaemonStatus } from '@glows777/vela'
import { type Browser, chromium, type Page } from 'playwright'
import { managedScript } from '../../../scripts/managed-script.ts'
import { type DevSession, startDevSession } from './dev-session.ts'
import { verificationEnv } from './verification-env.ts'

const TRACE = 'Desktop shutdown: '

export interface QuitJourneyOptions {
  /** `apps/desktop`, where the development build and package entry live. */
  root: string
  /** Where traces are written. */
  evidence: string
  /** Packaged executable; omitted for the development binary. */
  executablePath?: string
  /** Active dev-session Electron binary (when caller already runs the shared Vite dev server). */
  devElectronPath?: string
  /** Shared with the caller, so these checks land in the same report. */
  checks: string[]
}

interface Run {
  label: string
  launcher: number
  mainPid?: number
  exited: boolean
  trace: string
  browser?: Browser
  page?: Page
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** The pids whose command line names this directory's daemon, read from the process table. */
function daemonPids(agentDir: string): number[] {
  const listing = spawnSync('ps', ['-Aww', '-o', 'pid=,command='], {
    encoding: 'utf8',
  }).stdout
  return listing
    .split('\n')
    .filter((line) =>
      line.trimEnd().endsWith(`daemon.mjs --agent-dir ${agentDir}`),
    )
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isFinite(pid))
}

const count = (haystack: string, needle: string) =>
  haystack.split(needle).length - 1

export async function runQuitJourney(
  options: QuitJourneyOptions,
): Promise<string[]> {
  const { root, checks } = options
  const scratch = await realpath(await mkdtemp(resolve(tmpdir(), 'vela-quit-')))
  await mkdir(scratch, { recursive: true })
  await mkdir(options.evidence, { recursive: true })
  const runs: Run[] = []
  const results: string[] = []

  const environment = async (
    label: string,
    extra: Record<string, string> = {},
  ) => {
    const home = resolve(scratch, `${label}-home`)
    const data = resolve(scratch, `${label}-data`)
    const profile = resolve(scratch, `${label}-profile`)
    await mkdir(home, { recursive: true })
    await mkdir(data, { recursive: true })
    const prefsPath = resolve(scratch, `${label}-prefs.json`)
    await Bun.write(prefsPath, JSON.stringify({ locale: 'en' }))
    const env: Record<string, string> = {
      ...verificationEnv(scratch),
      HOME: home,
      VELA_DIR: data,
      VELA_DESKTOP_TRACE: '1',
      VELA_DESKTOP_PREFERENCES_PATH: prefsPath,
      ...extra,
    }
    return { data, profile, env }
  }

  let ownedDevSession: DevSession | undefined
  let devElectronPath = options.devElectronPath
  const launch = async (
    label: string,
    env: Record<string, string>,
    profile: string,
  ) => {
    if (!options.executablePath && !devElectronPath) {
      ownedDevSession = await startDevSession(root)
      devElectronPath = ownedDevSession.electronPath
    }
    const binary = options.executablePath ?? devElectronPath!
    const noSandbox =
      process.platform === 'linux' &&
      process.env.GITHUB_ACTIONS === 'true' &&
      process.env.VELA_DESKTOP_CI_NO_SANDBOX === '1'
    const sandboxArgs = noSandbox ? ['--no-sandbox'] : []
    const child = spawn(
      binary,
      options.executablePath
        ? [
            ...sandboxArgs,
            '--remote-debugging-port=0',
            `--user-data-dir=${profile}`,
          ]
        : [
            root,
            ...sandboxArgs,
            '--remote-debugging-port=0',
            `--user-data-dir=${profile}`,
          ],
      {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !options.executablePath,
      },
    )
    const run: Run = {
      label,
      launcher: child.pid!,
      mainPid: child.pid!,
      exited: false,
      trace: '',
    }
    runs.push(run)
    child.once('exit', () => {
      run.exited = true
    })
    const collect = (chunk: Buffer) => {
      run.trace += chunk.toString()
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    const browser = await chromium.connectOverCDP(await waitForEndpoint(run))
    run.browser = browser
    run.page = await firstWindow(browser)
    await run.page.waitForLoadState('networkidle')
    try {
      await run.page.getByRole('navigation', { name: 'Pages' }).waitFor()
    } catch (error) {
      await run.page
        .screenshot({
          path: resolve(options.evidence, `quit-${label}-launch.png`),
        })
        .catch(() => {})
      await Bun.write(
        resolve(options.evidence, `quit-${label}-launch.txt`),
        await run.page.evaluate(() => document.body.innerText).catch(() => ''),
      )
      throw error
    }
    return run
  }

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const waitForExit = async (run: Run, ms: number) => {
    assert(run.mainPid, `${run.label}: the app's main process was found`)
    const pid = run.mainPid!
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (!alive(pid)) return true
      await sleep(50)
    }
    return !alive(pid)
  }

  const quitBySignal = (run: Run, signal: NodeJS.Signals) => {
    assert(run.mainPid, `${run.label}: the app's main process was found`)
    assert(
      alive(run.mainPid!),
      `${run.label}: the app is running before ${signal}`,
    )
    process.kill(run.mainPid!, signal)
  }

  const appleQuitEvent = (bundleId: string) =>
    spawnSync(
      'osascript',
      ['-e', `tell application id "${bundleId}" to quit`],
      { encoding: 'utf8' },
    )

  const uiScript = (pid: number, body: string[]) =>
    spawnSync(
      'osascript',
      [
        '-e',
        'tell application "System Events"',
        '-e',
        `tell (first application process whose unix id is ${pid})`,
        ...body.flatMap((line) => ['-e', line]),
        '-e',
        'end tell',
        '-e',
        'end tell',
      ],
      { encoding: 'utf8' },
    )

  const quitByMenu = (pid: number) => {
    const result = uiScript(pid, [
      'set processName to name',
      'repeat with theMenu in menu bar items of menu bar 1',
      'if name of theMenu is processName then',
      'repeat with theItem in menu items of menu 1 of theMenu',
      'if name of theItem starts with "Quit" then',
      'click theItem',
      'return "clicked"',
      'end if',
      'end repeat',
      'end if',
      'end repeat',
      'return "missing"',
    ])
    return result.status === 0 && (result.stdout ?? '').includes('clicked')
  }

  const bundleInstances = (bundleId: string): number[] => {
    const listing = spawnSync('lsappinfo', ['list'], {
      encoding: 'utf8',
    }).stdout
    const pids: number[] = []
    let inside = false
    for (const line of listing.split('\n')) {
      if (/^\s*\d+\)/.test(line)) {
        inside = false
        continue
      }
      const bundle = line.match(/bundleID="([^"]+)"/)
      if (bundle) inside = bundle[1] === bundleId
      const pid = line.match(/^\s*pid = (\d+)/)
      if (pid && inside) pids.push(Number(pid[1]))
    }
    return pids
  }

  const sendBundleQuit = (bundleId: string, pid: number) => {
    const instances = bundleInstances(bundleId)
    assert(
      instances.length === 1 && instances[0] === pid,
      `refusing a bundle-id quit: ${instances.length} running app(s) use ${bundleId} ` +
        `(${instances.join(', ') || 'none'}), and this run is ${pid}`,
    )
    return appleQuitEvent(bundleId)
  }

  const quitByAppleEvent = (bundleId: string, pid: number) => {
    const result = sendBundleQuit(bundleId, pid)
    assert.equal(
      result.status,
      0,
      `osascript quit failed: ${result.stderr || result.stdout}`,
    )
    return result
  }

  const quitThisRun = (run: Run, bundleId: string): 'menu' | 'event' => {
    assert(run.mainPid, `${run.label}: the app's main process was found`)
    if (quitByMenu(run.mainPid)) return 'menu'
    quitByAppleEvent(bundleId, run.mainPid)
    return 'event'
  }

  const assertZeroDaemon = async (label: string, data: string) => {
    assert.deepEqual(
      daemonPids(data),
      [],
      `${label}: Desktop must spawn zero vela daemon processes`,
    )
    const status = await getDaemonStatus({ agentDir: data, hostEnv: {} })
    assert.equal(
      status.running,
      false,
      `${label}: no vela daemon should be running in ${data}`,
    )
  }

  const triggerCheck = async (label: string, trigger: (run: Run) => string) => {
    const { data, profile, env } = await environment(label)
    const run = await launch(label, env, profile)
    await assertZeroDaemon(`${label} (after launch)`, data)
    const before = run.trace.length
    const route = trigger(run)
    assert(
      await waitForExit(run, 3_000),
      `${label}: the main process ends within 3 s`,
    )
    const trace = run.trace.slice(before)
    assert.equal(
      count(trace, `${TRACE}before-quit`),
      1,
      `${label}: one shutdown handshake\n${trace}`,
    )
    assert.equal(
      count(trace, `${TRACE}disposal settled`),
      1,
      `${label}: the handshake settled once\n${trace}`,
    )
    assert.equal(
      count(trace, `${TRACE}quit allowed`),
      1,
      `${label}: the allowed quit went through once\n${trace}`,
    )
    await assertZeroDaemon(`${label} (after quit)`, data)
    await rm(profile, { recursive: true, force: true })
    results.push(
      `${label} (${route}): exit under 3 s, one handshake, zero vela daemon`,
    )
    return route
  }

  const stopRun = (run: Run) => {
    if (run.exited) return
    try {
      if (options.executablePath)
        process.kill(run.mainPid ?? run.launcher, 'SIGKILL')
      else process.kill(-run.launcher, 'SIGKILL')
    } catch {}
  }

  const cleanUp = async () => {
    for (const run of runs) stopRun(run)
    await ownedDevSession?.close().catch(() => {})
    ownedDevSession = undefined
    await rm(scratch, { recursive: true, force: true })
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void Promise.race([cleanUp(), sleep(5_000)]).finally(() =>
        process.exit(signal === 'SIGINT' ? 130 : 143),
      )
    })
  }

  try {
    const bundleId = options.executablePath
      ? process.env.VELA_DESKTOP_RELEASE === '1'
        ? 'dev.vela.desktop'
        : 'dev.vela.desktop.dev'
      : 'com.github.Electron'

    await triggerCheck('sigterm', (run) => {
      quitBySignal(run, 'SIGTERM')
      return 'signal'
    })
    await triggerCheck('sigint', (run) => {
      quitBySignal(run, 'SIGINT')
      return 'signal'
    })
    if (process.platform === 'darwin') {
      const menuRoute = await triggerCheck('menu-quit', (run) =>
        quitThisRun(run, bundleId),
      )
      checks.push(
        'SIGTERM, SIGINT and ⌘Q each end single-core Desktop within 3 s after one shutdown handshake, spawning zero vela daemon processes.',
        `The ⌘Q check addressed this run's own pid through the app's Quit menu item (${menuRoute === 'menu' ? 'menu item' : 'bundle-id AppleEvent, after proving it was the only instance'}).`,
      )
    } else {
      await triggerCheck('window-close', (run) => {
        void run.page!.close().catch(() => {})
        return 'window-close'
      })
      checks.push(
        'SIGTERM, SIGINT and window close each end single-core Desktop within 3 s after one shutdown handshake, spawning zero vela daemon processes.',
      )
    }
    return results
  } finally {
    for (const run of runs) {
      await Bun.write(
        resolve(options.evidence, `quit-${run.label}.log`),
        run.trace,
      ).catch(() => {})
      await run.browser?.close().catch(() => {})
    }
    await cleanUp()
    await Bun.write(
      resolve(options.evidence, 'quit-journey.json'),
      JSON.stringify({ checks, results }, null, 2),
    )
  }
}

async function waitForEndpoint(run: Run): Promise<string> {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const match = run.trace.match(
      /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/,
    )
    if (match) return match[1]!
    if (run.exited)
      throw new Error(
        `${run.label}: the app exited during launch\n${run.trace}`,
      )
    await sleep(100)
  }
  throw new Error(
    `${run.label}: no DevTools endpoint within 90 s\n${run.trace}`,
  )
}

async function firstWindow(browser: Browser): Promise<Page> {
  const context = browser.contexts()[0]!
  const deadline = Date.now() + 90_000
  for (;;) {
    const [page] = context.pages()
    if (page) return page
    if (Date.now() > deadline)
      throw new Error('The app opened no window in 90 s')
    await sleep(100)
  }
}

/** Standalone entry: `bun scripts/quit-journey.ts [--packaged <app-executable>]`. */
if (import.meta.main) {
  managedScript('quit')
  delete process.env.VELA_DAEMON_SOCKET
  const root = resolve(import.meta.dir, '..')
  const packagedAt = process.argv.indexOf('--packaged')
  const executablePath =
    packagedAt === -1 ? undefined : resolve(process.argv[packagedAt + 1]!)
  const checks: string[] = []
  const evidence = process.env.VELA_DESKTOP_EVIDENCE!
  const results = await runQuitJourney({
    root,
    evidence,
    executablePath,
    checks,
  })
  console.log(results.join('\n'))
  console.log(checks.join('\n'))
  if (!evidence.startsWith(`${process.env.VELA_TEST_ROOT}/`))
    console.log(`Evidence: ${evidence}`)
}
