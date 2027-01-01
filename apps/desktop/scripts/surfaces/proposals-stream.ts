/**
 * Proposal chips, `zh-Hans` `MeasuredOverflowText` summary clamping (`#1411` / `#1419`),
 * empty-working Thread drilldown (`#1445`), and Project stream `1A + 2A + 3A` (`#1440` / `#1444`)
 * live Electron verification suite.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { ProjectChannelStore } from '../../src/main/projects/channel-store.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type { ProjectThreadProposal } from '../../src/shared/projects.ts'
import type { LiveRun, startCore } from '../verify-electron-harness.ts'
import {
  assertSurfaceLayoutInvariants,
  checkInlinePillMidlineAlignment,
  type RectBox,
} from '../verify-layout-invariants.ts'
import { buildVerifyPngBase64 } from './media-pdf.ts'

const ISSUE_1411_ZH_SUMMARY =
  '这是一段比较长的提议摘要，用来检查中文界面下标题是否被挤成竖排，以及展开和收起按钮是否显示为展开与收起。后面还有更多说明文字，确保超过一行的长度阈值，这样 More 按钮会出现。'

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

export async function verifyProposalChipsAndStream(
  page: Page,
  core: NonNullable<ReturnType<typeof startCore>>,
  scratch: string,
  evidence: string,
  env: Record<string, string>,
  otherProjectSlug: string,
  report: LiveRun['report'],
  snapshot: LiveRun['snapshot'],
  defer: LiveRun['defer'],
): Promise<void> {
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
    //    optical vertical alignment (`<= 1.0px` delta vs adjacent CJK/`→`), consecutive Coordinator divider,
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

    // Measure optical vertical alignment of 2A Thread Pill vs adjacent `→` / `（与手上`
    // and enforce all generic surface layout invariants (including every inline pill & chip strip).
    const firstBulletPill = coordPillRow.locator(
      `[data-project-thread-pill="${firstThreadId}"]`,
    )
    await firstBulletPill.waitFor()
    const pillRects = await coordPillRow.evaluate((row, threadId) => {
      const toBox = (rect: DOMRect): RectBox => ({
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      })
      const pill = row.querySelector<HTMLElement>(
        `[data-project-thread-pill="${threadId}"]`,
      )
      const li = pill?.closest('li')
      if (!pill || !li) return null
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
      return {
        pillLabel: pill.textContent?.trim() ?? threadId,
        pillRect: toBox(pill.getBoundingClientRect()),
        beforeRect: toBox(beforeRect),
        afterRect: toBox(afterRect),
      }
    }, firstThreadId)
    assert(
      pillRects,
      'Expected inline bullet 2A thread pill and adjacent CJK/arrow text nodes inside <li>',
    )
    const pillAlignment = checkInlinePillMidlineAlignment(pillRects, {
      surface: 'project-stream-1a2a3a',
      locale: 'zh-Hans',
      viewport: 'default',
    })
    assert.equal(
      pillAlignment.violations.length,
      0,
      `2A thread pill alignment violation: ${JSON.stringify(pillAlignment)}`,
    )
    assert(
      pillAlignment.sameLine,
      `2A thread pill broke onto a separate line: ${JSON.stringify(pillAlignment)}`,
    )
    await assertSurfaceLayoutInvariants(page, {
      surface: 'project-stream-1a2a3a',
      locale: 'zh-Hans',
      viewport: 'default',
    })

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
