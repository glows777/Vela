/**
 * Primary route-stage switcher for `App`: renders the active single-core view
 * (`agent`, `archived-agent`, `project`, `routines`, `memory`, `settings`,
 * or `home`).
 */

import type { ReactNode, RefObject } from 'react'
import type {
  HerdrArchivedChat,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { styles } from '../app-styles.ts'
import type { DesktopSnapshot } from '../desktop-store.ts'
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
import type { ProjectSettingsTab } from '../projects/project-settings-dialog.tsx'
import { ProjectWorkspacePage } from '../projects/project-workspace-page.tsx'
import { RemoteScreenView } from '../remote-screen/remote-screen-view.tsx'
import { RoutinesPage } from '../routines/routines-page.tsx'
import {
  SettingsPage,
  type SettingsSection,
} from '../settings/settings-page.tsx'
import { UsagePage } from '../usage/usage-page.tsx'
import type { View } from './view-history.ts'

export function AppStage({
  view,
  snapshot,
  herdrSnapshot,
  herdrReady,
  herdrLaunch,
  activePendingLaunch,
  activeAgent,
  activeArchivedChat,
  resolvingArchivedChat = false,
  sidebarCollapsed,
  isMac,
  headerBar,
  memoryScopeRequest,
  memoryNavigationGuard,
  settingsRequest,
  focusSignal,
  onNavigateHome,
  onOpenUsage,
  onAgentRemoved,
  onOpenAgent,
  onOpenNewProject,
  onOpenNewAgent,
  onLaunchHerdrAgent,
  onOpenProject,
  onOpenProjectSettings,
  onOpenRemoteHostsSettings,
  onOpenRemoteScreen,
  onGoBack,
  projectInitialThreadRequest,
  onToggleSidebar,
}: {
  view: View
  snapshot: DesktopSnapshot
  herdrSnapshot: HerdrSnapshot | undefined
  herdrReady: boolean
  herdrLaunch: ReturnType<typeof useHerdrLaunch>
  activePendingLaunch: ActiveHerdrStartup | null
  activeAgent: HerdrTerminal | undefined
  activeArchivedChat: HerdrArchivedChat | undefined
  resolvingArchivedChat?: boolean
  sidebarCollapsed: boolean
  isMac: boolean
  headerBar: ReactNode
  memoryScopeRequest: { scope: MemoryScopeFilter; seq: number }
  memoryNavigationGuard: RefObject<((proceed: () => void) => void) | undefined>
  settingsRequest: { section: SettingsSection; rowId?: string; seq: number }
  focusSignal: number
  onNavigateHome: () => void
  onOpenUsage?: () => void
  onAgentRemoved?: () => void
  onOpenAgent: (address: string) => void
  onOpenNewProject: () => void
  onOpenNewAgent: (prefill?: NewAgentPrefill) => void
  onLaunchHerdrAgent: (payload: HomeHerdrLaunchPayload) => Promise<boolean>
  onOpenProject?: (slug: string, threadId?: string) => void
  onOpenProjectSettings?: (slug: string, tab?: ProjectSettingsTab) => void
  onOpenRemoteHostsSettings?: () => void
  onOpenRemoteScreen?: (hostId: string) => void
  onGoBack?: () => void
  projectInitialThreadRequest?: {
    threadId: string | null
    seq: number
  } | null
  onToggleSidebar: () => void
}) {
  if (view.name === 'agent') {
    return (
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
    )
  }

  if (view.name === 'archived-agent') {
    return activeArchivedChat ? (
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
      <div
        className={styles.main}
        aria-busy={!herdrReady || resolvingArchivedChat}
      >
        {headerBar}
      </div>
    )
  }

  if (view.name === 'project') {
    return (
      <ProjectWorkspacePage
        slug={view.slug}
        initialThreadRequest={projectInitialThreadRequest}
        herdrSnapshot={herdrSnapshot ?? getHerdrSnapshot()}
        sidebarCollapsed={sidebarCollapsed}
        isMac={isMac}
        onToggleSidebar={onToggleSidebar}
        onOpenProjectSettings={onOpenProjectSettings}
        onOpenRemoteHostsSettings={onOpenRemoteHostsSettings}
      />
    )
  }

  if (view.name === 'remote-screen') {
    return (
      <RemoteScreenView
        key={view.hostId}
        hostId={view.hostId}
        sidebarCollapsed={sidebarCollapsed}
        isMac={isMac}
        onBack={onGoBack ?? onNavigateHome}
        onToggleSidebar={onToggleSidebar}
        onOpenRemoteHostsSettings={onOpenRemoteHostsSettings}
      />
    )
  }

  return (
    <div className={styles.main}>
      {headerBar}
      <main className={styles.content}>
        {view.name === 'usage' ? (
          <UsagePage />
        ) : view.name === 'routines' ? (
          <RoutinesPage onOpenProject={onOpenProject} />
        ) : view.name === 'memory' ? (
          <MemoryPage
            requestedScope={memoryScopeRequest}
            navigationGuard={memoryNavigationGuard}
          />
        ) : view.name === 'settings' ? (
          <SettingsPage
            settings={snapshot.settings!}
            requestedSection={settingsRequest}
            onOpenRemoteScreen={onOpenRemoteScreen}
          />
        ) : (
          <Home
            snapshot={snapshot}
            herdrSnapshot={herdrSnapshot ?? getHerdrSnapshot()}
            focusSignal={focusSignal}
            onOpenUsage={onOpenUsage}
            onOpenProject={onOpenProject}
            onOpenAgent={onOpenAgent}
            onNewProject={onOpenNewProject}
            onNewAgent={onOpenNewAgent}
            onLaunchHerdrAgent={onLaunchHerdrAgent}
          />
        )}
      </main>
    </div>
  )
}
