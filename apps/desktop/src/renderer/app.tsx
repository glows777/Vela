import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Session } from '../shared/bridge.ts'
import styles from './app.module.css'
import { needsYou, projectSessions, sessionProjectId } from './format.ts'
import { AddWorkspaceDialog } from './frame/add-workspace.tsx'
import { buildAppPaletteItems } from './frame/app-palette.ts'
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
} from './frame/workspace-groups.ts'
import { WorkspaceSettingsDialog } from './frame/workspace-settings.tsx'
import { Home } from './home/home.tsx'
import type { MemoryScopeFilter } from './memory/memory-model.ts'
import { MemoryPage } from './memory/memory-page.tsx'
import type { Panel } from './panel.ts'
import { ProjectPage } from './project/project-page.tsx'
import {
  ProjectSettingsDialog,
  type ProjectSettingsTab,
} from './project/project-settings.tsx'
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
  onNavigateSession,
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

/** The frame: a fixed sidebar, command palette, and header bar around Home, Quick chat, or one project. */
export function App() {
  const snapshot = useStore()
  const [view, setView] = useState<View>({ name: 'home' })
  const [creating, setCreating] = useState(false)
  const [addingWorkspace, setAddingWorkspace] = useState(false)
  const [editingWorkspaceCwd, setEditingWorkspaceCwd] = useState<
    string | undefined
  >()
  const [projectSettingsTarget, setProjectSettingsTarget] = useState<{
    projectId: string
    tab: ProjectSettingsTab
    seq: number
  }>()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [focusSignal, setFocusSignal] = useState(0)
  const [panel, setPanel] = useState<Panel>({ open: true })
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [fullViewState, setFullViewState] = useState<{
    projectId: string
    sessionId: string
  }>()
  const [settingsRequest, setSettingsRequest] = useState<{
    section: SettingsSection
    seq: number
  }>({ section: 'general', seq: 0 })
  const [memoryScopeRequest, setMemoryScopeRequest] = useState<{
    scope: MemoryScopeFilter
    seq: number
  }>({ scope: 'all', seq: 0 })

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
    setInspectorOpen(false)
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
        target?.channel === 'local' ? target.hubSessionId : target?.sessionId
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

  const [pendingNavSessionId, setPendingNavSessionId] = useState<string>()
  useEffect(() => {
    return onNavigateSession((sessionId) => {
      setPendingNavSessionId(sessionId)
    })
  }, [])
  useEffect(() => {
    if (!pendingNavSessionId || !snapshot.ready) return
    const target = snapshot.sessions[pendingNavSessionId]
    setPendingNavSessionId(undefined)
    if (target) {
      openSession(sessionProjectId(target), target.sessionId)
    }
  }, [pendingNavSessionId, snapshot.ready, snapshot.sessions, openSession])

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

  const openProjectSettings = useCallback(
    (projectId: string, tab: ProjectSettingsTab = 'general') => {
      setProjectSettingsTarget((prev) => ({
        projectId,
        tab,
        seq: (prev?.seq ?? 0) + 1,
      }))
    },
    [],
  )

  const handleRemoveProject = useCallback(
    async (projectId: string) => {
      const removed = await removeProject(projectId)
      if (removed && view.name === 'project' && view.projectId === projectId) {
        navigate({ name: 'home' })
      }
    },
    [navigate, view],
  )

  const fullViewSessionId =
    project && fullViewState?.projectId === project.id
      ? fullViewState.sessionId
      : undefined

  const setProjectFullViewSession = useCallback(
    (nextId?: string) => {
      if (!project) return
      setFullViewState(
        nextId ? { projectId: project.id, sessionId: nextId } : undefined,
      )
    },
    [project],
  )

  const inspectableSession = useMemo(() => {
    if (view.name === 'quick') {
      const list = view.workspaceCwd
        ? (workspaces.find(
            (ws) =>
              normalizeWorkspacePath(ws.cwd) ===
              normalizeWorkspacePath(view.workspaceCwd!),
          )?.sessions ?? [])
        : quickChats
      return (
        (panel.sessionId
          ? list.find((s) => s.sessionId === panel.sessionId)
          : undefined) ?? list[0]
      )
    }
    if (project?.channel === 'local') {
      const localSessions = projectSessions(snapshot, project)
      const hub =
        localSessions.find((s) => s.sessionId === project.hubSessionId) ??
        localSessions.find((s) => s.isHub)
      const threads = localSessions.filter(
        (s) => s.sessionId !== hub?.sessionId && !s.isHub,
      )
      const fullThread = fullViewSessionId
        ? threads.find(
            (s) =>
              s.sessionId === fullViewSessionId &&
              s.sessionId === panel.sessionId,
          )
        : undefined
      return fullThread ?? hub
    }
    return undefined
  }, [
    view,
    workspaces,
    quickChats,
    panel.sessionId,
    project,
    snapshot,
    fullViewSessionId,
  ])

  const inProjectFullView = Boolean(
    project?.channel === 'local' &&
      inspectableSession &&
      fullViewSessionId === inspectableSession.sessionId,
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
        if (
          inspectableSession &&
          (inProjectFullView || view.name === 'quick')
        ) {
          setInspectorOpen((cur) => !cur)
        } else {
          setInspectorOpen(false)
          setPanel((cur) => ({ ...cur, open: !cur.open }))
        }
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
    inspectableSession,
    inProjectFullView,
    view,
    newSession,
    newWorkspaceSession,
    openGeneralSettings,
  ])

  const paletteItems = useMemo<CommandPaletteItem[]>(() => {
    const mod = isMac ? '⌘' : 'Ctrl+'
    return buildAppPaletteItems({
      projects: snapshot.projects,
      workspaces,
      sessions: snapshot.sessions,
      homeDir,
      workspacePreferences,
      activeProject: project,
      activeWorkspaceCwd: view.name === 'quick' ? view.workspaceCwd : undefined,
      hasSessionsRail,
      panelOpen: panel.open,
      canInspect: Boolean(inspectableSession),
      inspectorOpen,
      inProjectFullView,
      mod,
      standaloneWorkspaceFor,
      openProjectPage,
      openWorkspace,
      openSession,
      newSession,
      openNewProject: () => setCreating(true),
      openAddWorkspace: () => setAddingWorkspace(true),
      goHome: () => navigate({ name: 'home' }),
      openQuickChat,
      goRoutines: () => navigate({ name: 'routines' }),
      goMemory: () => navigate({ name: 'memory' }),
      togglePanel: () => {
        setInspectorOpen(false)
        setPanel((cur) => ({ ...cur, open: !cur.open }))
      },
      toggleInspector: () => setInspectorOpen((cur) => !cur),
      openProjectSettings,
      openWorkspaceSettings: (cwd) => setEditingWorkspaceCwd(cwd),
      openGeneralSettings,
      openSettingsSection,
      setTheme: (theme) => {
        void savePreferences({ theme })
      },
    })
  }, [
    snapshot.projects,
    snapshot.sessions,
    workspaces,
    homeDir,
    hasSessionsRail,
    panel.open,
    inspectableSession,
    inspectorOpen,
    inProjectFullView,
    navigate,
    newSession,
    openGeneralSettings,
    openProjectPage,
    openProjectSettings,
    openQuickChat,
    openSession,
    openSettingsSection,
    openWorkspace,
    project,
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
        onOpenProjectSettings={(projectId) => openProjectSettings(projectId)}
        onRemoveProject={(projectId) => {
          void handleRemoveProject(projectId)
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
          inspectorOpen={inspectableSession ? inspectorOpen : undefined}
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
              ? () => {
                  if (inspectorOpen) {
                    setInspectorOpen(false)
                    setPanel((cur) => ({ ...cur, open: true }))
                  } else {
                    setPanel((cur) => ({ ...cur, open: !cur.open }))
                  }
                }
              : undefined
          }
          onToggleInspector={
            inspectableSession
              ? () => setInspectorOpen((cur) => !cur)
              : undefined
          }
          onOpenProjectSettings={
            project ? (projectId) => openProjectSettings(projectId) : undefined
          }
        />
        <main className={styles.content}>
          {view.name === 'routines' ? (
            <RoutinesPage snapshot={snapshot} />
          ) : view.name === 'memory' ? (
            <MemoryPage
              projects={snapshot.projects}
              requestedScope={memoryScopeRequest}
            />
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
              inspectorOpen={inspectorOpen}
              onPanel={setPanel}
              onCloseInspector={() => setInspectorOpen(false)}
              onOpenWorkspaceSettings={(cwd) => setEditingWorkspaceCwd(cwd)}
              onUpdateKey={openModelsSettings}
            />
          ) : project ? (
            <ProjectPage
              snapshot={snapshot}
              project={project}
              panel={panel}
              fullViewSessionId={fullViewSessionId}
              inspectorOpen={inspectorOpen}
              onFullViewSessionChange={setProjectFullViewSession}
              onCloseInspector={() => setInspectorOpen(false)}
              onOpenProjectSettings={(projectId) =>
                openProjectSettings(projectId)
              }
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
      <ProjectSettingsDialog
        open={Boolean(projectSettingsTarget)}
        project={
          projectSettingsTarget
            ? snapshot.projects.find(
                (item) => item.id === projectSettingsTarget.projectId,
              )
            : undefined
        }
        initialTab={projectSettingsTarget?.tab}
        tabSeq={projectSettingsTarget?.seq}
        settings={snapshot.settings}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setProjectSettingsTarget(undefined)
        }}
        onOpenMemoryPage={(projectId) => {
          setMemoryScopeRequest((prev) => ({
            scope: projectId,
            seq: prev.seq + 1,
          }))
          navigate({ name: 'memory' })
        }}
        onRemoveProject={handleRemoveProject}
      />
    </div>
  )
}
