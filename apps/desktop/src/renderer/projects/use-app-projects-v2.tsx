/**
 * App-level Projects v2/v3 integration hook extracted from `app.tsx` so
 * `app.tsx` stays strictly below 800 lines while cleanly wiring multi-host
 * Projects routing (`ProjectKey`: local `<slug>`, remote `@<hostId>/<slug>`),
 * sidebar groups & badges, host-targeted `NewProjectV2Dialog`,
 * `ProjectSettingsV2Dialog`, same-host `Move to Project…` adoption, `⌘K`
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
import type { ProjectSettingsV2Tab } from './project-settings-dialog.tsx'
import { handoffProjectMain } from './projects-actions.ts'
import type { ProjectsV2PaletteContext } from './projects-palette.ts'
import {
  getProjectsBridge,
  getProjectsStoreSnapshot,
  hasProjectsV2Bridge,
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
import { SidebarProjectsV2 } from './sidebar-projects.tsx'

export function useAppProjectsV2({
  view,
  navigate,
}: {
  view: View
  navigate: (next: View, onProceed?: () => void) => void
}) {
  const hasBridge = hasProjectsV2Bridge()
  const [creatingV2, setCreatingV2] = useState(false)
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
    tab: ProjectSettingsV2Tab
  } | null>(null)

  useEffect(() => {
    if (hasBridge) {
      startRemoteHostsStore()
      startProjectsStore()
    }
  }, [hasBridge])

  const prevProjectKeyRef = useRef<ProjectKey | null>(
    view.name === 'project-v2' ? view.slug : null,
  )
  useEffect(() => {
    if (!hasBridge) return
    const nextKey = view.name === 'project-v2' ? view.slug : null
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

  const herdrTerminals = useHerdrSelector((s) =>
    enabled ? s.terminals : undefined,
  )

  const waitingCount = useProjectsSelector((snap) =>
    enabled ? totalProjectsWaitingCount(snap, herdrTerminals) : 0,
  )

  const openProjectV2 = useCallback(
    (projectKey: ProjectKey, threadId?: string) => {
      const seq = ++threadJumpSeqRef.current
      if (threadId) setProjectOverviewOpen(projectKey, true)
      setInitialThreadByKey((prev) => ({
        ...prev,
        [projectKey]: { threadId: threadId ?? null, seq },
      }))
      navigate({ name: 'project-v2', slug: projectKey })
    },
    [navigate],
  )

  const openNewProjectV2 = useCallback((hostId?: string) => {
    setCreatingHostId(hostId && !isLocalProjectHostId(hostId) ? hostId : null)
    setCreatingV2(true)
  }, [])

  const handleCreatingChange = useCallback((open: boolean) => {
    setCreatingV2(open)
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
        openProjectV2(key, event.threadId)
      }
    })
  }, [hasBridge, openProjectV2])

  const handleProjectV2Removed = useCallback(
    (projectKey: ProjectKey) => {
      setSettingsTarget((cur) => (cur?.slug === projectKey ? null : cur))
      if (view.name === 'project-v2' && view.slug === projectKey) {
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
      view.name === 'project-v2' &&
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

  const openV2Settings = useCallback(
    (projectKey: ProjectKey, tab: ProjectSettingsV2Tab = 'general') => {
      setSettingsTarget({ slug: projectKey, tab })
    },
    [],
  )

  const closeV2Settings = useCallback(() => setSettingsTarget(null), [])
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
      openProjectV2(key)
      return true
    },
    [enabled, openProjectV2],
  )

  const paletteContext = useMemo<ProjectsV2PaletteContext>(
    () => ({
      enabled,
      projects: enabled ? projectsCore.projects : [],
      activeSlug: view.name === 'project-v2' ? view.slug : undefined,
      openProjectV2,
      openProjectV2Settings: openV2Settings,
      handoffProjectV2Main: handoffMain,
    }),
    [
      enabled,
      projectsCore.projects,
      view,
      openProjectV2,
      openV2Settings,
      handoffMain,
    ],
  )

  return {
    enabled,
    projects: enabled ? projectsCore.projects : [],
    waitingCount,
    hasModalOpen:
      creatingV2 || Boolean(moveTerminalTarget) || Boolean(settingsTarget),
    openNewProjectV2,
    openProjectV2,
    initialThreadRequestForView: (activeView: View) =>
      activeView.name === 'project-v2'
        ? (initialThreadByKey[activeView.slug] ?? null)
        : null,
    primaryLocalRepoForView: (activeView: View) => {
      if (activeView.name !== 'project-v2') return undefined
      const active = projectsCore.projects.find(
        (item) => projectRecordKey(item) === activeView.slug,
      )
      return active && isLocalProjectHostId(active.hostId)
        ? active.repos[0]
        : undefined
    },
    openV2Settings,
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
    ) =>
      enabled ? (
        <SidebarProjectsV2
          current={sidebarCurrent}
          showJumpBadges={showJumpBadges}
          herdrTerminals={herdrTerminals}
          onSelectProject={(projectKey) => openProjectV2(projectKey)}
          onNewProject={onNewProject}
          onOpenProjectSettings={openV2Settings}
          onProjectRemoved={handleProjectV2Removed}
        />
      ) : undefined,
    dialogsProps: {
      enabled,
      projects: enabled ? projectsCore.projects : [],
      creating: creatingV2,
      creatingHostId,
      onCreatingChange: handleCreatingChange,
      onCreated: (projectKey: ProjectKey) => openProjectV2(projectKey),
      moveTarget: moveTerminalTarget,
      onCloseMoveTarget: closeMoveToProject,
      onAdopted: openProjectV2,
      settingsTarget,
      onCloseSettings: closeV2Settings,
      onProjectRemoved: handleProjectV2Removed,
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
  if (view.name === 'project-v2') return `project-v2:${view.slug}`
  if (view.name === 'agent') return `agent:${view.address}`
  if (view.name === 'archived-agent') return `archived:${view.archiveId}`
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
    view.name === 'project-v2'
  )
}
