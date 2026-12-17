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
import type {
  Project,
  Session,
  WorkspacePreference,
} from '../../shared/bridge.ts'
import { hasComposerDraft } from '../components/composer-drafts.ts'
import {
  fileName,
  isSessionRunning,
  projectSessions,
  sessionProjectId,
  visibleSession,
} from '../format.ts'
import type { Panel } from '../panel.ts'
import { RAIL_OVERLAY_BREAKPOINT } from '../session/panel-width.ts'
import type { Snapshot } from '../store-state.ts'

export const QUICK_CHATS_HISTORY_KEY = '__quick__'

export type WorkspaceGroup = {
  cwd: string
  name: string
  pinned: boolean
  sessions: Session[]
}

export function normalizeWorkspacePath(path: string): string {
  const trimmed = path.trim()
  if (trimmed === '/') return '/'
  const stripped = trimmed.replace(/[/\\]+$/, '')
  return stripped || (trimmed.startsWith('/') ? '/' : '')
}

export function workspaceDisplayName(
  cwd: string,
  workspacePreferences?: Record<string, WorkspacePreference>,
): string {
  const normalized = normalizeWorkspacePath(cwd)
  const custom = normalized
    ? workspacePreferences?.[normalized]?.name?.trim()
    : ''
  if (custom) return custom
  if (!normalized || normalized === '/') return '/'
  return fileName(normalized) || normalized
}

export function isQuickChatNavCurrent(
  current: string,
  activeWorkspaceCwd?: string,
  activeSessionId?: string,
): boolean {
  return (
    current === 'quick' &&
    !activeWorkspaceCwd?.trim() &&
    !activeSessionId?.trim()
  )
}

export function resolveActiveStandaloneSession(params: {
  workspaceCwd?: string
  workspaces: readonly WorkspaceGroup[]
  quickChats: readonly Session[]
  panelSessionId?: string
}): Session | undefined {
  const { workspaceCwd, workspaces, quickChats, panelSessionId } = params
  const normalized = workspaceCwd
    ? normalizeWorkspacePath(workspaceCwd)
    : undefined
  const list = normalized
    ? (workspaces.find((ws) => normalizeWorkspacePath(ws.cwd) === normalized)
        ?.sessions ?? [])
    : quickChats
  if (panelSessionId) return list.find((s) => s.sessionId === panelSessionId)
  const draftKey = normalized ? `quick:ws:${normalized}` : 'quick:empty'
  return hasComposerDraft(draftKey) ? undefined : list[0]
}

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
  viewName: string
  project?: Project
  activeStandalone?: Session
  panelOpen: boolean
  panelSessionId?: string
  fullViewSessionId?: string
  inspectorOpen: boolean
}): Session | undefined {
  const {
    snapshot,
    viewName,
    project,
    activeStandalone,
    panelOpen,
    panelSessionId,
    fullViewSessionId,
    inspectorOpen,
  } = params
  const stoppable = (session?: Session) =>
    session && isSessionRunning(session) && session.runId ? session : undefined
  if (viewName === 'quick') return stoppable(activeStandalone)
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
      document.activeElement?.closest?.('aside[aria-label="Threads"]'),
    )
    return inDrawer ? runningDrawer : runningHub
  }
  return runningDrawer ?? runningHub
}

export function standaloneWorkspaceFor(
  session: Session,
  homeDir: string | undefined,
  pinnedWorkspaces: readonly string[],
): { workspaceCwd?: string; preserveNoWorkspace: boolean } {
  const rawCwd = (session.workspaceCwd ?? session.location?.cwd)?.trim()
  if (!rawCwd) return { preserveNoWorkspace: true }
  const norm = normalizeWorkspacePath(rawCwd)
  const normHome = homeDir ? normalizeWorkspacePath(homeDir) : ''
  const pinned = pinnedWorkspaces.some(
    (item) => normalizeWorkspacePath(item) === norm,
  )
  if (!pinned && normHome && norm === normHome) {
    return { preserveNoWorkspace: true }
  }
  return { workspaceCwd: rawCwd, preserveNoWorkspace: false }
}

/** Resolves the session inspected in Quick Chat or a Local Project (Full View thread or Main hub). */
export function resolveInspectableSession(params: {
  snapshot: Snapshot
  viewName: string
  workspaceCwd?: string
  workspaces: readonly WorkspaceGroup[]
  quickChats: readonly Session[]
  project?: Project
  panelSessionId?: string
  fullViewSessionId?: string
}): Session | undefined {
  const {
    snapshot,
    viewName,
    workspaceCwd,
    workspaces,
    quickChats,
    project,
    panelSessionId,
    fullViewSessionId,
  } = params
  if (viewName === 'quick') {
    const list = workspaceCwd
      ? (workspaces.find(
          (ws) =>
            normalizeWorkspacePath(ws.cwd) ===
            normalizeWorkspacePath(workspaceCwd),
        )?.sessions ?? [])
      : quickChats
    return (
      (panelSessionId
        ? list.find((s) => s.sessionId === panelSessionId)
        : undefined) ?? list[0]
    )
  }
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

export function findPinnedHomeWorkspace(
  pinnedWorkspaces: readonly string[] = [],
  homeDir?: string,
): string | undefined {
  if (!homeDir) return undefined
  const normHome = normalizeWorkspacePath(homeDir)
  if (!normHome) return undefined
  return pinnedWorkspaces.find(
    (item) => normalizeWorkspacePath(item) === normHome,
  )
}

export function resolveStandaloneTargetCwd(
  workspaceCwd: string | undefined,
  pinnedWorkspaces: readonly string[] = [],
  homeDir?: string,
  preserveNoWorkspace = false,
): string | undefined {
  if (workspaceCwd !== undefined) return workspaceCwd
  return preserveNoWorkspace
    ? undefined
    : findPinnedHomeWorkspace(pinnedWorkspaces, homeDir)
}

const pendingArchiveIds = new Set<string>()

/** Tracks standalone archive RPCs initiated by this window so the active canvas stays put until confirmed. */
export function markSessionArchivePending(
  sessionId: string,
  pending: boolean,
): void {
  if (pending) pendingArchiveIds.add(sessionId)
  else pendingArchiveIds.delete(sessionId)
}

export function isSessionArchivePending(sessionId: string): boolean {
  return pendingArchiveIds.has(sessionId)
}

/** Whether a session is a non-archived standalone local chat eligible for single-session archive. */
export function canArchiveStandaloneSession(
  session?: Session,
): session is Session {
  return Boolean(
    session &&
      session.channel === 'local' &&
      sessionProjectId(session) === null &&
      !session.isHub &&
      !session.archived,
  )
}

/**
 * Groups standalone sessions by added local folder or remote execution directory.
 * Home-directory and unlocated direct chats appear under `quickChats`.
 */
export function groupStandaloneSessions(
  sessions: Record<string, Session> | readonly Session[],
  pinnedWorkspaces: readonly string[] = [],
  homeDir?: string,
  workspacePreferences?: Record<string, WorkspacePreference>,
  activeId?: string,
): { workspaces: WorkspaceGroup[]; quickChats: Session[] } {
  const sessionList = Array.isArray(sessions)
    ? sessions
    : Object.values(sessions)
  const normHome = homeDir ? normalizeWorkspacePath(homeDir) : ''
  const pinnedMap = new Map<string, WorkspaceGroup>()
  const discoveredMap = new Map<string, WorkspaceGroup>()

  for (const rawCwd of pinnedWorkspaces) {
    const key = normalizeWorkspacePath(rawCwd)
    if (!key || pinnedMap.has(key)) continue
    pinnedMap.set(key, {
      cwd: rawCwd.trim(),
      name: workspaceDisplayName(rawCwd, workspacePreferences),
      pinned: true,
      sessions: [],
    })
  }

  const quickChats: Session[] = []
  for (const session of sessionList) {
    if (
      session.archived === true ||
      session.channel !== 'local' ||
      sessionProjectId(session) !== null
    ) {
      continue
    }
    if (!visibleSession(session, activeId)) continue
    const rawCwd = (session.workspaceCwd ?? session.location?.cwd)?.trim()
    const key = rawCwd ? normalizeWorkspacePath(rawCwd) : ''
    if (key && pinnedMap.has(key)) {
      pinnedMap.get(key)?.sessions.push(session)
      continue
    }
    if (rawCwd && key && key !== normHome) {
      if (session.location?.environment === 'local') continue
      let group = discoveredMap.get(key)
      if (!group) {
        group = {
          cwd: rawCwd,
          name: workspaceDisplayName(rawCwd, workspacePreferences),
          pinned: false,
          sessions: [],
        }
        discoveredMap.set(key, group)
      }
      group.sessions.push(session)
      continue
    }
    quickChats.push(session)
  }

  const byNewest = (a: Session, b: Session) =>
    b.updatedAt.localeCompare(a.updatedAt)

  for (const group of pinnedMap.values()) group.sessions.sort(byNewest)
  const discovered = [...discoveredMap.values()]
  for (const group of discovered) group.sessions.sort(byNewest)
  discovered.sort((a, b) =>
    (b.sessions[0]?.updatedAt ?? '').localeCompare(
      a.sessions[0]?.updatedAt ?? '',
    ),
  )
  quickChats.sort(byNewest)

  return {
    workspaces: [...pinnedMap.values(), ...discovered],
    quickChats,
  }
}

export function useWorkspaceGroups(snapshot: Snapshot, selectedId?: string) {
  const pinnedWorkspaces = useMemo(
    () => snapshot.settings?.pinnedWorkspaces ?? [],
    [snapshot.settings?.pinnedWorkspaces],
  )
  const workspacePreferences = useMemo(
    () => snapshot.settings?.workspacePreferences ?? {},
    [snapshot.settings?.workspacePreferences],
  )
  const homeDir = snapshot.settings?.homeDir
  const pinnedHomeCwd = useMemo(
    () => findPinnedHomeWorkspace(pinnedWorkspaces, homeDir),
    [pinnedWorkspaces, homeDir],
  )
  const groups = useMemo(
    () =>
      groupStandaloneSessions(
        snapshot.sessions,
        pinnedWorkspaces,
        homeDir,
        workspacePreferences,
        selectedId,
      ),
    [
      snapshot.sessions,
      pinnedWorkspaces,
      homeDir,
      workspacePreferences,
      selectedId,
    ],
  )
  return {
    ...groups,
    pinnedWorkspaces,
    workspacePreferences,
    homeDir,
    pinnedHomeCwd,
  }
}
