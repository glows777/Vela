/**
 * App-level Projects v2 integration hook extracted from `app.tsx` so `app.tsx`
 * stays strictly below 800 lines while cleanly wiring Projects v2 routing,
 * sidebar badges, `NewProjectV2Dialog`, and `Move to Project…` adoption.
 */

import { useCallback, useEffect, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { View } from '../frame/view-history.ts'
import { useHerdrSelector } from '../herdr/herdr-store.ts'
import {
  hasProjectsV2Bridge,
  shallowEqual,
  startProjectsStore,
  totalProjectsWaitingCount,
  useProjectsSelector,
} from './projects-store.ts'
import { SidebarProjectsV2 } from './sidebar-projects.tsx'

export function useAppProjectsV2({
  view,
  navigate,
  legacyLocalConnected,
}: {
  view: View
  navigate: (next: View, onProceed?: () => void) => void
  legacyLocalConnected: boolean
}) {
  const hasBridge = hasProjectsV2Bridge()
  const [creatingV2, setCreatingV2] = useState(false)
  const [initialThreadBySlug, setInitialThreadBySlug] = useState<
    Record<string, string | null>
  >({})
  const [moveTerminalTarget, setMoveTerminalTarget] = useState<{
    terminal: HerdrTerminal
    title: string
  } | null>(null)
  const [, setV2SettingsSlug] = useState<string | null>(null)

  useEffect(() => {
    if (hasBridge) startProjectsStore()
  }, [hasBridge])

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

  const enabled =
    hasBridge &&
    (!legacyLocalConnected ||
      projectsCore.projects.length > 0 ||
      view.name === 'project-v2')

  const herdrTerminals = useHerdrSelector((s) =>
    enabled ? s.terminals : undefined,
  )

  const waitingCount = useProjectsSelector((snap) =>
    enabled ? totalProjectsWaitingCount(snap, herdrTerminals) : 0,
  )

  const openProjectV2 = useCallback(
    (slug: string, threadId?: string) => {
      setInitialThreadBySlug((prev) => ({ ...prev, [slug]: threadId ?? null }))
      navigate({ name: 'project-v2', slug })
    },
    [navigate],
  )

  const handleProjectV2Removed = useCallback(
    (slug: string) => {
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

  const openV2Settings = useCallback((slug: string) => {
    setV2SettingsSlug(slug)
  }, [])

  const closeMoveToProject = useCallback(() => setMoveTerminalTarget(null), [])

  return {
    enabled,
    projects: enabled ? projectsCore.projects : [],
    waitingCount,
    hasModalOpen: creatingV2 || Boolean(moveTerminalTarget),
    openNewProjectV2: () => setCreatingV2(true),
    initialThreadForView: (activeView: View) =>
      activeView.name === 'project-v2'
        ? (initialThreadBySlug[activeView.slug] ?? null)
        : null,
    openV2Settings,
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
    },
  }
}

export function sidebarCurrentForView(view: View): string {
  if (view.name === 'project') return view.projectId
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
): boolean {
  return (
    paletteOpen ||
    creatingAgent ||
    creatingFastAgent ||
    view.name === 'home' ||
    view.name === 'agent' ||
    view.name === 'archived-agent' ||
    view.name === 'project-v2'
  )
}
