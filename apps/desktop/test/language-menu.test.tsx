import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nProvider } from '../src/renderer/i18n.tsx'
import { LanguageGlobe } from '../src/renderer/ui/language-globe.tsx'
import { buildLanguageOptions } from '../src/renderer/ui/language-reel.tsx'
import { ScenicBackdrop } from '../src/renderer/ui/scenic-backdrop.tsx'
import { getScenicScene } from '../src/renderer/ui/scenic-scenes.tsx'
import { TurningText } from '../src/renderer/ui/turning-text.tsx'
import type {
  DesktopBridge,
  Event,
  SettingsState,
} from '../src/shared/bridge.ts'
import {
  createTranslator,
  LOCALE_COVERAGE,
  type LocaleCoverageSnapshot,
  type SupportedLocale,
} from '../src/shared/i18n/index.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

describe('LanguageGlobe 3D meridian projection math', () => {
  test('renders circle, equator, and four projected meridians with front/back opacity contrast', () => {
    const html = renderToStaticMarkup(
      createElement(LanguageGlobe, { spinKey: 0, size: 16 }),
    )
    expect(html).toContain('data-language-globe="true"')
    expect(html).toContain('<circle cx="12" cy="12" r="9"')
    expect(html).toContain('M3 12h18')

    // Extract the 4 meridian <path> elements after the equator path.
    const meridianPaths = [
      ...html.matchAll(/<path d="(M12 3A[^"]+)" opacity="([^"]+)"\/?>/g),
    ]
    expect(meridianPaths.length).toBe(4)
    // Meridians at +25 and -25 face front (opacity 1) with opposite sweep flags (1 vs 0).
    expect(meridianPaths[0]?.[1]).toContain('0 0 1 12 21')
    expect(meridianPaths[0]?.[2]).toBe('1')
    expect(meridianPaths[1]?.[1]).toContain('0 0 0 12 21')
    expect(meridianPaths[1]?.[2]).toBe('1')
    // Meridians at 155 and 205 sit on the far hemisphere (opacity 0.28).
    expect(meridianPaths[2]?.[2]).toBe('0.28')
    expect(meridianPaths[3]?.[2]).toBe('0.28')
  })

  test('rotates meridians mathematically across offsetDeg with safe rx floor at 0 degrees', () => {
    // Rotating by -25 puts the +25 meridian cleanly at 0 deg (sin=0 -> rx clamped to 0.010).
    const zeroHtml = renderToStaticMarkup(
      createElement(LanguageGlobe, { spinKey: 0, offsetDeg: -25 }),
    )
    expect(zeroHtml).toContain('M12 3A0.010 9 0 0 0 12 21')

    // Rotating by 180 degrees flips front meridians to back (0.28) and back meridians to front (1).
    const flippedHtml = renderToStaticMarkup(
      createElement(LanguageGlobe, { spinKey: 0, offsetDeg: 180 }),
    )
    const flippedMeridians = [
      ...flippedHtml.matchAll(/<path d="(M12 3A[^"]+)" opacity="([^"]+)"\/?>/g),
    ]
    expect(flippedMeridians.map((match) => match[2])).toEqual([
      '0.28',
      '0.28',
      '1',
      '1',
    ])
  })
})

describe('ScenicBackdrop registry & TurningText idle purity', () => {
  test('registers colorful multi-layer scenes for zh-Hans and en with safe lookup', () => {
    expect(getScenicScene('zh-Hans')?.id).toBe('zh-Hans')
    expect(getScenicScene('en')?.id).toBe('en')
    expect(getScenicScene(null)).toBeUndefined()
    expect(getScenicScene(undefined)).toBeUndefined()

    const idleHtml = renderToStaticMarkup(createElement(ScenicBackdrop))
    expect(idleHtml).toContain('data-scenic-visible="false"')
    expect(idleHtml).toContain('data-scenic-mode="idle"')

    const zhHtml = renderToStaticMarkup(
      createElement(ScenicBackdrop, {
        triggeredLocale: 'zh-Hans',
        triggerKey: 1,
      }),
    )
    expect(zhHtml).toContain('data-scenic-visible="true"')
    expect(zhHtml).toContain('data-scenic-mode="commit"')
    expect(zhHtml).toContain('data-scenic-scene="zh-Hans"')
    expect(zhHtml).toContain('<feDropShadow')
    expect(zhHtml).toContain('vela-scenic-layer-cross')
    expect(zhHtml).toContain('vela-scenic-layer-petals')

    const enHtml = renderToStaticMarkup(
      createElement(ScenicBackdrop, {
        triggeredLocale: 'en',
        triggerKey: 2,
      }),
    )
    expect(enHtml).toContain('data-scenic-visible="true"')
    expect(enHtml).toContain('data-scenic-mode="commit"')
    expect(enHtml).toContain('data-scenic-scene="en"')
    expect(enHtml).toContain('<feDropShadow')
    expect(enHtml).toContain('vela-scenic-layer-cross-rev')
    expect(enHtml).toContain('vela-scenic-layer-birds')
  })

  test('TurningText renders plain text on initial mount with zero per-char DOM spans', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', preference: 'en' },
        createElement(TurningText, { text: 'Settings', delayMs: 40 }),
      ),
    )
    expect(html).toBe('<span>Settings</span>')
    expect(html).not.toContain('vela-turning-letters')
    expect(html).not.toContain('vela-turning-sr')
  })

  test('buildLanguageOptions preserves quiet mode at 100% and appends percentage below 100%', () => {
    const tEn = createTranslator('en')
    const complete = buildLanguageOptions(tEn, LOCALE_COVERAGE)
    expect(complete.map((opt) => opt.label)).toEqual([
      'System',
      'English',
      '简体中文',
    ])

    const partial: Record<SupportedLocale, LocaleCoverageSnapshot> = {
      ...LOCALE_COVERAGE,
      'zh-Hans': {
        ...LOCALE_COVERAGE['zh-Hans'],
        percent: 72,
      },
    }
    const inProgress = buildLanguageOptions(tEn, partial)
    expect(inProgress.map((opt) => opt.label)).toEqual([
      'System',
      'English',
      '简体中文 · 72%',
    ])
  })
})

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

async function installLanguageTestBridge(targetPage: Page) {
  return targetPage.addInitScript((baseSettings: SettingsState) => {
    const settings: SettingsState = {
      ...baseSettings,
      locale: 'en',
      resolvedLocale: 'en',
      theme: 'light',
      themePreset: 'mono',
    }
    const listeners = new Set<(event: Event) => void>()
    const emit = (event: Event) => {
      for (const listener of listeners) listener(event)
    }

    const bridge: Partial<DesktopBridge> = {
      settings: async () => ({ ...settings }),
      channels: async () => [{ name: 'local', description: 'Local' }],
      connection: async () => ({ connected: true }),
      legacyProjects: async () => [
        {
          id: 'proj-local',
          channel: 'local',
          name: 'Vela',
          cwd: '/fixture/vela',
          hubSessionId: 'hub-local',
          checks: { folderExists: true, hasGit: true, hasAgentsMd: true },
        },
      ],
      sessions: async () => [],
      messages: async () => ({ messages: [] }),
      listApprovals: async () => [],
      listDrivers: async () => [{ id: 'vela', available: true }],
      driverModels: async () => ({
        models: [{ id: 'test-provider/original', name: 'Original' }],
        thinkingLevels: ['off', 'low', 'medium', 'high'],
      }),
      listEnvironments: async () => [],
      onEvent: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      savePreferences: async (patch) => {
        Object.assign(settings, patch)
        if (patch.locale !== undefined) {
          settings.locale = patch.locale
          settings.resolvedLocale =
            patch.locale === 'system' ? 'en' : patch.locale
          emit({
            type: 'locale_changed',
            locale: settings.locale,
            resolvedLocale: settings.resolvedLocale,
          })
        }
        return { ...settings }
      },
      restoreUpdate: async () => null,
      terminal: async () => ({ installed: false, running: false }),
      getTerminalProfile: async () => ({
        configuredApp: 'auto',
        appearanceMode: 'system',
        detectedDefaultApp: {
          id: 'terminal',
          name: 'Terminal',
          installed: true,
        },
        resolvedApp: { id: 'terminal', name: 'Terminal', installed: true },
        resolutionSource: 'default',
        installedApps: [{ id: 'terminal', name: 'Terminal', installed: true }],
        profile: {
          sourceAppId: 'terminal',
          sourceAppName: 'Terminal',
          configPaths: [],
          fontFamilies: ['Geist Mono'],
          colorSchemeName: 'Vela',
          fontSize: 13,
          lineHeight: 1.25,
          cursorStyle: 'bar',
          cursorBlink: false,
          scrollback: 5000,
          optionAsMeta: 'left',
          theme: {
            light: {
              background: '#ffffff',
              foreground: '#122f30',
              cursor: '#122f30',
              selectionBackground: '#d6efe0',
            },
            dark: {
              background: '#101716',
              foreground: '#f2f1eb',
              cursor: '#f2f1eb',
              selectionBackground: '#1c312b',
            },
          },
        },
      }),
      getTerminalBundledFonts: async () => [],
      databaseSize: async () => ({
        path: '/fixture/vela.db',
        bytes: 1024,
        includesWal: true,
        exists: true,
      }),
    }

    Object.defineProperty(window, 'vela', {
      configurable: true,
      writable: true,
      value: { ...(window.vela ?? {}), ...bridge },
    })
  }, initialSettings)
}

describe('LanguageReel, TurningText, and ScenicBackdrop live renderer behavior', () => {
  test('ThemePopover LanguageReel keyboard, Escape stacking, scenic backdrop lifecycle, TurningText, and Settings sync', async () => {
    const init = await installLanguageTestBridge(page)
    try {
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await openRenderer()

      // Initial mount has zero TurningText transition DOM spans.
      expect(await page.locator('[data-turning="true"]').count()).toBe(0)

      // Open sidebar footer Appearance Quick Menu.
      const appearanceTrigger = page.getByLabel('Sidebar').getByRole('button', {
        name: 'Appearance',
        exact: true,
      })
      await appearanceTrigger.click()
      const popover = page.getByRole('dialog', { name: 'Appearance switcher' })
      await popover.waitFor()

      // Compact Quick Menu omits preset swatches, Text size, HC, and dead scenicStage gap.
      const popBox = await popover.boundingBox()
      expect(popBox).not.toBeNull()
      expect(popBox!.height).toBeGreaterThanOrEqual(165)
      expect(popBox!.height).toBeLessThanOrEqual(204)
      expect(await popover.getByRole('button', { name: 'Mono' }).count()).toBe(
        0,
      )
      expect(
        await popover.getByRole('group', { name: 'Theme presets' }).count(),
      ).toBe(0)
      expect(
        await popover.getByRole('radiogroup', { name: 'Text size' }).count(),
      ).toBe(0)
      const modeRadios = popover
        .getByRole('radiogroup', { name: 'Theme mode' })
        .getByRole('radio')
      expect(await modeRadios.count()).toBe(3)
      expect(
        await popover
          .getByRole('button', { name: 'Appearance & Theme', exact: true })
          .count(),
      ).toBe(1)

      // Quick Menu action: Command Palette closes popover and opens Command Palette.
      await popover
        .getByRole('button', { name: 'Command Palette', exact: true })
        .click()
      await popover.waitFor({ state: 'hidden' })
      const paletteInput = page.getByPlaceholder(
        'Search projects, sessions, commands, or messages…',
      )
      await paletteInput.waitFor()
      await page.keyboard.press('Escape')
      await paletteInput.waitFor({ state: 'hidden' })

      // Quick Menu action: Check for updates navigates to Settings › About & Data and triggers update check.
      await appearanceTrigger.click()
      await popover.waitFor()
      await popover
        .getByRole('button', { name: 'Check for updates', exact: true })
        .click()
      await popover.waitFor({ state: 'hidden' })
      await page.locator('[data-settings-about="true"]').waitFor()
      const updateDialog = page.locator('[data-update-dialog]')
      await updateDialog.waitFor()
      await page.keyboard.press('Escape')
      await updateDialog.waitFor({ state: 'hidden' })

      // Re-open Quick Menu to verify LanguageReel + commit-only ScenicBackdrop lifecycle.
      await appearanceTrigger.click()
      await popover.waitFor()

      const popReelTrigger = popover.getByRole('combobox', {
        name: 'Language',
        exact: true,
      })
      await popReelTrigger.waitFor()
      expect(await popReelTrigger.getAttribute('aria-expanded')).toBe('false')
      expect(await popReelTrigger.textContent()).toBe('English')
      expect(
        await popover.locator('[data-language-globe="true"]').count(),
      ).toBe(1)

      // Curtain-reveal guard: `.vela-lang-reel-names` stays pinned at its fixed expanded width
      // across closed and open states so morphing never squishes option labels.
      const closedNamesMetrics = await popover.evaluate(() => {
        const names = document.querySelector<HTMLElement>(
          '[role="dialog"] .vela-lang-reel-names',
        )!
        const cs = getComputedStyle(names)
        return { position: cs.position, width: parseFloat(cs.width) }
      })
      expect(closedNamesMetrics.position).toBe('absolute')
      expect(closedNamesMetrics.width).toBeGreaterThanOrEqual(168)

      // Open LanguageReel -> options become visible; hovering 简体中文 must NOT trigger preview scenic backdrop (commit-only).
      await popReelTrigger.click()
      expect(await popReelTrigger.getAttribute('aria-expanded')).toBe('true')
      const openNamesWidth = await popover.evaluate(() => {
        const names = document.querySelector<HTMLElement>(
          '[role="dialog"] .vela-lang-reel-names',
        )!
        return parseFloat(getComputedStyle(names).width)
      })
      expect(openNamesWidth).toBe(closedNamesMetrics.width)

      const zhOption = popover.getByRole('option', {
        name: '简体中文',
        exact: true,
      })
      await zhOption.waitFor()
      await zhOption.hover()
      await page.waitForTimeout(120)

      const hoverScenic = await popover.evaluate(() => {
        const el = document.querySelector(
          '[role="dialog"] [data-scenic-backdrop="true"]',
        )
        return {
          visible: el?.getAttribute('data-scenic-visible'),
          mode: el?.getAttribute('data-scenic-mode'),
        }
      })
      expect(hoverScenic).toEqual({ visible: 'false', mode: 'idle' })

      // Keyboard navigation updates aria-activedescendant; first Escape closes reel ONLY, keeping ThemePopover open!
      await page.keyboard.press('Home')
      const firstActiveId = await popReelTrigger.getAttribute(
        'aria-activedescendant',
      )
      expect(firstActiveId).toBeTruthy()
      await page.keyboard.press('End')
      const lastActiveId = await popReelTrigger.getAttribute(
        'aria-activedescendant',
      )
      expect(lastActiveId).not.toBe(firstActiveId)

      await page.keyboard.press('Escape')
      await page.waitForFunction(() => {
        const trigger = document.querySelector(
          '[role="dialog"] [role="combobox"]',
        )
        return trigger?.getAttribute('aria-expanded') === 'false'
      })
      // Parent ThemePopover MUST remain open after first Escape!
      expect(await popover.isVisible()).toBe(true)

      // Second Escape dismisses ThemePopover.
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'hidden' })

      // Re-open ThemePopover and switch to 简体中文 via keyboard Enter to test commit backdrop + delayed globe spin + TurningText!
      await appearanceTrigger.click()
      await popover.waitFor()
      // Observe globe `data-spin-key` and first meridian `d` mutation in-page so delay measurement
      // is immune to Playwright IPC round-trip latency under parallel CI load.
      const restingMeridianD = await popover.evaluate(() => {
        const globe = document.querySelector<SVGSVGElement>(
          '[role="dialog"] [data-language-globe="true"]',
        )!
        const meridian = globe.querySelectorAll('path')[1]!
        const resting = meridian.getAttribute('d') ?? ''
        const tracker = {
          commitAt: 0,
          firstMoveAt: 0,
          movedD: '',
          stop: () => {},
        }
        const obs = new MutationObserver((records) => {
          const now = performance.now()
          for (const rec of records) {
            if (
              rec.target === globe &&
              rec.attributeName === 'data-spin-key' &&
              globe.getAttribute('data-spin-key') === '1' &&
              tracker.commitAt === 0
            ) {
              tracker.commitAt = now
            }
            if (
              rec.target === meridian &&
              rec.attributeName === 'd' &&
              tracker.firstMoveAt === 0
            ) {
              const nextD = meridian.getAttribute('d') ?? ''
              if (nextD && nextD !== resting) {
                tracker.firstMoveAt = now
                tracker.movedD = nextD
              }
            }
          }
        })
        obs.observe(globe, {
          attributes: true,
          attributeFilter: ['data-spin-key'],
        })
        obs.observe(meridian, { attributes: true, attributeFilter: ['d'] })
        tracker.stop = () => obs.disconnect()
        ;(
          window as unknown as { __globeSpinTracker?: typeof tracker }
        ).__globeSpinTracker = tracker
        return resting
      })
      expect(restingMeridianD).toContain('M12 3A')

      await popReelTrigger.click()
      await page.keyboard.press('End')
      await page.keyboard.press('Enter')

      await page.waitForFunction(
        () =>
          document.documentElement.lang === 'zh-Hans' &&
          localStorage.getItem('vela:locale') === 'zh-Hans',
      )

      // Dialog aria-label hot-switches immediately to zh-Hans; scenic backdrop plays in commit mode.
      const zhPopover = page.getByRole('dialog', { name: '外观切换器' })
      await zhPopover.waitFor()
      const zhPopBackdrop = zhPopover.locator('[data-scenic-backdrop="true"]')
      expect(await zhPopBackdrop.getAttribute('data-scenic-visible')).toBe(
        'true',
      )
      expect(await zhPopBackdrop.getAttribute('data-scenic-mode')).toBe(
        'commit',
      )
      expect(await zhPopBackdrop.getAttribute('data-scenic-locale')).toBe(
        'zh-Hans',
      )

      // LanguageReel options render static text (zero nested TurningText).
      expect(
        await zhPopover
          .locator('[data-language-reel="true"] [data-turning="true"]')
          .count(),
      ).toBe(0)

      // Wait for the delayed 3D globe spin to begin and verify the >= 200ms (220ms target) reveal delay.
      await page.waitForFunction(
        () =>
          ((
            window as unknown as {
              __globeSpinTracker?: { firstMoveAt: number }
            }
          ).__globeSpinTracker?.firstMoveAt ?? 0) > 0,
        undefined,
        { timeout: 3_000 },
      )
      const spinTiming = await page.evaluate(() => {
        const w = window as unknown as {
          __globeSpinTracker?: {
            commitAt: number
            firstMoveAt: number
            movedD: string
            stop: () => void
          }
        }
        const tracker = w.__globeSpinTracker!
        tracker.stop()
        delete w.__globeSpinTracker
        return {
          commitAt: tracker.commitAt,
          delayMs: tracker.firstMoveAt - tracker.commitAt,
          movedD: tracker.movedD,
        }
      })
      expect(spinTiming.commitAt).toBeGreaterThan(0)
      expect(spinTiming.movedD).not.toBe(restingMeridianD)
      expect(spinTiming.delayMs).toBeGreaterThanOrEqual(200)

      // LanguageGlobe spins exactly once per language switch (no double-spin snap when IPC emits locale_changed).
      const popGlobe = zhPopover.locator('[data-language-globe="true"]')
      expect(await popGlobe.getAttribute('data-spin-key')).toBe('1')

      // TurningText animates per-char spans on locale switch, then auto-cleans back to 0 idle spans.
      await page.waitForFunction(
        () => document.querySelectorAll('[data-turning="true"]').length === 0,
        undefined,
        { timeout: 5_000 },
      )

      // Scenic backdrop auto-fades out cleanly after ~2.4s hold.
      await page.waitForFunction(
        () =>
          document
            .querySelector('[role="dialog"] [data-scenic-backdrop="true"]')
            ?.getAttribute('data-scenic-visible') === 'false',
        undefined,
        { timeout: 6_000 },
      )

      // Closing and reopening ThemePopover must NOT replay the previous scenic backdrop (regression check).
      await page.keyboard.press('Escape')
      await zhPopover.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: '外观', exact: true }).click()
      await zhPopover.waitFor()
      expect(await zhPopBackdrop.getAttribute('data-scenic-visible')).toBe(
        'false',
      )
      expect(await zhPopBackdrop.getAttribute('data-scenic-mode')).toBe('idle')

      // 3-icon theme mode switcher toggles Dark / Light via click & arrow keys (no HC inside popover).
      const zhModeGroup = zhPopover.getByRole('radiogroup', {
        name: '主题模式',
      })
      expect(await zhModeGroup.getByRole('radio').count()).toBe(3)
      const darkRadio = zhModeGroup.getByRole('radio', {
        name: '深色',
        exact: true,
      })
      const lightRadio = zhModeGroup.getByRole('radio', {
        name: '浅色',
        exact: true,
      })
      const autoRadio = zhModeGroup.getByRole('radio', {
        name: '自动',
        exact: true,
      })
      await darkRadio.click()
      await page.waitForFunction(
        () => document.documentElement.dataset.theme === 'dark',
      )
      expect(await darkRadio.isChecked()).toBe(true)
      await darkRadio.press('ArrowLeft')
      await page.waitForFunction(
        () => document.documentElement.dataset.theme === 'light',
      )
      expect(await lightRadio.isChecked()).toBe(true)

      // Open Settings via Quick Menu "Appearance & Theme" row -> lands directly on Appearance ->
      // switch to General › Accessibility to enable High Contrast -> verify Quick Menu
      // neither falsely highlights any of Auto/Light/Dark nor displays ScenicBackdrop in High Contrast.
      await zhPopover
        .getByRole('button', { name: '外观与主题', exact: true })
        .click()
      await zhPopover.waitFor({ state: 'hidden' })

      await page.locator('[data-settings-appearance="true"]').waitFor()
      await page
        .locator('nav[aria-label="设置分栏"]')
        .getByRole('button', { name: '通用', exact: true })
        .click()
      const highContrastSwitch = page.locator(
        '[data-high-contrast-switch="true"]',
      )
      await highContrastSwitch.waitFor()
      await highContrastSwitch.click()
      await page.waitForFunction(
        () => document.documentElement.dataset.theme === 'high-contrast',
      )

      await page.getByRole('button', { name: '外观', exact: true }).click()
      await zhPopover.waitFor()
      expect(await autoRadio.isChecked()).toBe(false)
      expect(await lightRadio.isChecked()).toBe(false)
      expect(await darkRadio.isChecked()).toBe(false)
      expect(await zhModeGroup.locator('[data-nav-pill="true"]').count()).toBe(
        0,
      )
      const hcDisplay = await zhPopBackdrop.evaluate(
        (el) => getComputedStyle(el).display,
      )
      expect(hcDisplay).toBe('none')

      // Clicking Light in the 3-icon toolbar exits High Contrast cleanly, then Escape closes popover.
      await lightRadio.click()
      await page.waitForFunction(
        () => document.documentElement.dataset.theme === 'light',
      )
      expect(await lightRadio.isChecked()).toBe(true)
      await page.keyboard.press('Escape')
      await zhPopover.waitFor({ state: 'hidden' })

      const settingsReel = page.locator('#general-language')
      await settingsReel.waitFor()
      expect(await settingsReel.getAttribute('role')).toBe('combobox')
      expect(await settingsReel.textContent()).toBe('简体中文')
      expect(
        await page.locator('main [data-scenic-backdrop="true"]').count(),
      ).toBe(0)
      const settingsReelExpand = await settingsReel.evaluate((el) =>
        el.closest('[data-language-reel="true"]')?.getAttribute('data-expand'),
      )
      expect(settingsReelExpand).toBe('up')

      await settingsReel.click()
      await page.getByRole('option', { name: 'English', exact: true }).click()
      await page.waitForFunction(
        () =>
          document.documentElement.lang === 'en' &&
          localStorage.getItem('vela:locale') === 'en',
      )
      // Long description sentences in Settings -> General stay crisp static text (no TurningText).
      const descTurningCount = await page.evaluate(() => {
        const note = document.querySelector('main p')
        const sub = document.querySelector(
          'label[for="general-language"] + span',
        )
        return (
          (note?.querySelectorAll('[data-turning="true"]').length ?? 0) +
          (sub?.querySelectorAll('[data-turning="true"]').length ?? 0)
        )
      })
      expect(descTurningCount).toBe(0)
      await page
        .getByRole('heading', { name: 'General', exact: true })
        .waitFor()

      // Reduced motion: TurningText snaps immediately without entering per-character turning spans.
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await settingsReel.click()
      await page.getByRole('option', { name: '简体中文', exact: true }).click()
      await page.waitForFunction(
        () => document.documentElement.lang === 'zh-Hans',
      )
      expect(await page.locator('[data-turning="true"]').count()).toBe(0)
    } finally {
      await init.dispose()
      await page.emulateMedia({ reducedMotion: 'no-preference' })
    }
  }, 45_000)
})
