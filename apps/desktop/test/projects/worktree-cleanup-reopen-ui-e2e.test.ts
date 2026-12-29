import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { HerdrWorktreeInspection } from '../../src/shared/herdr-worktree.ts'
import {
  PROJECT_LABEL_KEY,
  type ProjectThreadRef,
} from '../../src/shared/projects.ts'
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

type Slice3BridgeExt = {
  reopenCalls: Array<{ projectSlug: string; threadId: string }>
  cleanupCalls: Array<{
    projectSlug: string
    threadId: string
    deleteBranch?: boolean
    force?: boolean
  }>
  deleteCalls: Array<{ projectSlug: string; cleanupWorktrees?: boolean }>
}

declare global {
  interface Window {
    __slice3Ext?: Slice3BridgeExt
  }
}

test('Slice 3 Electron E2E: cleaned Done read-only -> Reopen -> manual dirty cleanup with --force guard -> DeleteProject default-checked safe cleanup', async () => {
  const now = Date.UTC(2026, 11, 28, 10, 0, 0)

  const dirtyInspection: HerdrWorktreeInspection = {
    machine: null,
    isGitRepo: true,
    isWorktree: true,
    repoRoot: '/fixture/vela',
    worktreePath: '/fixture/wt/vela-website/th-dirty-done',
    branchName: 'feat/dirty-done',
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
  }

  const cleanInspection: HerdrWorktreeInspection = {
    machine: null,
    isGitRepo: true,
    isWorktree: true,
    repoRoot: '/fixture/vela',
    worktreePath: '/fixture/wt/vela-website/th-clean-done',
    branchName: 'feat/clean-done',
    detached: false,
    defaultBranch: 'main',
    headSha: 'def5678',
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
      reason: 'ancestor',
      headSha: 'def5678',
      baseRef: 'main',
      baseSha: 'def5678',
      cached: false,
    },
    safeToRemove: true,
    warnings: [],
  }

  const baseScript = await page.addInitScript(installProjectsV2E2EBridge, {
    settingsArg: initialSettings,
    nowMs: now,
    projLabelKey: PROJECT_LABEL_KEY,
    baseProject: {
      schemaVersion: 1,
      id: 'proj-vela-website',
      slug: 'vela-website',
      name: 'Vela Website',
      goal: 'Verify worktree lifecycle UI',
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
    dirtyInspection,
    prStatus: {
      available: false,
      branch: null,
      pr: null,
      checkedAtMs: now,
      cached: false,
    },
    gitStatus: {
      isRepo: true,
      branch: 'main',
      ahead: 0,
      behind: 0,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    },
  })

  // Augment bridge with Slice 2/3 RPCs (`reopen`, `cleanupWorktree`, `deleteProject.cleanupWorktrees`)
  // and path-aware `inspectWorktree` (clean landed vs dirty).
  const extScript = await page.addInitScript(
    ({ cleanInsp, dirtyInsp, ts }) => {
      const ext: Slice3BridgeExt = {
        reopenCalls: [],
        cleanupCalls: [],
        deleteCalls: [],
      }
      window.__slice3Ext = ext

      const projects = window.vela.projects as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >
      const origInfo = projects.info!
      const origDelete = projects.deleteProject!
      const threadOverrides = new Map<string, Partial<ProjectThreadRef>>()

      projects.info = async (arg: unknown) => {
        const res = (await origInfo(arg)) as {
          threads: ProjectThreadRef[]
        }
        res.threads = res.threads.map((t) => {
          const ov = threadOverrides.get(t.id)
          if (!ov) return t
          const merged = { ...t, ...ov }
          if (ov.worktreeCleanedAt === undefined && 'worktreeCleanedAt' in ov) {
            delete merged.worktreeCleanedAt
          }
          return merged
        })
        return res
      }

      projects.reopen = async (arg: unknown) => {
        const input = arg as { projectSlug: string; threadId: string }
        ext.reopenCalls.push(input)
        const info = (await projects.info({
          projectSlug: input.projectSlug,
        })) as { threads: ProjectThreadRef[] }
        const found = info.threads.find((t) => t.id === input.threadId)!
        const next: ProjectThreadRef = {
          ...found,
          status: 'working',
          updatedAt: ts + 5_000,
        }
        delete next.worktreeCleanedAt
        threadOverrides.set(found.id, {
          status: 'working',
          worktreeCleanedAt: undefined,
          updatedAt: next.updatedAt,
        })
        window.__projectsE2E!.emitProjectEvent({
          type: 'thread_reopened',
          projectSlug: input.projectSlug,
          thread: structuredClone(next),
        })
        return structuredClone(next)
      }

      projects.cleanupWorktree = async (arg: unknown) => {
        const input = arg as {
          projectSlug: string
          threadId: string
          deleteBranch?: boolean
          force?: boolean
        }
        ext.cleanupCalls.push(input)
        const info = (await projects.info({
          projectSlug: input.projectSlug,
        })) as { threads: ProjectThreadRef[] }
        const found = info.threads.find((t) => t.id === input.threadId)!
        const cleanedAt = ts + 10_000
        const next: ProjectThreadRef = {
          ...found,
          status: 'done',
          worktreeCleanedAt: cleanedAt,
          updatedAt: cleanedAt,
        }
        threadOverrides.set(found.id, {
          status: 'done',
          worktreeCleanedAt: cleanedAt,
          updatedAt: cleanedAt,
        })
        window.__projectsE2E!.emitProjectEvent({
          type: 'thread_worktree_cleaned',
          projectSlug: input.projectSlug,
          thread: structuredClone(next),
        })
        return {
          cleaned: true,
          projectSlug: input.projectSlug,
          thread: structuredClone(next),
          worktreePath: found.worktreePath ?? '',
          alreadyMissing: false,
          branchDeleted: Boolean(input.deleteBranch),
          deletedBranch: input.deleteBranch ? (found.branch ?? null) : null,
        }
      }

      projects.deleteProject = async (arg: unknown) => {
        const input = arg as {
          projectSlug: string
          cleanupWorktrees?: boolean
        }
        ext.deleteCalls.push(input)
        return await origDelete(arg)
      }

      const herdr = window.vela.herdr as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >
      herdr.inspectWorktree = async (arg: unknown) => {
        const input = arg as { worktreePath?: string }
        if (input.worktreePath?.includes('th-ssh-fail')) {
          throw new Error('SSH connection timed out')
        }
        if (input.worktreePath?.includes('th-clean-done')) {
          return structuredClone(cleanInsp)
        }
        return structuredClone(dirtyInsp)
      }
    },
    { cleanInsp: cleanInspection, dirtyInsp: dirtyInspection, ts: now },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()

    // Open pre-seeded `vela-website` project at default viewport size (no expand/resize).
    await page.locator('[data-sidebar-project-v2="vela-website"]').click()
    await page.locator('[data-project-workspace="vela-website"]').waitFor()

    // Push 3 Done threads:
    // 1. `th-cleaned`: already GC-cleaned (`worktreeCleanedAt` set)
    // 2. `th-dirty-done`: uncleaned dirty worktree (manual cleanup with `--force` guard)
    // 3. `th-clean-done`: clean landed worktree (triggers default-checked cleanup in DeleteProjectV2Dialog)
    await page.evaluate((ts) => {
      window.__projectsE2E!.pushThread(
        'vela-website',
        {
          id: 'th-cleaned',
          title: 'GC Cleaned Task',
          terminalAddress: 'local/proj-vela-website-th-cleaned',
          machine: null,
          engine: 'codex',
          status: 'done',
          pinned: false,
          branch: 'feat/cleaned',
          worktreePath: '/fixture/wt/vela-website/th-cleaned',
          createdAt: ts - 8 * 86_400_000,
          updatedAt: ts - 7 * 86_400_000,
          worktreeCleanedAt: ts - 3_600_000,
        },
        [
          {
            id: 'cl-u1',
            sessionId: 'local/proj-vela-website-th-cleaned',
            role: 'user',
            text: 'Land docs polish',
            createdAt: new Date(ts - 8 * 86_400_000).toISOString(),
          },
          {
            id: 'cl-a1',
            sessionId: 'local/proj-vela-website-th-cleaned',
            role: 'assistant',
            text: 'Docs merged and verified cleanly.',
            createdAt: new Date(ts - 8 * 86_400_000 + 2000).toISOString(),
          },
        ],
      )
      window.__projectsE2E!.pushThread('vela-website', {
        id: 'th-dirty-done',
        title: 'Dirty Done Task',
        terminalAddress: 'local/proj-vela-website-th-dirty-done',
        machine: null,
        engine: 'claude',
        status: 'done',
        pinned: false,
        branch: 'feat/dirty-done',
        worktreePath: '/fixture/wt/vela-website/th-dirty-done',
        createdAt: ts - 20_000,
        updatedAt: ts - 10_000,
      })
      window.__projectsE2E!.pushThread('vela-website', {
        id: 'th-clean-done',
        title: 'Clean Landed Task',
        terminalAddress: 'local/proj-vela-website-th-clean-done',
        machine: null,
        engine: 'codex',
        status: 'done',
        pinned: false,
        branch: 'feat/clean-done',
        worktreePath: '/fixture/wt/vela-website/th-clean-done',
        createdAt: ts - 15_000,
        updatedAt: ts - 5_000,
      })
    }, now)

    // 1. Expand Done group -> cleaned row shows "Worktree cleaned"
    await page.locator('[data-thread-group-toggle="done"]').click()
    const cleanedRow = page.locator('[data-thread-row="th-cleaned"]')
    await cleanedRow.waitFor()
    expect(await cleanedRow.innerText()).toContain('Worktree cleaned')

    // 2. Click cleaned Done thread -> opens read-only history with ZERO wakeThread calls,
    //    active Reopen button, and calm inline cleaned hint!
    await cleanedRow.click()
    const drillCleaned = page.locator(
      '[data-project-thread-drilldown="th-cleaned"]',
    )
    await drillCleaned.waitFor()
    expect(
      await page
        .locator('[data-thread-worktree-cleaned-hint="th-cleaned"]')
        .isVisible(),
    ).toBe(true)
    await drillCleaned
      .locator('[data-project-mode-switch="thread:th-cleaned"] label', {
        hasText: 'Session',
      })
      .click()
    await waitUntil(
      async () =>
        (await drillCleaned.innerText()).includes(
          'Docs merged and verified cleanly.',
        ),
      'cleaned Done offline history hydrated',
    )
    await Bun.sleep(150)
    expect(await page.evaluate(() => window.__projectsE2E!.wakeCalls)).toEqual(
      [],
    )
    expect(
      await page.locator('[data-thread-reopen-btn="th-cleaned"]').isVisible(),
    ).toBe(true)
    expect(
      await page
        .locator('[data-thread-worktree-cleaned-hint="th-cleaned"]')
        .isVisible(),
    ).toBe(true)
    expect(
      await page.locator('[data-thread-resolve-btn="th-cleaned"]').count(),
    ).toBe(0)

    // Verify default unexpanded Overview drawer geometry (~440px) and zero horizontal overflow on cleaned hint
    const overviewBox = await page
      .locator('[data-project-overview="true"]')
      .boundingBox()
    expect(overviewBox).not.toBeNull()
    expect(overviewBox!.width).toBeGreaterThanOrEqual(340)
    expect(overviewBox!.width).toBeLessThanOrEqual(480)
    const hintBox = await page
      .locator('[data-thread-worktree-cleaned-hint="th-cleaned"]')
      .boundingBox()
    expect(hintBox).not.toBeNull()
    expect(hintBox!.x + hintBox!.width).toBeLessThanOrEqual(
      overviewBox!.x + overviewBox!.width + 2,
    )

    // 3. Open Fullscreen on cleaned Done thread -> still ZERO wakeThread calls, renders calm Reopen CTA!
    await page.locator('[data-thread-fullscreen-btn="th-cleaned"]').click()
    await page
      .locator('[data-fullscreen-worktree-cleaned="th-cleaned"]')
      .waitFor()
    await Bun.sleep(150)
    expect(await page.evaluate(() => window.__projectsE2E!.wakeCalls)).toEqual(
      [],
    )

    // Click Reopen CTA inside Fullscreen -> invokes `projects.reopen`, transitions thread to working!
    await page.locator('[data-fullscreen-reopen-cta="th-cleaned"]').click()
    await waitUntil(
      () => page.evaluate(() => window.__slice3Ext!.reopenCalls.length === 1),
      'reopen RPC invoked from fullscreen CTA',
    )
    expect(await page.evaluate(() => window.__slice3Ext!.reopenCalls)).toEqual([
      { projectSlug: 'vela-website', threadId: 'th-cleaned' },
    ])
    await page.keyboard.press('Escape')
    await waitUntil(
      async () =>
        (await page
          .locator('[data-thread-fullscreen-dialog="th-cleaned"]')
          .count()) === 0,
      'fullscreen closed after reopen',
    )
    // Drill-down now reflects working status: cleaned hint gone & Resolve button back!
    await page.locator('[data-thread-resolve-btn="th-cleaned"]').waitFor()
    expect(
      await page
        .locator('[data-thread-worktree-cleaned-hint="th-cleaned"]')
        .count(),
    ).toBe(0)

    // 4. Back to Threads -> re-expand Done (collapsed by default) -> open uncleaned dirty Done thread -> manual worktree cleanup dialog
    await page.locator('[data-thread-drilldown-back="true"]').click()
    await page.locator('[data-thread-group-toggle="done"]').click()
    await page.locator('[data-thread-row="th-dirty-done"]').click()
    await page
      .locator('[data-project-thread-drilldown="th-dirty-done"]')
      .waitFor()
    await page
      .locator('[data-thread-cleanup-worktree-btn="th-dirty-done"]')
      .click()

    const cleanupDialog = page.locator(
      '[data-project-worktree-cleanup-dialog="th-dirty-done"]',
    )
    await cleanupDialog.waitFor()
    await cleanupDialog
      .locator('[data-worktree-force-warning="true"]')
      .waitFor()
    const confirmCleanupBtn = cleanupDialog.locator(
      '[data-project-worktree-cleanup-confirm="true"]',
    )
    // Confirm MUST stay disabled until destructive force checkbox is ticked!
    expect(await confirmCleanupBtn.isDisabled()).toBe(true)

    await cleanupDialog
      .locator('[data-worktree-force-warning="true"] label')
      .click()
    expect(await confirmCleanupBtn.isDisabled()).toBe(false)

    // Codex P2 regression: if the thread leaves Done while the dialog is open,
    // Confirm disables, errorNotDone renders, and confirmForce resets cleanly.
    await page.evaluate((ts) => {
      window.__projectsE2E!.emitProjectEvent({
        type: 'thread_reopened',
        projectSlug: 'vela-website',
        thread: {
          id: 'th-dirty-done',
          title: 'Dirty Done Task',
          terminalAddress: 'local/proj-vela-website-th-dirty-done',
          machine: null,
          engine: 'claude',
          status: 'working',
          pinned: false,
          branch: 'feat/dirty-done',
          worktreePath: '/fixture/wt/vela-website/th-dirty-done',
          createdAt: ts - 20_000,
          updatedAt: ts + 6_000,
        },
      })
    }, now)
    await cleanupDialog
      .locator('[data-project-worktree-not-done="th-dirty-done"]')
      .waitFor()
    expect(await confirmCleanupBtn.isDisabled()).toBe(true)

    await page.evaluate((ts) => {
      window.__projectsE2E!.emitProjectEvent({
        type: 'thread_resolved',
        projectSlug: 'vela-website',
        thread: {
          id: 'th-dirty-done',
          title: 'Dirty Done Task',
          terminalAddress: 'local/proj-vela-website-th-dirty-done',
          machine: null,
          engine: 'claude',
          status: 'done',
          pinned: false,
          branch: 'feat/dirty-done',
          worktreePath: '/fixture/wt/vela-website/th-dirty-done',
          createdAt: ts - 20_000,
          updatedAt: ts + 7_000,
        },
      })
    }, now)
    await cleanupDialog
      .locator('[data-worktree-force-warning="true"]')
      .waitFor()
    // confirmForce MUST have reset so Confirm stays disabled until re-checked.
    expect(await confirmCleanupBtn.isDisabled()).toBe(true)

    await cleanupDialog
      .locator('[data-worktree-force-warning="true"] label')
      .click()
    expect(await confirmCleanupBtn.isDisabled()).toBe(false)
    await confirmCleanupBtn.click()
    await waitUntil(
      async () => (await cleanupDialog.count()) === 0,
      'manual worktree cleanup dialog closed',
    )
    expect(await page.evaluate(() => window.__slice3Ext!.cleanupCalls)).toEqual(
      [
        {
          projectSlug: 'vela-website',
          threadId: 'th-dirty-done',
          deleteBranch: false,
          force: true,
        },
      ],
    )
    await page
      .locator('[data-thread-worktree-cleaned-hint="th-dirty-done"]')
      .waitFor()
    // Stale pre-cleanup wake error must clear once worktree cleanup succeeds!
    expect(
      await page
        .locator(
          '[data-project-thread-drilldown="th-dirty-done"] [role="alert"]',
        )
        .count(),
    ).toBe(0)

    // 4b. Verify real inspectWorktree failure keeps Confirm strictly disabled (fail-closed)
    await page.evaluate((ts) => {
      window.__projectsE2E!.pushThread('vela-website', {
        id: 'th-ssh-fail',
        title: 'SSH Timeout Task',
        terminalAddress: 'local/proj-vela-website-th-ssh-fail',
        machine: 'remote-dev',
        engine: 'codex',
        status: 'done',
        pinned: false,
        branch: 'feat/ssh-fail',
        worktreePath: '/srv/wt/vela-website/th-ssh-fail',
        createdAt: ts - 12_000,
        updatedAt: ts - 4_000,
      })
    }, now)
    await page.locator('[data-thread-drilldown-back="true"]').click()
    await page.locator('[data-thread-group-toggle="done"]').click()
    await page.locator('[data-thread-row="th-ssh-fail"]').click()
    await page
      .locator('[data-thread-cleanup-worktree-btn="th-ssh-fail"]')
      .click()
    const failCleanupDialog = page.locator(
      '[data-project-worktree-cleanup-dialog="th-ssh-fail"]',
    )
    await failCleanupDialog
      .locator('[data-project-worktree-inspect-error="th-ssh-fail"]')
      .waitFor()
    expect(
      await failCleanupDialog
        .locator('[data-project-worktree-cleanup-confirm="true"]')
        .isDisabled(),
    ).toBe(true)
    await page.keyboard.press('Escape')
    await waitUntil(
      async () => (await failCleanupDialog.count()) === 0,
      'ssh-fail cleanup dialog closed',
    )

    // 5. Switch to Dark mode via Playwright media emulation, then open DeleteProjectV2Dialog ->
    //    verifies BOTH risky warning AND default-checked safe cleanup checkbox for `th-clean-done`,
    //    and verifies unchecking stays preserved across live background thread events!
    await page.emulateMedia({ colorScheme: 'dark' })

    await page.evaluate(() =>
      window.__projectsE2E!.setNextContextMenuAction('delete'),
    )
    await page
      .locator('[data-sidebar-project-v2="vela-website"]')
      .click({ button: 'right' })
    await page.locator('[data-delete-worktree-warning="true"]').waitFor()
    const cleanupCheckboxWrap = page.locator(
      '[data-delete-cleanup-worktrees-checkbox="true"]',
    )
    await cleanupCheckboxWrap.waitFor()
    const checkboxInput = cleanupCheckboxWrap.locator('input[type="checkbox"]')
    expect(await checkboxInput.isChecked()).toBe(true)

    // Uncheck safe cleanup -> emit background project event -> checkbox MUST stay unchecked,
    // then re-check and confirm `{ cleanupWorktrees: true }`.
    await cleanupCheckboxWrap.locator('label').click()
    expect(await checkboxInput.isChecked()).toBe(false)
    await page.evaluate(() => {
      window.__projectsE2E!.emitProjectEvent({
        type: 'thread_todo_updated',
        projectSlug: 'vela-website',
        threadId: 'th-cleaned',
        terminalAddress: 'local/proj-vela-website-th-cleaned',
        todo: null,
      })
    })
    await Bun.sleep(100)
    expect(await checkboxInput.isChecked()).toBe(false)
    await cleanupCheckboxWrap.locator('label').click()
    expect(await checkboxInput.isChecked()).toBe(true)

    await page.locator('[data-confirm-delete-project="true"]').click()
    await waitUntil(
      () => page.evaluate(() => window.__slice3Ext!.deleteCalls.length === 1),
      'deleteProject invoked with cleanupWorktrees: true',
    )
    expect(await page.evaluate(() => window.__slice3Ext!.deleteCalls)).toEqual([
      { projectSlug: 'vela-website', cleanupWorktrees: true },
    ])

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await extScript.dispose()
    await baseScript.dispose()
  }
}, 45_000)
