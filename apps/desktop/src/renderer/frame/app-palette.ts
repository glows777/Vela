import type {
  Project,
  Session,
  ThemeAppearance,
  ThemePreference,
} from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import { THEME_PRESET_LIST } from '../../shared/theme-palettes.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'
import { projectName, sessionProjectId, visibleSession } from '../format.ts'
import {
  herdrDisplayTitle,
  herdrEngineTag,
  herdrTerminalTone,
} from '../herdr/herdr-sidebar-model.ts'
import { formatHerdrCwd } from '../herdr/view-helpers.ts'
import type { ProjectSettingsTab } from '../project/project-settings.tsx'
import type { SettingsSection } from '../settings/settings-page.tsx'
import { resolveRenderedThemeMode } from '../theme.ts'
import type { CommandPaletteItem } from './command-palette-model.ts'

const MAX_FINISHED_AGENTS_IN_PALETTE = 20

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
  const projectMap = new Map(projects.map((item) => [item.id, item]))
  const projectItems: CommandPaletteItem[] = projects.map((item) => ({
    id: `project:${item.id}`,
    group: 'Projects',
    label: projectName(item),
    detail: item.channel === 'local' ? item.cwd : 'Lark',
    iconKind: item.channel === 'lark' ? 'lark' : 'local',
    keywords: item.channel,
    onSelect: () => openProjectPage(item.id),
  }))

  const herdrConnected = herdrSnapshot?.connection === 'connected'
  const agentItems: CommandPaletteItem[] =
    herdrConnected && herdrSnapshot && openAgent
      ? (() => {
          const live = herdrSnapshot.terminals
            .filter((t) => t.state === 'live')
            .sort(
              (a, b) =>
                (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms),
            )
          const finished = herdrSnapshot.terminals
            .filter((t) => t.state !== 'live')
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
              terminal.state !== 'live' ? 'Finished' : undefined,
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
                terminal.machine ?? 'local',
                cwd,
              ]
                .filter(Boolean)
                .join(' '),
              onSelect: () => openAgent(terminal.address),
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
        label: item.isHub ? 'Main session' : item.task || 'New session',
        detail: owner ? projectName(owner) : undefined,
        iconKind: 'session',
        tone: sessionTone(item.state),
        keywords: item.channel,
        onSelect: () => openSession(pid, item.sessionId),
      }
    })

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
                label: `New Main session… · ${projectName(activeProject)}`,
                iconKind: 'new' as const,
                keywords:
                  'new main session restart coordinator reset fresh conversation',
                onSelect: () => openNewMainSession(activeProject),
              },
            ]
          : []),
        {
          id: 'cmd:project-settings',
          group: 'Commands' as const,
          label: `Project Settings · ${projectName(activeProject)}`,
          iconKind: 'settings' as const,
          keywords: 'project settings model instructions memory routines',
          onSelect: () => openProjectSettings(activeProject.id, 'general'),
        },
        {
          id: 'cmd:project-instructions',
          group: 'Commands' as const,
          label: 'Project Instructions (AGENTS.md)',
          iconKind: 'settings' as const,
          keywords: 'agents.md instructions prompt rules',
          onSelect: () => openProjectSettings(activeProject.id, 'instructions'),
        },
        {
          id: 'cmd:project-environment',
          group: 'Commands' as const,
          label: 'Project Environment & Sandbox',
          iconKind: 'settings' as const,
          keywords: 'docker sandbox skills mcp prompts',
          onSelect: () => openProjectSettings(activeProject.id, 'environment'),
        },
      ]
    : []

  const agentContextualCommands: CommandPaletteItem[] =
    activeAgent && herdrSnapshot?.herdrAppAvailable && openAgentInHerdr
      ? [
          {
            id: 'cmd:open-in-herdr',
            group: 'Commands',
            label: `Open in Herdr · ${herdrDisplayTitle(activeAgent, herdrSnapshot)}`,
            iconKind: 'agent',
            keywords: `herdr terminal focus ${activeAgent.address}`,
            onSelect: () => openAgentInHerdr(activeAgent.address),
          },
        ]
      : []

  const altMod = mod === '⌘' ? '⌥⌘' : 'Alt+Ctrl+'
  const commands: CommandPaletteItem[] = [
    ...contextualCommands,
    ...agentContextualCommands,
    ...(herdrConnected && openNewAgent
      ? [
          {
            id: 'cmd:new-agent',
            group: 'Commands' as const,
            label: 'New agent…',
            iconKind: 'agent' as const,
            keywords: 'launch herdr cli claude agy codex pi shell',
            onSelect: openNewAgent,
          },
        ]
      : []),
    ...(herdrConnected && jumpNextAttentionAgent
      ? [
          {
            id: 'cmd:next-attention-agent',
            group: 'Commands' as const,
            label: 'Agents: Jump to next needing input',
            shortcut: `${altMod}]`,
            iconKind: 'agent' as const,
            keywords: 'herdr attention blocked approval unread waiting next',
            onSelect: jumpNextAttentionAgent,
          },
        ]
      : []),
    ...(herdrConnected && jumpNextAgent
      ? [
          {
            id: 'cmd:next-agent',
            group: 'Commands' as const,
            label: 'Agents: Next agent',
            iconKind: 'agent' as const,
            keywords: 'herdr cycle switch next live agent',
            onSelect: jumpNextAgent,
          },
        ]
      : []),
    ...(herdrConnected && jumpPrevAgent
      ? [
          {
            id: 'cmd:prev-agent',
            group: 'Commands' as const,
            label: 'Agents: Previous agent',
            iconKind: 'agent' as const,
            keywords: 'herdr cycle switch previous live agent',
            onSelect: jumpPrevAgent,
          },
        ]
      : []),
    {
      id: 'cmd:new-session',
      group: 'Commands',
      label: 'New session',
      shortcut: `${mod}N`,
      iconKind: 'new',
      keywords: 'create compose chat thread',
      onSelect: newSession,
    },
    {
      id: 'cmd:new-project',
      group: 'Commands',
      label: 'New project',
      iconKind: 'local',
      keywords: 'folder lark group add',
      onSelect: openNewProject,
    },
    {
      id: 'cmd:home',
      group: 'Commands',
      label: 'Go to Home',
      iconKind: 'home',
      keywords: 'overview dashboard',
      onSelect: goHome,
    },
    {
      id: 'cmd:routines',
      group: 'Commands',
      label: 'Open Routines',
      iconKind: 'routines',
      keywords: 'schedules timers',
      onSelect: goRoutines,
    },
    {
      id: 'cmd:memory',
      group: 'Commands',
      label: 'Open Memory',
      iconKind: 'memory',
      keywords: 'notes memory knowledge',
      onSelect: goMemory,
    },
    {
      id: 'cmd:toggle-sidebar',
      group: 'Commands',
      label: sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar',
      shortcut: `${mod}\\`,
      iconKind: 'panel',
      keywords: 'sidebar collapse expand navigation',
      onSelect: toggleSidebar,
    },
    ...(hasSessionsRail
      ? [
          {
            id: 'cmd:toggle-panel',
            group: 'Commands' as const,
            label:
              activeProject?.channel === 'local'
                ? panelOpen
                  ? 'Hide Threads drawer'
                  : 'Show Threads drawer'
                : panelOpen
                  ? 'Hide Sessions drawer'
                  : 'Show Sessions drawer',
            shortcut: `${shiftMod}I`,
            iconKind: 'panel' as const,
            keywords: 'rail sidebar panel threads',
            onSelect: togglePanel,
          },
        ]
      : []),
    ...(canInspect
      ? [
          {
            id: 'cmd:toggle-inspector',
            group: 'Commands' as const,
            label: inspectorOpen ? 'Hide Inspector' : 'Show Inspector',
            shortcut: `${mod}I`,
            iconKind: 'panel' as const,
            keywords: 'inspector context compact todo boundary',
            onSelect: toggleInspector,
          },
        ]
      : []),
    {
      id: 'cmd:settings',
      group: 'Commands',
      label: 'Open Settings',
      shortcut: `${mod},`,
      iconKind: 'settings',
      keywords: 'preferences general',
      onSelect: openGeneralSettings,
    },
    {
      id: 'cmd:settings-models',
      group: 'Commands',
      label: 'Settings: Models & API Keys',
      iconKind: 'settings',
      keywords: 'models provider api key thinking openai anthropic',
      onSelect: () => openSettingsSection('models'),
    },
    {
      id: 'cmd:settings-lark',
      group: 'Commands',
      label: 'Settings: Lark',
      iconKind: 'lark',
      keywords: 'lark feishu channel bot group chats',
      onSelect: () => openSettingsSection('lark'),
    },
    ...(herdrSnapshot && herdrSnapshot.connection !== 'disabled'
      ? [
          {
            id: 'cmd:settings-herdr',
            group: 'Commands' as const,
            label: 'Settings: Herdr',
            iconKind: 'agent' as const,
            keywords: 'herdr hc agents machines socket notifications hooks',
            onSelect: () => openSettingsSection('herdr'),
          },
        ]
      : []),
    {
      id: 'cmd:settings-artifacts',
      group: 'Commands',
      label: 'Settings: Artifacts',
      iconKind: 'settings',
      keywords: 'artifacts preview diagrams interactive service',
      onSelect: () => openSettingsSection('artifacts'),
    },
    {
      id: 'cmd:settings-environments',
      group: 'Commands',
      label: 'Settings: Environments',
      iconKind: 'settings',
      keywords: 'docker sandbox catalog skills mcp',
      onSelect: () => openSettingsSection('environments'),
    },
    {
      id: 'cmd:settings-logs',
      group: 'Commands',
      label: 'Settings: Logs & Data',
      iconKind: 'settings',
      keywords: 'daemon log folder config auth',
      onSelect: () => openSettingsSection('logs'),
    },
    {
      id: 'cmd:settings-about',
      group: 'Commands',
      label: 'Settings: About',
      iconKind: 'settings',
      keywords: 'about version license copyright diagnostics',
      onSelect: () => openSettingsSection('about'),
    },
    {
      id: 'cmd:theme-toggle',
      group: 'Commands',
      label: 'Theme: Toggle Light / Dark',
      iconKind: 'theme',
      keywords: 'appearance toggle flip dark light mode',
      onSelect: () => {
        const resolved = resolveRenderedThemeMode(appearance?.theme ?? 'system')
        setTheme(resolved === 'dark' ? 'light' : 'dark')
      },
    },
    {
      id: 'cmd:theme-light',
      group: 'Commands',
      label: 'Theme: Light',
      iconKind: 'theme',
      keywords: 'appearance warm light',
      onSelect: () => setTheme('light'),
    },
    {
      id: 'cmd:theme-dark',
      group: 'Commands',
      label: 'Theme: Dark',
      iconKind: 'theme',
      keywords: 'appearance dark night',
      onSelect: () => setTheme('dark'),
    },
    {
      id: 'cmd:theme-system',
      group: 'Commands',
      label: 'Theme: System',
      iconKind: 'theme',
      keywords: 'appearance auto system',
      onSelect: () => setTheme('system'),
    },
    {
      id: 'cmd:theme-high-contrast',
      group: 'Commands',
      label: 'Theme: High contrast',
      iconKind: 'theme',
      keywords: 'appearance high contrast hc accessibility',
      onSelect: () => setTheme('high-contrast'),
    },
    ...(updateAppearance
      ? [
          ...THEME_PRESET_LIST.map((preset) => ({
            id: `cmd:theme-preset-${preset.id}`,
            group: 'Commands' as const,
            label: `Theme preset: ${preset.label}`,
            detail: preset.description,
            iconKind: 'theme' as const,
            keywords: `theme palette preset color appearance ${preset.id} ${preset.label} ${preset.description}`,
            onSelect: () =>
              updateAppearance({
                ...(resolveRenderedThemeMode(appearance?.theme ?? 'system') ===
                'high-contrast'
                  ? { theme: 'light' }
                  : {}),
                themePreset: preset.id,
                themeAccent: '',
              }),
          })),
          ...(appearance?.themeAccent
            ? [
                {
                  id: 'cmd:theme-reset-accent',
                  group: 'Commands' as const,
                  label: 'Theme: Reset custom color',
                  iconKind: 'theme' as const,
                  keywords: 'theme accent custom color reset default',
                  onSelect: () => updateAppearance({ themeAccent: '' }),
                },
              ]
            : []),
        ]
      : []),
  ]

  return [...projectItems, ...agentItems, ...sessionItems, ...commands]
}
