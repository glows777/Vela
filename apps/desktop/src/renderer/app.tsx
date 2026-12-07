import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Session } from '../shared/bridge.ts'
import styles from './app.module.css'
import {
  needsYou,
  projectName,
  sessionProjectId,
  shortHomePath,
} from './format.ts'
import { AddWorkspaceDialog } from './frame/add-workspace.tsx'
import { CommandPalette } from './frame/command-palette.tsx'
import {
  type CommandPaletteItem,
  shouldToggleCommandPalette,
} from './frame/command-palette-model.ts'
import { HeaderBar } from './frame/header-bar.tsx'
import { NewProjectDialog } from './frame/new-project.tsx'
import { Sidebar } from './frame/sidebar.tsx'
import { Wordmark } from './frame/wordmark.tsx'
import {
  findPinnedHomeWorkspace,
  groupStandaloneSessions,
  normalizeWorkspacePath,
  resolveStandaloneTargetCwd,
  workspaceDisplayName,
} from './frame/workspace-groups.ts'
import { WorkspaceSettingsDialog } from './frame/workspace-settings.tsx'
import { Home } from './home/home.tsx'
import { MemoryPage } from './memory/memory-page.tsx'
import type { Panel } from './panel.ts'
import { ProjectPage } from './project/project-page.tsx'
import { QuickChatPage } from './quick/quick-page.tsx'
import { RoutinesPage } from './routines/routines-page.tsx'
import {
  SettingsPage,
  type SettingsSection,
} from './settings/settings-page.tsx'
import { FirstRun } from './setup/first-run.tsx'
import {
  createSession,
  loadProject,
  loadQuickChats,
  removeProject,
  reportPageError,
  savePreferences,
  setErrorView,
  start,
  useStore,
} from './store.ts'

const isMac = navigator.platform.startsWith('Mac')

type View =
  | { name: 'home' }
  | { name: 'quick'; workspaceCwd?: string }
  | { name: 'routines' }
  | { name: 'memory' }
  | { name: 'settings' }
  | { name: 'project'; projectId: string }

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  )
}

function sessionTone(
  state: 'running' | 'queued' | 'waiting' | 'done' | 'stopped',
): 'waiting' | 'running' | 'idle' {
  if (state === 'waiting') return 'waiting'
  if (state === 'running' || state === 'queued') return 'running'
  return 'idle'
}

/** The frame: a fixed sidebar, command palette, and header bar around Home, Quick chat, or one project. */
export function App() {
  const snapshot = useStore()
  const [view, setView] = useState<View>({ name: 'home' })
  const [creating, setCreating] = useState(false)
  const [addingWorkspace, setAddingWorkspace] = useState(false)
  const [editingWorkspaceCwd, setEditingWorkspaceCwd] = useState<
    string | undefined
  >()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [focusSignal, setFocusSignal] = useState(0)
  const [panel, setPanel] = useState<Panel>({ open: true })
  const [settingsRequest, setSettingsRequest] = useState<{
    section: SettingsSection
    seq: number
  }>({ section: 'general', seq: 0 })

  const pinnedWorkspaces = useMemo(
    () => snapshot.settings?.pinnedWorkspaces ?? [],
    [snapshot.settings?.pinnedWorkspaces],
  )
  const workspacePreferences = useMemo(
    () => snapshot.settings?.workspacePreferences ?? {},
    [snapshot.settings?.workspacePreferences],
  )
  const homeDir = snapshot.settings?.homeDir
  const pinnedHomeCwd = useMemo(
    () => findPinnedHomeWorkspace(pinnedWorkspaces, homeDir),
    [pinnedWorkspaces, homeDir],
  )
  const { workspaces, quickChats } = useMemo(
    () =>
      groupStandaloneSessions(
        snapshot.sessions,
        pinnedWorkspaces,
        homeDir,
        workspacePreferences,
      ),
    [snapshot.sessions, pinnedWorkspaces, homeDir, workspacePreferences],
  )

  useEffect(() => {
    void start()
  }, [])

  const navigate = useCallback((next: View) => {
    setErrorView(
      next.name === 'project' ? `project:${next.projectId}` : next.name,
    )
    setView(next)
  }, [])

  const newSession = useCallback(() => {
    navigate({ name: 'home' })
    setFocusSignal((value) => value + 1)
  }, [navigate])

  const project =
    view.name === 'project'
      ? snapshot.projects.find((item) => item.id === view.projectId)
      : undefined

  useEffect(() => {
    if (snapshot.ready && view.name === 'project' && !project) {
      navigate({ name: 'home' })
    }
  }, [snapshot.ready, view.name, project, navigate])

  const openProjectPage = useCallback(
    (projectId: string, sessionId?: string) => {
      const target = snapshot.projects.find((item) => item.id === projectId)
      const hubId =
        target?.channel === 'local' ? target.hubSessionId : undefined
      const isHubSession =
        sessionId !== undefined &&
        (sessionId === hubId || snapshot.sessions[sessionId]?.isHub === true)
      navigate({ name: 'project', projectId })
      setPanel((cur) =>
        sessionId && !isHubSession
          ? { open: true, sessionId }
          : { open: cur.open },
      )
      void loadProject(projectId)
    },
    [navigate, snapshot.projects, snapshot.sessions],
  )

  const openQuickChat = useCallback(
    (
      sessionId?: string,
      workspaceCwd?: string,
      preserveNoWorkspace = false,
    ) => {
      const targetCwd = resolveStandaloneTargetCwd(
        workspaceCwd,
        pinnedWorkspaces,
        homeDir,
        preserveNoWorkspace,
      )
      navigate({
        name: 'quick',
        ...(targetCwd ? { workspaceCwd: targetCwd } : {}),
      })
      setPanel((cur) =>
        sessionId ? { open: true, sessionId } : { open: cur.open },
      )
      void loadQuickChats()
    },
    [navigate, pinnedWorkspaces, homeDir],
  )

  const openWorkspace = useCallback(
    (cwd?: string, preserveNoWorkspace = false) => {
      openQuickChat(undefined, cwd, preserveNoWorkspace)
    },
    [openQuickChat],
  )

  const newWorkspaceSession = useCallback(
    (cwd: string) => {
      void createSession(null, { cwd })
        .then((created) => openQuickChat(created.sessionId, cwd))
        .catch((cause) => reportPageError('quick', cause))
    },
    [openQuickChat],
  )

  const standaloneWorkspaceFor = useCallback(
    (
      session: Session,
    ): { workspaceCwd?: string; preserveNoWorkspace: boolean } => {
      const rawCwd = session.location?.cwd?.trim()
      if (!rawCwd) return { preserveNoWorkspace: true }
      const norm = normalizeWorkspacePath(rawCwd)
      const normHome = homeDir ? normalizeWorkspacePath(homeDir) : ''
      const pinned = pinnedWorkspaces.some(
        (item) => normalizeWorkspacePath(item) === norm,
      )
      if (!pinned && normHome && norm === normHome) {
        return { preserveNoWorkspace: true }
      }
      return { workspaceCwd: rawCwd, preserveNoWorkspace: false }
    },
    [homeDir, pinnedWorkspaces],
  )

  const openStandaloneSession = useCallback(
    (session: Session) => {
      const target = standaloneWorkspaceFor(session)
      openQuickChat(
        session.sessionId,
        target.workspaceCwd,
        target.preserveNoWorkspace,
      )
    },
    [openQuickChat, standaloneWorkspaceFor],
  )

  const unpinWorkspace = useCallback(
    (cwd: string) => {
      const target = normalizeWorkspacePath(cwd)
      const next = pinnedWorkspaces.filter(
        (item) => normalizeWorkspacePath(item) !== target,
      )
      void savePreferences({ pinnedWorkspaces: next }).then(() => {
        if (
          view.name === 'quick' &&
          view.workspaceCwd &&
          normalizeWorkspacePath(view.workspaceCwd) === target
        ) {
          const fallbackCwd = findPinnedHomeWorkspace(next, homeDir)
          navigate({
            name: 'quick',
            ...(fallbackCwd ? { workspaceCwd: fallbackCwd } : {}),
          })
          setPanel((cur) => ({ open: cur.open }))
          void loadQuickChats()
        }
      })
    },
    [pinnedWorkspaces, homeDir, view, navigate],
  )

  const openSession = useCallback(
    (projectId: string | null, sessionId: string) => {
      if (!projectId) {
        const session = snapshot.sessions[sessionId]
        const target = session
          ? standaloneWorkspaceFor(session)
          : { preserveNoWorkspace: false }
        openQuickChat(
          sessionId,
          target.workspaceCwd,
          target.preserveNoWorkspace,
        )
        return
      }
      openProjectPage(projectId, sessionId)
    },
    [snapshot.sessions, standaloneWorkspaceFor, openProjectPage, openQuickChat],
  )

  const openSettingsSection = useCallback(
    (section: SettingsSection) => {
      setSettingsRequest((prev) => ({ section, seq: prev.seq + 1 }))
      navigate({ name: 'settings' })
    },
    [navigate],
  )

  const openModelsSettings = useCallback(
    () => openSettingsSection('models'),
    [openSettingsSection],
  )

  const openLarkSettings = useCallback(
    () => openSettingsSection('lark'),
    [openSettingsSection],
  )

  const openGeneralSettings = useCallback(
    () => openSettingsSection('general'),
    [openSettingsSection],
  )

  const hasSessionsRail = Boolean(project) || view.name === 'quick'
  const ready = snapshot.settings?.setup.required === false

  useEffect(() => {
    if (!ready) return
    const onShortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.shiftKey ||
        event.metaKey !== isMac ||
        event.ctrlKey === isMac
      ) {
        return
      }
      const key = event.key.toLowerCase()
      const hasOpenDialog = Boolean(
        document.querySelector('[role="dialog"][data-state="open"]'),
      )
      if (shouldToggleCommandPalette(key, paletteOpen, hasOpenDialog)) {
        event.preventDefault()
        setPaletteOpen((open) => !open)
        return
      }
      if (paletteOpen || hasOpenDialog) return
      if (event.key === ',') {
        event.preventDefault()
        openGeneralSettings()
        return
      }
      if (key === 'i' && hasSessionsRail && !isEditableTarget(event.target)) {
        event.preventDefault()
        setPanel((cur) => ({ ...cur, open: !cur.open }))
        return
      }
      if (key === 'n') {
        event.preventDefault()
        if (view.name === 'quick' && view.workspaceCwd) {
          newWorkspaceSession(view.workspaceCwd)
        } else {
          newSession()
        }
      }
    }
    window.addEventListener('keydown', onShortcut)
    return () => window.removeEventListener('keydown', onShortcut)
  }, [
    ready,
    paletteOpen,
    hasSessionsRail,
    view,
    newSession,
    newWorkspaceSession,
    openGeneralSettings,
  ])

  const paletteItems = useMemo<CommandPaletteItem[]>(() => {
    const mod = isMac ? '⌘' : 'Ctrl+'
    const projectMap = new Map(snapshot.projects.map((item) => [item.id, item]))
    const projectItems: CommandPaletteItem[] = snapshot.projects.map(
      (item) => ({
        id: `project:${item.id}`,
        group: 'Projects',
        label: projectName(item),
        detail: item.channel === 'local' ? item.cwd : 'Lark',
        iconKind: item.channel === 'lark' ? 'lark' : 'local',
        keywords: item.channel,
        onSelect: () => openProjectPage(item.id),
      }),
    )

    const workspaceItems: CommandPaletteItem[] = workspaces.map((ws) => ({
      id: `workspace:${normalizeWorkspacePath(ws.cwd)}`,
      group: 'Workspaces',
      label: ws.name,
      detail: shortHomePath(ws.cwd, homeDir),
      iconKind: 'local',
      keywords: `workspace folder sessions ${ws.cwd}`,
      onSelect: () => openWorkspace(ws.cwd),
    }))

    const sessionItems: CommandPaletteItem[] = Object.values(snapshot.sessions)
      .filter(
        (item) =>
          !item.archived &&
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
              ? workspaceDisplayName(
                  wsTarget.workspaceCwd,
                  workspacePreferences,
                )
              : 'Quick chat',
          iconKind: 'session',
          tone: sessionTone(item.state),
          keywords: item.channel,
          onSelect: () => openSession(pid, item.sessionId),
        }
      })

    const commands: CommandPaletteItem[] = [
      {
        id: 'cmd:new-session',
        group: 'Commands',
        label: 'New session',
        shortcut: `${mod}N`,
        iconKind: 'new',
        keywords: 'create compose chat',
        onSelect: newSession,
      },
      {
        id: 'cmd:new-project',
        group: 'Commands',
        label: 'New project',
        iconKind: 'local',
        keywords: 'folder lark group add',
        onSelect: () => setCreating(true),
      },
      {
        id: 'cmd:add-workspace',
        group: 'Commands',
        label: 'Add workspace…',
        iconKind: 'local',
        keywords: 'folder sessions pin workspace',
        onSelect: () => setAddingWorkspace(true),
      },
      {
        id: 'cmd:home',
        group: 'Commands',
        label: 'Go to Home',
        iconKind: 'home',
        keywords: 'overview dashboard',
        onSelect: () => navigate({ name: 'home' }),
      },
      {
        id: 'cmd:quick',
        group: 'Commands',
        label: 'Open Quick chat',
        iconKind: 'quick',
        keywords: 'scratch chat',
        onSelect: () => openQuickChat(),
      },
      {
        id: 'cmd:routines',
        group: 'Commands',
        label: 'Open Routines',
        iconKind: 'routines',
        keywords: 'schedules timers',
        onSelect: () => navigate({ name: 'routines' }),
      },
      {
        id: 'cmd:memory',
        group: 'Commands',
        label: 'Open Memory',
        iconKind: 'memory',
        keywords: 'notes memory knowledge',
        onSelect: () => navigate({ name: 'memory' }),
      },
      ...(hasSessionsRail
        ? [
            {
              id: 'cmd:toggle-panel',
              group: 'Commands' as const,
              label:
                project?.channel === 'local'
                  ? panel.open
                    ? 'Hide Threads drawer'
                    : 'Show Threads drawer'
                  : panel.open
                    ? 'Hide Sessions drawer'
                    : 'Show Sessions drawer',
              shortcut: `${mod}I`,
              iconKind: 'panel' as const,
              keywords: 'rail sidebar panel threads',
              onSelect: () => setPanel((cur) => ({ ...cur, open: !cur.open })),
            },
          ]
        : []),
      ...(view.name === 'quick' && view.workspaceCwd
        ? [
            {
              id: 'cmd:workspace-settings',
              group: 'Commands' as const,
              label: `Workspace Settings · ${workspaceDisplayName(view.workspaceCwd, workspacePreferences)}`,
              iconKind: 'settings' as const,
              keywords: 'workspace settings model environment rename',
              onSelect: () => setEditingWorkspaceCwd(view.workspaceCwd),
            },
          ]
        : []),
      {
        id: 'cmd:settings',
        group: 'Commands',
        label: 'Open Settings',
        shortcut: `${mod},`,
        iconKind: 'settings',
        keywords: 'preferences lark models',
        onSelect: openGeneralSettings,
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
        id: 'cmd:theme-light',
        group: 'Commands',
        label: 'Theme: Light',
        iconKind: 'theme',
        keywords: 'appearance warm light',
        onSelect: () => {
          void savePreferences({ theme: 'light' })
        },
      },
      {
        id: 'cmd:theme-dark',
        group: 'Commands',
        label: 'Theme: Dark',
        iconKind: 'theme',
        keywords: 'appearance dark night',
        onSelect: () => {
          void savePreferences({ theme: 'dark' })
        },
      },
      {
        id: 'cmd:theme-system',
        group: 'Commands',
        label: 'Theme: System',
        iconKind: 'theme',
        keywords: 'appearance auto system',
        onSelect: () => {
          void savePreferences({ theme: 'system' })
        },
      },
    ]

    return [...projectItems, ...workspaceItems, ...sessionItems, ...commands]
  }, [
    snapshot.projects,
    snapshot.sessions,
    workspaces,
    homeDir,
    hasSessionsRail,
    panel.open,
    navigate,
    newSession,
    openGeneralSettings,
    openProjectPage,
    openQuickChat,
    openSession,
    openSettingsSection,
    openWorkspace,
    project?.channel,
    standaloneWorkspaceFor,
    view,
    workspacePreferences,
  ])

  const allNeeds = needsYou(snapshot)
  const waiting = project
    ? allNeeds.some(
        (session) =>
          sessionProjectId(session) === project.id &&
          session.channel === project.channel,
      )
    : view.name === 'quick'
      ? allNeeds.some((session) => {
          if (session.chatKind !== 'quick') return false
          const sessionWs = standaloneWorkspaceFor(session).workspaceCwd
          if (view.workspaceCwd) {
            return (
              sessionWs !== undefined &&
              normalizeWorkspacePath(sessionWs) ===
                normalizeWorkspacePath(view.workspaceCwd)
            )
          }
          return sessionWs === undefined
        })
      : false

  if (!snapshot.settings)
    return snapshot.error ? (
      <main className={styles.hostError}>
        <Wordmark heading />
        <p role="alert">{snapshot.error}</p>
        <p className={styles.hint}>
          Fix that file and restart Vela. Settings › General shows the folder
          once it opens.
        </p>
      </main>
    ) : (
      <div className={styles.booting} aria-busy="true" />
    )
  if (snapshot.settings.setup.required)
    return <FirstRun settings={snapshot.settings} />

  const mod = isMac ? '⌘' : 'Ctrl+'

  return (
    <div className={styles.app}>
      <Sidebar
        projects={snapshot.projects}
        sessions={snapshot.sessions}
        connections={snapshot.connections}
        pinnedWorkspaces={pinnedWorkspaces}
        workspacePreferences={workspacePreferences}
        homeDir={homeDir}
        activeWorkspaceCwd={
          view.name === 'quick' ? view.workspaceCwd : undefined
        }
        activeSessionId={panel.sessionId}
        needsCount={allNeeds.length}
        current={view.name === 'project' ? view.projectId : view.name}
        onHome={() => navigate({ name: 'home' })}
        onQuick={() => openQuickChat()}
        onRoutines={() => navigate({ name: 'routines' })}
        onMemory={() => navigate({ name: 'memory' })}
        onProject={openProjectPage}
        onOpenWorkspace={(cwd) => openWorkspace(cwd)}
        onNewWorkspaceSession={newWorkspaceSession}
        onOpenQuickChatsGroup={() => openWorkspace(undefined, true)}
        onOpenStandaloneSession={openStandaloneSession}
        onOpenWorkspaceSettings={(cwd) => setEditingWorkspaceCwd(cwd)}
        onAddWorkspace={() => setAddingWorkspace(true)}
        onUnpinWorkspace={unpinWorkspace}
        onSettings={openGeneralSettings}
        onLarkSettings={openLarkSettings}
        onRemoveProject={(projectId) => {
          void removeProject(projectId).then((removed) => {
            if (
              removed &&
              view.name === 'project' &&
              view.projectId === projectId
            ) {
              navigate({ name: 'home' })
            }
          })
        }}
        newSessionShortcut={`${mod}N`}
        paletteShortcut={`${mod}K`}
        settingsShortcut={`${mod},`}
        onNewSession={newSession}
        onOpenPalette={() => setPaletteOpen(true)}
        onNewProject={() => setCreating(true)}
      />
      <div className={styles.main}>
        <HeaderBar
          project={project}
          homeDir={homeDir}
          title={
            view.name === 'quick'
              ? 'Quick chat'
              : view.name === 'routines'
                ? 'Routines'
                : view.name === 'memory'
                  ? 'Memory'
                  : view.name === 'settings'
                    ? 'Settings'
                    : undefined
          }
          waiting={waiting}
          panelOpen={hasSessionsRail ? panel.open : undefined}
          panelKind={project?.channel === 'local' ? 'threads' : 'sessions'}
          workspaceSwitcher={
            view.name === 'quick'
              ? {
                  activeCwd: view.workspaceCwd,
                  hideQuickOption:
                    Boolean(pinnedHomeCwd) && quickChats.length === 0,
                  workspaces,
                  workspacePreferences,
                  onSelectWorkspace: (cwd, preserveNoWorkspace) =>
                    openWorkspace(cwd, preserveNoWorkspace),
                  onAddWorkspace: () => setAddingWorkspace(true),
                  onOpenWorkspaceSettings: (cwd) => setEditingWorkspaceCwd(cwd),
                }
              : undefined
          }
          onTogglePanel={
            hasSessionsRail
              ? () => setPanel((cur) => ({ ...cur, open: !cur.open }))
              : undefined
          }
        />
        <main className={styles.content}>
          {view.name === 'routines' ? (
            <RoutinesPage snapshot={snapshot} />
          ) : view.name === 'memory' ? (
            <MemoryPage projects={snapshot.projects} />
          ) : view.name === 'settings' ? (
            <SettingsPage
              settings={snapshot.settings}
              requestedSection={settingsRequest}
            />
          ) : view.name === 'quick' ? (
            <QuickChatPage
              snapshot={snapshot}
              workspaceCwd={view.workspaceCwd}
              panel={panel}
              onPanel={setPanel}
              onUpdateKey={openModelsSettings}
            />
          ) : project ? (
            <ProjectPage
              snapshot={snapshot}
              project={project}
              panel={panel}
              onPanel={setPanel}
              onUpdateKey={openModelsSettings}
            />
          ) : (
            <Home
              snapshot={snapshot}
              focusSignal={focusSignal}
              onOpenProject={openProjectPage}
              onOpenQuick={openQuickChat}
              onOpenSession={openSession}
            />
          )}
        </main>
      </div>
      <CommandPalette
        open={paletteOpen}
        items={paletteItems}
        onOpenChange={setPaletteOpen}
      />
      <NewProjectDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(created) => openProjectPage(created.id)}
      />
      <AddWorkspaceDialog
        open={addingWorkspace}
        onOpenChange={setAddingWorkspace}
        onAdded={(cwd) => openWorkspace(cwd)}
      />
      <WorkspaceSettingsDialog
        open={Boolean(editingWorkspaceCwd)}
        cwd={editingWorkspaceCwd}
        pinned={
          editingWorkspaceCwd
            ? pinnedWorkspaces.some(
                (item) =>
                  normalizeWorkspacePath(item) ===
                  normalizeWorkspacePath(editingWorkspaceCwd),
              )
            : false
        }
        settings={snapshot.settings}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setEditingWorkspaceCwd(undefined)
        }}
        onUnpin={unpinWorkspace}
      />
    </div>
  )
}
