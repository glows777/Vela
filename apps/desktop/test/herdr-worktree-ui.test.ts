import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import {
  createWorktreeUiSeed,
  installWorktreeUiBridge,
  makeWorktreeTerminal,
} from './fixtures/herdr-worktree-ui-bridge.ts'
import { setupRendererHarness } from './renderer-test-harness.ts'

const makeTerminal = makeWorktreeTerminal

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Worktree Electron E2E: full-entry worktree launch, real Drawer hasWorktree/Branch diff, sidebar PR/Landed badges & actions, and safe cleanup dialog', async () => {
  const now = Date.UTC(2026, 11, 26, 9, 0, 0)
  const script = await page.addInitScript(
    installWorktreeUiBridge,
    createWorktreeUiSeed(),
  )
  try {
    await openRenderer()

    // 1. Sidebar PR badges (#42 failing, #43 passing) + Landed / dirty indicators
    const dirtyRow = page.locator('[data-herdr-row="t-dirty"]')
    const landedRow = page.locator('[data-herdr-row="t-landed"]')
    await dirtyRow.waitFor({ state: 'visible' })
    await landedRow.waitFor({ state: 'visible' })

    await dirtyRow
      .locator('[data-sidebar-pr-badge="42"][data-sidebar-pr-ci="failing"]')
      .waitFor({ state: 'visible' })
    await dirtyRow
      .locator('[data-sidebar-worktree-state="dirty"]')
      .waitFor({ state: 'visible' })
    await landedRow
      .locator('[data-sidebar-pr-badge="43"][data-sidebar-pr-ci="passing"]')
      .waitFor({ state: 'visible' })
    await landedRow
      .locator('[data-sidebar-worktree-state="landed"]')
      .waitFor({ state: 'visible' })

    // 2. Context menu: Open PR & Fix CI on #42
    await page.evaluate(() =>
      window.__herdrB2UiTest?.setNextContextMenuAction('open-pr'),
    )
    await dirtyRow.locator('button').first().click({ button: 'right' })
    await page.waitForFunction(
      () => (window.__herdrB2UiTest?.openedUrls.length ?? 0) === 1,
    )
    const openedUrls = await page.evaluate(
      () => window.__herdrB2UiTest?.openedUrls ?? [],
    )
    expect(openedUrls).toEqual(['https://github.com/glows777/Vela/pull/42'])

    await page.evaluate(() =>
      window.__herdrB2UiTest?.setNextContextMenuAction('fix-ci'),
    )
    await dirtyRow.locator('button').first().click({ button: 'right' })
    await page.waitForFunction(
      () => (window.__herdrB2UiTest?.sentPrompts.length ?? 0) === 1,
    )
    const sentPrompts = await page.evaluate(
      () => window.__herdrB2UiTest?.sentPrompts ?? [],
    )
    expect(sentPrompts[0]?.address).toBe('t-dirty')
    expect(sentPrompts[0]?.text).toContain('PR #42')

    // 3. Real `hasWorktree` wiring in HerdrChatDrawer + Branch diff + PM-463 route switch
    await page.locator('[data-inspector-trigger="change"]').click()
    const wtStrip = page.locator('[data-herdr-drawer-worktree="true"]')
    await wtStrip.waitFor({ state: 'visible' })
    expect(await wtStrip.textContent()).toContain('feat/worktree-ui')
    expect(await wtStrip.textContent()).toContain('2 dirty')
    expect(await wtStrip.textContent()).toContain('1 unpushed')

    const branchToggle = page.locator('label', { hasText: 'Branch' })
    await branchToggle.waitFor({ state: 'visible' })
    await branchToggle.click()
    await page
      .getByText('src/worktree-branch-change.tsx', { exact: true })
      .waitFor({ state: 'visible' })

    // Switch to non-worktree remote terminal -> hasWorktree is false
    await page
      .locator('[data-herdr-row="gpu-box/t-remote"] button')
      .first()
      .click()
    await page.waitForFunction(
      () => !document.querySelector('[data-herdr-drawer-worktree="true"]'),
    )
    expect(await page.getByRole('radio', { name: 'Branch' }).count()).toBe(0)

    // 4. NewAgentDialog via Space '+' -> Worktree toggle + base branch + persisted preference
    await page
      .locator('[data-space-id="sp-vela"] [data-space-row="true"]')
      .hover()
    await page
      .locator('[data-space-id="sp-vela"] button[aria-label*="New agent"]')
      .click()
    const wtCard = page.locator('[data-worktree-launch-card="true"]')
    await wtCard.waitFor({ state: 'visible' })
    await wtCard.getByRole('switch').click()
    await page.waitForFunction(
      () => (window.__herdrB2UiTest?.branchListCalls.length ?? 0) >= 1,
    )
    await page.getByRole('button', { name: 'Launch agent' }).click()
    await page.waitForFunction(
      () => (window.__herdrB2UiTest?.launchIntents.length ?? 0) === 1,
    )
    const firstIntent = await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents[0],
    )
    expect(firstIntent?.worktree).toBe(true)
    expect(firstIntent?.worktreeBaseRef).toBe('main')

    // 5. Fast Cmd+N launcher on REMOTE SSH space -> Tab enables worktree + loads remote branches
    await page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+n' : 'Control+n',
    )
    const fastLauncher = page.locator('[data-fast-agent-launcher="true"]')
    await fastLauncher.waitFor({ state: 'visible' })
    // Switch workspace to remote gpu-box space (`ml-gateway`)
    const spaceLabel = fastLauncher.locator('[data-fast-launcher-space]')
    for (let step = 0; step < 6; step++) {
      if ((await spaceLabel.textContent())?.includes('ml-gateway')) break
      await page.keyboard.press('ArrowRight')
    }
    await page.waitForFunction(() =>
      document
        .querySelector('[data-fast-launcher-space]')
        ?.textContent?.includes('ml-gateway'),
    )
    await page.keyboard.press('Tab')
    await fastLauncher
      .locator('[data-fast-launcher-worktree="on"]')
      .waitFor({ state: 'visible' })
    await fastLauncher
      .locator('[data-fast-launcher-branch-bar="true"]')
      .waitFor({ state: 'visible' })
    await page.waitForFunction(() =>
      (window.__herdrB2UiTest?.branchListCalls ?? []).some(
        (c) => c.machine === 'gpu-box' && c.repoPath === '/srv/ml-gateway',
      ),
    )
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      () => (window.__herdrB2UiTest?.launchIntents.length ?? 0) === 2,
    )
    const remoteFastIntent = await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents[1],
    )
    expect(remoteFastIntent?.machine).toBe('gpu-box')
    expect(remoteFastIntent?.worktree).toBe(true)
    expect(remoteFastIntent?.worktreeBaseRef).toBe('main')

    // 6. Home quick-launch Worktree popover chip + submit with worktreeBaseRef
    await page.getByRole('button', { name: 'Home' }).click()
    const inspectCountAfterHomeNav = await page.evaluate(
      () => window.__herdrB2UiTest?.inspectCalls.length ?? 0,
    )
    await page.waitForTimeout(150)
    // PM-463: Drawer worktree inspection must stop cleanly after switching routes to Home.
    expect(
      await page.evaluate(
        () => window.__herdrB2UiTest?.inspectCalls.length ?? 0,
      ),
    ).toBe(inspectCountAfterHomeNav)

    const projectSelect = page.getByRole('combobox', { name: 'Project' })
    await projectSelect.waitFor({ state: 'visible' })
    await projectSelect.click()
    await page.getByRole('option', { name: 'Claude Code · Herdr' }).click()
    const homeWtChip = page.locator('[data-home-worktree-chip]')
    await homeWtChip.waitFor({ state: 'visible' })
    expect(await homeWtChip.getAttribute('data-home-worktree-chip')).toBe('on')
    const homeComposer = page.getByRole('textbox')
    await homeComposer.fill('Verify worktree launch from Home')
    await homeComposer.press('Enter')
    await page.waitForFunction(
      () => (window.__herdrB2UiTest?.launchIntents.length ?? 0) === 3,
    )
    const homeIntent = await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents[2],
    )
    expect(homeIntent?.worktree).toBe(true)
    expect(homeIntent?.worktreeBaseRef).toBe('main')
    expect(homeIntent?.firstMessage).toBe('Verify worktree launch from Home')

    // 7. WorktreeCleanupDialog on Archive (landed -> clean safe removal without force)
    await landedRow.hover()
    await landedRow.locator('[data-row-action="archive"]').click()
    const archiveDialog = page.locator(
      '[data-worktree-cleanup-dialog="archive"]',
    )
    await archiveDialog.waitFor({ state: 'visible' })
    await archiveDialog
      .locator('[data-cleanup-landed="true"]')
      .waitFor({ state: 'visible' })
    await archiveDialog.getByText('Remove Git worktree').click()
    await archiveDialog
      .locator('[data-worktree-cleanup-confirm="true"]')
      .click()
    await page.waitForFunction(
      () => (window.__herdrB2UiTest?.removeCalls.length ?? 0) === 1,
    )
    const safeRemoval = await page.evaluate(
      () => window.__herdrB2UiTest?.removeCalls[0],
    )
    expect(safeRemoval?.worktreePath).toBe('/fixture/worktrees/vela-landed')
    expect(safeRemoval?.deleteBranch).toBe(true)
    expect(safeRemoval?.force).toBeUndefined()

    // 8. WorktreeCleanupDialog on Close/Kill (dirty -> blocks confirm until explicit force opt-in,
    //    and partial failure after `kill` retries ONLY `removeWorktree` without re-running `kill`)
    await dirtyRow.hover()
    await dirtyRow.locator('[data-row-action="close"]').click()
    const killDialog = page.locator('[data-worktree-cleanup-dialog="kill"]')
    await killDialog.waitFor({ state: 'visible' })
    await killDialog
      .locator('[data-cleanup-landed="false"]')
      .waitFor({ state: 'visible' })
    await killDialog.getByText('Remove Git worktree').click()
    await killDialog
      .locator('[data-worktree-force-warning="true"]')
      .waitFor({ state: 'visible' })
    const confirmBtn = killDialog.locator(
      '[data-worktree-cleanup-confirm="true"]',
    )
    expect(await confirmBtn.isDisabled()).toBe(true)
    await killDialog
      .getByText('Discard uncommitted or unmerged changes')
      .click()
    expect(await confirmBtn.isDisabled()).toBe(false)
    await page.evaluate(() =>
      window.__herdrB2UiTest?.setNextRemoveError(
        'worktree locked by git index',
      ),
    )
    await confirmBtn.click()
    await killDialog
      .getByRole('alert')
      .filter({ hasText: 'worktree locked by git index' })
      .waitFor({ state: 'visible' })
    expect(
      await page.evaluate(
        () =>
          (window.__herdrB2UiTest?.killedAddresses ?? []).filter(
            (a) => a === 't-dirty',
          ).length,
      ),
    ).toBe(1)
    // Retry confirm: must NOT re-run `kill` and must complete `removeWorktree`.
    await confirmBtn.click()
    await killDialog.waitFor({ state: 'detached' })
    const killRetries = await page.evaluate(() => ({
      kills: (window.__herdrB2UiTest?.killedAddresses ?? []).filter(
        (a) => a === 't-dirty',
      ).length,
      removes: window.__herdrB2UiTest?.removeCalls ?? [],
    }))
    expect(killRetries.kills).toBe(1)
    const forcedRemoval = killRetries.removes.at(-1)
    expect(forcedRemoval?.worktreePath).toBe('/fixture/worktrees/vela-dirty')
    expect(forcedRemoval?.deleteBranch).toBe(true)
    expect(forcedRemoval?.force).toBe(true)

    // 9. Blocker 1 regression: routine snapshot deltas must NOT cancel in-flight sidebar probes,
    //    and failed workspace probes record TTL backoff so unrelated changes do not re-probe them.
    const slowAgent = makeTerminal('t-slow', {
      title: 'Slow Probe Agent',
      cwd: '/fixture/worktrees/vela-slow',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Slow Probe Agent',
        'git.branch': 'feat/slow-probe',
      },
      foreground: {
        pid: 401,
        name: 'claude',
        argv: ['claude'],
        cwd: '/fixture/worktrees/vela-slow',
      },
    })
    const brokenAgent = makeTerminal('t-broken', {
      title: 'Broken Probe Agent',
      cwd: '/fixture/worktrees/vela-broken',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Broken Probe Agent',
      },
      foreground: {
        pid: 402,
        name: 'claude',
        argv: ['claude'],
        cwd: '/fixture/worktrees/vela-broken',
      },
    })
    await page.evaluate(
      (items) => window.__herdrB2UiTest?.addTestTerminals(items),
      [slowAgent, brokenAgent],
    )
    // Emit several routine status_ms/cols deltas while `t-slow` probe (60ms) is in flight.
    for (let i = 0; i < 4; i++) {
      await page.waitForTimeout(8)
      await page.evaluate(() => window.__herdrB2UiTest?.emitNoopDelta())
    }
    await page
      .locator(
        '[data-herdr-row="t-slow"] [data-sidebar-worktree-state="landed"]',
      )
      .waitFor({ state: 'visible' })
    // Now bump `t-slow` turn so `targetsKey` genuinely changes, forcing a re-run of the probe effect.
    await page.evaluate(() =>
      window.__herdrB2UiTest?.bumpTerminalTurn('t-slow'),
    )
    await page.waitForFunction(
      () =>
        (window.__herdrB2UiTest?.inspectCalls ?? []).filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-slow',
        ).length === 2,
    )
    const probeCounts = await page.evaluate(() => {
      const calls = window.__herdrB2UiTest?.inspectCalls ?? []
      return {
        slow: calls.filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-slow',
        ).length,
        broken: calls.filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-broken',
        ).length,
      }
    })
    expect(probeCounts.slow).toBe(2)
    expect(probeCounts.broken).toBe(1)

    // 10. Blocker 2 regression: finished-bar `rm` runs `removeWorktree` FIRST so errors stay visible
    //     in `WorktreeCleanupDialog` before `bridge.rm` drops the terminal from snapshot.
    const finishedWtAgent = makeTerminal('t-finished-wt', {
      title: 'Finished Worktree Agent',
      state: 'finished',
      exit_code: 0,
      finished_ms: now - 5_000,
      cwd: '/fixture/worktrees/vela-finished',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Finished Worktree Agent',
      },
      foreground: null,
    })
    await page.evaluate((item) => {
      window.__herdrB2UiTest?.addTestTerminals([item])
      window.__herdrB2UiTest?.navigateToTerminal(item.address)
    }, finishedWtAgent)
    const finishedBar = page.locator(
      '[data-herdr-finished-bar="t-finished-wt"]',
    )
    await finishedBar.waitFor({ state: 'visible' })
    await finishedBar.getByRole('button', { name: 'Remove' }).click()
    const rmDialog = page.locator('[data-worktree-cleanup-dialog="rm"]')
    await rmDialog.waitFor({ state: 'visible' })
    await rmDialog.getByText('Remove Git worktree').click()
    await page.evaluate(() =>
      window.__herdrB2UiTest?.setNextRemoveError('worktree directory busy'),
    )
    await rmDialog.locator('[data-worktree-cleanup-confirm="true"]').click()
    await rmDialog
      .getByRole('alert')
      .filter({ hasText: 'worktree directory busy' })
      .waitFor({ state: 'visible' })
    // Terminal must NOT have been removed yet while `removeWorktree` failed.
    expect(
      await page.evaluate(() => window.__herdrB2UiTest?.removedAddresses ?? []),
    ).toEqual([])
    await rmDialog.locator('[data-worktree-cleanup-confirm="true"]').click()
    await page.waitForFunction(() =>
      (window.__herdrB2UiTest?.removedAddresses ?? []).includes(
        't-finished-wt',
      ),
    )

    // 11. Blocker 4 regression: non-Git folder blocks launch while Worktree is ON across all entries.
    // 11a. NewAgentDialog switched to non-Git space (`plain-notes`)
    await page
      .locator('[data-space-id="sp-vela"] [data-space-row="true"]')
      .hover()
    await page
      .locator('[data-space-id="sp-vela"] button[aria-label*="New agent"]')
      .click()
    await page.locator('#new-agent-space').click()
    await page.getByRole('option', { name: /plain-notes/ }).click()
    const noGitCard = page.locator('[data-worktree-launch-card="true"]')
    await noGitCard.waitFor({ state: 'visible' })
    await noGitCard.getByRole('switch').click()
    await noGitCard
      .getByText('Not a Git repository.')
      .waitFor({ state: 'visible' })
    const launchAgentBtn = page.getByRole('button', { name: 'Launch agent' })
    expect(await launchAgentBtn.isDisabled()).toBe(true)
    await noGitCard.getByRole('switch').click()
    expect(await launchAgentBtn.isDisabled()).toBe(false)
    await page.keyboard.press('Escape')

    // 11b. FastAgentLauncher on non-Git space (`plain-notes`)
    await page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+n' : 'Control+n',
    )
    const fastNoGit = page.locator('[data-fast-agent-launcher="true"]')
    await fastNoGit.waitFor({ state: 'visible' })
    for (let step = 0; step < 6; step++) {
      const label = await fastNoGit
        .locator('[data-fast-launcher-space]')
        .textContent()
      if (label?.includes('plain-notes')) break
      await page.keyboard.press('ArrowRight')
    }
    await page.waitForFunction(() =>
      document
        .querySelector('[data-fast-launcher-space]')
        ?.textContent?.includes('plain-notes'),
    )
    await page.keyboard.press('Tab')
    await fastNoGit
      .locator('[data-fast-launcher-not-git="true"]')
      .waitFor({ state: 'visible' })
    const firstFastRow = fastNoGit.locator('[data-fast-launcher-row]').first()
    expect(await firstFastRow.isDisabled()).toBe(true)
    const intentsBeforeFastBlocked = await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
    )
    await page.keyboard.press('Enter')
    await page.waitForTimeout(80)
    expect(
      await page.evaluate(
        () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
      ),
    ).toBe(intentsBeforeFastBlocked)
    await page.keyboard.press('Tab')
    expect(await firstFastRow.isDisabled()).toBe(false)
    await page.keyboard.press('Escape')

    // 11c. Home quick-launch on non-Git space (`plain-notes`)
    await page.getByRole('button', { name: 'Home' }).click()
    const homeProjectSelect = page.getByRole('combobox', { name: 'Project' })
    await homeProjectSelect.waitFor({ state: 'visible' })
    await homeProjectSelect.click()
    await page.getByRole('option', { name: 'Claude Code · Herdr' }).click()
    const homeChip = page.locator('[data-home-worktree-chip]')
    await homeChip.waitFor({ state: 'visible' })
    await homeChip.click()
    const homePopover = page.locator('[data-home-worktree-popover="true"]')
    await homePopover.waitFor({ state: 'visible' })
    await homePopover.getByRole('combobox', { name: 'Workspace' }).click()
    await page.getByRole('option', { name: /plain-notes/ }).click()
    await homePopover.getByRole('switch').click()
    await homePopover
      .locator('[data-home-worktree-not-git="true"]')
      .waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    const intentsBeforeHomeBlocked = await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
    )
    const homeBox = page.getByRole('textbox')
    await homeBox.fill('Should block on non-Git worktree')
    await homeBox.press('Enter')
    await page
      .getByRole('alert')
      .filter({ hasText: 'Not a Git repository.' })
      .waitFor({ state: 'visible' })
    expect(
      await page.evaluate(
        () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
      ),
    ).toBe(intentsBeforeHomeBlocked)

    // 12. Codex P2 #1 regression: switching workspace clears stale branches immediately and
    //     blocks worktree launch while branches are loading across NewAgentDialog, FastAgentLauncher, and Home.
    // 12a. NewAgentDialog: switch from loaded `vela-app` (`main`) to gated `slow-repo` (`develop-slow`)
    await page.evaluate(() => {
      window.__herdrB2UiTest?.holdBranchList('/fixture/slow-repo')
    })
    await page
      .locator('[data-space-id="sp-vela"] [data-space-row="true"]')
      .hover()
    await page
      .locator('[data-space-id="sp-vela"] button[aria-label*="New agent"]')
      .click()
    const dialogCard = page.locator('[data-worktree-launch-card="true"]')
    await dialogCard.waitFor({ state: 'visible' })
    const dialogLaunchBtn = page.getByRole('button', { name: 'Launch agent' })
    await page.waitForFunction(
      () =>
        !document
          .querySelector('[data-worktree-launch-card="true"]')
          ?.textContent?.includes('Loading branches'),
    )
    await page.locator('#new-agent-space').click()
    await page.getByRole('option', { name: /slow-repo/ }).click()
    await dialogCard.getByRole('switch').click()
    // While `/fixture/slow-repo` is still loading, stale `main` must NOT be launchable.
    expect(await dialogLaunchBtn.isDisabled()).toBe(true)
    expect(await dialogCard.textContent()).not.toContain('origin/release')
    await page.evaluate(() =>
      window.__herdrB2UiTest?.releaseBranchList('/fixture/slow-repo'),
    )
    await page.waitForFunction(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Launch agent'),
      )
      return Boolean(btn && !btn.disabled)
    })
    const intentsBeforeSlowDialog = await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
    )
    await dialogLaunchBtn.click()
    await page.waitForFunction(
      (prev) =>
        (window.__herdrB2UiTest?.launchIntents.length ?? 0) === prev + 1,
      intentsBeforeSlowDialog,
    )
    expect(
      await page.evaluate(
        () => window.__herdrB2UiTest?.launchIntents.at(-1)?.worktreeBaseRef,
      ),
    ).toBe('develop-slow')

    // 12b. FastAgentLauncher: switching to gated `slow-repo` (persisted Worktree ON) blocks Enter while loading
    await page.evaluate(() =>
      window.__herdrB2UiTest?.holdBranchList('/fixture/slow-repo'),
    )
    await page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+n' : 'Control+n',
    )
    const fastSlow = page.locator('[data-fast-agent-launcher="true"]')
    await fastSlow.waitFor({ state: 'visible' })
    for (let step = 0; step < 6; step++) {
      const label = await fastSlow
        .locator('[data-fast-launcher-space]')
        .textContent()
      if (label?.includes('slow-repo')) break
      await page.keyboard.press('ArrowRight')
    }
    await page.waitForFunction(() =>
      document
        .querySelector('[data-fast-launcher-space]')
        ?.textContent?.includes('slow-repo'),
    )
    const fastSlowRow = fastSlow.locator('[data-fast-launcher-row]').first()
    expect(await fastSlowRow.isDisabled()).toBe(true)
    const intentsBeforeSlowFast = await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
    )
    await page.keyboard.press('Enter')
    await page.waitForTimeout(80)
    expect(
      await page.evaluate(
        () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
      ),
    ).toBe(intentsBeforeSlowFast)
    await page.evaluate(() =>
      window.__herdrB2UiTest?.releaseBranchList('/fixture/slow-repo'),
    )
    await page.waitForFunction(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        '[data-fast-agent-launcher="true"] [data-fast-launcher-row]',
      )
      return Boolean(btn && !btn.disabled)
    })
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      (prev) =>
        (window.__herdrB2UiTest?.launchIntents.length ?? 0) === prev + 1,
      intentsBeforeSlowFast,
    )
    expect(
      await page.evaluate(
        () => window.__herdrB2UiTest?.launchIntents.at(-1)?.worktreeBaseRef,
      ),
    ).toBe('develop-slow')

    // 12c. Home quick-launch: switching to gated `slow-repo` blocks submit while branches load
    await page.evaluate(() =>
      window.__herdrB2UiTest?.holdBranchList('/fixture/slow-repo'),
    )
    await page.getByRole('button', { name: 'Home' }).click()
    const slowHomeProj = page.getByRole('combobox', { name: 'Project' })
    await slowHomeProj.waitFor({ state: 'visible' })
    await slowHomeProj.click()
    await page.getByRole('option', { name: 'Claude Code · Herdr' }).click()
    const slowHomeChip = page.locator('[data-home-worktree-chip]')
    await slowHomeChip.waitFor({ state: 'visible' })
    await slowHomeChip.click()
    const slowHomePopover = page.locator('[data-home-worktree-popover="true"]')
    await slowHomePopover.waitFor({ state: 'visible' })
    await slowHomePopover.getByRole('combobox', { name: 'Workspace' }).click()
    await page.getByRole('option', { name: /slow-repo/ }).click()
    await page.keyboard.press('Escape')
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-home-worktree-chip]')
          ?.getAttribute('data-home-worktree-loading') === 'true',
    )
    const intentsBeforeSlowHome = await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
    )
    const slowHomeBox = page.getByRole('textbox')
    await slowHomeBox.fill('Wait for slow-repo branches')
    await slowHomeBox.press('Enter')
    await page.waitForTimeout(80)
    expect(
      await page.evaluate(
        () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
      ),
    ).toBe(intentsBeforeSlowHome)
    await page.evaluate(() =>
      window.__herdrB2UiTest?.releaseBranchList('/fixture/slow-repo'),
    )
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-home-worktree-chip]')
          ?.getAttribute('data-home-worktree-loading') === 'false',
    )
    await slowHomeBox.press('Enter')
    await page.waitForFunction(
      (prev) =>
        (window.__herdrB2UiTest?.launchIntents.length ?? 0) === prev + 1,
      intentsBeforeSlowHome,
    )
    expect(
      await page.evaluate(
        () => window.__herdrB2UiTest?.launchIntents.at(-1)?.worktreeBaseRef,
      ),
    ).toBe('develop-slow')

    // 13. Codex P2 #2 regression: sidebar probe queue preserves `MAX_CONCURRENT_PROBES <= 2`,
    //     never duplicates in-flight slow probes across `targetsKey` restarts, and commits settled results.
    const q1 = makeTerminal('t-q1', {
      title: 'Queued Probe 1',
      cwd: '/fixture/worktrees/vela-queued-1',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Queued Probe 1',
      },
      foreground: {
        pid: 501,
        name: 'claude',
        argv: ['claude'],
        cwd: '/fixture/worktrees/vela-queued-1',
      },
    })
    const q2 = makeTerminal('t-q2', {
      title: 'Queued Probe 2',
      cwd: '/fixture/worktrees/vela-queued-2',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Queued Probe 2',
      },
      foreground: {
        pid: 502,
        name: 'claude',
        argv: ['claude'],
        cwd: '/fixture/worktrees/vela-queued-2',
      },
    })
    const q3 = makeTerminal('t-q3', {
      title: 'Queued Probe 3',
      cwd: '/fixture/worktrees/vela-queued-3',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Queued Probe 3',
      },
      foreground: {
        pid: 503,
        name: 'claude',
        argv: ['claude'],
        cwd: '/fixture/worktrees/vela-queued-3',
      },
    })
    await page.evaluate(
      ([t1, t2]) => {
        const h = window.__herdrB2UiTest
        if (!h) return
        h.holdInspect('/fixture/worktrees/vela-queued-1')
        h.holdInspect('/fixture/worktrees/vela-queued-2')
        h.holdInspect('/fixture/worktrees/vela-queued-3')
        h.resetInspectStats()
        h.addTestTerminals([t1, t2])
      },
      [q1, q2] as const,
    )
    await page.waitForFunction(
      () => (window.__herdrB2UiTest?.getInspectStats().inFlight ?? 0) === 2,
    )
    // Trigger effect restarts while q1 & q2 are in flight: add q3 AND bump q1 turn.
    await page.evaluate((t3) => {
      const h = window.__herdrB2UiTest
      h?.addTestTerminals([t3])
      h?.bumpTerminalTurn('t-q1')
    }, q3)
    await page.waitForTimeout(60)
    const midStats = await page.evaluate(() => {
      const h = window.__herdrB2UiTest
      const calls = h?.inspectCalls ?? []
      return {
        stats: h?.getInspectStats(),
        q1: calls.filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-queued-1',
        ).length,
        q2: calls.filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-queued-2',
        ).length,
        q3: calls.filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-queued-3',
        ).length,
      }
    })
    expect(midStats.stats?.maxConcurrent).toBe(2)
    expect(midStats.q1).toBe(1)
    expect(midStats.q2).toBe(1)
    expect(midStats.q3).toBe(0)

    // Release q1: its settled result MUST commit to UI (not discarded by effect restart!),
    // and slot frees up for queued work while preserving maxConcurrent === 2.
    await page.evaluate(() =>
      window.__herdrB2UiTest?.releaseInspect(
        '/fixture/worktrees/vela-queued-1',
      ),
    )
    await page
      .locator('[data-herdr-row="t-q1"] [data-sidebar-worktree-state="landed"]')
      .waitFor({ state: 'visible' })
    // Release q2 & q3 and verify every queued workspace renders cleanly with peak concurrency === 2.
    await page.evaluate(() => {
      window.__herdrB2UiTest?.releaseInspect('/fixture/worktrees/vela-queued-2')
      window.__herdrB2UiTest?.releaseInspect('/fixture/worktrees/vela-queued-3')
    })
    await page
      .locator('[data-herdr-row="t-q2"] [data-sidebar-worktree-state="landed"]')
      .waitFor({ state: 'visible' })
    await page
      .locator('[data-herdr-row="t-q3"] [data-sidebar-worktree-state="landed"]')
      .waitFor({ state: 'visible' })
    await page.waitForFunction(
      () =>
        (window.__herdrB2UiTest?.inspectCalls ?? []).filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-queued-1',
        ).length === 2,
    )
    const finalStats = await page.evaluate(() => {
      const h = window.__herdrB2UiTest
      const calls = h?.inspectCalls ?? []
      return {
        stats: h?.getInspectStats(),
        q1: calls.filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-queued-1',
        ).length,
        q2: calls.filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-queued-2',
        ).length,
        q3: calls.filter(
          (c) => c.worktreePath === '/fixture/worktrees/vela-queued-3',
        ).length,
      }
    })
    expect(finalStats.stats?.maxConcurrent).toBe(2)
    expect(finalStats.q1).toBe(2)
    expect(finalStats.q2).toBe(1)
    expect(finalStats.q3).toBe(1)
  } finally {
    await script.dispose()
  }
}, 50_000)
