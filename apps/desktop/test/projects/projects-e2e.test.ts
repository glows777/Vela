import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { PROJECT_LABEL_KEY } from '../../src/shared/projects.ts'
import {
  initialSettings,
  setupRendererHarness,
} from '../renderer-test-harness.ts'
import { makeTerminal, waitUntil } from '../support/fixtures.ts'
import { installProjectsE2EBridge } from './projects-e2e-fixture.ts'

function makeBaseE2ETerminal(now: number) {
  return makeTerminal('base', {
    engine: 'claude',
    name: 'base',
    title: 'base',
    labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/fixture/vela',
    created_ms: now - 30_000,
    pid: 100,
    rows: 36,
    status: { state: 'idle', app: 'claude' },
    status_ms: now - 5_000,
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela',
    },
    identity: 'id-base',
  })
}

async function measureAnchoredCardAndLater(page: Page) {
  return await page.evaluate(() => {
    const card = document.querySelector<HTMLElement>(
      '[data-propose-threads-card="prop-anchored"]',
    )
    const later = document.querySelector<HTMLElement>(
      '[data-project-message="msg-later-1"]',
    )
    return {
      cardY: card?.getBoundingClientRect().top ?? 0,
      laterY: later?.getBoundingClientRect().top ?? 0,
    }
  })
}

function makeCleanE2EBridgeArgs(
  now: number,
  opts?: { locale?: 'en' | 'zh-Hans'; slug?: string; name?: string },
) {
  const slug = opts?.slug ?? 'vela-leader'
  return {
    settingsArg: opts?.locale
      ? { ...initialSettings, locale: opts.locale }
      : initialSettings,
    nowMs: now,
    projLabelKey: PROJECT_LABEL_KEY,
    baseProject: {
      schemaVersion: 1,
      id: `proj-${slug}`,
      slug,
      name: opts?.name ?? 'Vela Leader',
      goal: 'Coordinate work cleanly',
      repos: [
        {
          id: 'r-vela',
          path: '/fixture/vela',
          machine: null,
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: { engine: 'claude' as const, model: 'sonnet-4' },
        defaultThread: { engine: 'agy' as const, model: 'gemini' },
      },
      useAccountMemory: true,
      p2pEnabled: true,
      autoSleepIdleThreads: true,
      worktreeSetupScript: '',
      pinned: false,
      archived: false,
      mainTerminalAddress: null,
      createdAt: now - 60_000,
      updatedAt: now - 60_000,
    },
    baseTerminal: makeBaseE2ETerminal(now),
    dirtyInspection: {
      machine: null,
      isGitRepo: true,
      isWorktree: false,
      repoRoot: '/fixture/vela',
      worktreePath: '/fixture/vela',
      branchName: 'main',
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
      aheadOfDefaultCount: 0,
      landed: true,
      landedState: {
        landed: true,
        reason: 'clean' as const,
        headSha: 'abc1234',
        baseRef: 'main',
        baseSha: 'abc1234',
        cached: false,
      },
      safeToRemove: true,
      warnings: [],
    },
    prStatus: { available: false as const, checkedAtMs: now, cached: false },
    gitStatus: {
      isRepo: true,
      branch: 'main',
      ahead: 0,
      behind: 0,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    },
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice E2 Electron E2E: empty Project -> batch proposal -> H1 inline pill -> pure drill-down + 409 Ask + steer -> fullscreen HerdrChatView -> P2P approval -> dirty Delete check', async () => {
  const now = Date.UTC(2026, 11, 27, 9, 0, 0)

  const script = await page.addInitScript(installProjectsE2EBridge, {
    settingsArg: initialSettings,
    nowMs: now,
    projLabelKey: PROJECT_LABEL_KEY,
    baseProject: {
      schemaVersion: 1,
      id: 'proj-vela-website',
      slug: 'vela-website',
      name: 'Vela Website',
      goal: 'Keep docs synced',
      repos: [
        {
          id: 'r-web',
          path: '/fixture/vela-website',
          machine: null,
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: { engine: 'claude', model: 'sonnet-4' },
        defaultThread: { engine: 'codex', model: 'gpt-5.4' },
      },
      useAccountMemory: true,
      p2pEnabled: true,
      autoSleepIdleThreads: true,
      worktreeSetupScript: '',
      pinned: false,
      archived: false,
      mainTerminalAddress: null,
      createdAt: now - 60_000,
      updatedAt: now - 60_000,
    },
    baseTerminal: makeBaseE2ETerminal(now),
    dirtyInspection: {
      machine: null,
      isGitRepo: true,
      isWorktree: true,
      repoRoot: '/fixture/vela',
      worktreePath: '/fixture/wt/vela-core/th-1',
      branchName: 'feat/th-1',
      detached: false,
      defaultBranch: 'main',
      headSha: 'abc1234',
      dirty: true,
      dirtyCount: 2,
      stagedCount: 1,
      unstagedCount: 1,
      untrackedCount: 0,
      dirtyFiles: ['src/auth.ts', 'src/policy.ts'],
      unpushedCount: 1,
      aheadOfDefaultCount: 1,
      landed: false,
      landedState: {
        landed: false,
        reason: 'dirty',
        headSha: 'abc1234',
        baseRef: 'main',
        baseSha: 'def5678',
        cached: false,
      },
      safeToRemove: false,
      warnings: [],
    },
    prStatus: {
      available: true,
      branch: 'feat/th-1',
      pr: {
        number: 1255,
        title: 'Projects v2 E2',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/glows777/Vela/pull/1255',
        ci: 'passing',
        headRefName: 'feat/th-1',
        baseRefName: 'main',
      },
      checkedAtMs: now,
      cached: false,
    },
    gitStatus: {
      isRepo: true,
      branch: 'feat/th-1',
      ahead: 1,
      behind: 0,
      files: [
        {
          path: 'src/auth.ts',
          status: 'M',
          staged: false,
          additions: 12,
          deletions: 3,
          binary: false,
        },
      ],
      totalAdditions: 12,
      totalDeletions: 3,
    },
  })

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()

    // 1. Left sidebar renders single-row PROJECTS v2
    await page.locator('[data-sidebar-project="vela-website"]').waitFor()
    expect(
      await page.locator('[data-sidebar-projects="true"]').isVisible(),
    ).toBe(true)

    // 2. Create empty Project via `+` -> NewProjectDialog
    await page.locator('[data-sidebar-new-project="true"]').click()
    await page.locator('#proj-name').fill('Vela Core')
    await page
      .locator('[data-new-project-repo-row="0"] input')
      .fill('/fixture/vela-core')
    await page.locator('[data-new-project-submit="true"]').click()

    // Empty Project opens with Overview collapsed
    await page.locator('[data-project-workspace="vela-core"]').waitFor()
    expect(await page.locator('[data-project-overview="true"]').count()).toBe(0)

    // 3. Send first message in Main Messages mode -> auto-launches Main & renders inline `• Thread` pill
    await page
      .locator('[data-project-msg-input="channel:vela-core"]')
      .fill('Split Projects v2 slices cleanly')
    await page.locator('[data-project-msg-send="channel:vela-core"]').click()
    await page.evaluate((ts) => {
      window.__projectsE2E!.pushMessage('vela-core', 'channel', {
        id: 'msg-coord-1',
        projectSlug: 'vela-core',
        target: 'channel',
        author: { kind: 'coordinator' },
        content: 'Tracking [[thread:th-1|Auth Policy]] cleanly.',
        timestamp: ts + 500,
      })
    }, now)
    await page.locator('[data-project-thread-pill="th-1"]').waitFor()

    // 4. Push `Start new threads` batch proposal -> verify compact layout, prompt disclosure, and auto-collapse after Start all
    await page.evaluate((ts) => {
      window.__projectsE2E!.pushProposal('vela-core', {
        id: 'prop-e2',
        projectSlug: 'vela-core',
        summary:
          'Parallel 2-engine worker slices covering policy guard audit and regression test synchronization across isolated worktrees without touching active PR branches.',
        status: 'pending',
        items: [
          {
            id: 'pi-1',
            title: 'Auth Policy',
            prompt:
              'Audit `policy-guard.ts` across **Vela Desktop** to verify fail-closed ACLs. ## Scope & Rules 1. Inspect every guard path and document findings in detail. 2. Run all unit tests before reporting.',
            engine: 'claude',
            status: 'pending',
          },
          {
            id: 'pi-2',
            title: 'Sync Tests',
            description: 'Add regression coverage for sync edge cases.',
            prompt: 'Add regression suite covering reconnect and retry loops.',
            engine: 'codex',
            status: 'pending',
          },
        ],
        createdAt: ts,
        updatedAt: ts,
      })
    }, now)

    const proposalCard = page.locator('[data-propose-threads-card="prop-e2"]')
    await proposalCard.waitFor()
    // Verify uncrushed single-line heading, clamped summary, and compact height (raw prompt hidden by default)
    const pendingGeo = await proposalCard.evaluate((el) => {
      const cardRect = el.getBoundingClientRect()
      const heading = el.querySelector('header span')
      const headingRect = heading?.getBoundingClientRect()
      return {
        cardHeight: Math.round(cardRect.height),
        headingHeight: Math.round(headingRect?.height ?? 0),
        text: el.textContent ?? '',
      }
    })
    expect(pendingGeo.headingHeight).toBeGreaterThan(0)
    expect(pendingGeo.headingHeight).toBeLessThanOrEqual(24)
    expect(pendingGeo.cardHeight).toBeLessThan(320)
    expect(pendingGeo.text).not.toContain('## Scope & Rules')
    expect(pendingGeo.text).toContain(
      'Add regression coverage for sync edge cases.',
    )

    // Verify on-demand Prompt disclosure toggle & fail-loudly clipboard error handling
    await page.locator('[data-proposal-prompt-toggle="pi-1"]').click()
    await page.locator('[data-proposal-prompt-body="pi-1"]').waitFor()
    expect(
      await page.locator('[data-proposal-prompt-body="pi-1"]').innerText(),
    ).toContain('## Scope & Rules')
    await page.evaluate(() => {
      const w = window as unknown as {
        vela?: { copyMessageCode?: (text: string) => Promise<void> }
      }
      if (w.vela) {
        w.vela.copyMessageCode = async () => {
          throw new Error('Clipboard permission denied')
        }
      }
    })
    await page.locator('[data-proposal-prompt-copy="pi-1"]').click()
    const copyAlert = proposalCard.locator('[role="alert"]')
    await copyAlert.waitFor()
    expect(await copyAlert.innerText()).toContain('Clipboard permission denied')
    await page.locator('[data-proposal-prompt-toggle="pi-1"]').click()

    await page.locator('[data-proposal-start-all="prop-e2"]').click()

    // Settled card auto-collapses into a compact single-line bar with Details expansion
    const settledCard = page.locator(
      '[data-propose-threads-card="prop-e2"][data-proposal-settled-compact="true"]',
    )
    await settledCard.waitFor()
    const settledHeight = await settledCard.evaluate((el) =>
      Math.round(el.getBoundingClientRect().height),
    )
    expect(settledHeight).toBeLessThan(88)
    await page.locator('[data-proposal-toggle-details="prop-e2"]').click()
    await page.locator('[data-proposal-item="pi-1"]').waitFor()
    await page.locator('[data-proposal-toggle-details="prop-e2"]').click()
    await settledCard.waitFor()

    // Overview auto-expands with 4-state groups and ZERO Welcome back greeting
    await page.locator('[data-project-overview="true"]').waitFor()
    const overviewText = await page
      .locator('[data-project-overview="true"]')
      .innerText()
    expect(overviewText).not.toContain('Welcome back')
    await page.locator('[data-thread-group="waiting_human"]').waitFor()
    await page.locator('[data-thread-group="working"]').waitFor()
    // Native Todo pill present ONLY on th-1 (non-null), absent on th-2 (null)
    expect(await page.locator('[data-thread-todo-pill="th-1"]').count()).toBe(1)
    expect(await page.locator('[data-thread-todo-pill="th-2"]').count()).toBe(0)
    // Project-owned threads NEVER appear in left sidebar AGENTS
    expect(await page.locator('aside').first().innerText()).not.toContain(
      'Auth Policy',
    )
    // Sidebar PROJECTS row renders Pack A StatusMark (blocked) with zero legacy badge/dot & 0px overflow
    const projectSidebarParity = await page.evaluate(() => {
      const btn = document.querySelector<HTMLElement>(
        '[data-sidebar-project="vela-core"]',
      )
      const mark = btn?.querySelector<HTMLElement>('[data-status-mark]')
      const svg = mark?.querySelector<SVGSVGElement>('svg')
      if (!btn || !mark || !svg) return null
      const svgRect = svg.getBoundingClientRect()
      return {
        rowMark: btn.getAttribute('data-project-status-mark'),
        markState: mark.getAttribute('data-status-mark'),
        svgWidth: Math.round(svgRect.width),
        svgHeight: Math.round(svgRect.height),
        overflowPx: Math.max(0, btn.scrollWidth - btn.clientWidth),
        hasLegacyBadge: Boolean(
          document.querySelector('[data-project-waiting-badge]'),
        ),
        hasLegacyDot: Boolean(
          document.querySelector('[data-project-working-dot]'),
        ),
      }
    })
    expect(projectSidebarParity).toEqual({
      rowMark: 'blocked',
      markState: 'blocked',
      svgWidth: 13,
      svgHeight: 13,
      overflowPx: 0,
      hasLegacyBadge: false,
      hasLegacyDot: false,
    })

    // 5. Click inline `• Thread` pill in Main -> drills into right view (Messages default -> switch to Session)
    await page.locator('[data-project-thread-pill="th-1"]').click()
    await page.locator('[data-project-thread-drilldown="th-1"]').waitFor()
    const drillLocator = page.locator('[data-project-thread-drilldown="th-1"]')
    await drillLocator
      .locator('[data-project-mode-switch="thread:th-1"] label', {
        hasText: 'Session',
      })
      .click()
    await waitUntil(
      async () =>
        (await drillLocator.innerText()).includes(
          'Executing Auth Policy inside isolated worktree.',
        ),
      'Session transcript visible in ThreadDrilldown',
    )
    const drillText = await drillLocator.innerText()
    expect(drillText).toContain('Auth Policy')
    expect(drillText).toContain(
      'Executing Auth Policy inside isolated worktree.',
    )
    // Multi-step assistant messages merge into ONE canonical turn header
    expect(await drillLocator.locator('[data-turn-header]').count()).toBe(1)
    // Anti-Regression #3: NO `engine · host · branch` or `[Chat | Diff | Terminal]` sub-bar
    expect(drillText).not.toContain('feat/th-1')
    expect(drillText).not.toContain('Diff')

    // 5b. Drag-resize OverviewCard, verify localStorage persistence, double-click reset & keyboard resize
    const overviewEl = page.locator('[data-project-overview="true"]')
    const resizerEl = overviewEl.locator(
      'hr[aria-label="Resize Overview panel"]',
    )
    await resizerEl.waitFor()
    const initialWidth = Math.round((await overviewEl.boundingBox())!.width)
    expect(initialWidth).toBe(440)
    const rBox = (await resizerEl.boundingBox())!
    await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(
      rBox.x + rBox.width / 2 - 120,
      rBox.y + rBox.height / 2,
    )
    await page.mouse.up()
    await waitUntil(
      async () =>
        Math.abs(((await overviewEl.boundingBox())?.width ?? 0) - 560) <= 2,
      'OverviewCard widened to 560px via drag',
    )
    expect(
      await page.evaluate(() =>
        localStorage.getItem('vela.projects.overviewWidth'),
      ),
    ).toBe('560')
    await resizerEl.dblclick()
    await waitUntil(
      async () =>
        Math.abs(((await overviewEl.boundingBox())?.width ?? 0) - 440) <= 2,
      'OverviewCard reset to 440px via double-click',
    )
    expect(
      await page.evaluate(() =>
        localStorage.getItem('vela.projects.overviewWidth'),
      ),
    ).toBeNull()
    await resizerEl.focus()
    await page.keyboard.press('ArrowLeft')
    await waitUntil(
      async () =>
        Math.abs(((await overviewEl.boundingBox())?.width ?? 0) - 464) <= 2,
      'OverviewCard widened via ArrowLeft',
    )
    await page.keyboard.press('Home')
    await waitUntil(
      async () =>
        Math.abs(((await overviewEl.boundingBox())?.width ?? 0) - 440) <= 2,
      'OverviewCard reset via Home key',
    )
    // Overlay breakpoint (<= 980px) hides resizer handle cleanly
    await page.setViewportSize({ width: 920, height: 800 })
    await waitUntil(
      async () => (await resizerEl.count()) === 0,
      'OverviewCard hides resizer in <=980px overlay mode',
    )
    await page.setViewportSize({ width: 1280, height: 800 })
    await resizerEl.waitFor()

    // 6. Unified Ask card with v1 -> 409 conflict refresh -> v2
    await page.locator('[data-project-ask-card="th-1"]').waitFor()
    expect(await page.locator('[data-ask-lock-version="1"]').isVisible()).toBe(
      true,
    )
    await page
      .locator('[data-project-ask-card="th-1"] button', {
        hasText: 'Approve & Continue',
      })
      .click()
    await page.locator('[data-ask-lock-version="2"]').waitFor()

    // 7. Steer thread from compact bottom composer
    await page
      .locator('[data-thread-steer-input="th-1"]')
      .fill('Focus on lock-version tests')
    await page.locator('[data-thread-steer-send="th-1"]').click()
    await waitUntil(
      () => page.evaluate(() => window.__projectsE2E!.steered.length === 1),
      'steer message delivered',
    )

    // 8. Click `⤢` to open Fullscreen Thread Dialog -> switch to Session -> `<HerdrChatView />` Changes drawer
    await page.locator('[data-thread-fullscreen-btn="th-1"]').click()
    await page.locator('[data-thread-fullscreen-dialog="th-1"]').waitFor()
    await page
      .locator(
        '[data-thread-fullscreen-dialog="th-1"] [data-project-mode-switch="fullscreen:th-1"] label',
        { hasText: 'Session' },
      )
      .click()
    await page
      .locator(
        '[data-thread-fullscreen-dialog="th-1"] [data-inspector-trigger="change"]',
      )
      .click()
    await waitUntil(
      () =>
        page
          .locator('[data-thread-fullscreen-dialog="th-1"]')
          .innerText()
          .then((txt) => txt.includes('src/auth.ts')),
      'fullscreen Changes drawer lists src/auth.ts',
    )
    // Press Esc closes fullscreen dialog back to Project
    await page.keyboard.press('Escape')
    await waitUntil(
      async () =>
        (await page
          .locator('[data-thread-fullscreen-dialog="th-1"]')
          .count()) === 0,
      'fullscreen dialog closed by Escape',
    )

    // 9. Verify Fullscreen wake guards: done thread -> 0 wakes; offline working thread returning no_session -> exactly 1 wake + error alert (no loop!)
    await page.evaluate((ts) => {
      const doneAddr = 'local/proj-vela-core-th-done'
      window.__projectsE2E!.pushThread(
        'vela-core',
        {
          id: 'th-done',
          title: 'Completed Migration',
          terminalAddress: doneAddr,
          machine: null,
          engine: 'codex',
          status: 'done',
          pinned: false,
          createdAt: ts,
          updatedAt: ts,
        },
        [
          {
            id: 'done-u1',
            sessionId: doneAddr,
            role: 'user',
            text: 'Forwarded offline migration task',
            createdAt: new Date(ts).toISOString(),
          },
          {
            id: 'done-a1',
            sessionId: doneAddr,
            role: 'assistant',
            text: '',
            tools: [{ id: 'done-t1', name: 'bash', status: 'done' }],
            createdAt: new Date(ts + 1000).toISOString(),
          },
          {
            id: 'done-a2',
            sessionId: doneAddr,
            role: 'assistant',
            text: 'Offline migration verified.',
            createdAt: new Date(ts + 2500).toISOString(),
          },
        ],
      )
      window.__projectsE2E!.pushThread('vela-core', {
        id: 'th-offline',
        title: 'Reclaimed Worker',
        terminalAddress: 'local/proj-vela-core-th-offline',
        machine: null,
        engine: 'codex',
        status: 'working',
        pinned: false,
        createdAt: ts,
        updatedAt: ts,
      })
    }, now)
    // Back to Threads list -> expand Done -> click th-done -> offline projects.read stays readable and click-to-resume calls wakeThread once (no loop)
    await page.locator('[data-thread-drilldown-back="true"]').click()
    await page.locator('[data-thread-group-toggle="done"]').click()
    await page.locator('[data-thread-row="th-done"]').click()
    const doneDrill = page.locator('[data-project-thread-drilldown="th-done"]')
    await doneDrill.waitFor()
    await doneDrill
      .locator('[data-project-mode-switch="thread:th-done"] label', {
        hasText: 'Session',
      })
      .click()
    await waitUntil(
      async () =>
        (await doneDrill.innerText()).includes('Offline migration verified.'),
      'offline projects.read transcript hydrated',
    )
    expect(await doneDrill.locator('[data-turn-header]').count()).toBe(1)
    await Bun.sleep(150)
    expect(await page.evaluate(() => window.__projectsE2E!.wakeCalls)).toEqual([
      'th-done',
    ])
    await page.locator('[data-thread-fullscreen-btn="th-done"]').click()
    await page.locator('[data-thread-fullscreen-dialog="th-done"]').waitFor()
    await Bun.sleep(150)
    expect(await page.evaluate(() => window.__projectsE2E!.wakeCalls)).toEqual([
      'th-done',
      'th-done',
    ])
    await page.keyboard.press('Escape')
    await waitUntil(
      async () =>
        (await page
          .locator('[data-thread-fullscreen-dialog="th-done"]')
          .count()) === 0,
      'done fullscreen dialog closed',
    )
    // Back to Threads list -> open th-offline -> drill-down and Fullscreen each attempt wake once, surfacing no_session with zero loop
    await page.locator('[data-thread-drilldown-back="true"]').click()
    await page.locator('[data-thread-row="th-offline"]').click()
    await page.locator('[data-thread-fullscreen-btn="th-offline"]').click()
    await page.locator('[data-fullscreen-wake-error="th-offline"]').waitFor()
    expect(
      await page
        .locator('[data-fullscreen-wake-error="th-offline"]')
        .innerText(),
    ).toContain('no_session')
    await Bun.sleep(200)
    expect(await page.evaluate(() => window.__projectsE2E!.wakeCalls)).toEqual([
      'th-done',
      'th-done',
      'th-offline',
      'th-offline',
    ])
    await page.keyboard.press('Escape')
    await waitUntil(
      async () =>
        (await page
          .locator('[data-thread-fullscreen-dialog="th-offline"]')
          .count()) === 0,
      'offline fullscreen dialog closed',
    )

    // 10. Push 3-button P2P Approval Card -> click `Always allow` -> calm settled state
    await page.evaluate((ts) => {
      window.__projectsE2E!.pushP2PApproval('vela-core', {
        id: 'p2p-e2',
        fromProjectSlug: 'vela-core',
        toProjectSlug: 'vela-website',
        mode: 'ask',
        body: 'Sync Projects v2 release notes?',
        status: 'pending',
        createdAt: ts,
      })
    }, now)
    await page.locator('[data-p2p-approval-card="p2p-e2"]').waitFor()
    await page
      .locator(
        '[data-p2p-approval-card="p2p-e2"] [data-p2p-decision="always_allow"]',
      )
      .click()
    await page
      .locator(
        '[data-p2p-approval-card="p2p-e2"][data-p2p-status="always_allowed"]',
      )
      .waitFor()
    expect(
      await page.evaluate(() => window.__projectsE2E!.p2pDecisions),
    ).toEqual([{ approvalId: 'p2p-e2', decision: 'always_allow' }])

    // 10. Right-click standalone agent in AGENTS -> Move to Project… -> adopt into vela-website
    await page.evaluate(() =>
      window.__projectsE2E!.setNextContextMenuAction('move-to-project'),
    )
    await page.getByText('Standalone Helper').click({ button: 'right' })
    await page.locator('[data-move-to-project-option="vela-website"]').waitFor()
    await page.locator('[data-move-to-project-option="vela-website"]').click()
    await waitUntil(
      () => page.evaluate(() => window.__projectsE2E!.adopted.length === 1),
      'standalone terminal adopted into project',
    )

    // 11. Right-click Project -> Delete runs inspectWorktree dirty/unmerged safety check
    await page.evaluate(() =>
      window.__projectsE2E!.setNextContextMenuAction('delete'),
    )
    await page
      .locator('[data-sidebar-project="vela-core"]')
      .click({ button: 'right' })
    await page.locator('[data-delete-worktree-warning="true"]').waitFor()
    await page.locator('[data-confirm-delete-project="true"]').click()
    await waitUntil(
      () =>
        page.evaluate(() =>
          window.__projectsE2E!.deletedSlugs.includes('vela-core'),
        ),
      'project deleted via dirty check dialog',
    )

    // 12. Toggle sidebar with Cmd+\ (macOS) or Ctrl+\ (Linux/Windows)
    const sidebarMod = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.keyboard.press(`${sidebarMod}+Backslash`)
    await waitUntil(
      () => page.locator('[data-sidebar-collapsed="true"]').first().isVisible(),
      `sidebar collapsed by ${sidebarMod}+\\`,
    )
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 45_000)

test('Projects proposal cards scroll inside Session Conversation and stay anchored chronologically without sticking to bottom after resolution', async () => {
  const now = Date.UTC(2026, 11, 31, 3, 30, 0)
  const longPromptA = Array.from(
    { length: 28 },
    (_, i) =>
      `Step ${i + 1}: Refresh en/zh/ja website copy and verify anatomyRevision pin without regressing links.`,
  ).join('\n')
  const longPromptB = Array.from(
    { length: 24 },
    (_, i) =>
      `Check ${i + 1}: Audit weekly metrics, slop ratchet, and three user journeys across main.`,
  ).join('\n')

  const script = await page.addInitScript(
    installProjectsE2EBridge,
    makeCleanE2EBridgeArgs(now),
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    await page.locator('[data-sidebar-project="vela-leader"]').click()
    await page.locator('[data-project-workspace="vela-leader"]').waitFor()

    // Launch Main session by sending a channel message
    await page
      .locator('[data-project-msg-input="channel:vela-leader"]')
      .fill('Run next wave checks')
    await page.locator('[data-project-msg-send="channel:vela-leader"]').click()
    await waitUntil(
      async () =>
        (await page
          .locator(
            '[data-project-mode-switch="main:vela-leader"] input[value="session"]',
          )
          .isDisabled()) === false,
      'Main session mode enabled',
    )

    // 1A: Push tall unanchored pending proposal (8 tracks + long prompts) and switch to Session view
    await page.evaluate(
      ({ ts, promptA, promptB }) => {
        window.__projectsE2E!.pushProposal(
          'vela-leader',
          {
            id: 'prop-tall',
            projectSlug: 'vela-leader',
            summary: 'Zero-conflict parallel wave',
            status: 'pending',
            items: [
              {
                id: 'pt-1',
                title: 'Website copy refresh',
                description: 'Refresh en/zh/ja copy and anatomyRevision pin.',
                prompt: promptA,
                engine: { engine: 'agy' },
                branchName: 'docs/refresh-copy',
                status: 'pending',
              },
              {
                id: 'pt-2',
                title: 'Weekly health check',
                description: 'Audit metrics, slop ratchet, and journeys.',
                prompt: promptB,
                engine: { engine: 'codex' },
                status: 'pending',
              },
              ...Array.from({ length: 6 }, (_, idx) => ({
                id: `pt-extra-${idx + 3}`,
                title: `Parallel verification track ${idx + 3}`,
                description: `Validate isolated slice ${idx + 3} without locking Session scroll.`,
                prompt: `Execute isolated verification slice ${idx + 3}.`,
                engine: { engine: 'claude' as const },
                status: 'pending' as const,
              })),
            ],
            createdAt: ts,
            updatedAt: ts,
          },
          { unanchored: true },
        )
      },
      { ts: now, promptA: longPromptA, promptB: longPromptB },
    )
    await page.locator('[data-propose-threads-card="prop-tall"]').waitFor()

    await page
      .locator('[data-project-mode-switch="main:vela-leader"] label', {
        hasText: 'Session',
      })
      .click()
    await page
      .locator(
        '[data-project-main-mode="session"] [data-propose-threads-card="prop-tall"]',
      )
      .waitFor()
    // Expand both long prompts so the card genuinely exceeds the Session viewport height
    await page
      .locator(
        '[data-project-main-mode="session"] [data-proposal-prompt-toggle="pt-1"]',
      )
      .click()
    await page
      .locator(
        '[data-project-main-mode="session"] [data-proposal-prompt-toggle="pt-2"]',
      )
      .click()
    await waitUntil(
      async () =>
        (await page
          .locator(
            '[data-project-main-mode="session"] [data-proposal-prompt-body="pt-2"]',
          )
          .isVisible()) === true,
      'expanded proposal prompts visible inside Session view',
    )

    const sessionGeom = await page.evaluate(() => {
      const scrollEl = document.querySelector<HTMLElement>(
        '[data-project-main-mode="session"] [data-conversation-scroll="true"]',
      )
      const cardEl = document.querySelector<HTMLElement>(
        '[data-project-main-mode="session"] [data-propose-threads-card="prop-tall"]',
      )
      const composerEl = document.querySelector<HTMLElement>(
        '[data-project-main-mode="session"] textarea',
      )
      if (!scrollEl || !cardEl) {
        return {
          hasScroll: Boolean(scrollEl),
          hasCard: Boolean(cardEl),
          cardInsideScroll: false,
          scrollBoxHeight: 0,
          scrollHeight: 0,
          clientHeight: 0,
          scrolledTop: 0,
          composerBottom: 99999,
          viewportHeight: window.innerHeight,
        }
      }
      const scrollRect = scrollEl.getBoundingClientRect()
      const cardInsideScroll = scrollEl.contains(cardEl)
      scrollEl.scrollTop = 0
      scrollEl.scrollTop = 260
      const scrolledTop = scrollEl.scrollTop
      const composerRect = composerEl?.getBoundingClientRect()
      return {
        hasScroll: true,
        hasCard: true,
        cardInsideScroll,
        scrollBoxHeight: scrollRect.height,
        scrollHeight: scrollEl.scrollHeight,
        clientHeight: scrollEl.clientHeight,
        scrolledTop,
        composerBottom: composerRect ? composerRect.bottom : 99999,
        viewportHeight: window.innerHeight,
      }
    })
    expect(sessionGeom.cardInsideScroll).toBe(true)
    expect(sessionGeom.scrollBoxHeight).toBeGreaterThan(150)
    expect(sessionGeom.scrollHeight).toBeGreaterThan(sessionGeom.clientHeight)
    expect(sessionGeom.scrolledTop).toBeGreaterThan(0)
    expect(sessionGeom.composerBottom).toBeLessThanOrEqual(
      sessionGeom.viewportHeight + 2,
    )

    // 2A-1: Start all on unanchored legacy proposal -> disappears from bottom footer in both Messages & Session
    await page.locator('[data-proposal-start-all="prop-tall"]').click()
    await waitUntil(
      async () =>
        (await page
          .locator('[data-propose-threads-card="prop-tall"]')
          .count()) === 0,
      'resolved unanchored proposal removed from Session footer',
    )
    await page
      .locator('[data-project-mode-switch="main:vela-leader"] label', {
        hasText: 'Messages',
      })
      .click()
    await page.locator('[data-project-main-mode="messages"]').waitFor()
    expect(
      await page.locator('[data-propose-threads-card="prop-tall"]').count(),
    ).toBe(0)

    // 2A-2: Anchored proposal message stays in its chronological turn above later messages (even after resolution)
    await page.evaluate((ts) => {
      const anchoredProposal = {
        id: 'prop-anchored',
        projectSlug: 'vela-leader',
        summary: 'Anchored turn batch',
        status: 'pending' as const,
        items: [
          {
            id: 'pa-1',
            title: 'Docs sync',
            description: 'Keep desktop docs aligned.',
            prompt: 'Sync docs.',
            engine: { engine: 'codex' as const },
            status: 'pending' as const,
          },
        ],
        createdAt: ts + 1000,
        updatedAt: ts + 1000,
      }
      window.__projectsE2E!.pushProposal('vela-leader', anchoredProposal)
      window.__projectsE2E!.pushMessage('vela-leader', 'channel', {
        id: 'msg-later-1',
        projectSlug: 'vela-leader',
        target: 'channel',
        author: { kind: 'coordinator' },
        content: 'Merged PR #88 cleanly after the proposal turn.',
        timestamp: ts + 2000,
      })
      // Fully dismissed anchor-only message should not leave a blank Coordinator shell
      window.__projectsE2E!.pushMessage('vela-leader', 'channel', {
        id: 'msg-dismissed-anchor',
        projectSlug: 'vela-leader',
        target: 'channel',
        author: { kind: 'coordinator' },
        content: '',
        proposalId: 'prop-dismissed-only',
        timestamp: ts + 2500,
        displaySegments: [
          {
            kind: 'project_inline',
            id: 'proj-msg:msg-dismissed-anchor:proj:0',
            inline: {
              kind: 'propose_threads_card',
              proposalId: 'prop-dismissed-only',
              projectSlug: 'vela-leader',
              title: 'Dismissed batch',
              status: 'dismissed',
              items: [
                {
                  itemId: 'pd-1',
                  title: 'Cancelled task',
                  prompt: 'Skip.',
                  status: 'dismissed',
                },
              ],
            },
          },
        ],
      })
    }, now)

    await page.locator('[data-propose-threads-card="prop-anchored"]').waitFor()
    expect(
      await page.locator('[data-propose-threads-card="prop-anchored"]').count(),
    ).toBe(1)
    expect(
      await page
        .locator('[data-project-message="msg-dismissed-anchor"]')
        .count(),
    ).toBe(0)

    const orderBefore = await measureAnchoredCardAndLater(page)
    expect(orderBefore.cardY).toBeLessThan(orderBefore.laterY)

    await page.locator('[data-proposal-start-all="prop-anchored"]').click()
    await page
      .locator(
        '[data-propose-threads-card="prop-anchored"][data-proposal-settled-compact="true"]',
      )
      .waitFor()
    expect(
      await page.locator('[data-propose-threads-card="prop-anchored"]').count(),
    ).toBe(1)
    const orderAfter = await measureAnchoredCardAndLater(page)
    expect(orderAfter.cardY).toBeLessThan(orderAfter.laterY)
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 45_000)

test('zh-Hans visually clamped proposal summary (<96 chars) exposes 展开/收起 via real DOM overflow and settled chips open newly started threads immediately', async () => {
  const now = Date.UTC(2026, 11, 31, 6, 0, 0)
  const zh89Summary =
    '这是一段比较长的提议摘要，用来检查中文界面下标题是否被挤成竖排，以及展开和收起按钮是否显示为展开与收起。后面还有更多说明文字，确保超过一行的长度阈值，这样 More 按钮会出现。'
  expect(zh89Summary.length).toBe(89)
  const script = await page.addInitScript(
    installProjectsE2EBridge,
    makeCleanE2EBridgeArgs(now, {
      locale: 'zh-Hans',
      slug: 'vela-zh',
      name: 'Vela ZH',
    }),
  )
  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await page.setViewportSize({ width: 1280, height: 860 })
    await openRenderer()
    await page.locator('[data-sidebar-project="vela-zh"]').click()
    await page.locator('[data-project-workspace="vela-zh"]').waitFor()
    await page.evaluate(
      ({ ts, summary }) => {
        const push = (
          id: string,
          s: string,
          offset: number,
          items: Array<{ id: string; title: string; description?: string }>,
        ) =>
          window.__projectsE2E!.pushProposal('vela-zh', {
            id,
            projectSlug: 'vela-zh',
            summary: s,
            status: 'pending',
            items: items.map((it) => ({
              ...it,
              prompt: `${it.title} prompt`,
              engine: { engine: 'codex' },
              status: 'pending',
            })),
            createdAt: ts + offset,
            updatedAt: ts + offset,
          })
        push('prop-zh-short', '单行摘要检查', 0, [
          { id: 'ps-1', title: 'Short Row' },
        ])
        push(
          'prop-narrow-resize',
          'Medium summary under ninety-six characters that fits wide but wraps narrow.',
          500,
          [{ id: 'pn-1', title: 'Resize Row' }],
        )
        push('prop-zh-89', summary, 1000, [
          {
            id: 'pz-1',
            title: 'Open Me',
            description: 'Verify immediate chip click after Start all.',
          },
          {
            id: 'pz-2',
            title: 'Immediate Alpha',
            description: 'Verify Overview lists both started threads.',
          },
        ])
      },
      { ts: now, summary: zh89Summary },
    )

    const measureSummary = (cardId: string) =>
      page
        .locator(
          `[data-propose-threads-card="${cardId}"] [data-proposal-summary="true"]`,
        )
        .evaluate((el) => ({
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
        }))

    const shortCard = page.locator(
      '[data-propose-threads-card="prop-zh-short"]',
    )
    await shortCard.waitFor()
    const shortMetrics = await measureSummary('prop-zh-short')
    expect(shortMetrics.scrollHeight).toBeLessThanOrEqual(
      shortMetrics.clientHeight + 1,
    )
    expect(
      await shortCard.locator('[data-proposal-summary-toggle]').count(),
    ).toBe(0)

    const resizeCard = page.locator(
      '[data-propose-threads-card="prop-narrow-resize"]',
    )
    await resizeCard.waitFor()
    expect(
      await resizeCard.locator('[data-proposal-summary-toggle]').count(),
    ).toBe(0)

    // Narrow to 640px so both prop-narrow-resize and prop-zh-89 deterministically wrap even on fontless CI runners.
    await page.setViewportSize({ width: 640, height: 860 })
    await resizeCard
      .locator('[data-proposal-summary-toggle="prop-narrow-resize"]')
      .waitFor()

    const longCard = page.locator('[data-propose-threads-card="prop-zh-89"]')
    await longCard.waitFor()
    const toggleBtn = longCard.locator(
      '[data-proposal-summary-toggle="prop-zh-89"]',
    )
    await toggleBtn.waitFor()
    const clampedMetrics = await measureSummary('prop-zh-89')
    expect(clampedMetrics.scrollHeight).toBeGreaterThan(
      clampedMetrics.clientHeight + 1,
    )
    expect((await toggleBtn.innerText()).trim()).toBe('展开')
    expect(await toggleBtn.getAttribute('aria-expanded')).toBe('false')

    await toggleBtn.click()
    expect(await toggleBtn.getAttribute('aria-expanded')).toBe('true')
    expect((await toggleBtn.innerText()).trim()).toBe('收起')
    expect((await measureSummary('prop-zh-89')).clientHeight).toBeGreaterThan(
      clampedMetrics.clientHeight + 4,
    )
    await toggleBtn.click()
    expect(await toggleBtn.getAttribute('aria-expanded')).toBe('false')
    expect((await toggleBtn.innerText()).trim()).toBe('展开')
    expect(
      (await measureSummary('prop-zh-89')).clientHeight,
    ).toBeLessThanOrEqual(clampedMetrics.clientHeight + 1)

    await page.setViewportSize({ width: 1280, height: 860 })
    await waitUntil(
      async () =>
        (await resizeCard.locator('[data-proposal-summary-toggle]').count()) ===
        0,
      'ResizeObserver hides toggle after widening back to 1280px',
    )

    await longCard.locator('[data-proposal-start-all="prop-zh-89"]').click()
    const settledCard = page.locator(
      '[data-propose-threads-card="prop-zh-89"][data-proposal-settled-compact="true"]',
    )
    await settledCard.waitFor()
    const chips = settledCard.locator('[data-proposal-open]')
    expect(await chips.count()).toBe(2)
    const firstThreadId = await chips.nth(0).getAttribute('data-proposal-open')
    const secondThreadId = await chips.nth(1).getAttribute('data-proposal-open')
    expect(firstThreadId && secondThreadId).toBeTruthy()
    await page.locator(`[data-thread-row="${firstThreadId}"]`).waitFor()
    await page.locator(`[data-thread-row="${secondThreadId}"]`).waitFor()

    await chips.first().click()
    const drilldown = page.locator(
      `[data-project-thread-drilldown="${firstThreadId}"]`,
    )
    await drilldown.waitFor()
    expect(await drilldown.innerText()).toContain('Open Me')
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 45_000)
