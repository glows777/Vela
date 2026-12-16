import type {
  Project,
  Session,
  WorkspacePreference,
} from '../../shared/bridge.ts'
import {
  projectName,
  sessionProjectId,
  shortHomePath,
  visibleSession,
} from '../format.ts'
import type { ProjectSettingsTab } from '../project/project-settings.tsx'
import type { SettingsSection } from '../settings/settings-page.tsx'
import type { CommandPaletteItem } from './command-palette-model.ts'
import {
  canArchiveStandaloneSession,
  normalizeWorkspacePath,
  type WorkspaceGroup,
  workspaceDisplayName,
} from './workspace-groups.ts'

function sessionTone(
  state: 'running' | 'queued' | 'waiting' | 'done' | 'stopped',
): 'waiting' | 'running' | 'idle' {
  if (state === 'waiting') return 'waiting'
  if (state === 'running' || state === 'queued') return 'running'
  return 'idle'
}

export function buildAppPaletteItems({
  projects,
  workspaces,
  sessions,
  homeDir,
  workspacePreferences,
  activeProject,
  activeWorkspaceCwd,
  activeStandaloneSession,
  hasSessionsRail,
  panelOpen,
  sidebarCollapsed,
  canInspect,
  inspectorOpen,
  mod,
  shiftMod,
  standaloneWorkspaceFor,
  openProjectPage,
  openWorkspace,
  openSession,
  newSession,
  openNewProject,
  openAddWorkspace,
  goHome,
  openQuickChat,
  goRoutines,
  goMemory,
  toggleSidebar,
  togglePanel,
  toggleInspector,
  openProjectSettings,
  openNewMainSession,
  openWorkspaceSettings,
  onRenameSession,
  onArchiveSession,
  onDeleteSession,
  openGeneralSettings,
  openSettingsSection,
  setTheme,
}: {
  projects: readonly Project[]
  workspaces: readonly WorkspaceGroup[]
  sessions: Readonly<Record<string, Session>>
  homeDir?: string
  workspacePreferences: Record<string, WorkspacePreference>
  activeProject?: Project
  activeWorkspaceCwd?: string
  activeStandaloneSession?: Session
  hasSessionsRail: boolean
  panelOpen: boolean
  sidebarCollapsed: boolean
  canInspect: boolean
  inspectorOpen: boolean
  mod: string
  shiftMod: string
  standaloneWorkspaceFor: (session: Session) => {
    workspaceCwd?: string
    preserveNoWorkspace: boolean
  }
  openProjectPage: (projectId: string, sessionId?: string) => void
  openWorkspace: (cwd?: string, preserveNoWorkspace?: boolean) => void
  openSession: (projectId: string | null, sessionId: string) => void
  newSession: () => void
  openNewProject: () => void
  openAddWorkspace: () => void
  goHome: () => void
  openQuickChat: () => void
  goRoutines: () => void
  goMemory: () => void
  toggleSidebar: () => void
  togglePanel: () => void
  toggleInspector: () => void
  openProjectSettings: (projectId: string, tab?: ProjectSettingsTab) => void
  openNewMainSession?: (project: Project) => void
  openWorkspaceSettings: (cwd: string) => void
  onRenameSession?: (session: Session) => void
  onArchiveSession?: (session: Session) => void
  onDeleteSession?: (session: Session) => void
  openGeneralSettings: () => void
  openSettingsSection: (section: SettingsSection) => void
  setTheme: (theme: 'light' | 'dark' | 'system') => void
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

  const workspaceItems: CommandPaletteItem[] = workspaces.map((ws) => ({
    id: `workspace:${normalizeWorkspacePath(ws.cwd)}`,
    group: 'Workspaces',
    label: ws.name,
    detail: shortHomePath(ws.cwd, homeDir),
    iconKind: 'local',
    keywords: `workspace folder sessions ${ws.cwd}`,
    onSelect: () => openWorkspace(ws.cwd),
  }))

  const sessionItems: CommandPaletteItem[] = Object.values(sessions)
    .filter(
      (item) =>
        !item.archived &&
        visibleSession(item, activeStandaloneSession?.sessionId) &&
        (item.channel === 'local' || item.topic !== undefined),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((item) => {
      const pid = sessionProjectId(item)
      const owner = pid ? projectMap.get(pid) : undefined
      const wsTarget = pid ? undefined : standaloneWorkspaceFor(item)
      return {
        id: `session:${item.sessionId}`,
        group: 'Sessions',
        label: item.isHub ? 'Main session' : item.task || 'New session',
        detail: owner
          ? projectName(owner)
          : wsTarget?.workspaceCwd
            ? workspaceDisplayName(wsTarget.workspaceCwd, workspacePreferences)
            : 'Quick chat',
        iconKind: 'session',
        tone: sessionTone(item.state),
        keywords: item.channel,
        onSelect: () => openSession(pid, item.sessionId),
      }
    })

  const contextualCommands: CommandPaletteItem[] = [
    ...(activeProject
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
            onSelect: () =>
              openProjectSettings(activeProject.id, 'instructions'),
          },
          {
            id: 'cmd:project-environment',
            group: 'Commands' as const,
            label: 'Project Environment & Sandbox',
            iconKind: 'settings' as const,
            keywords: 'docker sandbox skills mcp prompts',
            onSelect: () =>
              openProjectSettings(activeProject.id, 'environment'),
          },
        ]
      : []),
    ...(activeWorkspaceCwd
      ? [
          {
            id: 'cmd:workspace-settings',
            group: 'Commands' as const,
            label: `Workspace Settings · ${workspaceDisplayName(activeWorkspaceCwd, workspacePreferences)}`,
            iconKind: 'settings' as const,
            keywords: 'workspace settings model environment rename',
            onSelect: () => openWorkspaceSettings(activeWorkspaceCwd),
          },
        ]
      : []),
    ...(activeStandaloneSession && onRenameSession
      ? [
          {
            id: 'cmd:rename-session',
            group: 'Commands' as const,
            label: 'Rename current session',
            detail: activeStandaloneSession.task || 'New session',
            iconKind: 'session' as const,
            keywords: 'rename title session',
            onSelect: () => onRenameSession(activeStandaloneSession),
          },
        ]
      : []),
    ...(canArchiveStandaloneSession(activeStandaloneSession) && onArchiveSession
      ? [
          {
            id: 'cmd:archive-session',
            group: 'Commands' as const,
            label: 'Archive current session',
            detail: activeStandaloneSession.task || 'New session',
            iconKind: 'session' as const,
            keywords: 'archive hide resolve session',
            onSelect: () => onArchiveSession(activeStandaloneSession),
          },
        ]
      : []),
    ...(activeStandaloneSession && onDeleteSession
      ? [
          {
            id: 'cmd:delete-session',
            group: 'Commands' as const,
            label: 'Delete current session',
            detail: activeStandaloneSession.task || 'New session',
            iconKind: 'session' as const,
            keywords: 'delete remove trash session',
            onSelect: () => onDeleteSession(activeStandaloneSession),
          },
        ]
      : []),
  ]

  const commands: CommandPaletteItem[] = [
    ...contextualCommands,
    {
      id: 'cmd:new-session',
      group: 'Commands',
      label: activeWorkspaceCwd ? 'New session in workspace' : 'New session',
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
      id: 'cmd:add-workspace',
      group: 'Commands',
      label: 'Add workspace…',
      iconKind: 'local',
      keywords: 'folder sessions pin workspace',
      onSelect: openAddWorkspace,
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
      id: 'cmd:quick',
      group: 'Commands',
      label: 'Open Quick chat',
      iconKind: 'quick',
      keywords: 'scratch chat',
      onSelect: openQuickChat,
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
  ]

  return [...projectItems, ...workspaceItems, ...sessionItems, ...commands]
}
