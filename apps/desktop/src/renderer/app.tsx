import { MotionConfig } from 'motion/react'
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
import { AppStage } from './frame/app-stage.tsx'
import { BootScreen } from './frame/boot-screen.tsx'
import { buildHeaderBarProps, HeaderBar } from './frame/header-bar.tsx'
import { cycleLandmarkFocus } from './frame/landmark-focus.ts'
import {
  getLayoutSnapshot,
  setLayoutThreadsDrawerOpen,
} from './frame/layout-store.ts'
import * as projectPanelModel from './frame/project-panel.ts'
import { Sidebar, useSidebarWidth } from './frame/sidebar.tsx'
import {
  invokeSidebarJumpTarget,
  useSidebarCmdHold,
} from './frame/sidebar-jump.ts'
import { useAppShortcuts } from './frame/use-app-shortcuts.ts'
import { useDesktopB5Controllers } from './frame/use-desktop-b5-controllers.ts'
import { sameView } from './frame/view-history.ts'
import {
  pendingHerdrLaunchForAddress,
  useHerdrActiveAgentGrace,
  useHerdrDraftPresenceSync,
} from './herdr/herdr-route-view.tsx'
import { herdrNeedsYou } from './herdr/herdr-sidebar-model.ts'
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
import { buildHomeHerdrLaunch } from './home/home-helpers.ts'
import { useI18n } from './i18n.tsx'
import type { MemoryScopeFilter } from './memory/memory-model.ts'
import type { Panel } from './panel.ts'
import type { ProjectSettingsTab } from './project/project-settings.tsx'
import { useMainSession } from './project/use-main-session.ts'
import {
  needsHerdrForView,
  sidebarCurrentForView,
  useAppProjectsV2,
} from './projects/use-app-projects-v2.tsx'
import { CheckoutConfirmationHost } from './session/checkout-controls.tsx'
import { useAppSettingsNavigation } from './settings/use-settings-menu-event.ts'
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
  const [creatingFastAgent, setCreatingFastAgent] = useState(false)
  const [agentPrefill, setAgentPrefill] = useState<NewAgentPrefill>()
  const [projectSettingsTarget, setProjectSettingsTarget] = useState<{
    projectId: string
    tab: ProjectSettingsTab
    seq: number
  }>()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [themePreviewOpen, setThemePreviewOpen] = useState(false)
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
  const herdrConnection = useHerdrSelector(
    (s) =>
      view.name === 'agent'
        ? { connection: s.connection, error: s.error }
        : null,
    shallowEqual,
  )
  const herdrNeedsCount = useHerdrSelector((s) => herdrNeedsYou(s).length)
  const projectsV2 = useAppProjectsV2({
    view,
    navigate,
    legacyLocalConnected: snapshot.connections.local?.connected === true,
  })
  const herdrSnapshot = useHerdrSelector((s) =>
    needsHerdrForView(
      view,
      paletteOpen,
      creatingAgent,
      creatingFastAgent,
      Boolean(projectsV2.dialogsProps.settingsTarget),
    )
      ? s
      : undefined,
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
  const activeArchivedChat =
    view.name === 'archived-agent'
      ? herdrSnapshot?.archivedChats?.find((c) => c.id === view.archiveId)
      : undefined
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

  useEffect(() => {
    if (herdrReady && view.name === 'archived-agent' && !activeArchivedChat) {
      navigate({ name: 'home' })
    }
  }, [herdrReady, view.name, activeArchivedChat, navigate])

  const openAgent = useCallback(
    (address: string, options?: { notice?: string; findQuery?: string }) => {
      if (options?.findQuery)
        herdrLaunch.setLaunchFindQuery(address, options.findQuery)
      else if (options?.notice)
        herdrLaunch.setLaunchNotice(address, options.notice)
      else herdrLaunch.clearLaunchHintFor(address)
      navigate({ name: 'agent', address })
    },
    [
      navigate,
      herdrLaunch.clearLaunchHintFor,
      herdrLaunch.setLaunchNotice,
      herdrLaunch.setLaunchFindQuery,
    ],
  )
  const openArchivedChat = useCallback(
    (archiveId: string) => navigate({ name: 'archived-agent', archiveId }),
    [navigate],
  )
  const navGenRef = useRef({ view, gen: 0 })
  if (!sameView(navGenRef.current.view, view)) {
    navGenRef.current = { view, gen: navGenRef.current.gen + 1 }
  }

  const openNewAgent = useCallback((prefill?: NewAgentPrefill) => {
    setCreatingFastAgent(false)
    setAgentPrefill(prefill)
    setCreatingAgent(true)
  }, [])

  const handleLaunchHerdrAgent = useCallback(
    async (
      payload: Parameters<typeof buildHomeHerdrLaunch>[0],
    ): Promise<boolean> => {
      if (!getHerdrBridge()) return false
      herdrLaunch.startLaunch(buildHomeHerdrLaunch(payload))
      return true
    },
    [herdrLaunch.startLaunch],
  )

  useHerdrDraftPresenceSync()

  useEffect(
    () =>
      getHerdrBridge()?.onNavigateTerminal((address) => {
        if (!projectsV2.openTerminalIfProjectMain(address)) openAgent(address)
      }),
    [openAgent, projectsV2.openTerminalIfProjectMain],
  )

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

  const openSession = useCallback(
    (projectId: string | null, sessionId: string) =>
      projectId
        ? openProjectPage(projectId, sessionId)
        : navigate({ name: 'home' }),
    [navigate, openProjectPage],
  )
  const b5 = useDesktopB5Controllers({
    snapshot,
    activeAgent,
    openAgent,
    openSession,
    startHerdrLaunch: herdrLaunch.startLaunch,
    openFastAgentLauncher: () => setCreatingFastAgent(true),
  })
  const newContextualSession = useCallback(() => {
    if (project?.channel === 'local') {
      newProjectThread(project.id, (id) =>
        persistProjectPanel({ open: true, sessionId: id }),
      )
    } else if (getHerdrSnapshot().connection === 'connected')
      b5.openHerdrQuickOrDirect()
    else newSession()
  }, [
    project,
    newProjectThread,
    persistProjectPanel,
    b5.openHerdrQuickOrDirect,
    newSession,
  ])

  usePendingSessionNavigation(snapshot, openSession)

  const navigateToSettings = useCallback(
    (onProceed: () => void) => navigate({ name: 'settings' }, onProceed),
    [navigate],
  )
  const settingsNav = useAppSettingsNavigation(navigateToSettings)
  const openPalette = useCallback(() => setPaletteOpen(true), [])
  const openNewProject = useCallback(() => {
    if (projectsV2.enabled) projectsV2.openNewProjectV2()
    else setCreating(true)
  }, [projectsV2.enabled, projectsV2.openNewProjectV2])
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

  const hasSessionsRail = Boolean(project || view.name === 'project-v2')
  const mainSession = useMainSession(
    project,
    snapshot.sessions,
    snapshot.connections.local?.connected !== false,
    inProjectFullView,
  )

  const toggleThreadsPanel = useCallback(() => {
    if (view.name === 'project-v2') {
      projectsV2.toggleOverview(view.slug)
      return
    }
    const nextOpen = inspectorOpen || inProjectFullView ? true : !threadsOpen
    if (inspectorOpen) setInspectorOpen(false)
    else if (inProjectFullView) setFullViewState(undefined)
    persistProjectPanel({ ...panel, open: nextOpen })
  }, [
    view,
    projectsV2.toggleOverview,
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

  const showJumpBadges = useSidebarCmdHold({
    enabled: ready && !sidebarCollapsed,
    isMac,
    blocked:
      paletteOpen ||
      themePreviewOpen ||
      creating ||
      creatingAgent ||
      creatingFastAgent ||
      projectsV2.hasModalOpen ||
      Boolean(projectSettingsTarget),
  })

  useAppShortcuts({
    ready,
    isMac,
    paletteOpen,
    themePreviewOpen,
    hasSessionsRail,
    canInspect: Boolean(inspectableSession),
    onTogglePalette: () => setPaletteOpen((open) => !open),
    onToggleThemePreview: () => setThemePreviewOpen((open) => !open),
    onToggleSidebar: toggleSidebar,
    onOpenGeneralSettings: settingsNav.openGeneral,
    onToggleInspector: toggleInspector,
    onTogglePanel: toggleThreadsPanel,
    onNewSession: newContextualSession,
    onGoBack: goBack,
    onGoForward: goForward,
    onStopSession: stopActiveSession,
    onJumpNextAttentionAgent: b5.jumpNextAttentionAgent,
    onMarkDoneAndJumpNext: b5.markDoneAndJumpNext,
    onJumpSidebarIndex: invokeSidebarJumpTarget,
    onCycleLandmarkFocus: (dir) => cycleLandmarkFocus(dir) !== null,
  })

  const saveAppearance = useCallback(
    (patch: Partial<ThemeAppearance & { locale: LocalePreference }>) =>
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
        projectsV2: projectsV2.paletteContext,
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
        jumpNextAttentionAgent: b5.jumpNextAttentionAgent,
        jumpNextAgent: () => b5.jumpAdjacentAgent(1),
        jumpPrevAgent: () => b5.jumpAdjacentAgent(-1),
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
        openGeneralSettings: settingsNav.openGeneral,
        openSettingsSection: settingsNav.openSection,
        setTheme: (theme) => applyAppearance({ theme }),
        appearance: snapshot.settings,
        updateAppearance: applyAppearance,
        settings: b5.settingsForPalette,
        herdrSettings: b5.herdrSettings,
        markDoneAndJumpNext: b5.markDoneAndJumpNext,
        updatePreferences: b5.updateInlinePreferences,
        updateHerdrSettings: b5.updateInlineHerdrSettings,
      })

  const allNeeds = needsYou(snapshot)
  const sidebarCurrent = sidebarCurrentForView(view)

  if (!snapshot.settings)
    return <BootScreen error={snapshot.error} onRetry={() => void refresh()} />
  if (!ready)
    return <FirstRun settings={snapshot.settings} onContinue={onContinue} />

  const mod = isMac ? '⌘' : 'Ctrl+'
  const heading = pageHeadingFor(view, snapshot.sessions, locale)
  const headerBar = (
    <HeaderBar
      {...buildHeaderBarProps({
        project,
        homeDir,
        title: heading.title,
        fullViewSession,
        fullViewFallbackTitle: t('common.session.newThread'),
        sidebarCollapsed,
        isMac,
        hasSessionsRail,
        threadsOpen,
        activeThreadCount: threadCounts.active,
        inspectable: Boolean(inspectableSession),
        inspectorOpen,
        mainSession,
        onToggleSidebar: toggleSidebar,
        onTogglePanel: toggleThreadsPanel,
        onToggleInspector: toggleInspector,
        onOpenProjectSettings: openProjectSettings,
      })}
    />
  )

  return (
    <MotionConfig reducedMotion={b5.reducedMotion ? 'always' : 'user'}>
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
          needsCount={
            allNeeds.length + herdrNeedsCount + projectsV2.waitingCount
          }
          current={sidebarCurrent}
          collapsed={sidebarCollapsed}
          showJumpBadges={showJumpBadges}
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
          onSettings={settingsNav.openGeneral}
          onLarkSettings={settingsNav.openLark}
          onOpenProjectSettings={openProjectSettings}
          onRemoveProject={handleRemoveProject}
          newSessionShortcut={`${mod}N`}
          paletteShortcut={`${mod}K`}
          settingsShortcut={`${mod},`}
          onNewSession={newContextualSession}
          onOpenPalette={openPalette}
          onNewProject={openNewProject}
          projectsSection={projectsV2.renderSidebarSection(
            sidebarCurrent,
            showJumpBadges,
            openNewProject,
          )}
          projectsJumpCount={
            projectsV2.enabled ? projectsV2.projects.length : undefined
          }
          agentsSection={
            <SidebarAgents
              current={sidebarCurrent}
              onSelectAgent={openAgent}
              onNewAgent={openNewAgent}
              onMoveToProject={projectsV2.openMoveToProject}
              onSelectArchivedChat={openArchivedChat}
              onReopenArchivedTerminal={herdrLaunch.openResumedAgent}
            />
          }
          footerExtra={
            <SidebarHerdrFooter onOpenSettings={settingsNav.openHerdr} />
          }
          appearance={snapshot.settings}
          localePreference={snapshot.settings.locale ?? 'system'}
          onUpdateAppearance={saveAppearance}
          onUpdateLocale={(nextLocale) =>
            saveAppearance({ locale: nextLocale })
          }
          onCheckUpdates={checkUpdates}
        />
        <AppStage
          view={view}
          snapshot={snapshot}
          project={project}
          herdrSnapshot={herdrSnapshot}
          herdrReady={herdrReady}
          herdrLaunch={herdrLaunch}
          activePendingLaunch={activePendingLaunch}
          activeAgent={activeAgent}
          activeArchivedChat={activeArchivedChat}
          projectPanel={projectPanel}
          fullViewSessionId={fullViewSessionId}
          inspectorOpen={inspectorOpen}
          sidebarCollapsed={sidebarCollapsed}
          isMac={isMac}
          headerBar={headerBar}
          mainSession={mainSession}
          navigation={navigation}
          memoryScopeRequest={memoryScopeRequest}
          memoryNavigationGuard={memoryNavigationGuard}
          settingsRequest={settingsNav.settingsRequest}
          focusSignal={focusSignal}
          resume={resume}
          onNavigateHome={() => navigate({ name: 'home' })}
          onAgentRemoved={() => {
            if (view.name === 'agent') markActiveAgentRemoved(view.address)
            navigate({ name: 'home' })
          }}
          onOpenProjectPage={openProjectPage}
          onOpenSession={openSession}
          onOpenAgent={openAgent}
          onOpenNewProject={openNewProject}
          onOpenNewAgent={openNewAgent}
          onLaunchHerdrAgent={handleLaunchHerdrAgent}
          onOpenPalette={openPalette}
          onOpenModelsSettings={settingsNav.openModels}
          onOpenLarkSettings={settingsNav.openLark}
          onOpenProjectSettings={openProjectSettings}
          projectsV2Enabled={projectsV2.enabled}
          onOpenProjectV2={projectsV2.openProjectV2}
          onOpenProjectV2Settings={projectsV2.openV2Settings}
          projectV2InitialThreadRequest={projectsV2.initialThreadRequestForView(
            view,
          )}
          onToggleSidebar={toggleSidebar}
          onFullViewSessionChange={setProjectFullViewSession}
          onCloseInspector={() => setInspectorOpen(false)}
          onOpenInspector={() => setInspectorOpen(true)}
          onPersistProjectPanel={persistProjectPanel}
          onNewContextualSession={newContextualSession}
        />
        <AppDialogs
          paletteOpen={paletteOpen}
          paletteItems={paletteItems}
          messageSearch={{
            projectId:
              (view.name === 'history' ? view.target.projectId : project?.id) ??
              undefined,
            onMessage: (target) => navigate({ name: 'history', target }),
          }}
          agentSearch={{
            herdrConnected: herdrSnapshot?.connection === 'connected',
            onAgentChatHit: ({ terminal, query }) =>
              openAgent(terminal, { findQuery: query }),
          }}
          onPaletteOpenChange={setPaletteOpen}
          themePreviewOpen={themePreviewOpen}
          onThemePreviewOpenChange={setThemePreviewOpen}
          onCommitAppearance={applyAppearance}
          creatingProject={creating}
          onCreatingProjectChange={setCreating}
          onProjectCreated={(id) => openProjectPage(id)}
          projectsV2={projectsV2.dialogsProps}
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
          isMac={isMac}
          creatingAgent={creatingAgent}
          creatingFastAgent={creatingFastAgent}
          agentPrefill={agentPrefill}
          onCreatingAgentChange={setCreatingAgent}
          onCreatingFastAgentChange={setCreatingFastAgent}
          onOpenFullAgentDialog={openNewAgent}
          onLaunchAgent={herdrLaunch.startLaunch}
        />
      </div>
    </MotionConfig>
  )
}
