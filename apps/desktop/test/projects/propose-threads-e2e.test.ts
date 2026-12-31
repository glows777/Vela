import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import {
  initialSettings,
  setupRendererHarness,
} from '../renderer-test-harness.ts'
import { waitUntil } from '../support/fixtures.ts'
import { installProjectsE2EBridge } from './projects-e2e-fixture.ts'
import { buildProjectsE2EInitArgs } from './projects-e2e-init.ts'

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('ProposeThreadsCard: settled chips open newly started threads immediately (including while RPC is still settling) and visually truncated <96-char zh-Hans summaries show More/Less dynamically', async () => {
  const now = Date.UTC(2026, 11, 31, 9, 0, 0)
  const zhTruncatedSummary =
    '这是一段比较长的提议摘要，用来检查中文界面下标题是否被挤成竖排，以及展开和收起按钮是否显示为展开与收起。后面还有更多说明文字，确保超过一行的长度阈值，这样 More 按钮会出现。'
  expect(zhTruncatedSummary.length).toBeLessThan(96)
  expect(zhTruncatedSummary.includes('\n')).toBe(false)

  const script = await page.addInitScript(
    installProjectsE2EBridge,
    buildProjectsE2EInitArgs({
      settingsArg: {
        ...initialSettings,
        locale: 'zh-Hans',
        resolvedLocale: 'zh-Hans',
      },
      nowMs: now,
      slug: 'zh-prop',
      name: 'Proposal Checks',
      goal: 'Verify settled chips and summary overflow',
      repoPath: '/fixture/zh-prop',
    }),
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()
    await page.locator('[data-sidebar-project="zh-prop"]').click()
    await page.locator('[data-project-workspace="zh-prop"]').waitFor()

    // 1. Visually truncated 89-char zh-Hans summary (<96 chars) MUST show 展开 / 收起,
    //    while a short 1-line summary MUST omit the toggle button.
    await page.evaluate(
      ({ ts, longZh }) => {
        window.__projectsE2E!.pushProposal('zh-prop', {
          id: 'prop-zh-overflow',
          projectSlug: 'zh-prop',
          summary: longZh,
          status: 'pending',
          items: [
            {
              id: 'zi-1',
              title: 'Open Me',
              description: 'Verify immediate chip navigation.',
              prompt: 'Run check 1.',
              engine: { engine: 'codex' },
              status: 'pending',
            },
            {
              id: 'zi-2',
              title: 'Immediate Alpha',
              description: 'Verify Overview sync right after Start all.',
              prompt: 'Run check 2.',
              engine: { engine: 'claude' },
              status: 'pending',
            },
          ],
          createdAt: ts,
          updatedAt: ts,
        })
        window.__projectsE2E!.pushProposal('zh-prop', {
          id: 'prop-zh-short',
          projectSlug: 'zh-prop',
          summary: '短摘要单行展示。',
          status: 'pending',
          items: [
            {
              id: 'zs-1',
              title: 'Short Task',
              prompt: 'Short check.',
              engine: { engine: 'codex' },
              status: 'pending',
            },
          ],
          createdAt: ts + 10,
          updatedAt: ts + 10,
        })
      },
      { ts: now, longZh: zhTruncatedSummary },
    )

    const overflowCard = page.locator(
      '[data-propose-threads-card="prop-zh-overflow"]',
    )
    const shortCard = page.locator(
      '[data-propose-threads-card="prop-zh-short"]',
    )
    await overflowCard.waitFor()
    await shortCard.waitFor()

    const clampedBox = await overflowCard
      .locator('[data-proposal-summary="true"]')
      .evaluate((el) => ({
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      }))
    expect(clampedBox.scrollHeight).toBeGreaterThan(clampedBox.clientHeight + 1)

    const toggleBtn = page.locator(
      '[data-proposal-summary-toggle="prop-zh-overflow"]',
    )
    await toggleBtn.waitFor()
    expect((await toggleBtn.innerText()).trim()).toBe('展开')
    expect(
      await page
        .locator('[data-proposal-summary-toggle="prop-zh-short"]')
        .count(),
    ).toBe(0)

    // Expand -> full summary shown + 收起; Collapse -> returns to 1 line + 展开
    await toggleBtn.click()
    expect((await toggleBtn.innerText()).trim()).toBe('收起')
    const expandedBox = await overflowCard
      .locator('[data-proposal-summary="true"]')
      .evaluate((el) => ({
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      }))
    expect(expandedBox.clientHeight).toBeGreaterThan(clampedBox.clientHeight)
    await toggleBtn.click()
    expect((await toggleBtn.innerText()).trim()).toBe('展开')

    // 2. ResizeObserver: medium summary fits at 1280px, overflows when narrowed, hides when widened
    const mediumSummary =
      'Medium proposal summary sized to fit cleanly on one wide line while wrapping at narrow widths.'
    await page.evaluate(
      ({ ts, text }) => {
        window.__projectsE2E!.pushProposal('zh-prop', {
          id: 'prop-resize',
          projectSlug: 'zh-prop',
          summary: text,
          status: 'pending',
          items: [
            {
              id: 'zr-1',
              title: 'Resize Check',
              prompt: 'Resize test.',
              engine: { engine: 'codex' },
              status: 'pending',
            },
          ],
          createdAt: ts + 20,
          updatedAt: ts + 20,
        })
      },
      { ts: now, text: mediumSummary },
    )
    await page.locator('[data-propose-threads-card="prop-resize"]').waitFor()
    await waitUntil(
      async () =>
        (await page
          .locator('[data-proposal-summary-toggle="prop-resize"]')
          .count()) === 0,
      'medium summary fits on 1 line at wide viewport without toggle',
    )
    await page.setViewportSize({ width: 720, height: 800 })
    await waitUntil(
      async () =>
        (await page
          .locator('[data-proposal-summary-toggle="prop-resize"]')
          .count()) === 1,
      'medium summary shows toggle after narrowing viewport',
    )
    await page.setViewportSize({ width: 1280, height: 800 })
    await waitUntil(
      async () =>
        (await page
          .locator('[data-proposal-summary-toggle="prop-resize"]')
          .count()) === 0,
      'medium summary hides toggle after widening viewport back',
    )

    // 3. Simulate a slow initial relay wake where `startAllProposedThreads` RPC stays in flight
    //    after emitting `thread_launched` + `proposal_updated`: Overview must list both threads
    //    immediately and clicking a settled chip (and Details -> Open) must open right away.
    await page.evaluate(() => {
      const projects = window.vela.projects as unknown as {
        startAllProposedThreads: (args: unknown) => Promise<{
          proposal: unknown
          started?: unknown[]
          failed?: unknown[]
        }>
      }
      const orig = projects.startAllProposedThreads
      projects.startAllProposedThreads = async (args) => {
        const res = await orig(args)
        await new Promise<void>((resolve) => {
          ;(
            window as unknown as { __releaseProposalRpc?: () => void }
          ).__releaseProposalRpc = resolve
        })
        return res
      }
    })

    await page.locator('[data-proposal-start-all="prop-zh-overflow"]').click()
    const settledCard = page.locator(
      '[data-propose-threads-card="prop-zh-overflow"][data-proposal-settled-compact="true"]',
    )
    await settledCard.waitFor()
    await page.locator('[data-project-overview="true"]').waitFor()

    const firstChip = settledCard.locator('[data-proposal-open]').first()
    const firstThreadId = (await firstChip.getAttribute('data-proposal-open'))!
    expect(firstThreadId).toBeTruthy()
    await page.locator(`[data-thread-row="${firstThreadId}"]`).waitFor()

    await firstChip.click()
    await page
      .locator(`[data-project-thread-drilldown="${firstThreadId}"]`)
      .waitFor()

    // Back to Overview list -> expand Details on settled card -> click row Open for second thread
    await page.locator('[data-thread-drilldown-back="true"]').click()
    await page
      .locator('[data-proposal-toggle-details="prop-zh-overflow"]')
      .click()
    const secondOpenBtn = page
      .locator('[data-proposal-item="zi-2"] [data-proposal-open]')
      .first()
    const secondThreadId = (await secondOpenBtn.getAttribute(
      'data-proposal-open',
    ))!
    expect(secondThreadId).toBeTruthy()
    await secondOpenBtn.click()
    await page
      .locator(`[data-project-thread-drilldown="${secondThreadId}"]`)
      .waitFor()

    await page.evaluate(() => {
      ;(
        window as unknown as { __releaseProposalRpc?: () => void }
      ).__releaseProposalRpc?.()
    })
    expect(pageErrors).toEqual([])
  } finally {
    await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {})
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 45_000)
