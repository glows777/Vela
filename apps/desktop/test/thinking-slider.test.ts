import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { assertSurfaceLayoutInvariants } from '../scripts/verify-layout-invariants.ts'
import {
  computeAnchoredPopoverCaretX,
  computeCollisionFreeStopLayout,
  computeIntrinsicTrackWidth,
  IDEAL_STOP_GAP,
  MIN_TRACK_WIDTH,
  MIN_VISIBLE_GAP,
} from '../src/renderer/ui/intrinsic-popover.ts'
import type { SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelChoice,
  HerdrModelState,
} from '../src/shared/herdr-model.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'
import { makeTerminal as makeBaseTerminal } from './support/fixtures.ts'
import { installHerdrUiBridge } from './support/herdr-ui-bridge.ts'

const ASTRA_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const

const ZH_CLASSIC_SEVEN = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

const TWO_EFFORTS = ['low', 'high'] as const
const FOUR_EFFORTS = ['minimal', 'low', 'medium', 'high'] as const
const FIVE_EFFORTS = ['off', 'low', 'medium', 'high', 'max'] as const

type MeasuredStop = {
  index: number
  text: string
  selected: boolean
  visible: boolean
  left: number
  right: number
  width: number
}

type SliderGeometry = {
  popover: {
    left: number
    right: number
    width: number
    caretX: string
  }
  trigger: {
    left: number
    right: number
    center: number
  } | null
  slider: {
    left: number
    right: number
    width: number
    crowded: boolean
  }
  stops: MeasuredStop[]
}

function makeTerminal(
  address: string,
  title: string,
  createdMs: number,
): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine: null,
    title,
    labels: { 'herdr.space': 'sp-slider', 'vela.gui': '1' },
    engine: 'agy',
    argv: ['agy'],
    cwd: '/fixture/vela',
    pid: 4300,
    status: { state: 'idle', app: 'agy' },
    status_ms: createdMs,
    created_ms: createdMs,
    identity: `id-${address}`,
  })
}

async function measureSlider(
  page: Page,
  dialogSelector: string,
  triggerSelector?: string,
): Promise<SliderGeometry> {
  await page.waitForFunction((sel) => {
    const dialog = document.querySelector<HTMLElement>(sel)
    if (!dialog?.matches(':popover-open')) return false
    const style = getComputedStyle(dialog)
    if (Number.parseFloat(style.opacity) < 0.99) return false
    const anims = dialog.getAnimations()
    return anims.every((a) => a.playState !== 'running')
  }, dialogSelector)

  return page.evaluate(
    ({ sel, trigSel }) => {
      const dialog = document.querySelector<HTMLElement>(sel)
      if (!dialog) throw new Error(`Missing dialog ${sel}`)
      const slider = dialog.querySelector<HTMLElement>('.vela-thinking-slider')
      if (!slider) throw new Error(`Missing slider inside ${sel}`)
      const popRect = dialog.getBoundingClientRect()
      const sliderRect = slider.getBoundingClientRect()
      const trigEl = trigSel
        ? document.querySelector<HTMLElement>(trigSel)
        : null
      const trigRect = trigEl?.getBoundingClientRect()
      const stops = Array.from(
        slider.querySelectorAll<HTMLElement>('[data-stop]'),
      ).map((el) => {
        const rect = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        const visible =
          cs.visibility !== 'hidden' &&
          cs.display !== 'none' &&
          Number.parseFloat(cs.opacity) > 0.5
        return {
          index: Number(el.dataset.stop),
          text: el.textContent?.trim() ?? '',
          selected: el.dataset.selected === 'true',
          visible,
          left: rect.left,
          right: rect.right,
          width: rect.width,
        }
      })
      return {
        popover: {
          left: popRect.left,
          right: popRect.right,
          width: popRect.width,
          caretX: getComputedStyle(dialog)
            .getPropertyValue('--vela-picker-caret-x')
            .trim(),
        },
        trigger: trigRect
          ? {
              left: trigRect.left,
              right: trigRect.right,
              center: trigRect.left + trigRect.width / 2,
            }
          : null,
        slider: {
          left: sliderRect.left,
          right: sliderRect.right,
          width: sliderRect.width,
          crowded: slider.dataset.crowded === 'true',
        },
        stops,
      }
    },
    { sel: dialogSelector, trigSel: triggerSelector },
  )
}

function assertNonOverlappingAndContained(
  geo: SliderGeometry,
  {
    expectAllVisible,
    minGap = 4,
    context,
  }: { expectAllVisible: boolean; minGap?: number; context: string },
) {
  const visibleStops = geo.stops.filter((s) => s.visible)
  if (expectAllVisible) {
    expect(visibleStops.length, `${context}: expected all stops visible`).toBe(
      geo.stops.length,
    )
  } else {
    expect(
      visibleStops.length,
      `${context}: expected at least 1 visible stop`,
    ).toBeGreaterThanOrEqual(1)
    const selected = geo.stops.find((s) => s.selected)
    if (selected) {
      expect(
        selected.visible,
        `${context}: selected stop "${selected.text}" must remain visible`,
      ).toBe(true)
    }
  }

  for (const stop of visibleStops) {
    expect(
      stop.left,
      `${context}: stop "${stop.text}" clips past popover left (${stop.left} < ${geo.popover.left})`,
    ).toBeGreaterThanOrEqual(geo.popover.left - 0.5)
    expect(
      stop.right,
      `${context}: stop "${stop.text}" clips past popover right (${stop.right} > ${geo.popover.right})`,
    ).toBeLessThanOrEqual(geo.popover.right + 0.5)
  }

  for (let i = 0; i < visibleStops.length - 1; i++) {
    const a = visibleStops[i]!
    const b = visibleStops[i + 1]!
    expect(
      a.right + minGap,
      `${context}: "${a.text}" (right=${a.right.toFixed(1)}) collides with "${b.text}" (left=${b.left.toFixed(1)}, gap=${(b.left - a.right).toFixed(1)}px)`,
    ).toBeLessThanOrEqual(b.left)
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

describe('intrinsic-popover pure geometry', () => {
  test('computeIntrinsicTrackWidth guarantees non-overlapping adjacent pairs and edge containment across 2..10 levels', () => {
    const astraWidths = [26, 46, 29, 36, 26, 30, 58]
    const ideal = computeIntrinsicTrackWidth(astraWidths)
    expect(ideal).toBeGreaterThanOrEqual(6 * (15 + 58 + IDEAL_STOP_GAP))
    const layout = computeCollisionFreeStopLayout(astraWidths, ideal, 5)
    expect(layout.crowded).toBe(false)
    expect(layout.visible.every(Boolean)).toBe(true)

    // Short 2-level slider respects comfortable tactile floor.
    expect(computeIntrinsicTrackWidth([20, 22])).toBe(MIN_TRACK_WIDTH)

    // Wide interior stop must never bleed past left or right slider edges.
    const wideInterior = [14, 140, 14, 14]
    const wideIdeal = computeIntrinsicTrackWidth(wideInterior)
    expect(wideIdeal / 3 - 70).toBeGreaterThanOrEqual(0)
    expect(
      computeCollisionFreeStopLayout(wideInterior, wideIdeal, 1).crowded,
    ).toBe(false)

    // 10-level arbitrary effort set also resolves uncrowded at its computed ideal width.
    const tenLevels = [24, 38, 30, 44, 32, 36, 28, 34, 42, 62]
    const tenIdeal = computeIntrinsicTrackWidth(tenLevels)
    expect(computeCollisionFreeStopLayout(tenLevels, tenIdeal, 8).crowded).toBe(
      false,
    )
  })

  test('computeCollisionFreeStopLayout prevents collision in constrained containers and clamps overflowing active stops', () => {
    const astraWidths = [26, 46, 29, 36, 26, 30, 58]
    for (let active = 0; active < astraWidths.length; active++) {
      const layout = computeCollisionFreeStopLayout(astraWidths, 318, active)
      expect(layout.crowded).toBe(true)
      expect(layout.visible[active]).toBe(true)
      // Verify every pair of visible stops strictly satisfies MIN_VISIBLE_GAP.
      const last = astraWidths.length - 1
      const spans = astraWidths
        .map((w, i) => {
          if (!layout.visible[i]) return null
          if (i === 0 || layout.clamp[i] === 'start')
            return { i, left: 0, right: w }
          if (i === last || layout.clamp[i] === 'end') {
            return { i, left: 318 - w, right: 318 }
          }
          const cx = (318 * i) / last
          return { i, left: cx - w / 2, right: cx + w / 2 }
        })
        .filter(
          (s): s is { i: number; left: number; right: number } => s !== null,
        )
      for (let j = 0; j < spans.length - 1; j++) {
        expect(spans[j]!.right + MIN_VISIBLE_GAP).toBeLessThanOrEqual(
          spans[j + 1]!.left + 0.01,
        )
      }
    }
    // Ultra (index 5) collides with Persistent (index 6) at 318px -> Persistent yields.
    expect(computeCollisionFreeStopLayout(astraWidths, 318, 5).visible[6]).toBe(
      false,
    )
    // High (index 2) keeps both Low and Persistent endpoints visible.
    expect(computeCollisionFreeStopLayout(astraWidths, 318, 2).visible).toEqual(
      [true, false, true, false, false, false, true],
    )
    // Unset selection (-1) keeps non-colliding boundary endpoints visible.
    expect(
      computeCollisionFreeStopLayout(astraWidths, 318, -1).visible,
    ).toEqual([true, false, false, false, false, false, true])
    // Oversized interior active label on narrow container clamps cleanly inside bounds.
    const clampedStart = computeCollisionFreeStopLayout(
      [24, 112, 24, 24],
      150,
      1,
    )
    expect(clampedStart.crowded).toBe(true)
    expect(clampedStart.visible[1]).toBe(true)
    expect(clampedStart.clamp[1]).toBe('start')
    const clampedEnd = computeCollisionFreeStopLayout([24, 24, 112, 24], 150, 2)
    expect(clampedEnd.crowded).toBe(true)
    expect(clampedEnd.visible[2]).toBe(true)
    expect(clampedEnd.clamp[2]).toBe('end')
  })

  test('computeAnchoredPopoverCaretX tracks trigger center and clamps inside rounded corners', () => {
    expect(computeAnchoredPopoverCaretX(500, 300, 400)).toBe(200)
    expect(computeAnchoredPopoverCaretX(22, 10, 400)).toBe(18)
    expect(computeAnchoredPopoverCaretX(405, 10, 400)).toBe(382)
    expect(computeAnchoredPopoverCaretX(100, 10, 0)).toBeNull()
  })
})

test('ThinkingSlider quick-popover adapts width to effort labels across 2..7 levels, zh-Hans, inline model popover, and narrow viewports without overlap or clipping', async () => {
  const now = Date.UTC(2026, 11, 31, 9, 0, 0)
  const makeState = (
    terminal: string,
    modelLabel: string,
    efforts: readonly string[],
    currentEffort: string,
  ): HerdrModelState => {
    const choice: HerdrModelChoice = {
      id: `${terminal}-model`,
      label: modelLabel,
      efforts: [...efforts],
      defaultEffort: currentEffort,
    }
    return {
      terminal,
      via: 'agy',
      binding: `bind-${terminal}`,
      capabilities: {
        model: 'live',
        effort: 'live',
        mode: 'unsupported',
      },
      models: [choice],
      efforts: [...efforts],
      defaultEffort: currentEffort,
      modes: [],
      current: {
        model: choice.id,
        effort: currentEffort,
        mode: null,
      },
      persistsDefault: true,
    }
  }

  const terminals: HerdrTerminal[] = [
    makeTerminal('t-astra', 'Astra 7-Level', now - 50_000),
    makeTerminal('t-two', 'Two Level', now - 40_000),
    makeTerminal('t-four', 'Four Level', now - 30_000),
    makeTerminal('t-five', 'Five Level', now - 20_000),
    makeTerminal('t-zh7', 'Classic Seven', now - 10_000),
  ]

  const states: Record<string, HerdrModelState> = {
    't-astra': makeState('t-astra', 'GPT-6.3-Astra', ASTRA_EFFORTS, 'ultra'),
    't-two': makeState('t-two', 'Duo Model', TWO_EFFORTS, 'low'),
    't-four': makeState('t-four', 'Quad Model', FOUR_EFFORTS, 'medium'),
    't-five': makeState('t-five', 'Penta Model', FIVE_EFFORTS, 'medium'),
    't-zh7': makeState('t-zh7', 'Classic 7 Model', ZH_CLASSIC_SEVEN, 'xhigh'),
  }

  const snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-slider-test.sock',
    version: '0.1.23',
    coreName: 'default',
    features: ['automatic_input'],
    herdrAppAvailable: false,
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-slider',
            name: 'slider-suite',
            folder: '/fixture/vela',
            tabs: [
              {
                id: 'tab-1',
                name: 'main',
                terminals: terminals.map((t) => t.address),
              },
            ],
          },
        ],
      },
    },
    terminals,
  }

  const transcripts: Record<string, HerdrTranscriptState> = {}
  for (const term of terminals) {
    transcripts[term.address] = {
      terminal: term.address,
      binding: {
        kind: 'file',
        engine: 'agy',
        sessionId: `sess-${term.address}`,
        source: 'pid',
      },
      messages: [
        {
          id: `m-${term.address}`,
          sessionId: `sess-${term.address}`,
          role: 'assistant',
          text: `Ready on ${term.address}.`,
          createdAt: '2026-12-31T09:00:00.000Z',
        },
      ],
      model: states[term.address]?.current.model ?? undefined,
      hasEarlier: false,
      totalLines: 1,
    }
  }

  const script = await installHerdrUiBridge(
    page,
    { settings: initialSettings, snapshot, transcripts },
    ({ initialStates }: { initialStates: Record<string, HerdrModelState> }) => {
      const handle = window.__velaTestBridge
      if (!handle) return
      const storedLocale = localStorage.getItem('vela:test-locale')
      if (storedLocale === 'zh-Hans' || storedLocale === 'en') {
        handle.setSettings({
          ...handle.getSettings(),
          locale: storedLocale,
          resolvedLocale: storedLocale,
        })
      }
      const modelStates = new Map<string, HerdrModelState>(
        Object.entries(structuredClone(initialStates)),
      )
      handle.patchHerdr({
        getModelControl: async (terminal: string) => {
          const found = modelStates.get(terminal) ?? null
          return found ? structuredClone(found) : null
        },
        applyModelChange: async (
          input: HerdrModelChangeInput,
        ): Promise<HerdrModelChangeResult> => {
          const cur = modelStates.get(input.terminal)
          if (!cur) {
            return { ok: false, code: 'failed', message: 'Missing state' }
          }
          const next = structuredClone(cur)
          if (input.change.kind === 'effort') {
            next.current.effort = input.change.effort
          } else if (input.change.kind === 'model') {
            next.current.model = input.change.model
          } else {
            next.current.mode = input.change.mode
          }
          modelStates.set(input.terminal, next)
          return { ok: true, applied: true, state: structuredClone(next) }
        },
      })
      handle.patchBridge({
        savePreferences: async (patch: Partial<SettingsState>) => {
          const prev = handle.getSettings()
          const nextLocale =
            patch.locale && patch.locale !== 'system'
              ? patch.locale
              : prev.resolvedLocale
          if (patch.locale === 'zh-Hans' || patch.locale === 'en') {
            localStorage.setItem('vela:test-locale', patch.locale)
          }
          const next: SettingsState = {
            ...prev,
            ...patch,
            resolvedLocale: nextLocale,
          }
          handle.setSettings(next)
          return { ...next, homeDir: '/fixture/home' }
        },
      })
    },
    { initialStates: states },
  )

  const uncaughtErrors: string[] = []
  const recordPageError = (err: Error) => {
    uncaughtErrors.push(err.stack ?? err.message)
  }
  page.on('pageerror', recordPageError)

  let primaryError: unknown
  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()

    const selectTerminal = async (
      address: string,
      expectedModel: string,
      modelAria = 'Model',
    ) => {
      const rowBtn = page
        .locator(`[data-herdr-row="${address}"] button`)
        .first()
      await rowBtn.waitFor({ timeout: 10_000 })
      await rowBtn.click()
      await page.waitForFunction(
        ({ label, aria }) =>
          document
            .querySelector(`button[aria-label="${aria}"]`)
            ?.textContent?.trim() === label,
        { label: expectedModel, aria: modelAria },
      )
    }

    const openQuickEffort = async (label = 'Reasoning effort') => {
      const btn = page.getByRole('button', { name: label, exact: true })
      await btn.waitFor()
      await btn.click()
      const dialogSel = `dialog[aria-label="${label}"]`
      await page.locator(dialogSel).waitFor({ state: 'visible' })
      return dialogSel
    }

    const closePopovers = async () => {
      await page.keyboard.press('Escape')
      await page.waitForFunction(
        () => document.querySelectorAll('dialog:popover-open').length === 0,
      )
    }

    // 1. 7-level GPT-6.3-Astra (Low..Ultra..Persistent) in quick popover — primary #1433 regression
    await selectTerminal('t-astra', 'GPT-6.3-Astra')
    const astraDialogSel = await openQuickEffort()
    const astraGeo = await measureSlider(
      page,
      astraDialogSel,
      'button[aria-label="Reasoning effort"]',
    )
    assertNonOverlappingAndContained(astraGeo, {
      expectAllVisible: true,
      minGap: 4,
      context: '7-level Astra quick popover (en)',
    })
    await assertSurfaceLayoutInvariants(page, {
      surface: 'thinking-slider-astra-quick',
      locale: 'en',
      viewport: '1280x800',
    })
    // Clicking Persistent commits cleanly without hitting Ultra
    await page
      .locator(`${astraDialogSel} [data-stop]`, { hasText: /^Persistent$/ })
      .click()
    await page.locator(astraDialogSel).waitFor({ state: 'hidden' })
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Reasoning effort"]')
          ?.textContent?.includes('Persistent') === true,
    )

    // 2. 2-level, 4-level, and 5-level adaptive widths
    await selectTerminal('t-two', 'Duo Model')
    const twoDialogSel = await openQuickEffort()
    const twoGeo = await measureSlider(page, twoDialogSel)
    assertNonOverlappingAndContained(twoGeo, {
      expectAllVisible: true,
      context: '2-level quick popover',
    })
    await closePopovers()

    await selectTerminal('t-four', 'Quad Model')
    const fourDialogSel = await openQuickEffort()
    const fourGeo = await measureSlider(page, fourDialogSel)
    assertNonOverlappingAndContained(fourGeo, {
      expectAllVisible: true,
      context: '4-level quick popover',
    })
    await closePopovers()

    await selectTerminal('t-five', 'Penta Model')
    const fiveDialogSel = await openQuickEffort()
    const fiveGeo = await measureSlider(page, fiveDialogSel)
    assertNonOverlappingAndContained(fiveGeo, {
      expectAllVisible: true,
      context: '5-level quick popover',
    })
    await closePopovers()

    // Adaptive width must actually respond to label content rather than stay fixed
    expect(twoGeo.popover.width).toBeLessThan(fiveGeo.popover.width)
    expect(fiveGeo.popover.width).toBeLessThan(astraGeo.popover.width)

    // 3. Constrained inline Model popover (338px) with 7-level Astra: zero overlap across stops
    await selectTerminal('t-astra', 'GPT-6.3-Astra')
    const modelBtn = page.getByRole('button', { name: 'Model', exact: true })
    await modelBtn.click()
    const modelDialogSel = 'dialog[aria-label="Model"]'
    await page.locator(modelDialogSel).waitFor({ state: 'visible' })
    for (const keyPresses of [0, 1, 2, 3, 4]) {
      if (keyPresses > 0) {
        const range = page.locator(`${modelDialogSel} input[type="range"]`)
        await range.focus()
        await range.press('ArrowLeft')
        await page.waitForTimeout(40)
      }
      const inlineGeo = await measureSlider(page, modelDialogSel)
      assertNonOverlappingAndContained(inlineGeo, {
        expectAllVisible: false,
        context: `7-level inline model popover (step -${keyPresses})`,
      })
    }
    await closePopovers()

    // 4. zh-Hans locale: both 7-level Astra (mixed zh/en) and Classic 7-level localized
    await page.evaluate(async () => {
      await window.vela.savePreferences({ locale: 'zh-Hans' })
      localStorage.setItem('vela:locale', 'zh-Hans')
    })
    await page.reload()
    await page
      .locator('form.vela-composer-anchor')
      .first()
      .waitFor({ timeout: 12_000 })
    await page.waitForFunction(
      () => document.documentElement.lang === 'zh-Hans',
    )

    await selectTerminal('t-astra', 'GPT-6.3-Astra', '模型')
    const zhAstraDialogSel = await openQuickEffort('推理强度')
    const zhAstraGeo = await measureSlider(page, zhAstraDialogSel)
    assertNonOverlappingAndContained(zhAstraGeo, {
      expectAllVisible: true,
      context: '7-level Astra quick popover (zh-Hans)',
    })
    await closePopovers()

    await selectTerminal('t-zh7', 'Classic 7 Model', '模型')
    const zhClassicDialogSel = await openQuickEffort('推理强度')
    const zhClassicGeo = await measureSlider(page, zhClassicDialogSel)
    assertNonOverlappingAndContained(zhClassicGeo, {
      expectAllVisible: true,
      context: '7-level classic quick popover (zh-Hans)',
    })
    await assertSurfaceLayoutInvariants(page, {
      surface: 'thinking-slider-classic-quick',
      locale: 'zh-Hans',
      viewport: '1280x800',
    })
    await closePopovers()

    // 5. Narrow viewport (360px): quick popover clamps within viewport with zero overlap
    await page.evaluate(async () => {
      await window.vela.savePreferences({ locale: 'en' })
      localStorage.setItem('vela:locale', 'en')
    })
    await page.setViewportSize({ width: 360, height: 800 })
    await page.reload()
    await page
      .locator('form.vela-composer-anchor')
      .first()
      .waitFor({ timeout: 12_000 })
    await page.waitForFunction(() => document.documentElement.lang === 'en')
    // Ensure Astra 7-Level is active in narrow viewport (collapse sidebar after selecting)
    const expandBtn = page.getByRole('button', { name: 'Show sidebar' })
    if (await expandBtn.isVisible()) {
      await expandBtn.click()
    }
    const narrowAgents = page
      .getByLabel('Sidebar')
      .getByRole('region', { name: 'Agents' })
    await narrowAgents.getByRole('button', { name: /Astra 7-Level/ }).click()
    const collapseBtn = page.getByRole('button', { name: 'Hide sidebar' })
    if (await collapseBtn.isVisible()) {
      await collapseBtn.click()
    }
    await page.waitForFunction(
      () =>
        document
          .querySelector('button[aria-label="Model"]')
          ?.textContent?.trim() === 'GPT-6.3-Astra',
    )
    const narrowEffortBtn = page.getByRole('button', {
      name: 'Reasoning effort',
      exact: true,
    })
    await narrowEffortBtn.waitFor()
    await narrowEffortBtn.click()
    const narrowDialogSel = 'dialog[aria-label="Reasoning effort"]'
    await page.locator(narrowDialogSel).waitFor({ state: 'visible' })
    const narrowGeo = await measureSlider(
      page,
      narrowDialogSel,
      'button[aria-label="Reasoning effort"]',
    )
    expect(narrowGeo.popover.left).toBeGreaterThanOrEqual(9)
    expect(narrowGeo.popover.right).toBeLessThanOrEqual(351)
    assertNonOverlappingAndContained(narrowGeo, {
      expectAllVisible: false,
      context: '7-level Astra narrow viewport (360px)',
    })
    await assertSurfaceLayoutInvariants(page, {
      surface: 'thinking-slider-astra-narrow',
      locale: 'en',
      viewport: '360x800',
    })
    if (narrowGeo.trigger) {
      const parsedCaret = Number.parseFloat(narrowGeo.popover.caretX)
      expect(Number.isFinite(parsedCaret)).toBe(true)
      expect(parsedCaret).toBeGreaterThanOrEqual(14)
      expect(parsedCaret).toBeLessThanOrEqual(narrowGeo.popover.width - 14)
      const expectedRaw = narrowGeo.trigger.center - narrowGeo.popover.left
      const expectedClamped = Math.max(
        18,
        Math.min(narrowGeo.popover.width - 18, expectedRaw),
      )
      expect(Math.abs(parsedCaret - expectedClamped)).toBeLessThanOrEqual(2)
    }

    expect(uncaughtErrors).toEqual([])
  } catch (error) {
    primaryError = error
  }
  page.off('pageerror', recordPageError)
  const cleanupErrors: string[] = []
  for (const [label, step] of [
    [
      'clear test locale',
      () => page.evaluate(() => localStorage.removeItem('vela:test-locale')),
    ],
    [
      'restore viewport',
      () => page.setViewportSize({ width: 1280, height: 800 }),
    ],
    ['dispose bridge', () => script.dispose()],
  ] as const) {
    try {
      await step()
    } catch (error) {
      cleanupErrors.push(`${label}: ${String(error)}`)
    }
  }
  if (cleanupErrors.length > 0) {
    const cleanupError = new Error(
      `ThinkingSlider test cleanup failed: ${cleanupErrors.join('; ')}`,
    )
    if (primaryError !== undefined) {
      throw new AggregateError(
        [primaryError, cleanupError],
        'ThinkingSlider test failed with cleanup errors',
      )
    }
    throw cleanupError
  }
  if (primaryError !== undefined) throw primaryError
}, 90_000)
