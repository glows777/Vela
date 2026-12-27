import { expect } from 'bun:test'
import type { Page } from 'playwright'
import tokens from '../design/tokens.json'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import { PRESET_TOKEN_OVERRIDES } from '../src/shared/theme-palette-tokens.ts'
import { DEFAULT_THEME_PRESET } from '../src/shared/theme-palettes.ts'

async function resolveCssColor(page: Page, value: string): Promise<string> {
  return page.evaluate((raw) => {
    const probe = document.createElement('span')
    probe.style.color = raw
    document.body.appendChild(probe)
    const computed = getComputedStyle(probe).color
    probe.remove()
    return computed
  }, value)
}

async function resolveCssBoxShadow(page: Page, value: string): Promise<string> {
  return page.evaluate((raw) => {
    const probe = document.createElement('span')
    probe.style.boxShadow = raw
    document.body.appendChild(probe)
    const computed = getComputedStyle(probe).boxShadow
    probe.remove()
    return computed
  }, value)
}

export async function verifyWave1ShellLayout(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const emptyProject: Project = {
    id: 'proj-empty',
    channel: 'local',
    name: 'EmptyProj',
    cwd: '/Users/tester/code/empty-proj',
    hubSessionId: 'hub-empty',
    checks: { folderExists: true, hasGit: true, hasAgentsMd: true },
  }
  const activeProject: Project = {
    id: 'proj-active',
    channel: 'local',
    name: 'Vela-Local',
    cwd: '/Users/tester/code/vela-local',
    hubSessionId: 'hub-active',
  }
  const sessions: Session[] = [
    {
      channel: 'local',
      sessionId: 'hub-empty',
      chatId: 'proj-empty',
      chatKind: 'direct',
      projectId: 'proj-empty',
      isHub: true,
      task: '',
      state: 'done',
      blank: true,
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T09:00:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 'hub-active',
      chatId: 'proj-active',
      chatKind: 'direct',
      projectId: 'proj-active',
      isHub: true,
      task: '',
      state: 'stopped',
      hasActivity: true,
      lastFailure: {
        runId: 'run-fail-1',
        message: 'Thread writer lock is held by another process.',
        retryText: 'Continue last run',
      },
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:00:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 'thread-wait',
      chatId: 'proj-active',
      chatKind: 'direct',
      projectId: 'proj-active',
      task: 'Confirm Wave 1 priority',
      state: 'waiting',
      waitingReason: 'Which slice ships first?',
      pendingApproval: {
        id: 'appr-1',
        sessionId: 'thread-wait',
        kind: 'question',
        question: 'Which slice ships first?',
        createdAt: '2026-12-16T10:01:00.000Z',
        options: [
          {
            id: 'opt-1',
            label: 'Recessed shell first',
            description: 'Land A3 B1 C1 before reading polish.',
            recommended: true,
          },
          {
            id: 'opt-2',
            label: 'Reading polish first',
            description: 'Land D1 syntax highlighting first.',
          },
        ],
      },
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T10:02:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 'thread-done',
      chatId: 'proj-active',
      chatKind: 'direct',
      projectId: 'proj-active',
      task: 'Run diagnostics script',
      state: 'done',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-16T09:50:00.000Z',
    },
  ]
  const messagesBySession: Record<string, Message[]> = {
    'hub-active': [
      {
        id: 'm-user-1',
        sessionId: 'hub-active',
        role: 'user',
        text: 'Continue last run',
        createdAt: '2026-12-16T09:59:00.000Z',
      },
    ],
    'thread-wait': [
      {
        id: 'm-tw-1',
        sessionId: 'thread-wait',
        role: 'user',
        text: 'Give me the priority options.',
        createdAt: '2026-12-16T10:00:30.000Z',
      },
    ],
  }

  const script = await page.addInitScript(
    ({ baseSettings, projects, sessionList, msgMap }) => {
      const settings: SettingsState = {
        ...baseSettings,
        homeDir: '/Users/tester',
      }
      const bridge: Partial<DesktopBridge> = {
        settings: async () => settings,
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => projects,
        sessions: async (channel, projectId) =>
          sessionList.filter((s: Session) => {
            if (s.channel !== channel) return false
            if (!projectId) return true
            if (projectId === 'quick') return s.projectId === null
            return s.projectId === projectId || s.chatId === projectId
          }),
        messages: async (input) => ({
          messages: msgMap[input.sessionId] ?? [],
        }),
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/Users/tester',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'off',
          availableThinkingLevels: ['off', 'low', 'medium', 'high'],
          usage: { tokens: 0, contextWindow: 1000, percent: 0, costTotal: 0 },
          activeTools: [],
          skills: [],
          promptTemplates: [],
          commands: [],
          extensions: [],
          hooks: { pre: [], post: [] },
          runningJobs: [],
          trusted: true,
        }),
        listDrivers: async () => [{ id: 'vela', available: true }],
        driverModels: async () => ({
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'low', 'medium', 'high'],
        }),
        listApprovals: async () =>
          sessionList
            .map((s: Session) => s.pendingApproval)
            .filter((item): item is NonNullable<typeof item> => Boolean(item)),
        getProjectUsage: async () => ({
          runs: 0,
          records: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          knownCostUsd: 0,
          unknownCostRecords: 0,
        }),
        listEnvironments: async () => [],
        savePreferences: async (patch) => {
          Object.assign(settings, patch)
          if (patch.themePreset === DEFAULT_THEME_PRESET) {
            delete settings.themePreset
          }
          if (patch.themeAccent === '') delete settings.themeAccent
          return { ...settings }
        },
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
      localStorage.removeItem('vela:appearance')
    },
    {
      baseSettings: initialSettings,
      projects: [emptyProject, activeProject],
      sessionList: sessions,
      msgMap: messagesBySession,
    },
  )

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()

    const sidebar = page.getByLabel('Sidebar')
    const settingsBtn = sidebar.getByRole('button', { name: 'Settings' })

    // A1 solid floating sidebar card + selected Settings shortcut hint across all 3 themes.
    await settingsBtn.click()
    await page.getByRole('navigation', { name: 'Settings sections' }).waitFor()
    const expectedSidebarHex: Record<(typeof tokens.themes)[number], string> = {
      light: PRESET_TOKEN_OVERRIDES.mono.light['vela-sidebar'],
      dark: PRESET_TOKEN_OVERRIDES.mono.dark['vela-sidebar'],
      'high-contrast': tokens.tokens['vela-sidebar']['high-contrast'],
    }
    const defaultTokenValue = (
      key:
        | 'vela-white'
        | 'vela-sidebar'
        | 'vela-sidebar-edge'
        | 'vela-sidebar-shadow'
        | 'vela-on-nav-selected-hint',
      next: (typeof tokens.themes)[number],
    ) =>
      next === 'high-contrast'
        ? tokens.tokens[key]['high-contrast']
        : PRESET_TOKEN_OVERRIDES.mono[next][key]
    const themeLabels: Record<(typeof tokens.themes)[number], string> = {
      light: 'Light',
      dark: 'Dark',
      'high-contrast': 'High contrast',
    }
    const themeSelect = page.getByRole('combobox', { name: 'Theme' })
    const selectTheme = async (next: (typeof tokens.themes)[number]) => {
      await themeSelect.click()
      await page
        .getByRole('option', { name: themeLabels[next], exact: true })
        .click()
      expect(defaultTokenValue('vela-sidebar', next)).toBe(
        expectedSidebarHex[next],
      )
      const expectedCanvasBg = await resolveCssColor(
        page,
        defaultTokenValue('vela-white', next),
      )
      const expectedBg = await resolveCssColor(page, expectedSidebarHex[next])
      const expectedEdge = await resolveCssColor(
        page,
        defaultTokenValue('vela-sidebar-edge', next),
      )
      const expectedShadow = await resolveCssBoxShadow(
        page,
        defaultTokenValue('vela-sidebar-shadow', next),
      )
      const expectedHint = await resolveCssColor(
        page,
        defaultTokenValue('vela-on-nav-selected-hint', next),
      )
      try {
        // Match verify.ts / verify-controls.ts: wait for Blink to flush the
        // inherited custom-property update on the hidden macOS BrowserWindow.
        await page.waitForFunction(
          ({ theme, bg, shadow, hintColor }) => {
            const aside = document.querySelector('aside[aria-label="Sidebar"]')
            const panel = aside?.firstElementChild as HTMLElement | null
            const settings = aside?.querySelector('button[aria-current="page"]')
            const hint = settings?.querySelector(
              'span[aria-hidden="true"]:last-child',
            )
            return (
              document.documentElement.dataset.theme === theme &&
              panel !== null &&
              hint !== null &&
              getComputedStyle(panel).backgroundColor === bg &&
              getComputedStyle(panel).boxShadow === shadow &&
              getComputedStyle(hint).color === hintColor
            )
          },
          {
            theme: next,
            bg: expectedBg,
            shadow: expectedShadow,
            hintColor: expectedHint,
          },
        )
      } catch {
        // Fall through so assertions below print the exact computed styles.
      }
      return {
        expectedCanvasBg,
        expectedSidebarBg: expectedBg,
        expectedEdgeColor: expectedEdge,
        expectedShadow,
        expectedHintColor: expectedHint,
      }
    }
    for (const theme of tokens.themes) {
      const {
        expectedCanvasBg,
        expectedSidebarBg,
        expectedEdgeColor,
        expectedShadow,
        expectedHintColor,
      } = await selectTheme(theme)
      const sidebarCheck = await page.evaluate(() => {
        const aside = document.querySelector('aside[aria-label="Sidebar"]')!
        const panel = aside.firstElementChild as HTMLElement
        const csAside = getComputedStyle(aside)
        const csPanel = getComputedStyle(panel)
        const settings = aside.querySelector('button[aria-current="page"]')!
        const hint = settings.querySelector(
          'span[aria-hidden="true"]:last-child',
        )!
        const drag = panel.firstElementChild as HTMLElement
        const dragRect = drag.getBoundingClientRect()
        const hintColor = getComputedStyle(hint).color
        void document.documentElement.offsetHeight
        return {
          asideBg: csAside.backgroundColor,
          asidePadding: csAside.padding,
          asideWidth: aside.getBoundingClientRect().width,
          panelWidth: panel.getBoundingClientRect().width,
          panelOverflow: csPanel.overflow,
          radius: csPanel.borderRadius,
          borderWidths: [
            csPanel.borderTopWidth,
            csPanel.borderRightWidth,
            csPanel.borderBottomWidth,
            csPanel.borderLeftWidth,
          ],
          borderColors: [
            csPanel.borderTopColor,
            csPanel.borderRightColor,
            csPanel.borderBottomColor,
            csPanel.borderLeftColor,
          ],
          bg: csPanel.backgroundColor,
          boxShadow: csPanel.boxShadow,
          hintColor,
          hintAfterReflow: getComputedStyle(hint).color,
          datasetTheme: document.documentElement.dataset.theme ?? null,
          rootHintVar: getComputedStyle(document.documentElement)
            .getPropertyValue('--vela-on-nav-selected-hint')
            .trim(),
          hintVar: getComputedStyle(hint)
            .getPropertyValue('--vela-on-nav-selected-hint')
            .trim(),
          dragHeight: dragRect.height,
          dragCenterY: (dragRect.top + dragRect.bottom) / 2,
        }
      })
      const detail = JSON.stringify({ theme, ...sidebarCheck })
      expect(sidebarCheck.asideBg, detail).toBe(expectedCanvasBg)
      expect(sidebarCheck.asidePadding, detail).toBe('8px 0px 8px 8px')
      expect(Math.round(sidebarCheck.asideWidth), detail).toBe(240)
      expect(Math.round(sidebarCheck.panelWidth), detail).toBe(232)
      expect(sidebarCheck.panelOverflow, detail).toBe('hidden')
      expect(Number.parseFloat(sidebarCheck.radius), detail).toBeGreaterThan(0)
      expect(sidebarCheck.radius, detail).toBe('14px')
      expect(sidebarCheck.borderWidths, detail).toEqual([
        '1px',
        '1px',
        '1px',
        '1px',
      ])
      expect(sidebarCheck.borderColors, detail).toEqual([
        expectedEdgeColor,
        expectedEdgeColor,
        expectedEdgeColor,
        expectedEdgeColor,
      ])
      expect(sidebarCheck.bg, detail).toBe(expectedSidebarBg)
      expect(sidebarCheck.boxShadow, detail).toBe(expectedShadow)
      if (theme === 'high-contrast') {
        expect(sidebarCheck.boxShadow, detail).toBe('none')
      } else {
        expect(sidebarCheck.boxShadow, detail).not.toBe('none')
      }
      expect(sidebarCheck.hintColor, detail).toBe(expectedHintColor)
      expect(Math.round(sidebarCheck.dragHeight), detail).toBe(34)
      expect(Math.round(sidebarCheck.dragCenterY), detail).toBe(26)
    }

    // Starting in High Contrast: custom OKLCH hex input in Settings › General › Appearance
    // previews live and backspacing to invalid restores HC cleanly without leaving stale overrides.
    const settingsHexInput = page.getByLabel('Custom theme color hex')
    const previewAndBackspace = async () =>
      settingsHexInput.evaluate(async (node) => {
        const input = node as HTMLInputElement
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!
        input.focus()
        setter.call(input, '#0071e3')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        const preview = {
          theme: document.documentElement.dataset.theme,
          themePreset: document.documentElement.dataset.themePreset,
        }
        setter.call(input, '#0071e')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        )
        return preview
      })
    expect(await previewAndBackspace()).toEqual({
      theme: 'light',
      themePreset: 'custom',
    })
    await settingsHexInput.press('Enter')
    await page.waitForFunction(
      () =>
        document.documentElement.dataset.theme === 'high-contrast' &&
        document.documentElement.dataset.themePreset === undefined,
    )
    expect(await settingsHexInput.inputValue()).toBe('')

    // Compact sidebar Appearance Quick Menu (3 actions + 3-icon Theme mode + LanguageReel; presets/HC/Text size live in Settings).
    const appearanceBtn = sidebar.getByRole('button', { name: 'Appearance' })
    expect(await appearanceBtn.getAttribute('class')).not.toContain(
      'active:scale',
    )
    await appearanceBtn.click()
    const popover = page.getByRole('dialog', { name: 'Appearance switcher' })
    await popover.waitFor()
    const popBox = await popover.boundingBox()
    expect(popBox).not.toBeNull()
    expect(popBox!.x).toBeGreaterThanOrEqual(0)
    expect(popBox!.y).toBeGreaterThanOrEqual(0)
    expect(popBox!.x + popBox!.width).toBeLessThanOrEqual(1280)
    expect(popBox!.height).toBeLessThanOrEqual(204)
    // Compact Quick Menu omits custom hex/tint, preset swatches, Text size, and HC, linking to Settings instead.
    expect(await popover.getByLabel('Custom theme hex color').count()).toBe(0)
    expect(
      await popover.getByRole('group', { name: 'Theme presets' }).count(),
    ).toBe(0)
    expect(await popover.getByRole('button', { name: 'Mono' }).count()).toBe(0)
    expect(
      await popover.getByRole('radiogroup', { name: 'Text size' }).count(),
    ).toBe(0)
    expect(
      await popover
        .getByRole('button', { name: 'Appearance & Theme', exact: true })
        .count(),
    ).toBe(1)
    expect(
      await popover
        .getByRole('button', { name: 'Command Palette', exact: true })
        .count(),
    ).toBe(1)
    expect(
      await popover
        .getByRole('button', { name: 'Check for updates', exact: true })
        .count(),
    ).toBe(1)

    // While High Contrast is active, none of the 3 compact theme radios falsely lights up;
    // clicking Light exits High Contrast and restores the Mono light palette.
    const modeGroup = popover.getByRole('radiogroup', { name: 'Theme mode' })
    expect(await modeGroup.getByRole('radio').count()).toBe(3)
    for (const label of ['Auto', 'Light', 'Dark'] as const) {
      expect(
        await modeGroup
          .getByRole('radio', { name: label, exact: true })
          .isChecked(),
      ).toBe(false)
    }
    await modeGroup.getByRole('radio', { name: 'Light', exact: true }).click()
    const monoBg = await resolveCssColor(
      page,
      PRESET_TOKEN_OVERRIDES.mono.light['vela-sidebar'],
    )
    await page.waitForFunction((expectedBg) => {
      const aside = document.querySelector('aside[aria-label="Sidebar"]')
      const panel = aside?.firstElementChild as HTMLElement | null
      return (
        document.documentElement.dataset.theme === 'light' &&
        document.documentElement.dataset.themePreset === 'mono' &&
        panel !== null &&
        getComputedStyle(panel).backgroundColor === expectedBg
      )
    }, monoBg)

    // Verify failed persistence via popover surfaces an alert and rolls back cleanly.
    await page.evaluate(() => {
      const orig = window.vela.savePreferences
      window.vela.savePreferences = async () => {
        window.vela.savePreferences = orig
        throw new Error('Preferences file is read-only')
      }
    })
    await modeGroup.getByRole('radio', { name: 'Dark', exact: true }).click()
    await popover
      .getByRole('alert')
      .filter({ hasText: 'Preferences file is read-only' })
      .waitFor()
    await page.waitForFunction(
      () => document.documentElement.dataset.theme === 'light',
    )

    // Collapsing the sidebar via keyboard shortcut auto-closes an open Appearance popover.
    const sidebarToggleKey =
      process.platform === 'darwin' ? 'Meta+Backslash' : 'Control+Backslash'
    await page.keyboard.press(sidebarToggleKey)
    await popover.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: 'Show sidebar' }).click()
    await page.waitForFunction(
      () =>
        document
          .querySelector('aside[aria-label="Sidebar"]')
          ?.getAttribute('data-collapsed') === null,
    )

    // Re-open Quick Menu, click "Appearance & Theme" to dismiss popover and stay on Settings › General,
    // then verify Chat text size in Settings › General › Appearance updates `--vela-chat-text-size`.
    await appearanceBtn.click()
    await popover.waitFor()
    await popover
      .getByRole('button', { name: 'Appearance & Theme', exact: true })
      .click()
    await popover.waitFor({ state: 'hidden' })

    const chatSizeSelect = page.locator('#general-chat-size')
    for (const [label, expectedPx] of [
      ['Small', '12px'],
      ['XL', '18px'],
      ['Default', '14px'],
    ] as const) {
      await chatSizeSelect.click()
      await page.getByRole('option', { name: label, exact: true }).click()
      await page.waitForFunction(
        (px) =>
          getComputedStyle(document.documentElement)
            .getPropertyValue('--vela-chat-text-size')
            .trim() === px,
        expectedPx,
      )
    }

    // Switch preset to Pacific in Settings › General › Appearance (sole home for the 5 palette cards).
    const palettes = page.getByRole('group', { name: 'Theme palettes' })
    await palettes.getByRole('button', { name: /Pacific/ }).click()
    await page.waitForFunction(
      () => document.documentElement.dataset.themePreset === 'pacific',
    )
    expect(
      await palettes
        .getByRole('button', { name: /Pacific/ })
        .getAttribute('aria-pressed'),
    ).toBe('true')

    // Verify full OKLCH custom color engine + Reset in Settings › General › Appearance.
    await settingsHexInput.fill('#0071e3')
    await settingsHexInput.press('Enter')
    await page.waitForFunction(
      () => document.documentElement.dataset.themePreset === 'custom',
    )
    await page.getByRole('button', { name: 'Reset', exact: true }).click()
    await page.waitForFunction(
      () => document.documentElement.dataset.themePreset === 'pacific',
    )
    // Typing valid hex then backspacing to invalid restores Pacific cleanly.
    await settingsHexInput.fill('#0071e3')
    await page.waitForFunction(
      () => document.documentElement.dataset.themePreset === 'custom',
    )
    await settingsHexInput.press('Backspace')
    await settingsHexInput.press('Enter')
    await page.waitForFunction(
      () => document.documentElement.dataset.themePreset === 'pacific',
    )
    // Typing valid hex then picking Mono palette card cancels pending debounce cleanly.
    await settingsHexInput.fill('#0071e3')
    await palettes.getByRole('button', { name: /Mono/ }).click()
    await page.waitForTimeout(260)
    await page.waitForFunction((expectedBg) => {
      const aside = document.querySelector('aside[aria-label="Sidebar"]')
      const panel = aside?.firstElementChild as HTMLElement | null
      return (
        document.documentElement.dataset.themePreset === 'mono' &&
        panel !== null &&
        getComputedStyle(panel).backgroundColor === expectedBg
      )
    }, monoBg)
    expect(await settingsHexInput.inputValue()).toBe('')

    // Switch to explicit Vela via Settings › General › Appearance palette card (clears inline overrides),
    // then switch back to Mono default.
    const velaLightBg = await resolveCssColor(
      page,
      tokens.tokens['vela-sidebar'].light,
    )
    await palettes.getByRole('button', { name: /Vela/ }).click()
    await page.waitForFunction((expectedBg) => {
      const aside = document.querySelector('aside[aria-label="Sidebar"]')
      const panel = aside?.firstElementChild as HTMLElement | null
      return (
        document.documentElement.dataset.themePreset === undefined &&
        document.documentElement.style.getPropertyValue('--vela-sidebar') ===
          '' &&
        panel !== null &&
        getComputedStyle(panel).backgroundColor === expectedBg
      )
    }, velaLightBg)
    await palettes.getByRole('button', { name: /Mono/ }).click()
    await page.waitForFunction((expectedBg) => {
      const aside = document.querySelector('aside[aria-label="Sidebar"]')
      const panel = aside?.firstElementChild as HTMLElement | null
      return (
        document.documentElement.dataset.themePreset === 'mono' &&
        panel !== null &&
        getComputedStyle(panel).backgroundColor === expectedBg
      )
    }, monoBg)

    await selectTheme('dark')

    // 800x600: zero sidebar horizontal clipping & single-line Settings tabs.
    await page.setViewportSize({ width: 800, height: 600 })
    await page.waitForFunction(
      () =>
        Math.round(
          document
            .querySelector('aside[aria-label="Sidebar"]')
            ?.getBoundingClientRect().width ?? 0,
        ) === 220,
    )
    const narrowCheck = await page.evaluate(() => {
      const aside = document.querySelector('aside[aria-label="Sidebar"]')!
      const panel = aside.firstElementChild as HTMLElement
      const asideRect = aside.getBoundingClientRect()
      const panelRect = panel.getBoundingClientRect()
      const tabs = [
        ...document.querySelectorAll(
          'nav[aria-label="Settings sections"] button',
        ),
      ]
      return {
        panelWidth: Math.round(panelRect.width),
        sidebarClipped:
          panel.scrollWidth > panel.clientWidth + 0.5 ||
          panelRect.right > asideRect.right + 0.5,
        pageOverflow:
          document.documentElement.scrollWidth > window.innerWidth + 0.5,
        tabHeights: tabs.map((t) =>
          Math.round(t.getBoundingClientRect().height),
        ),
        tabCount: tabs.length,
      }
    })
    expect(narrowCheck.panelWidth).toBe(212)
    expect(narrowCheck.sidebarClipped).toBe(false)
    expect(narrowCheck.pageOverflow).toBe(false)
    expect(narrowCheck.tabCount).toBe(10)
    expect(Math.max(...narrowCheck.tabHeights)).toBeLessThanOrEqual(36)

    // B1 0-thread ThreadsDrawer default collapsed + toggle + workspace path deduplication at 1280x800.
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForFunction(
      () =>
        Math.round(
          document
            .querySelector('aside[aria-label="Sidebar"]')
            ?.getBoundingClientRect().width ?? 0,
        ) === 240,
    )
    await sidebar.getByRole('button', { name: 'EmptyProj Local' }).click()
    await page.getByText('EmptyProj is ready.', { exact: true }).waitFor()
    const drawer = page.getByRole('complementary', { name: 'Threads' })
    expect(await drawer.count()).toBe(0)
    const showThreads = page.getByRole('button', { name: 'Show threads' })
    expect((await showThreads.textContent())?.trim()).toBe('')
    expect(await showThreads.getAttribute('aria-pressed')).toBe('false')

    const pathOccurrences = await page.evaluate(() => {
      const text = document.body.innerText
      return text.split('~/code/empty-proj').length - 1
    })
    expect(pathOccurrences).toBe(1)

    await showThreads.click()
    await drawer.getByText('No threads yet', { exact: true }).waitFor()
    expect(Math.round((await drawer.boundingBox())!.width)).toBe(416)
    const emptyHeaderBorder = await drawer
      .locator('header')
      .evaluate((el) => getComputedStyle(el).borderBottomWidth)
    expect(emptyHeaderBorder).toBe('0px')
    await drawer.getByRole('button', { name: 'Close threads' }).click()
    await drawer.waitFor({ state: 'detached' })

    // B1 non-empty project opens drawer (416px at 1280, count badge when closed), C1 ordering/width/alerts.
    await sidebar.getByRole('button', { name: 'Vela-Local Local' }).click()
    await drawer.getByRole('region', { name: 'Needs you' }).waitFor()
    await page
      .locator('main')
      .getByText('Continue last run', { exact: true })
      .waitFor()
    expect(Math.round((await drawer.boundingBox())!.width)).toBe(416)
    await drawer
      .getByRole('button', { name: /Confirm Wave 1 priority/ })
      .click()
    const approvalCard = drawer.getByRole('region', {
      name: 'Question from Vela',
    })
    await approvalCard
      .getByText('Needs you · Question', { exact: true })
      .waitFor()

    const c1Check = await page.evaluate(
      ({ accentDark, accentInkDark }) => {
        const probe = document.createElement('span')
        document.body.appendChild(probe)
        const norm = (v: string) => {
          probe.style.color = v
          return getComputedStyle(probe).color
        }
        const reds = new Set([norm(accentDark), norm(accentInkDark)])
        probe.remove()

        const banner = document.querySelector('header')!
        const drawerHeader = document.querySelector(
          'aside[aria-label="Threads"] header',
        )!
        const userMsg = document
          .querySelector('main')!
          .querySelector('[data-role="user"]')!
        const errorCard = document
          .querySelector('main')!
          .querySelector('[role="alert"]')!
        const threadCard = document.querySelector(
          'main section[aria-label="Project threads"] button',
        )!
        const approval = document.querySelector(
          'section[aria-label="Question from Vela"]',
        )!
        const sidebarEl = document.querySelector('aside[aria-label="Sidebar"]')!

        const hasRed = (root: Element) => {
          for (const el of [root, ...root.querySelectorAll('*')]) {
            if (el.closest('[role="alert"]')) continue
            const cs = getComputedStyle(el)
            if (
              reds.has(cs.color) ||
              reds.has(cs.backgroundColor) ||
              reds.has(cs.borderTopColor) ||
              reds.has(cs.borderColor)
            ) {
              return true
            }
          }
          return false
        }

        const redSidebarRows = [...sidebarEl.querySelectorAll('button')].filter(
          (btn) => hasRed(btn),
        ).length
        const userRect = userMsg.getBoundingClientRect()
        const errRect = errorCard.getBoundingClientRect()
        const cardRect = threadCard.getBoundingClientRect()
        const bodyText = document.body.innerText
        return {
          bannerBorder: getComputedStyle(banner).borderBottomWidth,
          drawerHeaderBorder: getComputedStyle(drawerHeader).borderBottomWidth,
          hasWaitingOnYou: bodyText.includes('Waiting on you'),
          hasWaitingForYou: bodyText.includes('Waiting for you'),
          widthDelta: Math.abs(errRect.width - cardRect.width),
          userAboveError: userRect.bottom <= errRect.top + 1,
          errorAboveCard: errRect.bottom <= cardRect.top + 1,
          redSidebarRows,
          redBanner: hasRed(banner),
          redThreadCard: hasRed(threadCard),
          redDrawerHeader: hasRed(drawerHeader),
          redApproval: hasRed(approval),
        }
      },
      {
        accentDark: tokens.tokens['vela-accent'].dark,
        accentInkDark: tokens.tokens['vela-accent-ink'].dark,
      },
    )
    expect(c1Check.bannerBorder).toBe('0px')
    expect(c1Check.drawerHeaderBorder).toBe('0px')
    expect(c1Check.hasWaitingOnYou).toBe(false)
    expect(c1Check.hasWaitingForYou).toBe(false)
    expect(c1Check.widthDelta).toBeLessThanOrEqual(1)
    expect(c1Check.userAboveError).toBe(true)
    expect(c1Check.errorAboveCard).toBe(true)
    expect(c1Check.redBanner).toBe(false)
    expect(c1Check.redThreadCard).toBe(false)
    expect(c1Check.redDrawerHeader).toBe(false)
    expect(c1Check.redApproval).toBe(true)
    expect(c1Check.redSidebarRows).toBe(1)

    // Collapsed toggle shows active thread count (2).
    await drawer.getByRole('button', { name: 'Close threads' }).click()
    await drawer.waitFor({ state: 'detached' })
    expect((await showThreads.textContent())?.trim()).toBe('2')

    // Project Settings: mint selected nav + Danger zone for Remove project.
    await page.getByRole('button', { name: 'Project Settings' }).click()
    const projDlg = page.getByRole('dialog')
    await projDlg.waitFor()
    const expectedMint = await resolveCssColor(
      page,
      PRESET_TOKEN_OVERRIDES.mono.dark['vela-nav-selected'],
    )
    const generalNav = await projDlg
      .locator('nav button[aria-current="page"]')
      .evaluate((el) => {
        const pill = el.firstElementChild
        return {
          buttonBg: getComputedStyle(el).backgroundColor,
          pillBg: pill ? getComputedStyle(pill).backgroundColor : null,
          isPill: pill?.getAttribute('data-nav-pill') === 'true',
        }
      })
    expect(generalNav.isPill).toBe(true)
    expect(generalNav.buttonBg).toBe('rgba(0, 0, 0, 0)')
    expect(generalNav.pillBg).toBe(expectedMint)
    const dangerSection = projDlg.getByRole('region', { name: 'Danger zone' })
    await dangerSection
      .getByRole('button', { name: 'Remove project' })
      .waitFor()
    await projDlg.getByRole('button', { name: 'Close dialog' }).click()
    await projDlg.waitFor({ state: 'hidden' })

    // B1 widescreen 1920x1050 (when host display/window supports it): 920px chat/composer, 456px drawer, 680px Home.
    await page.setViewportSize({ width: 1920, height: 1050 })
    const innerWidth = await page.evaluate(() => window.innerWidth)
    expect(innerWidth).toBeGreaterThanOrEqual(1900)
    await showThreads.click()
    await drawer.waitFor()
    expect(Math.round((await drawer.boundingBox())!.width)).toBe(456)
    await drawer.getByRole('button', { name: 'Close threads' }).click()
    await drawer.waitFor({ state: 'detached' })

    const chatWidths = await page.evaluate(() => {
      const log = document.querySelector(
        'main [aria-label="Session messages"]',
      ) as HTMLElement
      const cs = getComputedStyle(log)
      const logInner =
        log.clientWidth -
        Number.parseFloat(cs.paddingLeft) -
        Number.parseFloat(cs.paddingRight)
      const composer = document
        .querySelector('main textarea')!
        .closest('form, [class*="composer"]') as HTMLElement
      return {
        logInner: Math.round(logInner),
        composerWidth: Math.round(composer.getBoundingClientRect().width),
      }
    })
    expect(chatWidths.logInner).toBe(920)
    expect(chatWidths.composerWidth).toBe(920)

    await sidebar.getByRole('button', { name: 'Home' }).click()
    await page.getByRole('heading', { name: 'Home', exact: true }).waitFor()
    const homeWidth = await page.evaluate(() => {
      const needs = document.getElementById('needs-you')!
      return Math.round(needs.closest('section')!.getBoundingClientRect().width)
    })
    expect(homeWidth).toBe(680)
  } finally {
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme
      document.documentElement.classList.remove('theme-switching')
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
      localStorage.removeItem('vela:appearance')
    })
    await page.setViewportSize({ width: 1280, height: 800 })
    await script.dispose()
  }
}
