import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { OverviewPendingDecisions } from '../../src/renderer/projects/overview-pending-decisions.tsx'
import { ProjectDecisionCard } from '../../src/renderer/projects/project-decision-card.tsx'
import {
  ensureProjectMessageLoaded,
  getProjectMessagesSnapshotForTest,
  projectMessageFeedKey,
  resetProjectMessagesStoreForTest,
  submitProjectDecisionV3,
} from '../../src/renderer/projects/project-messages-store.ts'
import { mergePendingDecisionMessages } from '../../src/renderer/projects/project-store-reducers.ts'
import type {
  ProjectDecisionPrompt,
  ProjectDecisionSelection,
  ProjectMessage,
} from '../../src/shared/projects.ts'
import { setupRendererHarness } from '../renderer-test-harness.ts'
import { installProjectsE2EBridge } from './projects-e2e-fixture.ts'
import { buildProjectsE2EInitArgs } from './projects-e3-e2e-seed.ts'
import {
  installMockProjectsBridge,
  registerProjectsUiAfterEach,
} from './projects-test-helpers.ts'

registerProjectsUiAfterEach(() => {
  resetProjectMessagesStoreForTest()
})

const SAMPLE_PROMPTS: ProjectDecisionPrompt[] = [
  {
    id: '1',
    question: 'Which surface layout should we ship?',
    options: [
      { key: '1A', label: 'Paper & Ink Mono cards', recommended: true },
      { key: '1B', label: 'Compact dense table' },
    ],
  },
  {
    id: '2',
    question: 'Which platforms should receive alerts?',
    options: [
      { key: '2A', label: 'Desktop' },
      { key: '2B', label: 'iOS 26', recommended: true },
    ],
    multiSelect: true,
  },
]

function makeDecisionMessage(
  id: string,
  overrides: Partial<ProjectMessage> = {},
): ProjectMessage {
  return {
    id,
    projectSlug: 'vela-core',
    target: 'channel',
    author: { kind: 'coordinator', threadId: 'main_1' },
    content: 'Please pick your direction for these two forks:',
    timestamp: Date.UTC(2027, 0, 2, 12, 0, 0),
    decisions: SAMPLE_PROMPTS,
    ...overrides,
  }
}

describe('ProjectDecisionCard & OverviewPendingDecisions SSR and store actions', () => {
  test('renders pending and settled states in en and zh-Hans without hardcoded strings', () => {
    const pendingHtml = renderToStaticMarkup(
      createElement(ProjectDecisionCard, {
        messageId: 'msg_dec_1',
        decisions: SAMPLE_PROMPTS,
        onSubmit: async () => {},
      }),
    )
    expect(pendingHtml).toContain('data-project-decision-card="msg_dec_1"')
    expect(pendingHtml).toContain('data-decision-state="pending"')
    expect(pendingHtml).toContain('Decision needed')
    expect(pendingHtml).toContain('1A')
    expect(pendingHtml).toContain('Paper &amp; Ink Mono cards')
    expect(pendingHtml).toContain('Recommended')
    expect(pendingHtml).toContain('Multi-select')
    expect(pendingHtml).toContain('disabled=""')
    expect(pendingHtml).toContain('Confirm')

    const resolvedHtml = renderToStaticMarkup(
      createElement(ProjectDecisionCard, {
        messageId: 'msg_dec_1',
        decisions: SAMPLE_PROMPTS,
        resolution: {
          selections: { '1': ['1A'], '2': ['2A', '2B'] },
          replyMessageId: 'msg_reply_1',
          resolvedAt: Date.UTC(2027, 0, 2, 12, 5, 0),
        },
      }),
    )
    expect(resolvedHtml).toContain('data-decision-state="resolved"')
    expect(resolvedHtml).toContain('Decided')
    expect(resolvedHtml).toContain('data-decision-settled-choice="1A"')
    expect(resolvedHtml).toContain('data-decision-settled-choice="2B"')
    expect(resolvedHtml).not.toContain('data-decision-confirm=')

    applyLocalePreference('zh-Hans')
    const zhHtml = renderToStaticMarkup(
      createElement(ProjectDecisionCard, {
        messageId: 'msg_dec_1',
        decisions: SAMPLE_PROMPTS,
        onSubmit: async () => {},
      }),
    )
    expect(zhHtml).toContain('需要决策')
    expect(zhHtml).toContain('推荐')
    expect(zhHtml).toContain('可多选')
    expect(zhHtml).toContain('确认')
  })

  test('OverviewPendingDecisions counts unresolved channel decisions and omits resolved ones', () => {
    const unresolved = makeDecisionMessage('msg_open')
    const resolved = makeDecisionMessage('msg_done', {
      decisionResolution: {
        selections: { '1': ['1A'], '2': ['2A'] },
        replyMessageId: 'msg_r1',
        resolvedAt: Date.UTC(2027, 0, 2, 12, 5, 0),
      },
    })

    const html = renderToStaticMarkup(
      createElement(OverviewPendingDecisions, {
        pendingDecisionMessages: [unresolved, resolved],
        waitingThreads: [],
        onOpenThread: () => {},
        onJumpToMessage: () => {},
        onSubmitDecision: async () => {},
      }),
    )
    expect(html).toContain('data-overview-pending-decisions="true"')
    expect(html).toContain('data-decision-message="msg_open"')
    expect(html).toContain('data-decision-jump="msg_open"')
    expect(html).not.toContain('data-decision-message="msg_done"')
  })

  test('submitProjectDecisionV3 forwards remote hostId and updates channel store immediately', async () => {
    const calls: unknown[] = []
    const settled = makeDecisionMessage('msg_remote_1', {
      decisionResolution: {
        selections: { '1': ['1A'], '2': ['2B'] },
        replyMessageId: 'msg_reply_remote',
        resolvedAt: Date.UTC(2027, 0, 2, 12, 10, 0),
      },
    })
    const reply: ProjectMessage = {
      id: 'msg_reply_remote',
      projectSlug: 'vela-core',
      target: 'channel',
      author: { kind: 'human' },
      content: '1A (Paper & Ink Mono cards)\n2B (iOS 26)',
      timestamp: Date.UTC(2027, 0, 2, 12, 10, 0),
      quotedMessageId: 'msg_remote_1',
    }
    installMockProjectsBridge({
      submitProjectDecision: async (params) => {
        calls.push(params)
        return {
          projectSlug: params.projectSlug,
          message: settled,
          replyMessage: reply,
        }
      },
    })

    const selections: ProjectDecisionSelection[] = [
      { decisionId: '1', optionKeys: ['1A'] },
      { decisionId: '2', optionKeys: ['2B'] },
    ]
    await submitProjectDecisionV3(
      '@mac-studio/vela-core',
      'msg_remote_1',
      selections,
    )

    expect(calls).toEqual([
      {
        projectSlug: 'vela-core',
        hostId: 'mac-studio',
        messageId: 'msg_remote_1',
        selections,
      },
    ])
    const feed =
      getProjectMessagesSnapshotForTest().feedsByKey[
        projectMessageFeedKey('@mac-studio/vela-core', 'channel')
      ]
    expect(feed?.messages.map((m) => m.id)).toEqual([
      'msg_remote_1',
      'msg_reply_remote',
    ])
    expect(feed?.messages[0]?.decisionResolution?.replyMessageId).toBe(
      'msg_reply_remote',
    )
  })
})

describe('Projects v3 interactive Decision Cards Electron renderer flow', () => {
  let page: Page
  const { openRenderer } = setupRendererHarness((p) => {
    page = p
  })

  test('interactive pick, error retention, Confirm settlement, and Overview Pending Decisions jump/resolve', async () => {
    const now = Date.UTC(2027, 0, 2, 12, 0, 0)
    const decisionMsg = makeDecisionMessage('msg_e2e_dec_1', {
      timestamp: now - 5_000,
    })

    const seed = buildProjectsE2EInitArgs(now)
    await page.addInitScript(installProjectsE2EBridge, seed)
    await page.addInitScript(
      (cfg: { decisionMsg: ProjectMessage }) => {
        const state = { failNext: true, calls: [] as unknown[] }
        ;(window as unknown as { __decE2E?: typeof state }).__decE2E = state
        const bridge = window.vela?.projects as unknown as Record<
          string,
          unknown
        >
        if (!bridge) return
        bridge.submitProjectDecision = async (input: {
          projectSlug: string
          messageId: string
          selections: Array<{ decisionId: string; optionKeys: string[] }>
        }) => {
          state.calls.push(input)
          if (state.failNext) {
            state.failNext = false
            throw new Error('Simulated transient bridge failure')
          }
          const resolvedAt = Date.now()
          const selectionsRecord: Record<string, string[]> = {}
          for (const s of input.selections) {
            selectionsRecord[s.decisionId] = s.optionKeys
          }
          const replyMessage: ProjectMessage = {
            id: 'msg_e2e_dec_reply',
            projectSlug: input.projectSlug,
            target: 'channel',
            author: { kind: 'human' },
            content: '1A (Paper & Ink Mono cards)\n2A (Desktop), 2B (iOS 26)',
            timestamp: resolvedAt,
            quotedMessageId: input.messageId,
          }
          const updatedOriginal: ProjectMessage = {
            ...cfg.decisionMsg,
            decisionResolution: {
              selections: selectionsRecord,
              replyMessageId: replyMessage.id,
              resolvedAt,
            },
          }
          return {
            projectSlug: input.projectSlug,
            message: updatedOriginal,
            replyMessage,
          }
        }
      },
      { decisionMsg },
    )

    await openRenderer()
    await page.locator('[data-sidebar-project="vela-core"]').click()

    await page.evaluate((msg) => {
      window.__projectsE2E!.emitProjectEvent({
        type: 'project_message_appended',
        projectSlug: 'vela-core',
        target: 'channel',
        message: msg,
      })
    }, decisionMsg)

    const channelCard = page.locator(
      '[data-project-message="msg_e2e_dec_1"] [data-project-decision-card="msg_e2e_dec_1"]',
    )
    await channelCard.waitFor({ state: 'visible' })

    // Ensure Overview is open (verify collapsed waiting dot first if closed)
    const overviewPanel = page.locator('[data-project-overview="true"]')
    if (!(await overviewPanel.isVisible())) {
      await page
        .locator('[data-overview-waiting-dot="true"]')
        .waitFor({ state: 'visible' })
      await page.locator('[data-project-overview-toggle="true"]').click()
      await overviewPanel.waitFor({ state: 'visible' })
    }

    // Overview Pending Decisions surfaces the unresolved decision message without duplicating Q1 in heading
    const overviewDecision = page.locator(
      '[data-overview-pending-decisions="true"] [data-decision-message="msg_e2e_dec_1"]',
    )
    await overviewDecision.waitFor({ state: 'visible' })
    expect(await overviewDecision.textContent()).toContain('Decision needed')

    // Session -> Messages jump via Overview View button switches back to Messages cleanly
    const sessionTab = page.locator(
      '[data-project-mode-tab="session"], button:has-text("Session")',
    )
    if ((await sessionTab.count()) > 0) {
      await sessionTab.first().click()
      await overviewDecision
        .locator('[data-decision-jump="msg_e2e_dec_1"]')
        .click()
      await channelCard.waitFor({ state: 'visible' })
    }

    // Narrow viewport <= 980px auto-closes Overview drawer on View jump
    await page.setViewportSize({ width: 820, height: 700 })
    if (!(await overviewPanel.isVisible())) {
      await page.locator('[data-project-overview-toggle="true"]').click()
      await overviewPanel.waitFor({ state: 'visible' })
    }
    await overviewDecision
      .locator('[data-decision-jump="msg_e2e_dec_1"]')
      .click()
    await overviewPanel.waitFor({ state: 'hidden' })
    await page.setViewportSize({ width: 1280, height: 820 })
    if (!(await overviewPanel.isVisible())) {
      await page.locator('[data-project-overview-toggle="true"]').click()
      await overviewPanel.waitFor({ state: 'visible' })
    }

    // Confirm starts disabled (never auto-submits on render)
    const confirmBtn = channelCard.locator(
      '[data-decision-confirm="msg_e2e_dec_1"]',
    )
    expect(await confirmBtn.isDisabled()).toBe(true)

    // Pick Q1 in compact Overview card -> shows progress 1/2 alongside 1A so disabled Confirm is explained
    await overviewDecision.locator('[data-decision-option="1:1A"]').click()
    expect(await overviewDecision.textContent()).toContain('1A · 1/2')

    // Pick Q1 option 1B then switch to 1A — Confirm still disabled until Q2 answered
    await channelCard.locator('[data-decision-option="1:1B"]').click()
    await channelCard.locator('[data-decision-option="1:1A"]').click()
    expect(await confirmBtn.isDisabled()).toBe(true)

    // Multi-select Q2: select 2A and 2B
    await channelCard.locator('[data-decision-option="2:2A"]').click()
    await channelCard.locator('[data-decision-option="2:2B"]').click()
    expect(await confirmBtn.isDisabled()).toBe(false)

    // First Confirm fails -> inline error shown, selections preserved
    await confirmBtn.click()
    await channelCard
      .getByText('Simulated transient bridge failure')
      .waitFor({ state: 'visible' })
    expect(
      await channelCard
        .locator('[data-decision-option="1:1A"]')
        .getAttribute('data-selected'),
    ).toBe('true')
    expect(
      await channelCard
        .locator('[data-decision-option="2:2B"]')
        .getAttribute('data-selected'),
    ).toBe('true')

    // Second Confirm succeeds -> settled read-only badges rendered, reply appended, Overview cleared
    await confirmBtn.click()
    await page
      .locator(
        '[data-project-message="msg_e2e_dec_1"] [data-decision-state="resolved"]',
      )
      .waitFor({ state: 'visible' })
    await page
      .locator('[data-project-message="msg_e2e_dec_reply"]')
      .waitFor({ state: 'visible' })
    await overviewDecision.waitFor({ state: 'detached' })

    // Live cross-client resolution via project_message_appended immediately settles a mounted pending card
    const liveDecisionMsg = makeDecisionMessage('msg_e2e_dec_2', {
      timestamp: now + 5_000,
    })
    await page.evaluate((msg) => {
      window.__projectsE2E!.emitProjectEvent({
        type: 'project_message_appended',
        projectSlug: 'vela-core',
        target: 'channel',
        message: msg,
      })
    }, liveDecisionMsg)
    await page
      .locator(
        '[data-project-message="msg_e2e_dec_2"] [data-decision-state="pending"]',
      )
      .waitFor({ state: 'visible' })
    await page.evaluate((msg) => {
      window.__projectsE2E!.emitProjectEvent({
        type: 'project_message_appended',
        projectSlug: 'vela-core',
        target: 'channel',
        message: {
          ...msg,
          decisionResolution: {
            selections: { '1': ['1B'], '2': ['2B'] },
            resolvedAt: msg.timestamp + 1_000,
          },
        },
      })
    }, liveDecisionMsg)
    await page
      .locator(
        '[data-project-message="msg_e2e_dec_2"] [data-decision-state="resolved"]',
      )
      .waitFor({ state: 'visible' })
  }, 30_000)

  test('mergePendingDecisionMessages retains older info pendingDecisions beyond latest page and ensureProjectMessageLoaded paginates to it', async () => {
    const oldDecision = makeDecisionMessage('msg_old_dec', { timestamp: 1_000 })
    const newerPlain: ProjectMessage = {
      id: 'msg_recent_60',
      projectSlug: 'vela-core',
      target: 'channel',
      author: { kind: 'coordinator', threadId: 'main_1' },
      content: 'Latest message',
      timestamp: 60_000,
    }
    const merged = mergePendingDecisionMessages([oldDecision], [newerPlain])
    expect(merged.map((m) => m.id)).toEqual(['msg_old_dec'])

    const resolvedOld: ProjectMessage = {
      ...oldDecision,
      decisionResolution: {
        selections: { '1': ['1A'], '2': ['2A'] },
        resolvedAt: 61_000,
      },
    }
    expect(mergePendingDecisionMessages([oldDecision], [resolvedOld])).toEqual(
      [],
    )

    const requestedBeforeIds: Array<string | undefined> = []
    installMockProjectsBridge({
      listMessages: async (params) => {
        requestedBeforeIds.push(params.beforeMessageId)
        if (!params.beforeMessageId) {
          return {
            projectSlug: 'vela-core',
            target: 'channel',
            messages: [newerPlain],
            hasMore: true,
          }
        }
        return {
          projectSlug: 'vela-core',
          target: 'channel',
          messages: [oldDecision],
          hasMore: false,
        }
      },
    })

    const found = await ensureProjectMessageLoaded(
      'vela-core',
      'channel',
      'msg_old_dec',
    )
    expect(found).toBe(true)
    expect(requestedBeforeIds).toEqual([undefined, 'msg_recent_60'])
    const feed =
      getProjectMessagesSnapshotForTest().feedsByKey[
        projectMessageFeedKey('vela-core', 'channel')
      ]
    expect(feed?.messages.map((m) => m.id)).toEqual([
      'msg_old_dec',
      'msg_recent_60',
    ])
  })
})
