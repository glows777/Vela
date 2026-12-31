import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { formatStartupBlockedMessage } from '../../src/main/herdr/screen-state/index.ts'
import {
  PROJECT_LABEL_KEY,
  STARTUP_BLOCKED_RECOVERING_REASON,
} from '../../src/shared/projects.ts'
import {
  initialSettings,
  setupRendererHarness,
} from '../renderer-test-harness.ts'
import { installProjectsE2EBridge } from './projects-e2e-fixture.ts'
import {
  installProjectsTurnControlsE2EOverlay,
  verifyProjectTurnControlsAndRewindE2E,
} from './projects-turn-controls-e2e-fixture.ts'

async function waitUntil(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
): Promise<void> {
  const endAt = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() >= endAt) {
      throw new Error(`Exceeded ${timeoutMs}ms waiting for: ${label}`)
    }
    await Bun.sleep(40)
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

async function emitTurnPhase(
  projectSlug: string,
  target: string,
  phase: 'waking' | 'working' | 'nudging' | 'silent' | 'completed' | 'error',
  extra: Record<string, unknown> = {},
) {
  await page.evaluate(
    (payload) => {
      window.__projectsE2E!.emitProjectEvent({
        type: 'project_turn_state_changed',
        projectSlug: payload.projectSlug,
        target: payload.target,
        status: payload,
      })
    },
    { projectSlug, target, phase, ...extra },
  )
}

async function clickModeSwitch(
  switchId: string,
  label: 'Messages' | 'Session',
) {
  await page
    .locator(`[data-project-mode-switch="${switchId}"] label`, {
      hasText: label,
    })
    .click()
}

test('Projects v3 Slice 4a Electron E2E: pure Message Log, attached_outputs, [Messages | Session], Quoted Root, Subscriptions, Overview Pending Decisions, presence & draft sync', async () => {
  const now = Date.UTC(2026, 11, 29, 14, 20, 0)

  const script = await page.addInitScript(installProjectsE2EBridge, {
    settingsArg: initialSettings,
    nowMs: now,
    projLabelKey: PROJECT_LABEL_KEY,
    baseProject: {
      schemaVersion: 1,
      id: 'proj-vela-core',
      slug: 'vela-core',
      name: 'Vela Core',
      goal: 'Ship Projects v3 pure Channel/Thread Message Log',
      repos: [
        {
          id: 'r-core',
          path: '/Users/dev/codes/Vela',
          machine: null,
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: { engine: 'claude', model: 'claude-sonnet-4-6' },
        defaultThread: { engine: 'codex', model: 'gpt-5.4' },
      },
      useAccountMemory: true,
      p2pEnabled: true,
      autoSleepIdleThreads: true,
      worktreeSetupScript: '',
      pinned: true,
      archived: false,
      mainTerminalAddress: null,
      createdAt: now - 300_000,
      updatedAt: now - 60_000,
    },
    baseTerminal: {
      address: 'base',
      machine: null,
      engine: 'claude',
      name: 'base',
      title: 'base',
      labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
      argv: ['claude'],
      cwd: '/Users/dev/codes/Vela',
      state: 'live',
      created_ms: now - 60_000,
      finished_ms: null,
      pid: 100,
      parent: null,
      cols: 120,
      rows: 36,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: { state: 'idle', app: 'claude' },
      status_ms: now - 5_000,
      records: {},
      foreground: {
        pid: 101,
        name: 'claude',
        argv: ['claude'],
        cwd: '/Users/dev/codes/Vela',
      },
      first_message: null,
      template: null,
      identity: 'id-base',
    },
    dirtyInspection: {
      machine: null,
      isGitRepo: true,
      isWorktree: true,
      repoRoot: '/Users/dev/codes/Vela',
      worktreePath: '/fixture/wt/vela-core/th-1',
      branchName: 'feat/auth-hardening',
      detached: false,
      defaultBranch: 'main',
      headSha: 'abc1234',
      dirty: false,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      dirtyFiles: [],
      unpushedCount: 0,
      aheadOfDefaultCount: 1,
      landed: false,
      landedState: {
        landed: false,
        reason: 'unmerged',
        headSha: 'abc1234',
        baseRef: 'main',
        baseSha: 'def5678',
        cached: false,
      },
      safeToRemove: true,
      warnings: [],
    },
    prStatus: {
      available: true,
      branch: 'feat/auth-hardening',
      pr: {
        number: 1353,
        title: 'Projects v3 single-core harness',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/glows777/Vela/pull/1353',
        ci: 'passing',
        headRefName: 'feat/auth-hardening',
        baseRefName: 'main',
      },
      checkedAtMs: now,
      cached: false,
    },
    gitStatus: {
      isRepo: true,
      branch: 'feat/auth-hardening',
      ahead: 1,
      behind: 0,
      files: [
        {
          path: 'apps/desktop/src/renderer/projects/project-message-stream.tsx',
          status: 'M',
          staged: false,
          additions: 48,
          deletions: 4,
          binary: false,
        },
      ],
      totalAdditions: 48,
      totalDeletions: 4,
    },
  })
  const turnControlsScript = await page.addInitScript(
    installProjectsTurnControlsE2EOverlay,
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()

    // 1. Fresh project shows starter header; after launchMain (0 messages), no legacy hint renders,
    //    idle shows quiet empty state, working stays blank, and [ Messages | Session ] still toggles cleanly.
    await page.locator('[data-sidebar-new-project="true"]').click()
    await page.locator('#proj-name').fill('Legacy Alpha')
    await page
      .locator('[data-new-project-repo-row="0"] input')
      .fill('/Users/dev/codes/legacy-alpha')
    await page.locator('[data-new-project-submit="true"]').click()
    await page.locator('[data-project-workspace="legacy-alpha"]').waitFor()
    const legacyMainPane = page.locator(
      '[data-project-main-pane="legacy-alpha"][data-project-main-mode="messages"]',
    )
    await legacyMainPane.waitFor()
    expect(await legacyMainPane.innerText()).toContain(
      'Send your first goal to start the Coordinator',
    )
    expect(
      await legacyMainPane
        .locator('[data-project-legacy-history-hint]')
        .count(),
    ).toBe(0)

    await page.evaluate(() =>
      window.vela.projects.launchMain({ projectSlug: 'legacy-alpha' }),
    )
    await legacyMainPane
      .locator('[data-project-message-empty="true"]')
      .waitFor()
    expect(
      await legacyMainPane
        .locator(
          '[data-project-legacy-history-hint], [data-project-legacy-open-session]',
        )
        .count(),
    ).toBe(0)

    await emitTurnPhase('legacy-alpha', 'channel', 'working', {
      startedAt: now,
      updatedAt: now + 100,
    })
    await legacyMainPane
      .locator('[data-project-turn-status="working"]')
      .waitFor()
    await waitUntil(
      async () =>
        (await legacyMainPane
          .locator('[data-project-message-empty="true"]')
          .count()) === 0,
      'working empty Main channel keeps canvas cleanly blank',
    )
    await emitTurnPhase('legacy-alpha', 'channel', 'silent', {
      durationMs: 1_200,
      updatedAt: now + 500,
    })
    await legacyMainPane
      .locator('[data-project-message-empty="true"]')
      .waitFor()
    await clickModeSwitch('main:legacy-alpha', 'Session')
    await page
      .locator(
        '[data-project-main-pane="legacy-alpha"][data-project-main-mode="session"]',
      )
      .waitFor()
    await clickModeSwitch('main:legacy-alpha', 'Messages')
    await legacyMainPane.waitFor()

    // 2. Open `vela-core`, seed pure v3 messages, threads, subscriptions, proposals, P2P approvals, and artifact file
    await page.locator('[data-sidebar-project="vela-core"]').click()
    await page.locator('[data-project-workspace="vela-core"]').waitFor()

    // Presence view reported on project entry
    await waitUntil(
      () =>
        page.evaluate(() =>
          window.__projectsE2E!.presenceViews.some(
            (v) => v.projectSlug === 'vela-core' && v.view === 'channel',
          ),
        ),
      'setPresenceView reported channel view on project entry',
    )

    // Launch Main & seed rich pure v3 channel + thread state
    await page.evaluate(async (ts) => {
      const e2e = window.__projectsE2E!
      await window.vela.projects.launchMain({ projectSlug: 'vela-core' })
      e2e.seedLibraryFile(
        'Artifacts/projects-v3-audit.md',
        '# Projects v3 Verification Report\n\nAll **5 engines** verified with zero global config drift and `leaks=0`.',
      )

      e2e.pushThread('vela-core', {
        id: 'th-1',
        title: 'Auth Hardening',
        rootMessageId: 'msg_root_human',
        terminalAddress: 'local/proj-vela-core-th-1',
        machine: null,
        engine: 'claude',
        status: 'waiting_human',
        pinned: false,
        branch: 'feat/auth-hardening',
        worktreePath: '/fixture/wt/vela-core/th-1',
        createdAt: ts - 100_000,
        updatedAt: ts - 40_000,
      })
      await window.vela.projects.spawn({
        projectSlug: 'vela-core',
        title: 'Desktop Pure Messages UI',
        engineOverride: { engine: 'codex' },
      })
      e2e.pushThread('vela-core', {
        id: 'th-idle',
        title: 'Idle Empty Thread',
        terminalAddress: 'local/proj-vela-core-th-idle',
        machine: null,
        engine: 'claude',
        status: 'ready_for_review',
        pinned: false,
        branch: 'feat/idle-empty',
        worktreePath: '/fixture/wt/vela-core/th-idle',
        createdAt: ts - 90_000,
        updatedAt: ts - 50_000,
      })

      e2e.pushMessage('vela-core', 'channel', {
        id: 'msg_root_human',
        projectSlug: 'vela-core',
        target: 'channel',
        author: { kind: 'human' },
        content:
          'Audit token rotation and ship the pure Channel Message Log with attached deliverables.',
        timestamp: ts - 120_000,
      })
      e2e.pushMessage('vela-core', 'channel', {
        id: 'msg_coord_report',
        projectSlug: 'vela-core',
        target: 'channel',
        author: { kind: 'coordinator' },
        content:
          'Completed security review in [[thread:th-1|Auth Hardening]] while [[thread:th-2|Desktop Pure Messages UI]] finishes UI verification.\n\n- Zero thinking or tool-call noise exposed in channel log\n- Ready for final sign-off on the attached deliverables',
        timestamp: ts - 60_000,
        attachedOutputs: [
          {
            kind: 'artifact',
            label: 'Projects v3 Verification Report',
            pathOrUrl: 'Artifacts/projects-v3-audit.md',
            description: 'Five-engine parity & OCC verification summary',
          },
          {
            kind: 'file',
            label: 'project-message-stream.tsx',
            pathOrUrl:
              '/Users/dev/codes/Vela/apps/desktop/src/renderer/projects/project-message-stream.tsx',
            description: 'Pure message stream renderer',
          },
          {
            kind: 'url',
            label: 'PR #1353 · Single-Core Harness',
            pathOrUrl: 'https://github.com/glows777/Vela/pull/1353',
            description: '25/25 CI checks green',
          },
        ],
      })

      e2e.pushMessage('vela-core', 'th-1', {
        id: 'msg_th1_relay',
        projectSlug: 'vela-core',
        target: 'th-1',
        author: { kind: 'coordinator' },
        content:
          'Verify token replay guards and confirm whether scoped Bearer rotation needs a migration.',
        timestamp: ts - 90_000,
        quotedMessageId: 'msg_root_human',
        quotedMessage: {
          id: 'msg_root_human',
          authorKind: 'human',
          content:
            'Audit token rotation and ship the pure Channel Message Log with attached deliverables.',
          timestamp: ts - 120_000,
        },
      })
      e2e.pushMessage('vela-core', 'th-1', {
        id: 'msg_th1_reply',
        projectSlug: 'vela-core',
        target: 'th-1',
        author: {
          kind: 'thread',
          threadId: 'th-1',
          threadTitle: 'Auth Hardening',
        },
        content:
          'Verified constant-time token comparison and `0600` file permissions. Waiting on your confirmation to enable strict rotation.',
        timestamp: ts - 45_000,
        attachedOutputs: [
          {
            kind: 'artifact',
            label: 'Projects v3 Verification Report',
            pathOrUrl: 'Artifacts/projects-v3-audit.md',
          },
        ],
      })

      e2e.pushSubscriptions('vela-core', [
        {
          id: 'sub_pr_1353',
          kind: 'pr',
          projectSlug: 'vela-core',
          threadId: 'th-1',
          repo: 'glows777/Vela',
          prNumber: 1353,
          events: ['ci_status', 'review_state', 'merged'],
          intervalSec: 60,
          createdAt: ts - 80_000,
          lastPolledAt: ts - 10_000,
          state: 'open',
          merged: false,
          title: 'Projects v3 wiring',
          ciStatus: 'passing',
          reviewState: 'approved',
        },
        {
          id: 'sub_url_ci',
          kind: 'url',
          projectSlug: 'vela-core',
          threadId: 'th-1',
          url: 'https://status.vela.dev/ci/projects-v3',
          intervalSec: 60,
          createdAt: ts - 70_000,
          lastPolledAt: ts - 15_000,
          lastStatus: 200,
          lastHash: 'e2e1',
        },
      ])

      e2e.pushProposal('vela-core', {
        id: 'prop-v3-1',
        projectSlug: 'vela-core',
        summary: 'Follow-up release polish',
        status: 'pending',
        items: [
          {
            id: 'pi-docs',
            title: 'Sync website docs',
            prompt: 'Update vela-website docs for Projects v3',
            engine: { engine: 'codex' },
            status: 'pending',
          },
        ],
        createdAt: ts - 30_000,
        updatedAt: ts - 30_000,
      })

      e2e.pushP2PApproval('vela-core', {
        id: 'p2p-v3-1',
        fromProjectSlug: 'vela-core',
        toProjectSlug: 'legacy-alpha',
        mode: 'ask',
        body: 'Confirm whether Legacy Alpha needs Projects v3 migration notes.',
        correlationId: 'corr-v3-1',
        hop: 1,
        status: 'pending',
        createdAt: ts - 20_000,
      })
    }, now)

    // 3. Verify pure Channel Message Log defaults to `Messages`, renders human timestamp + Coordinator post_message + attached_outputs + Overview Pending Decisions
    const mainPane = page.locator(
      '[data-project-main-pane="vela-core"][data-project-main-mode="messages"]',
    )
    await mainPane.waitFor()
    await mainPane.locator('[data-project-message="msg_root_human"]').waitFor()
    await mainPane
      .locator('[data-project-message-time="msg_root_human"]')
      .waitFor()
    await mainPane
      .locator('[data-project-message="msg_coord_report"]')
      .waitFor()
    await mainPane.locator('[data-project-thread-pill="th-1"]').waitFor()
    // Previewable `attached_outputs(kind='artifact')` renders as tactile <ArtifactCard>
    // (never duplicated as a secondary chip), while `file` and `url` chips stay intact.
    expect(
      await mainPane.locator('[data-attached-output-kind="artifact"]').count(),
    ).toBe(0)
    expect(
      await mainPane
        .locator(
          '[data-artifact-card="project-library:msg_coord_report:Artifacts/projects-v3-audit.md"]',
        )
        .count(),
    ).toBe(1)
    expect(
      await mainPane
        .locator('[data-project-artifacts-btn="true"][data-artifact-count="1"]')
        .count(),
    ).toBe(1)
    expect(
      await mainPane.locator('[data-attached-output-kind="file"]').count(),
    ).toBe(1)
    expect(
      await mainPane.locator('[data-attached-output-kind="url"]').count(),
    ).toBe(1)
    const mainText = await mainPane.innerText()
    expect(mainText).not.toContain('no_reply_needed')
    expect(mainText).not.toContain('Thought for')

    // Overview has strictly 3 tabs + Pending Decisions block aggregating Proposal, P2P, and Needs you thread
    const overview = page.locator('[data-project-overview="true"]')
    await overview.waitFor()
    expect(await overview.locator('[data-overview-tab]').count()).toBe(3)
    const decisions = overview.locator(
      '[data-overview-pending-decisions="true"]',
    )
    await decisions.waitFor()
    await decisions.locator('[data-decision-proposal="prop-v3-1"]').waitFor()
    await decisions.locator('[data-decision-p2p="p2p-v3-1"]').waitFor()
    await decisions.locator('[data-decision-waiting-thread="th-1"]').waitFor()

    // Verify default 1280x800 viewport geometry, shared <Conversation> auto-pinning (unclipped footer + zero spurious Jump button), and zero horizontal overflow
    await waitUntil(
      () =>
        page.evaluate(() => {
          const stream = document.querySelector<HTMLElement>(
            '[data-project-message-stream="vela-core:channel"]',
          )
          const scroller = stream?.querySelector<HTMLElement>(
            '[data-conversation-scroll="true"]',
          )
          const btn = document.querySelector<HTMLElement>(
            '[data-proposal-start-all="prop-v3-1"]',
          )
          const jump = stream?.querySelector(
            '[data-project-jump-latest="true"], button[aria-label*="bottom"], button[aria-label*="latest"], button[aria-label*="底部"]',
          )
          if (!stream || !scroller || !btn) return false
          const streamRect = scroller.getBoundingClientRect()
          const btnRect = btn.getBoundingClientRect()
          return (
            stream.querySelector('[data-following="true"]') !== null &&
            scroller.scrollHeight -
              scroller.scrollTop -
              scroller.clientHeight <=
              2 &&
            btnRect.bottom <= streamRect.bottom + 2 &&
            jump === null
          )
        }),
      'ProjectMessageStream <Conversation> pinned to bottom with unclipped Proposal footer and zero Jump overlap',
    )
    const overflowCheck = await page.evaluate(() => {
      const main = document.querySelector<HTMLElement>(
        '[data-project-message-stream="vela-core:channel"] [data-conversation-scroll="true"]',
      )
      const overviewEl = document.querySelector<HTMLElement>(
        '[data-project-overview="true"]',
      )
      return {
        mainOverflow: main ? main.scrollWidth - main.clientWidth : -1,
        overviewWidth: overviewEl
          ? Math.round(overviewEl.getBoundingClientRect().width)
          : -1,
      }
    })
    expect(overflowCheck.mainOverflow).toBeLessThanOrEqual(1)
    expect(overflowCheck.overviewWidth).toBe(440)

    // 4. Click all 3 `attached_outputs` kinds (`artifact` -> centered Main Artifact Modal, `file` -> revealPath, `url` -> openMessageLink)
    await mainPane
      .locator(
        '[data-artifact-card="project-library:msg_coord_report:Artifacts/projects-v3-audit.md"]',
      )
      .click()
    const mainArtifactModal = page.locator(
      '[data-project-artifact-modal="vela-core"]',
    )
    await mainArtifactModal.waitFor()
    await waitUntil(
      async () =>
        (await mainArtifactModal.innerText()).includes(
          'Projects v3 Verification Report',
        ),
      'Main Artifact Modal rendered Projects v3 Verification Report',
    )
    expect(await overview.isVisible()).toBe(true)
    await page.keyboard.press('Escape')
    await waitUntil(
      async () => (await mainArtifactModal.count()) === 0,
      'Main Artifact Modal closed via Escape',
    )

    await mainPane.locator('[data-attached-output-kind="file"]').click()
    await mainPane.locator('[data-attached-output-kind="url"]').click()
    expect(
      await page.evaluate(() => window.__projectsE2E!.revealedPaths),
    ).toEqual([
      '/Users/dev/codes/Vela/apps/desktop/src/renderer/projects/project-message-stream.tsx',
    ])
    expect(
      await page.evaluate(() => window.__projectsE2E!.openedLinks),
    ).toEqual(['https://github.com/glows777/Vela/pull/1353'])

    // 5. Unified <Composer /> controls + Draft sync in Main Messages mode
    await mainPane.locator('[data-project-composer-attach="true"]').waitFor()
    await mainPane
      .locator('[data-project-composer-model-fallback="true"]')
      .waitFor()

    const mainInput = mainPane.locator(
      '[data-project-msg-input="channel:vela-core"]',
    )
    await mainInput.fill('Enable strict token rotation')
    await waitUntil(
      () =>
        page.evaluate(
          () =>
            window.__projectsE2E!.presenceViews.some(
              (v) =>
                v.projectSlug === 'vela-core' &&
                v.view === 'channel' &&
                v.hasMainDraft === true,
            ) &&
            window.__projectsE2E!.draftTerminals.some((list) =>
              list.includes('local/main-vela-core'),
            ),
        ),
      'Main Messages draft synced to setPresenceView & setDraftTerminals',
    )

    // Window blur clears active main draft so Quiet/Away wakes are never pinned; focus restores it
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await waitUntil(
      () =>
        page.evaluate(() => {
          const last =
            window.__projectsE2E!.presenceViews[
              window.__projectsE2E!.presenceViews.length - 1
            ]
          return last?.view === 'none' && last?.hasMainDraft === false
        }),
      'window blur cleared presence view and main draft',
    )
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await waitUntil(
      () =>
        page.evaluate(() => {
          const last =
            window.__projectsE2E!.presenceViews[
              window.__projectsE2E!.presenceViews.length - 1
            ]
          return last?.view === 'channel' && last?.hasMainDraft === true
        }),
      'window focus restored channel view and main draft',
    )

    // Switching projects MUST NOT leak unsent draft text into the other project,
    // and returning preserves vela-core's draft cleanly!
    await page.locator('[data-sidebar-project="legacy-alpha"]').click()
    await page.locator('[data-project-workspace="legacy-alpha"]').waitFor()
    const legacyInput = page.locator(
      '[data-project-msg-input="channel:legacy-alpha"]',
    )
    await legacyInput.waitFor()
    expect(await legacyInput.inputValue()).toBe('')
    await page.locator('[data-sidebar-project="vela-core"]').click()
    await mainPane.waitFor()
    expect(await mainInput.inputValue()).toBe('Enable strict token rotation')

    // Sending clears draft and appends message cleanly
    await mainPane
      .locator('[data-project-msg-send="channel:vela-core"]')
      .click()
    await waitUntil(
      async () =>
        (await mainPane.innerText()).includes('Enable strict token rotation'),
      'sent channel message rendered in stream',
    )
    await waitUntil(
      () =>
        page.evaluate(() => {
          const lastDraft =
            window.__projectsE2E!.draftTerminals[
              window.__projectsE2E!.draftTerminals.length - 1
            ]
          return Array.isArray(lastDraft) && lastDraft.length === 0
        }),
      'Main Messages draft cleared after send',
    )

    // 6. Live turn status lifecycle (`waking` -> `working` + Stop -> `error` + Retry -> `silent` + Open Session -> `completed`) & default-collapsed Thread -> Channel message
    await emitTurnPhase('vela-core', 'channel', 'waking', {
      startedAt: now,
      updatedAt: now + 100,
    })
    await mainPane.locator('[data-project-turn-status="waking"]').waitFor()

    await emitTurnPhase('vela-core', 'channel', 'working', {
      startedAt: now,
      updatedAt: now + 2_000,
    })
    await mainPane.locator('[data-project-turn-status="working"]').waitFor()
    await verifyProjectTurnControlsAndRewindE2E(
      page,
      mainPane,
      mainInput,
      waitUntil,
    )

    // 6a. Startup-blocked auto-recovery error (EN & zh-Hans) hides Retry, avoids "then send again"/"再重新发送", and clears on waking -> working
    const autoCopyEn = formatStartupBlockedMessage('codex', 'sign_in', 'en', {
      autoRecover: true,
    })
    const autoCopyZh = formatStartupBlockedMessage(
      'codex',
      'sign_in',
      'zh-Hans',
      { autoRecover: true },
    )
    await emitTurnPhase('vela-core', 'channel', 'error', {
      reason: STARTUP_BLOCKED_RECOVERING_REASON,
      error: autoCopyEn,
      updatedAt: now + 3_000,
    })
    const turnErr = mainPane.locator('[data-project-turn-error="true"]')
    await turnErr.waitFor()
    const enErrText = await turnErr.innerText()
    expect(enErrText).toContain('Turn failed')
    expect(enErrText).toContain(autoCopyEn)
    expect(enErrText).not.toMatch(/then send again/i)
    expect(
      await mainPane.locator('[data-project-turn-retry="true"]').count(),
    ).toBe(0)
    expect(
      await mainPane.locator('[data-project-turn-open-session="true"]').count(),
    ).toBe(1)

    await page.evaluate(() => window.__projectsE2E!.setLocale('zh-Hans'))
    await emitTurnPhase('vela-core', 'channel', 'error', {
      reason: STARTUP_BLOCKED_RECOVERING_REASON,
      error: autoCopyZh,
      updatedAt: now + 3_200,
    })
    await waitUntil(
      async () => (await turnErr.innerText()).includes(autoCopyZh),
      'zh-Hans auto-recovering startup-blocked banner rendered',
    )
    const zhErrText = await turnErr.innerText()
    expect(zhErrText).toContain('执行出错')
    expect(zhErrText).not.toContain('再重新发送')
    expect(
      await mainPane.locator('[data-project-turn-retry="true"]').count(),
    ).toBe(0)
    expect(
      await mainPane.locator('[data-project-turn-open-session="true"]').count(),
    ).toBe(1)

    await emitTurnPhase('vela-core', 'channel', 'waking', {
      startedAt: now + 3_400,
      updatedAt: now + 3_400,
    })
    await emitTurnPhase('vela-core', 'channel', 'working', {
      startedAt: now + 3_400,
      updatedAt: now + 3_500,
    })
    await page.evaluate(() => window.__projectsE2E!.setLocale('en'))
    await waitUntil(
      async () => (await turnErr.count()) === 0,
      'startup-blocked error banner cleared on recovery waking -> working',
    )
    await mainPane.locator('[data-project-turn-status="working"]').waitFor()

    const sentBeforeRetry = await page.evaluate(
      () => window.__projectsE2E!.sentMessages.length,
    )
    await emitTurnPhase('vela-core', 'channel', 'error', {
      error: 'Coordinator exited with status 1',
      updatedAt: now + 4_000,
    })
    await turnErr.waitFor()
    expect(await turnErr.innerText()).toContain(
      'Coordinator exited with status 1',
    )
    await mainPane.locator('[data-project-turn-retry="true"]').click()
    await waitUntil(
      () =>
        page.evaluate(
          (before) =>
            window.__projectsE2E!.sentMessages.length > before &&
            window.__projectsE2E!.sentMessages[
              window.__projectsE2E!.sentMessages.length - 1
            ]?.content === 'Enable strict token rotation',
          sentBeforeRetry,
        ),
      'Retry button resent last human prompt',
    )

    await emitTurnPhase('vela-core', 'channel', 'silent', {
      durationMs: 3_400,
      updatedAt: now + 6_000,
    })
    await mainPane.locator('[data-project-turn-status="silent"]').waitFor()
    await mainPane.locator('[data-project-turn-open-session="true"]').click()
    await page
      .locator(
        '[data-project-main-pane="vela-core"][data-project-main-mode="session"]',
      )
      .waitFor()
    await clickModeSwitch('main:vela-core', 'Messages')
    await mainPane.waitFor()

    // Completed divider appears when trailing message is from Coordinator & duration >= 1s
    await page.evaluate((ts) => {
      window.__projectsE2E!.pushMessage('vela-core', 'channel', {
        id: 'msg_coord_done',
        projectSlug: 'vela-core',
        target: 'channel',
        author: { kind: 'coordinator' },
        content: 'Strict token rotation enabled across all workers.',
        timestamp: ts + 14_000,
      })
    }, now)
    await emitTurnPhase('vela-core', 'channel', 'completed', {
      durationMs: 12_000,
      updatedAt: now + 14_000,
    })
    const completedDivider = mainPane.locator(
      '[data-project-turn-status="completed"]',
    )
    await completedDivider.waitFor()
    expect(await completedDivider.innerText()).toContain('12s')

    // Thread -> Channel inter-agent message defaults to collapsed; clicking expands full body
    await page.evaluate((ts) => {
      window.__projectsE2E!.pushMessage('vela-core', 'channel', {
        id: 'msg_ch_from_thread',
        projectSlug: 'vela-core',
        target: 'channel',
        author: {
          kind: 'thread',
          threadId: 'th-1',
          threadTitle: 'Auth Hardening',
        },
        content:
          'Reported token-rotation audit completion back to the channel.',
        timestamp: ts + 15_000,
      })
    }, now)
    const chThreadMsg = mainPane.locator(
      '[data-project-message="msg_ch_from_thread"]',
    )
    await chThreadMsg.waitFor()
    expect(await chThreadMsg.getAttribute('data-project-relay-collapsed')).toBe(
      'true',
    )
    await mainPane
      .locator('[data-project-relay-toggle="msg_ch_from_thread"]')
      .click()
    expect(await chThreadMsg.getAttribute('data-project-relay-collapsed')).toBe(
      'false',
    )
    expect(
      await mainPane
        .locator('[data-project-relay-body="msg_ch_from_thread"]')
        .innerText(),
    ).toContain('Reported token-rotation audit completion back to the channel.')

    // 6b. Resolve P2P approval straight from Overview Pending Decisions
    await decisions
      .locator(
        '[data-decision-p2p="p2p-v3-1"] [data-decision-p2p-action="allow_once"]',
      )
      .click()
    await waitUntil(
      async () =>
        (await decisions.locator('[data-decision-p2p="p2p-v3-1"]').count()) ===
        0,
      'P2P approval removed from Pending Decisions after Allow once',
    )

    // 7. Toggle Main [Messages | Session] -> Session renders HerdrChatView -> toggle back to Messages
    await clickModeSwitch('main:vela-core', 'Session')
    await page
      .locator(
        '[data-project-main-pane="vela-core"][data-project-main-mode="session"]',
      )
      .waitFor()
    await clickModeSwitch('main:vela-core', 'Messages')
    await mainPane.waitFor()

    // 7b. Blocked Main Coordinator renders actionable approval card directly in Messages mode
    await page.evaluate(() => {
      window.__projectsE2E!.setTerminalApproval('local/main-vela-core', {
        address: 'local/main-vela-core',
        foregroundPid: 4242,
        turn: 1,
        statusKind: 'permission',
        observedAtMs: Date.now(),
        parsed: {
          kind: 'permission',
          mode: 'numbered',
          title: 'Allow Coordinator to run git status?',
          screen:
            'Allow Coordinator to run git status?\n1. Yes, allow once\n2. No',
          options: [
            {
              number: '1',
              label: 'Yes, allow once',
              keys: ['1'],
              primary: true,
            },
            {
              number: '2',
              label: 'No',
              keys: ['2'],
            },
          ],
        },
      })
    })
    const mainApproval = mainPane.locator(
      '[data-project-main-approval="vela-core"]',
    )
    await mainApproval.waitFor()
    expect(await mainApproval.innerText()).toContain(
      'Allow Coordinator to run git status?',
    )
    await mainApproval.locator('button', { hasText: 'Yes, allow once' }).click()
    await waitUntil(
      () =>
        page.evaluate(() =>
          window.__projectsE2E!.herdrApprovalResolves.some(
            (r) =>
              r.terminal === 'local/main-vela-core' &&
              r.action.kind === 'select' &&
              r.action.optionIndex === 0,
          ),
        ),
      'Main Coordinator approval resolved directly from Messages mode',
    )
    await waitUntil(
      async () => (await mainApproval.count()) === 0,
      'Main Coordinator approval slot cleared after resolution',
    )

    // 8. Click `[[thread:th-1]]` pill -> ThreadDrilldown defaults to Messages with Quoted Root + Subscriptions + presence view
    await mainPane.locator('[data-project-thread-pill="th-1"]').click()
    const drill = page.locator(
      '[data-project-thread-drilldown="th-1"][data-thread-drilldown-mode="messages"]',
    )
    await drill.waitFor()
    await drill.locator('[data-thread-quoted-root="msg_root_human"]').waitFor()
    expect(
      await drill
        .locator('[data-thread-quoted-root="msg_root_human"]')
        .innerText(),
    ).toContain('Audit token rotation')
    await drill.locator('[data-thread-sub-pr="glows777/Vela#1353"]').waitFor()
    await drill.locator('[data-thread-sub-url="sub_url_ci"]').waitFor()

    // Coordinator -> Thread inter-agent relay defaults to collapsed, while Thread's own reply stays expanded
    const relayRow = drill.locator('[data-project-message="msg_th1_relay"]')
    await relayRow.waitFor()
    expect(await relayRow.getAttribute('data-project-relay-collapsed')).toBe(
      'true',
    )
    const relayToggle = drill.locator(
      '[data-project-relay-toggle="msg_th1_relay"]',
    )
    expect(await relayToggle.getAttribute('aria-expanded')).toBe('false')
    const relayBody = drill.locator('[data-project-relay-body="msg_th1_relay"]')
    expect(await relayBody.isVisible()).toBe(false)
    await relayToggle.click()
    expect(await relayToggle.getAttribute('aria-expanded')).toBe('true')
    expect(await relayRow.getAttribute('data-project-relay-collapsed')).toBe(
      'false',
    )
    expect(await relayBody.innerText()).toContain('Verify token replay guards')
    await relayToggle.click()
    expect(await relayRow.getAttribute('data-project-relay-collapsed')).toBe(
      'true',
    )
    const threadReplyRow = drill.locator(
      '[data-project-message="msg_th1_reply"]',
    )
    expect(
      await threadReplyRow.getAttribute('data-project-relay-collapsed'),
    ).toBeNull()
    expect(await threadReplyRow.innerText()).toContain(
      'Verified constant-time token comparison',
    )
    // Compact 440px drawer unified composer has attach + model badge and zero horizontal overflow
    await drill.locator('[data-project-composer-attach="true"]').waitFor()
    await drill
      .locator('[data-project-composer-model-fallback="true"]')
      .waitFor()
    const drillOverflow = await drill.evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    )
    expect(drillOverflow).toBeLessThanOrEqual(1)
    await waitUntil(
      () =>
        page.evaluate(() =>
          window.__projectsE2E!.presenceViews.some(
            (v) =>
              v.projectSlug === 'vela-core' &&
              v.view === 'thread' &&
              v.threadId === 'th-1',
          ),
        ),
      'setPresenceView updated to thread th-1 on drill-down',
    )

    // Thread draft isolation + empty working (`th-2`) vs idle (`th-idle`) thread states (0 legacy hints)
    await drill
      .locator('[data-project-msg-input="thread:th-1"]')
      .fill('Draft scoped to th-1')
    await drill.locator('[data-thread-drilldown-back="true"]').click()
    await page.locator('[data-thread-row="th-2"]').click()
    const drill2 = page.locator(
      '[data-project-thread-drilldown="th-2"][data-thread-drilldown-mode="messages"]',
    )
    await drill2.waitFor()
    await drill2.locator('[data-project-turn-status="working"]').waitFor()
    expect(
      await drill2
        .locator(
          '[data-project-legacy-history-hint], [data-project-message-empty="true"]',
        )
        .count(),
    ).toBe(0)
    expect(
      await drill2
        .locator('[data-project-msg-input="thread:th-2"]')
        .inputValue(),
    ).toBe('')
    await drill2.locator('[data-thread-fullscreen-btn="th-2"]').click()
    const fullscreen2 = page.locator(
      '[data-thread-fullscreen-dialog="th-2"][data-fullscreen-mode="messages"]',
    )
    await fullscreen2.waitFor()
    await fullscreen2.locator('[data-project-turn-status="working"]').waitFor()
    expect(
      await fullscreen2
        .locator(
          '[data-project-legacy-history-hint], [data-project-message-empty="true"]',
        )
        .count(),
    ).toBe(0)
    await clickModeSwitch('fullscreen:th-2', 'Session')
    await page
      .locator(
        '[data-thread-fullscreen-dialog="th-2"][data-fullscreen-mode="session"]',
      )
      .waitFor()
    await page.keyboard.press('Escape')
    await waitUntil(
      async () =>
        (await page
          .locator('[data-thread-fullscreen-dialog="th-2"]')
          .count()) === 0,
      'fullscreen th-2 closed cleanly',
    )

    await drill2.locator('[data-thread-drilldown-back="true"]').click()
    await page.locator('[data-thread-row="th-idle"]').click()
    const drillIdle = page.locator(
      '[data-project-thread-drilldown="th-idle"][data-thread-drilldown-mode="messages"]',
    )
    await drillIdle.waitFor()
    const idleEmpty = drillIdle.locator('[data-project-message-empty="true"]')
    await idleEmpty.waitFor()
    expect(await idleEmpty.innerText()).toContain(
      'No messages in this thread yet.',
    )
    expect(
      await drillIdle.locator('[data-project-legacy-history-hint]').count(),
    ).toBe(0)
    await clickModeSwitch('thread:th-idle', 'Session')
    const drillIdleSession = page.locator(
      '[data-project-thread-drilldown="th-idle"][data-thread-drilldown-mode="session"]',
    )
    await drillIdleSession.waitFor()
    const steerInput = drillIdleSession.locator(
      '[data-thread-steer-input="th-idle"]',
    )
    await steerInput.fill('Preserve session steer draft')
    await clickModeSwitch('thread:th-idle', 'Messages')
    await drillIdle.waitFor()
    await clickModeSwitch('thread:th-idle', 'Session')
    await drillIdleSession.waitFor()
    expect(await steerInput.inputValue()).toBe('Preserve session steer draft')
    await clickModeSwitch('thread:th-idle', 'Messages')
    await drillIdle.waitFor()
    await drillIdle.locator('[data-thread-drilldown-back="true"]').click()
    await page.locator('[data-thread-row="th-1"]').click()
    await drill.waitFor()
    const drillInput = drill.locator('[data-project-msg-input="thread:th-1"]')
    expect(await drillInput.inputValue()).toBe('Draft scoped to th-1')

    // Send a thread message in Messages mode
    await drillInput.fill('Proceed with strict rotation')
    await drill.locator('[data-project-msg-send="thread:th-1"]').click()
    await waitUntil(
      async () =>
        (await drill.innerText()).includes('Proceed with strict rotation'),
      'thread message appended in pure Thread Message Log',
    )

    // 9. Open Fullscreen Thread Dialog -> shares reactive draft with mounted Drilldown -> sending clears both -> Session switch
    await drillInput.fill('Shared draft from drilldown')
    await drill.locator('[data-thread-fullscreen-btn="th-1"]').click()
    const fullscreen = page.locator(
      '[data-thread-fullscreen-dialog="th-1"][data-fullscreen-mode="messages"]',
    )
    await fullscreen.waitFor()
    await fullscreen
      .locator('[data-thread-quoted-root="msg_root_human"]')
      .waitFor()
    await fullscreen
      .locator('[data-thread-sub-pr="glows777/Vela#1353"]')
      .waitFor()
    const fullscreenInput = fullscreen.locator(
      '[data-project-msg-input="fullscreen:th-1"]',
    )
    expect(await fullscreenInput.inputValue()).toBe(
      'Shared draft from drilldown',
    )
    await fullscreenInput.fill('Edited and sent from fullscreen')
    await fullscreen
      .locator('[data-project-msg-send="fullscreen:th-1"]')
      .click()
    await waitUntil(
      async () =>
        (await fullscreen.innerText()).includes(
          'Edited and sent from fullscreen',
        ),
      'fullscreen send appended to thread message log',
    )
    await clickModeSwitch('fullscreen:th-1', 'Session')
    await page
      .locator(
        '[data-thread-fullscreen-dialog="th-1"][data-fullscreen-mode="session"]',
      )
      .waitFor()
    await page.keyboard.press('Escape')
    await waitUntil(
      async () =>
        (await page
          .locator('[data-thread-fullscreen-dialog="th-1"]')
          .count()) === 0,
      'fullscreen closed cleanly',
    )
    expect(await drillInput.inputValue()).toBe('')

    // 10. Window focus return re-emits setPresenceView for Catch-up Wake
    const beforeFocusCount = await page.evaluate(
      () => window.__projectsE2E!.presenceViews.length,
    )
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitUntil(
      () =>
        page.evaluate(
          (n) => window.__projectsE2E!.presenceViews.length > n,
          beforeFocusCount,
        ),
      'window focus re-emitted setPresenceView',
    )

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await turnControlsScript.dispose()
    await script.dispose()
  }
}, 45_000)
