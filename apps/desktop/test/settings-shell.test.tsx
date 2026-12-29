import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildAppPaletteItems } from '../src/renderer/frame/app-palette.ts'
import { applyLocalePreference, I18nProvider } from '../src/renderer/i18n.tsx'
import { About } from '../src/renderer/settings/about.tsx'
import { General } from '../src/renderer/settings/general.tsx'
import { SettingsAgents } from '../src/renderer/settings/settings-agents.tsx'
import { SettingsAppearance } from '../src/renderer/settings/settings-appearance.tsx'
import { SettingsDevices } from '../src/renderer/settings/settings-devices.tsx'
import { SettingsNotifications } from '../src/renderer/settings/settings-notifications.tsx'
import { filterSettingsSearchEntries } from '../src/renderer/settings/settings-search.ts'
import {
  type CanonicalSettingsSection,
  normalizeSettingsSection,
  SETTINGS_CLUSTERS,
  SETTINGS_SECTION_ORDER,
  type SettingsSection,
} from '../src/renderer/settings/settings-section.ts'
import type { SettingsState } from '../src/shared/bridge.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'

const SAMPLE_SETTINGS: SettingsState = {
  folder: '/Users/test/.vela',
  homeDir: '/Users/test',
  files: {
    config: '/Users/test/.vela/config.json',
    auth: '/Users/test/.vela/auth.json',
  },
  locale: 'en',
  theme: 'light',
  themePreset: 'mono',
  chatTextSize: 'default',
  notificationStyle: 'hud',
  notificationsMuted: false,
  keepAwakeWhileAgentsWork: true,
  keepAwakeForMobile: false,
  reduceMotion: false,
  stopDaemonOnQuit: false,
  lark: { enabled: false, configured: false, chats: [] },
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
    logsDir: '/Users/test/Library/Logs/Vela',
    userDataDir: '/Users/test/Library/Application Support/Vela',
  },
}

const noop = () => {}

afterEach(() => {
  applyLocalePreference('en', 'en', false)
})

describe('Global Settings 3-cluster 7-tab IA & alias routing', () => {
  test('organizes 7 canonical tabs into 3 clusters in spec order', () => {
    expect(SETTINGS_CLUSTERS.map((cluster) => cluster.id)).toEqual([
      'preferences',
      'workspace',
      'system',
    ])
    expect(SETTINGS_SECTION_ORDER).toEqual([
      'general',
      'appearance',
      'notifications',
      'agents',
      'devices',
      'integrations',
      'about',
    ])
  })

  test('normalizeSettingsSection maps canonical sections, legacy aliases, and unknown fallbacks', () => {
    const canonical: CanonicalSettingsSection[] = [
      'general',
      'appearance',
      'notifications',
      'agents',
      'devices',
      'integrations',
      'about',
    ]
    for (const section of canonical) {
      expect(normalizeSettingsSection(section)).toBe(section)
    }

    expect(normalizeSettingsSection('herdr')).toBe('agents')
    expect(normalizeSettingsSection('models')).toBe('agents')
    expect(normalizeSettingsSection('mobile')).toBe('devices')
    expect(normalizeSettingsSection('artifacts')).toBe('integrations')
    expect(normalizeSettingsSection('logs')).toBe('about')
    expect(normalizeSettingsSection(undefined)).toBe('general')
    expect(normalizeSettingsSection('legacy-unknown' as SettingsSection)).toBe(
      'general',
    )
  })

  test('filterSettingsSearchEntries matches bilingual en + zh-Hans + mixed tokens across all 7 tabs', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    expect(filterSettingsSearchEntries('', tEn)).toEqual([])
    expect(filterSettingsSearchEntries('   ', tZh)).toEqual([])
    expect(filterSettingsSearchEntries('nonexistent-xyz-999', tEn)).toEqual([])

    const checks: Array<{
      query: string
      locale: 'en' | 'zh-Hans'
      t: ReturnType<typeof createTranslator>
      expectedSection: CanonicalSettingsSection
      expectedRowId: string
    }> = [
      {
        query: 'high contrast',
        locale: 'en',
        t: tEn,
        expectedSection: 'general',
        expectedRowId: 'row-high-contrast',
      },
      {
        query: '防休眠',
        locale: 'zh-Hans',
        t: tZh,
        expectedSection: 'general',
        expectedRowId: 'row-awake-agents',
      },
      {
        query: 'oklch',
        locale: 'en',
        t: tEn,
        expectedSection: 'appearance',
        expectedRowId: 'row-custom-accent',
      },
      {
        query: '对话字号',
        locale: 'zh-Hans',
        t: tZh,
        expectedSection: 'appearance',
        expectedRowId: 'row-chat-size',
      },
      {
        query: 'bark',
        locale: 'en',
        t: tEn,
        expectedSection: 'notifications',
        expectedRowId: 'row-bark',
      },
      {
        query: '飞书 webhook',
        locale: 'zh-Hans',
        t: tZh,
        expectedSection: 'notifications',
        expectedRowId: 'row-lark',
      },
      {
        query: 'socket',
        locale: 'en',
        t: tEn,
        expectedSection: 'agents',
        expectedRowId: 'row-herdr-runtime',
      },
      {
        query: '自动休眠',
        locale: 'zh-Hans',
        t: tZh,
        expectedSection: 'agents',
        expectedRowId: 'row-auto-sleep',
      },
      {
        query: 'tailscale',
        locale: 'en',
        t: tEn,
        expectedSection: 'devices',
        expectedRowId: 'row-mobile-bridge',
      },
      {
        query: 'ssh',
        locale: 'en',
        t: tEn,
        expectedSection: 'devices',
        expectedRowId: 'row-machines',
      },
      {
        query: 'artifacts',
        locale: 'en',
        t: tEn,
        expectedSection: 'integrations',
        expectedRowId: 'row-artifacts-svc',
      },
      {
        query: 'vela-project-mcp',
        locale: 'en',
        t: tEn,
        expectedSection: 'integrations',
        expectedRowId: 'row-project-mcp',
      },
      {
        query: '诊断',
        locale: 'zh-Hans',
        t: tZh,
        expectedSection: 'about',
        expectedRowId: 'row-runtime',
      },
    ]

    for (const check of checks) {
      const hits = filterSettingsSearchEntries(check.query, check.t)
      expect(hits.length).toBeGreaterThan(0)
      expect(
        hits.some(
          (hit) =>
            hit.entry.section === check.expectedSection &&
            hit.entry.rowId === check.expectedRowId,
        ),
      ).toBe(true)
    }
  })

  test('Command Palette registers all 7 canonical settings sections in en and zh-Hans', () => {
    const expectedCommands: Array<[string, CanonicalSettingsSection]> = [
      ['cmd:settings', 'general'],
      ['cmd:settings-appearance', 'appearance'],
      ['cmd:settings-notifications', 'notifications'],
      ['cmd:settings-agents', 'agents'],
      ['cmd:settings-devices', 'devices'],
      ['cmd:settings-integrations', 'integrations'],
      ['cmd:settings-about', 'about'],
    ]

    for (const locale of ['en', 'zh-Hans'] as const) {
      const opened: SettingsSection[] = []
      const items = buildAppPaletteItems({
        locale,
        projects: [],
        sessions: {},
        hasSessionsRail: false,
        panelOpen: false,
        sidebarCollapsed: false,
        canInspect: false,
        inspectorOpen: false,
        mod: '⌘',
        shiftMod: '⇧⌘',
        openProjectPage: noop,
        openSession: noop,
        newSession: noop,
        openNewProject: noop,
        goHome: noop,
        goRoutines: noop,
        goMemory: noop,
        toggleSidebar: noop,
        togglePanel: noop,
        toggleInspector: noop,
        openProjectSettings: noop,
        openGeneralSettings: () => opened.push('general'),
        openSettingsSection: (section) => opened.push(section),
        setTheme: noop,
      })

      for (const [id, expectedSection] of expectedCommands) {
        const item = items.find((entry) => entry.id === id)
        expect(item).toBeDefined()
        item!.onSelect()
        expect(opened.at(-1)).toBe(expectedSection)
      }
    }
  })
})

describe('Global Settings redesigned 6 non-Integrations tabs (SSR contracts)', () => {
  test('General hosts Language, merged Power & Wake, and decoupled High Contrast with zero retired stubs', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(General, { settings: SAMPLE_SETTINGS }),
      ),
    )
    expect(html).toContain('id="row-language"')
    expect(html).toContain('id="row-awake-agents"')
    expect(html).toContain('id="row-awake-mobile"')
    expect(html).toContain('id="row-reduced-motion"')
    expect(html).toContain('data-high-contrast-switch="true"')
    expect(html).not.toContain('Stop background service when quitting')
    expect(html).not.toContain('data-general-cli-integrations-link')
  })

  test('Appearance uses 3-way Theme mode, 6 palette cards, collapsed OKLCH disclosure, and Reading/Terminal rows', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsAppearance, { settings: SAMPLE_SETTINGS }),
      ),
    )
    expect(html).toContain('data-settings-appearance="true"')
    expect(html).toContain('id="row-theme-mode"')
    expect(html).toContain('id="row-palette"')
    expect(html).toContain('data-custom-accent-disclosure="true"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('id="row-chat-size"')
    expect(html).toContain('id="row-terminal-app"')
    // High contrast is decoupled from Theme mode (lives in General › Accessibility).
    expect(html).not.toContain('value="high-contrast"')
  })

  test('Notifications uses positive Notification sounds phrasing and collapsed Bark/Lark webhook disclosures', () => {
    const unmutedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsNotifications, {
          settings: { ...SAMPLE_SETTINGS, notificationsMuted: false },
        }),
      ),
    )
    expect(unmutedHtml).toContain('data-settings-notifications="true"')
    expect(unmutedHtml).toContain('Notification sounds')
    expect(unmutedHtml).not.toContain('Mute notification sounds')
    expect(unmutedHtml).toContain('data-notification-sounds-switch="true"')
    expect(unmutedHtml).toContain('aria-checked="true"')
    expect(unmutedHtml).toContain('id="row-bark"')
    expect(unmutedHtml).toContain('id="row-lark"')

    const mutedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsNotifications, {
          settings: { ...SAMPLE_SETTINGS, notificationsMuted: true },
        }),
      ),
    )
    expect(mutedHtml).toContain('aria-checked="false"')
  })

  test('Agents & Models removes Desktop defaultDriver UI and keeps herdr-core socket details collapsed', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsAgents, { settings: SAMPLE_SETTINGS }),
      ),
    )
    expect(html).toContain('data-settings-agents="true"')
    expect(html).toContain('id="row-default-agent"')
    expect(html).toContain('id="row-bypass"')
    expect(html).toContain('id="row-auto-sleep"')
    expect(html).toContain('id="row-vela-model"')
    expect(html).toContain('id="row-utility-model"')
    expect(html).toContain('id="row-herdr-runtime"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('data-engine-id=')
    expect(html).not.toContain('Default engine for chats')
  })

  test('Devices & Mobile renders Remote machines and Mobile Bridge setup rail', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(SettingsDevices, null)),
    )
    expect(html).toContain('data-settings-devices="true"')
    expect(html).toContain('id="row-machines"')
    expect(html).toContain('id="row-mobile-bridge"')
  })

  test('About & Data renders honest colophon links, removes fake Running service line, and collapses diagnostics', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(About, { settings: SAMPLE_SETTINGS }),
      ),
    )
    expect(html).toContain('data-settings-about="true"')
    expect(html).toContain('velab.si')
    expect(html).toContain('GitHub')
    expect(html).not.toContain('An AI coworker for your group chat.')
    expect(html).not.toContain('Running service')
    expect(html).not.toContain('Not running')
    expect(html).toContain('id="row-storage"')
    expect(html).toContain('id="row-runtime"')
    expect(html).toContain('aria-expanded="false"')
  })
})
