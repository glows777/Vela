import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import {
  assertZeroVelaDaemon,
  type LiveRun,
  managedScript,
  startCore,
} from './verify-electron-harness.ts'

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
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('button', { name: 'Agents & Models', exact: true })
    .click()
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
