import type {
  Project,
  Session,
  ThemeAppearance,
  ThemePreference,
} from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import { hasResumableHerdrSession } from '../../shared/herdr-resume.ts'
import {
  createTranslator,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import { THEME_PRESET_LIST } from '../../shared/theme-palettes.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { projectName, sessionProjectId, visibleSession } from '../format.ts'
import {
  herdrDisplayTitle,
  herdrEngineTag,
  herdrTerminalTone,
} from '../herdr/herdr-sidebar-model.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'
import { formatHerdrCwd } from '../herdr/view-helpers.ts'
import { getLocaleState } from '../i18n.tsx'
import type { ProjectSettingsTab } from '../project/project-settings.tsx'
import type { SettingsSection } from '../settings/settings-page.tsx'
import { resolveRenderedThemeMode } from '../theme.ts'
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

const PRESET_DESC_KEYS = {
  mono: 'nav.theme.presetDesc.mono',
  vela: 'nav.theme.presetDesc.vela',
  'soft-dark': 'nav.theme.presetDesc.softDark',
  linen: 'nav.theme.presetDesc.linen',
  pacific: 'nav.theme.presetDesc.pacific',
  dusk: 'nav.theme.presetDesc.dusk',
} as const

function agentPaletteTone(
  terminal: HerdrTerminal,
): 'waiting' | 'running' | 'idle' {
  if (terminal.state !== 'live') return 'idle'
  const tone = herdrTerminalTone(terminal)
  if (tone === 'waiting' || tone === 'running') return tone
  return 'idle'
}

function sessionTone(
  state: 'running' | 'queued' | 'waiting' | 'done' | 'stopped',
): 'waiting' | 'running' | 'idle' {
  if (state === 'waiting') return 'waiting'
  if (state === 'running' || state === 'queued') return 'running'
  return 'idle'
}

export function buildAppPaletteItems({
  locale = getLocaleState().locale,
  projects,
  sessions,
  herdrSnapshot,
  activeProject,
  activeAgent,
  hasSessionsRail,
  panelOpen,
  sidebarCollapsed,
  canInspect,
  inspectorOpen,
  mod,
  shiftMod,
  openProjectPage,
  openSession,
  openAgent,
  resumeAgent,
  openNewAgent,
  openAgentInHerdr,
  jumpNextAttentionAgent,
  jumpNextAgent,
  jumpPrevAgent,
  newSession,
  openNewProject,
  goHome,
  goRoutines,
  goMemory,
  toggleSidebar,
  togglePanel,
  toggleInspector,
  openProjectSettings,
  openNewMainSession,
  openGeneralSettings,
  openSettingsSection,
  setTheme,
  appearance,
  updateAppearance,
}: {
  locale?: SupportedLocale
  projects: readonly Project[]
  sessions: Readonly<Record<string, Session>>
  herdrSnapshot?: HerdrSnapshot
  activeProject?: Project
  activeAgent?: HerdrTerminal
  hasSessionsRail: boolean
  panelOpen: boolean
  sidebarCollapsed: boolean
  canInspect: boolean
  inspectorOpen: boolean
  mod: string
  shiftMod: string
  openProjectPage: (projectId: string, sessionId?: string) => void
  openSession: (projectId: string | null, sessionId: string) => void
  openAgent?: (address: string) => void
  resumeAgent?: (address: string) => void
  openNewAgent?: () => void
  openAgentInHerdr?: (address: string) => void
  jumpNextAttentionAgent?: () => void
  jumpNextAgent?: () => void
  jumpPrevAgent?: () => void
  newSession: () => void
  openNewProject: () => void
  goHome: () => void
  goRoutines: () => void
  goMemory: () => void
  toggleSidebar: () => void
  togglePanel: () => void
  toggleInspector: () => void
  openProjectSettings: (projectId: string, tab?: ProjectSettingsTab) => void
  openNewMainSession?: (project: Project) => void
  openGeneralSettings: () => void
  openSettingsSection: (section: SettingsSection) => void
  setTheme: (theme: ThemePreference) => void
  appearance?: ThemeAppearance
  updateAppearance?: (patch: Partial<ThemeAppearance>) => void
}): CommandPaletteItem[] {
  const t = createTranslator(locale)
  const tEn = createTranslator('en')
  const bi = (labelEn: string, kwEn: string, kwLoc: string) =>
    locale === 'en' ? kwEn : [labelEn, kwEn, kwLoc].filter(Boolean).join(' ')

  const projectMap = new Map(projects.map((item) => [item.id, item]))
  const projectItems: CommandPaletteItem[] = projects.map((item) => ({
    id: `project:${item.id}`,
    group: 'Projects',
    label: projectName(item, locale),
    detail: item.channel === 'local' ? item.cwd : t('common.channel.lark'),
    iconKind: item.channel === 'lark' ? 'lark' : 'local',
    keywords:
      item.channel === 'lark'
        ? bi('lark', 'lark', '飞书 群组')
        : bi('local', 'local', '本地 项目'),
    onSelect: () => openProjectPage(item.id),
  }))

  const herdrConnected = herdrSnapshot?.connection === 'connected'
  const agentItems: CommandPaletteItem[] =
    herdrConnected && herdrSnapshot && openAgent
      ? (() => {
          const live = herdrSnapshot.terminals
            .filter((term) => term.state === 'live')
            .sort(
              (a, b) =>
                (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms),
            )
          const finished = herdrSnapshot.terminals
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
                terminal.state !== 'live' &&
                (hasResumableHerdrSession(terminal) || engineTag === 'codex')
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

  const sessionItems: CommandPaletteItem[] = Object.values(sessions)
    .filter((item) => {
      if (item.archived || item.chatKind === 'quick') return false
      const pid = sessionProjectId(item)
      if (!pid || !projectMap.has(pid)) return false
      return (
        visibleSession(item) &&
        (item.channel === 'local' || item.topic !== undefined)
      )
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((item) => {
      const pid = sessionProjectId(item)!
      const owner = projectMap.get(pid)
      return {
        id: `session:${item.sessionId}`,
        group: 'Sessions',
        label: item.isHub
          ? t('common.session.main')
          : item.task || t('common.session.new'),
        detail: owner ? projectName(owner, locale) : undefined,
        iconKind: 'session',
        tone: sessionTone(item.state),
        keywords: [
          item.channel,
          item.isHub && locale !== 'en' ? 'Main session 主会话' : '',
        ]
          .filter(Boolean)
          .join(' '),
        onSelect: () => openSession(pid, item.sessionId),
      }
    })

  const activeProjectName = activeProject
    ? projectName(activeProject, locale)
    : ''
  const activeProjectNameEn = activeProject
    ? projectName(activeProject, 'en')
    : ''
  const contextualCommands: CommandPaletteItem[] = activeProject
    ? [
        ...(openNewMainSession &&
        (activeProject.channel === 'lark'
          ? Boolean(activeProject.sessionId)
          : Boolean(
              activeProject.hubSessionId ||
                Object.values(sessions).some(
                  (s) =>
                    s.channel === 'local' &&
                    s.projectId === activeProject.id &&
                    s.isHub,
                ),
            ))
          ? [
              {
                id: 'cmd:new-main-session',
                group: 'Commands' as const,
                label: t('nav.palette.cmd.newMainSession', {
                  project: activeProjectName,
                }),
                iconKind: 'new' as const,
                keywords: bi(
                  tEn('nav.palette.cmd.newMainSession', {
                    project: activeProjectNameEn,
                  }),
                  tEn('nav.palette.cmd.newMainSessionKeywords'),
                  t('nav.palette.cmd.newMainSessionKeywords'),
                ),
                onSelect: () => openNewMainSession(activeProject),
              },
            ]
          : []),
        {
          id: 'cmd:project-settings',
          group: 'Commands' as const,
          label: t('nav.palette.cmd.projectSettings', {
            project: activeProjectName,
          }),
          iconKind: 'settings' as const,
          keywords: bi(
            tEn('nav.palette.cmd.projectSettings', {
              project: activeProjectNameEn,
            }),
            tEn('nav.palette.cmd.projectSettingsKeywords'),
            t('nav.palette.cmd.projectSettingsKeywords'),
          ),
          onSelect: () => openProjectSettings(activeProject.id, 'general'),
        },
        {
          id: 'cmd:project-instructions',
          group: 'Commands' as const,
          label: t('nav.palette.cmd.projectInstructions'),
          iconKind: 'settings' as const,
          keywords: bi(
            tEn('nav.palette.cmd.projectInstructions'),
            tEn('nav.palette.cmd.projectInstructionsKeywords'),
            t('nav.palette.cmd.projectInstructionsKeywords'),
          ),
          onSelect: () => openProjectSettings(activeProject.id, 'instructions'),
        },
        {
          id: 'cmd:project-environment',
          group: 'Commands' as const,
          label: t('nav.palette.cmd.projectEnvironment'),
          iconKind: 'settings' as const,
          keywords: bi(
            tEn('nav.palette.cmd.projectEnvironment'),
            tEn('nav.palette.cmd.projectEnvironmentKeywords'),
            t('nav.palette.cmd.projectEnvironmentKeywords'),
          ),
          onSelect: () => openProjectSettings(activeProject.id, 'environment'),
        },
      ]
    : []

  const activeAgentTitle =
    activeAgent && herdrSnapshot
      ? herdrDisplayTitle(activeAgent, herdrSnapshot)
      : ''
  const agentContextualCommands: CommandPaletteItem[] =
    activeAgent && herdrSnapshot?.herdrAppAvailable && openAgentInHerdr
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
  const panelLabelKey =
    activeProject?.channel === 'local'
      ? panelOpen
        ? 'nav.palette.cmd.hideThreadsDrawer'
        : 'nav.palette.cmd.showThreadsDrawer'
      : panelOpen
        ? 'nav.palette.cmd.hideSessionsDrawer'
        : 'nav.palette.cmd.showSessionsDrawer'
  const sidebarLabelKey = sidebarCollapsed
    ? 'nav.palette.cmd.showSidebar'
    : 'nav.palette.cmd.hideSidebar'
  const inspectorLabelKey = inspectorOpen
    ? 'nav.palette.cmd.hideInspector'
    : 'nav.palette.cmd.showInspector'

  const commands: CommandPaletteItem[] = [
    ...contextualCommands,
    ...agentContextualCommands,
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
    ...(hasSessionsRail
      ? [
          {
            id: 'cmd:toggle-panel',
            group: 'Commands' as const,
            label: t(panelLabelKey),
            shortcut: `${shiftMod}I`,
            iconKind: 'panel' as const,
            keywords: bi(
              tEn(panelLabelKey),
              tEn('nav.palette.cmd.panelKeywords'),
              t('nav.palette.cmd.panelKeywords'),
            ),
            onSelect: togglePanel,
          },
        ]
      : []),
    ...(canInspect
      ? [
          {
            id: 'cmd:toggle-inspector',
            group: 'Commands' as const,
            label: t(inspectorLabelKey),
            shortcut: `${mod}I`,
            iconKind: 'panel' as const,
            keywords: bi(
              tEn(inspectorLabelKey),
              tEn('nav.palette.cmd.inspectorKeywords'),
              t('nav.palette.cmd.inspectorKeywords'),
            ),
            onSelect: toggleInspector,
          },
        ]
      : []),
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
    {
      id: 'cmd:settings-models',
      group: 'Commands',
      label: t('nav.palette.cmd.settingsModels'),
      iconKind: 'settings',
      keywords: bi(
        tEn('nav.palette.cmd.settingsModels'),
        tEn('nav.palette.cmd.settingsModelsKeywords'),
        t('nav.palette.cmd.settingsModelsKeywords'),
      ),
      onSelect: () => openSettingsSection('models'),
    },
    {
      id: 'cmd:settings-lark',
      group: 'Commands',
      label: t('nav.palette.cmd.settingsLark'),
      iconKind: 'lark',
      keywords: bi(
        tEn('nav.palette.cmd.settingsLark'),
        tEn('nav.palette.cmd.settingsLarkKeywords'),
        t('nav.palette.cmd.settingsLarkKeywords'),
      ),
      onSelect: () => openSettingsSection('lark'),
    },
    ...(herdrSnapshot && herdrSnapshot.connection !== 'disabled'
      ? [
          {
            id: 'cmd:settings-herdr',
            group: 'Commands' as const,
            label: t('nav.palette.cmd.settingsHerdr'),
            iconKind: 'agent' as const,
            keywords: bi(
              tEn('nav.palette.cmd.settingsHerdr'),
              tEn('nav.palette.cmd.settingsHerdrKeywords'),
              t('nav.palette.cmd.settingsHerdrKeywords'),
            ),
            onSelect: () => openSettingsSection('herdr'),
          },
        ]
      : []),
    {
      id: 'cmd:settings-artifacts',
      group: 'Commands',
      label: t('nav.palette.cmd.settingsArtifacts'),
      iconKind: 'settings',
      keywords: bi(
        tEn('nav.palette.cmd.settingsArtifacts'),
        tEn('nav.palette.cmd.settingsArtifactsKeywords'),
        t('nav.palette.cmd.settingsArtifactsKeywords'),
      ),
      onSelect: () => openSettingsSection('artifacts'),
    },
    {
      id: 'cmd:settings-environments',
      group: 'Commands',
      label: t('nav.palette.cmd.settingsEnvironments'),
      iconKind: 'settings',
      keywords: bi(
        tEn('nav.palette.cmd.settingsEnvironments'),
        tEn('nav.palette.cmd.settingsEnvironmentsKeywords'),
        t('nav.palette.cmd.settingsEnvironmentsKeywords'),
      ),
      onSelect: () => openSettingsSection('environments'),
    },
    {
      id: 'cmd:settings-logs',
      group: 'Commands',
      label: t('nav.palette.cmd.settingsLogs'),
      iconKind: 'settings',
      keywords: bi(
        tEn('nav.palette.cmd.settingsLogs'),
        tEn('nav.palette.cmd.settingsLogsKeywords'),
        t('nav.palette.cmd.settingsLogsKeywords'),
      ),
      onSelect: () => openSettingsSection('logs'),
    },
    {
      id: 'cmd:settings-about',
      group: 'Commands',
      label: t('nav.palette.cmd.settingsAbout'),
      iconKind: 'settings',
      keywords: bi(
        tEn('nav.palette.cmd.settingsAbout'),
        tEn('nav.palette.cmd.settingsAboutKeywords'),
        t('nav.palette.cmd.settingsAboutKeywords'),
      ),
      onSelect: () => openSettingsSection('about'),
    },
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
    ...(updateAppearance
      ? [
          ...THEME_PRESET_LIST.map((preset) => {
            const descKey = PRESET_DESC_KEYS[preset.id]
            const localizedDesc = descKey ? t(descKey) : preset.description
            return {
              id: `cmd:theme-preset-${preset.id}`,
              group: 'Commands' as const,
              label: t('nav.palette.cmd.themePreset', { label: preset.label }),
              detail: localizedDesc,
              iconKind: 'theme' as const,
              keywords: `${bi(
                tEn('nav.palette.cmd.themePreset', { label: preset.label }),
                `${tEn('nav.palette.cmd.themePresetKeywords')} ${preset.id} ${preset.label} ${preset.description}`,
                t('nav.palette.cmd.themePresetKeywords'),
              )}`,
              onSelect: () =>
                updateAppearance({
                  ...(preset.preferredMode
                    ? { theme: preset.preferredMode }
                    : resolveRenderedThemeMode(
                          appearance?.theme ?? 'system',
                        ) === 'high-contrast'
                      ? { theme: 'light' }
                      : {}),
                  themePreset: preset.id,
                  themeAccent: '',
                }),
            }
          }),
          ...(appearance?.themeAccent
            ? [
                {
                  id: 'cmd:theme-reset-accent',
                  group: 'Commands' as const,
                  label: t('nav.palette.cmd.themeResetAccent'),
                  iconKind: 'theme' as const,
                  keywords: bi(
                    tEn('nav.palette.cmd.themeResetAccent'),
                    tEn('nav.palette.cmd.themeResetAccentKeywords'),
                    t('nav.palette.cmd.themeResetAccentKeywords'),
                  ),
                  onSelect: () => updateAppearance({ themeAccent: '' }),
                },
              ]
            : []),
        ]
      : []),
  ]

  return [...projectItems, ...agentItems, ...sessionItems, ...commands]
}
