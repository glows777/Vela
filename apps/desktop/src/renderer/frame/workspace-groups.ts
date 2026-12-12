import { useMemo } from 'react'
import type {
  Project,
  Session,
  WorkspacePreference,
} from '../../shared/bridge.ts'
import {
  fileName,
  projectSessions,
  sessionProjectId,
  visibleSession,
} from '../format.ts'
import type { Snapshot } from '../store-state.ts'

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
): boolean {
  return current === 'quick' && !activeWorkspaceCwd?.trim()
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
    if (session.channel !== 'local' || sessionProjectId(session) !== null) {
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
