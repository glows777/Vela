/**
 * App-level Projects v2 integration hook extracted from `app.tsx` so `app.tsx`
 * stays strictly below 800 lines while cleanly wiring Projects v2 routing,
 * sidebar badges, `NewProjectV2Dialog`, `ProjectSettingsV2Dialog`,
 * `Move to Project…` adoption, `⌘K` palette context, and coalesced HUD clicks.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectRecord,
} from '../../shared/projects.ts'
import { isLocalProjectHostId } from '../../shared/remote-hosts.ts'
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
  setProjectOverviewOpen,
  shallowEqual,
  startProjectsStore,
  totalProjectsWaitingCount,
  updateProjectsStoreState,
  useProjectsSelector,
} from './projects-store.ts'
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
  const [initialThreadBySlug, setInitialThreadBySlug] = useState<
    Record<string, { threadId: string | null; seq: number }>
  >({})
  const threadJumpSeqRef = useRef(0)
  const [moveTerminalTarget, setMoveTerminalTarget] = useState<{
    terminal: HerdrTerminal
    title: string
  } | null>(null)
  const [settingsTarget, setSettingsTarget] = useState<{
    slug: string
    tab: ProjectSettingsV2Tab
  } | null>(null)

  useEffect(() => {
    if (hasBridge) {
      startProjectsStore()
    }
  }, [hasBridge])

  const prevProjectSlugRef = useRef<string | null>(
    view.name === 'project-v2' ? view.slug : null,
  )
  useEffect(() => {
    if (!hasBridge) return
    const nextSlug = view.name === 'project-v2' ? view.slug : null
    const prevSlug = prevProjectSlugRef.current
    if (prevSlug && prevSlug !== nextSlug) {
      setProjectMainMessagesDraft(prevSlug, null, false)
      reportProjectPresenceView(prevSlug, {
        view: 'none',
        threadId: null,
        hasMainDraft: false,
      })
    }
    prevProjectSlugRef.current = nextSlug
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

  const enabled = hasBridge

  const herdrTerminals = useHerdrSelector((s) =>
    enabled ? s.terminals : undefined,
  )

  const waitingCount = useProjectsSelector((snap) =>
    enabled ? totalProjectsWaitingCount(snap, herdrTerminals) : 0,
  )

  const openProjectV2 = useCallback(
    (slug: string, threadId?: string) => {
      const seq = ++threadJumpSeqRef.current
      if (threadId) setProjectOverviewOpen(slug, true)
      setInitialThreadBySlug((prev) => ({
        ...prev,
        [slug]: { threadId: threadId ?? null, seq },
      }))
      navigate({ name: 'project-v2', slug })
    },
    [navigate],
  )

  // Handle coalesced Desktop Notification HUD click -> jump straight to Project/Thread.
  useEffect(() => {
    if (!hasBridge) return
    const bridge = getProjectsBridge()
    if (!bridge) return
    return bridge.onEvent((event) => {
      if (
        event.type === 'navigate_project' &&
        isLocalProjectHostId(event.hostId)
      ) {
        openProjectV2(event.projectSlug, event.threadId)
      }
    })
  }, [hasBridge, openProjectV2])

  const handleProjectV2Removed = useCallback(
    (slug: string) => {
      setSettingsTarget((cur) => (cur?.slug === slug ? null : cur))
      if (view.name === 'project-v2' && view.slug === slug) {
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
      !projectsCore.projects.some((p) => p.slug === view.slug)
    ) {
      navigate({ name: 'home' })
    }
  }, [
    enabled,
    projectsCore.ready,
    projectsCore.error,
    projectsCore.projects,
    view,
    navigate,
  ])

  const openV2Settings = useCallback(
    (slug: string, tab: ProjectSettingsV2Tab = 'general') => {
      setSettingsTarget({ slug, tab })
    },
    [],
  )

  const closeV2Settings = useCallback(() => setSettingsTarget(null), [])
  const closeMoveToProject = useCallback(() => setMoveTerminalTarget(null), [])

  const handoffMain = useCallback((slug: string) => {
    void handoffProjectMain(slug).catch((cause) => {
      const msg = errorMessage(cause)
      updateProjectsStoreState((prev) => {
        const cur = prev.detailsBySlug[slug]
        return {
          ...prev,
          detailErrorsBySlug: { ...prev.detailErrorsBySlug, [slug]: msg },
          ...(cur
            ? {
                detailsBySlug: {
                  ...prev.detailsBySlug,
                  [slug]: { ...cur, error: msg },
                },
              }
            : {}),
        }
      })
    })
  }, [])

  const toggleOverview = useCallback((slug: string) => {
    const cur = Boolean(getProjectsStoreSnapshot().overviewOpenBySlug[slug])
    setProjectOverviewOpen(slug, !cur)
  }, [])

  const openTerminalIfProjectMain = useCallback(
    (address: string): boolean => {
      if (!enabled) return false
      const slug = resolveProjectMainSlugForTerminal(
        address,
        getProjectsStoreSnapshot().projects,
        getHerdrSnapshot().terminals,
      )
      if (!slug) return false
      openProjectV2(slug)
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
    openNewProjectV2: () => setCreatingV2(true),
    openProjectV2,
    initialThreadRequestForView: (activeView: View) =>
      activeView.name === 'project-v2'
        ? (initialThreadBySlug[activeView.slug] ?? null)
        : null,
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
      onNewProject: () => void,
    ) =>
      enabled ? (
        <SidebarProjectsV2
          current={sidebarCurrent}
          showJumpBadges={showJumpBadges}
          herdrTerminals={herdrTerminals}
          onSelectProject={(slug) => openProjectV2(slug)}
          onNewProject={onNewProject}
          onOpenProjectSettings={openV2Settings}
          onProjectRemoved={handleProjectV2Removed}
        />
      ) : undefined,
    dialogsProps: {
      enabled,
      projects: enabled ? projectsCore.projects : [],
      creating: creatingV2,
      onCreatingChange: setCreatingV2,
      onCreated: (slug: string) => openProjectV2(slug),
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
): string | null {
  const byMain = projects.find((p) => p.mainTerminalAddress === address)
  if (byMain) return byMain.slug
  const term = terminals.find((t) => t.address === address)
  const slug = term?.labels[PROJECT_LABEL_KEY]?.trim()
  if (slug && term?.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main') {
    return slug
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
