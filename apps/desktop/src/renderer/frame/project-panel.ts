import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Project, Session } from '../../shared/bridge.ts'
import {
  isSessionRunning,
  projectSessions,
  sessionProjectId,
} from '../format.ts'
import type { Panel } from '../panel.ts'
import { RAIL_OVERLAY_BREAKPOINT } from '../session/panel-width.ts'
import type { Snapshot } from '../store-state.ts'
import { vela } from '../vela.ts'

export type ProjectPanelChoices = Record<string, boolean>

/** Restores the stored drawer toggle for the resumed project only, without persisting new state. */
export function initialProjectPanelChoices(resume?: {
  view?: { name: string; projectId?: string }
  panel?: Panel
}): ProjectPanelChoices {
  return resume?.panel &&
    resume.view?.name === 'project' &&
    resume.view.projectId
    ? { [resume.view.projectId]: resume.panel.open }
    : {}
}

/** Counts total and active (non-archived) threads/topics for a project, excluding a Local hub. */
export function projectThreadCounts(
  snapshot: Snapshot,
  project?: Project,
): { total: number; active: number } {
  if (!project) return { total: 0, active: 0 }
  const list = projectSessions(snapshot, project).filter((session) =>
    project.channel === 'local'
      ? session.sessionId !== project.hubSessionId && !session.isHub
      : true,
  )
  return {
    total: list.length,
    active: list.filter((session) => !session.archived).length,
  }
}

/** Defaults the Threads drawer to collapsed on 0-thread projects until toggled or a thread exists. */
export function resolveProjectPanelOpen(
  projectId: string | undefined,
  panel: { open: boolean; sessionId?: string },
  choices: Readonly<Record<string, boolean>> | undefined,
  threadCount: number,
  autoCollapsed = false,
): boolean {
  if (!projectId) return panel.open
  if (autoCollapsed) return false
  if (choices && Object.hasOwn(choices, projectId))
    return Boolean(choices[projectId])
  return Boolean(panel.sessionId) || threadCount > 0
}

export function useProjectPanel(
  snapshot: Snapshot,
  project: Project | undefined,
  panel: Panel,
  setPanel: Dispatch<SetStateAction<Panel>>,
  resume?: { view?: { name: string; projectId?: string }; panel?: Panel },
  fullViewSessionId?: string,
  inspectorOpen = false,
) {
  const [panelChoices, setPanelChoice] = useState<ProjectPanelChoices>(() =>
    initialProjectPanelChoices(resume),
  )
  const [autoCollapsedProject, setAutoCollapsedProject] = useState<
    string | null
  >(null)
  const prevWidthRef = useRef(
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )
  const threadCounts = projectThreadCounts(snapshot, project)
  const projectId = project?.id
  const baseOpen = resolveProjectPanelOpen(
    projectId,
    panel,
    panelChoices,
    threadCounts.total,
  )
  const autoCollapsed = Boolean(projectId && autoCollapsedProject === projectId)
  const threadsOpen = resolveProjectPanelOpen(
    projectId,
    panel,
    panelChoices,
    threadCounts.total,
    autoCollapsed,
  )
  const projectPanel = useMemo(
    () => ({ ...panel, open: threadsOpen }),
    [panel, threadsOpen],
  )
  useActiveSessionPresence({
    snapshot,
    project,
    panelOpen: threadsOpen,
    panelSessionId: panel.sessionId,
    fullViewSessionId,
    inspectorOpen,
  })

  const syncProjectEntry = useEffectEvent((nextProjectId?: string) => {
    const width = typeof window !== 'undefined' ? window.innerWidth : 1280
    prevWidthRef.current = width
    setAutoCollapsedProject(
      nextProjectId &&
        width <= RAIL_OVERLAY_BREAKPOINT &&
        baseOpen &&
        !panel.sessionId
        ? nextProjectId
        : null,
    )
  })

  useEffect(() => {
    syncProjectEntry(projectId)
  }, [projectId])

  useEffect(() => {
    if (panel.sessionId) setAutoCollapsedProject(null)
  }, [panel.sessionId])

  const handleResize = useEffectEvent(() => {
    const nextWidth = window.innerWidth
    const prevWidth = prevWidthRef.current
    prevWidthRef.current = nextWidth
    if (
      prevWidth > RAIL_OVERLAY_BREAKPOINT &&
      nextWidth <= RAIL_OVERLAY_BREAKPOINT &&
      projectId &&
      baseOpen &&
      !autoCollapsed
    ) {
      setAutoCollapsedProject(projectId)
    } else if (
      prevWidth <= RAIL_OVERLAY_BREAKPOINT &&
      nextWidth > RAIL_OVERLAY_BREAKPOINT
    ) {
      setAutoCollapsedProject(null)
    }
  })

  useEffect(() => {
    if (typeof window === 'undefined') return
    prevWidthRef.current = window.innerWidth
    const onResize = () => handleResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const updateProjectPanel = useCallback(
    (next: Panel) => {
      setAutoCollapsedProject(null)
      setPanel(next)
      if (project)
        setPanelChoice((choices) => ({ ...choices, [project.id]: next.open }))
    },
    [project, setPanel],
  )

  const updatePanelChoice: Dispatch<SetStateAction<ProjectPanelChoices>> =
    useCallback((next) => {
      setAutoCollapsedProject(null)
      setPanelChoice(next)
    }, [])

  return {
    threadCounts,
    threadsOpen,
    projectPanel,
    updateProjectPanel,
    setPanelChoice: updatePanelChoice,
  }
}

/** Picks the active running/queued session with a stoppable runId for ⌘./Ctrl+. */
export function resolveActiveStopSession(params: {
  snapshot: Snapshot
  project?: Project
  panelOpen: boolean
  panelSessionId?: string
  fullViewSessionId?: string
  inspectorOpen: boolean
}): Session | undefined {
  const {
    snapshot,
    project,
    panelOpen,
    panelSessionId,
    fullViewSessionId,
    inspectorOpen,
  } = params
  const stoppable = (session?: Session) =>
    session && isSessionRunning(session) && session.runId ? session : undefined
  if (!project) return undefined
  if (fullViewSessionId && panelSessionId === fullViewSessionId) {
    return stoppable(snapshot.sessions[fullViewSessionId])
  }
  const candidate =
    panelOpen && !inspectorOpen && panelSessionId
      ? snapshot.sessions[panelSessionId]
      : undefined
  const drawerSession =
    candidate &&
    candidate.channel === project.channel &&
    sessionProjectId(candidate) === project.id
      ? candidate
      : undefined
  const hubSession =
    project.channel === 'local'
      ? projectSessions(snapshot, project).find(
          (s) => s.sessionId === project.hubSessionId || s.isHub,
        )
      : snapshot.sessions[project.sessionId]
  const runningDrawer = stoppable(drawerSession)
  const runningHub = stoppable(hubSession)
  if (runningDrawer && runningHub && typeof document !== 'undefined') {
    const inDrawer = Boolean(
      document.activeElement?.closest?.(
        'aside[data-vela-threads-drawer="true"], aside[aria-label="Threads"]',
      ),
    )
    return inDrawer ? runningDrawer : runningHub
  }
  return runningDrawer ?? runningHub
}

/** Resolves the session inspected in a Project (Full View thread or Main hub). */
export function resolveInspectableSession(params: {
  snapshot: Snapshot
  project?: Project
  panelSessionId?: string
  fullViewSessionId?: string
}): Session | undefined {
  const { snapshot, project, panelSessionId, fullViewSessionId } = params
  if (project?.channel === 'local') {
    const localSessions = projectSessions(snapshot, project)
    const hub =
      localSessions.find((s) => s.sessionId === project.hubSessionId) ??
      localSessions.find((s) => s.isHub)
    const threads = localSessions.filter(
      (s) => s.sessionId !== hub?.sessionId && !s.isHub,
    )
    const fullThread = fullViewSessionId
      ? threads.find(
          (s) =>
            s.sessionId === fullViewSessionId && s.sessionId === panelSessionId,
        )
      : undefined
    return fullThread ?? hub
  }
  if (
    project?.channel === 'lark' &&
    fullViewSessionId &&
    fullViewSessionId === panelSessionId
  ) {
    return projectSessions(snapshot, project).find(
      (s) => s.sessionId === fullViewSessionId && s.worktreeId,
    )
  }
  return undefined
}

/** Resolves all Project sessions simultaneously visible in the active view (`[]` outside Projects). */
export function resolveActiveProjectSessionIds(params: {
  snapshot: Snapshot
  project?: Project
  panelOpen: boolean
  panelSessionId?: string
  fullViewSessionId?: string
  inspectorOpen: boolean
}): string[] {
  const {
    snapshot,
    project,
    panelOpen,
    panelSessionId,
    fullViewSessionId,
    inspectorOpen,
  } = params
  if (!project) return []
  if (fullViewSessionId && panelSessionId === fullViewSessionId) {
    return [fullViewSessionId]
  }
  const visible: string[] = []
  if (project.channel === 'local') {
    const hub = projectSessions(snapshot, project).find(
      (s) => s.sessionId === project.hubSessionId || s.isHub,
    )
    const hubId = hub?.sessionId ?? project.hubSessionId
    if (hubId) visible.push(hubId)
  } else if (project.sessionId) {
    visible.push(project.sessionId)
  }
  if (panelOpen && !inspectorOpen && panelSessionId) {
    const candidate = snapshot.sessions[panelSessionId]
    if (
      candidate &&
      candidate.channel === project.channel &&
      sessionProjectId(candidate) === project.id &&
      !visible.includes(candidate.sessionId)
    ) {
      visible.push(candidate.sessionId)
    }
  }
  return visible
}

/** Syncs all visible Project sessions with main so split-view panes never spam alerts while focused. */
function useActiveSessionPresence(
  params: Parameters<typeof resolveActiveProjectSessionIds>[0],
): void {
  const sessionIds = resolveActiveProjectSessionIds(params)
  const key = sessionIds.join('\0')
  useEffect(() => {
    const ids = key ? key.split('\0') : []
    const isFocused = () =>
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      document.hasFocus()
    const sync = () => {
      void vela?.setActiveSessions?.(isFocused() ? ids : [])?.catch(() => {})
    }
    const clear = () => {
      void vela?.setActiveSessions?.([])?.catch(() => {})
    }
    sync()
    window.addEventListener('focus', sync)
    window.addEventListener('blur', clear)
    document.addEventListener('visibilitychange', sync)
    return () => {
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', clear)
      document.removeEventListener('visibilitychange', sync)
      clear()
    }
  }, [key])
}
