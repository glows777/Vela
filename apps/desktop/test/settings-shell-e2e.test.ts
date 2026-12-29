/**
 * Live Electron renderer E2E verification for the Global Settings redesign:
 * 3-cluster 7-tab shell, `⌘F` bilingual instant search + disclosure auto-expand
 * + transient highlight + `Esc` clear, `208px` right control rail, decoupled
 * High Contrast mode, positive Notification sounds switch, zero Desktop
 * `defaultDriver` UI, dual-state Mobile Bridge, honest About & Data without
 * fake `Running service`, and responsive collapse at `<= 900px`.
 */

import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type { HerdrSettings, HerdrSnapshot } from '../src/shared/herdr.ts'
import type { MobileBridgeState } from '../src/shared/mobile-bridge.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

declare global {
  interface Window {
    __settingsShellTest?: {
      savedPrefs: Array<Record<string, unknown>>
      copied: string[]
      setMobileBridgeState: (patch: Partial<MobileBridgeState>) => void
    }
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

async function installSettingsShellBridge(target: Page) {
  const seed: SettingsState = {
    ...initialSettings,
    theme: 'dark',
    themePreset: 'mono',
    notificationStyle: 'hud',
    notificationsMuted: false,
    keepAwakeWhileAgentsWork: true,
    keepAwakeForMobile: false,
    reduceMotion: false,
    model: 'anthropic/claude-sonnet-4-5',
    thinkingLevel: 'medium',
    providers: [
      {
        name: 'anthropic',
        credential: 'auth.json',
        custom: false,
        models: [{ id: 'claude-sonnet-4-5' }],
      },
    ],
    appInfo: {
      name: 'Vela Desktop',
      version: '0.14.30',
      description: 'An AI coworker for your group chat.',
      websiteUrl: 'https://velab.si',
      repositoryUrl: 'https://github.com/glows777/Vela',
      coreVersion: '0.14.30',
      electronVersion: '35.0.0',
      chromeVersion: '134.0.0',
      nodeVersion: '22.14.0',
      platform: 'darwin',
      arch: 'arm64',
      logsDir: '/fixture/Logs/Vela',
      userDataDir: '/fixture/Application Support/Vela',
    },
  }

  return await target.addInitScript((initSettings: SettingsState) => {
    const settings: SettingsState = structuredClone(initSettings)
    const savedPrefs: Array<Record<string, unknown>> = []
    const copied: string[] = []
    const eventListeners = new Set<(event: unknown) => void>()
    const mobileListeners = new Set<(state: MobileBridgeState) => void>()

    const herdrSettings: HerdrSettings = {
      defaultAgent: 'claude',
      autoSleepMinutes: 15,
      bypassPermissionsByDefault: false,
      notifyOnTurnComplete: true,
      suppressWhenHerdrFrontmost: true,
      mutedTerminals: [],
      mutedSpaces: [],
    }

    const herdrSnapshot: HerdrSnapshot = {
      connection: 'connected',
      version: '0.2.0',
      coreName: 'default',
      socketPath: '/tmp/herdr-test.sock',
      features: [],
      machines: [
        {
          name: 'buildbox',
          target: 'dev@buildbox.internal',
          id: 'mach-1',
          host: 'buildbox.internal',
          version: '0.2.0',
          state: 'online',
          session: 'default',
          temporary: false,
          via: false,
          since_ms: 1000,
          why: null,
        },
      ],
      terminals: [
        {
          address: 't-1',
          machine: null,
          engine: 'claude',
          name: 'alpha',
          title: 'Active agent',
          labels: {},
          argv: ['claude'],
          cwd: '/fixture/repo',
          state: 'live',
          created_ms: 1000,
          finished_ms: null,
          pid: 1234,
          parent: null,
          cols: 100,
          rows: 30,
          keep: true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 1,
        },
      ],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }

    let mobileState: MobileBridgeState = {
      enabled: false,
      status: 'stopped',
      localBindAddress: '127.0.0.1:4242',
      port: 4242,
      serverId: 'srv-1',
      serverName: 'Test Mac',
      connectedClients: 0,
      endpoint: null,
      endpointVia: null,
      pairingUri: null,
      qrMatrix: null,
      token: 'tok-initial-123456',
      tailscale: {
        status: 'not_configured',
        httpsUrl: null,
        httpsPort: 443,
        canDisable: false,
      },
      notifications: {
        barkEnabled: false,
        barkUrl: '',
        barkGroup: '',
        larkEnabled: false,
        larkWebhookUrl: '',
        larkHasSecret: false,
        notifyOnBlocked: true,
        notifyOnTurnComplete: true,
      },
    }

    window.__settingsShellTest = {
      savedPrefs,
      copied,
      setMobileBridgeState(patch) {
        mobileState = { ...mobileState, ...patch }
        for (const fn of mobileListeners) fn(mobileState)
      },
    }

    const bridge: Partial<DesktopBridge> = {
      settings: async () => structuredClone(settings),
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
        models: [{ id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet' }],
        thinkingLevels: ['off', 'low', 'medium', 'high'],
      }),
      listEnvironments: async () => [],
      restoreUpdate: async () => null,
      terminal: async () => ({ installed: false, running: false }),
      onEvent: (listener) => {
        eventListeners.add(listener as (event: unknown) => void)
        return () => eventListeners.delete(listener as (event: unknown) => void)
      },
      savePreferences: async (patch) => {
        savedPrefs.push(structuredClone(patch) as Record<string, unknown>)
        Object.assign(settings, patch)
        const next = structuredClone(settings)
        for (const fn of eventListeners) fn({ type: 'settings', value: next })
        return next
      },
      copyMessageCode: async (text) => {
        copied.push(text)
      },
      revealPath: async () => {},
      openMessageLink: async () => {},
      databaseSize: async () => ({
        path: '/fixture/vela.db',
        bytes: 4096,
        includesWal: true,
        exists: true,
      }),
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
      herdr: {
        getSnapshot: async () => structuredClone(herdrSnapshot),
        onSnapshot: () => () => {},
        onNavigateTerminal: () => () => {},
        reconnect: async () => {},
        markSeen: async () => {},
        setActiveTerminal: async () => {},
        getSettings: async () => structuredClone(herdrSettings),
        saveSettings: async (patch: Partial<HerdrSettings>) => {
          Object.assign(herdrSettings, patch)
          return structuredClone(herdrSettings)
        },
        addMachine: async () => ({ ok: true }),
        removeMachine: async () => ({ ok: true }),
        onTranscriptUpdate: () => () => {},
        onLivePreview: () => () => {},
        onReplySuggestions: () => () => {},
        onStepSummary: () => () => {},
        onQueueUpdate: () => () => {},
        listArchivedChats: async () => [],
        listWorktrees: async () => ({ isGitRepo: false, worktrees: [] }),
      } as unknown as DesktopBridge['herdr'],
      mobileBridge: {
        getState: async () => structuredClone(mobileState),
        refresh: async () => structuredClone(mobileState),
        setEnabled: async (enabled) => {
          mobileState = {
            ...mobileState,
            enabled,
            status: enabled ? 'running' : 'stopped',
          }
          for (const fn of mobileListeners) fn(mobileState)
          return structuredClone(mobileState)
        },
        enableTailscale: async () => structuredClone(mobileState),
        disableTailscale: async () => structuredClone(mobileState),
        rotateToken: async () => structuredClone(mobileState),
        saveNotifications: async (patch) => {
          mobileState = {
            ...mobileState,
            notifications: {
              ...mobileState.notifications,
              barkEnabled:
                patch.barkEnabled ?? mobileState.notifications.barkEnabled,
              larkEnabled:
                patch.larkEnabled ?? mobileState.notifications.larkEnabled,
            },
          }
          for (const fn of mobileListeners) fn(mobileState)
          return structuredClone(mobileState)
        },
        testBark: async () => ({ ok: true }),
        testLark: async () => ({ ok: true }),
        onState: (listener) => {
          mobileListeners.add(listener)
          return () => mobileListeners.delete(listener)
        },
      },
      modelsConfig: {
        getState: async () => ({
          folder: '/fixture/.vela',
          files: {
            config: '/fixture/.vela/config.json',
            auth: '/fixture/.vela/auth.json',
          },
          model: 'anthropic/claude-sonnet-4-5',
          thinkingLevel: 'medium',
          utilityModel: null,
          defaultDriver: 'vela',
          providers: settings.providers,
        }),
        setUtilityModel: async () => ({
          folder: '/fixture/.vela',
          files: {
            config: '/fixture/.vela/config.json',
            auth: '/fixture/.vela/auth.json',
          },
          model: 'anthropic/claude-sonnet-4-5',
          thinkingLevel: 'medium',
          utilityModel: 'off',
          defaultDriver: 'vela',
          providers: settings.providers,
        }),
      } as unknown as DesktopBridge['modelsConfig'],
      integrations: {
        getSnapshot: async () => {
          await new Promise((resolve) => setTimeout(resolve, 180))
          return {
            intelligentUi: {
              available: true,
              bundledPath: '/fixture/SKILL.md',
              bundledHash: 'abc1234567890',
              bundledShortHash: 'abc12345',
              shared: {
                path: '/fixture/.agents/skills/intelligent-ui',
                state: 'installed',
                managed: true,
                installedHash: 'abc1234567890',
                actions: ['remove'],
              },
              engines: [],
              hasOutdatedManaged: false,
            },
            hooks: {
              agy: {
                state: 'installed',
                path: '/fixture/.gemini/config/plugins/vela-desktop-host',
                pluginVersion: '1.0.0',
                installedVersion: '1.0.0',
              },
              external: [],
              hasOutdatedManaged: false,
            },
            openArtifacts: {
              runtimeVersion: '0.32.1',
              available: true,
              agents: [],
            },
            projectMcp: {
              id: 'vela-project-mcp',
              isolationMode: 'per-session',
              sessionDirMode: '0700',
              secretFileMode: '0600',
              sessionRootPath: '/fixture/.vela/projects-sessions',
              touchesGlobalConfig: false,
              engines: [
                {
                  id: 'claude',
                  title: 'Claude Code',
                  mechanism: 'claude-mcp-config',
                  flagSummary: '--mcp-config <session>/claude-mcp.json',
                  touchesGlobalConfig: false,
                },
              ],
            },
            hostContextPreview: 'Vela Desktop host context preview',
            cliLauncher: null,
            managedScripts: [],
            badge: { outdatedCount: 0, brokenCount: 0, items: [] },
          }
        },
        getBadge: async () => ({
          outdatedCount: 0,
          brokenCount: 0,
          items: [],
        }),
      } as unknown as DesktopBridge['integrations'],
    }

    Object.defineProperty(window, 'vela', {
      configurable: true,
      writable: true,
      value: { ...(window.vela ?? {}), ...bridge },
    })
  }, seed)
}

describe('Global Settings Shell E2E', () => {
  test('navigates 3-cluster 7-tab shell, bilingual Cmd/Ctrl+F search with disclosure expansion, 208px controls, decoupled HC, dual-state Mobile Bridge, and honest About', async () => {
    const init = await installSettingsShellBridge(page)
    try {
      await page.setViewportSize({ width: 1280, height: 860 })
      await openRenderer()

      // 1. Open Appearance directly via ThemePopover "Appearance & Theme"
      const sidebar = page.getByLabel('Sidebar')
      await sidebar
        .getByRole('button', { name: 'Appearance', exact: true })
        .click()
      const popover = page.getByRole('dialog', { name: 'Appearance switcher' })
      await popover.waitFor()
      await popover
        .getByRole('button', { name: 'Appearance & Theme', exact: true })
        .click()
      await popover.waitFor({ state: 'hidden' })
      await page.locator('[data-settings-appearance="true"]').waitFor()

      // 2. Verify 3 clusters, 7 tabs, and gliding NavPill
      const nav = page.locator('nav[aria-label="Settings sections"]')
      expect(await nav.locator('[data-settings-cluster]').count()).toBe(3)
      expect(await nav.locator('[data-settings-tab]').count()).toBe(7)
      expect(await nav.locator('[data-nav-pill="true"]').count()).toBe(1)

      // Unified 208px control width on Appearance Theme mode control
      const themeModeWidth = await page
        .locator('#row-theme-mode [role="radiogroup"]')
        .evaluate((el) => Math.round(el.getBoundingClientRect().width))
      expect(themeModeWidth).toBeGreaterThanOrEqual(204)
      expect(themeModeWidth).toBeLessThanOrEqual(212)

      // Custom OKLCH disclosure starts collapsed
      const oklchTrigger = page.locator('#row-custom-accent button').first()
      expect(await oklchTrigger.getAttribute('aria-expanded')).toBe('false')

      // 3. Cmd/Ctrl+F focuses search; bilingual search jumps, expands collapsed OKLCH disclosure, highlights row, and Esc clears
      await page.keyboard.press(`${mod}+f`)
      const searchInput = page.locator('[data-settings-search="true"]')
      expect(
        await searchInput.evaluate((el) => el === document.activeElement),
      ).toBe(true)

      await searchInput.fill('oklch')
      // Use type="text" so Chromium never renders a native blue ::-webkit-search-cancel-button beside Vela's <X />.
      expect(await searchInput.getAttribute('type')).toBe('text')
      await page
        .getByRole('button', { name: 'Clear settings search', exact: true })
        .waitFor()
      const results = page.locator('[data-settings-search-results="true"]')
      await results.waitFor()
      await results.getByRole('button').first().click()
      await results.waitFor({ state: 'hidden' })
      expect(await oklchTrigger.getAttribute('aria-expanded')).toBe('true')
      expect(
        await page
          .locator('#row-custom-accent')
          .getAttribute('data-search-hit'),
      ).toBe('true')

      // Chinese query works even while UI is in English, and Escape clears input
      await searchInput.fill('高对比度')
      await results.waitFor()
      await page.keyboard.press('Escape')
      await results.waitFor({ state: 'hidden' })
      expect(await searchInput.inputValue()).toBe('')

      // Jump via Chinese search directly to High contrast mode on General & verify decoupling from Dark mode
      await searchInput.fill('高对比度')
      await results.getByRole('button').first().click()
      await page.locator('#row-high-contrast').waitFor()
      expect(
        await page
          .locator('#row-language [data-language-reel="true"]')
          .evaluate((el) => Math.round(el.getBoundingClientRect().width)),
      ).toBe(208)

      const hcSwitch = page.locator('[data-high-contrast-switch="true"]')
      await hcSwitch.click()
      await page.waitForFunction(
        () => document.documentElement.dataset.theme === 'high-contrast',
      )
      // Switching High contrast off restores the prior non-HC mode (`dark`)
      await hcSwitch.click()
      await page.waitForFunction(
        () => document.documentElement.dataset.theme === 'dark',
      )

      // 4. Notifications: positive Notification sounds toggle inverts notificationsMuted & Bark/Lark start collapsed
      await nav.locator('[data-settings-tab="notifications"]').click()
      await page.locator('[data-settings-notifications="true"]').waitFor()
      const soundSwitch = page.locator(
        '[data-notification-sounds-switch="true"]',
      )
      expect(await soundSwitch.getAttribute('aria-checked')).toBe('true')
      await soundSwitch.click()
      expect(await soundSwitch.getAttribute('aria-checked')).toBe('false')
      const lastPref = await page.evaluate(
        () => window.__settingsShellTest?.savedPrefs.at(-1) ?? null,
      )
      expect(lastPref).toEqual({ notificationsMuted: true })
      expect(
        await page
          .locator('#row-bark button')
          .first()
          .getAttribute('aria-expanded'),
      ).toBe('false')
      expect(
        await page
          .locator('#row-lark button')
          .first()
          .getAttribute('aria-expanded'),
      ).toBe('false')

      // 5. Agents & Models: zero defaultDriver UI, collapsed Unix socket disclosure expands to copy socket path
      await nav.locator('[data-settings-tab="agents"]').click()
      await page.locator('[data-settings-agents="true"]').waitFor()
      expect(await page.locator('[data-engine-id]').count()).toBe(0)
      const socketToggle = page
        .locator('#row-herdr-runtime button[aria-expanded]')
        .first()
      expect(await socketToggle.getAttribute('aria-expanded')).toBe('false')
      await socketToggle.click()
      expect(await socketToggle.getAttribute('aria-expanded')).toBe('true')
      await page.getByText('/tmp/herdr-test.sock', { exact: true }).waitFor()

      // 6. Devices & Mobile: unpaired renders 3-step setup rail -> paired transitions to calm summary + collapsed pairing
      await nav.locator('[data-settings-tab="devices"]').click()
      await page.locator('[data-settings-devices="true"]').waitFor()
      await page.locator('[data-mobile-stepper="true"]').waitFor()
      expect(
        await page.locator('[data-mobile-paired-summary="true"]').count(),
      ).toBe(0)

      await page.evaluate(() => {
        window.__settingsShellTest?.setMobileBridgeState({
          enabled: true,
          status: 'running',
          connectedClients: 1,
          endpoint: 'https://test-mac.tail.ts.net',
          endpointVia: 'tailscale-serve',
          pairingUri: 'vela://pair?host=test-mac.tail.ts.net',
          tailscale: {
            status: 'connected',
            httpsUrl: 'https://test-mac.tail.ts.net',
            httpsPort: 443,
            canDisable: true,
          },
        })
      })
      await page.locator('[data-mobile-paired-summary="true"]').waitFor()
      const pairingDisclosure = page
        .locator('[data-mobile-paired-summary="true"] button[aria-expanded]')
        .first()
      expect(await pairingDisclosure.getAttribute('aria-expanded')).toBe(
        'false',
      )

      // 7. About & Data: switching tabs from a scrolled pane resets scrollTop to 0 so colophon is never clipped,
      // inline links render, zero fake Running service, 4 storage paths, collapsible Runtime diagnostics + copy.
      await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>(
          '[data-settings-page="true"], .overflow-y-auto',
        )
        if (scroller) scroller.scrollTop = 320
      })
      await nav.locator('[data-settings-tab="about"]').click()
      await page.locator('[data-settings-about="true"]').waitFor()
      const aboutScrollTop = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>(
          '[data-settings-page="true"]',
        )
        return scroller?.scrollTop ?? -1
      })
      expect(aboutScrollTop).toBe(0)
      const aboutText = await page
        .locator('[data-settings-about="true"]')
        .innerText()
      expect(aboutText).toContain('velab.si')
      expect(aboutText).toContain('GitHub')
      expect(aboutText).not.toContain('Running service')
      expect(aboutText).not.toContain('Not running')
      expect(aboutText).not.toContain('An AI coworker for your group chat.')

      const runtimeToggle = page
        .locator('#row-runtime button[aria-expanded]')
        .first()
      expect(await runtimeToggle.getAttribute('aria-expanded')).toBe('false')
      await runtimeToggle.click()
      expect(await runtimeToggle.getAttribute('aria-expanded')).toBe('true')
      await page
        .getByRole('button', { name: 'Copy diagnostics', exact: true })
        .click()
      const copied = await page.evaluate(
        () => window.__settingsShellTest?.copied ?? [],
      )
      expect(copied.at(-1)).toContain('Vela Desktop 0.14.30')
      expect(copied.at(-1)).not.toContain('Service:')

      // 8. Entering search results from a scrolled pane resets scrollTop to 0, async SettingsIntegrations
      // search jump waits via MutationObserver & highlights target, and jumping to vela-project-mcp & host-context
      // auto-expands their disclosures cleanly in-place on Integrations.
      await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>(
          '[data-settings-page="true"]',
        )
        if (scroller) scroller.scrollTop = 260
      })
      await searchInput.fill('intelligent-ui')
      await results.waitFor()
      const searchScrollTop = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>(
          '[data-settings-page="true"]',
        )
        return scroller?.scrollTop ?? -1
      })
      expect(searchScrollTop).toBe(0)
      await results.locator('[data-search-result-row="row-skill-iui"]').click()
      await page
        .locator(
          '[data-integrations-intelligent-ui="true"][data-search-hit="true"]',
        )
        .waitFor({ timeout: 4_000 })
      await searchInput.fill('vela-project-mcp')
      await results
        .locator('[data-search-result-row="row-project-mcp"]')
        .click()
      await page.locator('#row-project-mcp[data-search-hit="true"]').waitFor()
      await page.locator('[data-project-mcp-engine="claude"]').waitFor()
      await searchInput.fill('host context')
      await results
        .locator('[data-search-result-row="row-host-context"]')
        .click()
      await page.locator('#row-host-context[data-search-hit="true"]').waitFor()
      await page.locator('[data-integration-hook="agy"]').waitFor()

      // Toggling host-context Switch during async snapshot refresh disables controls cleanly and never freezes busyKey.
      const hostContextSwitch = page.locator(
        '[data-host-context-switch="true"]',
      )
      await hostContextSwitch.click()
      await page.locator('[data-integrations-toast="notice"]').waitFor()
      await page.waitForFunction(
        () =>
          !(
            document.querySelector<HTMLButtonElement>(
              '[data-host-context-switch="true"]',
            )?.disabled ?? true
          ),
      )
      // Toggling a second time proves busyKey cleared cleanly without deadlock.
      await hostContextSwitch.click()
      await page.waitForFunction(
        () =>
          !(
            document.querySelector<HTMLButtonElement>(
              '[data-host-context-switch="true"]',
            )?.disabled ?? true
          ),
      )

      // 9. Responsive collapse at <= 900px stacks cleanly without horizontal overflow
      await page.setViewportSize({ width: 820, height: 860 })
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      )
      expect(overflow).toBeLessThanOrEqual(2)
    } finally {
      await init.dispose()
      await page.setViewportSize({ width: 1280, height: 860 })
    }
  }, 35_000)
})
