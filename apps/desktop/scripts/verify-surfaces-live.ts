import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron, type Page } from 'playwright'
import { stopDaemon } from '../../../packages/vela/src/daemon/launcher.ts'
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
  // hc can auto-start on any command. Never operate on a replaced endpoint.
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
    // A CLI timeout or bad JSON can follow a successful daemon launch. Prove
    // the endpoint is ours before any teardown may talk to it. A failed stop
    // throws, so the supervisor keeps scratch and counts the leak.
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

// Both live suites use the existing Desktop supervisor (SDK build, isolated
// worker group, signal handling and leak recovery). Select its entry point
// only in this launcher process, leaving the standard verify command intact.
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
      // Closing the window unwinds pending Playwright waits. Await the journey
      // itself, including any Vite or Electron startup, before disposing state.
      if (closeWindow)
        void closeWindow().catch((error) => errors.push(String(error)))
    })
  }
  const launch = async () => {
    signal.throwIfAborted()
    const root = resolve(import.meta.dir, '..')
    // A signal stops the build worker, which makes startDevSession reject after
    // reaping it. Scratch teardown waits for that instead of racing the build.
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
    // On Linux, Playwright launches Electron with extra stdio pipes that a
    // detached vela daemon inherits, so app.close() cannot observe stdio close
    // until stopDaemon runs after Electron itself exits cleanly.
    closeWindow = () =>
      (closing ??= (async () => {
        playwrightClose = app.close()
        playwrightClose.catch(() => {})
        const outcome = await withTimeout(
          Promise.race([
            playwrightClose.then(() => 'closed' as const),
            electronExited,
          ]),
          8000,
          'Electron close',
        )
        if (outcome !== 'closed') {
          assert(
            outcome.code === 0 && outcome.signal === null,
            `Electron exited with ${outcome.signal ?? outcome.code}`,
          )
        }
        if (electron.pid) await waitForExit(electron.pid, 5000)
      })())
    defer(async () => {
      if (!playwrightClose) return
      await withTimeout(playwrightClose, 5000, 'Playwright Electron cleanup')
    })
    defer(() =>
      stopDaemon({ agentDir: env.VELA_DIR, hostEnv: env, timeoutMs: 5000 }),
    )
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
      .getByRole('button', { name: 'New project', exact: true })
      .waitFor({ timeout: 60000 })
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
      // The supervisor needs the endpoint and identity records for recovery.
      const records = new Bun.Glob('**/daemon.{owner,pid,lock}').scanSync({
        cwd: env.VELA_DIR!,
        dot: true,
      })
      assert(records.next().done, `Unresolved daemon records in ${scratch}`)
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

const reply = [
  'Streaming preview',
  '```vela-ui',
  'const [n, setN] = useState(0)',
  'return (',
  '  <Stack>',
  '    <Text>Count {n}</Text>',
  '    <Button label="Increment" onClick={() => setN(n + 1)} />',
  '  </Stack>',
  ')',
  '```',
  '',
  '```ts',
  'const liveCode = 1183',
  '```',
  '',
  '```html',
  '<!doctype html><title>HTML preview</title><h1>HTML viewport</h1>',
  '```',
  '',
  '```jsx',
  'export default function Preview() {',
  '  return (',
  '    <main>',
  '      <h1>JSX viewport</h1>',
  '      <p>Responsive preview</p>',
  '    </main>',
  '  )',
  '}',
  '```',
  '',
  'Streaming complete',
].join('\n')

async function stream(page: Page, report: LiveRun['report']) {
  const composer = page.getByRole('textbox', {
    name: 'Message Vela in this project',
    exact: true,
  })
  await composer.fill('Show two previews and a counter')
  const samples = await page.evaluateHandle(() => {
    const counts = {
      before: 0,
      mounted: 0,
      sourceFlashes: 0,
      partialBacktickFlashes: 0,
      frame: 0,
      firstVisible: null as null | { width: number; height: number },
      firstFlash: null as null | string,
    }
    function sample() {
      const article = document.querySelector<HTMLElement>(
        '[data-role="assistant"]',
      )
      if (article) {
        const text = article.innerText
        const partialCodeEl = article.querySelector(
          'code[class*="language-ve"]:not([class*="language-vela-ui"])',
        )
        const sourceRaw = /`{3}|useState\(|<Stack>|<Button label=/.exec(text)
        if (sourceRaw) {
          counts.sourceFlashes++
          counts.firstFlash ??= text.slice(
            Math.max(0, sourceRaw.index - 40),
            sourceRaw.index + 40,
          )
        } else {
          // Catch 1-2 trailing backtick partials and unclosed ```ve fence headers (#1188).
          const partialTick = /`/.exec(text)
          if (partialTick || partialCodeEl) {
            counts.partialBacktickFlashes++
            counts.firstFlash ??= partialTick
              ? text.slice(
                  Math.max(0, partialTick.index - 40),
                  partialTick.index + 40,
                )
              : (partialCodeEl?.className ?? 'language-ve')
          }
        }
        if (article.dataset.streaming === 'true') {
          const button = article.querySelector('[data-vela-ui="Button"]')
          const box = button?.getBoundingClientRect()
          if (box && box.width > 0 && box.height > 0) {
            counts.mounted++
            counts.firstVisible ??= { width: box.width, height: box.height }
          } else if (!button && text.includes('Streaming preview'))
            counts.before++
        }
      }
      counts.frame = requestAnimationFrame(sample)
    }
    sample()
    return counts
  })
  await composer.press('Enter')
  const done = page
    .locator('[data-role="assistant"]:not([data-streaming])')
    .filter({ hasText: 'Streaming complete' })
  await done.waitFor({ timeout: 35000 })
  const result = await samples.evaluate(({ frame, ...counts }) => {
    cancelAnimationFrame(frame)
    return counts
  })
  report.stream = result
  assert(
    result.before > 1 && result.mounted > 1,
    'Missing active stream frames before or during widget mount',
  )
  assert.equal(
    result.sourceFlashes,
    0,
    `Raw fence or vela-ui source flashed: ${result.firstFlash}`,
  )
  if (result.partialBacktickFlashes > 0) {
    const msg = `#1188: ${result.partialBacktickFlashes} partial opening-backtick frame(s) flashed: ${result.firstFlash}`
    if (!process.argv.includes('--allow-known-1188')) throw Error(msg)
    report.status ??= 'DIAGNOSTIC'
    report.knownFenceFlash = msg
    console.warn(msg)
  }
  const increment = done.getByRole('button', { name: 'Increment' })
  const finalBox = await increment.boundingBox()
  assert(
    result.firstVisible &&
      finalBox &&
      finalBox.width > 0 &&
      finalBox.height > 0,
    'Widget never occupied visible space',
  )
  report.stream = { ...result, finalBox }
  await increment.click()
  await done.getByText('Count 1', { exact: true }).waitFor()
  report.counter = 1
}

async function typography(
  page: Page,
  report: LiveRun['report'],
  snapshot: LiveRun['snapshot'],
  surface: 'widget' | 'terminal',
) {
  const code =
    surface === 'terminal'
      ? page.locator('[data-terminal-visible=true] .xterm-rows')
      : page.locator('pre code').filter({ hasText: 'const liveCode' })
  const fonts = []
  for (const locale of ['en', 'zh-Hans', 'en'] as const) {
    await page.evaluate(
      (locale) => window.vela.savePreferences({ locale }),
      locale,
    )
    await page.waitForFunction(
      (locale) => document.documentElement.lang === locale,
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
    report[surface === 'terminal' ? 'terminalFonts' : 'fonts'] = fonts
    assert.match(family.split(',')[0]!, /mono|Menlo|Consolas/i)
    assert.equal(
      family,
      fonts[0]!.family,
      `${surface} font changed in ${locale}`,
    )
    if (locale === 'zh-Hans') await snapshot(`${surface}-zh-Hans`)
  }
}

async function surfaces(run: LiveRun) {
  const { env, scratch, launch, report, snapshot } = run
  const binary = Bun.which('hc')
  const core = binary ? startCore(run, env.HOME!, binary) : null
  const scenario = join(scratch, 'scenario.json')
  await Bun.write(
    scenario,
    JSON.stringify({
      chunkSize: 5,
      chunkDelayMs: 50,
      responses: [{ text: reply }],
      generate: [{ text: 'Preview' }],
    }),
  )
  env.VELA_MODEL = `faux:${scenario}`
  const page = await launch()
  await page.getByRole('button', { name: 'New project', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Folder path').fill(env.HOME!)
  await dialog.getByLabel('Name').fill('Previews')
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await page.getByText('Previews is ready.', { exact: true }).waitFor()
  await stream(page, report)
  await typography(page, report, snapshot, 'widget')
  await snapshot('widget')
  const measurements: Array<{
    kind: string
    mode: string
    width: number
    box: object
    drawer: object
  }> = []
  const known: string[] = []
  report.viewports = measurements
  for (const kind of ['html', 'jsx']) {
    const card = page
      .locator(`[data-artifact-card][data-artifact-kind="${kind}"]`)
      .first()
    await card.click()
    for (const mode of ['fill', 'mobile', 'tablet']) {
      await page.locator(`[data-artifact-viewport="${mode}"]`).click()
      await page
        .getByRole('button', { name: 'Expand inspector', exact: true })
        .waitFor()
      const stage = page.locator(`[data-artifact-viewport-stage="${mode}"]`)
      const iframe = stage.locator('iframe')
      // The sandbox has its own origin. Measure in the iframe's window, not the caption or outer CSS box.
      const heading = iframe
        .contentFrame()
        .getByRole('heading', { name: `${kind.toUpperCase()} viewport` })
      await heading.waitFor()
      const width = await heading.evaluate(
        (el) => el.ownerDocument.defaultView!.innerWidth,
      )
      const box = await iframe.boundingBox()
      const drawer = await stage.boundingBox()
      assert(box && drawer && box.height > 0 && box.width > 0)
      measurements.push({ kind, mode, width, box, drawer })
      if (mode === 'fill')
        assert(Math.abs(width - drawer.width) <= 2, `Fill mismatch: ${width}`)
      if (mode === 'mobile')
        assert(Math.abs(width - 390) <= 2, `Mobile mismatch: ${width}`)
      if (mode === 'tablet' && Math.abs(width - 768) > 2) {
        assert(
          width < 766 && Math.abs(width - (drawer.width - 34)) <= 2,
          `Unexpected Tablet width: ${width}`,
        )
        known.push(`${kind} Tablet ${width}px (expected 768 ± 2px)`)
      }
      await snapshot(`${kind}-${mode}`)
    }
  }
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
    await typography(page, report, snapshot, 'terminal')
    await snapshot('terminal')
  } else {
    report.terminalFonts = 'BLOCKED: hc missing'
    report.status = 'BLOCKED'
  }
  if (known.length) {
    const message = `#1171: ${known.join(', ')}`
    if (!process.argv.includes('--allow-known-1171')) throw Error(message)
    report.status ??= 'DIAGNOSTIC'
    report.knownIssue = message
    console.warn(message)
  }
}

if (import.meta.main) await managedScript('verify-surfaces-live')(surfaces)
