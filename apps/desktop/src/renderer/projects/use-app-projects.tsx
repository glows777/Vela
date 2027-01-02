/**
 * App-level Projects integration hook extracted from `app.tsx` so
 * `app.tsx` stays strictly below 800 lines while cleanly wiring multi-host
 * Projects routing (`ProjectKey`: local `<slug>`, remote `@<hostId>/<slug>`),
 * sidebar groups & badges, host-targeted `NewProjectDialog`,
 * `ProjectSettingsDialog`, same-host `Move to Project…` adoption, `⌘K`
 * palette context, and cross-host HUD clicks.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectRecord,
} from '../../shared/projects.ts'
import {
  formatProjectKey,
  isLocalProjectHostId,
  type ProjectKey,
  parseBridgeTerminalAddress,
  parseProjectKey,
} from '../../shared/remote-hosts.ts'
import { errorMessage } from '../errors.ts'
import type { View } from '../frame/view-history.ts'
import { getHerdrSnapshot, useHerdrSelector } from '../herdr/herdr-store.ts'
import {
  reportProjectPresenceView,
  setProjectMainMessagesDraft,
} from './project-messages-store.ts'
import type { ProjectSettingsTab } from './project-settings-dialog.tsx'
import { handoffProjectMain } from './projects-actions.ts'
import type { ProjectsPaletteContext } from './projects-palette.ts'
import {
  getProjectsBridge,
  getProjectsStoreSnapshot,
  hasProjectsBridge,
  projectRecordKey,
  setProjectOverviewOpen,
  shallowEqual,
  startProjectsStore,
  totalProjectsWaitingCount,
  updateProjectsStoreState,
  useProjectsSelector,
} from './projects-store.ts'
import {
  startRemoteHostsStore,
  useRemoteHostsSelector,
} from './remote-hosts-store.ts'
import { SidebarProjects } from './sidebar-projects.tsx'
import { runProjectFlushMemoryAndCompact } from './use-project-maintenance.ts'

export function useAppProjects({
  view,
  navigate,
}: {
  view: View
  navigate: (next: View, onProceed?: () => void) => void
}) {
  const hasBridge = hasProjectsBridge()
  const [creating, setCreating] = useState(false)
  const [creatingHostId, setCreatingHostId] = useState<string | null>(null)
  const [initialThreadByKey, setInitialThreadByKey] = useState<
    Record<ProjectKey, { threadId: string | null; seq: number }>
  >({})
  const threadJumpSeqRef = useRef(0)
  const [moveTerminalTarget, setMoveTerminalTarget] = useState<{
    terminal: HerdrTerminal
    title: string
  } | null>(null)
  const [settingsTarget, setSettingsTarget] = useState<{
    slug: ProjectKey
    tab: ProjectSettingsTab
  } | null>(null)

  useEffect(() => {
    if (hasBridge) {
      startRemoteHostsStore()
      startProjectsStore()
    }
  }, [hasBridge])

  const prevProjectKeyRef = useRef<ProjectKey | null>(
    view.name === 'project' ? view.slug : null,
  )
  useEffect(() => {
    if (!hasBridge) return
    const nextKey = view.name === 'project' ? view.slug : null
    const prevKey = prevProjectKeyRef.current
    if (prevKey && prevKey !== nextKey) {
      setProjectMainMessagesDraft(prevKey, null, false)
      reportProjectPresenceView(prevKey, {
        view: 'none',
        threadId: null,
        hasMainDraft: false,
      })
    }
    prevProjectKeyRef.current = nextKey
  }, [hasBridge, view])

  const projectsCore = useProjectsSelector(
    (snap) =>
      hasBridge
        ? {
            ready: snap.ready,
            error: snap.error,
            projects: snap.projects,
          }
        : { ready: true, error: null, projects: [] },
    shallowEqual,
  )
  const remoteHostsCore = useRemoteHostsSelector(
    (snap) => ({ ready: snap.ready, hosts: snap.hosts }),
    shallowEqual,
  )

  const enabled = hasBridge

  const herdrStatusSlice = useHerdrSelector(
    (s) =>
      enabled
        ? {
            terminals: s.terminals,
            activeSubagents: s.activeSubagents,
            sleeping: s.sleeping,
            snoozed: s.snoozed,
            disconnected: s.disconnected,
          }
        : undefined,
    shallowEqual,
  )
  const herdrTerminals = herdrStatusSlice?.terminals

  const waitingCount = useProjectsSelector((snap) =>
    enabled ? totalProjectsWaitingCount(snap, herdrTerminals) : 0,
  )

  const openProject = useCallback(
    (projectKey: ProjectKey, threadId?: string) => {
      const seq = ++threadJumpSeqRef.current
      if (threadId) setProjectOverviewOpen(projectKey, true)
      setInitialThreadByKey((prev) => ({
        ...prev,
        [projectKey]: { threadId: threadId ?? null, seq },
      }))
      navigate({ name: 'project', slug: projectKey })
    },
    [navigate],
  )

  const openNewProject = useCallback((hostId?: string) => {
    setCreatingHostId(hostId && !isLocalProjectHostId(hostId) ? hostId : null)
    setCreating(true)
  }, [])

  const handleCreatingChange = useCallback((open: boolean) => {
    setCreating(open)
    if (!open) setCreatingHostId(null)
  }, [])

  // Handle coalesced Desktop Notification HUD click (local & remote hosts) -> jump straight to Project/Thread.
  useEffect(() => {
    if (!hasBridge) return
    const bridge = getProjectsBridge()
    if (!bridge) return
    return bridge.onEvent((event) => {
      if (event.type === 'navigate_project') {
        const key = formatProjectKey(event.hostId, event.projectSlug)
        openProject(key, event.threadId)
      }
    })
  }, [hasBridge, openProject])

  const handleProjectRemoved = useCallback(
    (projectKey: ProjectKey) => {
      setSettingsTarget((cur) => (cur?.slug === projectKey ? null : cur))
      if (view.name === 'project' && view.slug === projectKey) {
        navigate({ name: 'home' })
      }
    },
    [view, navigate],
  )

  useEffect(() => {
    if (
      enabled &&
      projectsCore.ready &&
      !projectsCore.error &&
      view.name === 'project' &&
      !projectsCore.projects.some((p) => projectRecordKey(p) === view.slug)
    ) {
      const parsed = parseProjectKey(view.slug)
      // Do NOT bounce away from a remote project while its host is still
      // loading/configured (connecting/reconnecting/disconnected/auth_required)
      // or while cached detail exists for read-only viewing.
      if (!isLocalProjectHostId(parsed.hostId)) {
        if (!remoteHostsCore.ready) return
        const hostConfigured = remoteHostsCore.hosts.some(
          (host) => host.id === parsed.hostId,
        )
        const hasCachedDetail = Boolean(
          getProjectsStoreSnapshot().detailsByKey[view.slug],
        )
        if (hostConfigured || hasCachedDetail) return
      }
      navigate({ name: 'home' })
    }
  }, [
    enabled,
    projectsCore.ready,
    projectsCore.error,
    projectsCore.projects,
    remoteHostsCore.ready,
    remoteHostsCore.hosts,
    view,
    navigate,
  ])

  const openProjectSettings = useCallback(
    (projectKey: ProjectKey, tab: ProjectSettingsTab = 'general') => {
      setSettingsTarget({ slug: projectKey, tab })
    },
    [],
  )

  const closeProjectSettings = useCallback(() => setSettingsTarget(null), [])
  const closeMoveToProject = useCallback(() => setMoveTerminalTarget(null), [])

  const handoffMain = useCallback((projectKey: ProjectKey) => {
    void handoffProjectMain(projectKey).catch((cause) => {
      const msg = errorMessage(cause)
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsByKey[projectKey]
        return {
          ...prev,
          detailErrorsByKey: { ...prev.detailErrorsByKey, [projectKey]: msg },
          ...(cur
            ? {
                detailsByKey: {
                  ...prev.detailsByKey,
                  [projectKey]: { ...cur, error: msg },
                },
              }
            : {}),
        }
      })
    })
  }, [])

  const toggleOverview = useCallback((projectKey: ProjectKey) => {
    const cur = Boolean(
      getProjectsStoreSnapshot().overviewOpenByKey[projectKey],
    )
    setProjectOverviewOpen(projectKey, !cur)
  }, [])

  const openTerminalIfProjectMain = useCallback(
    (address: string): boolean => {
      if (!enabled) return false
      const key = resolveProjectMainSlugForTerminal(
        address,
        getProjectsStoreSnapshot().projects,
        getHerdrSnapshot().terminals,
      )
      if (!key) return false
      openProject(key)
      return true
    },
    [enabled, openProject],
  )

  const flushProjectMemory = useCallback((projectKey: ProjectKey) => {
    void runProjectFlushMemoryAndCompact(projectKey)
  }, [])

  const paletteContext = useMemo<ProjectsPaletteContext>(
    () => ({
      enabled,
      projects: enabled ? projectsCore.projects : [],
      activeSlug: view.name === 'project' ? view.slug : undefined,
      openProject,
      openProjectSettings: openProjectSettings,
      handoffProjectMain: handoffMain,
      flushProjectMemory,
    }),
    [
      enabled,
      projectsCore.projects,
      view,
      openProject,
      openProjectSettings,
      handoffMain,
      flushProjectMemory,
    ],
  )

  return {
    enabled,
    projects: enabled ? projectsCore.projects : [],
    waitingCount,
    hasModalOpen:
      creating || Boolean(moveTerminalTarget) || Boolean(settingsTarget),
    openNewProject,
    openProject,
    initialThreadRequestForView: (activeView: View) =>
      activeView.name === 'project'
        ? (initialThreadByKey[activeView.slug] ?? null)
        : null,
    primaryLocalRepoForView: (activeView: View) => {
      if (activeView.name !== 'project') return undefined
      const active = projectsCore.projects.find(
        (item) => projectRecordKey(item) === activeView.slug,
      )
      return active && isLocalProjectHostId(active.hostId)
        ? active.repos[0]
        : undefined
    },
    openProjectSettings,
    toggleOverview,
    openTerminalIfProjectMain,
    paletteContext,
    openMoveToProject: enabled
      ? (terminal: HerdrTerminal, title: string) =>
          setMoveTerminalTarget({ terminal, title })
      : undefined,
    renderSidebarSection: (
      sidebarCurrent: string,
      showJumpBadges: boolean,
      onNewProject: (hostId?: string) => void,
      onOpenRemoteScreen?: (hostId: string) => void,
    ) =>
      enabled ? (
        <SidebarProjects
          current={sidebarCurrent}
          showJumpBadges={showJumpBadges}
          herdrTerminals={herdrTerminals}
          herdrContext={herdrStatusSlice}
          onSelectProject={(projectKey) => openProject(projectKey)}
          onNewProject={onNewProject}
          onOpenRemoteScreen={onOpenRemoteScreen}
          onOpenProjectSettings={openProjectSettings}
          onProjectRemoved={handleProjectRemoved}
        />
      ) : undefined,
    dialogsProps: {
      enabled,
      projects: enabled ? projectsCore.projects : [],
      creating: creating,
      creatingHostId,
      onCreatingChange: handleCreatingChange,
      onCreated: (projectKey: ProjectKey) => openProject(projectKey),
      moveTarget: moveTerminalTarget,
      onCloseMoveTarget: closeMoveToProject,
      onAdopted: openProject,
      settingsTarget,
      onCloseSettings: closeProjectSettings,
      onProjectRemoved: handleProjectRemoved,
    },
  }
}

export function resolveProjectMainSlugForTerminal(
  address: string,
  projects: readonly ProjectRecord[],
  terminals: readonly HerdrTerminal[],
): ProjectKey | null {
  const byMain = projects.find((p) => p.mainTerminalAddress === address)
  if (byMain) return projectRecordKey(byMain)
  const term = terminals.find((t) => t.address === address)
  const slug = term?.labels[PROJECT_LABEL_KEY]?.trim()
  if (slug && term?.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main') {
    const parsedBridge = parseBridgeTerminalAddress(address)
    return parsedBridge ? formatProjectKey(parsedBridge.hostId, slug) : slug
  }
  return null
}

export function sidebarCurrentForView(view: View): string {
  if (view.name === 'project') return `project:${view.slug}`
  if (view.name === 'agent') return `agent:${view.address}`
  if (view.name === 'archived-agent') return `archived:${view.archiveId}`
  if (view.name === 'remote-screen') return `remote-screen:${view.hostId}`
  return view.name
}

export function needsHerdrForView(
  view: View,
  paletteOpen: boolean,
  creatingAgent: boolean,
  creatingFastAgent: boolean,
  projectSettingsOpen = false,
  checkingOutPr = false,
): boolean {
  return (
    paletteOpen ||
    creatingAgent ||
    creatingFastAgent ||
    projectSettingsOpen ||
    checkingOutPr ||
    view.name === 'home' ||
    view.name === 'agent' ||
    view.name === 'archived-agent' ||
    view.name === 'project'
  )
}
