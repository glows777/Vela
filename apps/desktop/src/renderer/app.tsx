import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ThemeAppearance } from '../shared/bridge.ts'
import type { HerdrTerminal } from '../shared/herdr.ts'
import { styles } from './app-styles.ts'
import { useApprovalDraftCleanup } from './components/approval-drafts.ts'
import { needsYou } from './format.ts'
import { AppDialogs } from './frame/app-dialogs.tsx'
import {
  errorViewFor,
  pageHeadingFor,
  resolveInitialNavigation,
  useAppNavigation,
  usePendingSessionNavigation,
} from './frame/app-navigation.ts'
import { buildAppPaletteItems } from './frame/app-palette.ts'
import { BootScreen } from './frame/boot-screen.tsx'
import { HeaderBar } from './frame/header-bar.tsx'
import {
  resolveActiveStopSession,
  resolveInspectableSession,
  useProjectPanel,
} from './frame/project-panel.ts'
import { Sidebar } from './frame/sidebar.tsx'
import { useAppShortcuts } from './frame/use-app-shortcuts.ts'
import { useViewFade } from './frame/use-view-fade.ts'
import { HerdrChatView, type HerdrDrawerTab } from './herdr/herdr-chat-view.tsx'
import { herdrNeedsYou } from './herdr/herdr-sidebar-model.ts'
import { getHerdrBridge, useHerdrStoreState } from './herdr/herdr-store.ts'
import {
  buildHerdrRunInput,
  type NewAgentPrefill,
} from './herdr/new-agent-dialog.tsx'
import { SidebarAgents, SidebarHerdrFooter } from './herdr/sidebar-agents.tsx'
import { Home } from './home/home.tsx'
import type { MemoryScopeFilter } from './memory/memory-model.ts'
import { MemoryPage } from './memory/memory-page.tsx'
import type { Panel } from './panel.ts'
import { ProjectPage } from './project/project-page.tsx'
import type { ProjectSettingsTab } from './project/project-settings.tsx'
import { useMainSession } from './project/use-main-session.ts'
import { RoutinesPage } from './routines/routines-page.tsx'
import { CheckoutConfirmationHost } from './session/checkout-controls.tsx'
import { InspectorNavigation } from './session/inspector-navigation.ts'
import { MessageSearchSession } from './session/message-search-session.tsx'
import {
  SettingsPage,
  type SettingsSection,
} from './settings/settings-page.tsx'
import { useSettingsMenuEvent } from './settings/use-settings-menu-event.ts'
import { FirstRun, useFirstRun } from './setup/first-run.tsx'
import {
  loadProject,
  refresh,
  removeProject,
  reportPageError,
  savePreferences,
  start,
  stop,
  useFrameSnapshot,
} from './store.ts'
import { type Resume, useUpdateLifecycle } from './update-drafts.ts'

const isMac = navigator.platform.startsWith('Mac')
const EMPTY_PALETTE_ITEMS: ReturnType<typeof buildAppPaletteItems> = []

/** The frame: a fixed sidebar, command palette, and header bar around Home or one project. */
export function App({ resume }: { resume?: Resume }) {
  const snapshot = useFrameSnapshot()
  const { snapshot: herdrSnapshot, ready: herdrReady } = useHerdrStoreState()
  const [creating, setCreating] = useState(false)
  const [creatingAgent, setCreatingAgent] = useState(false)
  const [agentPrefill, setAgentPrefill] = useState<NewAgentPrefill>()
  const [launchedAgent, setLaunchedAgent] = useState<HerdrTerminal>()
  const [agentLaunchHint, setAgentLaunchHint] = useState<{
    address: string
    initialDrawer?: HerdrDrawerTab | null
    initialNotice?: string | null
    initialPendingMessage?: string | null
    autoFocusComposer?: boolean
  }>()
  const [projectSettingsTarget, setProjectSettingsTarget] = useState<{
    projectId: string
    tab: ProjectSettingsTab
    seq: number
  }>()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [focusSignal, setFocusSignal] = useState(0)
  const [initialNav] = useState(() => resolveInitialNavigation(resume))
  const [panel, setPanel] = useState<Panel>(initialNav.panel)
  const appRef = useRef<HTMLDivElement>(null)
  const { ready, onContinue } = useFirstRun(snapshot)
  const {
    view,
    navigate,
    goBack,
    goForward,
    memoryNavigationGuard,
    newProjectThread,
    inspectorOpen,
    setInspectorOpen,
    fullViewSessionId,
    setFullViewState,
    setProjectFullViewSession,
    navigation,
  } = useAppNavigation(panel, setPanel, snapshot, initialNav, ready)
  const project =
    view.name === 'project'
      ? snapshot.projects.find((item) => item.id === view.projectId)
      : undefined
  const activeAgent =
    view.name === 'agent'
      ? (herdrSnapshot.terminals.find(
          (terminal) => terminal.address === view.address,
        ) ??
        (launchedAgent?.address === view.address ? launchedAgent : undefined))
      : undefined
  const {
    threadCounts,
    threadsOpen,
    projectPanel,
    updateProjectPanel,
    setPanelChoice,
  } = useProjectPanel(snapshot, project, panel, setPanel, resume)
  useUpdateLifecycle(resume, snapshot, view, projectPanel, fullViewSessionId)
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

  const homeDir = snapshot.settings?.homeDir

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

  useEffect(() => {
    if (snapshot.ready && view.name === 'project' && !project) {
      navigate({ name: 'home' })
    }
  }, [snapshot.ready, view.name, project, navigate])

  useEffect(() => {
    if (
      launchedAgent &&
      herdrSnapshot.terminals.some((t) => t.address === launchedAgent.address)
    ) {
      setLaunchedAgent(undefined)
    }
  }, [herdrSnapshot.terminals, launchedAgent])

  useEffect(() => {
    if (!herdrReady || view.name !== 'agent' || activeAgent) return
    if (herdrSnapshot.connection === 'disconnected' && !herdrSnapshot.error) {
      return
    }
    navigate({ name: 'home' })
  }, [
    herdrReady,
    view.name,
    activeAgent,
    herdrSnapshot.connection,
    herdrSnapshot.error,
    navigate,
  ])

  useEffect(() => {
    if (
      agentLaunchHint &&
      (view.name !== 'agent' || view.address !== agentLaunchHint.address)
    ) {
      setAgentLaunchHint(undefined)
    }
  }, [view, agentLaunchHint])

  const openAgent = useCallback(
    (address: string) => {
      setAgentLaunchHint((prev) =>
        prev?.address === address ? prev : undefined,
      )
      navigate({ name: 'agent', address })
    },
    [navigate],
  )

  const openNewAgent = useCallback((prefill?: NewAgentPrefill) => {
    setAgentPrefill(prefill)
    setCreatingAgent(true)
  }, [])

  const handleAgentCreated = useCallback(
    (created: HerdrTerminal, firstMessage?: string) => {
      const trimmedFirst = firstMessage?.trim() || ''
      setLaunchedAgent(created)
      if (created.first_message?.sent === false) {
        const reason = created.first_message.reason
          ? ` (${created.first_message.reason})`
          : ''
        setAgentLaunchHint({
          address: created.address,
          initialDrawer: 'terminal',
          initialNotice: `First message was not delivered${reason}. Check Terminal for a startup or trust prompt, then send again.`,
        })
      } else if (trimmedFirst) {
        setAgentLaunchHint({
          address: created.address,
          initialPendingMessage: trimmedFirst,
        })
      } else {
        setAgentLaunchHint({
          address: created.address,
          autoFocusComposer: true,
        })
      }
      navigate({ name: 'agent', address: created.address })
    },
    [navigate],
  )

  const handleLaunchHerdrAgent = useCallback(
    async ({
      agent,
      text,
      cwd,
    }: {
      agent: string
      text: string
      cwd?: string
    }): Promise<boolean> => {
      const bridge = getHerdrBridge()
      if (!bridge) return false
      const created = await bridge.run(
        buildHerdrRunInput({
          machine: '',
          agent,
          folder: cwd ?? '',
          name: '',
          firstMessage: text,
        }),
      )
      handleAgentCreated(created, text)
      return true
    },
    [handleAgentCreated],
  )

  useEffect(() => {
    return getHerdrBridge()?.onNavigateTerminal((address) => {
      openAgent(address)
    })
  }, [openAgent])

  const openProjectPage = useCallback(
    (projectId: string, sessionId?: string) => {
      const target = snapshot.projects.find((item) => item.id === projectId)
      const hubId =
        target?.channel === 'local' ? target.hubSessionId : target?.sessionId
      const isHubSession =
        sessionId !== undefined &&
        (sessionId === hubId || snapshot.sessions[sessionId]?.isHub === true)
      const openingThread = Boolean(sessionId && !isHubSession)
      navigate(
        { name: 'project', projectId },
        () => {
          setFullViewState((cur) =>
            cur?.projectId === projectId && cur.sessionId === sessionId
              ? cur
              : undefined,
          )
          setPanel(openingThread ? { open: true, sessionId } : { open: true })
          if (openingThread)
            setPanelChoice((choices) => ({ ...choices, [projectId]: true }))
          void loadProject(projectId)
        },
        openingThread ? { panelSessionId: sessionId } : undefined,
      )
    },
    [
      navigate,
      snapshot.projects,
      snapshot.sessions,
      setFullViewState,
      setPanelChoice,
    ],
  )

  const newContextualSession = useCallback(() => {
    if (project?.channel === 'local') {
      newProjectThread(project.id, (sessionId) =>
        updateProjectPanel({ open: true, sessionId }),
      )
      return
    }
    if (herdrSnapshot.connection === 'connected') {
      openNewAgent()
      return
    }
    newSession()
  }, [
    project,
    newProjectThread,
    updateProjectPanel,
    herdrSnapshot.connection,
    openNewAgent,
    newSession,
  ])

  const openSession = useCallback(
    (projectId: string | null, sessionId: string) => {
      if (!projectId) {
        navigate({ name: 'home' })
        return
      }
      openProjectPage(projectId, sessionId)
    },
    [navigate, openProjectPage],
  )

  usePendingSessionNavigation(snapshot, openSession)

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

  const openHerdrSettings = useCallback(
    () => openSettingsSection('herdr'),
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

  const inspectableSession = resolveInspectableSession({
    snapshot,
    project,
    panelSessionId: panel.sessionId,
    fullViewSessionId,
  })

  const fullViewCandidate =
    project && fullViewSessionId && panel.sessionId === fullViewSessionId
      ? snapshot.sessions[fullViewSessionId]
      : undefined
  const fullViewSession = fullViewCandidate?.isHub
    ? undefined
    : fullViewCandidate
  const inProjectFullView = Boolean(fullViewSession)

  const hasSessionsRail = Boolean(project)
  const mainSession = useMainSession(
    project,
    snapshot.sessions,
    snapshot.connections.local?.connected !== false,
    inProjectFullView,
  )

  const toggleThreadsPanel = useCallback(() => {
    const nextOpen = inspectorOpen || inProjectFullView ? true : !threadsOpen
    if (inspectorOpen) setInspectorOpen(false)
    else if (inProjectFullView) setFullViewState(undefined)
    updateProjectPanel({ ...panel, open: nextOpen })
  }, [
    inspectorOpen,
    inProjectFullView,
    threadsOpen,
    panel,
    setInspectorOpen,
    setFullViewState,
    updateProjectPanel,
  ])

  const stopActiveSession = () => {
    if (activeAgent?.status?.state === 'working') {
      void getHerdrBridge()
        ?.interrupt(activeAgent.address)
        .catch(() => {})
      return true
    }
    const target = resolveActiveStopSession({
      snapshot,
      project,
      panelOpen: threadsOpen,
      panelSessionId: panel.sessionId,
      fullViewSessionId,
      inspectorOpen,
    })
    if (!target) return false
    void stop(target)
    return true
  }

  useAppShortcuts({
    ready,
    isMac,
    paletteOpen,
    hasSessionsRail,
    canInspect: Boolean(inspectableSession),
    onTogglePalette: () => setPaletteOpen((open) => !open),
    onToggleSidebar: toggleSidebar,
    onOpenGeneralSettings: openGeneralSettings,
    onToggleInspector: () => setInspectorOpen((cur) => !cur),
    onTogglePanel: toggleThreadsPanel,
    onNewSession: newContextualSession,
    onGoBack: goBack,
    onGoForward: goForward,
    onStopSession: stopActiveSession,
  })

  const saveAppearance = useCallback(
    (patch: Partial<ThemeAppearance>) =>
      savePreferences(patch).catch((cause) => {
        reportPageError(errorViewFor(view), cause)
        throw cause
      }),
    [view],
  )

  const paletteItems = useMemo(() => {
    if (!paletteOpen) return EMPTY_PALETTE_ITEMS
    const mod = isMac ? '⌘' : 'Ctrl+'
    const shiftMod = isMac ? '⇧⌘' : 'Ctrl+Shift+'
    return buildAppPaletteItems({
      projects: snapshot.projects,
      sessions: snapshot.sessions,
      herdrSnapshot,
      activeProject: project,
      activeAgent,
      hasSessionsRail,
      panelOpen: threadsOpen && !inProjectFullView,
      sidebarCollapsed,
      canInspect: Boolean(inspectableSession),
      inspectorOpen,
      mod,
      shiftMod,
      openProjectPage,
      openSession,
      openAgent,
      openNewAgent: () => openNewAgent(),
      openAgentInHerdr: (address) => {
        void getHerdrBridge()
          ?.openInHerdr(address)
          .catch(() => {})
      },
      newSession: newContextualSession,
      openNewProject: () => setCreating(true),
      goHome: () => navigate({ name: 'home' }),
      goRoutines: () => navigate({ name: 'routines' }),
      goMemory: () => navigate({ name: 'memory' }),
      toggleSidebar,
      togglePanel: toggleThreadsPanel,
      toggleInspector: () => setInspectorOpen((cur) => !cur),
      openProjectSettings,
      openNewMainSession: mainSession.openDialog,
      openGeneralSettings,
      openSettingsSection,
      setTheme: (theme) => {
        void saveAppearance({ theme }).catch(() => {})
      },
      appearance: snapshot.settings,
      updateAppearance: (patch) => {
        void saveAppearance(patch).catch(() => {})
      },
    })
  }, [
    paletteOpen,
    snapshot.projects,
    snapshot.sessions,
    snapshot.settings,
    herdrSnapshot,
    activeAgent,
    hasSessionsRail,
    threadsOpen,
    sidebarCollapsed,
    inspectableSession,
    inspectorOpen,
    inProjectFullView,
    navigate,
    newContextualSession,
    openAgent,
    openNewAgent,
    openGeneralSettings,
    openProjectPage,
    openProjectSettings,
    mainSession.openDialog,
    openSession,
    openSettingsSection,
    project,
    saveAppearance,
    toggleSidebar,
    toggleThreadsPanel,
    setInspectorOpen,
  ])

  const allNeeds = needsYou(snapshot)
  const herdrNeeds = useMemo(
    () => herdrNeedsYou(herdrSnapshot),
    [herdrSnapshot],
  )
  const sidebarCurrent =
    view.name === 'project'
      ? view.projectId
      : view.name === 'agent'
        ? `agent:${view.address}`
        : view.name

  if (!snapshot.settings)
    return <BootScreen error={snapshot.error} onRetry={() => void refresh()} />
  if (!ready)
    return <FirstRun settings={snapshot.settings} onContinue={onContinue} />

  const mod = isMac ? '⌘' : 'Ctrl+'
  const heading = pageHeadingFor(view, snapshot.sessions)
  const headerBar = (
    <HeaderBar
      project={project}
      homeDir={homeDir}
      title={heading.title}
      fullViewTitle={
        inProjectFullView ? fullViewSession?.task || 'New thread' : undefined
      }
      sidebarCollapsed={sidebarCollapsed}
      isMac={isMac}
      panelOpen={
        hasSessionsRail ? threadsOpen && !inProjectFullView : undefined
      }
      panelCount={hasSessionsRail ? threadCounts.active : undefined}
      panelKind="threads"
      inspectorOpen={inspectableSession ? inspectorOpen : undefined}
      onToggleSidebar={toggleSidebar}
      onTogglePanel={hasSessionsRail ? toggleThreadsPanel : undefined}
      onToggleInspector={
        inspectableSession ? () => setInspectorOpen((cur) => !cur) : undefined
      }
      onNewMainSession={
        project && mainSession.sessionId && !inProjectFullView
          ? () => mainSession.openDialog(project)
          : undefined
      }
      previousMainCount={!inProjectFullView ? mainSession.previousCount : 0}
      previousMainOpen={mainSession.historyOpen}
      onTogglePreviousMain={mainSession.controller?.toggleHistory}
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
        needsCount={allNeeds.length + herdrNeeds.length}
        current={sidebarCurrent}
        collapsed={sidebarCollapsed}
        sidebarShortcut={`${mod}\\`}
        onToggleCollapse={toggleSidebar}
        onHome={() => navigate({ name: 'home' })}
        onRoutines={() => navigate({ name: 'routines' })}
        onMemory={() => navigate({ name: 'memory' })}
        onProject={openProjectPage}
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
        agentsSection={
          <SidebarAgents
            snapshot={herdrSnapshot}
            current={sidebarCurrent}
            onSelectAgent={openAgent}
            onNewAgent={openNewAgent}
          />
        }
        footerExtra={
          <SidebarHerdrFooter
            snapshot={herdrSnapshot}
            onOpenSettings={openHerdrSettings}
          />
        }
        appearance={snapshot.settings}
        onUpdateAppearance={saveAppearance}
      />
      <InspectorNavigation.Provider value={navigation}>
        {view.name === 'agent' && activeAgent ? (
          <HerdrChatView
            key={activeAgent.address}
            terminal={activeAgent}
            snapshot={herdrSnapshot}
            herdrAppAvailable={herdrSnapshot.herdrAppAvailable}
            onSelectTerminal={openAgent}
            sidebarCollapsed={sidebarCollapsed}
            isMac={isMac}
            onToggleSidebar={toggleSidebar}
            initialDrawer={
              agentLaunchHint?.address === activeAgent.address
                ? agentLaunchHint.initialDrawer
                : null
            }
            initialNotice={
              agentLaunchHint?.address === activeAgent.address
                ? agentLaunchHint.initialNotice
                : null
            }
            initialPendingMessage={
              agentLaunchHint?.address === activeAgent.address
                ? agentLaunchHint.initialPendingMessage
                : null
            }
            autoFocusComposer={
              agentLaunchHint?.address === activeAgent.address
                ? agentLaunchHint.autoFocusComposer
                : false
            }
          />
        ) : view.name === 'agent' ? (
          <div className={styles.main} aria-busy={!herdrReady}>
            {headerBar}
          </div>
        ) : view.name === 'history' ? (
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
        ) : project ? (
          <ProjectPage
            snapshot={snapshot}
            project={project}
            panel={projectPanel}
            fullViewSessionId={fullViewSessionId}
            inspectorOpen={inspectorOpen}
            header={headerBar}
            mainSession={mainSession.controller}
            onFullViewSessionChange={setProjectFullViewSession}
            onCloseInspector={() => setInspectorOpen(false)}
            onOpenInspector={() => setInspectorOpen(true)}
            onOpenProjectSettings={(projectId) =>
              openProjectSettings(projectId)
            }
            onPanel={updateProjectPanel}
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
                  herdrSnapshot={herdrSnapshot}
                  focusSignal={focusSignal}
                  onOpenProject={openProjectPage}
                  onOpenSession={openSession}
                  onOpenAgent={openAgent}
                  onNewProject={() => setCreating(true)}
                  onNewAgent={openNewAgent}
                  onLaunchHerdrAgent={handleLaunchHerdrAgent}
                  onOpenPalette={() => setPaletteOpen(true)}
                  onOpenModelsSettings={openModelsSettings}
                  onOpenLarkSettings={openLarkSettings}
                />
              )}
            </main>
          </div>
        )}
      </InspectorNavigation.Provider>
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
        settings={snapshot.settings}
        projectSettingsTarget={projectSettingsTarget}
        projects={snapshot.projects}
        onCloseProjectSettings={() => setProjectSettingsTarget(undefined)}
        onOpenMemoryPage={(scope) => {
          setMemoryScopeRequest((p) => ({ scope, seq: p.seq + 1 }))
          navigate({ name: 'memory' })
        }}
        onRemoveProject={handleRemoveProject}
        mainSession={mainSession}
        herdrSnapshot={herdrSnapshot}
        creatingAgent={creatingAgent}
        agentPrefill={agentPrefill}
        onCreatingAgentChange={setCreatingAgent}
        onAgentCreated={handleAgentCreated}
      />
    </div>
  )
}
