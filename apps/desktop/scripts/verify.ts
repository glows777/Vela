import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { managedScript } from '../../../scripts/managed-script.ts'
import tokens from '../design/tokens.json'
import type { DesktopBridge } from '../src/shared/bridge.ts'
import { PRESET_TOKEN_OVERRIDES } from '../src/shared/theme-palette-tokens.ts'
import { type DevSession, startDevSession } from './dev-session.ts'
import { runQuitJourney } from './quit-journey.ts'
import { verificationEnv } from './verification-env.ts'
import { verifyControls } from './verify-controls.ts'
import { verifyPackagedScreenHost } from './verify-screen-host.ts'
import { verifyBundledFonts } from './verify-typography.ts'

declare global {
  interface Window {
    vela: DesktopBridge
  }
}

managedScript('verify')
delete process.env.VELA_DAEMON_SOCKET

const root = resolve(import.meta.dir, '..')
const packagedOption = process.argv.indexOf('--packaged')
const suiteOption = process.argv.indexOf('--suite')
const suite = suiteOption >= 0 ? process.argv[suiteOption + 1] : 'all'
if (
  suite !== 'all' &&
  suite !== 'core' &&
  suite !== 'startup' &&
  suite !== 'extended'
) {
  throw new Error(
    `Unknown --suite value "${suite}"; expected all, core, startup, or extended`,
  )
}

const evidence = process.env.VELA_DESKTOP_EVIDENCE!
await mkdir(evidence, { recursive: true })
const scratch = await realpath(
  await mkdtemp(resolve(tmpdir(), 'vela-desktop-')),
)
const home = resolve(scratch, 'home')
const data = await mkdtemp(resolve(scratch, 'vela-data-'))
const profile = resolve(scratch, 'user-data')
const repoDir = resolve(scratch, 'project-repo')
await Promise.all(
  [home, data, profile, repoDir].map((dir) => mkdir(dir, { recursive: true })),
)
await Bun.write(resolve(repoDir, 'keep.txt'), 'Keep this file\n')
await Bun.write(
  resolve(profile, 'desktop-preferences.json'),
  JSON.stringify({ locale: 'en' }),
)

const env: Record<string, string> = {
  ...verificationEnv(scratch),
  HOME: home,
  VELA_DIR: data,
  VELA_OFFLINE: '1',
  VELA_DESKTOP_DISABLE_NOTIFICATIONS: '1',
  LANG: 'en_US.UTF-8',
}

const checks: string[] = []
const errors: string[] = []
const teardownIssues: string[] = []
let devSession: DevSession | undefined

async function ensureDevSession(): Promise<DevSession> {
  if (!devSession) devSession = await startDevSession(root)
  return devSession
}

function assertZeroVelaDaemon(agentDir: string, context: string) {
  const listing = spawnSync('ps', ['-Aww', '-o', 'pid=,command='], {
    encoding: 'utf8',
  }).stdout
  const matches = listing
    .split('\n')
    .filter((line) => line.includes(`daemon.mjs --agent-dir ${agentDir}`))
  assert.deepEqual(
    matches,
    [],
    `${context}: single-core Desktop must spawn zero vela daemon processes`,
  )
  const records = new Bun.Glob('**/daemon.{owner,pid,lock}').scanSync({
    cwd: agentDir,
    dot: true,
  })
  assert(
    records.next().done,
    `${context}: single-core Desktop must not create daemon records in ${agentDir}`,
  )
}

function watch(page: Page) {
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`)
  })
}

async function snapshot(page: Page, name: string) {
  await page.screenshot({
    path: resolve(evidence, `${name}.png`),
    animations: 'disabled',
  })
}

async function rendererSafety(page: Page) {
  const globals = await page.evaluate(() => ({
    hasRequire: typeof (globalThis as Record<string, unknown>).require,
    hasProcess: typeof (globalThis as Record<string, unknown>).process,
    hasBuffer: typeof (globalThis as Record<string, unknown>).Buffer,
    hasVela: typeof window.vela,
    csp:
      document
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content') ?? '',
  }))
  assert.equal(globals.hasRequire, 'undefined')
  assert.equal(globals.hasProcess, 'undefined')
  assert.equal(globals.hasBuffer, 'undefined')
  assert.equal(globals.hasVela, 'object')
  assert(globals.csp.includes("default-src 'self'"))
  checks.push('Renderer sandbox, context isolation, and strict CSP verified.')
}

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  assert(overflow <= 1, `Horizontal overflow detected: ${overflow}px`)
}

const desktopSandbox = !(
  process.platform === 'linux' &&
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.VELA_DESKTOP_CI_NO_SANDBOX === '1'
)

async function launchDev(
  extraArgs: string[] = [],
  extraEnv: Record<string, string> = {},
  userDataDir = profile,
): Promise<{ app: ElectronApplication; page: Page }> {
  const session = await ensureDevSession()
  const app = await _electron.launch({
    executablePath: session.electronPath,
    chromiumSandbox: desktopSandbox,
    cwd: root,
    args: [root, `--user-data-dir=${userDataDir}`, ...extraArgs],
    env: { ...env, ...extraEnv },
    timeout: 45_000,
  })
  const page = await app.firstWindow({ timeout: 30_000 })
  page.setDefaultTimeout(30_000)
  watch(page)
  await page.waitForLoadState('networkidle')
  return { app, page }
}

async function closeApp(app: ElectronApplication) {
  const child = app.process()
  const exited = new Promise<void>((done, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      done()
      return
    }
    child.once('exit', (code, signal) => {
      if (code === 0) done()
      else reject(new Error(`Electron exited with ${signal ?? code}`))
    })
  })
  await Promise.race([app.close(), exited])
}

async function pick(
  page: Page,
  trigger: ReturnType<Page['getByRole']>,
  label: string,
) {
  await trigger.click()
  await page
    .getByRole('listbox')
    .getByRole('option', { name: label, exact: true })
    .click()
  assert.equal(await page.locator('select').count(), 0)
}

async function developmentCore() {
  const { app, page } = await launchDev()
  try {
    await page.getByRole('navigation', { name: 'Pages' }).waitFor()
    assertZeroVelaDaemon(data, 'developmentCore')
    await rendererSafety(page)
    await verifyBundledFonts(page)

    const minSize = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.getMinimumSize(),
    )
    assert.deepEqual(minSize, [800, 600])
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(800, 600),
    )
    await noOverflow(page)
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(1280, 800),
    )

    // Light & Dark Home evidence (CI desktop-verify-core d2-*.png artifact).
    await page.emulateMedia({ colorScheme: 'light' })
    await page.waitForFunction(
      (expected) =>
        getComputedStyle(document.documentElement)
          .getPropertyValue('--vela-ink')
          .trim() === expected,
      PRESET_TOKEN_OVERRIDES.mono.light['vela-ink'],
    )
    await snapshot(page, 'd2-home-light')

    await page.emulateMedia({ colorScheme: 'dark' })
    await page.waitForFunction(
      (expected) =>
        getComputedStyle(document.documentElement)
          .getPropertyValue('--vela-ink')
          .trim() === expected,
      PRESET_TOKEN_OVERRIDES.mono.dark['vela-ink'],
    )
    await snapshot(page, 'd2-home-dark')
    await page.emulateMedia({ colorScheme: null })

    // Settings › Appearance (theme + chat text size), General (High contrast), Agents & Models, About & Data.
    const sidebar = page.getByLabel('Sidebar')
    await sidebar.getByRole('button', { name: 'Settings', exact: true }).click()
    const settingsNav = page.getByRole('navigation', {
      name: 'Settings sections',
    })
    await settingsNav
      .getByRole('button', { name: 'Appearance', exact: true })
      .click()
    const themeGroup = page.getByRole('radiogroup', {
      name: 'Theme',
      exact: true,
    })
    assert.equal(
      await themeGroup
        .getByRole('radio', { name: 'Auto', exact: true })
        .isChecked(),
      true,
    )
    await themeGroup.getByText('Dark', { exact: true }).click()
    await page.waitForFunction(
      async () =>
        document.documentElement.dataset.theme === 'dark' &&
        (await window.vela.settings()).theme === 'dark',
    )
    await snapshot(page, 'd2-settings-dark')

    await settingsNav
      .getByRole('button', { name: 'General', exact: true })
      .click()
    const hcSwitch = page.locator('[data-high-contrast-switch="true"]')
    await hcSwitch.click()
    await page.waitForFunction(
      async () =>
        document.documentElement.dataset.theme === 'high-contrast' &&
        (await window.vela.settings()).theme === 'high-contrast',
    )
    await settingsNav
      .getByRole('button', { name: 'Appearance', exact: true })
      .click()
    await themeGroup.getByText('Auto', { exact: true }).click()
    await page.waitForFunction(
      async () =>
        document.documentElement.dataset.theme === undefined &&
        (await window.vela.settings()).theme === 'system',
    )
    await snapshot(page, 'd2-settings-light')

    const sizePicker = page.getByRole('combobox', {
      name: 'Chat text size',
      exact: true,
    })
    for (const [label, expected] of [
      ['Small', 'small'],
      ['Large', 'large'],
      ['XL', 'xl'],
      ['Default', 'default'],
    ] as const) {
      await pick(page, sizePicker, label)
      await page.waitForFunction(
        async (value) => (await window.vela.settings()).chatTextSize === value,
        expected,
      )
    }

    await settingsNav
      .getByRole('button', { name: 'Agents & Models', exact: true })
      .click()
    const modelsState = await page.evaluate(() =>
      window.vela.modelsConfig.getState(),
    )
    assert.equal(typeof modelsState.files.config, 'string')
    await settingsNav
      .getByRole('button', { name: 'About & Data', exact: true })
      .click()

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

    assertZeroVelaDaemon(data, 'developmentCore end')
    checks.push(
      'Core single-core verification passed: Home, Settings (General/Models Direct/Logs/About), Memory, Routines, themes, typography, and zero vela daemon.',
    )
  } finally {
    await closeApp(app)
  }
}

async function startupJourney() {
  const freshData = resolve(scratch, 'fresh-data')
  const freshProfile = resolve(scratch, 'fresh-profile')
  await Promise.all([
    mkdir(freshData, { recursive: true }),
    mkdir(freshProfile, { recursive: true }),
  ])
  await Bun.write(
    resolve(freshProfile, 'desktop-preferences.json'),
    JSON.stringify({ locale: 'en' }),
  )
  const { app, page } = await launchDev(
    [],
    { VELA_DIR: freshData },
    freshProfile,
  )
  try {
    // Single-core Desktop opens directly to Home on fresh VELA_DIR without a blocking daemon setup wizard.
    await page.getByRole('navigation', { name: 'Pages' }).waitFor()
    assertZeroVelaDaemon(freshData, 'startupJourney')
    await snapshot(page, 'startup-home')
    checks.push(
      'Cold start on fresh VELA_DIR opens Home directly with zero vela daemon processes.',
    )
  } finally {
    await closeApp(app)
  }
}

async function developmentExtended() {
  // 1. Specimen controls verification.
  const specimenProfile = resolve(scratch, 'specimen-profile')
  const specimen = await launchDev(['--vela-specimen'], {}, specimenProfile)
  try {
    checks.push(...(await verifyControls(specimen.page, evidence)))
  } finally {
    await closeApp(specimen.app)
  }

  // 2. Projects single-core lifecycle + zh-Hans i18n verification (d2-*.png + u1b-*.png).
  const extProfile = resolve(scratch, 'extended-profile')
  await mkdir(extProfile, { recursive: true })
  await Bun.write(
    resolve(extProfile, 'desktop-preferences.json'),
    JSON.stringify({ locale: 'en' }),
  )
  const { app, page } = await launchDev([], {}, extProfile)
  try {
    await page.getByRole('navigation', { name: 'Pages' }).waitFor()
    assertZeroVelaDaemon(data, 'developmentExtended')

    const created = await page.evaluate(
      async (path) =>
        window.vela.projects.createProject({
          name: 'Alpha Project',
          goal: 'Extended single-core verification',
          repos: [{ id: 'repo-1', path, machine: null, defaultBranch: 'main' }],
        }),
      repoDir,
    )
    await page.evaluate(async (slug) => {
      await window.vela.projects.library({
        action: 'upload',
        projectSlug: slug,
        relativePath: 'notes.md',
        content: '# Project Notes\nVerified without vela daemon.\n',
        encoding: 'utf8',
      })
      await window.vela.projects.instructions({
        action: 'write',
        projectSlug: slug,
        content: 'Always keep single-core clean.\n',
      })
      await window.vela.projects.memory({
        action: 'quickAdd',
        projectSlug: slug,
        text: 'Zero vela daemon processes confirmed.',
      })
    }, created.slug)

    const sidebar = page.getByLabel('Sidebar')
    await sidebar.getByRole('button', { name: /Alpha Project/ }).click()
    await page
      .getByRole('heading', { level: 1, name: 'Alpha Project', exact: true })
      .waitFor()
    const overviewBtn = page.getByRole('button', { name: /Overview/i }).first()
    if ((await overviewBtn.getAttribute('aria-pressed')) !== 'true') {
      await overviewBtn.click()
    }
    await page.getByRole('tab', { name: 'Library', exact: true }).click()
    await page.getByText('notes.md', { exact: true }).waitFor()

    await page.emulateMedia({ colorScheme: 'light' })
    await snapshot(page, 'd2-project-light')
    await page.emulateMedia({ colorScheme: 'dark' })
    await snapshot(page, 'd2-project-dark')
    await page.emulateMedia({ colorScheme: null })

    // Open 3-Tab Project Settings dialog and verify General / Memory / Repositories.
    await page.getByRole('button', { name: /Project settings/i }).click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    const settingsNav = dialog.getByRole('navigation', {
      name: 'Project settings sections',
    })
    for (const tab of ['General', 'Memory', 'Repositories']) {
      await settingsNav
        .getByRole('button', { name: tab, exact: true })
        .waitFor()
    }
    await settingsNav
      .getByRole('button', { name: 'Memory', exact: true })
      .click()
    await dialog
      .getByRole('textbox', { name: /Project instructions/i })
      .or(dialog.locator('textarea'))
      .first()
      .waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    // Switch to zh-Hans and capture u1b-*.png evidence required by CI desktop-verify-extended.
    await page.evaluate(() =>
      window.vela.savePreferences({ locale: 'zh-Hans' }),
    )
    await page.waitForFunction(
      () => document.documentElement.lang === 'zh-Hans',
    )
    await page.getByRole('button', { name: '首页', exact: true }).waitFor()
    await snapshot(page, 'u1b-project-zh-Hans')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await snapshot(page, 'u1b-settings-zh-Hans')
    await page.evaluate(() => window.vela.savePreferences({ locale: 'en' }))
    await page.waitForFunction(() => document.documentElement.lang === 'en')

    // Delete project and confirm files on disk remain untouched.
    await page.evaluate(
      (slug) => window.vela.projects.deleteProject({ projectSlug: slug }),
      created.slug,
    )
    assert.equal(
      await readFile(resolve(repoDir, 'keep.txt'), 'utf8'),
      'Keep this file\n',
    )
    assertZeroVelaDaemon(data, 'developmentExtended end')
    checks.push(
      'Extended verification passed: specimen controls, Projects lifecycle, Library, 3-Tab Settings, zh-Hans i18n, and disk-safe deletion.',
    )
  } finally {
    await closeApp(app)
  }
}

async function packaged(appPath: string) {
  const appRoot = resolve(appPath)
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--verify', '--deep', '--strict', appRoot])
    checks.push(
      'Packaged Vela.app passed deep, strict code signature verification.',
    )
  }
  const resources = resolve(
    appRoot,
    process.platform === 'darwin' ? 'Contents/Resources' : 'resources',
  )
  const executablePath = resolve(
    appRoot,
    process.platform === 'darwin' ? 'Contents/MacOS/Vela' : 'Vela',
  )
  if (process.platform === 'darwin') {
    const helper = resolve(
      resources,
      'app.asar.unpacked/.vite/build/native/darwin/prebuilds',
      `darwin-${process.arch}`,
      'darwin-platform.node',
    )
    execFileSync(
      executablePath,
      [
        '-e',
        `const helper = require(process.argv[1])
         for (const method of ['getFilePaths', 'getImage', 'getText']) {
           if (typeof helper[method] !== 'function') throw Error('Missing ' + method)
         }`,
        helper,
      ],
      {
        cwd: scratch,
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
        timeout: 10_000,
      },
    )
    checks.push(
      'Packaged CLI clipboard helper loads in Electron without workspace dependencies.',
    )
    const screenHost = await verifyPackagedScreenHost(resources)
    checks.push(
      `Packaged vela-screen-host (${screenHost.version} ${screenHost.platform}/${screenHost.arch}, ${screenHost.codecs.length} codecs) & vela-screen-control (${screenHost.control.version}, ${screenHost.control.capabilities.length} capabilities) verified.`,
    )
  }

  const app = await _electron.launch({
    executablePath,
    chromiumSandbox: desktopSandbox,
    args: [`--user-data-dir=${profile}`],
    env,
    timeout: 30_000,
  })
  try {
    const page = await app.firstWindow({ timeout: 30_000 })
    page.setDefaultTimeout(30_000)
    watch(page)
    await page.waitForLoadState('networkidle')
    await page.getByRole('navigation', { name: 'Pages' }).waitFor()
    assertZeroVelaDaemon(data, 'packaged')
    await rendererSafety(page)
    await verifyBundledFonts(page)

    assert.equal(await app.evaluate(({ app }) => app.getName()), 'Vela Test')
    assert.deepEqual(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.getMinimumSize(),
      ),
      [800, 600],
    )
    assert.equal(
      await app.evaluate(({ app }) => app.getPath('userData')),
      profile,
    )
    assert.deepEqual(
      await app.evaluate(() => ({
        home: process.env.HOME,
        nodeHome: process.getBuiltinModule('os').homedir(),
        data: process.env.VELA_DIR,
      })),
      { home, nodeHome: home, data },
      'Packaged Node main uses the scratch home and VELA_DIR',
    )

    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(800, 600),
    )
    await noOverflow(page)
    await snapshot(page, 'packaged-minimum')

    await page.emulateMedia({
      colorScheme: null,
      contrast: 'no-preference',
      forcedColors: 'none',
    })
    for (const theme of ['light', 'dark'] as const) {
      await app.evaluate(({ nativeTheme }, value) => {
        nativeTheme.themeSource = value
      }, theme)
      await page.waitForFunction(
        (expected) =>
          getComputedStyle(document.documentElement)
            .getPropertyValue('--vela-ink')
            .trim() === expected,
        PRESET_TOKEN_OVERRIDES.mono[theme]['vela-ink'],
      )
      await snapshot(page, `packaged-system-${theme}`)
    }
    await page.emulateMedia({ contrast: 'more' })
    await page.waitForFunction(
      (expected) =>
        getComputedStyle(document.documentElement)
          .getPropertyValue('--vela-ink')
          .trim() === expected,
      tokens.tokens['vela-ink']['high-contrast'],
    )
    await snapshot(page, 'packaged-system-high-contrast')

    // Verify packaged single-core RPCs work with zero vela daemon.
    const projects = await page.evaluate(() =>
      window.vela.projects.listProjects(),
    )
    assert(Array.isArray(projects))
    const models = await page.evaluate(() =>
      window.vela.modelsConfig.getState(),
    )
    assert.equal(typeof models.files.config, 'string')
    assertZeroVelaDaemon(data, 'packaged after IPC')

    // Verify packaged ASAR contents, unpacked helpers, licenses, docs, and bundle metadata.
    const asar = await import('@electron/asar')
    const files = asar.listPackage(resolve(resources, 'app.asar'), {
      isPack: false,
    })
    assert(
      (
        await stat(resolve(resources, 'app.asar.unpacked/.vite/build/cli.mjs'))
      ).isFile(),
      'Packaged app unpacks cli.mjs for bundled CLI',
    )
    assert.equal(
      files.some((file) => file.endsWith('/daemon.mjs')),
      false,
      'Packaged app does not ship retired daemon.mjs',
    )
    assert.equal(
      files.some((file) => file.endsWith('/guest.cjs')),
      false,
      'Packaged app does not ship retired Docker guest.cjs',
    )
    assert(
      files.some((file) => file.endsWith('/photon_rs_bg.wasm')),
      'Packaged SDK contains its image decoder',
    )
    assert.equal(
      files.some((file) => /specimen|preview/i.test(file)),
      false,
      'No specimen files in packaged app',
    )
    const licenses = await readdir(resources)
    assert(
      licenses.includes('Barlow-LICENSE.txt') &&
        licenses.includes('Geist-LICENSE.txt') &&
        licenses.includes('JapaneseFonts-LICENSE.txt') &&
        licenses.includes('LICENSE.md'),
    )
    assert(
      (await stat(resolve(resources, 'docs/sdk.md'))).isFile(),
      'Packaged app ships Vela docs directory in Resources',
    )
    const desktopManifest = JSON.parse(
      await readFile(resolve(root, 'package.json'), 'utf8'),
    ) as { version: string }
    assert.notEqual(desktopManifest.version, '0.0.0')
    assert.equal(
      await app.evaluate(({ app }) => app.getVersion()),
      desktopManifest.version,
    )
    if (process.platform === 'darwin') {
      const plistText = await readFile(
        resolve(appRoot, 'Contents/Info.plist'),
        'utf8',
      )
      const plistString = (key: string): string | undefined => {
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        return new RegExp(
          `<key>${escaped}</key>\\s*<string>([^<]*)</string>`,
        ).exec(plistText)?.[1]
      }
      assert.equal(
        plistString('CFBundleShortVersionString'),
        desktopManifest.version,
      )
      assert(plistString('NSHumanReadableCopyright')?.includes('glows777'))
      const bundleIconFile = plistString('CFBundleIconFile') ?? ''
      assert(bundleIconFile.length > 0)
      const iconFileName = bundleIconFile.endsWith('.icns')
        ? bundleIconFile
        : `${bundleIconFile}.icns`
      const [packagedIcns, sourceIcns] = await Promise.all([
        readFile(resolve(resources, iconFileName)),
        readFile(resolve(root, 'src/assets/icon.icns')),
      ])
      assert.equal(Buffer.compare(packagedIcns, sourceIcns), 0)
      assert((await stat(resolve(resources, 'icon.png'))).size > 0)
    }
    checks.push(
      'Packaged app passed single-core zero-daemon launch, themes, isolation, ASAR/license/icon checks.',
    )
  } finally {
    await closeApp(app)
  }
}

try {
  if (packagedOption >= 0) {
    const path = process.argv[packagedOption + 1]
    assert(path, 'Pass the packaged .app path')
    await packaged(resolve(root, '../..', path))
  } else {
    if (suite === 'all' || suite === 'core') await developmentCore()
    if (suite === 'all' || suite === 'startup') {
      await startupJourney()
      const session = await ensureDevSession()
      await runQuitJourney({
        root,
        evidence,
        devElectronPath: session.electronPath,
        checks,
      })
    }
    if (suite === 'all' || suite === 'extended') await developmentExtended()
  }
  assert.deepEqual(errors, [], 'No renderer console, page, or resource errors')
  assert.deepEqual(teardownIssues, [], 'Desktop teardown failed')
  await Bun.write(
    resolve(evidence, 'result.json'),
    JSON.stringify(
      { passed: true, checks, errors, teardownIssues, home, data, profile },
      null,
      2,
    ),
  )
  console.log(checks.join('\n'))
  if (!evidence.startsWith(`${process.env.VELA_TEST_ROOT}/`))
    console.log(`Evidence: ${evidence}`)
} catch (error) {
  const forgeLog = await readFile(resolve(evidence, 'forge.log'), 'utf8').catch(
    () => '',
  )
  if (forgeLog.trim()) console.error(`--- forge.log ---\n${forgeLog.trim()}`)
  if (errors.length)
    console.error(`--- renderer errors ---\n${errors.join('\n')}`)
  await Bun.write(
    resolve(evidence, 'result.json'),
    JSON.stringify(
      { passed: false, checks, errors, teardownIssues, failure: String(error) },
      null,
      2,
    ),
  )
  throw error
} finally {
  if (devSession) {
    await devSession.close().catch(() => {})
    devSession = undefined
  }
  const records = new Bun.Glob('**/daemon.{owner,pid,lock}').scanSync({
    cwd: scratch,
    dot: true,
  })
  if (records.next().done) await rm(scratch, { recursive: true })
}
