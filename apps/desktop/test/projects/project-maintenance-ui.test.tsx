import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { OverviewActiveWork } from '../../src/renderer/projects/overview-active-work.tsx'
import { OverviewWorktreeCleanupBanner } from '../../src/renderer/projects/overview-worktree-cleanup-banner.tsx'
import { ProjectMainTopbar } from '../../src/renderer/projects/project-main-topbar.tsx'
import { buildProjectsPaletteItems } from '../../src/renderer/projects/projects-palette.ts'
import type { ProjectWorktreeCleanupBannerState } from '../../src/renderer/projects/use-project-maintenance.ts'
import type {
  ProjectRecord,
  ProjectThreadRef,
} from '../../src/shared/projects.ts'
import type {
  ProjectActiveWorkProjection,
  ProjectInspectCleanableLandedWorktreesResult,
} from '../../src/shared/projects-bridge.ts'
import { setupRendererHarness } from '../renderer-test-harness.ts'
import { installProjectsE2EBridge } from './projects-e2e-fixture.ts'
import { buildProjectsE2EInitArgs } from './projects-e3-e2e-seed.ts'
import { registerProjectsUiAfterEach } from './projects-test-helpers.ts'

registerProjectsUiAfterEach()

const SAMPLE_PROJECT: ProjectRecord = {
  schemaVersion: 3,
  id: 'proj_maint',
  slug: 'vela-core',
  name: 'Vela Core',
  goal: 'Maintain Vela Desktop & iOS',
  repos: [
    {
      id: 'repo_1',
      path: '/Users/dev/Vela',
      machine: null,
      defaultBranch: 'main',
    },
  ],
  engineDefaults: {
    coordinator: { engine: 'claude' },
    defaultThread: { engine: 'codex' },
  },
  useAccountMemory: true,
  p2pEnabled: true,
  autoSleepIdleThreads: true,
  worktreeSetupScript: '.vela/worktree-setup.sh',
  pinned: false,
  archived: false,
  mainTerminalAddress: 'local/main-1',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
}

const SAMPLE_ACTIVE_WORK: ProjectActiveWorkProjection = {
  filename: 'active-work.md',
  name: 'Active Work',
  description: 'Wave B3b active checklist',
  preview: '- Landed worktree cleanup banner\n- Flush Memory & Compact',
  updatedAt: 1_700_000_100_000,
  totalLines: 14,
}

function renderBannerState(
  overrides: Partial<ProjectWorktreeCleanupBannerState>,
): string {
  return renderToStaticMarkup(
    createElement(OverviewWorktreeCleanupBanner, {
      state: {
        cleanable: null,
        dismissed: false,
        busy: false,
        disabled: false,
        feedback: null,
        onCleanup: () => {},
        onDismissBanner: () => {},
        onDismissFeedback: () => {},
        ...overrides,
      },
    }),
  )
}

describe('Projects v3 Overview Maintenance UI (SSR & formatters)', () => {
  test('OverviewWorktreeCleanupBanner strictly hides below 3 and renders at >= 3 in en and zh-Hans', () => {
    const twoCleanable: ProjectInspectCleanableLandedWorktreesResult = {
      projectSlug: 'vela-core',
      count: 2,
      estimatedBytes: 2_048_000,
      items: [],
    }
    expect(renderBannerState({ cleanable: twoCleanable })).toBe('')

    const threeCleanable: ProjectInspectCleanableLandedWorktreesResult = {
      projectSlug: 'vela-core',
      count: 3,
      estimatedBytes: 3 * 1024 * 1024,
      items: [],
    }
    expect(
      renderBannerState({ cleanable: threeCleanable, dismissed: true }),
    ).toBe('')

    const visibleEn = renderBannerState({ cleanable: threeCleanable })
    expect(visibleEn).toContain('data-overview-worktree-cleanup-banner="true"')
    expect(visibleEn).toContain('line-clamp-2 break-words')
    expect(visibleEn).toContain('3 landed worktrees can be cleaned')
    expect(visibleEn).toContain('3.0 MB')
    expect(visibleEn).toContain('Clean Up')

    applyLocalePreference('zh-Hans')
    const visibleZh = renderBannerState({ cleanable: threeCleanable })
    expect(visibleZh).toContain('有 3 个已合入的 Worktree 可清理')
    expect(visibleZh).toContain('批量清理')

    applyLocalePreference('en')
    const feedbackHtml = renderBannerState({
      feedback: {
        kind: 'error',
        summary:
          'Cleaned 2 worktrees · Reclaimed 2.0 MB · 1 skipped · 1 failed',
        detail: 'thr_err: rm failed · thr_skip (dirty)',
      },
    })
    expect(feedbackHtml).toContain('data-overview-cleanup-feedback="error"')
    expect(feedbackHtml).toContain('thr_err: rm failed')
    expect(feedbackHtml).toContain('thr_skip (dirty)')
  })

  test('OverviewActiveWork renders strictly only when activeWork exists (zero placeholder when absent)', () => {
    const absent = renderToStaticMarkup(
      createElement(OverviewActiveWork, { activeWork: undefined }),
    )
    expect(absent).toBe('')

    const errorHtml = renderToStaticMarkup(
      createElement(OverviewActiveWork, {
        activeWork: undefined,
        activeWorkError: 'Refusing symbolic link inside memory directory',
        onOpenMemory: () => {},
      }),
    )
    expect(errorHtml).toContain('data-overview-active-work-error="true"')
    expect(errorHtml).toContain(
      'Refusing symbolic link inside memory directory',
    )
    expect(errorHtml).toContain('Open in Memory')

    const presentEn = renderToStaticMarkup(
      createElement(OverviewActiveWork, {
        activeWork: SAMPLE_ACTIVE_WORK,
        onOpenMemory: () => {},
      }),
    )
    expect(presentEn).toContain('data-overview-active-work="true"')
    expect(presentEn).toContain('Active Work')
    expect(presentEn).toContain('14 lines')

    applyLocalePreference('zh-Hans')
    const presentZh = renderToStaticMarkup(
      createElement(OverviewActiveWork, {
        activeWork: SAMPLE_ACTIVE_WORK,
        onOpenMemory: () => {},
      }),
    )
    expect(presentZh).toContain('当前工作')
    expect(presentZh).toContain('14 行')
  })

  test('Command Palette includes Flush Memory & Compact contextual command when active project is selected', () => {
    const flushed: string[] = []
    const built = buildProjectsPaletteItems({
      locale: 'en',
      ctx: {
        enabled: true,
        projects: [SAMPLE_PROJECT],
        activeSlug: 'vela-core',
        openProject: () => {},
        openProjectSettings: () => {},
        handoffProjectMain: () => {},
        flushProjectMemory: (key) => flushed.push(key),
      },
    })
    const cmd = built.contextualCommands.find(
      (item) => item.id === 'cmd:project-flush-memory',
    )
    expect(cmd).toBeDefined()
    expect(cmd!.label).toBe('Flush Memory & Compact · Vela Core')
    cmd!.onSelect()
    expect(flushed).toEqual(['vela-core'])

    // Topbar SSR smoke check
    const topbarHtml = renderToStaticMarkup(
      createElement(ProjectMainTopbar, {
        project: SAMPLE_PROJECT,
        projectKey: 'vela-core',
        isRemoteOffline: false,
        sidebarCollapsed: false,
        isMac: true,
        paneMode: 'messages',
        onChangePaneMode: () => {},
        canInspectSession: true,
        canToggleViewMode: false,
        viewMode: 'chat',
        onChangeViewMode: () => {},
        artifactCount: 0,
        artifactsOpen: false,
        onOpenArtifacts: () => {},
        overviewOpen: true,
        waitingCount: 0,
        previousMainCount: 0,
        hasOtherProjects: false,
        handoffBusy: false,
        flushMemoryBusy: false,
        onToggleOverview: () => {},
        onHandoffMain: () => {},
        onFlushMemoryAndCompact: () => {},
        onOpenPreviousMains: () => {},
        onOpenSendP2P: () => {},
      }),
    )
    expect(topbarHtml).toContain('data-project-more-btn="true"')
  })
})

describe('Projects v3 Overview Maintenance Interactive E2E (Playwright)', () => {
  let page: Page
  const { openRenderer } = setupRendererHarness((p) => {
    page = p
  })

  const makeDoneWorktreeThreads = (
    now: number,
    prefix: string,
  ): ProjectThreadRef[] =>
    [1, 2, 3].map((idx) => ({
      id: `thr_${prefix}_${idx}`,
      title: `${prefix} slice ${idx}`,
      terminalAddress: `local/${prefix}-${idx}`,
      machine: null,
      engine: 'codex',
      repoId: 'repo_1',
      worktreePath: `/Users/dev/.vela/worktrees/${prefix}-${idx}`,
      branch: `feat/${prefix}-${idx}`,
      baseRef: 'main',
      origin: 'manual',
      status: 'done',
      pinned: false,
      createdAt: now - 30_000,
      updatedAt: now - 10_000,
    }))

  test('banner threshold, batch Clean Up with skipped/error feedback, Flush Memory menu, and Active Work Open in Memory flow', async () => {
    const now = Date.UTC(2027, 0, 2, 12, 0, 0)
    const seed = buildProjectsE2EInitArgs(now)
    const doneThreads = makeDoneWorktreeThreads(now, 'done')
    await page.addInitScript(installProjectsE2EBridge, seed)
    await page.addInitScript(
      ({
        activeWork,
        extraThreads,
      }: {
        activeWork: ProjectActiveWorkProjection
        extraThreads: ProjectThreadRef[]
      }) => {
        const vela = (
          window as unknown as { vela: { projects: Record<string, unknown> } }
        ).vela
        const origInfo = vela.projects.info as (
          params: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>
        let cleanableCount = 3
        let flushCalls = 0
        ;(window as unknown as Record<string, unknown>).__maintCalls = {
          get flushCalls() {
            return flushCalls
          },
          setCleanableCount(n: number) {
            cleanableCount = n
          },
        }
        vela.projects.info = async (params: Record<string, unknown>) => {
          const base = await origInfo(params)
          const existing = Array.isArray(base.threads) ? base.threads : []
          return {
            ...base,
            threads: [...existing, ...extraThreads],
            activeWork,
          }
        }
        vela.projects.inspectCleanableLandedWorktrees = async (params: {
          projectSlug: string
        }) => ({
          projectSlug: params.projectSlug,
          count: cleanableCount,
          estimatedBytes: cleanableCount * 1024 * 1024,
          items: Array.from({ length: cleanableCount }, (_, i) => ({
            projectSlug: params.projectSlug,
            threadId: `thr_done_${i + 1}`,
            worktreePath: `/Users/dev/.vela/worktrees/slice-${i + 1}`,
            branch: `feat/slice-${i + 1}`,
            estimatedBytes: 1024 * 1024,
          })),
        })
        vela.projects.cleanupLandedWorktrees = async (params: {
          projectSlug: string
        }) => {
          cleanableCount = 0
          return {
            projectSlug: params.projectSlug,
            cleanedCount: 2,
            skippedCount: 1,
            errorCount: 0,
            reclaimedBytes: 2 * 1024 * 1024,
            cleaned: [
              {
                projectSlug: params.projectSlug,
                threadId: 'thr_done_1',
                worktreePath: '/Users/dev/.vela/worktrees/slice-1',
                reclaimedBytes: 1024 * 1024,
              },
              {
                projectSlug: params.projectSlug,
                threadId: 'thr_done_2',
                worktreePath: '/Users/dev/.vela/worktrees/slice-2',
                reclaimedBytes: 1024 * 1024,
              },
            ],
            skipped: [
              {
                projectSlug: params.projectSlug,
                threadId: 'thr_done_3',
                reason: 'dirty',
              },
            ],
            errors: [],
          }
        }
        vela.projects.flushMemoryAndCompact = async (params: {
          projectSlug: string
        }) => {
          flushCalls += 1
          return {
            projectSlug: params.projectSlug,
            dreamReport: {
              scannedCount: 6,
              mergedGroupCount: 1,
              deletedFiles: ['dup.md'],
              updatedFiles: ['keep.md'],
              repairedIndex: true,
              indexLines: 38,
              remainingLintCount: 0,
              durationMs: 9,
            },
            coordinatorAction: 'notified',
          }
        }
      },
      { activeWork: SAMPLE_ACTIVE_WORK, extraThreads: doneThreads },
    )

    await openRenderer()
    await page.locator('[data-sidebar-project="vela-core"]').click()

    // 1. Landed worktree cleanup banner re-inspects when done threads settle (e.g. after thread_slept reload)
    const banner = page.locator(
      '[data-overview-worktree-cleanup-banner="true"]',
    )
    await banner.waitFor({ state: 'visible' })
    expect(await banner.textContent()).toContain(
      '3 landed worktrees can be cleaned',
    )

    // Verify re-inspection fires on thread_slept detail reload even when candidate thread IDs are unchanged
    await page.evaluate(() => {
      const m = (
        window as unknown as {
          __maintCalls: { setCleanableCount: (n: number) => void }
        }
      ).__maintCalls
      m.setCleanableCount(4)
      window.__projectsE2E!.emitProjectEvent({
        type: 'thread_slept',
        projectSlug: 'vela-core',
        threadId: 'thr_done_1',
        terminalAddress: 'local/done-1',
        mode: 'zero_pty',
      })
    })
    await page
      .locator(
        '[data-overview-worktree-cleanup-banner="true"][data-cleanable-count="4"]',
      )
      .waitFor({ state: 'visible' })

    // Click Clean Up -> feedback shows cleaned count, reclaimed size & skipped detail, banner clears
    await page.locator('[data-overview-cleanup-landed-btn="true"]').click()
    const feedback = page.locator('[data-overview-cleanup-feedback="warn"]')
    await feedback.waitFor({ state: 'visible' })
    const fbText = (await feedback.textContent()) ?? ''
    expect(fbText).toContain('Cleaned 2 worktrees')
    expect(fbText).toContain('2.0 MB')
    expect(fbText).toContain('1 skipped')
    expect(fbText).toContain('thr_done_3 (dirty)')
    await banner.waitFor({ state: 'detached' })

    // 2. Active Work strip expands and jumps to Project Settings > Memory
    const activeWorkToggle = page.locator(
      '[data-overview-active-work-toggle="true"]',
    )
    await activeWorkToggle.waitFor({ state: 'visible' })
    await activeWorkToggle.click()
    const preview = page.locator('[data-overview-active-work-preview="true"]')
    await preview.waitFor({ state: 'visible' })
    expect(await preview.textContent()).toContain(
      'Landed worktree cleanup banner',
    )

    await page.locator('[data-overview-active-work-open-memory="true"]').click()
    const memoryTab = page.locator('[data-project-settings-tab="memory"]')
    await memoryTab.waitFor({ state: 'visible' })
    expect(await memoryTab.getAttribute('data-active')).toBe('true')
    await page.keyboard.press('Escape')

    // 3. Topbar overflow menu -> Flush Memory & Compact shows floating notice
    await page.locator('[data-project-more-btn="true"]').click()
    await page.locator('[data-project-menu-flush-memory="true"]').click()
    const flushNotice = page.locator('[data-project-flush-memory-notice="ok"]')
    await flushNotice.waitFor({ state: 'visible' })
    const noticeText = (await flushNotice.textContent()) ?? ''
    expect(noticeText).toContain('MEMORY.md compacted (38 lines)')
    expect(noticeText).toContain('1 duplicate merged')
    expect(noticeText).toContain('Coordinator notified')
  }, 30_000)

  test('in-flight landed worktree cleanup keeps per-project busy lock and error feedback across A -> B -> A switches', async () => {
    const now = Date.UTC(2027, 0, 2, 12, 5, 0)
    const seed = buildProjectsE2EInitArgs(now)
    const projectB: ProjectRecord = {
      ...seed.baseProject,
      id: 'proj-vela-beta',
      slug: 'vela-beta',
      name: 'Vela Beta',
    }

    await page.addInitScript(installProjectsE2EBridge, seed)
    await page.addInitScript(
      ({
        extraProject,
        threadsA,
        threadsB,
      }: {
        extraProject: ProjectRecord
        threadsA: ProjectThreadRef[]
        threadsB: ProjectThreadRef[]
      }) => {
        const vela = (
          window as unknown as { vela: { projects: Record<string, unknown> } }
        ).vela
        const origList = vela.projects.listProjects as (
          params?: Record<string, unknown>,
        ) => Promise<ProjectRecord[]>
        const origInfo = vela.projects.info as (
          params: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>
        const cleanupCallsBySlug: Record<string, number> = {}
        const pendingResolvers: Record<string, () => void> = {}
        ;(window as unknown as Record<string, unknown>).__abMaint = {
          getCalls: (slug: string) => cleanupCallsBySlug[slug] ?? 0,
          resolveCleanup: (slug: string) => {
            pendingResolvers[slug]?.()
            delete pendingResolvers[slug]
          },
        }
        vela.projects.listProjects = async (
          params?: Record<string, unknown>,
        ) => {
          const base = await origList(params)
          return [...base, extraProject]
        }
        vela.projects.info = async (params: Record<string, unknown>) => {
          const slug = String(params.projectSlug ?? '')
          if (slug === extraProject.slug) {
            return {
              project: extraProject,
              instructions: '',
              threads: threadsB,
              pendingProposals: [],
              pendingP2PApprovals: [],
              p2pGrants: [],
            }
          }
          const base = await origInfo(params)
          const existing = Array.isArray(base.threads) ? base.threads : []
          return { ...base, threads: [...existing, ...threadsA] }
        }
        vela.projects.inspectCleanableLandedWorktrees = async (params: {
          projectSlug: string
        }) => ({
          projectSlug: params.projectSlug,
          count: 3,
          estimatedBytes: 3 * 1024 * 1024,
          items: [1, 2, 3].map((i) => ({
            projectSlug: params.projectSlug,
            threadId: `thr_${params.projectSlug}_${i}`,
            worktreePath: `/Users/dev/.vela/worktrees/${params.projectSlug}-${i}`,
            branch: `feat/${params.projectSlug}-${i}`,
            estimatedBytes: 1024 * 1024,
          })),
        })
        vela.projects.cleanupLandedWorktrees = async (params: {
          projectSlug: string
        }) => {
          const slug = params.projectSlug
          cleanupCallsBySlug[slug] = (cleanupCallsBySlug[slug] ?? 0) + 1
          await new Promise<void>((resolve) => {
            pendingResolvers[slug] = resolve
          })
          return {
            projectSlug: slug,
            cleanedCount: 2,
            skippedCount: 0,
            errorCount: 1,
            reclaimedBytes: 2 * 1024 * 1024,
            cleaned: [],
            skipped: [],
            errors: [
              {
                projectSlug: slug,
                threadId: `thr_${slug}_3`,
                error: 'worktree locked',
              },
            ],
          }
        }
      },
      {
        extraProject: projectB,
        threadsA: makeDoneWorktreeThreads(now, 'vela-core'),
        threadsB: makeDoneWorktreeThreads(now, 'vela-beta'),
      },
    )

    await openRenderer()
    await page.locator('[data-sidebar-project="vela-core"]').click()
    const cleanBtn = page.locator('[data-overview-cleanup-landed-btn="true"]')
    await cleanBtn.waitFor({ state: 'visible' })
    await cleanBtn.click()
    expect(await cleanBtn.isDisabled()).toBe(true)

    // Switch to project B while A's cleanup is still in flight -> B's button is independent & enabled
    await page.locator('[data-sidebar-project="vela-beta"]').click()
    await cleanBtn.waitFor({ state: 'visible' })
    expect(await cleanBtn.isDisabled()).toBe(false)

    // Switch back to project A -> A's Clean Up button MUST stay busy/disabled (no concurrent re-trigger)
    await page.locator('[data-sidebar-project="vela-core"]').click()
    await cleanBtn.waitFor({ state: 'visible' })
    expect(await cleanBtn.isDisabled()).toBe(true)
    expect(
      await page.evaluate(() =>
        (
          window as unknown as {
            __abMaint: { getCalls: (slug: string) => number }
          }
        ).__abMaint.getCalls('vela-core'),
      ),
    ).toBe(1)

    // Switch to B, start B cleanup, then resolve A while viewing B:
    // A finishing MUST NOT clear B's busy lock, and switching back to A MUST preserve A's error feedback.
    await page.locator('[data-sidebar-project="vela-beta"]').click()
    await cleanBtn.click()
    expect(await cleanBtn.isDisabled()).toBe(true)

    await page.evaluate(() => {
      ;(
        window as unknown as {
          __abMaint: { resolveCleanup: (slug: string) => void }
        }
      ).__abMaint.resolveCleanup('vela-core')
    })
    await page.waitForTimeout(50)
    expect(await cleanBtn.isDisabled()).toBe(true)

    await page.locator('[data-sidebar-project="vela-core"]').click()
    const errFeedback = page.locator('[data-overview-cleanup-feedback="error"]')
    await errFeedback.waitFor({ state: 'visible' })
    expect(await errFeedback.textContent()).toContain('worktree locked')

    // Clean up B's deferred promise before closing
    await page.evaluate(() => {
      ;(
        window as unknown as {
          __abMaint: { resolveCleanup: (slug: string) => void }
        }
      ).__abMaint.resolveCleanup('vela-beta')
    })
  }, 30_000)
})
