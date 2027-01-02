/**
 * Generic bilingual (`en` + `zh-Hans`) and multi-viewport layout-invariant
 * live DOM collector and surface sweeper for Vela Desktop.
 *
 * Delegates pure geometry evaluation to `./surfaces/layout-invariant-rules.ts`.
 */

import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import {
  type ClippedControlCandidate,
  type ContainerGeometrySnapshot,
  evaluateLayoutInvariants,
  type InlinePillAlignmentSnapshot,
  type LayoutAuditContext,
  type LayoutInvariantEvaluation,
  type LayoutInvariantOptions,
  type NarrowModalDescriptionSnapshot,
  type RectBox,
  type SiblingLabelGroupSnapshot,
  type SurfaceLayoutSnapshot,
} from './surfaces/layout-invariant-rules.ts'

export {
  checkContainerOverflowAndClipping,
  checkInlinePillMidlineAlignment,
  checkNarrowModalDescriptionFloor,
  checkSiblingLabelOverlaps,
  evaluateLayoutInvariants,
  type LayoutAuditContext,
  type RectBox,
  type SurfaceLayoutSnapshot,
} from './surfaces/layout-invariant-rules.ts'

/**
 * Captures live Chromium/Electron DOM geometry for all four layout-invariant rules
 * across visible sliders, segmented controls, chips, modals, popovers, adaptive rows,
 * and inline thread pills.
 */
export async function collectSurfaceLayoutSnapshot(
  page: Page,
  scopeSelector?: string,
): Promise<SurfaceLayoutSnapshot> {
  return page.evaluate((scope) => {
    const root: ParentNode = scope
      ? (document.querySelector<HTMLElement>(scope) ?? document)
      : document

    const toBox = (rect: DOMRect): RectBox => ({
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    })

    const isVisible = (el: HTMLElement): boolean => {
      const cs = getComputedStyle(el)
      if (
        cs.display === 'none' ||
        cs.visibility === 'hidden' ||
        Number.parseFloat(cs.opacity) < 0.5
      ) {
        return false
      }
      const r = el.getBoundingClientRect()
      return r.width > 1 && r.height > 1
    }

    const labelOf = (el: HTMLElement): string =>
      (
        el.getAttribute('aria-label') ||
        el.textContent?.trim() ||
        el.tagName.toLowerCase()
      )
        .replace(/\s+/g, ' ')
        .slice(0, 64)

    const siblingGroups: SiblingLabelGroupSnapshot[] = []

    for (const slider of root.querySelectorAll<HTMLElement>(
      '.vela-thinking-slider',
    )) {
      if (!isVisible(slider)) continue
      const items = Array.from(
        slider.querySelectorAll<HTMLElement>('[data-stop]'),
      )
        .filter(isVisible)
        .map((el) => ({
          label: labelOf(el),
          rect: toBox(el.getBoundingClientRect()),
        }))
      if (items.length >= 2) {
        siblingGroups.push({
          groupLabel: `ThinkingSlider(${items.length} visible stops)`,
          items,
          minGapPx: 4,
        })
      }
    }

    for (const radioGroup of root.querySelectorAll<HTMLElement>(
      '[role="radiogroup"]',
    )) {
      if (!isVisible(radioGroup)) continue
      const items = Array.from(
        radioGroup.querySelectorAll<HTMLElement>(':scope > label'),
      )
        .filter(isVisible)
        .map((el) => ({
          label: labelOf(el),
          rect: toBox(el.getBoundingClientRect()),
        }))
      if (items.length >= 2) {
        siblingGroups.push({
          groupLabel: `Segmented(${radioGroup.getAttribute('aria-label') || 'radiogroup'})`,
          items,
        })
      }
    }

    for (const chipBar of root.querySelectorAll<HTMLElement>(
      '[data-proposal-settled-compact="true"], [data-adaptive-row-actions]',
    )) {
      if (!isVisible(chipBar)) continue
      const items = Array.from(
        chipBar.querySelectorAll<HTMLElement>('button, [data-proposal-open]'),
      )
        .filter(isVisible)
        .map((el) => ({
          label: labelOf(el),
          rect: toBox(el.getBoundingClientRect()),
        }))
      if (items.length >= 2) {
        siblingGroups.push({
          groupLabel: `ActionGroup(${chipBar.dataset.adaptiveRowActions !== undefined ? 'adaptive-actions' : 'settled-chips'})`,
          items,
        })
      }
    }

    const containers: ContainerGeometrySnapshot[] = []
    const narrowModalDescriptions: NarrowModalDescriptionSnapshot[] = []

    const containerNodes = new Set<HTMLElement>()
    for (const el of root.querySelectorAll<HTMLElement>(
      '[role="dialog"]:not([data-state="closed"]), dialog:popover-open, [data-adaptive-row]',
    )) {
      containerNodes.add(el)
    }

    for (const el of containerNodes) {
      if (!isVisible(el)) continue
      const cs = getComputedStyle(el)
      if (Number.parseFloat(cs.opacity) < 0.98) continue
      const rect = el.getBoundingClientRect()
      if (rect.width < 10 || rect.height < 10) continue

      const allowsHorizontalScroll = Boolean(
        el.querySelector('pre, .vela-table, .xterm'),
      )

      const isDialogOrPopover = el.matches(
        '[role="dialog"], dialog:popover-open',
      )
      const controls: ClippedControlCandidate[] = []
      for (const ctrl of el.querySelectorAll<HTMLElement>(
        'button, input:not([type="hidden"]):not([type="radio"]):not([type="range"]), select, [role="switch"], [data-stop]',
      )) {
        if (!isVisible(ctrl)) continue
        const nearestLayer = ctrl.closest<HTMLElement>(
          'dialog:popover-open, [role="dialog"]:not([data-state="closed"])',
        )
        if (isDialogOrPopover) {
          if (nearestLayer && nearestLayer !== el) continue
        } else if (
          nearestLayer &&
          nearestLayer !== el &&
          el.contains(nearestLayer)
        ) {
          continue
        }
        const ctrlRect = ctrl.getBoundingClientRect()
        let ancestor = ctrl.parentElement
        let inScrollX = false
        let inVerticalScroll = false
        let scrolledOffVertical = false
        while (ancestor && ancestor !== el) {
          const acs = getComputedStyle(ancestor)
          if (acs.overflowX === 'auto' || acs.overflowX === 'scroll') {
            inScrollX = true
            break
          }
          if (
            (acs.overflowY === 'auto' || acs.overflowY === 'scroll') &&
            ancestor.scrollHeight > ancestor.clientHeight + 2
          ) {
            inVerticalScroll = true
            const aRect = ancestor.getBoundingClientRect()
            if (
              ctrlRect.bottom <= aRect.top + 1 ||
              ctrlRect.top >= aRect.bottom - 1
            ) {
              scrolledOffVertical = true
              break
            }
          }
          ancestor = ancestor.parentElement
        }
        if (inScrollX || scrolledOffVertical) continue
        controls.push({
          label: labelOf(ctrl),
          rect: toBox(ctrlRect),
          ...(inVerticalScroll ? { inVerticalScroll: true } : {}),
        })
      }

      let adaptiveRow: ContainerGeometrySnapshot['adaptiveRow']
      if (el.hasAttribute('data-adaptive-row')) {
        const main = el.querySelector<HTMLElement>(
          ':scope > [data-adaptive-row-main]',
        )
        const actions = el.querySelector<HTMLElement>(
          ':scope > [data-adaptive-row-actions]',
        )
        if (main && actions && isVisible(main) && isVisible(actions)) {
          adaptiveRow = {
            mainRect: toBox(main.getBoundingClientRect()),
            actionsRect: toBox(actions.getBoundingClientRect()),
          }
        }
      }

      containers.push({
        label:
          el.getAttribute('aria-label') ||
          (el.hasAttribute('data-update-dialog')
            ? 'dialog[data-update-dialog]'
            : el.hasAttribute('data-adaptive-row')
              ? 'adaptive-row'
              : el.tagName.toLowerCase()),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        rect: toBox(rect),
        allowsHorizontalScroll,
        controls,
        adaptiveRow,
      })

      const isDialog =
        el.getAttribute('role') === 'dialog' && !el.matches(':popover-open')
      if (isDialog && rect.width >= 340 && rect.width <= 560) {
        const modalLabel =
          el.getAttribute('aria-label') ||
          (el.hasAttribute('data-update-dialog')
            ? 'Desktop updates dialog'
            : 'Dialog')
        const bodyDescNodes = el.querySelectorAll<HTMLElement>(
          '[data-adaptive-row-main] [role="status"], [data-adaptive-row-main] p, [role="status"]',
        )
        const headerDescNodes = el.querySelectorAll<HTMLElement>('header p')
        const seen = new Set<HTMLElement>()
        const recordDesc = (desc: HTMLElement, requireWrapped: boolean) => {
          if (seen.has(desc) || !isVisible(desc)) return
          seen.add(desc)
          const text = desc.textContent?.trim() ?? ''
          if (!text) return
          const dRect = desc.getBoundingClientRect()
          if (requireWrapped) {
            const dCs = getComputedStyle(desc)
            const lh =
              Number.parseFloat(dCs.lineHeight) ||
              (Number.parseFloat(dCs.fontSize) || 13) * 1.45
            if (dRect.height <= lh * 1.5) return
          }
          narrowModalDescriptions.push({
            modalLabel,
            modalWidth: rect.width,
            descriptionLabel: text.slice(0, 48),
            descriptionWidth: dRect.width,
          })
        }
        for (const desc of bodyDescNodes) recordDesc(desc, false)
        for (const desc of headerDescNodes) recordDesc(desc, true)
      }
    }

    const inlinePills: InlinePillAlignmentSnapshot[] = []
    for (const pill of root.querySelectorAll<HTMLElement>(
      '[data-project-thread-pill]',
    )) {
      if (!isVisible(pill)) continue
      const block = pill.closest<HTMLElement>('li, p')
      if (!block) continue
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
      let seenPill = false
      let beforeNode: Text | null = null
      let afterNode: Text | null = null
      let node = walker.nextNode()
      while (node) {
        if (pill.contains(node)) {
          seenPill = true
        } else if (node.textContent && /\S/.test(node.textContent)) {
          if (!seenPill) beforeNode = node as Text
          else if (!afterNode) afterNode = node as Text
        }
        node = walker.nextNode()
      }

      const measureEdgeText = (
        textNode: Text | null,
        side: 'before' | 'after',
      ): RectBox | null => {
        if (!textNode?.textContent) return null
        const raw = textNode.textContent
        const range = document.createRange()
        if (side === 'before') {
          let end = raw.length
          while (end > 0 && /\s/.test(raw[end - 1]!)) end--
          if (end === 0) return null
          range.setStart(textNode, end - 1)
          range.setEnd(textNode, end)
        } else {
          let start = 0
          while (start < raw.length && /\s/.test(raw[start]!)) start++
          if (start >= raw.length) return null
          range.setStart(textNode, start)
          range.setEnd(textNode, start + 1)
        }
        const r = range.getBoundingClientRect()
        return r.width > 0 && r.height > 0 ? toBox(r) : null
      }

      inlinePills.push({
        pillLabel: labelOf(pill),
        pillRect: toBox(pill.getBoundingClientRect()),
        beforeRect: measureEdgeText(beforeNode, 'before'),
        afterRect: measureEdgeText(afterNode, 'after'),
      })
    }

    return {
      siblingGroups,
      containers,
      narrowModalDescriptions,
      inlinePills,
    }
  }, scopeSelector)
}

/**
 * Collects live DOM geometry on `page`, evaluates all four layout invariants,
 * and throws a descriptive assertion error if any violation is detected.
 */
export async function assertSurfaceLayoutInvariants(
  page: Page,
  ctx: LayoutAuditContext,
  opts?: LayoutInvariantOptions & { scopeSelector?: string },
): Promise<{
  snapshot: SurfaceLayoutSnapshot
  evaluation: LayoutInvariantEvaluation
}> {
  const snapshot = await collectSurfaceLayoutSnapshot(page, opts?.scopeSelector)
  const evaluation = evaluateLayoutInvariants(snapshot, ctx, opts)
  assert.equal(
    evaluation.violations.length,
    0,
    `Layout invariant violations on ${ctx.surface} [${ctx.locale}, ${ctx.viewport}]:\n${evaluation.violations.map((v) => `  - (${v.rule}) ${v.detail}`).join('\n')}`,
  )
  return { snapshot, evaluation }
}

async function waitForLayoutSettle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

export type BilingualSweepReport = {
  locales: readonly ('en' | 'zh-Hans')[]
  viewports: readonly string[]
  surfacesAudited: number
  checkedGroups: number
  checkedContainers: number
  checkedNarrowModals: number
  checkedInlinePills: number
  violations: number
}

/**
 * Sweeps rendered Vela Desktop surfaces across `en` and `zh-Hans` and both default
 * (`1280x820`) and narrow (`840x720`) viewports, enforcing all four layout invariants
 * on Settings (`Appearance`, `About & Data`), the narrow `Desktop updates` modal (`480px`),
 * and the `Project Settings › General` `ThinkingSlider` popover.
 */
export async function sweepBilingualSurfaceInvariants(
  page: Page,
  { projectSlug }: { projectSlug: string },
): Promise<BilingualSweepReport> {
  const originalSize = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }))
  const locales = ['en', 'zh-Hans'] as const
  const viewports = [
    { name: 'default', width: 1280, height: 820 },
    { name: 'narrow', width: 840, height: 720 },
  ] as const

  let surfacesAudited = 0
  let checkedGroups = 0
  let checkedContainers = 0
  let checkedNarrowModals = 0
  let checkedInlinePills = 0

  const record = (evaluation: LayoutInvariantEvaluation) => {
    surfacesAudited++
    checkedGroups += evaluation.counts.siblingGroups
    checkedContainers += evaluation.counts.containers
    checkedNarrowModals += evaluation.counts.narrowModalDescriptions
    checkedInlinePills += evaluation.counts.inlinePills
  }

  try {
    for (const locale of locales) {
      await page.evaluate(
        (value) => window.vela.savePreferences({ locale: value }),
        locale,
      )
      await page.waitForFunction(
        (value) => document.documentElement.lang === value,
        locale,
      )

      const settingsBtnName = locale === 'zh-Hans' ? '设置' : 'Settings'

      for (const vp of viewports) {
        await page.setViewportSize({ width: vp.width, height: vp.height })
        await waitForLayoutSettle(page)

        // 1. Settings › Appearance (`MacSegmented` theme switcher non-overlap)
        await page
          .locator('.vela-sidebar-panel')
          .getByRole('button', { name: settingsBtnName, exact: true })
          .click()
        await page.locator('[data-settings-tab="appearance"]').click()
        await page.locator('[role="radiogroup"]').first().waitFor()
        await waitForLayoutSettle(page)
        record(
          (
            await assertSurfaceLayoutInvariants(page, {
              surface: 'settings-appearance',
              locale,
              viewport: vp.name,
            })
          ).evaluation,
        )

        // 2. Settings › About & Data (`#row-updates` container-adaptive row)
        await page.locator('[data-settings-tab="about"]').click()
        await page.locator('#row-updates').waitFor()
        await waitForLayoutSettle(page)
        record(
          (
            await assertSurfaceLayoutInvariants(page, {
              surface: 'settings-about',
              locale,
              viewport: vp.name,
            })
          ).evaluation,
        )

        // 2b. Settings › Integrations (Safety Guards & Read-Only Diagnostics)
        await page.locator('[data-settings-tab="integrations"]').click()
        const safetyGuardsCard = page.locator('#row-safety-guards')
        const diagnosticsCard = page.locator('#row-harness-diagnostics')
        await safetyGuardsCard.waitFor()
        await diagnosticsCard.waitFor()
        const safetyToggle = safetyGuardsCard
          .locator('button[aria-expanded]')
          .first()
        if ((await safetyToggle.getAttribute('aria-expanded')) !== 'true') {
          await safetyToggle.click()
        }
        const customToggle = safetyGuardsCard.locator(
          '[data-safety-guard-custom-toggle="true"]',
        )
        await customToggle.waitFor()
        if ((await customToggle.getAttribute('aria-expanded')) !== 'true') {
          await customToggle.click()
        }
        await safetyGuardsCard
          .locator('[data-trust-repo-input="true"]')
          .waitFor()
        const diagToggle = diagnosticsCard.locator('[data-diag-toggle="true"]')
        if ((await diagToggle.getAttribute('aria-expanded')) !== 'true') {
          await diagToggle.click()
        }
        await diagnosticsCard
          .locator('[data-diag-skill-dir="shared"]')
          .waitFor()
        await waitForLayoutSettle(page)
        const integrationsOverflow = await page
          .locator('[data-settings-integrations="true"]')
          .evaluate((el) => el.scrollWidth - el.clientWidth)
        assert(
          integrationsOverflow <= 1,
          `Unexpected Settings › Integrations horizontal overflow (${integrationsOverflow}px) [${locale}, ${vp.name}]`,
        )
        record(
          (
            await assertSurfaceLayoutInvariants(page, {
              surface: 'settings-integrations',
              locale,
              viewport: vp.name,
            })
          ).evaluation,
        )

        // 3. Narrow Desktop updates modal (480px: >= 300px description floor + stacked adaptive row)
        await page.evaluate(() => void window.vela.update('show'))
        const updateDialog = page.locator('[data-update-dialog]')
        await updateDialog.waitFor()
        await page.waitForFunction(() => {
          const el = document.querySelector<HTMLElement>('[data-update-dialog]')
          if (!el) return false
          const rect = el.getBoundingClientRect()
          if (Math.round(rect.width) < 440) return false
          return el.getAnimations().every((a) => a.playState !== 'running')
        })
        const dialogAudit = await assertSurfaceLayoutInvariants(page, {
          surface: 'update-dialog',
          locale,
          viewport: vp.name,
        })
        assert(
          dialogAudit.evaluation.counts.narrowModalDescriptions >= 1,
          `Expected narrow modal description audit inside update dialog [${locale}, ${vp.name}]`,
        )
        record(dialogAudit.evaluation)
        await page.keyboard.press('Escape')
        await updateDialog.waitFor({ state: 'hidden' })
      }

      // 4. Project Settings › General -> ThinkingSlider popover (zero stop overlap & clipping)
      await page.setViewportSize({ width: 1280, height: 820 })
      await waitForLayoutSettle(page)
      await page.locator(`[data-sidebar-project="${projectSlug}"]`).click()
      await page.locator('[data-project-settings-btn]').first().click()
      const settingsDialog = page.locator('[data-project-settings]')
      await settingsDialog.waitFor()
      const modelTrigger = settingsDialog.locator(
        '[data-settings-model-trigger="coordinator"]',
      )
      await modelTrigger.waitFor()
      await modelTrigger.click()
      const modelPopover = page.locator(
        '[data-settings-model-popover="coordinator"]',
      )
      await modelPopover.waitFor()
      await page.waitForFunction(() => {
        const pop = document.querySelector<HTMLElement>(
          '[data-settings-model-popover="coordinator"]',
        )
        if (!pop?.matches(':popover-open')) return false
        if (Number.parseFloat(getComputedStyle(pop).opacity) < 0.99) {
          return false
        }
        return pop.getAnimations().every((a) => a.playState !== 'running')
      })
      const sliderAudit = await assertSurfaceLayoutInvariants(page, {
        surface: 'project-settings-thinking-slider',
        locale,
        viewport: 'default',
      })
      assert(
        sliderAudit.evaluation.counts.siblingGroups >= 1,
        `Expected ThinkingSlider sibling stop group audit [${locale}]`,
      )
      record(sliderAudit.evaluation)
      await page.keyboard.press('Escape')
      await page.waitForFunction(
        () =>
          !document
            .querySelector('[data-settings-model-popover="coordinator"]')
            ?.matches(':popover-open'),
      )
      if (await settingsDialog.isVisible()) {
        await page.keyboard.press('Escape')
        await settingsDialog.waitFor({ state: 'hidden' })
      }
    }
  } finally {
    await page
      .evaluate(() => window.vela.savePreferences({ locale: 'en' }))
      .catch(() => {})
    await page
      .waitForFunction(() => document.documentElement.lang === 'en')
      .catch(() => {})
    await page
      .setViewportSize({
        width: Math.max(800, originalSize.width),
        height: Math.max(600, originalSize.height),
      })
      .catch(() => {})
  }

  return {
    locales,
    viewports: viewports.map((v) => v.name),
    surfacesAudited,
    checkedGroups,
    checkedContainers,
    checkedNarrowModals,
    checkedInlinePills,
    violations: 0,
  }
}
