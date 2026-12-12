import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Session } from '../shared/bridge.ts'
import styles from './app.module.css'
import { useApprovalDraftCleanup } from './components/approval-drafts.ts'
import { needsYou, sessionProjectId, unusedSession } from './format.ts'
import { AppDialogs, type SessionDeleteTarget } from './frame/app-dialogs.tsx'
import { useAppNavigation } from './frame/app-navigation.ts'
import { buildAppPaletteItems } from './frame/app-palette.ts'
import { BootScreen } from './frame/boot-screen.tsx'
import { HeaderBar } from './frame/header-bar.tsx'
import { Sidebar } from './frame/sidebar.tsx'
import { useAppShortcuts } from './frame/use-app-shortcuts.ts'
import { useViewFade } from './frame/use-view-fade.ts'
import {
  findPinnedHomeWorkspace,
  normalizeWorkspacePath,
  resolveInspectableSession,
  useWorkspaceGroups,
} from './frame/workspace-groups.ts'
import { WorkspaceHistory } from './history/workspace-history.tsx'
import { Home } from './home/home.tsx'
import type { MemoryScopeFilter } from './memory/memory-model.ts'
import { MemoryPage } from './memory/memory-page.tsx'
import type { Panel } from './panel.ts'
import { ProjectPage } from './project/project-page.tsx'
import type { ProjectSettingsTab } from './project/project-settings.tsx'
import { QuickChatPage } from './quick/quick-page.tsx'
import { RoutinesPage } from './routines/routines-page.tsx'
import { CheckoutConfirmationHost } from './session/checkout-controls.tsx'
import { InspectorNavigation } from './session/inspector-navigation.ts'
import { MessageSearchSession } from './session/message-search-session.tsx'
import {
  SettingsPage,
  type SettingsSection,
} from './settings/settings-page.tsx'
import { useSettingsMenuEvent } from './settings/use-settings-menu-event.ts'
import { FirstRun } from './setup/first-run.tsx'
import {
  deleteSession,
  loadProject,
  loadQuickChats,
  onNavigateSession,
  pinWorkspace,
  refresh,
  removeProject,
  reportPageError,
  savePreferences,
  start,
  useStore,
} from './store.ts'
import { showUndo } from './ui/undo-bar.tsx'
import {
  type Resume,
  useUpdateRecovery,
  useUpdateSnapshot,
} from './update-drafts.ts'

const isMac = navigator.platform.startsWith('Mac')

/** The frame: a fixed sidebar, command palette, and header bar around Home, Quick chat, or one project. */
export function App({ resume }: { resume?: Resume }) {
  const snapshot = useStore()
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
  const [historyCwd, setHistoryCwd] = useState<string>()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [renamingSession, setRenamingSession] = useState<Session>()
  const [deleteTarget, setDeleteTarget] = useState<SessionDeleteTarget>()
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [focusSignal, setFocusSignal] = useState(0)
  const [panel, setPanel] = useState<Panel>(resume?.panel ?? { open: true })
  const appRef = useRef<HTMLDivElement>(null)
  const {
    view,
    navigate,
    memoryNavigationGuard,
    openQuickChat,
    newWorkspaceSession,
    focusSessionId,
    consumeComposerFocus,
    inspectorOpen,
    setInspectorOpen,
    fullViewSessionId,
    setFullViewState,
    setProjectFullViewSession,
    navigation,
  } = useAppNavigation(setPanel, snapshot, resume?.view)
  useUpdateRecovery(
    resume,
    Boolean(snapshot.ready && snapshot.connections.local?.connected),
  )
  useUpdateSnapshot(view, panel, fullViewSessionId)
  useApprovalDraftCleanup(snapshot)
  useViewFade(
    appRef,
    view,
    view.name === 'project' ? fullViewSessionId : panel.sessionId,
  )
  const [settingsRequest, setSettingsRequest] = useState<{
    section: SettingsSection
    seq: number
  }>({ section: 'general', seq: 0 })
  const [memoryScopeRequest, setMemoryScopeRequest] = useState<{
    scope: MemoryScopeFilter
    seq: number
  }>({ scope: 'all', seq: 0 })

  const selectedId =
    view.name === 'quick'
      ? panel.sessionId
      : view.name === 'history' && !view.target.projectId
        ? view.target.sessionId
        : undefined
  const {
    workspaces,
    quickChats,
    pinnedWorkspaces,
    workspacePreferences,
    homeDir,
    pinnedHomeCwd,
  } = useWorkspaceGroups(snapshot, selectedId)

  useEffect(() => {
    void start()
  }, [])

  useEffect(() => {
    if (snapshot.settings?.sidebarCollapsed !== undefined) {
      setSidebarCollapsed(snapshot.settings.sidebarCollapsed)
    }
  }, [snapshot.settings?.sidebarCollapsed])

  const toggleSidebar = useCallback(() => {
    const next = !sidebarCollapsed
    setSidebarCollapsed(next)
    void savePreferences({ sidebarCollapsed: next })
  }, [sidebarCollapsed])

  const newSession = useCallback(() => {
    navigate({ name: 'home' }, () => setFocusSignal((value) => value + 1))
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
      navigate({ name: 'project', projectId }, () => {
        setFullViewState((cur) =>
          cur?.projectId === projectId && cur.sessionId === sessionId
            ? cur
            : undefined,
        )
        setPanel((cur) =>
          sessionId && !isHubSession
            ? { open: true, sessionId }
            : { open: cur.open },
        )
        void loadProject(projectId)
      })
    },
    [navigate, snapshot.projects, snapshot.sessions, setFullViewState],
  )

  const openWorkspace = useCallback(
    (cwd?: string, preserveNoWorkspace = false) => {
      openQuickChat(undefined, cwd, preserveNoWorkspace)
    },
    [openQuickChat],
  )

  const newContextualSession = useCallback(() => {
    if (view.name === 'quick' && view.workspaceCwd) {
      newWorkspaceSession(view.workspaceCwd)
    } else {
      newSession()
    }
  }, [view, newWorkspaceSession, newSession])

  const standaloneWorkspaceFor = useCallback(
    (
      session: Session,
    ): { workspaceCwd?: string; preserveNoWorkspace: boolean } => {
      const rawCwd = (session.workspaceCwd ?? session.location?.cwd)?.trim()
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
      void savePreferences({ pinnedWorkspaces: next })
        .then(() => {
          showUndo({
            message: 'Removed workspace from sidebar.',
            onUndo: async () => {
              await pinWorkspace(cwd)
            },
          })
        })
        .catch((cause) => reportPageError('quick', cause))
    },
    [pinnedWorkspaces, homeDir, view, navigate],
  )

  const openSession = useCallback(
    (projectId: string | null, sessionId: string, resolved?: Session) => {
      if (!projectId) {
        const session = snapshot.sessions[sessionId] ?? resolved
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
  const navRefreshRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    return onNavigateSession((sessionId) => {
      navRefreshRef.current = undefined
      setPendingNavSessionId(sessionId)
    })
  }, [])

  useEffect(() => {
    if (!pendingNavSessionId || !snapshot.ready) return
    const target = snapshot.sessions[pendingNavSessionId]
    if (target) {
      navRefreshRef.current = undefined
      setPendingNavSessionId(undefined)
      openSession(sessionProjectId(target), target.sessionId)
      return
    }
    if (navRefreshRef.current === pendingNavSessionId) {
      setPendingNavSessionId(undefined)
      return
    }
    navRefreshRef.current = pendingNavSessionId
    void refresh()
  }, [pendingNavSessionId, snapshot.ready, snapshot.sessions, openSession])

  const openSettingsSection = useCallback(
    (section: SettingsSection) => {
      navigate({ name: 'settings' }, () => {
        setSettingsRequest((prev) => ({ section, seq: prev.seq + 1 }))
      })
    },
    [navigate],
  )
  useSettingsMenuEvent(openSettingsSection)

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

  const inspectableSession = useMemo(
    () =>
      resolveInspectableSession({
        snapshot,
        viewName: view.name,
        workspaceCwd: view.name === 'quick' ? view.workspaceCwd : undefined,
        workspaces,
        quickChats,
        project,
        panelSessionId: panel.sessionId,
        fullViewSessionId,
      }),
    [
      snapshot,
      view,
      workspaces,
      quickChats,
      project,
      panel.sessionId,
      fullViewSessionId,
    ],
  )

  const fullViewCandidate =
    project && fullViewSessionId && panel.sessionId === fullViewSessionId
      ? snapshot.sessions[fullViewSessionId]
      : undefined
  const fullViewSession = fullViewCandidate?.isHub
    ? undefined
    : fullViewCandidate
  const inProjectFullView = Boolean(fullViewSession)

  const hasSessionsRail = Boolean(project)
  const ready = snapshot.settings?.setup.required === false

  const toggleThreadsPanel = useCallback(() => {
    if (inspectorOpen) {
      setInspectorOpen(false)
      setPanel((cur) => ({ ...cur, open: true }))
    } else if (inProjectFullView) {
      setFullViewState(undefined)
      setPanel((cur) => ({ ...cur, open: true }))
    } else {
      setPanel((cur) => ({ ...cur, open: !cur.open }))
    }
  }, [inspectorOpen, inProjectFullView, setInspectorOpen, setFullViewState])

  const activeStandaloneSession =
    view.name === 'quick' && panel.sessionId
      ? snapshot.sessions[panel.sessionId]
      : undefined

  useAppShortcuts({
    ready,
    isMac,
    paletteOpen,
    hasSessionsRail,
    canInspect: Boolean(inspectableSession),
    isQuickView: view.name === 'quick',
    activeWorkspaceCwd: view.name === 'quick' ? view.workspaceCwd : undefined,
    onTogglePalette: () => setPaletteOpen((open) => !open),
    onToggleSidebar: toggleSidebar,
    onOpenGeneralSettings: openGeneralSettings,
    onToggleInspector: () => setInspectorOpen((cur) => !cur),
    onTogglePanel: toggleThreadsPanel,
    onNewWorkspaceSession: newWorkspaceSession,
    onNewSession: newSession,
  })

  const currentView = useRef(view)
  currentView.current = view
  const removeSession = useCallback(
    (sessionId: string) => {
      void deleteSession(sessionId)
        .then((deleted) => {
          if (!deleted) return
          const active = currentView.current
          if (
            active.name === 'history' &&
            active.target.sessionId === sessionId
          )
            navigate({ name: 'home' })
          setPanel((cur) =>
            cur.sessionId === sessionId ? { open: cur.open } : cur,
          )
        })
        .catch((cause) => reportPageError('quick', cause))
    },
    [navigate],
  )
  const requestDeleteSession = useCallback(
    (session: Session, trigger?: HTMLButtonElement) => {
      // Worktree deletion has its own checkout confirmation in the store.
      if (unusedSession(session) || session.worktreeId)
        removeSession(session.sessionId)
      else setDeleteTarget({ session, trigger })
    },
    [removeSession],
  )

  const paletteItems = useMemo(() => {
    const mod = isMac ? '⌘' : 'Ctrl+'
    const shiftMod = isMac ? '⇧⌘' : 'Ctrl+Shift+'
    return buildAppPaletteItems({
      projects: snapshot.projects,
      workspaces,
      sessions: snapshot.sessions,
      homeDir,
      workspacePreferences,
      activeProject: project,
      activeWorkspaceCwd: view.name === 'quick' ? view.workspaceCwd : undefined,
      activeStandaloneSession,
      hasSessionsRail,
      panelOpen: panel.open && !inProjectFullView,
      sidebarCollapsed,
      canInspect: Boolean(inspectableSession),
      inspectorOpen,
      mod,
      shiftMod,
      standaloneWorkspaceFor,
      openProjectPage,
      openWorkspace,
      openSession,
      newSession: newContextualSession,
      openNewProject: () => setCreating(true),
      openAddWorkspace: () => setAddingWorkspace(true),
      goHome: () => navigate({ name: 'home' }),
      openQuickChat: () => openQuickChat(undefined, undefined, true),
      goRoutines: () => navigate({ name: 'routines' }),
      goMemory: () => navigate({ name: 'memory' }),
      toggleSidebar,
      togglePanel: toggleThreadsPanel,
      toggleInspector: () => setInspectorOpen((cur) => !cur),
      openProjectSettings,
      openWorkspaceSettings: (cwd) => setEditingWorkspaceCwd(cwd),
      onRenameSession: (target) => setRenamingSession(target),
      onDeleteSession: requestDeleteSession,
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
    sidebarCollapsed,
    inspectableSession,
    inspectorOpen,
    inProjectFullView,
    navigate,
    newContextualSession,
    openGeneralSettings,
    openProjectPage,
    openProjectSettings,
    openQuickChat,
    openSession,
    openSettingsSection,
    openWorkspace,
    project,
    requestDeleteSession,
    activeStandaloneSession,
    standaloneWorkspaceFor,
    toggleSidebar,
    toggleThreadsPanel,
    view,
    workspacePreferences,
    setInspectorOpen,
  ])

  const allNeeds = needsYou(snapshot)
  const waiting = project
    ? allNeeds.some(
        (s) =>
          sessionProjectId(s) === project.id && s.channel === project.channel,
      )
    : view.name === 'quick' &&
      allNeeds.some((s) => {
        if (s.chatKind !== 'quick') return false
        const ws = standaloneWorkspaceFor(s).workspaceCwd
        return view.workspaceCwd
          ? ws !== undefined &&
              normalizeWorkspacePath(ws) ===
                normalizeWorkspacePath(view.workspaceCwd)
          : ws === undefined
      })

  if (!snapshot.settings)
    return <BootScreen error={snapshot.error} onRetry={() => void refresh()} />
  if (snapshot.settings.setup.required)
    return <FirstRun settings={snapshot.settings} />

  const mod = isMac ? '⌘' : 'Ctrl+'

  const history = workspaces.find((w) => w.cwd === historyCwd)
  const activeCwd =
    view.name === 'quick'
      ? view.workspaceCwd
      : workspaces.find((w) =>
          w.sessions.some((s) => s.sessionId === selectedId),
        )?.cwd
  const headerBar = (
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
                : view.name === 'history'
                  ? snapshot.sessions[view.target.sessionId]?.task ||
                    view.target.sessionTitle ||
                    'Message'
                  : undefined
      }
      onHistory={activeCwd ? () => setHistoryCwd(activeCwd) : undefined}
      fullViewTitle={
        inProjectFullView ? fullViewSession?.task || 'New thread' : undefined
      }
      waiting={waiting}
      sidebarCollapsed={sidebarCollapsed}
      isMac={isMac}
      panelOpen={hasSessionsRail ? panel.open && !inProjectFullView : undefined}
      panelKind="threads"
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
      onToggleSidebar={toggleSidebar}
      onTogglePanel={hasSessionsRail ? toggleThreadsPanel : undefined}
      onToggleInspector={
        inspectableSession ? () => setInspectorOpen((cur) => !cur) : undefined
      }
      onOpenProjectSettings={
        project ? (projectId) => openProjectSettings(projectId) : undefined
      }
    />
  )

  return (
    <div
      ref={appRef}
      className={styles.app}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
    >
      <CheckoutConfirmationHost />
      <Sidebar
        projects={snapshot.projects}
        sessions={snapshot.sessions}
        connections={snapshot.connections}
        workspaces={workspaces}
        quickChats={quickChats}
        onHistory={setHistoryCwd}
        activeWorkspaceCwd={activeCwd}
        activeSessionId={selectedId}
        needsCount={allNeeds.length}
        current={
          view.name === 'project'
            ? view.projectId
            : view.name === 'history' && activeCwd
              ? 'quick'
              : view.name
        }
        collapsed={sidebarCollapsed}
        sidebarShortcut={`${mod}\\`}
        onToggleCollapse={toggleSidebar}
        onHome={() => navigate({ name: 'home' })}
        onQuick={() => openQuickChat(undefined, undefined, true)}
        onRoutines={() => navigate({ name: 'routines' })}
        onMemory={() => navigate({ name: 'memory' })}
        onProject={openProjectPage}
        onOpenWorkspace={(cwd) => openWorkspace(cwd)}
        onNewWorkspaceSession={newWorkspaceSession}
        onOpenQuickChatsGroup={() => openWorkspace(undefined, true)}
        onOpenStandaloneSession={openStandaloneSession}
        onDeleteSession={requestDeleteSession}
        onOpenWorkspaceSettings={(cwd) => setEditingWorkspaceCwd(cwd)}
        onAddWorkspace={() => setAddingWorkspace(true)}
        onUnpinWorkspace={unpinWorkspace}
        onSettings={openGeneralSettings}
        onLarkSettings={openLarkSettings}
        onOpenProjectSettings={openProjectSettings}
        onRemoveProject={handleRemoveProject}
        newSessionShortcut={`${mod}N`}
        paletteShortcut={`${mod}K`}
        settingsShortcut={`${mod},`}
        onNewSession={newContextualSession}
        onOpenPalette={() => setPaletteOpen(true)}
        onNewProject={() => setCreating(true)}
      />
      <InspectorNavigation.Provider value={navigation}>
        {view.name === 'history' ? (
          <div className={styles.main}>
            {headerBar}
            <MessageSearchSession
              key={JSON.stringify(view.target)}
              target={view.target}
              currentTitle={snapshot.sessions[view.target.sessionId]?.task}
              projects={snapshot.projects}
              onContinue={openSession}
            />
          </div>
        ) : view.name === 'quick' ? (
          <QuickChatPage
            snapshot={snapshot}
            focusSessionId={focusSessionId}
            onComposerFocused={consumeComposerFocus}
            workspaceCwd={view.workspaceCwd}
            panel={panel}
            inspectorOpen={inspectorOpen}
            header={headerBar}
            onPanel={setPanel}
            onSelectWorkspace={openWorkspace}
            onCloseInspector={() => setInspectorOpen(false)}
            onOpenInspector={() => setInspectorOpen(true)}
            onOpenWorkspaceSettings={(cwd) => setEditingWorkspaceCwd(cwd)}
            onUpdateKey={openModelsSettings}
            onNewSession={newContextualSession}
            onOpenPalette={() => setPaletteOpen(true)}
            onOpenModelsSettings={openModelsSettings}
            onOpenLarkSettings={openLarkSettings}
          />
        ) : project ? (
          <ProjectPage
            snapshot={snapshot}
            project={project}
            panel={panel}
            fullViewSessionId={fullViewSessionId}
            inspectorOpen={inspectorOpen}
            header={headerBar}
            onFullViewSessionChange={setProjectFullViewSession}
            onCloseInspector={() => setInspectorOpen(false)}
            onOpenInspector={() => setInspectorOpen(true)}
            onOpenProjectSettings={(projectId) =>
              openProjectSettings(projectId)
            }
            onPanel={setPanel}
            onUpdateKey={openModelsSettings}
            onNewSession={newContextualSession}
            onOpenPalette={() => setPaletteOpen(true)}
            onOpenModelsSettings={openModelsSettings}
            onOpenLarkSettings={openLarkSettings}
          />
        ) : (
          <div className={styles.main}>
            {headerBar}
            <main className={styles.content}>
              {view.name === 'routines' ? (
                <RoutinesPage snapshot={snapshot} />
              ) : view.name === 'memory' ? (
                <MemoryPage
                  projects={snapshot.projects}
                  requestedScope={memoryScopeRequest}
                  navigationGuard={memoryNavigationGuard}
                />
              ) : view.name === 'settings' ? (
                <SettingsPage
                  settings={snapshot.settings}
                  requestedSection={settingsRequest}
                />
              ) : (
                <Home
                  resumePick={resume?.homePick}
                  snapshot={snapshot}
                  focusSignal={focusSignal}
                  onOpenProject={openProjectPage}
                  onOpenQuick={openQuickChat}
                  onOpenWorkspace={(cwd, sessionId) =>
                    openQuickChat(sessionId, cwd)
                  }
                  onOpenSession={openSession}
                  onOpenPalette={() => setPaletteOpen(true)}
                  onOpenModelsSettings={openModelsSettings}
                  onOpenLarkSettings={openLarkSettings}
                />
              )}
            </main>
          </div>
        )}
      </InspectorNavigation.Provider>
      {history && (
        <WorkspaceHistory
          workspace={history}
          onClose={() => setHistoryCwd(undefined)}
          onOpen={openStandaloneSession}
          onMessage={(target) => navigate({ name: 'history', target })}
          onRename={setRenamingSession}
          onDelete={requestDeleteSession}
        />
      )}
      <AppDialogs
        paletteOpen={paletteOpen}
        paletteItems={paletteItems}
        messageSearch={{
          projectId:
            (view.name === 'history' ? view.target.projectId : project?.id) ??
            undefined,
          onMessage: (target) => navigate({ name: 'history', target }),
        }}
        onPaletteOpenChange={setPaletteOpen}
        creatingProject={creating}
        onCreatingProjectChange={setCreating}
        onProjectCreated={(id) => openProjectPage(id)}
        addingWorkspace={addingWorkspace}
        onAddingWorkspaceChange={setAddingWorkspace}
        onWorkspaceAdded={openWorkspace}
        editingWorkspaceCwd={editingWorkspaceCwd}
        pinnedWorkspaces={pinnedWorkspaces}
        settings={snapshot.settings}
        onCloseWorkspaceSettings={() => setEditingWorkspaceCwd(undefined)}
        onUnpinWorkspace={unpinWorkspace}
        projectSettingsTarget={projectSettingsTarget}
        projects={snapshot.projects}
        onCloseProjectSettings={() => setProjectSettingsTarget(undefined)}
        onOpenMemoryPage={(scope) => {
          setMemoryScopeRequest((p) => ({ scope, seq: p.seq + 1 }))
          navigate({ name: 'memory' })
        }}
        onRemoveProject={handleRemoveProject}
        renamingSession={renamingSession}
        onCloseRenameSession={() => setRenamingSession(undefined)}
        deleteTarget={deleteTarget}
        onCloseDeleteSession={() => setDeleteTarget(undefined)}
        onConfirmDeleteSession={removeSession}
      />
    </div>
  )
}
