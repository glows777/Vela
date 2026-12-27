/**
 * Primary route-stage switcher for `App`: renders the active desktop view
 * (`agent`, `archived-agent`, `history`, `project`, `routines`, `memory`,
 * `settings`, or `home`) inside `InspectorNavigation.Provider`.
 */

import type { ReactNode, RefObject } from 'react'
import type { Project } from '../../shared/bridge.ts'
import type {
  HerdrArchivedChat,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { styles } from '../app-styles.ts'
import { HerdrArchivedPreview } from '../herdr/herdr-archived-preview.tsx'
import { HerdrRouteView } from '../herdr/herdr-route-view.tsx'
import { getHerdrSnapshot } from '../herdr/herdr-store.ts'
import type { NewAgentPrefill } from '../herdr/new-agent-dialog.tsx'
import type {
  ActiveHerdrStartup,
  useHerdrLaunch,
} from '../herdr/use-herdr-launch.ts'
import { Home } from '../home/home.tsx'
import type { HomeHerdrLaunchPayload } from '../home/home-helpers.ts'
import type { MemoryScopeFilter } from '../memory/memory-model.ts'
import { MemoryPage } from '../memory/memory-page.tsx'
import type { Panel } from '../panel.ts'
import { ProjectPage } from '../project/project-page.tsx'
import type { ProjectSettingsTab } from '../project/project-settings.tsx'
import type { useMainSession } from '../project/use-main-session.ts'
import { ProjectWorkspacePage } from '../projects/project-workspace-page.tsx'
import { RoutinesPage } from '../routines/routines-page.tsx'
import { InspectorNavigation } from '../session/inspector-navigation.ts'
import { MessageSearchSession } from '../session/message-search-session.tsx'
import {
  SettingsPage,
  type SettingsSection,
} from '../settings/settings-page.tsx'
import type { Snapshot } from '../store-state.ts'
import type { Resume } from '../update-drafts.ts'
import type { View } from './view-history.ts'

export function AppStage({
  view,
  snapshot,
  project,
  herdrSnapshot,
  herdrReady,
  herdrLaunch,
  activePendingLaunch,
  activeAgent,
  activeArchivedChat,
  projectPanel,
  fullViewSessionId,
  inspectorOpen,
  sidebarCollapsed,
  isMac,
  headerBar,
  mainSession,
  navigation,
  memoryScopeRequest,
  memoryNavigationGuard,
  settingsRequest,
  focusSignal,
  resume,
  onNavigateHome,
  onAgentRemoved,
  onOpenProjectPage,
  onOpenSession,
  onOpenAgent,
  onOpenNewProject,
  onOpenNewAgent,
  onLaunchHerdrAgent,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
  onOpenProjectSettings,
  projectsV2Enabled = false,
  onOpenProjectV2,
  onOpenProjectV2Settings,
  projectV2InitialThreadRequest,
  onToggleSidebar,
  onFullViewSessionChange,
  onCloseInspector,
  onOpenInspector,
  onPersistProjectPanel,
  onNewContextualSession,
}: {
  view: View
  snapshot: Snapshot
  project: Project | undefined
  herdrSnapshot: HerdrSnapshot | undefined
  herdrReady: boolean
  herdrLaunch: ReturnType<typeof useHerdrLaunch>
  activePendingLaunch: ActiveHerdrStartup | null
  activeAgent: HerdrTerminal | undefined
  activeArchivedChat: HerdrArchivedChat | undefined
  projectPanel: Panel
  fullViewSessionId: string | undefined
  inspectorOpen: boolean
  sidebarCollapsed: boolean
  isMac: boolean
  headerBar: ReactNode
  mainSession: ReturnType<typeof useMainSession>
  navigation: Parameters<typeof InspectorNavigation.Provider>[0]['value']
  memoryScopeRequest: { scope: MemoryScopeFilter; seq: number }
  memoryNavigationGuard: RefObject<((proceed: () => void) => void) | undefined>
  settingsRequest: { section: SettingsSection; seq: number }
  focusSignal: number
  resume?: Resume
  onNavigateHome: () => void
  onAgentRemoved?: () => void
  onOpenProjectPage: (projectId: string, sessionId?: string) => void
  onOpenSession: (projectId: string | null, sessionId: string) => void
  onOpenAgent: (address: string) => void
  onOpenNewProject: () => void
  onOpenNewAgent: (prefill?: NewAgentPrefill) => void
  onLaunchHerdrAgent: (payload: HomeHerdrLaunchPayload) => Promise<boolean>
  onOpenPalette: () => void
  onOpenModelsSettings: () => void
  onOpenLarkSettings: () => void
  onOpenProjectSettings: (projectId: string, tab?: ProjectSettingsTab) => void
  projectsV2Enabled?: boolean
  onOpenProjectV2?: (slug: string, threadId?: string) => void
  onOpenProjectV2Settings?: (slug: string) => void
  projectV2InitialThreadRequest?: {
    threadId: string | null
    seq: number
  } | null
  onToggleSidebar: () => void
  onFullViewSessionChange: (sessionId?: string) => void
  onCloseInspector: () => void
  onOpenInspector: () => void
  onPersistProjectPanel: (next: Panel) => void
  onNewContextualSession: () => void
}) {
  return (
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
          onSelectTerminal={onOpenAgent}
          onResumeTerminal={herdrLaunch.openResumedAgent}
          onToggleSidebar={onToggleSidebar}
          onNewAgent={onOpenNewAgent}
          onAgentRemoved={onAgentRemoved ?? onNavigateHome}
        />
      ) : view.name === 'archived-agent' ? (
        activeArchivedChat ? (
          <HerdrArchivedPreview
            key={activeArchivedChat.id}
            chat={activeArchivedChat}
            sidebarCollapsed={sidebarCollapsed}
            isMac={isMac}
            onToggleSidebar={onToggleSidebar}
            onReopened={herdrLaunch.openResumedAgent}
            onClose={onNavigateHome}
          />
        ) : (
          <div className={styles.main} aria-busy={!herdrReady}>
            {headerBar}
          </div>
        )
      ) : view.name === 'history' ? (
        <div className={styles.main}>
          {headerBar}
          <MessageSearchSession
            key={JSON.stringify(view.target)}
            target={view.target}
            currentTitle={snapshot.sessions[view.target.sessionId]?.task}
            projects={snapshot.projects}
            onContinue={onOpenSession}
          />
        </div>
      ) : view.name === 'project-v2' ? (
        <ProjectWorkspacePage
          slug={view.slug}
          initialThreadRequest={projectV2InitialThreadRequest}
          herdrSnapshot={herdrSnapshot ?? getHerdrSnapshot()}
          sidebarCollapsed={sidebarCollapsed}
          isMac={isMac}
          onToggleSidebar={onToggleSidebar}
          onOpenProjectSettings={onOpenProjectV2Settings}
        />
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
          onFullViewSessionChange={onFullViewSessionChange}
          onCloseInspector={onCloseInspector}
          onOpenInspector={onOpenInspector}
          onOpenProjectSettings={onOpenProjectSettings}
          onPanel={onPersistProjectPanel}
          onUpdateKey={onOpenModelsSettings}
          onNewSession={onNewContextualSession}
          onOpenPalette={onOpenPalette}
          onOpenModelsSettings={onOpenModelsSettings}
          onOpenLarkSettings={onOpenLarkSettings}
        />
      ) : (
        <div className={styles.main}>
          {headerBar}
          <main className={styles.content}>
            {view.name === 'routines' ? (
              <RoutinesPage
                snapshot={snapshot}
                projectsV2Enabled={projectsV2Enabled}
                onOpenProjectV2={onOpenProjectV2}
              />
            ) : view.name === 'memory' ? (
              <MemoryPage
                projects={snapshot.projects}
                projectsV2Enabled={projectsV2Enabled}
                requestedScope={memoryScopeRequest}
                navigationGuard={memoryNavigationGuard}
              />
            ) : view.name === 'settings' ? (
              <SettingsPage
                settings={snapshot.settings!}
                requestedSection={settingsRequest}
              />
            ) : (
              <Home
                resumePick={resume?.homePick}
                snapshot={snapshot}
                herdrSnapshot={herdrSnapshot ?? getHerdrSnapshot()}
                projectsV2Enabled={projectsV2Enabled}
                focusSignal={focusSignal}
                onOpenProject={onOpenProjectPage}
                onOpenProjectV2={onOpenProjectV2}
                onOpenSession={onOpenSession}
                onOpenAgent={onOpenAgent}
                onNewProject={onOpenNewProject}
                onNewAgent={onOpenNewAgent}
                onLaunchHerdrAgent={onLaunchHerdrAgent}
                onOpenPalette={onOpenPalette}
                onOpenModelsSettings={onOpenModelsSettings}
                onOpenLarkSettings={onOpenLarkSettings}
              />
            )}
          </main>
        </div>
      )}
    </InspectorNavigation.Provider>
  )
}
