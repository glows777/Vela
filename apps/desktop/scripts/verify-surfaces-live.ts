import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import type { Page } from 'playwright'
import { ProjectChannelStore } from '../src/main/projects/channel-store.ts'
import { ProjectStore } from '../src/main/projects/store.ts'
import type { ProjectThreadProposal } from '../src/shared/projects.ts'
import { PRESET_TOKEN_OVERRIDES } from '../src/shared/theme-palette-tokens.ts'
import {
  assertZeroVelaDaemon,
  type LiveRun,
  managedScript,
  startCore,
} from './verify-electron-harness.ts'

const PDF_VIEWER_EXTENSION_PREFIX =
  'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'

const ISSUE_1411_ZH_SUMMARY =
  '这是一段比较长的提议摘要，用来检查中文界面下标题是否被挤成竖排，以及展开和收起按钮是否显示为展开与收起。后面还有更多说明文字，确保超过一行的长度阈值，这样 More 按钮会出现。'

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  let crc = 0xffffffff
  for (const buf of [tag, data]) {
    for (const byte of buf) {
      crc ^= byte
      for (let i = 0; i < 8; i++) {
        crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
      }
    }
  }
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0)
  return Buffer.concat([len, tag, data, crcBuf])
}

function buildVerifyPngBase64(width: number, height: number): string {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rows: Buffer[] = []
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3)
    row[0] = 0
    for (let x = 0; x < width; x++) {
      const border = x < 3 || y < 3 || x >= width - 3 || y >= height - 3
      const band = y >= 22 && y <= 46 && x >= 14 && x <= width - 14
      const idx = 1 + x * 3
      row[idx] = border ? 45 : band ? 31 : 244
      row[idx + 1] = border ? 45 : band ? 122 : 241
      row[idx + 2] = border ? 48 : band ? 83 : 235
    }
    rows.push(row)
  }
  const idat = deflateSync(Buffer.concat(rows))
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}

function buildVerifyPdfBytes(text: string): Buffer {
  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
  ]
  const stream = `BT /F1 28 Tf 72 680 Td (${text}) Tj ET`
  objects.push(
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  )
  objects.push(
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  )
  let out = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'))
    out += obj
  }
  const xrefPos = Buffer.byteLength(out, 'utf8')
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(out, 'utf8')
}

async function verifyLibraryPdfRendered(
  page: Page,
  iframeSelector: string,
): Promise<{
  pageCount: number
  whiteRatio: number
  inkOnWhitePixels: number
}> {
  const deadline = Date.now() + 8_000
  let pageCount = 0
  while (Date.now() < deadline) {
    const extFrame = page
      .frames()
      .find((frame) => frame.url().startsWith(PDF_VIEWER_EXTENSION_PREFIX))
    if (extFrame) {
      const state = await extFrame
        .evaluate(() => {
          const viewer = document.querySelector('pdf-viewer') as {
            shadowRoot?: ShadowRoot | null
          } | null
          const sr = viewer?.shadowRoot
          const toolbar = sr?.querySelector('viewer-toolbar') as {
            shadowRoot?: ShadowRoot | null
          } | null
          const pageSelector = toolbar?.shadowRoot?.querySelector(
            'viewer-page-selector',
          ) as { docLength?: number; pageNo?: number } | null
          const errorDialog = sr?.querySelector('viewer-error-dialog')
          return {
            pageCount: Number(pageSelector?.docLength ?? 0),
            pageNo: Number(pageSelector?.pageNo ?? 0),
            hasErrorDialog: Boolean(errorDialog),
          }
        })
        .catch(() => ({ pageCount: 0, pageNo: 0, hasErrorDialog: false }))
      assert.equal(
        state.hasErrorDialog,
        false,
        'PDF viewer showed error dialog',
      )
      if (state.pageCount >= 1 && state.pageNo >= 1) {
        pageCount = state.pageCount
        break
      }
    }
    await Bun.sleep(60)
  }
  assert(pageCount >= 1, 'Library PDF viewer stayed blank (pageCount === 0)')
  const pngBuffer = await page.locator(iframeSelector).first().screenshot()
  const pixels = await page.evaluate(
    async (dataUrl) => {
      const img = new Image()
      await new Promise<void>((res, rej) => {
        img.onload = () => res()
        img.onerror = () => rej(new Error('Could not decode PDF screenshot'))
        img.src = dataUrl
      })
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      const startX = Math.floor(canvas.width * 0.25)
      const startY = Math.min(Math.floor(canvas.height * 0.18), 140)
      const sampleW = Math.max(1, canvas.width - startX - 10)
      const sampleH = Math.max(1, canvas.height - startY - 10)
      const { data } = ctx.getImageData(startX, startY, sampleW, sampleH)
      let total = 0
      let white = 0
      let minX = sampleW
      let maxX = 0
      let minY = sampleH
      let maxY = 0
      for (let y = 0; y < sampleH; y++) {
        for (let x = 0; x < sampleW; x++) {
          const i = (y * sampleW + x) * 4
          total++
          if (data[i]! > 235 && data[i + 1]! > 235 && data[i + 2]! > 235) {
            white++
            if (x < minX) minX = x
            if (x > maxX) maxX = x
            if (y < minY) minY = y
            if (y > maxY) maxY = y
          }
        }
      }
      let inkOnWhitePixels = 0
      if (white > 0 && maxX > minX + 10 && maxY > minY + 10) {
        for (let y = minY + 4; y < maxY - 4; y++) {
          for (let x = minX + 4; x < maxX - 4; x++) {
            const i = (y * sampleW + x) * 4
            if (data[i]! < 120 && data[i + 1]! < 120 && data[i + 2]! < 120) {
              inkOnWhitePixels++
            }
          }
        }
      }
      return { whiteRatio: total > 0 ? white / total : 0, inkOnWhitePixels }
    },
    `data:image/png;base64,${pngBuffer.toString('base64')}`,
  )
  assert(
    pixels.whiteRatio > 0.2 && pixels.inkOnWhitePixels > 20,
    `Library PDF iframe did not paint page content: ${JSON.stringify(pixels)}`,
  )
  return { pageCount, ...pixels }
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

async function sidebarStatusMarkParity(
  page: Page,
  core: NonNullable<ReturnType<typeof startCore>>,
  repoDir: string,
  idleProjectSlug: string,
  report: LiveRun['report'],
  snapshot: LiveRun['snapshot'],
  defer: LiveRun['defer'],
) {
  const createdTerminals: string[] = []
  const spawnOscTerminal = (oscPayload: string, labels: string[]): string => {
    const script = `printf '\\033]7501;${oscPayload}\\033\\\\' && exec cat`
    const { address } = JSON.parse(
      core.hc(
        'run',
        '--bg',
        '--no-parent',
        '--cwd',
        repoDir,
        '--',
        '/bin/sh',
        '-c',
        script,
      ),
    ) as { address: string }
    createdTerminals.push(address)
    if (labels.length > 0) core.hc('label', address, ...labels)
    return address
  }

  try {
    const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')
    const specs = [
      {
        state: 'blocked' as const,
        osc: `state=blocked:kind=permission:msg=${b64('Allow?')}:app=claude`,
        agentTitle: 'Agent Blocked',
        projectName: 'Alpha Blocked',
        expectedSize: 13,
      },
      {
        state: 'working' as const,
        osc: `state=working:kind=command:msg=${b64('Running tests')}:app=codex`,
        agentTitle: 'Agent Working',
        projectName: 'Beta Working',
        expectedSize: 13,
      },
      {
        state: 'thinking' as const,
        osc: 'state=working:app=agy',
        agentTitle: 'Agent Thinking',
        projectName: 'Delta Thinking',
        expectedSize: 12,
      },
    ]

    const agentAddrs: Record<string, string> = {}
    const projectSlugs: Record<string, string> = {}

    for (const spec of specs) {
      agentAddrs[spec.state] = spawnOscTerminal(spec.osc, [
        'vela.gui=1',
        `vela.title=${spec.agentTitle}`,
        'herdr.space=sp-parity',
      ])
      const proj = await page.evaluate(
        async ({ name, path }) =>
          window.vela.projects.createProject({
            name,
            goal: 'Pack A sidebar parity',
            repos: [{ id: 'r1', path, machine: null, defaultBranch: 'main' }],
          }),
        { name: spec.projectName, path: repoDir },
      )
      projectSlugs[spec.state] = proj.slug
      const projTermAddr = spawnOscTerminal(spec.osc, ['vela.gui=1'])
      await page.evaluate(
        async ({ slug, addr, title }) =>
          window.vela.projects.adoptTerminal({
            projectSlug: slug,
            terminalAddress: addr,
            title,
          }),
        {
          slug: proj.slug,
          addr: projTermAddr,
          title: `${spec.projectName} Th`,
        },
      )
    }

    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Home', exact: true })
      .click()

    for (const spec of specs) {
      await page
        .locator(
          `[data-sidebar-project="${projectSlugs[spec.state]}"][data-project-status-mark="${spec.state}"] [data-status-mark="${spec.state}"]`,
        )
        .waitFor({ timeout: 15_000 })
      await page
        .locator(
          `[data-herdr-row="${agentAddrs[spec.state]}"] [data-agent-status="${spec.state}"] [data-status-mark="${spec.state}"]`,
        )
        .waitFor({ timeout: 15_000 })
    }
    await page
      .locator(
        `[data-sidebar-project="${idleProjectSlug}"][data-project-status-mark="idle"]`,
      )
      .waitFor({ timeout: 10_000 })

    const parityByTheme: Record<string, unknown> = {}
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await page.waitForFunction(
        (expected) =>
          getComputedStyle(document.documentElement)
            .getPropertyValue('--vela-ink')
            .trim() === expected,
        PRESET_TOKEN_OVERRIDES.mono[theme]['vela-ink'],
      )

      const measured = await page.evaluate(
        ({ slugs, addrs, idleSlug }) => {
          const measureMark = (btn: HTMLElement | null) => {
            if (!btn) return null
            const mark = btn.querySelector<HTMLElement>('[data-status-mark]')
            if (!mark) return null
            const visual = mark.querySelector<HTMLElement | SVGElement>(
              'svg, .vela-thinking-mark',
            )
            // Measure the untransformed [data-status-mark] inline-flex wrapper rather than
            // the inner spinning <svg>, whose rotated bounding box varies 13..18px mid-frame.
            const rect = mark.getBoundingClientRect()
            const colorSource =
              mark.querySelector<HTMLElement>('.vela-thinking-mark') ?? mark
            return {
              state: mark.getAttribute('data-status-mark'),
              hasVisual: Boolean(visual),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              color: getComputedStyle(colorSource).color,
              overflowPx: Math.max(0, btn.scrollWidth - btn.clientWidth),
            }
          }
          const sidebarPanel = document.querySelector<HTMLElement>(
            '.vela-sidebar-panel',
          )
          const projectsSection = document.querySelector<HTMLElement>(
            '[data-sidebar-projects="true"]',
          )
          const idleBtn = document.querySelector<HTMLElement>(
            `[data-sidebar-project="${idleSlug}"]`,
          )
          const pairs: Record<
            string,
            {
              project: ReturnType<typeof measureMark>
              agent: ReturnType<typeof measureMark>
            }
          > = {}
          for (const state of ['blocked', 'working', 'thinking'] as const) {
            pairs[state] = {
              project: measureMark(
                document.querySelector<HTMLElement>(
                  `[data-sidebar-project="${slugs[state]}"]`,
                ),
              ),
              agent: measureMark(
                document.querySelector<HTMLElement>(
                  `[data-herdr-row="${addrs[state]}"] button`,
                ),
              ),
            }
          }
          return {
            pairs,
            idleHasMark: Boolean(idleBtn?.querySelector('[data-status-mark]')),
            legacyCount: document.querySelectorAll(
              '[data-project-waiting-badge], [data-project-working-dot]',
            ).length,
            sidebarOverflowPx: sidebarPanel
              ? Math.max(0, sidebarPanel.scrollWidth - sidebarPanel.clientWidth)
              : -1,
            projectsSectionOverflowPx: projectsSection
              ? Math.max(
                  0,
                  projectsSection.scrollWidth - projectsSection.clientWidth,
                )
              : -1,
          }
        },
        { slugs: projectSlugs, addrs: agentAddrs, idleSlug: idleProjectSlug },
      )

      assert.equal(
        measured.legacyCount,
        0,
        `Legacy project badge/dot found in ${theme}`,
      )
      assert.equal(
        measured.idleHasMark,
        false,
        `Idle project must not render a status mark in ${theme}`,
      )
      assert(
        measured.sidebarOverflowPx <= 1,
        `Sidebar overflow in ${theme}: ${measured.sidebarOverflowPx}px`,
      )
      for (const spec of specs) {
        const pair = measured.pairs[spec.state]!
        assert(pair.project && pair.agent, `Missing ${spec.state} in ${theme}`)
        assert(pair.project.hasVisual && pair.agent.hasVisual)
        assert.equal(pair.project.state, spec.state)
        assert.equal(pair.agent.state, spec.state)
        assert.equal(pair.project.width, spec.expectedSize)
        assert.equal(pair.agent.width, spec.expectedSize)
        assert.equal(pair.project.height, spec.expectedSize)
        assert.equal(pair.agent.height, spec.expectedSize)
        assert.equal(
          pair.project.color,
          pair.agent.color,
          `Color mismatch for ${spec.state} in ${theme}: project=${pair.project.color} agent=${pair.agent.color}`,
        )
        assert(pair.project.overflowPx <= 1)
        assert(pair.agent.overflowPx <= 1)
      }
      parityByTheme[theme] = measured
    }

    await page.emulateMedia({ colorScheme: null })
    await snapshot('sidebar-pack-a')
    report.sidebarStatusMarkParity = parityByTheme
  } finally {
    const cleanupFailures: string[] = []
    for (const addr of createdTerminals) {
      try {
        core.hc('kill', addr)
      } catch (error) {
        cleanupFailures.push(`kill ${addr}: ${String(error)}`)
      }
    }
    if (cleanupFailures.length > 0) {
      const failure = new Error(
        `sidebarStatusMarkParity terminal cleanup failed: ${cleanupFailures.join('; ')}`,
      )
      defer(async () => {
        throw failure
      })
    }
  }
}

async function seedLiveProposal(
  agentDir: string,
  slug: string,
  input: {
    id: string
    summary: string
    proposals: Array<{
      id: string
      title: string
      description?: string
      prompt?: string
      repoId?: string
      engine?: { engine: 'claude' | 'codex' | 'agy' | 'pi' | 'vela' }
    }>
  },
): Promise<ProjectThreadProposal> {
  const now = Date.now()
  const proposal: ProjectThreadProposal = {
    id: input.id,
    projectSlug: slug,
    summary: input.summary,
    status: 'pending',
    items: input.proposals.map((item) => ({
      ...item,
      status: 'pending' as const,
    })),
    createdAt: now,
    updatedAt: now,
  }
  const store = new ProjectStore({ agentDir })
  await store.mutateProposals(slug, (existing) => ({
    next: [...existing, proposal],
    result: undefined,
  }))
  const channelStore = new ProjectChannelStore({ agentDir })
  await channelStore.appendMessage(slug, {
    target: 'channel',
    author: { kind: 'coordinator' },
    content: '',
    proposalId: proposal.id,
  })
  return proposal
}

async function proposalChipsAndSummary(
  page: Page,
  core: NonNullable<ReturnType<typeof startCore>>,
  scratch: string,
  evidence: string,
  env: Record<string, string>,
  otherProjectSlug: string,
  report: LiveRun['report'],
  snapshot: LiveRun['snapshot'],
  defer: LiveRun['defer'],
) {
  assert.equal(
    ISSUE_1411_ZH_SUMMARY.length,
    89,
    'Expected exact 89-char zh-Hans summary (< 96 chars)',
  )
  const gitRepoDir = join(scratch, 'proposal-repo')
  await mkdir(gitRepoDir, { recursive: true })
  const gitEnv = { ...env, LC_ALL: 'C' }
  const runGit = (...args: string[]) =>
    execFileSync('git', args, { cwd: gitRepoDir, env: gitEnv })
  runGit('init', '-b', 'main')
  runGit('config', 'user.email', 'verify@vela.local')
  runGit('config', 'user.name', 'Vela Verify')
  await Bun.write(join(gitRepoDir, 'README.md'), '# Proposal Chips Verify\n')
  runGit('add', 'README.md')
  runGit('commit', '-m', 'init')

  let createdSlug: string | null = null
  try {
    await page.evaluate(() =>
      window.vela.savePreferences({ locale: 'zh-Hans' }),
    )
    await page.waitForFunction(
      () => document.documentElement.lang === 'zh-Hans',
    )

    const proj = await page.evaluate(
      async (path) =>
        window.vela.projects.createProject({
          name: 'Proposal Chips',
          goal: 'Verify #1411 summary toggle and immediate settled chip navigation',
          repos: [{ id: 'r1', path, machine: null, defaultBranch: 'main' }],
          engineDefaults: {
            coordinator: { engine: 'codex' },
            defaultThread: { engine: 'codex' },
          },
        }),
      gitRepoDir,
    )
    createdSlug = proj.slug

    // 1. Short 1-line summary must NOT render a toggle button
    const shortProp = await seedLiveProposal(env.VELA_DIR!, proj.slug, {
      id: 'prop_verify_short',
      summary: '单行摘要检查',
      proposals: [
        {
          id: 'pitem_verify_short_1',
          title: 'Short Summary Check',
          description: 'Verify a single-line summary shows no toggle.',
          prompt: 'Short check',
          repoId: 'r1',
          engine: { engine: 'codex' },
        },
      ],
    })

    await page.locator(`[data-sidebar-project="${proj.slug}"]`).click()
    await page.locator(`[data-project-workspace="${proj.slug}"]`).waitFor()

    const shortCard = page.locator(
      `[data-propose-threads-card="${shortProp.id}"]`,
    )
    await shortCard.waitFor()
    const shortMetrics = await shortCard
      .locator('[data-proposal-summary="true"]')
      .evaluate((el) => ({
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      }))
    assert(
      shortMetrics.scrollHeight <= shortMetrics.clientHeight + 1,
      `Expected short summary to fit on 1 line: ${JSON.stringify(shortMetrics)}`,
    )
    assert.equal(
      await shortCard.locator('[data-proposal-summary-toggle]').count(),
      0,
      'Short 1-line summary must not render a toggle button',
    )
    await page.evaluate(
      async ({ slug, proposalId }) =>
        window.vela.projects.dismissProposedThread({
          projectSlug: slug,
          proposalId,
        }),
      { slug: proj.slug, proposalId: shortProp.id },
    )
    await shortCard.waitFor({ state: 'hidden' })

    // 2. Visually clamped 89-char zh-Hans summary (< 96 chars) MUST expose 展开 / 收起
    const longProp = await seedLiveProposal(env.VELA_DIR!, proj.slug, {
      id: 'prop_verify_long',
      summary: ISSUE_1411_ZH_SUMMARY,
      proposals: [
        {
          id: 'pitem_verify_long_1',
          title: 'Open Me',
          description: 'Verify immediate chip click after Start all.',
          prompt: 'Open Me verification task',
          repoId: 'r1',
          engine: { engine: 'codex' },
        },
        {
          id: 'pitem_verify_long_2',
          title: 'Immediate Alpha',
          description: 'Verify Overview lists newly started threads.',
          prompt: 'Immediate Alpha verification task',
          repoId: 'r1',
          engine: { engine: 'codex' },
        },
      ],
    })
    await page.locator(`[data-sidebar-project="${otherProjectSlug}"]`).click()
    await page
      .locator(`[data-project-workspace="${otherProjectSlug}"]`)
      .waitFor()
    await page.locator(`[data-sidebar-project="${proj.slug}"]`).click()
    await page.locator(`[data-project-workspace="${proj.slug}"]`).waitFor()
    const longCard = page.locator(
      `[data-propose-threads-card="${longProp.id}"]`,
    )
    await longCard.waitFor()
    const summaryEl = longCard.locator('[data-proposal-summary="true"]')
    const toggleBtn = longCard.locator(
      `[data-proposal-summary-toggle="${longProp.id}"]`,
    )
    await toggleBtn.waitFor()
    const clampedMetrics = await summaryEl.evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }))
    assert(
      clampedMetrics.scrollHeight > clampedMetrics.clientHeight + 1,
      `Expected 89-char zh-Hans summary to clamp visually: ${JSON.stringify(clampedMetrics)}`,
    )
    assert.equal((await toggleBtn.innerText()).trim(), '展开')
    assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false')

    await toggleBtn.click()
    assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true')
    assert.equal((await toggleBtn.innerText()).trim(), '收起')
    const expandedHeight = await summaryEl.evaluate((el) => el.clientHeight)
    assert(
      expandedHeight > clampedMetrics.clientHeight + 4,
      `Expected expanded summary height (${expandedHeight}) > clamped (${clampedMetrics.clientHeight})`,
    )
    await toggleBtn.click()
    assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false')
    assert.equal((await toggleBtn.innerText()).trim(), '展开')
    const collapsedHeight = await summaryEl.evaluate((el) => el.clientHeight)
    assert(
      collapsedHeight <= clampedMetrics.clientHeight + 1,
      `Expected collapsed summary height (${collapsedHeight}) <= clamped (${clampedMetrics.clientHeight})`,
    )
    await snapshot('proposal-summary-zh-Hans')

    // 3. Start 2 threads -> immediately click a settled chip WITHOUT leaving or reloading the project
    await longCard.locator(`[data-proposal-start-all="${longProp.id}"]`).click()
    const settledCard = page.locator(
      `[data-propose-threads-card="${longProp.id}"][data-proposal-settled-compact="true"]`,
    )
    await settledCard.waitFor({ timeout: 20_000 })
    const chips = settledCard.locator('[data-proposal-open]')
    assert.equal(await chips.count(), 2, 'Expected 2 clickable settled chips')
    const firstThreadId = await chips.nth(0).getAttribute('data-proposal-open')
    const secondThreadId = await chips.nth(1).getAttribute('data-proposal-open')
    assert(firstThreadId && secondThreadId, 'Settled chips missing thread IDs')

    // Overview MUST already list both newly started threads without leaving the project
    await page
      .locator(`[data-thread-row="${firstThreadId}"]`)
      .waitFor({ timeout: 5_000 })
    await page
      .locator(`[data-thread-row="${secondThreadId}"]`)
      .waitFor({ timeout: 5_000 })

    // Immediately click the first settled chip -> ThreadDrilldown opens right away
    await chips.first().click()
    const drilldown = page.locator(
      `[data-project-thread-drilldown="${firstThreadId}"]`,
    )
    await drilldown.waitFor({ timeout: 5_000 })
    assert(
      (await drilldown.innerText()).includes('Open Me'),
      'Expected ThreadDrilldown for clicked settled chip "Open Me"',
    )

    // Verify Issue #1445: freshly started working empty Thread renders ZERO legacy hint card,
    // keeps empty message stream cleanly blank while working, and preserves [Messages | Session] toggle.
    assert.equal(
      await drilldown.locator('[data-project-legacy-history-hint]').count(),
      0,
      'Expected zero obsolete legacy history hint cards in working empty Thread',
    )
    assert.equal(
      await drilldown.locator('[data-project-message-empty="true"]').count(),
      0,
      'Expected cleanly blank stream canvas while newly started Thread is working',
    )
    await snapshot('project-thread-empty-working')
    await drilldown
      .locator(`[data-project-mode-switch="thread:${firstThreadId}"] label`)
      .nth(1)
      .click()
    await page
      .locator(
        `[data-project-thread-drilldown="${firstThreadId}"][data-thread-drilldown-mode="session"]`,
      )
      .waitFor({ timeout: 5_000 })
    await page
      .locator(`[data-project-mode-switch="thread:${firstThreadId}"] label`)
      .nth(0)
      .click()
    await page
      .locator(
        `[data-project-thread-drilldown="${firstThreadId}"][data-thread-drilldown-mode="messages"]`,
      )
      .waitFor({ timeout: 5_000 })

    // 4. Verify Issue #1440 (1A + 2A + 3A): real human image upload -> Lightbox, bold/bullet inline Thread Pill
    //    optical vertical alignment (`<= 1.5px` delta vs adjacent CJK/`→`), consecutive Coordinator divider,
    //    Silent badge, hover 3A output chip tooltip, and hover MessageActionBar Reply/Quote.
    const verifyPngBase64 = buildVerifyPngBase64(180, 112)
    const verifyPngSize = Buffer.from(verifyPngBase64, 'base64').byteLength
    const humanSendRes = await page.evaluate(
      async ({ slug, dataBase64, size }) =>
        window.vela.projects.sendMessage({
          projectSlug: slug,
          target: 'channel',
          content: '这里也太丑了吧？看看图片和行内 pill 的对齐效果',
          attachments: [
            {
              name: 'image-6.png',
              mimeType: 'image/png',
              isImage: true,
              size,
              dataBase64,
            },
          ],
        }),
      { slug: proj.slug, dataBase64: verifyPngBase64, size: verifyPngSize },
    )
    const humanImageMsg = humanSendRes.message
    assert(
      humanImageMsg,
      'Expected human image message to persist immediately when channel is idle',
    )
    const verifyChannelStore = new ProjectChannelStore({
      agentDir: env.VELA_DIR!,
    })
    const coordPillMsg = await verifyChannelStore.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'coordinator' },
      content: [
        '已收到截图，按 `1A + 2A + 3A` 并行推进：',
        '',
        `- **已立刻建单**：#1433 → **[[thread:${firstThreadId}|Open Me]]**（与手上 3 条线程零文件冲突）`,
        `- **并行线程**：[[thread:${secondThreadId}|Immediate Alpha]] 正在处理测试，反引号 \`[[thread:not-a-pill]]\` 保持原文。`,
      ].join('\n'),
      attachedOutputs: [
        {
          kind: 'url',
          label: 'PR #1437 · Effort Popover',
          pathOrUrl: 'https://github.com/glows777/Vela/pull/1437',
          description:
            'Adapts effort quick-popover width and prevents label overlap',
        },
        {
          kind: 'file',
          label: 'README.md',
          pathOrUrl: join(gitRepoDir, 'README.md'),
          description: 'Primary repository readme file',
        },
      ],
    })
    const coordSilentMsg = await verifyChannelStore.appendMessage(proj.slug, {
      target: 'channel',
      author: { kind: 'coordinator' },
      content: 'PR #1432 已合入，状态同步完成。',
      notify: false,
    })
    const coordConsecutiveMsg = await verifyChannelStore.appendMessage(
      proj.slug,
      {
        target: 'channel',
        author: { kind: 'coordinator' },
        content:
          '连续两条 Coordinator 回复之间用极细 hairline 分隔，层次清晰。',
      },
    )

    // Re-enter the project so ProjectRuntime reloads and projects channel/messages.jsonl cleanly
    await page.getByRole('button', { name: '首页', exact: true }).click()
    await page.locator(`[data-sidebar-project="${proj.slug}"]`).click()
    const streamPane = page.locator(
      `[data-project-main-pane="${proj.slug}"][data-project-main-mode="messages"]`,
    )
    await streamPane.waitFor()

    const coordPillRow = streamPane.locator(
      `[data-project-message="${coordPillMsg.id}"]`,
    )
    await coordPillRow.waitFor({ timeout: 8_000 })
    const coordPillText = await coordPillRow.innerText()
    assert(
      !coordPillText.includes('→ **') && !coordPillText.includes('**（与手上'),
      `Expected zero stray ** around bold inline thread pill, got: ${coordPillText}`,
    )

    // Measure real Electron Chromium optical vertical alignment of 2A Thread Pill vs adjacent `→` / `（与手上`
    const firstBulletPill = coordPillRow.locator(
      `[data-project-thread-pill="${firstThreadId}"]`,
    )
    await firstBulletPill.waitFor()
    const pillAlignment = await coordPillRow.evaluate((row, threadId) => {
      const pill = row.querySelector<HTMLElement>(
        `[data-project-thread-pill="${threadId}"]`,
      )
      const li = pill?.closest('li')
      if (!pill || !li) return null
      const pillRect = pill.getBoundingClientRect()
      const pillLabel = pill.querySelector<HTMLElement>('span:last-of-type')
      const pillLabelRect = pillLabel?.getBoundingClientRect() ?? pillRect
      const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT)
      let beforeRect: DOMRect | null = null
      let afterRect: DOMRect | null = null
      let node = walker.nextNode()
      while (node) {
        if (!pill.contains(node) && node.textContent) {
          const text = node.textContent
          const arrowIdx = text.indexOf('→')
          if (arrowIdx >= 0) {
            const range = document.createRange()
            range.setStart(node, arrowIdx)
            range.setEnd(node, arrowIdx + 1)
            beforeRect = range.getBoundingClientRect()
          }
          const cjkIdx = text.indexOf('（与手上')
          if (cjkIdx >= 0) {
            const range = document.createRange()
            range.setStart(node, cjkIdx)
            range.setEnd(node, cjkIdx + 4)
            afterRect = range.getBoundingClientRect()
          }
        }
        node = walker.nextNode()
      }
      if (!beforeRect || !afterRect) return null
      const pillCenterY = (pillRect.top + pillRect.bottom) / 2
      const pillLabelCenterY = (pillLabelRect.top + pillLabelRect.bottom) / 2
      const textCenterY =
        ((beforeRect.top + beforeRect.bottom) / 2 +
          (afterRect.top + afterRect.bottom) / 2) /
        2
      return {
        pillTop: Number(pillRect.top.toFixed(2)),
        pillBottom: Number(pillRect.bottom.toFixed(2)),
        pillHeight: Number(pillRect.height.toFixed(2)),
        pillCenterY: Number(pillCenterY.toFixed(2)),
        pillLabelCenterY: Number(pillLabelCenterY.toFixed(2)),
        beforeCenterY: Number(
          ((beforeRect.top + beforeRect.bottom) / 2).toFixed(2),
        ),
        afterCenterY: Number(
          ((afterRect.top + afterRect.bottom) / 2).toFixed(2),
        ),
        textCenterY: Number(textCenterY.toFixed(2)),
        deltaY: Number((pillCenterY - textCenterY).toFixed(2)),
        labelDeltaY: Number((pillLabelCenterY - textCenterY).toFixed(2)),
        sameLine:
          Math.abs(pillCenterY - (beforeRect.top + beforeRect.bottom) / 2) <
            8 &&
          Math.abs(pillCenterY - (afterRect.top + afterRect.bottom) / 2) < 8,
      }
    }, firstThreadId)
    assert(
      pillAlignment,
      'Expected inline bullet 2A thread pill and adjacent CJK/arrow text nodes inside <li>',
    )
    assert(
      pillAlignment.sameLine,
      `2A thread pill broke onto a separate line: ${JSON.stringify(pillAlignment)}`,
    )
    assert(
      Math.abs(pillAlignment.deltaY) <= 1.0,
      `2A thread pill vertical center offset (${pillAlignment.deltaY}px) exceeded 1.0px bar: ${JSON.stringify(pillAlignment)}`,
    )

    // Verify 1A Silent badge + consecutive-agent hairline divider strictly between consecutive Coordinator turns
    const silentRow = streamPane.locator(
      `[data-project-message="${coordSilentMsg.id}"]`,
    )
    const consecutiveRow = streamPane.locator(
      `[data-project-message="${coordConsecutiveMsg.id}"]`,
    )
    await silentRow.locator('[data-project-message-silent="true"]').waitFor()
    assert.equal(
      await coordPillRow.getAttribute('data-consecutive-agent'),
      null,
      'Coordinator row after human message must not have consecutive divider',
    )
    assert.equal(
      await silentRow.getAttribute('data-consecutive-agent'),
      'true',
      'Second consecutive Coordinator turn must carry data-consecutive-agent="true"',
    )
    assert.equal(
      await consecutiveRow.getAttribute('data-consecutive-agent'),
      'true',
      'Third consecutive Coordinator turn must carry data-consecutive-agent="true"',
    )

    // Verify human uploaded raster image renders real <ImagePreview> thumbnail + click-to-Lightbox
    const humanRow = streamPane.locator(
      `[data-project-message="${humanImageMsg.id}"]`,
    )
    const imageBtn = humanRow.locator('[data-project-image-preview="true"]')
    await imageBtn.waitFor({ timeout: 8_000 })
    const thumbImg = imageBtn.locator('img').first()
    await thumbImg.waitFor({ timeout: 8_000 })
    await page.waitForFunction(
      (msgId) => {
        const img = document.querySelector<HTMLImageElement>(
          `[data-project-message="${msgId}"] [data-project-image-preview="true"] img`,
        )
        return Boolean(img?.complete && img.naturalWidth > 0)
      },
      humanImageMsg.id,
      { timeout: 8_000 },
    )
    await imageBtn.click()
    const lightboxDialog = page.getByRole('dialog').last()
    await lightboxDialog.waitFor({ timeout: 5_000 })
    await lightboxDialog.locator('img').first().waitFor({ timeout: 5_000 })
    await page.keyboard.press('Escape')
    await lightboxDialog.waitFor({ state: 'hidden', timeout: 5_000 })

    // Verify 3A compact output chip hover description tooltip
    const urlChip = coordPillRow.locator('[data-attached-output-kind="url"]')
    await urlChip.hover()
    const tooltip = page.locator('[data-attached-output-tooltip="true"]')
    await tooltip.waitFor({ timeout: 5_000 })
    assert(
      (await tooltip.innerText()).includes('Adapts effort quick-popover width'),
      'Expected 3A hover popover to render attached_outputs description',
    )
    await page.mouse.move(0, 0)

    // Capture full Light & Dark Mono screenshots + tight 2A pill close-up crop (Light)
    await snapshot('project-stream-1a2a3a')
    await page.emulateMedia({ colorScheme: 'light' })
    await coordPillRow
      .locator('li')
      .first()
      .screenshot({
        path: join(evidence, 'project-stream-pill-closeup-light.png'),
        animations: 'disabled',
      })
    await page.emulateMedia({ colorScheme: null })

    // Verify 1A hover MessageActionBar Reply/Quote populates ProjectMessageComposer reply quote chip
    await coordPillRow.hover()
    await coordPillRow
      .locator('.vela-action-row')
      .getByRole('button', { name: /回复|Reply/i })
      .click()
    await streamPane
      .locator(
        `[data-reply-quote="true"][data-reply-quote-id="${coordPillMsg.id}"]`,
      )
      .waitFor({ timeout: 5_000 })

    // Let stub codex workers finish initial wake delivery before teardown
    const settleDeadline = Date.now() + 5_000
    while (Date.now() < settleDeadline) {
      const liveTerms = core
        .list()
        .filter((term) => term.argv.includes('codex') && term.state === 'live')
      if (liveTerms.length >= 2) {
        const allReady = liveTerms.every((term) => {
          const out = core.hc('read', term.address)
          return out.includes('Working on task')
        })
        if (allReady) break
      }
      await Bun.sleep(100)
    }

    report.proposalChipsAndSummary = {
      slug: proj.slug,
      shortMetrics,
      clampedMetrics,
      expandedHeight,
      collapsedHeight,
      startedThreadIds: [firstThreadId, secondThreadId],
      openedThreadId: firstThreadId,
      projectStream1A2A3A: {
        pillAlignment,
        humanImageMessageId: humanImageMsg.id,
        coordPillMessageId: coordPillMsg.id,
        coordSilentMessageId: coordSilentMsg.id,
        coordConsecutiveMessageId: coordConsecutiveMsg.id,
      },
    }
  } finally {
    const cleanupFailures: string[] = []
    try {
      await page.evaluate(() => window.vela.savePreferences({ locale: 'en' }))
      await page.waitForFunction(() => document.documentElement.lang === 'en')
    } catch (error) {
      cleanupFailures.push(`restore locale: ${String(error)}`)
    }
    if (createdSlug) {
      await page
        .getByLabel('Sidebar')
        .getByRole('button', { name: 'Home', exact: true })
        .click()
        .catch(() => {})
      for (const term of core.list()) {
        if (term.state !== 'live') continue
        try {
          const detail = JSON.parse(core.hc('get', term.address)) as {
            labels?: Record<string, string>
          }
          if (detail.labels?.['vela.project'] === createdSlug) {
            core.hc('kill', term.address)
          }
        } catch (error) {
          cleanupFailures.push(`kill ${term.address}: ${String(error)}`)
        }
      }
      try {
        await page.evaluate(
          (slug) =>
            window.vela.projects.deleteProject({
              projectSlug: slug,
              cleanupWorktrees: true,
            }),
          createdSlug,
        )
      } catch (error) {
        cleanupFailures.push(`deleteProject ${createdSlug}: ${String(error)}`)
      }
    }
    if (cleanupFailures.length > 0) {
      const failure = new Error(
        `proposalChipsAndSummary cleanup failed: ${cleanupFailures.join('; ')}`,
      )
      defer(async () => {
        throw failure
      })
    }
  }
}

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
  await snapshot('project')

  // Expand the collapsed inter-agent row live and verify zh-Hans rendering too
  await mainPane.locator(`[data-project-relay-toggle="${relayMsg.id}"]`).click()
  assert.equal(
    await relayRow.getAttribute('data-project-relay-collapsed'),
    'false',
  )
  await page.evaluate(() => window.vela.savePreferences({ locale: 'zh-Hans' }))
  await page.waitForFunction(() => document.documentElement.lang === 'zh-Hans')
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

  if (core) {
    await sidebarStatusMarkParity(
      page,
      core,
      repoDir,
      created.slug,
      report,
      snapshot,
      defer,
    )
    await proposalChipsAndSummary(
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
    await terminalTypography(page, report, snapshot)
    await snapshot('terminal')
  } else {
    report.terminalFonts = 'SKIPPED: hc not installed'
  }
  assertZeroVelaDaemon(env.VELA_DIR!)
  report.zeroVelaDaemon = true
}

if (import.meta.main) await managedScript('verify-surfaces-live')(surfaces)
