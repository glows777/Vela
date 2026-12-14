/**
 * #651: quitting a real Vela window.
 *
 * Each check launches the app the way a reader does, drives it through the real preload bridge
 * far enough to matter, then asks it to quit the way the OS, a reader or a signal does and reads
 * the process table. Nothing here counts Electron events: the observables are the main pid, the
 * shutdown trace and the daemon the app leaves behind.
 *
 * Every quit request is addressed to the process this run started: the Quit menu item of that
 * pid through System Events, which is the same command ⌘Q sends. When macOS refuses that because
 * the runner has not granted Accessibility, the bundle-id AppleEvent is used only after proving
 * that this run's pid is the only instance with that bundle id, so a developer's own Vela can
 * never be quit by a verification run. A native confirmation is answered the same way when the
 * permission is there — Cancel once, then Stop and quit — and when it is not, the journey checks
 * what must hold while it waits and `apps/desktop/test/quit-decision.test.ts` covers the answers.
 *
 * The development binary needs `.vite/build/` from a prior `electron-forge start`; `verify.ts`
 * calls this once that build exists, and `bun run --cwd apps/desktop verify:quit` runs it alone.
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { getDaemonStatus, stopDaemon } from '@glows777/vela'
import { type Browser, chromium, type Page } from 'playwright'
import { managedScript } from '../../../scripts/managed-script.ts'
import { verificationEnv } from './verification-env.ts'

const TRACE = 'Desktop shutdown: '

export interface QuitJourneyOptions {
  /** `apps/desktop`, where the development build and package entry live. */
  root: string
  /** Where traces are written. */
  evidence: string
  /** Packaged executable; omitted for the development binary. */
  executablePath?: string
  /** Shared with the caller, so these checks land in the same report. */
  checks: string[]
}

interface Run {
  label: string
  /** The process this run spawned; for a development build, the Forge that spawned Electron. */
  launcher: number
  /** The app's own main process, once it can be told apart from the launcher. */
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

interface ProcessRow {
  pid: number
  ppid: number
  command: string
}

/**
 * The Electron main process a launcher started: the descendant that holds this run's user-data
 * directory and is not one of Chromium's helpers. Signals must reach the main process, never the
 * Forge wrapper or a helper.
 */
async function mainPidUnder(
  launcher: number,
  profile: string,
  binary: string,
): Promise<number> {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const listing = spawnSync('ps', ['-Ao', 'pid=,ppid=,command='], {
      encoding: 'utf8',
    }).stdout
    const rows: ProcessRow[] = []
    for (const line of listing.split('\n')) {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
      if (match)
        rows.push({
          pid: Number(match[1]),
          ppid: Number(match[2]),
          command: match[3]!,
        })
    }
    const queue = [launcher]
    while (queue.length > 0) {
      const parent = queue.shift()!
      for (const row of rows) {
        if (row.ppid !== parent) continue
        if (
          row.command.startsWith(binary) &&
          row.command.includes(`--user-data-dir=${profile}`) &&
          !row.command.includes('--type=')
        )
          return row.pid
        queue.push(row.pid)
      }
    }
    await sleep(200)
  }
  throw new Error(`no Electron main process under ${launcher} in 90 s`)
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
  const dataDirs: string[] = []
  const results: string[] = []

  /** The scratch paths for one check: its own data, profile and preferences. */
  const environment = async (
    label: string,
    extra: Record<string, string> = {},
  ) => {
    const home = resolve(scratch, `${label}-home`)
    const data = resolve(scratch, `${label}-data`)
    const profile = resolve(scratch, `${label}-profile`)
    const scenario = resolve(scratch, `${label}-faux.json`)
    await mkdir(home, { recursive: true })
    await mkdir(data, { recursive: true })
    dataDirs.push(data)
    // A held answer keeps a run in flight, which is what the confirmation is about.
    await writeFile(
      scenario,
      JSON.stringify({
        chunkSize: 16,
        chunkDelayMs: 10,
        responses: [{ text: 'Held answer', hang: true }],
        generate: Array.from({ length: 5 }, () => ({ text: 'Compacted' })),
      }),
    )
    const env: Record<string, string> = {
      ...verificationEnv(scratch),
      HOME: home,
      VELA_DIR: data,
      VELA_MODEL: `faux:${scenario}`,
      VELA_DESKTOP_TRACE: '1',
      VELA_DESKTOP_PREFERENCES_PATH: resolve(scratch, `${label}-prefs.json`),
      LARK_APP_ID: '',
      LARK_APP_SECRET: '',
      LARK_OWNERS: '',
      ...extra,
    }
    return { data, profile, env }
  }

  const binary =
    options.executablePath ?? String((await import('electron')).default)
  const launch = async (
    label: string,
    env: Record<string, string>,
    profile: string,
  ) => {
    // A packaged app is its own main process. The development build loads its windows from the
    // Vite dev server, which only `electron-forge start` runs, so it is started through Forge
    // and its Electron is found in the process tree.
    const child = spawn(
      options.executablePath ?? 'bunx',
      options.executablePath
        ? ['--remote-debugging-port=0', `--user-data-dir=${profile}`]
        : [
            '--no-install',
            'electron-forge',
            'start',
            '--',
            '--remote-debugging-port=0',
            `--user-data-dir=${profile}`,
          ],
      {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Forge owns a group of its own, so this run can end everything it started.
        detached: !options.executablePath,
      },
    )
    const run: Run = {
      label,
      launcher: child.pid!,
      exited: false,
      trace: '',
    }
    // Owned from the spawn, so a launch that never produces an app is still this run's to end.
    runs.push(run)
    child.once('exit', () => {
      run.exited = true
    })
    const collect = (chunk: Buffer) => {
      run.trace += chunk.toString()
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    run.mainPid = options.executablePath
      ? child.pid!
      : await mainPidUnder(child.pid!, profile, binary)
    const browser = await chromium.connectOverCDP(await waitForEndpoint(run))
    run.browser = browser
    run.page = await firstWindow(browser)
    await run.page.waitForLoadState('networkidle')
    // Home is the screen a window with no projects opens on; reaching it means the host is up.
    try {
      await run.page.getByRole('navigation', { name: 'Pages' }).waitFor()
    } catch (error) {
      // A window that never reached a product screen is the failure worth seeing.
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

  /** Whether the app's main process is still there, read from the process table. */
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

  /**
   * The AppleEvent macOS sends when a reader picks Quit (⌘Q). macOS reports `-128` back when the
   * app declined the quit — which is what a prevented `before-quit` looks like from outside.
   */
  const appleQuitEvent = (bundleId: string) =>
    spawnSync(
      'osascript',
      ['-e', `tell application id "${bundleId}" to quit`],
      {
        encoding: 'utf8',
      },
    )

  /** One AppleScript speaking to this pid's UI; needs Accessibility, which a runner may refuse. */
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

  /** The app's own Quit menu item: the command ⌘Q sends, addressed to this pid. */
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

  /** Clicks one button of the app's own sheet, e.g. `Cancel` or `Stop and quit`. */
  const clickSheetButton = (pid: number, label: string) => {
    const result = uiScript(pid, [
      'set theSheet to missing value',
      'try',
      'set theSheet to sheet 1 of window 1',
      'end try',
      'if theSheet is missing value then return "no sheet"',
      `click button "${label}" of theSheet`,
      'return "clicked"',
    ])
    return result.status === 0 && (result.stdout ?? '').includes('clicked')
  }

  /** The pids macOS reports for a bundle id, from `lsappinfo`, so a shared id is never assumed. */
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

  /**
   * The checked send: a bundle id is not an instance, so the event goes out only when this run
   * is the only app using it. Every bundle-id quit in this file goes through here.
   */
  const sendBundleQuit = (bundleId: string, pid: number) => {
    const instances = bundleInstances(bundleId)
    assert(
      instances.length === 1 && instances[0] === pid,
      `refusing a bundle-id quit: ${instances.length} running app(s) use ${bundleId} ` +
        `(${instances.join(', ') || 'none'}), and this run is ${pid}`,
    )
    return appleQuitEvent(bundleId)
  }

  /** A quit request that the app is expected to accept. */
  const quitByAppleEvent = (bundleId: string, pid: number) => {
    const result = sendBundleQuit(bundleId, pid)
    assert.equal(
      result.status,
      0,
      `osascript quit failed: ${result.stderr || result.stdout}`,
    )
    return result
  }

  /**
   * Quits this run's own app. The menu item is per pid; the bundle-id AppleEvent is the fallback
   * for a runner without Accessibility, still only for this run's pid.
   */
  const quitThisRun = (run: Run, bundleId: string): 'menu' | 'event' => {
    assert(run.mainPid, `${run.label}: the app's main process was found`)
    if (quitByMenu(run.mainPid)) return 'menu'
    quitByAppleEvent(bundleId, run.mainPid)
    return 'event'
  }

  const daemonRunning = async (data: string) =>
    (await getDaemonStatus({ agentDir: data, hostEnv: {} })).running

  const forget = async (data: string, profile: string) => {
    await stopCheckDaemon(data)
    await rm(profile, { recursive: true, force: true })
  }

  /** One trigger with the default preferences: no dialog, one handshake, the app ends. */
  const triggerCheck = async (label: string, trigger: (run: Run) => string) => {
    const { data, profile, env } = await environment(label)
    const run = await launch(label, env, profile)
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
    assert(
      await daemonRunning(data),
      `${label}: the daemon keeps running with stopDaemonOnQuit off`,
    )
    await forget(data, profile)
    results.push(
      `${label} (${route}): exit under 3 s, one handshake, daemon still running`,
    )
    return route
  }

  /** Ends one run: its whole group for a development build, the app itself for a package. */
  const stopRun = (run: Run) => {
    if (run.exited) return
    try {
      if (options.executablePath)
        process.kill(run.mainPid ?? run.launcher, 'SIGKILL')
      else process.kill(-run.launcher, 'SIGKILL')
    } catch {}
  }

  /**
   * Stops the daemon a check started, and ends it outright before its directory goes away. A
   * daemon holding a run may not drain, and once the directory is deleted there is no pid left
   * to signal.
   */
  const stopCheckDaemon = async (agentDir: string) => {
    // The daemon's own command line names the directory this run created, which is what makes
    // these pids ours to end — and the pid outlives the socket and pid file a draining daemon
    // has already removed.
    const pids = daemonPids(agentDir)
    try {
      await stopDaemon({ agentDir, hostEnv: {}, timeoutMs: 5_000 })
    } catch (error) {
      // A held confirmation can keep the daemon draining after its socket closes.
      // Preserve unverifiable owners for the supervisor.
      if (
        !(error instanceof Error) ||
        !error.message.startsWith('Failed to stop Vela daemon')
      )
        throw error
      const remaining = daemonPids(agentDir)
      if (!remaining.length || remaining.some((pid) => !pids.includes(pid)))
        throw error
      for (const pid of remaining) process.kill(pid, 'SIGKILL')
      const deadline = Date.now() + 1500
      while (remaining.some(alive) && Date.now() < deadline) await sleep(25)
      if (remaining.some(alive)) throw error
    }
  }

  /**
   * Ends what this run started and nothing else: the app it launched, the daemons those checks
   * started, then the scratch it created. A check that threw its way past `forget()` still
   * lands here.
   */
  const cleanUp = async () => {
    for (const run of runs) stopRun(run)
    await Promise.all(dataDirs.map(stopCheckDaemon))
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
    // ⌘Q is addressed by bundle: the packaged app has its own id, the dev binary shares
    // Electron's. The journey runs one instance at a time, and a misaddressed event would
    // fail the exit assertion below rather than pass silently.
    const bundleId = options.executablePath
      ? process.env.VELA_DESKTOP_RELEASE === '1'
        ? 'dev.vela.desktop'
        : 'dev.vela.desktop.dev'
      : 'com.github.Electron'

    // 1-3. The ways the OS or a reader asks the app to quit, with nothing to confirm.
    await triggerCheck('sigterm', (run) => {
      quitBySignal(run, 'SIGTERM')
      return 'signal'
    })
    await triggerCheck('sigint', (run) => {
      quitBySignal(run, 'SIGINT')
      return 'signal'
    })
    const menuRoute = await triggerCheck('menu-quit', (run) =>
      quitThisRun(run, bundleId),
    )
    checks.push(
      'SIGTERM, SIGINT and ⌘Q each end the app within 3 s after one shutdown handshake, and leave the daemon running while `stopDaemonOnQuit` is off.',
      `The ⌘Q check addressed this run's own pid through the app's Quit menu item (${menuRoute === 'menu' ? 'menu item' : 'bundle-id AppleEvent, after proving it was the only instance'}).`,
    )

    // 4. An active run with `stopDaemonOnQuit: true`: the confirmation owns the decision.
    const { data, profile, env } = await environment('confirm')
    await writeFile(
      env.VELA_DESKTOP_PREFERENCES_PATH!,
      JSON.stringify({ stopDaemonOnQuit: true }),
    )
    const run = await launch('confirm', env, profile)
    const page = run.page!
    const projectDir = resolve(scratch, 'confirm-project')
    await mkdir(projectDir, { recursive: true })
    const project = await page.evaluate(
      (cwd) => window.vela.openProject({ cwd }),
      projectDir,
    )
    const receipt = await page.evaluate(
      ({ projectId }) =>
        window.vela.submit('local', { projectId, text: 'Hold this run open' }),
      { projectId: project.id },
    )
    assert.equal(typeof receipt.sessionId, 'string')

    // The confirmation is on screen. The app must wait for the reader, not decide by itself.
    quitBySignal(run, 'SIGTERM')
    await sleep(3_000)
    assert.equal(
      run.exited,
      false,
      'An unanswered confirmation keeps the app running',
    )
    assert.equal(
      page.isClosed(),
      false,
      'The window stays while the confirmation waits',
    )
    assert(
      (await page.evaluate(() => document.title)).length > 0,
      'The window still answers while the confirmation waits',
    )
    assert.equal(
      count(run.trace, `${TRACE}disposal settled`),
      0,
      'Nothing is disposed before the reader answers',
    )
    assert(
      await daemonRunning(data),
      'The daemon keeps running while the confirmation waits',
    )

    // With Accessibility the journey answers the confirmation itself: Cancel once, then the next
    // quit answers Stop and quit — the native button through the real daemon. A runner without
    // that permission cannot click a sheet, so it checks the promise instead: a second request
    // must not answer for the reader.
    const answered = clickSheetButton(run.mainPid!, 'Cancel')
    if (answered) {
      await sleep(2_000)
      assert.equal(run.exited, false, 'Cancel keeps the app running')
      assert(await daemonRunning(data), 'Cancel leaves the daemon running')
      assert.equal(
        count(run.trace, `${TRACE}disposal settled`),
        0,
        'A cancelled quit disposes nothing',
      )
      // The same window decides again, and this time the reader says Stop and quit.
      assert.equal(
        quitByMenu(run.mainPid!),
        true,
        'The app answers its Quit menu item',
      )
      await sleep(2_000)
      assert(
        clickSheetButton(run.mainPid!, 'Stop and quit'),
        'Stop and quit closes the second confirmation',
      )
      assert(
        await waitForExit(run, 8_000),
        'Stop and quit ends the app after a cancelled quit',
      )
      assert.equal(
        await daemonRunning(data),
        false,
        'Stop and quit stops the daemon as well',
      )
      assert.equal(
        count(run.trace, `${TRACE}disposal settled`),
        1,
        'Only the confirmed quit disposes',
      )
      results.push(
        'confirm: Cancel kept the app and the daemon, and the next quit answered Stop and quit and ended both',
      )
      checks.push(
        'With `stopDaemonOnQuit` on and a run in flight, Cancel in the native confirmation keeps the app and the daemon, and the next quit answered Stop and quit ends both.',
      )
    } else {
      // A second request cannot answer for the reader. ⌘Q, not a second signal: Electron's signal
      // handler is one-shot, so a second SIGTERM would end the process at the OS level.
      const refused = sendBundleQuit(bundleId, run.mainPid!)
      assert.notEqual(
        refused.status,
        0,
        'The app refused a second ⌘Q while the confirmation waited',
      )
      assert(
        `${refused.stderr}${refused.stdout}`.includes('(-128)'),
        `macOS reports the refusal as a cancelled quit: ${refused.stderr || refused.stdout}`,
      )
      await sleep(3_000)
      assert.equal(
        run.exited,
        false,
        'A second ⌘Q cannot end the app behind the confirmation',
      )
      assert.equal(
        count(run.trace, `${TRACE}before-quit`),
        1,
        'The confirmation still owns the one handshake that was opened',
      )
      assert.equal(
        count(run.trace, `${TRACE}quit allowed`),
        0,
        'Nothing was allowed through while the confirmation waited',
      )
      results.push(
        'confirm: the window, the app and the daemon waited for an answer, and a second ⌘Q did not give one (no Accessibility: the sheet was not clicked)',
      )
      checks.push(
        'With `stopDaemonOnQuit` on and a run in flight, an unanswered quit confirmation keeps the app, the window and the daemon, and a second ⌘Q cannot answer it.',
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

/** Standalone entry: `bun scripts/verify-quit.ts [--packaged <app-executable>]`. */
if (import.meta.main) {
  managedScript('quit')
  // The verification driver also makes SDK calls during cleanup.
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
