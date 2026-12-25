import { useCallback, useEffect, useRef, useState } from 'react'
import type { ThemeAppearance } from '../shared/bridge.ts'
import type { LocalePreference } from '../shared/i18n/index.ts'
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
import {
  buildAppPaletteItems,
  resumeHerdrAgentFromPalette,
} from './frame/app-palette.ts'
import { BootScreen } from './frame/boot-screen.tsx'
import { HeaderBar } from './frame/header-bar.tsx'
import {
  getLayoutSnapshot,
  setLayoutThreadsDrawerOpen,
} from './frame/layout-store.ts'
import * as projectPanelModel from './frame/project-panel.ts'
import { Sidebar, useSidebarWidth } from './frame/sidebar.tsx'
import { useAppShortcuts } from './frame/use-app-shortcuts.ts'
import { sameView } from './frame/view-history.ts'
import {
  HerdrRouteView,
  pendingHerdrLaunchForAddress,
  useHerdrActiveAgentGrace,
} from './herdr/herdr-route-view.tsx'
import { herdrNeedsYou } from './herdr/herdr-sidebar-model.ts'
import {
  findAdjacentLiveAgent,
  findNextAttentionAgent,
} from './herdr/herdr-sidebar-sort.ts'
import {
  getHerdrBridge,
  getHerdrSnapshot,
  shallowEqual,
  useHerdrReady,
  useHerdrSelector,
} from './herdr/herdr-store.ts'
import type { NewAgentPrefill } from './herdr/new-agent-dialog.tsx'
import { SidebarAgents, SidebarHerdrFooter } from './herdr/sidebar-agents.tsx'
import { useHerdrLaunch } from './herdr/use-herdr-launch.ts'
import { Home } from './home/home.tsx'
import { buildHomeHerdrLaunch } from './home/home-helpers.ts'
import { useI18n } from './i18n.tsx'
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
import { vela } from './vela.ts'

const isMac = navigator.platform.startsWith('Mac')
const EMPTY_PALETTE_ITEMS: ReturnType<typeof buildAppPaletteItems> = []
const EMPTY_HERDR_TERMINALS: readonly import('../shared/herdr.ts').HerdrTerminal[] =
  []
const openAgentInHerdr = (a: string) =>
  void getHerdrBridge()
    ?.openInHerdr(a)
    .catch(() => {})

/** The frame: a fixed sidebar, command palette, and header bar around Home or one project. */
export function App({ resume }: { resume?: Resume }) {
  const { locale, t } = useI18n()
  const snapshot = useFrameSnapshot()
  const herdrReady = useHerdrReady()
  const [creating, setCreating] = useState(false)
  const [creatingAgent, setCreatingAgent] = useState(false)
  const [agentPrefill, setAgentPrefill] = useState<NewAgentPrefill>()
  const [projectSettingsTarget, setProjectSettingsTarget] = useState<{
    projectId: string
    tab: ProjectSettingsTab
    seq: number
  }>()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const sidebarResize = useSidebarWidth()
  const [focusSignal, setFocusSignal] = useState(0)
  const [initialNav] = useState(() => resolveInitialNavigation(resume))
  const [panel, setPanel] = useState<Panel>(initialNav.panel)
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
    closeProjectInspector,
    fullViewSessionId,
    setFullViewState,
    setProjectFullViewSession,
    navigation,
  } = useAppNavigation(panel, setPanel, snapshot, initialNav, ready)
  const needsFullHerdr =
    paletteOpen ||
    creatingAgent ||
    view.name === 'home' ||
    view.name === 'agent'
  const herdrConnection = useHerdrSelector(
    (s) =>
      view.name === 'agent'
        ? { connection: s.connection, error: s.error }
        : null,
    shallowEqual,
  )
  const herdrNeedsCount = useHerdrSelector((s) => herdrNeedsYou(s).length)
  const herdrSnapshot = useHerdrSelector((s) =>
    needsFullHerdr ? s : undefined,
  )
  const project =
    view.name === 'project'
      ? snapshot.projects.find((item) => item.id === view.projectId)
      : undefined
  const herdrLaunch = useHerdrLaunch({
    view,
    navigate,
    herdrTerminals:
      view.name === 'agent' && herdrSnapshot
        ? herdrSnapshot.terminals
        : EMPTY_HERDR_TERMINALS,
  })
  const activePendingLaunch =
    view.name === 'agent'
      ? pendingHerdrLaunchForAddress(herdrLaunch.startup, view.address)
      : null
  const { terminal: activeAgent, markRemoved: markActiveAgentRemoved } =
    useHerdrActiveAgentGrace(
      view.name === 'agent' ? view.address : null,
      herdrSnapshot?.terminals,
      herdrLaunch.launchedAgent,
    )
  const {
    threadCounts,
    threadsOpen,
    projectPanel,
    updateProjectPanel,
    setPanelChoice,
  } = projectPanelModel.useProjectPanel(
    snapshot,
    project,
    panel,
    setPanel,
    resume,
    fullViewSessionId,
    inspectorOpen,
  )
  useUpdateLifecycle(resume, snapshot, view, projectPanel, fullViewSessionId)
  useApprovalDraftCleanup(snapshot)

  useEffect(() => {
    if (resume) return
    const saved = getLayoutSnapshot().threadsDrawerByProject
    if (Object.keys(saved).length > 0) {
      setPanelChoice((prev) => ({ ...saved, ...prev }))
    }
  }, [resume, setPanelChoice])

  const persistProjectPanel = useCallback(
    (next: Panel) => {
      updateProjectPanel(next)
      if (project) setLayoutThreadsDrawerOpen(project.id, next.open)
    },
    [updateProjectPanel, project],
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
    if (!herdrReady || view.name !== 'agent') return
    if (activeAgent || activePendingLaunch) return
    if (
      herdrConnection?.connection === 'disconnected' &&
      !herdrConnection.error
    )
      return
    navigate({ name: 'home' })
  }, [
    herdrReady,
    view.name,
    activeAgent,
    activePendingLaunch,
    herdrConnection,
    navigate,
  ])

  const openAgent = useCallback(
    (address: string, options?: { notice?: string }) => {
      if (options?.notice) herdrLaunch.setLaunchNotice(address, options.notice)
      else herdrLaunch.clearLaunchHintFor(address)
      navigate({ name: 'agent', address })
    },
    [navigate, herdrLaunch.clearLaunchHintFor, herdrLaunch.setLaunchNotice],
  )
  const navGenRef = useRef({ view, gen: 0 })
  if (!sameView(navGenRef.current.view, view)) {
    navGenRef.current = { view, gen: navGenRef.current.gen + 1 }
  }

  const openNewAgent = useCallback((prefill?: NewAgentPrefill) => {
    setAgentPrefill(prefill)
    setCreatingAgent(true)
  }, [])

  const handleLaunchHerdrAgent = useCallback(
    async (payload: {
      agent: string
      text: string
      cwd?: string
    }): Promise<boolean> => {
      if (!getHerdrBridge()) return false
      herdrLaunch.startLaunch(buildHomeHerdrLaunch(payload))
      return true
    },
    [herdrLaunch.startLaunch],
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
          if (openingThread) {
            closeProjectInspector(projectId, hubId, sessionId)
            setPanelChoice((choices) => ({ ...choices, [projectId]: true }))
            setLayoutThreadsDrawerOpen(projectId, true)
          }
          void loadProject(projectId)
        },
        openingThread ? { panelSessionId: sessionId } : undefined,
      )
    },
    [
      navigate,
      snapshot.projects,
      snapshot.sessions,
      closeProjectInspector,
      setFullViewState,
      setPanelChoice,
    ],
  )

  const newContextualSession = useCallback(() => {
    if (project?.channel === 'local') {
      newProjectThread(project.id, (id) =>
        persistProjectPanel({ open: true, sessionId: id }),
      )
    } else if (getHerdrSnapshot().connection === 'connected') openNewAgent()
    else newSession()
  }, [project, newProjectThread, persistProjectPanel, openNewAgent, newSession])

  const openSession = useCallback(
    (projectId: string | null, sessionId: string) =>
      projectId
        ? openProjectPage(projectId, sessionId)
        : navigate({ name: 'home' }),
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
  const openPalette = useCallback(() => setPaletteOpen(true), [])
  const openNewProject = useCallback(() => setCreating(true), [])
  const toggleInspector = useCallback(
    () => setInspectorOpen((cur) => !cur),
    [setInspectorOpen],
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

  const inspectableSession = projectPanelModel.resolveInspectableSession({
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
    persistProjectPanel({ ...panel, open: nextOpen })
  }, [
    inspectorOpen,
    inProjectFullView,
    threadsOpen,
    panel,
    setInspectorOpen,
    setFullViewState,
    persistProjectPanel,
  ])

  const stopActiveSession = () => {
    if (activeAgent?.status?.state === 'working') {
      void getHerdrBridge()
        ?.interrupt(activeAgent.address)
        .catch(() => {})
      return true
    }
    const target = projectPanelModel.resolveActiveStopSession({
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

  const jumpNextAttentionAgent = useCallback(() => {
    const next = findNextAttentionAgent(
      getHerdrSnapshot(),
      activeAgent?.address,
    )
    if (!next) return false
    openAgent(next)
    return true
  }, [activeAgent?.address, openAgent])

  const jumpAdjacentAgent = useCallback(
    (delta: 1 | -1) => {
      const next = findAdjacentLiveAgent(
        getHerdrSnapshot(),
        activeAgent?.address,
        delta,
      )
      if (next) openAgent(next)
    },
    [activeAgent?.address, openAgent],
  )

  useAppShortcuts({
    ready,
    isMac,
    paletteOpen,
    hasSessionsRail,
    canInspect: Boolean(inspectableSession),
    onTogglePalette: () => setPaletteOpen((open) => !open),
    onToggleSidebar: toggleSidebar,
    onOpenGeneralSettings: openGeneralSettings,
    onToggleInspector: toggleInspector,
    onTogglePanel: toggleThreadsPanel,
    onNewSession: newContextualSession,
    onGoBack: goBack,
    onGoForward: goForward,
    onStopSession: stopActiveSession,
    onJumpNextAttentionAgent: jumpNextAttentionAgent,
  })

  const saveAppearance = useCallback(
    (
      patch: Partial<
        ThemeAppearance & {
          locale: LocalePreference
        }
      >,
    ) =>
      savePreferences(patch).catch((cause) => {
        reportPageError(errorViewFor(view), cause)
        throw cause
      }),
    [view],
  )
  const applyAppearance = (patch: Partial<ThemeAppearance>) => {
    void saveAppearance(patch).catch(() => {})
  }
  const checkUpdates = useCallback(() => {
    void vela
      ?.update?.('check')
      ?.catch((cause) => reportPageError(errorViewFor(view), cause))
  }, [view])

  const paletteItems = !paletteOpen
    ? EMPTY_PALETTE_ITEMS
    : buildAppPaletteItems({
        locale,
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
        mod: isMac ? '⌘' : 'Ctrl+',
        shiftMod: isMac ? '⇧⌘' : 'Ctrl+Shift+',
        openProjectPage,
        openSession,
        openAgent,
        resumeAgent: (address) => {
          const gen = navGenRef.current.gen
          void resumeHerdrAgentFromPalette(
            address,
            openAgent,
            herdrLaunch.openResumedAgent,
            () => navGenRef.current.gen === gen,
          )
        },
        openNewAgent: () => openNewAgent(),
        openAgentInHerdr,
        jumpNextAttentionAgent,
        jumpNextAgent: () => jumpAdjacentAgent(1),
        jumpPrevAgent: () => jumpAdjacentAgent(-1),
        newSession: newContextualSession,
        openNewProject,
        goHome: () => navigate({ name: 'home' }),
        goRoutines: () => navigate({ name: 'routines' }),
        goMemory: () => navigate({ name: 'memory' }),
        toggleSidebar,
        togglePanel: toggleThreadsPanel,
        toggleInspector,
        openProjectSettings,
        openNewMainSession: mainSession.openDialog,
        openGeneralSettings,
        openSettingsSection,
        setTheme: (theme) => applyAppearance({ theme }),
        appearance: snapshot.settings,
        updateAppearance: applyAppearance,
      })

  const allNeeds = needsYou(snapshot)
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
  const heading = pageHeadingFor(view, snapshot.sessions, locale)
  const headerBar = (
    <HeaderBar
      project={project}
      homeDir={homeDir}
      title={heading.title}
      fullViewTitle={
        inProjectFullView
          ? fullViewSession?.task || t('common.session.newThread')
          : undefined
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
      onToggleInspector={inspectableSession ? toggleInspector : undefined}
      onNewMainSession={
        project && mainSession.sessionId && !inProjectFullView
          ? () => mainSession.openDialog(project)
          : undefined
      }
      previousMainCount={!inProjectFullView ? mainSession.previousCount : 0}
      previousMainOpen={mainSession.historyOpen}
      onTogglePreviousMain={mainSession.controller?.toggleHistory}
      onOpenProjectSettings={project ? openProjectSettings : undefined}
    />
  )

  return (
    <div
      className={styles.app}
      style={sidebarResize.appStyle}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
      data-sidebar-resizing={sidebarResize.resizing ? 'true' : undefined}
    >
      <CheckoutConfirmationHost />
      <Sidebar
        projects={snapshot.projects}
        sessions={snapshot.sessions}
        connections={snapshot.connections}
        needsCount={allNeeds.length + herdrNeedsCount}
        current={sidebarCurrent}
        collapsed={sidebarCollapsed}
        sidebarWidth={sidebarResize.effectiveWidth}
        viewportWidth={sidebarResize.viewportWidth}
        resizing={sidebarResize.resizing}
        onResizeWidth={sidebarResize.onResizeWidth}
        onResizingChange={sidebarResize.onResizingChange}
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
        onOpenPalette={openPalette}
        onNewProject={openNewProject}
        agentsSection={
          <SidebarAgents
            current={sidebarCurrent}
            onSelectAgent={openAgent}
            onNewAgent={openNewAgent}
          />
        }
        footerExtra={<SidebarHerdrFooter onOpenSettings={openHerdrSettings} />}
        appearance={snapshot.settings}
        localePreference={snapshot.settings.locale ?? 'system'}
        onUpdateAppearance={saveAppearance}
        onUpdateLocale={(nextLocale) => saveAppearance({ locale: nextLocale })}
        onCheckUpdates={checkUpdates}
      />
      <InspectorNavigation.Provider value={navigation}>
        {view.name === 'agent' ? (
          <HerdrRouteView
            pendingLaunch={activePendingLaunch}
            activeAgent={activeAgent}
            herdrSnapshot={herdrSnapshot ?? getHerdrSnapshot()}
            herdrReady={herdrReady}
            herdrLaunch={herdrLaunch}
            sidebarCollapsed={sidebarCollapsed}
            isMac={isMac}
            fallbackClassName={styles.main}
            headerBar={headerBar}
            onSelectTerminal={openAgent}
            onResumeTerminal={herdrLaunch.openResumedAgent}
            onToggleSidebar={toggleSidebar}
            onNewAgent={openNewAgent}
            onAgentRemoved={() => {
              if (view.name === 'agent') markActiveAgentRemoved(view.address)
              navigate({ name: 'home' })
            }}
          />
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
            sidebarCollapsed={sidebarCollapsed}
            isMac={isMac}
            header={headerBar}
            mainSession={mainSession.controller}
            onFullViewSessionChange={setProjectFullViewSession}
            onCloseInspector={() => setInspectorOpen(false)}
            onOpenInspector={() => setInspectorOpen(true)}
            onOpenProjectSettings={openProjectSettings}
            onPanel={persistProjectPanel}
            onUpdateKey={openModelsSettings}
            onNewSession={newContextualSession}
            onOpenPalette={openPalette}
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
                  herdrSnapshot={herdrSnapshot ?? getHerdrSnapshot()}
                  focusSignal={focusSignal}
                  onOpenProject={openProjectPage}
                  onOpenSession={openSession}
                  onOpenAgent={openAgent}
                  onNewProject={openNewProject}
                  onNewAgent={openNewAgent}
                  onLaunchHerdrAgent={handleLaunchHerdrAgent}
                  onOpenPalette={openPalette}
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
        activeAgentAddress={activeAgent?.address}
        creatingAgent={creatingAgent}
        agentPrefill={agentPrefill}
        onCreatingAgentChange={setCreatingAgent}
        onLaunchAgent={herdrLaunch.startLaunch}
      />
    </div>
  )
}
