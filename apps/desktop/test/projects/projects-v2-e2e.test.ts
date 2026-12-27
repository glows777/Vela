import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { PROJECT_LABEL_KEY } from '../../src/shared/projects.ts'
import {
  initialSettings,
  setupRendererHarness,
} from '../renderer-test-harness.ts'
import { installProjectsV2E2EBridge } from './projects-v2-e2e-fixture.ts'

async function waitUntil(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice E2 Electron E2E: empty Project -> batch proposal -> H1 inline pill -> pure drill-down + 409 Ask + steer -> fullscreen HerdrChatView -> P2P approval -> dirty Delete check', async () => {
  const now = Date.UTC(2026, 11, 27, 9, 0, 0)

  const script = await page.addInitScript(installProjectsV2E2EBridge, {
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
    baseTerminal: {
      address: 'base',
      machine: null,
      engine: 'claude',
      name: 'base',
      title: 'base',
      labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
      argv: ['claude'],
      cwd: '/fixture/vela',
      state: 'live',
      created_ms: now - 30_000,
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
        cwd: '/fixture/vela',
      },
      first_message: null,
      template: null,
      identity: 'id-base',
    },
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
    await page.locator('[data-sidebar-project-v2="vela-website"]').waitFor()
    expect(
      await page.locator('[data-sidebar-projects-v2="true"]').isVisible(),
    ).toBe(true)

    // 2. Create empty Project via `+` -> NewProjectV2Dialog
    await page.locator('[data-sidebar-new-project-v2="true"]').click()
    await page.locator('#proj-v2-name').fill('Vela Core')
    await page
      .locator('[data-new-project-repo-row="0"] input')
      .fill('/fixture/vela-core')
    await page.locator('[data-new-project-submit="true"]').click()

    // Empty Project opens with Overview collapsed
    await page.locator('[data-project-workspace="vela-core"]').waitFor()
    expect(await page.locator('[data-project-overview="true"]').count()).toBe(0)

    // 3. Launch Main Coordinator from initial composer
    await page
      .locator('[data-project-initial-composer="vela-core"]')
      .fill('Split Projects v2 slices cleanly')
    await page.locator('[data-project-launch-main-btn="vela-core"]').click()

    // Main mounts real HerdrChatView & host-projected H1 inline `• Thread` pill
    await page.locator('[data-project-thread-pill="th-1"]').waitFor()

    // 4. Push `Start new threads` batch proposal -> launch 2-engine Threads -> Overview auto-expands
    await page.evaluate((ts) => {
      window.__projectsE2E!.pushProposal('vela-core', {
        id: 'prop-e2',
        projectSlug: 'vela-core',
        summary: 'Parallel 2-engine worker slices',
        status: 'pending',
        items: [
          {
            id: 'pi-1',
            title: 'Auth Policy',
            prompt: 'Audit policy guard',
            engine: 'claude',
            status: 'pending',
          },
          {
            id: 'pi-2',
            title: 'Sync Tests',
            prompt: 'Add regression suite',
            engine: 'codex',
            status: 'pending',
          },
        ],
        createdAt: ts,
        updatedAt: ts,
      })
    }, now)

    await page.locator('[data-propose-threads-card="prop-e2"]').waitFor()
    await page.locator('[data-proposal-start-all="prop-e2"]').click()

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

    // 5. Click inline `• Thread` pill in Main -> drills into right pure-conversation view
    await page.locator('[data-project-thread-pill="th-1"]').click()
    await page.locator('[data-project-thread-drilldown="th-1"]').waitFor()
    const drillText = await page
      .locator('[data-project-thread-drilldown="th-1"]')
      .innerText()
    expect(drillText).toContain('Auth Policy')
    // Anti-Regression #3: NO `engine · host · branch` or `[Chat | Diff | Terminal]` sub-bar
    expect(drillText).not.toContain('feat/th-1')
    expect(drillText).not.toContain('Diff')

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

    // 8. Click `⤢` to open Fullscreen `<HerdrChatView />` Session Dialog
    await page.locator('[data-thread-fullscreen-btn="th-1"]').click()
    await page.locator('[data-thread-fullscreen-dialog="th-1"]').waitFor()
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
      window.__projectsE2E!.pushThread('vela-core', {
        id: 'th-done',
        title: 'Completed Migration',
        terminalAddress: 'local/proj-vela-core-th-done',
        machine: null,
        engine: 'codex',
        status: 'done',
        pinned: false,
        createdAt: ts,
        updatedAt: ts,
      })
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
    // Back to Threads list -> expand Done -> open th-done -> Fullscreen makes 0 wakeThread calls
    await page.locator('[data-thread-drilldown-back="true"]').click()
    await page.locator('[data-thread-group-toggle="done"]').click()
    await page.locator('[data-thread-row="th-done"]').click()
    await page.locator('[data-thread-fullscreen-btn="th-done"]').click()
    await page.locator('[data-thread-fullscreen-dialog="th-done"]').waitFor()
    await Bun.sleep(150)
    expect(await page.evaluate(() => window.__projectsE2E!.wakeCalls)).toEqual(
      [],
    )
    await page.keyboard.press('Escape')
    await waitUntil(
      async () =>
        (await page
          .locator('[data-thread-fullscreen-dialog="th-done"]')
          .count()) === 0,
      'done fullscreen dialog closed',
    )
    // Back to Threads list -> open th-offline -> Fullscreen wakes once, surfaces no_session error, zero loop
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
      .locator('[data-sidebar-project-v2="vela-core"]')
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

test('Legacy daemon coexistence: with connected local daemon and 0 Projects v2 records, New project opens legacy NewProjectDialog', async () => {
  const script = await page.addInitScript((settings) => {
    const noopUnsub = () => () => {}
    const emptyList = async () => []
    ;(window as unknown as { vela: Record<string, unknown> }).vela = {
      ...(window as unknown as { vela?: Record<string, unknown> }).vela,
      channels: async () => [{ name: 'local', description: 'Local' }],
      connection: async () => ({ connected: true }),
      legacyProjects: emptyList,
      sessions: emptyList,
      messages: async () => ({ messages: [] }),
      listApprovals: emptyList,
      settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
      savePreferences: async (patch: Record<string, unknown>) => ({
        ...settings,
        ...patch,
      }),
      listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
      listMemory: emptyList,
      listDrivers: async () => [{ id: 'vela', label: 'Vela', available: true }],
      driverModels: async () => ({
        driver: 'vela',
        models: [{ id: 'test-provider/original', name: 'Original' }],
        thinkingLevels: ['off', 'medium', 'high'],
      }),
      listEnvironments: emptyList,
      searchMessages: emptyList,
      onEvent: noopUnsub,
      projects: {
        listProjects: emptyList,
        onEvent: noopUnsub,
      },
    }
  }, initialSettings)

  try {
    await openRenderer()

    const sidebar = page.getByLabel('Sidebar')
    await sidebar.getByRole('button', { name: 'New project' }).waitFor()
    expect(
      await page.locator('[data-sidebar-projects-v2="true"]').count(),
    ).toBe(0)
    await sidebar.getByRole('button', { name: 'New project' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('New project', { exact: true }).waitFor()
    await dialog.getByLabel('Folder path').waitFor()
    expect(
      await dialog.locator('[data-new-project-v2-form="true"]').count(),
    ).toBe(0)
  } finally {
    await script.dispose()
  }
}, 25_000)
