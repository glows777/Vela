import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { PROJECT_LABEL_KEY } from '../../src/shared/projects.ts'
import {
  initialSettings,
  setupRendererHarness,
} from '../renderer-test-harness.ts'
import { installParityProbeOverlay } from './project-artifacts-e2e-fixture.ts'
import { installProjectsE2EBridge } from './projects-e2e-fixture.ts'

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

async function sampleHerdrTopbarSlotChurn(
  page: Page,
  mainSelector: string,
): Promise<{ found: boolean; distinctSlots: number }> {
  return page.evaluate(async (sel) => {
    const slots = new Set<unknown>()
    let found = false
    for (let i = 0; i < 8; i++) {
      const el = document.querySelector(sel) as Record<string, unknown> | null
      const fKey = el
        ? Object.keys(el).find((k) => k.startsWith('__reactFiber$'))
        : undefined
      let f = fKey ? (el?.[fKey] as Record<string, unknown> | null) : null
      while (
        f &&
        !(
          f.memoizedProps &&
          typeof f.memoizedProps === 'object' &&
          'onSessionArtifactsChange' in
            (f.memoizedProps as Record<string, unknown>)
        )
      ) {
        f = (f.return as Record<string, unknown> | null) ?? null
      }
      if (f) {
        found = true
        slots.add((f.memoizedProps as Record<string, unknown>).topbarSlot)
      }
      await new Promise((r) => setTimeout(r, 20))
    }
    return { found, distinctSlots: slots.size }
  }, mainSelector)
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

describe('Projects Artifacts & Intelligent UI parity Electron E2E', () => {
  test('verifies Main Messages/Session modal (disableDrawer fix), Thread Split Modal, ThreadDrilldown Session IUI steer, Library routing, scope disposal, and remote OA suppression', async () => {
    const now = Date.UTC(2026, 11, 30, 14, 0, 0)

    const initA = await page.addInitScript(installProjectsE2EBridge, {
      settingsArg: initialSettings,
      nowMs: now,
      projLabelKey: PROJECT_LABEL_KEY,
      baseProject: {
        schemaVersion: 1,
        id: 'proj-vela-core',
        slug: 'vela-core',
        name: 'Vela Core',
        goal: 'Full Artifacts & Intelligent UI parity',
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
        mainTerminalAddress: 'main-vela-core',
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
        branchName: 'feat/artifacts-parity',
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
        branch: 'feat/artifacts-parity',
        pr: {
          number: 1388,
          title: 'Projects Artifacts Parity',
          url: 'https://github.com/glows777/Vela/pull/1388',
          state: 'OPEN',
          isDraft: false,
          mergedAt: null,
          ci: 'passing',
        },
        stale: false,
      },
      gitStatus: {
        isGitRepo: true,
        branch: 'feat/artifacts-parity',
        ahead: 1,
        behind: 0,
        files: [],
      },
    })

    const initB = await page.addInitScript(installParityProbeOverlay)

    try {
      await openRenderer()

      await page.locator('[data-sidebar-project="vela-core"]').click()
      await page.evaluate((nowMs) => {
        const e2e = window.__projectsE2E!
        const mainInlineHtml = [
          '<!doctype html>',
          '<html><head><title>Main Channel Architecture</title></head>',
          '<body><main><h1>Main Channel Architecture</h1><p>Interactive HTML inside Project Main Messages.</p></main></body>',
          '</html>',
        ].join('\n')
        const threadInlineHtml = [
          '<!doctype html>',
          '<html><head><title>Thread Split Prototype</title></head>',
          '<body><main><h1>Thread Split Prototype</h1><p>Left main stage + Right Thread.</p></main></body>',
          '</html>',
        ].join('\n')

        e2e.seedLibraryFile(
          'Artifacts/plan.md',
          '# Rollout Plan\n\nMain artifact modal verified.',
          'text/markdown',
        )
        e2e.seedLibraryFile(
          'Artifacts/raw.json',
          '{"raw":true}',
          'application/json',
        )
        e2e.seedLibraryFile(
          'Artifacts/thread-spec.md',
          '# Thread Spec\n\nSecond artifact for in-place switching.',
          'text/markdown',
        )
        e2e.seedLibraryFile(
          'Artifacts/thread-guide.html',
          '<!doctype html><h1>Thread Library Guide</h1><p>Attributed to th-1</p>',
          'text/html',
        )
        e2e.seedLibraryFile(
          'Artifacts/main-overview.html',
          '<!doctype html><h1>Main Library Overview</h1><p>Unattributed main artifact</p>',
          'text/html',
        )
        e2e.seedLibraryFile(
          'config.json',
          '{"nonPreviewable":true}',
          'application/json',
        )

        e2e.pushThread('vela-core', {
          id: 'th-1',
          title: 'Desktop Drawer Audit',
          terminalAddress: 'proj-vela-core-th-1',
          machine: null,
          engine: 'codex',
          status: 'working',
          pinned: false,
          branch: 'feat/artifacts-parity',
          worktreePath: '/fixture/wt/vela-core/th-1',
          rootMessageId: 'msg_root_1',
          createdAt: nowMs - 40_000,
          updatedAt: nowMs - 5_000,
        })

        e2e.pushMessage('vela-core', 'channel', {
          id: 'msg_root_1',
          projectSlug: 'vela-core',
          target: 'channel',
          author: { kind: 'human' },
          content: 'Audit Artifacts & Intelligent UI parity across Projects.',
          timestamp: nowMs - 30_000,
        })
        e2e.pushMessage('vela-core', 'channel', {
          id: 'msg_coord_1',
          projectSlug: 'vela-core',
          target: 'channel',
          author: { kind: 'coordinator' },
          content: `Here is the architecture and diagram:\n\n\`\`\`html\n${mainInlineHtml}\n\`\`\`\n\n\`\`\`mermaid\nflowchart LR\n  A[Main] --> B[Modal]\n\`\`\``,
          timestamp: nowMs - 20_000,
          attachedOutputs: [
            {
              kind: 'artifact',
              label: 'Rollout Plan',
              pathOrUrl: 'Artifacts/plan.md',
            },
            {
              kind: 'artifact',
              label: 'Raw Metrics JSON',
              pathOrUrl: 'Artifacts/raw.json',
            },
          ],
        })

        e2e.pushMessage('vela-core', 'th-1', {
          id: 'msg_th1_1',
          projectSlug: 'vela-core',
          target: 'th-1',
          author: {
            kind: 'thread',
            threadId: 'th-1',
            threadTitle: 'Desktop Drawer Audit',
          },
          content: `Built the thread canvas:\n\n\`\`\`html\n${threadInlineHtml}\n\`\`\``,
          timestamp: nowMs - 10_000,
          attachedOutputs: [
            {
              kind: 'artifact',
              label: 'Thread Spec',
              pathOrUrl: 'Artifacts/thread-spec.md',
            },
          ],
        })
      }, now)

      // 1. Main Messages: inline HTML card, previewable Library card (no duplicate chip), raw JSON chip, 2A OA card, topbar Artifacts · N
      const mainPane = page.locator(
        '[data-project-main-pane="vela-core"][data-project-main-mode="messages"]',
      )
      await mainPane.waitFor()
      const mainHtmlCard = mainPane
        .locator('[data-artifact-card][data-artifact-kind="html"]')
        .first()
      await mainHtmlCard.waitFor()
      await mainPane
        .locator(
          '[data-artifact-card="project-library:msg_coord_1:Artifacts/plan.md"]',
        )
        .waitFor()
      await mainPane
        .locator('[data-artifact-card="oa:art_main_deck"]')
        .waitFor()
      expect(
        await mainPane
          .locator('[data-attached-output-target="Artifacts/plan.md"]')
          .count(),
      ).toBe(0)
      expect(
        await mainPane
          .locator('[data-attached-output-target="Artifacts/raw.json"]')
          .count(),
      ).toBe(1)
      await mainPane
        .locator('[data-project-artifacts-btn="true"][data-artifact-count="4"]')
        .waitFor()

      await mainHtmlCard.click()
      const mainModal = page.locator(
        '[data-project-artifact-modal="vela-core"]',
      )
      await mainModal.waitFor()
      expect(
        await page.locator('[data-project-overview="true"]').isVisible(),
      ).toBe(true)
      await waitUntil(
        () =>
          page.evaluate(
            () => (window.__parityProbe?.registeredTokens.length ?? 0) > 0,
          ),
        'Main Artifact Modal registered sandbox artifact handle',
      )
      await page.keyboard.press('Escape')
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Main Artifact Modal dismissed on Escape',
      )

      // 2. Main Session (disableDrawer fix): clicking Artifact card opens Main Artifact Modal (zero silent noop, zero internal drawer)
      await mainPane
        .locator('[data-project-mode-switch="main:vela-core"]')
        .getByText('Session', { exact: true })
        .click()
      const mainSessionPane = page.locator(
        '[data-project-main-pane="vela-core"][data-project-main-mode="session"]',
      )
      await mainSessionPane.waitFor()
      const sessionHtmlCard = mainSessionPane
        .locator('[data-artifact-card][data-artifact-kind="html"]')
        .first()
      await sessionHtmlCard.waitFor()
      await mainSessionPane
        .locator('[data-project-artifacts-btn="true"][data-artifact-count="2"]')
        .waitFor()
      const mainSessionChurn = await sampleHerdrTopbarSlotChurn(
        page,
        '[data-project-main-pane="vela-core"][data-project-main-mode="session"] main',
      )
      expect(mainSessionChurn.found).toBe(true)
      expect(mainSessionChurn.distinctSlots).toBeLessThanOrEqual(2)
      await sessionHtmlCard.click()
      await mainModal.waitFor()
      expect(
        await mainSessionPane.locator('[data-drawer-tab="artifacts"]').count(),
      ).toBe(0)
      await page
        .locator('[data-project-artifact-backdrop="true"]')
        .click({ position: { x: 8, y: 8 } })
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Main Artifact Modal dismissed on backdrop click',
      )
      await mainSessionPane
        .locator('[data-project-mode-switch="main:vela-core"]')
        .getByText('Messages', { exact: true })
        .click()

      // 3. ThreadDrilldown Messages -> unified Thread Split Modal (Left: ArtifactsPanel | Right: Thread) + in-place switch
      await page.locator('[data-thread-row="th-1"]').click()
      const drill = page.locator('[data-project-thread-drilldown="th-1"]')
      await drill.waitFor()
      const drillHtmlCard = drill
        .locator('[data-artifact-card][data-artifact-kind="html"]')
        .first()
      await drillHtmlCard.waitFor()
      await drillHtmlCard.click()

      const splitDialog = page.locator('[data-thread-fullscreen-dialog="th-1"]')
      await splitDialog.waitFor()
      expect(
        await page.locator('[role="dialog"][data-state="open"]').count(),
      ).toBe(1)
      await splitDialog.locator('[data-thread-artifact-split="true"]').waitFor()
      const splitLeft = splitDialog.locator('[data-thread-split-left="true"]')
      const splitRight = splitDialog.locator('[data-thread-split-right="true"]')
      await splitLeft.waitFor()
      await splitDialog.locator('[data-thread-split-resizer="true"]').waitFor()
      await splitRight.waitFor()

      await splitRight
        .locator(
          '[data-artifact-card="project-library:msg_th1_1:Artifacts/thread-spec.md"]',
        )
        .click()
      await splitLeft
        .getByText('Second artifact for in-place switching.')
        .waitFor()

      // Select Markdown prose in Left <ArtifactsPanel /> and send anchored comment -> routes directly to Thread th-1
      await page.evaluate(() => {
        const para = document.querySelector(
          '[data-thread-split-left="true"] [data-markdown-scroll="true"] p',
        )
        if (!para?.firstChild) return
        const range = document.createRange()
        range.selectNodeContents(para.firstChild)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
      })
      const mdCommentBtn = splitLeft.locator(
        '[data-markdown-selection-comment="true"]',
      )
      await mdCommentBtn.waitFor()
      await mdCommentBtn.click()
      const commentBox = splitLeft.locator(
        '[data-artifact-comment-note="true"] textarea',
      )
      await commentBox.waitFor()
      await commentBox.fill('Tighten this spec paragraph')
      await commentBox.press('Control+Enter')
      await waitUntil(
        () =>
          page.evaluate(() =>
            window.__projectsE2E!.sentMessages.some(
              (m) =>
                m.projectSlug === 'vela-core' &&
                m.target === 'th-1' &&
                m.content.includes('Tighten this spec paragraph') &&
                m.content.includes('Artifacts/thread-spec.md'),
            ),
          ),
        'Left ArtifactsPanel Markdown comment routed directly to Thread th-1',
      )

      await splitLeft.locator('header button[aria-label*="Close"]').click()
      await waitUntil(
        async () => (await splitDialog.count()) === 0,
        'Thread Split Modal closed via Left ArtifactsPanel close button',
      )

      // 4. Fullscreen Thread (⤢), daemon open routing (Bug 2), persisted maximized drawer (Bug 1), and Session -> Messages persistence
      // 4a. ThreadDrilldown Messages (attachOpenArtifacts=true) vs inactive Session (false): daemon open stays in Messages
      await page.evaluate(() => {
        window.__parityProbe!.emitOaOpen(
          'open-artifacts://artifact/art_thread_deck',
          'herdr:proj-vela-core-th-1',
        )
      })
      await splitDialog.waitFor()
      expect(await splitDialog.getAttribute('data-fullscreen-mode')).toBe(
        'messages',
      )
      await splitLeft
        .locator(
          '[data-artifacts-panel="true"][data-artifact-active="oa:art_thread_deck"]',
        )
        .waitFor()
      expect(await mainModal.count()).toBe(0)
      await splitLeft.locator('header button[aria-label*="Close"]').click()
      await waitUntil(
        async () => (await splitDialog.count()) === 0,
        'Daemon-opened Thread Split Modal closed cleanly',
      )

      // 4b. Fullscreen Thread (⤢) in Messages: daemon open expands split without background ThreadDrilldown clobbering mode/close
      await drill.locator('[data-thread-fullscreen-btn="th-1"]').click()
      await splitDialog.waitFor()
      await splitDialog
        .locator('[data-thread-artifact-split="false"]')
        .waitFor()
      await splitDialog
        .locator(
          '[data-fullscreen-artifacts-btn="true"][data-artifact-count="3"]',
        )
        .waitFor()
      await page.evaluate(() => {
        window.__parityProbe!.emitOaOpen(
          'open-artifacts://artifact/art_thread_deck',
          'herdr:proj-vela-core-th-1',
        )
      })
      await splitDialog.locator('[data-thread-artifact-split="true"]').waitFor()
      expect(await splitDialog.getAttribute('data-fullscreen-mode')).toBe(
        'messages',
      )
      await splitLeft.locator('header button[aria-label*="Close"]').click()
      await splitDialog
        .locator('[data-thread-artifact-split="false"]')
        .waitFor()

      // 4c. Persist maximized right drawer in un-split Session, then enter Split (disableDrawer=true): <main> MUST stay visible
      await splitRight
        .locator('[data-project-mode-switch="fullscreen:th-1"]')
        .getByText('Session', { exact: true })
        .click()
      await splitRight.locator('[data-inspector-trigger="files"]').click()
      await splitRight.locator('button[aria-label="Expand drawer"]').click()
      // Close dialog via backdrop so maximized=true stays persisted in inspector-state-store
      await page
        .locator('[data-thread-fullscreen-backdrop="true"]')
        .click({ position: { x: 4, y: 4 } })
      await waitUntil(
        async () => (await splitDialog.count()) === 0,
        'Fullscreen Thread Dialog with maximized Files drawer closed',
      )

      // 4d. Re-open Split from Drilldown, switch to Session (persisted maximized=true + disableDrawer=true), select Session-only HTML, switch back Session -> Messages
      await drillHtmlCard.click()
      await splitDialog.waitFor()
      await splitDialog.locator('[data-thread-artifact-split="true"]').waitFor()
      await splitRight
        .locator('[data-project-mode-switch="fullscreen:th-1"]')
        .getByText('Session', { exact: true })
        .click()
      const splitSessionMain = splitRight.locator('main')
      await splitSessionMain.waitFor()
      expect(await splitSessionMain.isVisible()).toBe(true)
      expect(
        (await splitSessionMain.getAttribute('class'))?.includes('hidden'),
      ).toBe(false)
      expect(await splitRight.locator('[data-drawer-tab]').count()).toBe(0)
      const splitSessionChurn = await sampleHerdrTopbarSlotChurn(
        page,
        '[data-thread-split-right="true"] main',
      )
      expect(splitSessionChurn.found).toBe(true)
      expect(splitSessionChurn.distinctSlots).toBeLessThanOrEqual(2)
      await splitRight
        .locator('[data-artifact-card][data-artifact-kind="html"]')
        .first()
        .click()
      const sessionOnlyId = await splitLeft
        .locator('[data-artifacts-panel="true"]')
        .getAttribute('data-artifact-active')
      expect(sessionOnlyId).toBeTruthy()
      await splitRight
        .locator('[data-project-mode-switch="fullscreen:th-1"]')
        .getByText('Messages', { exact: true })
        .click()
      await splitDialog.locator('[data-thread-artifact-split="true"]').waitFor()
      expect(
        await splitLeft
          .locator('[data-artifacts-panel="true"]')
          .getAttribute('data-artifact-active'),
      ).toBe(sessionOnlyId)
      await splitDialog.locator('[data-fullscreen-close-btn="true"]').click()
      await waitUntil(
        async () => (await splitDialog.count()) === 0,
        'Fullscreen Thread Dialog closed cleanly',
      )

      // 5. ThreadDrilldown Session mode: OA lifecycle attaches (P2), interactive IUI steer, sessionless daemon open stays Session, and Artifact click -> Split Modal
      const prevThreadAttachCount = await page.evaluate(
        () =>
          window.__parityProbe!.oaAttachedSessions.filter(
            (s) => s === 'herdr:proj-vela-core-th-1',
          ).length,
      )
      await drill
        .locator('[data-project-mode-switch="thread:th-1"]')
        .getByText('Session', { exact: true })
        .click()
      await waitUntil(
        () =>
          page.evaluate(
            (prev) =>
              window.__parityProbe!.oaAttachedSessions.filter(
                (s) => s === 'herdr:proj-vela-core-th-1',
              ).length > prev,
            prevThreadAttachCount,
          ),
        'ThreadDrilldown Session attached Open Artifacts daemon lifecycle',
      )
      const iuiBtn = drill.getByRole('button', { name: 'Steer via IUI' })
      await iuiBtn.waitFor()
      await iuiBtn.click()
      await waitUntil(
        () =>
          page.evaluate(() =>
            window.__projectsE2E!.steered.some(
              (s) =>
                s.projectSlug === 'vela-core' &&
                s.threadId === 'th-1' &&
                s.text === 'Run live IUI steer check',
            ),
          ),
        'ThreadDrilldown Session IntelligentUiButton invoked steerProjectThread',
      )
      // Sessionless daemon open (no session field) requires attachLifecycle === true
      await page.evaluate(() => {
        window.__parityProbe!.emitOaOpen(
          'open-artifacts://artifact/art_thread_deck',
        )
      })
      await splitDialog.waitFor()
      expect(await splitDialog.getAttribute('data-fullscreen-mode')).toBe(
        'session',
      )
      await splitLeft
        .locator(
          '[data-artifacts-panel="true"][data-artifact-active="oa:art_thread_deck"]',
        )
        .waitFor()
      expect(await mainModal.count()).toBe(0)
      await splitDialog.locator('[data-fullscreen-close-btn="true"]').click()
      await waitUntil(
        async () => (await splitDialog.count()) === 0,
        'Daemon-opened Thread Session Split Modal closed',
      )
      await drill
        .locator('[data-artifact-card][data-artifact-kind="html"]')
        .first()
        .click()
      await splitDialog.waitFor()
      await splitDialog.locator('[data-thread-artifact-split="true"]').waitFor()
      await splitDialog.locator('[data-fullscreen-close-btn="true"]').click()
      await waitUntil(
        async () => (await splitDialog.count()) === 0,
        'Thread Split Modal from Drilldown Session closed',
      )

      // 6. Overview › Library routing: thread-attributed -> Thread Split Modal, unattributed -> Main Modal, JSON -> LibraryPreviewDialog
      await drill.locator('[data-thread-drilldown-back="true"]').click()
      await page.locator('[data-overview-tab="library"]').click()
      await page.locator('[data-library-activate="Artifacts"]').click()

      await page
        .locator('[data-library-activate="Artifacts/thread-guide.html"]')
        .click()
      await splitDialog.waitFor()
      await splitDialog.locator('[data-thread-artifact-split="true"]').waitFor()
      await splitDialog.locator('[data-fullscreen-close-btn="true"]').click()
      await waitUntil(
        async () => (await splitDialog.count()) === 0,
        'Library thread artifact split modal closed',
      )

      await page
        .locator('[data-library-activate="Artifacts/main-overview.html"]')
        .click()
      await mainModal.waitFor()
      await page.keyboard.press('Escape')
      await waitUntil(
        async () => (await mainModal.count()) === 0,
        'Library main artifact modal closed',
      )

      await page.locator('[data-library-activate="config.json"]').click()
      const rawPreview = page.locator(
        '[data-library-preview-dialog="config.json"]',
      )
      await rawPreview.waitFor()
      await page.locator('[data-library-preview-close="true"]').click()
      await waitUntil(
        async () => (await rawPreview.count()) === 0,
        'Non-previewable JSON LibraryPreviewDialog closed',
      )

      // 7. Switch to remote Project -> verify QuickJS disposeScope & artifact revokeScope cleanup + remote OA suppression
      await page
        .locator('[data-sidebar-project="@remote-1/remote-proj"]')
        .click()
      await page
        .locator('[data-project-main-pane="@remote-1/remote-proj"]')
        .waitFor()
      await waitUntil(
        () =>
          page.evaluate(() => {
            const p = window.__parityProbe!
            return (
              p.disposedIuiScopes.includes('project:vela-core:channel') &&
              p.disposedIuiScopes.includes(
                'project-thread-session:vela-core:th-1',
              ) &&
              p.revokedScopes.includes('project-main:vela-core')
            )
          }),
        'Switching projects disposed IUI scopes and revoked artifact scopes',
      )
      const remoteChecks = await page.evaluate(() => ({
        remoteAttached: window.__parityProbe!.oaAttachedSessions.filter((s) =>
          s.includes('remote'),
        ),
        oaCardsInRemote: document.querySelectorAll(
          '[data-project-main-pane="@remote-1/remote-proj"] [data-artifact-card^="oa:"]',
        ).length,
      }))
      expect(remoteChecks.remoteAttached).toEqual([])
      expect(remoteChecks.oaCardsInRemote).toBe(0)
    } finally {
      await initB.dispose()
      await initA.dispose()
    }
  }, 45_000)
})
