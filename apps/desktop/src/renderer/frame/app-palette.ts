import type {
  DesktopPreferences,
  SettingsState,
  ThemeAppearance,
  ThemePreference,
} from '../../shared/bridge.ts'
import type {
  HerdrArchivedChat,
  HerdrSettings,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { hasResumableHerdrSession } from '../../shared/herdr-resume.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import {
  isBridgeTerminalAddress,
  type RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import {
  herdrDisplayTitle,
  herdrEngineTag,
  herdrTerminalTone,
} from '../herdr/herdr-sidebar-model.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'
import {
  buildPastArchivedSearchText,
  isPastSessionChat,
  workspaceLabelForArchivedChat,
} from '../herdr/past-archived-model.ts'
import { formatHerdrCwd } from '../herdr/view-helpers.ts'
import { getLocaleState } from '../i18n.tsx'
import {
  buildProjectsPaletteItems,
  isProjectTerminal,
  type ProjectsPaletteContext,
} from '../projects/projects-palette.ts'
import type { SettingsSection } from '../settings/settings-page.tsx'
import { resolveRenderedThemeMode } from '../theme.ts'
import {
  buildInlineSettingPaletteItems,
  buildThemePresetPaletteItems,
  createPaletteTranslators,
} from './app-palette-inline-settings.ts'
import type { CommandPaletteItem } from './command-palette-model.ts'

export async function resumeHerdrAgentFromPalette(
  address: string,
  openAgent: (address: string, options?: { notice?: string }) => void,
  openResumedAgent?: (terminal: HerdrTerminal, reused: boolean) => void,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const bridge = getHerdrBridge()
  if (!bridge?.resumeTerminal) {
    if (isCurrent()) openAgent(address)
    return
  }
  try {
    const result = await bridge.resumeTerminal(address)
    if (!isCurrent()) return
    if (result.resumed) {
      if (openResumedAgent) {
        openResumedAgent(result.terminal, result.reused)
      } else {
        openAgent(result.terminal.address)
      }
      return
    }
    openAgent(address)
  } catch (cause) {
    if (!isCurrent()) return
    openAgent(address, { notice: errorMessage(cause) })
  }
}

const MAX_FINISHED_AGENTS_IN_PALETTE = 20

function agentPaletteTone(
  terminal: HerdrTerminal,
): 'waiting' | 'running' | 'idle' {
  if (terminal.state !== 'live') return 'idle'
  const tone = herdrTerminalTone(terminal)
  if (tone === 'waiting' || tone === 'running') return tone
  return 'idle'
}

export function buildAppPaletteItems({
  locale = getLocaleState().locale,
  projects,
  remoteHosts,
  openRemoteScreen,
  herdrSnapshot,
  archivedChats,
  activeAgent,
  sidebarCollapsed,
  mod,
  shiftMod,
  openAgent,
  resumeAgent,
  openPastArchived,
  openArchivedChat,
  reopenArchivedChat,
  openNewAgent,
  openCheckoutPr,
  switchPreviousWorktree,
  openAgentInHerdr,
  jumpNextAttentionAgent,
  jumpNextAgent,
  jumpPrevAgent,
  newSession,
  openNewProject,
  goHome,
  goUsage,
  goRoutines,
  goMemory,
  toggleSidebar,
  openGeneralSettings,
  openSettingsSection,
  setTheme,
  appearance,
  updateAppearance,
  settings,
  herdrSettings,
  markDoneAndJumpNext,
  updatePreferences,
  updateHerdrSettings,
}: {
  locale?: SupportedLocale
  projects?: ProjectsPaletteContext
  remoteHosts?: readonly RemoteHostSummary[]
  openRemoteScreen?: (hostId: string) => void
  herdrSnapshot?: HerdrSnapshot
  archivedChats?: readonly HerdrArchivedChat[]
  activeAgent?: HerdrTerminal
  sidebarCollapsed: boolean
  mod: string
  shiftMod: string
  openAgent?: (address: string) => void
  resumeAgent?: (address: string) => void
  openPastArchived?: () => void
  openArchivedChat?: (archiveId: string) => void
  reopenArchivedChat?: (archiveId: string) => void
  openNewAgent?: () => void
  openCheckoutPr?: () => void
  switchPreviousWorktree?: () => void
  openAgentInHerdr?: (address: string) => void
  jumpNextAttentionAgent?: () => void
  jumpNextAgent?: () => void
  jumpPrevAgent?: () => void
  newSession: () => void
  openNewProject: () => void
  goHome: () => void
  goUsage?: () => void
  goRoutines: () => void
  goMemory: () => void
  toggleSidebar: () => void
  openGeneralSettings: () => void
  openSettingsSection: (section: SettingsSection) => void
  setTheme: (theme: ThemePreference) => void
  appearance?: ThemeAppearance
  updateAppearance?: (patch: Partial<ThemeAppearance>) => void
  settings?: SettingsState
  herdrSettings?: HerdrSettings
  markDoneAndJumpNext?: () => void
  updatePreferences?: (patch: Partial<DesktopPreferences>) => void
  updateHerdrSettings?: (patch: Partial<HerdrSettings>) => void
}): CommandPaletteItem[] {
  const { t, tEn, bi } = createPaletteTranslators(locale)

  const projectPalette = buildProjectsPaletteItems({
    locale,
    ctx: projects,
    herdrTerminals: herdrSnapshot?.terminals,
  })

  const herdrConnected = herdrSnapshot?.connection === 'connected'
  const agentItems: CommandPaletteItem[] =
    herdrConnected && herdrSnapshot && openAgent
      ? (() => {
          const standalone = herdrSnapshot.terminals.filter(
            (term) => !isProjectTerminal(term),
          )
          const live = standalone
            .filter((term) => term.state === 'live')
            .sort(
              (a, b) =>
                (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms),
            )
          const finished = standalone
            .filter((term) => term.state !== 'live')
            .sort(
              (a, b) =>
                (b.finished_ms ?? b.status_ms ?? b.created_ms) -
                (a.finished_ms ?? a.status_ms ?? a.created_ms),
            )
            .slice(0, MAX_FINISHED_AGENTS_IN_PALETTE)
          return [...live, ...finished].map((terminal) => {
            const cwd = terminal.foreground?.cwd || terminal.cwd
            const engineTag = herdrEngineTag(terminal)
            const detail = [
              agentDisplayName(engineTag),
              terminal.machine ?? undefined,
              terminal.state !== 'live'
                ? t('common.status.finished')
                : undefined,
              formatHerdrCwd(cwd),
            ]
              .filter(Boolean)
              .join(' · ')
            return {
              id: `agent:${terminal.address}`,
              group: 'Agents' as const,
              label: herdrDisplayTitle(terminal, herdrSnapshot),
              detail,
              iconKind: 'agent' as const,
              agentEngine: engineTag,
              tone: agentPaletteTone(terminal),
              keywords: [
                terminal.address,
                terminal.name ?? '',
                terminal.title,
                engineTag,
                terminal.engine ?? '',
                terminal.machine ?? (locale === 'en' ? 'local' : 'local 本地'),
                cwd,
                terminal.state !== 'live' && hasResumableHerdrSession(terminal)
                  ? bi(
                      tEn('nav.palette.cmd.resumeAgentKeywords'),
                      tEn('nav.palette.cmd.resumeAgentKeywords'),
                      t('nav.palette.cmd.resumeAgentKeywords'),
                    )
                  : '',
                locale === 'en' ? '' : '终端 代理',
              ]
                .filter(Boolean)
                .join(' '),
              onSelect: () =>
                terminal.state !== 'live' && resumeAgent
                  ? resumeAgent(terminal.address)
                  : openAgent(terminal.address),
            }
          })
        })()
      : []

  const pastArchivedItems: CommandPaletteItem[] =
    openArchivedChat && archivedChats && archivedChats.length > 0
      ? archivedChats.map((chat) => {
          const isPast = isPastSessionChat(chat)
          const detail = [
            workspaceLabelForArchivedChat(chat),
            chat.machine ?? undefined,
            agentDisplayName(chat.engine),
            formatHerdrCwd(chat.cwd),
          ]
            .filter(Boolean)
            .join(' · ')
          return {
            id: `past-archived:${chat.id}`,
            group: 'PastArchived' as const,
            label: chat.title,
            badge: isPast ? t('herdr.archive.pastBadge') : undefined,
            detail,
            iconKind: 'agent' as const,
            agentEngine: chat.engine,
            keywords: buildPastArchivedSearchText(chat, locale),
            onSelect: () => openArchivedChat(chat.id),
            ...(chat.canReopen && reopenArchivedChat
              ? {
                  secondaryAction: {
                    label: t('herdr.archive.reopen'),
                    shortcutHint: '⇧↵',
                    onSelect: () => reopenArchivedChat(chat.id),
                  },
                }
              : {}),
          }
        })
      : []

  const activeAgentTitle =
    activeAgent && herdrSnapshot
      ? herdrDisplayTitle(activeAgent, herdrSnapshot)
      : ''
  const agentContextualCommands: CommandPaletteItem[] =
    activeAgent &&
    herdrSnapshot?.herdrAppAvailable &&
    !isBridgeTerminalAddress(activeAgent.address) &&
    openAgentInHerdr
      ? [
          {
            id: 'cmd:open-in-herdr',
            group: 'Commands',
            label: t('nav.palette.cmd.openInHerdr', {
              agent: activeAgentTitle,
            }),
            iconKind: 'agent',
            keywords: `${bi(
              tEn('nav.palette.cmd.openInHerdr', { agent: activeAgentTitle }),
              tEn('nav.palette.cmd.openInHerdrKeywords'),
              t('nav.palette.cmd.openInHerdrKeywords'),
            )} ${activeAgent.address}`,
            onSelect: () => openAgentInHerdr(activeAgent.address),
          },
        ]
      : []

  const altMod = mod === '⌘' ? '⌥⌘' : 'Alt+Ctrl+'
  const sidebarLabelKey = sidebarCollapsed
    ? 'nav.palette.cmd.showSidebar'
    : 'nav.palette.cmd.hideSidebar'

  const remoteScreenCommands: CommandPaletteItem[] =
    openRemoteScreen && remoteHosts && remoteHosts.length > 0
      ? remoteHosts
          .filter((host) => host.status.state === 'connected')
          .map((host) => ({
            id: `cmd:remote-screen:${host.id}`,
            group: 'Commands' as const,
            label: t('nav.palette.cmd.remoteScreenHost', { host: host.name }),
            detail: host.baseUrl,
            iconKind: 'monitor' as const,
            keywords: `${bi(
              tEn('nav.palette.cmd.remoteScreenHost', { host: host.name }),
              tEn('nav.palette.cmd.remoteScreenKeywords'),
              t('nav.palette.cmd.remoteScreenKeywords'),
            )} ${host.name} ${host.id}`,
            onSelect: () => openRemoteScreen(host.id),
          }))
      : []

  const commands: CommandPaletteItem[] = [
    ...projectPalette.contextualCommands,
    ...agentContextualCommands,
    ...remoteScreenCommands,
    ...(openPastArchived &&
    (herdrSnapshot?.connection !== 'disabled' ||
      (archivedChats && archivedChats.length > 0))
      ? [
          {
            id: 'cmd:past-archived',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.openPastArchived'),
            iconKind: 'archive' as const,
            keywords: bi(
              tEn('nav.palette.cmd.openPastArchived'),
              tEn('nav.palette.cmd.openPastArchivedKeywords'),
              t('nav.palette.cmd.openPastArchivedKeywords'),
            ),
            onSelect: openPastArchived,
          },
        ]
      : []),
    ...(herdrConnected && openNewAgent
      ? [
          {
            id: 'cmd:new-agent',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.newAgent'),
            iconKind: 'agent' as const,
            keywords: bi(
              tEn('nav.palette.cmd.newAgent'),
              tEn('nav.palette.cmd.newAgentKeywords'),
              t('nav.palette.cmd.newAgentKeywords'),
            ),
            onSelect: openNewAgent,
          },
        ]
      : []),
    ...(herdrConnected && openCheckoutPr
      ? [
          {
            id: 'cmd:checkout-pr',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.checkoutPr'),
            iconKind: 'pr' as const,
            keywords: bi(
              tEn('nav.palette.cmd.checkoutPr'),
              tEn('nav.palette.cmd.checkoutPrKeywords'),
              t('nav.palette.cmd.checkoutPrKeywords'),
            ),
            onSelect: openCheckoutPr,
          },
        ]
      : []),
    ...(herdrConnected && switchPreviousWorktree
      ? [
          {
            id: 'cmd:previous-worktree',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.previousWorktree'),
            shortcut: `${shiftMod}L`,
            iconKind: 'worktree' as const,
            keywords: bi(
              tEn('nav.palette.cmd.previousWorktree'),
              tEn('nav.palette.cmd.previousWorktreeKeywords'),
              t('nav.palette.cmd.previousWorktreeKeywords'),
            ),
            onSelect: switchPreviousWorktree,
          },
        ]
      : []),
    ...(herdrConnected && jumpNextAttentionAgent
      ? [
          {
            id: 'cmd:next-attention-agent',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.nextAttentionAgent'),
            shortcut: `${altMod}]`,
            iconKind: 'agent' as const,
            keywords: bi(
              tEn('nav.palette.cmd.nextAttentionAgent'),
              tEn('nav.palette.cmd.nextAttentionAgentKeywords'),
              t('nav.palette.cmd.nextAttentionAgentKeywords'),
            ),
            onSelect: jumpNextAttentionAgent,
          },
        ]
      : []),
    ...(herdrConnected && jumpNextAgent
      ? [
          {
            id: 'cmd:next-agent',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.nextAgent'),
            iconKind: 'agent' as const,
            keywords: bi(
              tEn('nav.palette.cmd.nextAgent'),
              tEn('nav.palette.cmd.nextAgentKeywords'),
              t('nav.palette.cmd.nextAgentKeywords'),
            ),
            onSelect: jumpNextAgent,
          },
        ]
      : []),
    ...(herdrConnected && jumpPrevAgent
      ? [
          {
            id: 'cmd:prev-agent',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.prevAgent'),
            iconKind: 'agent' as const,
            keywords: bi(
              tEn('nav.palette.cmd.prevAgent'),
              tEn('nav.palette.cmd.prevAgentKeywords'),
              t('nav.palette.cmd.prevAgentKeywords'),
            ),
            onSelect: jumpPrevAgent,
          },
        ]
      : []),
    {
      id: 'cmd:new-session',
      group: 'Commands',
      label: t('nav.palette.cmd.newSession'),
      shortcut: `${mod}N`,
      iconKind: 'new',
      keywords: bi(
        tEn('nav.palette.cmd.newSession'),
        tEn('nav.palette.cmd.newSessionKeywords'),
        t('nav.palette.cmd.newSessionKeywords'),
      ),
      onSelect: newSession,
    },
    {
      id: 'cmd:new-project',
      group: 'Commands',
      label: t('nav.palette.cmd.newProject'),
      iconKind: 'local',
      keywords: bi(
        tEn('nav.palette.cmd.newProject'),
        tEn('nav.palette.cmd.newProjectKeywords'),
        t('nav.palette.cmd.newProjectKeywords'),
      ),
      onSelect: openNewProject,
    },
    {
      id: 'cmd:home',
      group: 'Commands',
      label: t('nav.palette.cmd.goHome'),
      iconKind: 'home',
      keywords: bi(
        tEn('nav.palette.cmd.goHome'),
        tEn('nav.palette.cmd.goHomeKeywords'),
        t('nav.palette.cmd.goHomeKeywords'),
      ),
      onSelect: goHome,
    },
    ...(goUsage
      ? [
          {
            id: 'cmd:usage',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.openUsage'),
            iconKind: 'usage' as const,
            keywords: bi(
              tEn('nav.palette.cmd.openUsage'),
              tEn('nav.palette.cmd.openUsageKeywords'),
              t('nav.palette.cmd.openUsageKeywords'),
            ),
            onSelect: goUsage,
          },
        ]
      : []),
    {
      id: 'cmd:routines',
      group: 'Commands',
      label: t('nav.palette.cmd.openRoutines'),
      iconKind: 'routines',
      keywords: bi(
        tEn('nav.palette.cmd.openRoutines'),
        tEn('nav.palette.cmd.openRoutinesKeywords'),
        t('nav.palette.cmd.openRoutinesKeywords'),
      ),
      onSelect: goRoutines,
    },
    {
      id: 'cmd:memory',
      group: 'Commands',
      label: t('nav.palette.cmd.openMemory'),
      iconKind: 'memory',
      keywords: bi(
        tEn('nav.palette.cmd.openMemory'),
        tEn('nav.palette.cmd.openMemoryKeywords'),
        t('nav.palette.cmd.openMemoryKeywords'),
      ),
      onSelect: goMemory,
    },
    {
      id: 'cmd:toggle-sidebar',
      group: 'Commands',
      label: t(sidebarLabelKey),
      shortcut: `${mod}\\`,
      iconKind: 'panel',
      keywords: bi(
        tEn(sidebarLabelKey),
        tEn('nav.palette.cmd.sidebarKeywords'),
        t('nav.palette.cmd.sidebarKeywords'),
      ),
      onSelect: toggleSidebar,
    },
    {
      id: 'cmd:settings',
      group: 'Commands',
      label: t('nav.palette.cmd.openSettings'),
      shortcut: `${mod},`,
      iconKind: 'settings',
      keywords: bi(
        tEn('nav.palette.cmd.openSettings'),
        tEn('nav.palette.cmd.openSettingsKeywords'),
        t('nav.palette.cmd.openSettingsKeywords'),
      ),
      onSelect: openGeneralSettings,
    },
    ...(
      [
        [
          'appearance',
          'nav.palette.cmd.settingsAppearance',
          'nav.palette.cmd.settingsAppearanceKeywords',
          'theme',
        ],
        [
          'notifications',
          'nav.palette.cmd.settingsNotifications',
          'nav.palette.cmd.settingsNotificationsKeywords',
          'settings',
        ],
        [
          'agents',
          'nav.palette.cmd.settingsAgents',
          'nav.palette.cmd.settingsAgentsKeywords',
          'agent',
        ],
        [
          'devices',
          'nav.palette.cmd.settingsDevices',
          'nav.palette.cmd.settingsDevicesKeywords',
          'settings',
        ],
        [
          'integrations',
          'nav.palette.cmd.settingsIntegrations',
          'nav.palette.cmd.settingsIntegrationsKeywords',
          'settings',
        ],
        [
          'about',
          'nav.palette.cmd.settingsAbout',
          'nav.palette.cmd.settingsAboutKeywords',
          'settings',
        ],
      ] as const
    ).map(([section, labelKey, kwKey, iconKind]) => ({
      id: `cmd:settings-${section}`,
      group: 'Commands' as const,
      label: t(labelKey),
      iconKind,
      keywords: bi(tEn(labelKey), tEn(kwKey), t(kwKey)),
      onSelect: () => openSettingsSection(section),
    })),
    {
      id: 'cmd:theme-toggle',
      group: 'Commands',
      label: t('nav.palette.cmd.themeToggle'),
      iconKind: 'theme',
      keywords: bi(
        tEn('nav.palette.cmd.themeToggle'),
        tEn('nav.palette.cmd.themeToggleKeywords'),
        t('nav.palette.cmd.themeToggleKeywords'),
      ),
      onSelect: () => {
        const resolved = resolveRenderedThemeMode(appearance?.theme ?? 'system')
        setTheme(resolved === 'dark' ? 'light' : 'dark')
      },
    },
    {
      id: 'cmd:theme-light',
      group: 'Commands',
      label: t('nav.palette.cmd.themeLight'),
      iconKind: 'theme',
      keywords: bi(
        tEn('nav.palette.cmd.themeLight'),
        tEn('nav.palette.cmd.themeLightKeywords'),
        t('nav.palette.cmd.themeLightKeywords'),
      ),
      onSelect: () => setTheme('light'),
    },
    {
      id: 'cmd:theme-dark',
      group: 'Commands',
      label: t('nav.palette.cmd.themeDark'),
      iconKind: 'theme',
      keywords: bi(
        tEn('nav.palette.cmd.themeDark'),
        tEn('nav.palette.cmd.themeDarkKeywords'),
        t('nav.palette.cmd.themeDarkKeywords'),
      ),
      onSelect: () => setTheme('dark'),
    },
    {
      id: 'cmd:theme-system',
      group: 'Commands',
      label: t('nav.palette.cmd.themeSystem'),
      iconKind: 'theme',
      keywords: bi(
        tEn('nav.palette.cmd.themeSystem'),
        tEn('nav.palette.cmd.themeSystemKeywords'),
        t('nav.palette.cmd.themeSystemKeywords'),
      ),
      onSelect: () => setTheme('system'),
    },
    {
      id: 'cmd:theme-high-contrast',
      group: 'Commands',
      label: t('nav.palette.cmd.themeHighContrast'),
      iconKind: 'theme',
      keywords: bi(
        tEn('nav.palette.cmd.themeHighContrast'),
        tEn('nav.palette.cmd.themeHighContrastKeywords'),
        t('nav.palette.cmd.themeHighContrastKeywords'),
      ),
      onSelect: () => setTheme('high-contrast'),
    },
    ...buildThemePresetPaletteItems({ locale, appearance, updateAppearance }),
  ]

  const inlineItems = buildInlineSettingPaletteItems({
    locale,
    shiftMod,
    settings,
    herdrConnected,
    herdrSettings,
    markDoneAndJumpNext,
    updatePreferences,
    updateHerdrSettings,
  })
  return [
    ...projectPalette.projectItems,
    ...agentItems,
    ...projectPalette.threadItems,
    ...pastArchivedItems,
    ...inlineItems,
    ...commands,
  ]
}
