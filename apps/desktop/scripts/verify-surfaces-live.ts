/**
 * Live Electron surface verification orchestrator (`bun run desktop:verify:surfaces`).
 *
 * Delegates focused verification suites to `./surfaces/*` and runs the generic
 * bilingual (`en` + `zh-Hans`) narrow/default layout-invariant sweeper
 * (`./verify-layout-invariants.ts`).
 */

import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { ProjectChannelStore } from '../src/main/projects/channel-store.ts'
import {
  buildVerifyPdfBytes,
  verifyLibraryPdfRendered,
} from './surfaces/media-pdf.ts'
import { verifyProposalChipsAndStream } from './surfaces/proposals-stream.ts'
import { verifySidebarStatusMarkParity } from './surfaces/sidebar-parity.ts'
import { verifyTerminalTypography } from './surfaces/terminal-typography.ts'
import {
  assertZeroVelaDaemon,
  type LiveRun,
  managedScript,
  startCore,
} from './verify-electron-harness.ts'
import {
  assertSurfaceLayoutInvariants,
  sweepBilingualSurfaceInvariants,
} from './verify-layout-invariants.ts'

async function surfaces(run: LiveRun) {
  const { env, scratch, defer, launch, report, snapshot } = run
  const stubBin = join(scratch, 'stub-bin')
  await mkdir(stubBin, { recursive: true })
  const codexStub = join(stubBin, 'codex')
  await Bun.write(
    codexStub,
    [
      '#!/bin/sh',
      'stty -echo 2>/dev/null || true',
      'sleep 0.35',
      "printf '\\033]7501;state=idle:app=codex\\033\\\\\\n› Ask Codex anything\\n? for shortcuts\\n'",
      'while IFS= read -r _line; do',
      "  printf '\\033[2J\\033[H\\033]7501;state=working:app=codex\\033\\\\Working on task\\n'",
      'done',
      '',
    ].join('\n'),
  )
  chmodSync(codexStub, 0o755)
  env.PATH = `${stubBin}:${env.PATH ?? ''}`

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

  // Verify Projects creation, Library file browser, and 3-tab Project Settings.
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
    async ({ slug, pdfBase64 }) => {
      await window.vela.projects.library({
        action: 'upload',
        projectSlug: slug,
        relativePath: 'spec.md',
        content: '# Spec\nSingle-core library preview.\n',
        encoding: 'utf8',
      })
      await window.vela.projects.library({
        action: 'upload',
        projectSlug: slug,
        relativePath: 'brief.pdf',
        content: pdfBase64,
        encoding: 'base64',
      })
    },
    {
      slug: created.slug,
      pdfBase64: buildVerifyPdfBytes('VELA LIBRARY PDF LIVE').toString(
        'base64',
      ),
    },
  )

  // Seed real v3 Channel messages on disk (including a Thread -> Channel inter-agent message)
  // so real ProjectRuntime IPC + unified <Composer /> + collapsed inter-agent rows are verified live.
  const channelStore = new ProjectChannelStore({ agentDir: env.VELA_DIR! })
  await channelStore.appendMessage(created.slug, {
    target: 'channel',
    author: { kind: 'human' },
    content:
      'Verify Projects v3 unified composer and collapsed inter-agent rows.',
  })
  await channelStore.appendMessage(created.slug, {
    target: 'channel',
    author: { kind: 'coordinator' },
    content: 'Coordinator summary ready in the pure Channel message log.',
  })
  const relayMsg = await channelStore.appendMessage(created.slug, {
    target: 'channel',
    author: {
      kind: 'thread',
      threadId: 'th-verify',
      threadTitle: 'Auth Hardening',
    },
    content:
      'Inter-agent report from Auth Hardening thread — defaults collapsed until clicked.',
  })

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
  await page.locator('[data-library-activate="brief.pdf"]').click()
  const pdfModal = page.locator(
    `[data-project-artifact-modal="${created.slug}"]`,
  )
  await pdfModal.waitFor()
  await pdfModal.locator('[data-artifact-iframe="true"]').waitFor()
  const libraryPdfMetrics = await verifyLibraryPdfRendered(
    page,
    `[data-project-artifact-modal="${created.slug}"] [data-artifact-iframe="true"]`,
  )
  await snapshot('project-library-pdf')
  await page.keyboard.press('Escape')
  await pdfModal.waitFor({ state: 'hidden' })

  // Verify Projects v3 unified <Composer /> geometry & default-collapsed inter-agent message at default viewport
  const mainPane = page.locator(
    `[data-project-main-pane="${created.slug}"][data-project-main-mode="messages"]`,
  )
  await mainPane.waitFor()
  const relayRow = mainPane.locator(`[data-project-message="${relayMsg.id}"]`)
  await relayRow.waitFor()
  assert.equal(
    await relayRow.getAttribute('data-project-relay-collapsed'),
    'true',
    'Inter-agent Thread -> Channel message must default to collapsed',
  )
  const attachBtn = mainPane.locator('[data-project-composer-attach="true"]')
  const modelChip = mainPane.locator(
    '[data-project-composer-model-fallback="true"]',
  )
  await attachBtn.waitFor()
  await modelChip.waitFor()
  const v3Geometry = await mainPane.evaluate((pane) => {
    const stream = pane.querySelector<HTMLElement>(
      '[data-project-message-stream]',
    )
    const composer = pane
      .querySelector<HTMLElement>('[data-project-msg-input]')
      ?.closest<HTMLElement>('form')
    const attach = pane.querySelector<HTMLElement>(
      '[data-project-composer-attach="true"]',
    )
    const model = pane.querySelector<HTMLElement>(
      '[data-project-composer-model-fallback="true"]',
    )
    if (!stream || !composer || !attach || !model) return null
    const cRect = composer.getBoundingClientRect()
    const aRect = attach.getBoundingClientRect()
    const mRect = model.getBoundingClientRect()
    return {
      streamOverflow: stream.scrollWidth - stream.clientWidth,
      composerOverflow: composer.scrollWidth - composer.clientWidth,
      attachInside:
        aRect.top >= cRect.top - 1 && aRect.bottom <= cRect.bottom + 2,
      modelInside:
        mRect.top >= cRect.top - 1 && mRect.bottom <= cRect.bottom + 2,
      modelHeight: Math.round(mRect.height),
      composerHeight: Math.round(cRect.height),
    }
  })
  assert(v3Geometry, 'Expected unified Projects v3 composer geometry')
  assert(
    v3Geometry.streamOverflow <= 1 && v3Geometry.composerOverflow <= 1,
    `Unexpected Projects v3 overflow: ${JSON.stringify(v3Geometry)}`,
  )
  assert(
    v3Geometry.attachInside && v3Geometry.modelInside,
    `Composer controls clipped outside composer box: ${JSON.stringify(v3Geometry)}`,
  )
  await assertSurfaceLayoutInvariants(page, {
    surface: 'project-v3-en',
    locale: 'en',
    viewport: 'default',
  })
  await snapshot('project')

  // Expand the collapsed inter-agent row live and verify zh-Hans rendering too
  await mainPane.locator(`[data-project-relay-toggle="${relayMsg.id}"]`).click()
  assert.equal(
    await relayRow.getAttribute('data-project-relay-collapsed'),
    'false',
  )
  await page.evaluate(() => window.vela.savePreferences({ locale: 'zh-Hans' }))
  await page.waitForFunction(() => document.documentElement.lang === 'zh-Hans')
  await assertSurfaceLayoutInvariants(page, {
    surface: 'project-v3-zh-Hans',
    locale: 'zh-Hans',
    viewport: 'default',
  })
  await snapshot('project-v3-zh-Hans')
  await page.evaluate(() => window.vela.savePreferences({ locale: 'en' }))
  await page.waitForFunction(() => document.documentElement.lang === 'en')
  await mainPane.locator(`[data-project-relay-toggle="${relayMsg.id}"]`).click()
  assert.equal(
    await relayRow.getAttribute('data-project-relay-collapsed'),
    'true',
  )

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
  report.project = {
    slug: created.slug,
    libraryFile: 'spec.md',
    libraryPdf: libraryPdfMetrics,
    v3Geometry,
    relayMessageId: relayMsg.id,
  }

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

  // Generic bilingual (`en` + `zh-Hans`) narrow/default layout-invariant sweep across
  // Settings (`Appearance`, `About & Data`), narrow `Desktop updates` modal, and
  // `Project Settings › General` `ThinkingSlider` popover.
  report.layoutInvariants = await sweepBilingualSurfaceInvariants(page, {
    projectSlug: created.slug,
  })

  if (core) {
    await verifySidebarStatusMarkParity(
      page,
      core,
      repoDir,
      created.slug,
      report,
      snapshot,
      defer,
    )
    await verifyProposalChipsAndStream(
      page,
      core,
      scratch,
      run.evidence,
      env,
      created.slug,
      report,
      snapshot,
      defer,
    )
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
    await verifyTerminalTypography(page, report, snapshot)
    await snapshot('terminal')
  } else {
    report.terminalFonts = 'SKIPPED: hc not installed'
  }
  assertZeroVelaDaemon(env.VELA_DIR!)
  report.zeroVelaDaemon = true
}

if (import.meta.main) await managedScript('verify-surfaces-live')(surfaces)
