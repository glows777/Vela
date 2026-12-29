import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildAppPaletteItems } from '../src/renderer/frame/app-palette.ts'
import { Sidebar } from '../src/renderer/frame/sidebar.tsx'
import { applyLocalePreference, I18nProvider } from '../src/renderer/i18n.tsx'
import {
  getIntegrationsAttentionCount,
  syncIntegrationsBadge,
} from '../src/renderer/settings/integrations-badge-store.ts'
import { SettingsAgents } from '../src/renderer/settings/settings-agents.tsx'
import {
  CliLauncherSection,
  HostHooksSection,
  ManagedScriptsSection,
} from '../src/renderer/settings/settings-integrations-hooks.tsx'
import { ManagedMcpSection } from '../src/renderer/settings/settings-integrations-mcp.tsx'
import { HostContextPromptSection } from '../src/renderer/settings/settings-integrations-prompt.tsx'
import { formatUpdateItemLabel } from '../src/renderer/settings/settings-integrations-shared.tsx'
import { ManagedSkillSection } from '../src/renderer/settings/settings-integrations-skill.tsx'
import {
  SettingsPage,
  type SettingsSection,
} from '../src/renderer/settings/settings-page.tsx'
import { Terminal } from '../src/renderer/settings/terminal.tsx'
import type { SettingsState } from '../src/shared/bridge.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'
import type {
  DesktopEngineHooksSnapshot,
  IntelligentUiSkillReasonCode,
  IntelligentUiSkillSnapshot,
  ManagedInternalScriptItem,
  ProjectMcpIntegrationMetadata,
} from '../src/shared/integrations.ts'
import type {
  OpenArtifactsAgentIntegrationsSnapshot,
  OpenArtifactsStatus,
} from '../src/shared/open-artifacts.ts'
import { FINAL_PLUMBING_DENYLIST } from './fixtures/artifacts-final-samples.ts'

const ALL_SKILL_REASON_CODES: readonly IntelligentUiSkillReasonCode[] = [
  'unsafe_parent',
  'inspect_failed',
  'unmanaged_entry',
  'missing_skill_file',
  'unreadable_dir',
  'locally_modified',
  'extra_files',
  'external_current',
  'external_outdated',
  'external_unavailable',
  'shared_blocked',
  'native_shared',
  'shared_outdated',
  'linked_shared',
  'linked_outdated',
  'linked_external_outdated',
  'external_symlink_current',
  'external_symlink_outdated',
  'external_symlink_unmanaged',
]

const SAMPLE_SETTINGS: SettingsState = {
  folder: '/Users/test/.vela',
  homeDir: '/Users/test',
  files: {
    config: '/Users/test/.vela/config.json',
    auth: '/Users/test/.vela/auth.json',
  },
  locale: 'en',
  theme: 'light',
  chatTextSize: 'default',
  stopDaemonOnQuit: false,
  lark: { enabled: false, configured: false, chats: [] },
  model: 'anthropic/claude-sonnet-4-5',
  providers: [],
}

const SAMPLE_SKILL_SNAPSHOT: IntelligentUiSkillSnapshot = {
  available: true,
  bundledPath: '/app/examples/skills/intelligent-ui/SKILL.md',
  bundledHash: 'abcdef1234567890',
  bundledShortHash: 'abcdef12',
  shared: {
    path: '/Users/test/.agents/skills/intelligent-ui',
    state: 'outdated',
    managed: true,
    installedHash: '1111111111111111',
    installedAppVersion: '0.14.26',
    actions: ['update', 'remove'],
  },
  engines: [
    {
      id: 'vela',
      title: 'Vela',
      path: '/Users/test/.agents/skills/intelligent-ui',
      nativeShared: true,
      state: 'outdated',
      managed: true,
      actions: ['update'],
      reasonCode: 'shared_outdated',
    },
    {
      id: 'claude',
      title: 'Claude Code',
      path: '/Users/test/.claude/skills/intelligent-ui',
      nativeShared: false,
      state: 'external_outdated',
      managed: false,
      actions: ['replace'],
      reasonCode: 'external_outdated',
    },
  ],
  hasOutdatedManaged: true,
}

const SAMPLE_HOOKS_SNAPSHOT: DesktopEngineHooksSnapshot = {
  agy: {
    state: 'outdated',
    path: '/Users/test/.gemini/config/plugins/vela-desktop-host',
    pluginVersion: '1.2.0',
    installedVersion: '1.0.0',
  },
  external: [
    {
      id: 'claude',
      title: 'Claude Code',
      path: '/Users/test/.claude/settings.json',
      state: 'absent',
      diff: '--- a/settings.json\n+++ b/settings.json\n+{"hooks":{}}',
      actions: ['install'],
    },
    {
      id: 'codex',
      title: 'Codex',
      path: '/Users/test/.codex/hooks.json',
      state: 'installed',
      diff: '',
      actions: ['remove'],
    },
  ],
  hasOutdatedManaged: true,
}

const SAMPLE_OA_SNAPSHOT: OpenArtifactsAgentIntegrationsSnapshot = {
  runtimeVersion: '0.32.1',
  available: true,
  agents: [
    {
      id: 'vela',
      title: 'Vela',
      found: true,
      state: 'not_installed',
      version: null,
      actions: ['install'],
    },
    {
      id: 'antigravity',
      title: 'Antigravity',
      found: true,
      state: 'outdated',
      version: '0.31.0',
      actions: ['update', 'uninstall'],
    },
  ],
}

const SAMPLE_PROJECT_MCP: ProjectMcpIntegrationMetadata = {
  id: 'vela-project-mcp',
  isolationMode: 'per-session',
  sessionDirMode: '0700',
  secretFileMode: '0600',
  sessionRootPath: '/Users/test/.vela/projects-sessions',
  touchesGlobalConfig: false,
  engines: [
    {
      id: 'claude',
      title: 'Claude Code',
      mechanism: 'claude-mcp-config',
      flagSummary: '--mcp-config <session>/claude-mcp.json',
      touchesGlobalConfig: false,
    },
    {
      id: 'agy',
      title: 'Antigravity',
      mechanism: 'agy-add-dir',
      flagSummary: '--add-dir <session>/.agents/plugins/vela-project',
      touchesGlobalConfig: false,
    },
    {
      id: 'codex',
      title: 'Codex',
      mechanism: 'codex-config-override',
      flagSummary: '-c mcp_servers.vela-project=...',
      touchesGlobalConfig: false,
    },
    {
      id: 'pi',
      title: 'pi',
      mechanism: 'extension-mcp-ts',
      flagSummary: '-e <session>/mcp.ts',
      touchesGlobalConfig: false,
    },
    {
      id: 'vela',
      title: 'Vela CLI',
      mechanism: 'extension-mcp-ts',
      flagSummary: '-e <session>/mcp.ts',
      touchesGlobalConfig: false,
    },
  ],
}

const SAMPLE_SERVICE_STATUS: OpenArtifactsStatus = {
  state: 'connected',
  version: '0.32.1',
  daemonUrl: 'http://127.0.0.1:4800',
  features: ['embed', 'wake'],
  embedOrigins: [],
}

const SAMPLE_SCRIPTS: ManagedInternalScriptItem[] = [
  {
    id: 'pi-telemetry',
    path: '/Users/test/.vela/desktop/vela-pi-telemetry.mjs',
    exists: true,
    sizeBytes: 2048,
  },
  {
    id: 'herdr-shell-rest',
    path: '/Users/test/Library/Application Support/Vela/vela-rest.sh',
    exists: false,
    sizeBytes: null,
  },
]

const noop = () => {}

afterEach(() => {
  applyLocalePreference('en', 'en', false)
  syncIntegrationsBadge({ outdatedCount: 0, brokenCount: 0, items: [] })
})

describe('Settings › Integrations UI & badge store', () => {
  test('renders localized copy for all 19 IntelligentUiSkillReasonCode values in en and zh-Hans', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')

    for (const code of ALL_SKILL_REASON_CODES) {
      const snapshot: IntelligentUiSkillSnapshot = {
        ...SAMPLE_SKILL_SNAPSHOT,
        shared: { ...SAMPLE_SKILL_SNAPSHOT.shared, reasonCode: code },
        engines: [],
      }
      const enHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(ManagedSkillSection, {
            skillId: 'intelligent-ui',
            snapshot,
            busyKey: null,
            anyBusy: false,
            onAction: noop,
            onRequestReplace: noop,
            t: tEn,
          }),
        ),
      )
      applyLocalePreference('zh-Hans', 'zh-Hans', false)
      const zhHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(ManagedSkillSection, {
            skillId: 'intelligent-ui',
            snapshot,
            busyKey: null,
            anyBusy: false,
            onAction: noop,
            onRequestReplace: noop,
            t: tZh,
          }),
        ),
      )
      applyLocalePreference('en', 'en', false)
      expect(enHtml).toContain('data-skill-target="shared"')
      expect(zhHtml).not.toBe(enHtml)
      expect(zhHtml).not.toContain('settings.integrations.skill.reason.')
      if (code === 'locally_modified') {
        expect(enHtml).not.toContain('use Replace')
        expect(zhHtml).not.toContain('替换')
      }
    }
  })

  test('computes attention count and renders quiet Sidebar dot & Settings nav count pill', () => {
    const badge = {
      outdatedCount: 2,
      brokenCount: 1,
      items: [
        {
          id: 'skill:shared',
          category: 'intelligent-ui' as const,
          state: 'outdated' as const,
        },
        {
          id: 'hook:agy',
          category: 'hooks' as const,
          state: 'outdated' as const,
        },
        {
          id: 'oa:antigravity',
          category: 'open-artifacts' as const,
          state: 'broken' as const,
        },
      ],
    }
    expect(getIntegrationsAttentionCount(badge)).toBe(3)
    syncIntegrationsBadge(badge)

    const sidebarHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(Sidebar, {
          projects: [],
          sessions: {},
          connections: {},
          current: 'home',
          onHome: noop,
          onRoutines: noop,
          onMemory: noop,
          onProject: noop,
          onSettings: noop,
          onLarkSettings: noop,
          newSessionShortcut: '⌘N',
          paletteShortcut: '⌘K',
          settingsShortcut: '⌘,',
          onNewSession: noop,
          onOpenPalette: noop,
          onNewProject: noop,
        }),
      ),
    )
    expect(sidebarHtml).toContain('data-settings-integrations-dot="true"')
    expect(sidebarHtml).toContain('3 local integration updates available')

    const settingsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsPage, {
          settings: SAMPLE_SETTINGS,
          requestedSection: { section: 'integrations', seq: 1 },
        }),
      ),
    )
    expect(settingsHtml).toContain('data-integrations-nav-badge="3"')
    expect(settingsHtml).toContain('data-settings-integrations="true"')

    // Clearing the badge removes both indicators immediately.
    syncIntegrationsBadge({ outdatedCount: 0, brokenCount: 0, items: [] })
    const clearedSidebarHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(Sidebar, {
          projects: [],
          sessions: {},
          connections: {},
          current: 'home',
          onHome: noop,
          onRoutines: noop,
          onMemory: noop,
          onProject: noop,
          onSettings: noop,
          onLarkSettings: noop,
          newSessionShortcut: '⌘N',
          paletteShortcut: '⌘K',
          settingsShortcut: '⌘,',
          onNewSession: noop,
          onOpenPalette: noop,
          onNewProject: noop,
        }),
      ),
    )
    expect(clearedSidebarHtml).not.toContain('data-settings-integrations-dot')
  })

  test('renders all 4 Integrations groups cleanly in en and zh-Hans with zero plumbing leaks', () => {
    for (const locale of ['en', 'zh-Hans'] as const) {
      applyLocalePreference(locale, locale, false)
      const t = createTranslator(locale)
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(ManagedSkillSection, {
            skillId: 'intelligent-ui',
            snapshot: {
              ...SAMPLE_SKILL_SNAPSHOT,
              engines: [
                ...SAMPLE_SKILL_SNAPSHOT.engines,
                {
                  id: 'pi',
                  title: 'pi',
                  path: '/Users/test/.pi/agent/skills/intelligent-ui',
                  nativeShared: false,
                  state: 'absent',
                  managed: false,
                  actions: ['install'],
                },
              ],
            },
            busyKey: null,
            anyBusy: false,
            onAction: noop,
            onInstallMissing: noop,
            onRequestReplace: noop,
            onReveal: noop,
            t,
          }),
          createElement(ManagedMcpSection, {
            serviceStatus: SAMPLE_SERVICE_STATUS,
            syncedCardsCount: 2,
            serviceBusyAction: null,
            canReconnectService: true,
            onReconnectService: noop,
            openArtifacts: SAMPLE_OA_SNAPSHOT,
            projectMcp: SAMPLE_PROJECT_MCP,
            busyKey: null,
            anyBusy: false,
            onOpenArtifactsAction: noop,
            onInstallMissingOpenArtifacts: noop,
            t,
          }),
          createElement(HostContextPromptSection, {
            injectHostContext: true,
            onToggleHostContext: noop,
            agy: SAMPLE_HOOKS_SNAPSHOT.agy,
            hostContextPreview: 'Vela Desktop host context preview text.',
            busyKey: null,
            anyBusy: false,
            onHookAction: noop,
            defaultOpen: true,
            t,
          }),
          createElement(HostHooksSection, {
            hooks: SAMPLE_HOOKS_SNAPSHOT,
            busyKey: null,
            anyBusy: false,
            onAction: noop,
            defaultOpen: true,
            t,
          }),
          createElement(CliLauncherSection, {
            status: null,
            busyKey: null,
            anyBusy: false,
            onAction: noop,
            t,
          }),
          createElement(ManagedScriptsSection, {
            scripts: SAMPLE_SCRIPTS,
            onReveal: noop,
            t,
          }),
        ),
      )

      expect(html).toContain('data-integrations-intelligent-ui="true"')
      expect(html).not.toContain('data-integrations-vela-project="true"')
      expect(html).toContain('data-iui-chip="claude"')
      expect(html).toContain('data-iui-switch="pi"')
      expect(html).toContain('data-iui-link-missing="true"')
      expect(html).toContain('data-skill-state="external_outdated"')
      expect(html).toContain('data-settings-artifacts="true"')
      expect(html).toContain('data-settings-artifacts-agents="true"')
      expect(html).toContain('data-oa-chip="vela"')
      expect(html).toContain('data-integrations-project-mcp="true"')
      expect(html).toContain('vela-project-mcp')
      expect(html).toContain('data-settings-herdr-host-context="true"')
      expect(html).toContain('data-host-context-switch="true"')
      expect(html).toContain('data-integration-hook="agy"')
      expect(html).toContain('v1.0.0 → v1.2.0')
      expect(html).toContain('data-integrations-hooks="true"')
      expect(html).toContain('data-exthook-switch="claude"')
      expect(html).toContain('data-integrations-cli="true"')
      expect(html).toContain('data-integrations-managed-scripts="true"')
      // Collapsed by default: individual script rows stay hidden until expanded.
      expect(html).toContain('aria-expanded="false"')
      expect(html).not.toContain('data-managed-script=')

      for (const forbidden of FINAL_PLUMBING_DENYLIST) {
        expect(html).not.toContain(forbidden)
      }
    }
  })

  test('removes cross-tab redirect stubs across Agents & Models, Terminal, and Integrations', () => {
    const t = createTranslator('en')
    const agentsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsAgents, { settings: SAMPLE_SETTINGS }),
      ),
    )
    expect(agentsHtml).toContain('data-settings-agents="true"')
    expect(agentsHtml).not.toContain('data-herdr-integrations-link')
    expect(agentsHtml).not.toContain('data-settings-agy-host-hook')
    expect(agentsHtml).not.toContain('data-engine-id=')

    const promptHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(HostContextPromptSection, {
          injectHostContext: true,
          onToggleHostContext: noop,
          agy: SAMPLE_HOOKS_SNAPSHOT.agy,
          hostContextPreview: 'Vela Desktop host context',
          busyKey: null,
          anyBusy: false,
          onHookAction: noop,
          defaultOpen: true,
          t,
        }),
      ),
    )
    expect(promptHtml).toContain('data-settings-herdr-host-context="true"')
    expect(promptHtml).toContain('data-integration-hook="agy"')
    expect(promptHtml).not.toContain('Open Herdr')

    const terminalHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(Terminal, {
          settings: SAMPLE_SETTINGS,
          onUpdate: noop,
        }),
      ),
    )
    expect(terminalHtml).not.toContain('data-general-cli-integrations-link')
  })

  test('routes legacy SettingsSection aliases cleanly to canonical 7-tab panes', () => {
    const aliasChecks: Array<[SettingsSection, string]> = [
      ['herdr', 'data-settings-agents="true"'],
      ['models', 'data-settings-agents="true"'],
      ['mobile', 'data-settings-devices="true"'],
      ['artifacts', 'data-settings-integrations="true"'],
      ['logs', 'data-settings-about="true"'],
    ]
    for (const [legacySection, marker] of aliasChecks) {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(SettingsPage, {
            settings: SAMPLE_SETTINGS,
            requestedSection: { section: legacySection, seq: 1 },
          }),
        ),
      )
      expect(html).toContain(marker)
    }
  })

  test('exposes cmd:settings-integrations in Command Palette across en and zh-Hans', () => {
    let opened: SettingsSection | null = null
    for (const locale of ['en', 'zh-Hans'] as const) {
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
        openGeneralSettings: noop,
        openSettingsSection: (section) => {
          opened = section
        },
        setTheme: noop,
      })
      const cmd = items.find((item) => item.id === 'cmd:settings-integrations')
      expect(cmd).toBeDefined()
      cmd?.onSelect()
      expect(opened).toBe('integrations')
    }
  })

  test('formats Update all failure labels without raw IDs or plumbing terms across en and zh-Hans', () => {
    const fullSnapshot = {
      intelligentUi: SAMPLE_SKILL_SNAPSHOT,
      hooks: SAMPLE_HOOKS_SNAPSHOT,
      openArtifacts: SAMPLE_OA_SNAPSHOT,
      projectMcp: {
        id: 'vela-project-mcp' as const,
        isolationMode: 'per-session' as const,
        sessionDirMode: '0700' as const,
        secretFileMode: '0600' as const,
        sessionRootPath: '/Users/test/.vela/projects-sessions',
        touchesGlobalConfig: false as const,
        engines: [],
      },
      hostContextPreview: 'Vela Desktop host context preview',
      cliLauncher: null,
      managedScripts: SAMPLE_SCRIPTS,
      badge: { outdatedCount: 0, brokenCount: 0, items: [] },
    }
    const entries = [
      {
        id: 'intelligent-ui:shared',
        category: 'intelligent-ui' as const,
        ok: false,
        error: 'EACCES',
      },
      {
        id: 'intelligent-ui:claude',
        category: 'intelligent-ui' as const,
        ok: false,
        error: 'EBUSY',
      },
      {
        id: 'hooks:agy',
        category: 'hooks' as const,
        ok: false,
        error: 'EPERM',
      },
      {
        id: 'hooks:claude',
        category: 'hooks' as const,
        ok: false,
        error: 'invalid',
      },
      {
        id: 'open-artifacts:antigravity',
        category: 'open-artifacts' as const,
        ok: false,
        error: 'network error',
      },
    ]

    for (const locale of ['en', 'zh-Hans'] as const) {
      const t = createTranslator(locale)
      const labels = entries.map((entry) =>
        formatUpdateItemLabel(entry, fullSnapshot, t),
      )
      expect(labels[0]).toBe(locale === 'en' ? 'Shared source' : '共享源目录')
      expect(labels[1]).toBe('Claude Code')
      expect(labels[4]).toBe('Antigravity')
      for (const label of labels) {
        expect(label).not.toContain(':')
        for (const forbidden of FINAL_PLUMBING_DENYLIST) {
          expect(label).not.toContain(forbidden)
        }
      }
    }
  })

  test('handles disabled Open Artifacts, same-version outdated & unmanaged agy hooks, invalid_json, and CLI conflict/error states', () => {
    const t = createTranslator('en')

    const disabledOaHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ManagedMcpSection, {
          serviceStatus: {
            ...SAMPLE_SERVICE_STATUS,
            state: 'disabled',
          },
          syncedCardsCount: 0,
          serviceBusyAction: null,
          canReconnectService: false,
          onReconnectService: noop,
          openArtifacts: {
            runtimeVersion: null,
            available: false,
            agents: [],
            error: 'should stay hidden while disabled',
          },
          projectMcp: SAMPLE_PROJECT_MCP,
          busyKey: null,
          anyBusy: false,
          onOpenArtifactsAction: noop,
          onInstallMissingOpenArtifacts: noop,
          t,
        }),
      ),
    )
    expect(disabledOaHtml).toContain(
      'Unavailable while disabled in this environment.',
    )
    expect(disabledOaHtml).not.toContain('should stay hidden while disabled')

    const sameVerHooksHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(HostContextPromptSection, {
          injectHostContext: true,
          onToggleHostContext: noop,
          agy: {
            state: 'outdated',
            path: '/Users/test/.gemini/config/plugins/vela-desktop-host',
            pluginVersion: '1.2.0',
            installedVersion: '1.2.0',
          },
          hostContextPreview: 'Vela Desktop host context',
          busyKey: null,
          anyBusy: false,
          onHookAction: noop,
          defaultOpen: true,
          t,
        }),
        createElement(HostHooksSection, {
          hooks: {
            agy: {
              state: 'outdated',
              path: '/Users/test/.gemini/config/plugins/vela-desktop-host',
              pluginVersion: '1.2.0',
              installedVersion: '1.2.0',
            },
            external: [
              {
                id: 'claude',
                title: 'Claude Code',
                path: '/Users/test/.claude/settings.json',
                state: 'invalid_json',
                diff: '',
                actions: [],
                error: 'Unexpected token } in JSON',
              },
            ],
            hasOutdatedManaged: true,
          },
          busyKey: null,
          anyBusy: false,
          onAction: noop,
          defaultOpen: true,
          t,
        }),
      ),
    )
    expect(sameVerHooksHtml).toContain('Update available')
    expect(sameVerHooksHtml).not.toContain('v1.2.0 → v1.2.0')
    expect(sameVerHooksHtml).toContain('Invalid JSON')
    expect(sameVerHooksHtml).toContain('Unexpected token } in JSON')

    const unmanagedAgyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(HostContextPromptSection, {
          injectHostContext: true,
          onToggleHostContext: noop,
          agy: {
            state: 'unmanaged',
            path: '/Users/test/.gemini/config/plugins/vela-desktop-host',
            pluginVersion: '1.2.0',
            installedVersion: null,
            detail: 'Parent directory is a symlink.',
          },
          hostContextPreview: 'Vela Desktop host context',
          busyKey: null,
          anyBusy: false,
          onHookAction: noop,
          defaultOpen: true,
          t,
        }),
      ),
    )
    expect(unmanagedAgyHtml).toContain('Parent directory is a symlink.')

    // Host-context Switch respects anyBusy, unavailable Open Artifacts surfaces snapshot.error,
    // and disabled unmanaged skill chips omit misleading "click to replace" copy.
    const busyPromptHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(HostContextPromptSection, {
          injectHostContext: true,
          onToggleHostContext: noop,
          agy: SAMPLE_HOOKS_SNAPSHOT.agy,
          hostContextPreview: 'Vela Desktop host context',
          busyKey: 'skill:intelligent-ui:pi:install',
          anyBusy: true,
          onHookAction: noop,
          t,
        }),
      ),
    )
    expect(busyPromptHtml).toMatch(
      /data-host-context-switch="true"[^>]*disabled=""|disabled=""[^>]*data-host-context-switch="true"/,
    )

    const unavailableOaErrorHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ManagedMcpSection, {
          serviceStatus: SAMPLE_SERVICE_STATUS,
          syncedCardsCount: 0,
          serviceBusyAction: null,
          canReconnectService: true,
          onReconnectService: noop,
          openArtifacts: {
            runtimeVersion: null,
            available: false,
            agents: [],
            error: 'CLI inspection timed out after 5s',
          },
          projectMcp: SAMPLE_PROJECT_MCP,
          busyKey: null,
          anyBusy: false,
          onOpenArtifactsAction: noop,
          onInstallMissingOpenArtifacts: noop,
          t,
        }),
      ),
    )
    expect(unavailableOaErrorHtml).toContain('role="alert"')
    expect(unavailableOaErrorHtml).toContain(
      'CLI inspection timed out after 5s',
    )

    const unmanagedNoReplaceHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ManagedSkillSection, {
          skillId: 'intelligent-ui',
          snapshot: {
            ...SAMPLE_SKILL_SNAPSHOT,
            engines: [
              {
                id: 'claude',
                title: 'Claude Code',
                path: '/Users/test/.claude/skills/intelligent-ui',
                nativeShared: false,
                state: 'unmanaged',
                managed: false,
                actions: [],
                reasonCode: 'unsafe_parent',
              },
            ],
          },
          busyKey: null,
          anyBusy: false,
          onAction: noop,
          onRequestReplace: noop,
          t,
        }),
      ),
    )
    expect(unmanagedNoReplaceHtml).toContain('title="Claude Code: Custom"')
    expect(unmanagedNoReplaceHtml).not.toContain('click to replace')

    const cliConflictHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(CliLauncherSection, {
          status: {
            target: '/Users/test/.local/bin/vela',
            command: '/Applications/Vela.app/Contents/Resources/vela',
            installed: false,
            active: '/opt/homebrew/bin/vela',
            conflict: 'Another vela executable exists at ~/.local/bin/vela.',
          },
          busyKey: null,
          anyBusy: false,
          onAction: noop,
          t,
        }),
      ),
    )
    expect(cliConflictHtml).toContain('Bundled command')
    expect(cliConflictHtml).toContain(
      'Another vela executable exists at ~/.local/bin/vela.',
    )

    const cliErrorHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(CliLauncherSection, {
          status: null,
          error: 'Could not inspect CLI launcher.',
          busyKey: null,
          anyBusy: false,
          onAction: noop,
          t,
        }),
      ),
    )
    expect(cliErrorHtml).toContain('Could not inspect CLI launcher.')
  })
})
