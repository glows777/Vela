import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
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
export interface LiveRun {
  scratch: string
  evidence: string
  env: Record<string, string>
  report: Record<string, unknown>
  defer: (cleanup: Cleanup) => void
  launch: () => Promise<Page>
  snapshot: (name: string) => Promise<void>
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
  const launch = async () => {
    const root = resolve(import.meta.dir, '..')
    const dev = await startDevSession(root)
    defer(dev.close)
    defer(() =>
      stopDaemon({ agentDir: env.VELA_DIR, hostEnv: env, timeoutMs: 5000 }),
    )
    const app = await _electron.launch({
      executablePath: dev.electronPath,
      cwd: root,
      args: [root, `--user-data-dir=${profile}`],
      env,
      timeout: 45000,
    })
    const electron = app.process()
    defer(async () => {
      try {
        await withTimeout(app.close(), 10000, 'Electron close')
      } catch (error) {
        electron.kill('SIGKILL')
        throw error
      }
    })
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
  const interrupt = Promise.withResolvers<never>()
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => interrupt.reject(Error(signal)))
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
    await Promise.race([
      journey({ env, report, evidence, scratch, defer, launch, snapshot }),
      interrupt.promise,
    ])
  } catch (error) {
    errors.push(String(error))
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
      await rm(scratch, { recursive: true, maxRetries: 3 })
      assert(!existsSync(scratch))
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
    const counts = { before: 0, mounted: 0, flashes: 0, frame: 0 }
    function sample() {
      const article = document.querySelector<HTMLElement>(
        '[data-role="assistant"]',
      )
      if (article) {
        if (
          /```vela-ui|useState\(|<Stack>|<Button label=/.test(article.innerText)
        )
          counts.flashes++
        if (article.dataset.streaming === 'true') {
          if (article.querySelector('[data-vela-ui="Button"]')) counts.mounted++
          else if (article.innerText.includes('Streaming preview'))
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
  assert.equal(result.flashes, 0, 'Raw vela-ui source flashed')
  await done.getByRole('button', { name: 'Increment' }).click()
  await done.getByText('Count 1', { exact: true }).waitFor()
  report.counter = 1
}

async function typography(
  page: Page,
  report: LiveRun['report'],
  snapshot: LiveRun['snapshot'],
) {
  const code = page.locator('pre code').filter({ hasText: 'const liveCode' })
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
    report.fonts = fonts
    assert.match(family.split(',')[0]!, /mono|Menlo|Consolas/i)
    assert.equal(family, fonts[0]!.family, `Code font changed in ${locale}`)
    if (locale === 'zh-Hans') await snapshot('widget-zh-Hans')
  }
}

async function surfaces({ env, scratch, launch, report, snapshot }: LiveRun) {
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
  await typography(page, report, snapshot)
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
      if (mode === 'tablet' && width < 766) {
        assert(
          Math.abs(width - (drawer.width - 34)) <= 2,
          `Unexpected Tablet width: ${width}`,
        )
        known.push(`${kind} Tablet ${width}px (expected >=766px)`)
      }
      await snapshot(`${kind}-${mode}`)
    }
  }
  if (known.length) {
    const message = `#1171: ${known.join(', ')}`
    if (!process.argv.includes('--allow-known-1171')) throw Error(message)
    report.status = 'DIAGNOSTIC'
    report.knownIssue = message
    console.warn(message)
  }
}

if (import.meta.main) await managedScript('verify-surfaces-live')(surfaces)
