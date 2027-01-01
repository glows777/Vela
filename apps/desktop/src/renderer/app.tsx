import { MotionConfig } from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ThemeAppearance } from '../shared/bridge.ts'
import type { HerdrTranscriptSearchAnchor } from '../shared/herdr.ts'
import type { LocalePreference } from '../shared/i18n/index.ts'
import { isMacPlatform } from '../shared/platform.ts'
import { styles } from './app-styles.ts'
import {
  refresh,
  reportPageError,
  savePreferences,
  start,
  useFrameSnapshot,
} from './desktop-store.ts'
import { AppDialogs } from './frame/app-dialogs.tsx'
import {
  errorViewFor,
  pageHeadingFor,
  resolveInitialNavigation,
  useAppNavigation,
} from './frame/app-navigation.ts'
import {
  buildAppPaletteItems,
  resumeHerdrAgentFromPalette,
} from './frame/app-palette.ts'
import { AppStage } from './frame/app-stage.tsx'
import { BootScreen } from './frame/boot-screen.tsx'
import { HeaderBar } from './frame/header-bar.tsx'
import { cycleLandmarkFocus } from './frame/landmark-focus.ts'
import { Sidebar, useSidebarWidth } from './frame/sidebar.tsx'
import {
  invokeSidebarJumpTarget,
  useSidebarCmdHold,
} from './frame/sidebar-jump.ts'
import { useAppShortcuts } from './frame/use-app-shortcuts.ts'
import { useDesktopB5Controllers } from './frame/use-desktop-b5-controllers.ts'
import { sameView } from './frame/view-history.ts'
import { useAppArchivedChats } from './herdr/herdr-archived-cache.ts'
import { dispatchHerdrInterrupted } from './herdr/herdr-composer-hints.ts'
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
import type { PrCheckoutPrefill } from './herdr/pr-checkout-dialog.tsx'
import { SidebarAgents, SidebarHerdrFooter } from './herdr/sidebar-agents.tsx'
import { useHerdrLaunch } from './herdr/use-herdr-launch.ts'
import { buildHomeHerdrLaunch } from './home/home-helpers.ts'
import { useI18n } from './i18n.tsx'
import type { MemoryScopeFilter } from './memory/memory-model.ts'
import { useRemoteHostsSelector } from './projects/remote-hosts-store.ts'
import {
  needsHerdrForView,
  sidebarCurrentForView,
  useAppProjects,
} from './projects/use-app-projects.tsx'
import { useAppSettingsNavigation } from './settings/use-settings-menu-event.ts'
import { type Resume, useUpdateLifecycle } from './update-drafts.ts'
import { vela } from './vela.ts'

const isMac = isMacPlatform()
const EMPTY_PALETTE_ITEMS: ReturnType<typeof buildAppPaletteItems> = []
const EMPTY_HERDR_TERMINALS: readonly import('../shared/herdr.ts').HerdrTerminal[] =
  []
const DEFAULT_MEMORY_SCOPE: { scope: MemoryScopeFilter; seq: number } = {
  scope: 'all',
  seq: 0,
}
const openAgentInHerdr = (a: string) =>
  void getHerdrBridge()
    ?.openInHerdr(a)
    .catch(() => {})

/** Single-core Desktop frame: sidebar, command palette, Projects & Herdr stage. */
export function App({ resume }: { resume?: Resume }) {
  const { locale } = useI18n()
  const snapshot = useFrameSnapshot()
  const herdrReady = useHerdrReady()
  const [creatingAgent, setCreatingAgent] = useState(false)
  const [creatingFastAgent, setCreatingFastAgent] = useState(false)
  const [checkingOutPr, setCheckingOutPr] = useState(false)
  const [prCheckoutPrefill, setPrCheckoutPrefill] =
    useState<PrCheckoutPrefill>()
  const [agentPrefill, setAgentPrefill] = useState<NewAgentPrefill>()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [themePreviewOpen, setThemePreviewOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const sidebarResize = useSidebarWidth()
  const [focusSignal, setFocusSignal] = useState(0)
  const [initialNav] = useState(() => resolveInitialNavigation(resume))

  const { view, navigate, goBack, goForward, memoryNavigationGuard } =
    useAppNavigation(snapshot, initialNav)
  useUpdateLifecycle(snapshot, view)

  const herdrConnection = useHerdrSelector(
    (s) =>
      view.name === 'agent'
        ? { connection: s.connection, error: s.error }
        : null,
    shallowEqual,
  )
  const herdrNeedsCount = useHerdrSelector((s) => herdrNeedsYou(s).length)
  const projects = useAppProjects({ view, navigate })
  const remoteHosts = useRemoteHostsSelector((s) => s.hosts, shallowEqual)
  const openRemoteScreen = useCallback(
    (hostId: string) => navigate({ name: 'remote-screen', hostId }),
    [navigate],
  )
  const herdrSnapshot = useHerdrSelector((s) =>
    needsHerdrForView(
      view,
      paletteOpen,
      creatingAgent,
      creatingFastAgent,
      Boolean(projects.dialogsProps.settingsTarget),
      checkingOutPr,
    )
      ? s
      : undefined,
  )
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
  const navGenRef = useRef({ view, gen: 0 })
  if (!sameView(navGenRef.current.view, view)) {
    navGenRef.current = { view, gen: navGenRef.current.gen + 1 }
  }
  const archived = useAppArchivedChats({
    view,
    paletteOpen,
    herdrReady,
    herdrSnapshot,
    navigate,
    getNavGen: () => navGenRef.current.gen,
    openResumedAgent: herdrLaunch.openResumedAgent,
  })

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
    if (!herdrReady) return
    if (
      view.name === 'archived-agent' &&
      !archived.activeArchivedChat &&
      !archived.resolvingArchivedChat
    ) {
      navigate({ name: 'home' })
      return
    }
    if (
      view.name === 'agent' &&
      !activeAgent &&
      !activePendingLaunch &&
      !(
        herdrConnection?.connection === 'disconnected' && !herdrConnection.error
      )
    ) {
      navigate({ name: 'home' })
    }
  }, [
    herdrReady,
    view.name,
    activeAgent,
    activePendingLaunch,
    archived.activeArchivedChat,
    archived.resolvingArchivedChat,
    herdrConnection,
    navigate,
  ])

  const openAgent = useCallback(
    (
      address: string,
      options?: {
        notice?: string
        findQuery?: string
        findAnchor?: HerdrTranscriptSearchAnchor
      },
    ) => {
      if (options?.findQuery)
        herdrLaunch.setLaunchFindQuery(
          address,
          options.findQuery,
          options.findAnchor,
        )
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
  const openNewAgent = useCallback((prefill?: NewAgentPrefill) => {
    setCreatingFastAgent(false)
    setCheckingOutPr(false)
    setAgentPrefill(prefill)
    setCreatingAgent(true)
  }, [])

  const openCheckoutPr = useCallback(() => {
    setCreatingFastAgent(false)
    setCreatingAgent(false)
    const primaryRepo = projects.primaryLocalRepoForView(view)
    setPrCheckoutPrefill(
      primaryRepo
        ? { machine: primaryRepo.machine ?? null, cwd: primaryRepo.path }
        : undefined,
    )
    setCheckingOutPr(true)
  }, [view, projects.primaryLocalRepoForView])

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
        if (!projects.openTerminalIfProjectMain(address)) openAgent(address)
      }),
    [openAgent, projects.openTerminalIfProjectMain],
  )

  const b5 = useDesktopB5Controllers({
    snapshot,
    activeAgent,
    openAgent,
    startHerdrLaunch: herdrLaunch.startLaunch,
    openFastAgentLauncher: () => setCreatingFastAgent(true),
  })
  const newContextualSession = useCallback(() => {
    if (getHerdrSnapshot().connection === 'connected')
      b5.openHerdrQuickOrDirect()
    else newSession()
  }, [b5.openHerdrQuickOrDirect, newSession])

  const navigateToSettings = useCallback(
    (onProceed: () => void) => navigate({ name: 'settings' }, onProceed),
    [navigate],
  )
  const settingsNav = useAppSettingsNavigation(navigateToSettings)
  const openPalette = useCallback(() => setPaletteOpen(true), [])
  const openNewProject = projects.openNewProject
  const hasSessionsRail = view.name === 'project'
  const toggleOverviewPanel = useCallback(() => {
    if (view.name === 'project') projects.toggleOverview(view.slug)
  }, [view, projects.toggleOverview])
  const stopActiveSession = () => {
    if (activeAgent?.status?.state !== 'working') return false
    dispatchHerdrInterrupted(activeAgent.address)
    void getHerdrBridge()
      ?.interrupt(activeAgent.address)
      .catch(() => {})
    return true
  }

  const ready = Boolean(snapshot.settings)
  const showJumpBadges = useSidebarCmdHold({
    enabled: ready && !sidebarCollapsed,
    isMac,
    blocked:
      paletteOpen ||
      themePreviewOpen ||
      creatingAgent ||
      creatingFastAgent ||
      checkingOutPr ||
      archived.pastArchivedOpen ||
      projects.hasModalOpen,
  })

  useAppShortcuts({
    ready,
    isMac,
    paletteOpen,
    themePreviewOpen,
    hasSessionsRail,
    canInspect: false,
    onTogglePalette: () => setPaletteOpen((open) => !open),
    onToggleThemePreview: () => setThemePreviewOpen((open) => !open),
    onToggleSidebar: toggleSidebar,
    onOpenGeneralSettings: settingsNav.openGeneral,
    onToggleInspector: () => {},
    onTogglePanel: toggleOverviewPanel,
    onNewSession: newContextualSession,
    onGoBack: goBack,
    onGoForward: goForward,
    onStopSession: stopActiveSession,
    onJumpNextAttentionAgent: b5.jumpNextAttentionAgent,
    onMarkDoneAndJumpNext: b5.markDoneAndJumpNext,
    onSwitchPreviousWorktree: b5.switchPreviousWorktree,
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
    settingsNav.openAbout()
    void vela
      ?.update?.('check')
      ?.catch((cause) => reportPageError(errorViewFor(view), cause))
  }, [settingsNav.openAbout, view])

  const paletteItems = !paletteOpen
    ? EMPTY_PALETTE_ITEMS
    : buildAppPaletteItems({
        locale,
        projects: projects.paletteContext,
        remoteHosts,
        openRemoteScreen,
        herdrSnapshot,
        ...archived.paletteProps,
        activeAgent,
        sidebarCollapsed,
        mod: isMac ? '⌘' : 'Ctrl+',
        shiftMod: isMac ? '⇧⌘' : 'Ctrl+Shift+',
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
        openCheckoutPr,
        switchPreviousWorktree: b5.switchPreviousWorktree,
        openAgentInHerdr,
        jumpNextAttentionAgent: b5.jumpNextAttentionAgent,
        jumpNextAgent: () => b5.jumpAdjacentAgent(1),
        jumpPrevAgent: () => b5.jumpAdjacentAgent(-1),
        newSession: newContextualSession,
        openNewProject,
        goHome: () => navigate({ name: 'home' }),
        goUsage: () => navigate({ name: 'usage' }),
        goRoutines: () => navigate({ name: 'routines' }),
        goMemory: () => navigate({ name: 'memory' }),
        toggleSidebar,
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

  if (!snapshot.settings)
    return <BootScreen error={snapshot.error} onRetry={() => void refresh()} />

  const mod = isMac ? '⌘' : 'Ctrl+'
  const sidebarCurrent = sidebarCurrentForView(view)
  const heading = pageHeadingFor(view, locale)
  const headerBar = (
    <HeaderBar
      title={heading.title}
      sidebarCollapsed={sidebarCollapsed}
      isMac={isMac}
      onToggleSidebar={toggleSidebar}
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
        <Sidebar
          needsCount={herdrNeedsCount + projects.waitingCount}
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
          onUsage={() => navigate({ name: 'usage' })}
          onRoutines={() => navigate({ name: 'routines' })}
          onMemory={() => navigate({ name: 'memory' })}
          onSettings={settingsNav.openGeneral}
          onOpenAppearanceSettings={settingsNav.openAppearance}
          newSessionShortcut={`${mod}N`}
          paletteShortcut={`${mod}K`}
          settingsShortcut={`${mod},`}
          onNewSession={newContextualSession}
          onOpenPalette={openPalette}
          projectsSection={projects.renderSidebarSection(
            sidebarCurrent,
            showJumpBadges,
            openNewProject,
            openRemoteScreen,
          )}
          projectsJumpCount={projects.projects.length}
          agentsSection={
            <SidebarAgents
              current={sidebarCurrent}
              onSelectAgent={openAgent}
              onNewAgent={openNewAgent}
              onMoveToProject={projects.openMoveToProject}
              onOpenPastArchived={archived.openPastArchived}
            />
          }
          footerExtra={
            <SidebarHerdrFooter onOpenSettings={settingsNav.openAgents} />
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
          herdrSnapshot={herdrSnapshot}
          herdrReady={herdrReady}
          herdrLaunch={herdrLaunch}
          activePendingLaunch={activePendingLaunch}
          activeAgent={activeAgent}
          activeArchivedChat={archived.activeArchivedChat}
          resolvingArchivedChat={archived.resolvingArchivedChat}
          sidebarCollapsed={sidebarCollapsed}
          isMac={isMac}
          headerBar={headerBar}
          memoryScopeRequest={DEFAULT_MEMORY_SCOPE}
          memoryNavigationGuard={memoryNavigationGuard}
          settingsRequest={settingsNav.settingsRequest}
          focusSignal={focusSignal}
          onNavigateHome={() => navigate({ name: 'home' })}
          onOpenUsage={() => navigate({ name: 'usage' })}
          onAgentRemoved={() => {
            if (view.name === 'agent') markActiveAgentRemoved(view.address)
            navigate({ name: 'home' })
          }}
          onOpenAgent={openAgent}
          onOpenNewProject={openNewProject}
          onOpenNewAgent={openNewAgent}
          onLaunchHerdrAgent={handleLaunchHerdrAgent}
          onOpenProject={projects.openProject}
          onOpenProjectSettings={projects.openProjectSettings}
          onOpenRemoteHostsSettings={settingsNav.openRemoteHosts}
          onOpenRemoteScreen={openRemoteScreen}
          onGoBack={() => {
            if (!goBack()) navigate({ name: 'home' })
          }}
          projectInitialThreadRequest={projects.initialThreadRequestForView(
            view,
          )}
          onToggleSidebar={toggleSidebar}
        />
        <AppDialogs
          paletteOpen={paletteOpen}
          paletteItems={paletteItems}
          agentSearch={{
            herdrConnected: herdrSnapshot?.connection === 'connected',
            onAgentChatHit: ({ terminal, query, anchor }) =>
              openAgent(terminal, { findQuery: query, findAnchor: anchor }),
          }}
          onPaletteOpenChange={setPaletteOpen}
          themePreviewOpen={themePreviewOpen}
          onThemePreviewOpenChange={setThemePreviewOpen}
          onCommitAppearance={applyAppearance}
          projects={projects.dialogsProps}
          settings={snapshot.settings}
          herdrSnapshot={herdrSnapshot}
          activeAgentAddress={activeAgent?.address}
          isMac={isMac}
          creatingAgent={creatingAgent}
          creatingFastAgent={creatingFastAgent}
          checkingOutPr={checkingOutPr}
          pastArchived={archived.dialogsProps}
          prCheckoutPrefill={prCheckoutPrefill}
          defaultHerdrAgent={b5.herdrSettings.defaultAgent ?? undefined}
          bypassPermissionsByDefault={
            b5.herdrSettings.bypassPermissionsByDefault
          }
          agentPrefill={agentPrefill}
          onCreatingAgentChange={setCreatingAgent}
          onCreatingFastAgentChange={setCreatingFastAgent}
          onCheckingOutPrChange={setCheckingOutPr}
          onReopenArchivedChat={herdrLaunch.openResumedAgent}
          onOpenFullAgentDialog={openNewAgent}
          onLaunchAgent={herdrLaunch.startLaunch}
        />
      </div>
    </MotionConfig>
  )
}
