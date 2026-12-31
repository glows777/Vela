import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { PROJECT_LABEL_KEY } from '../../src/shared/projects.ts'
import {
  initialSettings,
  setupRendererHarness,
} from '../renderer-test-harness.ts'
import { installProjectsE3Bridge } from './projects-e3-e2e-fixture.ts'
import { createE3FixtureSeed } from './projects-e3-e2e-seed.ts'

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

test('Slice E3 Electron E2E: Library tree-table + File Preview jump -> Routines (no output) -> 3-Tab Borderless Project Settings -> Single-Core Home/Memory/Routines/⌘K/HUD navigate', async () => {
  const now = Date.UTC(2026, 11, 27, 9, 30, 0)
  const modKey = process.platform === 'darwin' ? 'Meta' : 'Control'

  const script = await page.addInitScript(
    installProjectsE3Bridge,
    createE3FixtureSeed({
      settingsArg: initialSettings,
      nowMs: now,
      projLabelKey: PROJECT_LABEL_KEY,
    }),
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()

    // 1. Single-core Home aggregates Projects v2 waiting thread + inline P2P approval + standalone Herdr blocked
    await page.locator('[data-home-project-waiting="vela-core:th-1"]').waitFor()
    await page.locator('[data-home-p2p-approval="p2p-home-1"]').waitFor()
    await page.locator('[data-home-project-recent="vela-core:th-2"]').waitFor()
    await page.getByText('Confirm standalone run').waitFor()

    // Resolve P2P approval inline on Home
    await page
      .locator(
        '[data-home-p2p-approval="p2p-home-1"] [data-p2p-decision="allow_once"]',
      )
      .click()
    await waitUntil(
      () =>
        page.evaluate(
          () => window.__e3Harness!.getState().p2pDecisions.length === 1,
        ),
      'Home P2P decision recorded',
    )

    // 2. Open Project v2 -> Overview › Library tree-table (verify gliding tab indicator + view-mode NavPill)
    await page.locator('[data-sidebar-project="vela-core"]').click()
    await page.locator('[data-project-workspace="vela-core"]').waitFor()
    await page.locator('[data-overview-tab-indicator="true"]').waitFor()
    await page.locator('[data-overview-tab="library"]').click()
    await page.locator('[data-overview-library="vela-core"]').waitFor()
    expect(
      await page
        .locator('[data-overview-library="vela-core"] [data-nav-pill="true"]')
        .count(),
    ).toBe(1)

    // Verify Artifacts pinned first, linked badge, footer path, zero permanent dropzone
    await page.locator('[data-library-row="Artifacts"]').waitFor()
    await page
      .locator('[data-library-linked-badge="@linked/design-kit"]')
      .waitFor()
    expect(
      await page.locator('[data-library-drag-banner="true"]').count(),
    ).toBe(0)
    expect(
      await page.locator('[data-library-footer="true"]').innerText(),
    ).toContain('~/.vela/projects/vela-core/library')

    // Grid / List toggle & Type filter
    await page.locator('[data-library-view="grid"]').click()
    await page.locator('[data-library-grid="true"]').waitFor()
    await page.locator('[data-library-view="list"]').click()
    await page.locator('[data-library-list="true"]').waitFor()

    // + Add -> New folder, Upload from device, Link local folder
    await page.locator('[data-library-add-btn="true"]').click()
    await page.locator('[data-library-action="new-folder"]').click()
    await page.locator('#lib-new-folder-name').fill('specs')
    await page.locator('[data-library-new-folder-submit="true"]').click()
    await page.locator('[data-library-row="specs"]').waitFor()

    await page.locator('[data-library-add-btn="true"]').click()
    await page.locator('[data-library-action="upload"]').click()
    await page.locator('[data-library-row="roadmap.md"]').waitFor()

    await page.locator('[data-library-add-btn="true"]').click()
    await page.locator('[data-library-action="link-folder"]').click()
    await page.getByText('linked-docs').waitFor()

    // Expand linked folder -> preview linked JSON file (verify canonical .vela-dialog-content presence)
    await page.locator('[data-library-activate="@linked/design-kit"]').click()
    await page
      .locator('[data-library-activate="@linked/design-kit/tokens.json"]')
      .click()
    const previewDialog = page.locator(
      '[data-library-preview-dialog="@linked/design-kit/tokens.json"]',
    )
    await previewDialog.waitFor()
    expect(await previewDialog.getAttribute('data-state')).toBe('open')
    expect(
      await previewDialog.evaluate((el) =>
        el.classList.contains('vela-dialog-content'),
      ),
    ).toBe(true)
    await page.getByText('#fcfbfa').waitFor()
    await page.locator('[data-library-preview-close="true"]').click()
    await waitUntil(
      async () => (await previewDialog.count()) === 0,
      'LibraryPreviewDialog exited cleanly',
    )

    // Expand Artifacts -> verify settled Collapsible doesn't trap LibraryRowMenu under sibling rows
    await page.locator('[data-library-activate="Artifacts"]').click()
    await waitUntil(
      () =>
        page.evaluate(() => {
          const row = document.querySelector('[data-library-row="Artifacts"]')
          const collapsible = row?.nextElementSibling
          return (
            collapsible?.classList.contains('vela-collapsible') === true &&
            collapsible.getAttribute('data-settled') === 'true'
          )
        }),
      'Artifacts collapsible settled open',
    )
    await page
      .locator('[data-library-row-menu="Artifacts/auth-review.md"]')
      .click()
    const rowPopover = page.locator(
      '[data-library-row-popover="Artifacts/auth-review.md"]',
    )
    await rowPopover.waitFor()
    const hitCheck = await rowPopover.evaluate((pop) => {
      const items = pop.querySelectorAll<HTMLElement>('[role="menuitem"]')
      const target = items[items.length - 1] ?? pop
      const rect = target.getBoundingClientRect()
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      )
      const inner = pop.closest('.vela-collapsible-inner')
      return {
        inside: Boolean(hit && pop.contains(hit)),
        hitTag: hit?.tagName ?? null,
        hitData: hit?.outerHTML.slice(0, 140) ?? null,
        rect: {
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
        },
        innerTransform: inner ? getComputedStyle(inner).transform : null,
        innerOverflow: inner ? getComputedStyle(inner).overflow : null,
        popState: pop.getAttribute('data-state'),
        popZ: getComputedStyle(pop).zIndex,
        popPe: getComputedStyle(pop).pointerEvents,
      }
    })
    expect(hitCheck).toMatchObject({ inside: true })
    await page.keyboard.press('Escape')
    await waitUntil(
      async () => (await rowPopover.count()) === 0,
      'LibraryRowMenu closed',
    )

    // Rapid close (tokens.json in LibraryPreviewDialog) -> open (auth-review.md with sourceThreadId='th-1')
    // routes previewable thread deliverables directly into the unified Thread Split Modal with zero stale File A flash
    await page
      .locator('[data-library-activate="@linked/design-kit/tokens.json"]')
      .click()
    await previewDialog.waitFor()
    await page.getByText('#fcfbfa').waitFor()
    const flashedStaleFileA = await page.evaluate(async () => {
      const closeBtn = document.querySelector<HTMLButtonElement>(
        '[data-library-preview-close="true"]',
      )
      const nextFileBtn = document.querySelector<HTMLButtonElement>(
        '[data-library-activate="Artifacts/auth-review.md"]',
      )
      closeBtn?.click()
      await new Promise((r) => setTimeout(r, 20))
      nextFileBtn?.click()
      await new Promise((r) => requestAnimationFrame(r))
      const splitModal = document.querySelector<HTMLElement>(
        '[data-thread-fullscreen-dialog="th-1"]',
      )
      return splitModal ? splitModal.innerText.includes('#fcfbfa') : false
    })
    expect(flashedStaleFileA).toBe(false)
    const threadSplitModal = page.locator(
      '[data-thread-fullscreen-dialog="th-1"]',
    )
    await threadSplitModal.waitFor()
    await threadSplitModal
      .locator('[data-thread-artifact-split="true"]')
      .waitFor()
    await threadSplitModal
      .locator('[data-thread-split-left="true"]')
      .getByText('All token rotation invariants verified cleanly.')
      .waitFor()
    await threadSplitModal.locator('[data-fullscreen-close-btn="true"]').click()
    await waitUntil(
      async () => (await threadSplitModal.count()) === 0,
      'Thread Split Modal closed cleanly',
    )

    // Switch to Overview -> Routines tab
    await page.locator('[data-overview-tab="routines"]').click()
    await page.locator('[data-overview-routines="vela-core"]').waitFor()
    await page
      .locator(
        '[data-routine-card="rt-cron-1"][data-routine-last-status="no_output"]',
      )
      .waitFor()
    await page.locator('[data-routine-run="rt-cron-1"]').click()
    await waitUntil(
      () =>
        page.evaluate(() =>
          window.__e3Harness!.getState().routineRuns.includes('rt-cron-1'),
        ),
      'routine runNow invoked',
    )
    await page.locator('[data-overview-add-routine="true"]').click()
    await page.locator('#proj-routine-name').fill('PR Webhook Triage')
    await page.getByText('GitHub Webhook', { exact: true }).click()
    await page.locator('#proj-routine-prompt').fill('Triage incoming PR')
    await page.locator('[data-project-routine-submit="true"]').click()
    await page.getByText('PR Webhook Triage').waitFor()

    // 3. Borderless 3-Tab Project Settings modal (General / Memory / Repositories) + NavPill & dialog presence
    await page.locator('[data-project-settings-btn="vela-core"]').click()
    const settingsDialog = page.locator('[data-project-settings="vela-core"]')
    await settingsDialog.waitFor()
    expect(await page.locator('[data-project-settings-tab]').count()).toBe(3)
    expect(await settingsDialog.getAttribute('data-state')).toBe('open')
    expect(
      await settingsDialog.evaluate((el) =>
        el.classList.contains('vela-dialog-content'),
      ),
    ).toBe(true)
    expect(await settingsDialog.locator('[data-nav-pill="true"]').count()).toBe(
      1,
    )

    // 3a. ProjectEngineModelPicker opens in native top-layer popover unclipped, and Escape closes ONLY popover
    const defaultThreadTrigger = page.locator(
      '[data-settings-model-trigger="defaultThread"]',
    )
    const defaultThreadPopover = page.locator(
      '[data-settings-model-popover="defaultThread"]',
    )
    await defaultThreadTrigger.click()
    await waitUntil(
      () => defaultThreadPopover.evaluate((el) => el.matches(':popover-open')),
      'defaultThread model picker opened as native popover',
    )
    await defaultThreadPopover.getByText('GPT-5.4 Mini').waitFor()
    const popoverMetrics = await defaultThreadPopover.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      const slider = el.querySelector('input[type="range"]')
      const sliderRect = slider?.getBoundingClientRect()
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        vh: window.innerHeight,
        vw: window.innerWidth,
        sliderBottom: sliderRect?.bottom ?? 0,
      }
    })
    expect(popoverMetrics.top).toBeGreaterThanOrEqual(0)
    expect(popoverMetrics.bottom).toBeLessThanOrEqual(popoverMetrics.vh)
    expect(popoverMetrics.sliderBottom).toBeLessThanOrEqual(
      popoverMetrics.bottom + 1,
    )
    expect(popoverMetrics.scrollHeight).toBeLessThanOrEqual(
      popoverMetrics.clientHeight + 2,
    )
    // Pressing Escape closes ONLY the model popover, keeping ProjectSettingsDialog open
    await page.keyboard.press('Escape')
    await waitUntil(
      () => defaultThreadPopover.evaluate((el) => !el.matches(':popover-open')),
      'defaultThread popover closed on Escape',
    )
    expect(
      await page.locator('[data-project-settings="vela-core"]').isVisible(),
    ).toBe(true)

    // Auto-flip upward when Default thread trigger sits near the bottom of a compact viewport
    await page.setViewportSize({ width: 960, height: 560 })
    await defaultThreadTrigger.scrollIntoViewIfNeeded()
    await defaultThreadTrigger.click()
    await waitUntil(
      () => defaultThreadPopover.evaluate((el) => el.matches(':popover-open')),
      'defaultThread popover opened at compact 560px viewport',
    )
    const flippedMetrics = await defaultThreadPopover.evaluate((el) => {
      const pop = el.getBoundingClientRect()
      const trig = document
        .querySelector('[data-settings-model-trigger="defaultThread"]')!
        .getBoundingClientRect()
      return {
        popTop: pop.top,
        popBottom: pop.bottom,
        trigTop: trig.top,
        vh: window.innerHeight,
      }
    })
    expect(flippedMetrics.popTop).toBeGreaterThanOrEqual(0)
    expect(flippedMetrics.popBottom).toBeLessThanOrEqual(flippedMetrics.vh)
    expect(flippedMetrics.popBottom).toBeLessThanOrEqual(
      flippedMetrics.trigTop + 2,
    )
    await page.keyboard.press('Escape')
    await waitUntil(
      () => defaultThreadPopover.evaluate((el) => !el.matches(':popover-open')),
      'flipped popover closed on Escape',
    )
    await page.setViewportSize({ width: 1280, height: 800 })

    // General: active P2P grant pills -> turning off P2P revokes all grants
    await page.locator('[data-settings-p2p-grants="true"]').waitFor()
    await page.locator('[data-settings-p2p-toggle="true"]').click()
    await waitUntil(
      () =>
        page.evaluate(() => {
          const s = window.__e3Harness!.getState()
          return s.p2pEnabled === false && s.grantCount === 0
        }),
      'P2P toggle revoked all grants',
    )
    expect(
      await page.locator('[data-settings-p2p-grants="true"]').count(),
    ).toBe(0)

    // Delete project opens DeleteProjectDialog with dirty worktree warning -> cancel
    await page.locator('[data-settings-delete-btn="true"]').click()
    await page.locator('[data-delete-worktree-warning="true"]').waitFor()
    await page.getByRole('button', { name: 'Cancel' }).click()
    await waitUntil(
      async () =>
        (await page
          .locator('[data-delete-worktree-warning="true"]')
          .count()) === 0,
      'Delete dialog closed',
    )

    // Memory tab: instructions.md dirty Save changes ⌘↵ + MEMORY.md drill-in + quick-add
    await page.locator('[data-project-settings-tab="memory"]').click()
    await page.locator('[data-settings-tab-panel="memory"]').waitFor()
    expect(
      await page.locator('[data-settings-instructions-save="true"]').count(),
    ).toBe(0)
    const instrBox = page.locator('[data-settings-instructions-input="true"]')
    await instrBox.fill('# Updated Rules\nShip clean.')
    await page.locator('[data-settings-instructions-save="true"]').waitFor()
    await instrBox.press(`${modKey}+Enter`)
    await waitUntil(
      () =>
        page.evaluate(() =>
          window.__e3Harness!.getState().instructions.includes('Updated Rules'),
        ),
      'instructions saved via Cmd/Ctrl+Enter',
    )

    // Drill into MEMORY.md -> inspect -> delete -> back to Memory
    await page.locator('[data-settings-open-memory-file="MEMORY.md"]').click()
    await page.locator('[data-settings-memory-drilldown="MEMORY.md"]').waitFor()
    await page
      .locator('[data-settings-memory-delete="architecture.md"]')
      .click()
    await waitUntil(
      () =>
        page.evaluate(
          () => window.__e3Harness!.getState().projectMemoryNames.length === 0,
        ),
      'memory entry deleted inside drill-in',
    )
    await page.locator('[data-settings-memory-back="true"]').click()
    await page.locator('[data-settings-open-memory-file="MEMORY.md"]').waitFor()

    // Fixed bottom quick-add note bar -> appends into MEMORY.md
    await page
      .locator('[data-settings-memory-quick-input="true"]')
      .fill('Prefer single-core ProjectRuntime')
    await page.locator('[data-settings-memory-quick-submit="true"]').click()
    await waitUntil(
      () =>
        page.evaluate(
          () => window.__e3Harness!.getState().projectMemoryNames.length === 1,
        ),
      'quick-add appended note into MEMORY.md',
    )

    // Repositories tab: add repo + setup script + auto-sleep
    await page.locator('[data-project-settings-tab="repositories"]').click()
    await page.locator('[data-settings-tab-panel="repositories"]').waitFor()
    await page.locator('[data-settings-add-repo-btn="true"]').click()
    await page
      .locator('[data-settings-add-repo-path="true"]')
      .fill('/srv/vela-remote')
    await page.locator('[data-settings-add-repo-submit="true"]').click()
    await waitUntil(
      () => page.evaluate(() => window.__e3Harness!.getState().repoCount === 2),
      'repo added in Repositories tab',
    )

    // Clearing setup script stays empty instead of snapping back to default
    const setupInput = page.locator('[data-settings-setup-script="true"]')
    await setupInput.fill('')
    await setupInput.blur()
    await waitUntil(
      () =>
        page.evaluate(() => window.__e3Harness!.getState().setupScript === ''),
      'cleared setup script persisted empty',
    )
    expect(await setupInput.inputValue()).toBe('')

    // Switch back to Memory -> drill into MEMORY.md -> close Settings and verify:
    // 1. closing dialog immediately drops pointer-events before unmounting
    // 2. activeMemoryFile stays mounted during fade-out (no mid-exit jump back to overview)
    await page.locator('[data-project-settings-tab="memory"]').click()
    await page.locator('[data-settings-open-memory-file="MEMORY.md"]').click()
    await page.locator('[data-settings-memory-drilldown="MEMORY.md"]').waitFor()
    const closingSnapshot = await page.evaluate(async () => {
      const btn = document.querySelector<HTMLButtonElement>(
        '[data-project-settings-close="true"]',
      )
      btn?.click()
      await new Promise((r) => requestAnimationFrame(r))
      const dialog = document.querySelector<HTMLElement>(
        '[data-project-settings="vela-core"]',
      )
      return dialog
        ? {
            state: dialog.getAttribute('data-state'),
            pe: getComputedStyle(dialog).pointerEvents,
            stillInMemoryDrilldown: Boolean(
              dialog.querySelector(
                '[data-settings-memory-drilldown="MEMORY.md"]',
              ),
            ),
          }
        : null
    })
    if (closingSnapshot) {
      expect(closingSnapshot.state).toBe('closed')
      expect(closingSnapshot.pe).toBe('none')
      expect(closingSnapshot.stillInMemoryDrilldown).toBe(true)
    }
    await waitUntil(
      async () =>
        (await page.locator('[data-project-settings="vela-core"]').count()) ===
        0,
      'Project Settings closed',
    )

    // Rapid Overview close -> reopen must never leave pointer-events: none stuck on tabs
    await page.locator('[data-overview-close="true"]').click()
    await Bun.sleep(30)
    await page.locator('[data-project-overview-toggle="true"]').click()
    await page.locator('[data-overview-tab="threads"]').click()
    await page.locator('[data-overview-body="threads"]').waitFor()

    // Under prefers-reduced-motion: reduce, ProjectSettingsDialog closes immediately with 0s transition
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.locator('[data-project-settings-btn="vela-core"]').click()
    await settingsDialog.waitFor()
    expect(
      await settingsDialog.evaluate(
        (el) => getComputedStyle(el).transitionDuration,
      ),
    ).toBe('0s')
    await page.locator('[data-project-settings-close="true"]').click()
    await waitUntil(
      async () => (await settingsDialog.count()) === 0,
      'Project Settings closed immediately under reduced motion',
    )
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    // 4. Global Memory & Global Routines wired to ProjectRuntime
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Memory' })
      .click()
    await page.locator('[data-memory-page="true"]').waitFor()
    await page.getByText('Code style').first().waitFor()

    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Routines' })
      .click()
    await page.locator('[data-routines-page="true"]').waitFor()
    await page.locator('[data-routines-group="vela-core"]').waitFor()
    await page.getByText('Nightly audit').waitFor()

    // 5. ⌘K Command Palette -> jump to Project v2 + Handoff Main
    await page.keyboard.press(`${modKey}+k`)
    const paletteInput = page.getByRole('combobox', {
      name: 'Command palette search',
    })
    await paletteInput.waitFor()
    await paletteInput.fill('Vela Website')
    await page
      .getByRole('option', { name: /Vela Website/ })
      .first()
      .click()
    await page.locator('[data-project-workspace="vela-website"]').waitFor()

    // 6. Coalesced Notification HUD click event -> jumps straight to vela-core + th-1
    await page.evaluate(() => {
      window.__e3Harness!.emitProjectEvent({
        type: 'navigate_project',
        projectSlug: 'vela-core',
        threadId: 'th-1',
      })
    })
    await page.locator('[data-project-workspace="vela-core"]').waitFor()
    await page.locator('[data-project-thread-drilldown="th-1"]').waitFor()

    // Navigate back to Threads list, close Overview, switch to Home, then jump to (vela-core, th-1) -> MUST reopen Overview + th-1!
    await page.locator('[data-thread-drilldown-back="true"]').click()
    await page.locator('[data-overview-close="true"]').click()
    await waitUntil(
      async () =>
        (await page.locator('[data-project-overview="true"]').count()) === 0,
      'Overview closed on vela-core',
    )
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Home' })
      .click()
    await page.locator('[data-home-project-waiting="vela-core:th-1"]').click()
    await page.locator('[data-project-workspace="vela-core"]').waitFor()
    await page.locator('[data-project-overview="true"]').waitFor()
    await page.locator('[data-project-thread-drilldown="th-1"]').waitFor()

    // Repeat same (vela-core, th-1) jump after closing back to Threads list on same project
    await page.locator('[data-thread-drilldown-back="true"]').click()
    await waitUntil(
      async () =>
        (await page
          .locator('[data-project-thread-drilldown="th-1"]')
          .count()) === 0,
      'back to Threads list before repeat HUD jump',
    )
    await page.evaluate(() => {
      window.__e3Harness!.emitProjectEvent({
        type: 'navigate_project',
        projectSlug: 'vela-core',
        threadId: 'th-1',
      })
    })
    await page.locator('[data-project-thread-drilldown="th-1"]').waitFor()

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)
