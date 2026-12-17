import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { Session } from '../../shared/bridge.ts'
import {
  prunePersistedDrafts,
  requestSessionFocus,
} from '../components/composer-drafts.ts'
import { sessionProjectId } from '../format.ts'
import type { Panel } from '../panel.ts'
import { useInspectorNavigation } from '../session/inspector-navigation.ts'
import {
  createSession,
  deleteSession,
  loadProject,
  loadQuickChats,
  onNavigateSession,
  pinWorkspace,
  refresh,
  reportPageError,
  savePreferences,
  setErrorView,
  setSessionArchived,
} from '../store.ts'
import type { Snapshot } from '../store-state.ts'
import { showUndo } from '../ui/undo-bar.tsx'
import {
  loadLastView,
  type PersistedViewState,
  saveLastView,
} from './ui-persistence.ts'
import {
  createViewHistory,
  type HistoryEntry,
  pushViewHistory,
  replaceViewHistory,
  sameView,
  stepViewHistory,
  type View,
} from './view-history.ts'
import {
  canArchiveStandaloneSession,
  findPinnedHomeWorkspace,
  markSessionArchivePending,
  normalizeWorkspacePath,
  resolveStandaloneTargetCwd,
} from './workspace-groups.ts'

export type { View } from './view-history.ts'

const errorViewFor = (view: View): string =>
  view.name === 'project' ? `project:${view.projectId}` : view.name

export function pageHeadingFor(
  view: View,
  sessions: Record<string, Session>,
  activeStandaloneSession?: Session,
): { title?: string; subtitle?: string } {
  if (view.name === 'quick') {
    const quickTitle = !view.workspaceCwd
      ? activeStandaloneSession?.task?.trim() || undefined
      : undefined
    return {
      title: quickTitle ?? 'Quick chat',
      subtitle: quickTitle ? 'Quick chat' : undefined,
    }
  }
  if (view.name === 'routines') return { title: 'Routines' }
  if (view.name === 'memory') return { title: 'Memory' }
  if (view.name === 'settings') return { title: 'Settings' }
  if (view.name === 'history') {
    return {
      title:
        sessions[view.target.sessionId]?.task ||
        view.target.sessionTitle ||
        'Message',
    }
  }
  return {}
}

/** Handles host-initiated session navigation requests once the snapshot finishes loading. */
export function usePendingSessionNavigation(
  snapshot: Snapshot,
  openSession: (projectId: string | null, sessionId: string) => void,
) {
  const [pendingId, setPendingId] = useState<string>()
  const refreshRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    return onNavigateSession((sessionId) => {
      refreshRef.current = undefined
      setPendingId(sessionId)
    })
  }, [])

  useEffect(() => {
    if (!pendingId || !snapshot.ready) return
    const target = snapshot.sessions[pendingId]
    if (target) {
      refreshRef.current = undefined
      setPendingId(undefined)
      openSession(sessionProjectId(target), target.sessionId)
      return
    }
    if (refreshRef.current === pendingId) {
      setPendingId(undefined)
      return
    }
    refreshRef.current = pendingId
    void refresh()
  }, [pendingId, snapshot.ready, snapshot.sessions, openSession])
}

/** Unpins a sidebar workspace with undo support, navigating off it when active. */
export function unpinSidebarWorkspace(params: {
  cwd: string
  pinnedWorkspaces: readonly string[]
  homeDir?: string
  view: View
  navigate: (next: View) => void
  setPanel: Dispatch<SetStateAction<Panel>>
}) {
  const { cwd, pinnedWorkspaces, homeDir, view, navigate, setPanel } = params
  const target = normalizeWorkspacePath(cwd)
  const next = pinnedWorkspaces.filter(
    (item) => normalizeWorkspacePath(item) !== target,
  )
  const leaving =
    view.name === 'quick' &&
    view.workspaceCwd &&
    normalizeWorkspacePath(view.workspaceCwd) === target
  const errorTarget = leaving ? 'quick' : errorViewFor(view)
  if (leaving) {
    const fallbackCwd = findPinnedHomeWorkspace(next, homeDir)
    navigate({
      name: 'quick',
      ...(fallbackCwd ? { workspaceCwd: fallbackCwd } : {}),
    })
    setPanel((cur) => ({ open: cur.open }))
    void loadQuickChats()
  }
  void savePreferences({ pinnedWorkspaces: next })
    .then(() => {
      showUndo({
        message: 'Removed workspace from sidebar.',
        onUndo: async () => {
          await pinWorkspace(cwd)
        },
      })
    })
    .catch((cause) => reportPageError(errorTarget, cause))
}

/** Returns true when a caller handled and surfaced the failure inline. */
export type SessionActionErrorHandler = (cause: unknown) => boolean

function leaveSessionView(
  sessionId: string,
  getActiveView: () => View,
  navigate: (next: View) => void,
  setPanel: Dispatch<SetStateAction<Panel>>,
) {
  const active = getActiveView()
  if (active.name === 'history' && active.target.sessionId === sessionId) {
    navigate({ name: 'home' })
  }
  setPanel((cur) => (cur.sessionId === sessionId ? { open: cur.open } : cur))
}

/** Deletes a session and leaves a history view or clears the active panel once confirmed. */
async function removeSidebarSession(params: {
  sessionId: string
  getActiveView: () => View
  navigate: (next: View) => void
  setPanel: Dispatch<SetStateAction<Panel>>
  onError?: SessionActionErrorHandler
}): Promise<boolean> {
  const { sessionId, getActiveView, navigate, setPanel, onError } = params
  const errorTarget = errorViewFor(getActiveView())
  try {
    const deleted = await deleteSession(
      sessionId,
      onError
        ? (message) => {
            if (message && !onError(message)) {
              reportPageError(errorTarget, message)
            }
          }
        : undefined,
    )
    if (!deleted) return false
    leaveSessionView(sessionId, getActiveView, navigate, setPanel)
    return true
  } catch (cause) {
    if (!onError?.(cause)) reportPageError(errorTarget, cause)
    return false
  }
}

/** Archives a standalone session, leaving its view only after RPC confirmation so rollbacks stay put. */
async function archiveSidebarSession(params: {
  session: Session
  getActiveView: () => View
  navigate: (next: View) => void
  setPanel: Dispatch<SetStateAction<Panel>>
  onError?: SessionActionErrorHandler
}): Promise<boolean> {
  const { session, getActiveView, navigate, setPanel, onError } = params
  if (!canArchiveStandaloneSession(session)) return false
  const errorTarget = errorViewFor(getActiveView())
  markSessionArchivePending(session.sessionId, true)
  try {
    const updated = await setSessionArchived(session.sessionId, true)
    if (updated?.archived !== true) return false
    leaveSessionView(session.sessionId, getActiveView, navigate, setPanel)
    return true
  } catch (cause) {
    if (!onError?.(cause)) reportPageError(errorTarget, cause)
    return false
  } finally {
    markSessionArchivePending(session.sessionId, false)
  }
}

/** Stable delete and archive handlers bound to the frame's current view and panel. */
export function useSidebarSessionActions(
  view: View,
  navigate: (next: View) => void,
  setPanel: Dispatch<SetStateAction<Panel>>,
) {
  const currentView = useRef(view)
  currentView.current = view
  const removeSession = useCallback(
    (sessionId: string, onError?: SessionActionErrorHandler) =>
      removeSidebarSession({
        sessionId,
        getActiveView: () => currentView.current,
        navigate,
        setPanel,
        onError,
      }),
    [navigate, setPanel],
  )
  const archiveSession = useCallback(
    (session: Session, onError?: SessionActionErrorHandler) =>
      archiveSidebarSession({
        session,
        getActiveView: () => currentView.current,
        navigate,
        setPanel,
        onError,
      }),
    [navigate, setPanel],
  )
  return { removeSession, archiveSession }
}

const historyKey = 'vela.search.message'

function readSessionHistoryView(): View | undefined {
  if (typeof sessionStorage === 'undefined') return undefined
  try {
    const saved = sessionStorage.getItem(historyKey)
    if (!saved) return undefined
    const target = JSON.parse(saved)
    if (
      typeof target?.sessionId === 'string' &&
      typeof target.messageId === 'string' &&
      (target.projectId === null || typeof target.projectId === 'string')
    ) {
      return { name: 'history', target }
    }
    sessionStorage.removeItem(historyKey)
  } catch {
    try {
      sessionStorage.removeItem(historyKey)
    } catch {
      // Ignore storage cleanup errors in restricted contexts.
    }
  }
  return undefined
}

export type InitialNavigation = {
  view: View
  panel: Panel
  restored?: PersistedViewState
}

/** Explicit update-restart snapshots and message-search reloads take precedence over saved last view. */
export function resolveInitialNavigation(resume?: {
  view: View
  panel?: Panel
}): InitialNavigation {
  if (resume) {
    return { view: resume.view, panel: resume.panel ?? { open: true } }
  }
  const searchView = readSessionHistoryView()
  if (searchView) return { view: searchView, panel: { open: true } }
  const saved = loadLastView()
  if (saved) {
    return {
      view: saved.view,
      panel: saved.panelSessionId
        ? { open: true, sessionId: saved.panelSessionId }
        : { open: true },
      restored: saved,
    }
  }
  return { view: { name: 'home' }, panel: { open: true } }
}

type NavigateOptions = {
  recordHistory?: boolean
  replaceHistory?: boolean
  panelSessionId?: string
}

function isHistoryEntryValid(entry: HistoryEntry, snapshot: Snapshot): boolean {
  if (entry.view.name === 'project') {
    const { projectId } = entry.view
    return snapshot.projects.some((item) => item.id === projectId)
  }
  if (entry.view.name === 'quick' && entry.panelSessionId) {
    const session = snapshot.sessions[entry.panelSessionId]
    return Boolean(session && !session.archived)
  }
  return true
}

function hasWorkspace(snapshot: Snapshot, cwd: string): boolean {
  const norm = normalizeWorkspacePath(cwd)
  if (!norm) return false
  if (
    (snapshot.settings?.pinnedWorkspaces ?? []).some(
      (item) => normalizeWorkspacePath(item) === norm,
    )
  ) {
    return true
  }
  return Object.values(snapshot.sessions).some((session) => {
    if (session.archived) return false
    const raw = (session.workspaceCwd ?? session.location?.cwd)?.trim()
    return raw ? normalizeWorkspacePath(raw) === norm : false
  })
}

export function useAppNavigation(
  panel: Panel,
  setPanel: Dispatch<SetStateAction<Panel>>,
  snapshot: Snapshot,
  initial: InitialNavigation,
  ready: boolean,
) {
  const { sessions, settings } = snapshot
  const [view, setView] = useState<View>(initial.view)
  const [focusSessionId, setFocusSessionId] = useState<string>()
  const [emptyQuickFocusSeq, setEmptyQuickFocusSeq] = useState(0)
  const destination = useRef(view)
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const restoredRef = useRef<PersistedViewState | undefined>(initial.restored)
  const prunedRef = useRef(false)
  const creatingRef = useRef(false)
  const jumpingRef = useRef(false)
  const historyRef = useRef(
    createViewHistory({
      view: initial.view,
      panelSessionId: initial.panel.sessionId,
    }),
  )
  const memoryNavigationGuard = useRef<(proceed: () => void) => void>(undefined)
  const inspector = useInspectorNavigation(
    view.name === 'project' ? view.projectId : undefined,
    setPanel,
    sessions,
  )
  const { setInspectorOpen, setFullViewState } = inspector

  const navigate = useCallback(
    (next: View, onProceed?: () => void, options?: NavigateOptions) => {
      const proceed = () => {
        if (typeof sessionStorage !== 'undefined') {
          try {
            if (next.name === 'history')
              sessionStorage.setItem(historyKey, JSON.stringify(next.target))
            else sessionStorage.removeItem(historyKey)
          } catch {
            // Ignore sessionStorage errors in restricted contexts.
          }
        }
        restoredRef.current = undefined
        setErrorView(errorViewFor(next))
        setInspectorOpen(false)
        destination.current = next
        setView(next)
        if (options?.recordHistory !== false) {
          const entry: HistoryEntry = {
            view: next,
            ...(options?.panelSessionId
              ? { panelSessionId: options.panelSessionId }
              : {}),
          }
          historyRef.current = options?.replaceHistory
            ? replaceViewHistory(historyRef.current, entry)
            : pushViewHistory(historyRef.current, entry)
        }
        onProceed?.()
      }
      if (next.name !== 'memory' && memoryNavigationGuard.current)
        memoryNavigationGuard.current(proceed)
      else proceed()
    },
    [setInspectorOpen],
  )

  // Keep the active history entry synchronized when QuickChatPage auto-picks or ThreadsDrawer switches threads.
  useEffect(() => {
    if (jumpingRef.current) {
      jumpingRef.current = false
      return
    }
    if (view.name !== 'quick' && view.name !== 'project') return
    const current = historyRef.current.entries[historyRef.current.index]
    if (!current || !sameView(current.view, view)) return
    if (current.panelSessionId === panel.sessionId) return
    const nextEntry: HistoryEntry = {
      view,
      ...(panel.sessionId ? { panelSessionId: panel.sessionId } : {}),
    }
    historyRef.current = !current.panelSessionId
      ? replaceViewHistory(historyRef.current, nextEntry)
      : pushViewHistory(historyRef.current, nextEntry)
  }, [view, panel.sessionId])

  // Validate a restored last-view once the first snapshot loads and hydrate project/quick lists.
  useEffect(() => {
    if (!snapshot.ready) return
    const saved = restoredRef.current
    if (!saved) return
    restoredRef.current = undefined
    const fallbackHome = () => {
      jumpingRef.current = true
      const home: View = { name: 'home' }
      historyRef.current = createViewHistory({ view: home })
      setErrorView(errorViewFor(home))
      setInspectorOpen(false)
      setFullViewState(undefined)
      destination.current = home
      setView(home)
      setPanel({ open: true })
      saveLastView(home, undefined, snapshot.settings?.folder)
    }
    if (
      saved.folder &&
      snapshot.settings?.folder &&
      saved.folder !== snapshot.settings.folder
    ) {
      fallbackHome()
      return
    }
    if (saved.view.name === 'project') {
      const { projectId } = saved.view
      if (!snapshot.projects.some((item) => item.id === projectId)) {
        fallbackHome()
        return
      }
      if (saved.panelSessionId && !snapshot.sessions[saved.panelSessionId]) {
        setPanel({ open: true })
      }
      void loadProject(projectId)
      return
    }
    if (saved.view.name === 'quick') {
      if (saved.panelSessionId) {
        const target = snapshot.sessions[saved.panelSessionId]
        if (!target || target.archived) {
          fallbackHome()
          return
        }
      } else if (
        saved.view.workspaceCwd &&
        !hasWorkspace(snapshot, saved.view.workspaceCwd)
      ) {
        fallbackHome()
        return
      }
      void loadQuickChats()
    }
  }, [snapshot, setInspectorOpen, setFullViewState, setPanel])

  useEffect(() => {
    if (!ready || !snapshot.ready || restoredRef.current) return
    saveLastView(view, panel.sessionId, snapshot.settings?.folder)
  }, [ready, snapshot.ready, snapshot.settings?.folder, view, panel.sessionId])

  useEffect(() => {
    if (
      prunedRef.current ||
      !snapshot.ready ||
      !snapshot.connections.local?.connected
    ) {
      return
    }
    prunedRef.current = true
    prunePersistedDrafts(
      new Set(Object.keys(snapshot.sessions)),
      new Set(snapshot.projects.map((item) => item.id)),
    )
  }, [
    snapshot.ready,
    snapshot.connections.local?.connected,
    snapshot.sessions,
    snapshot.projects,
  ])

  const stepHistory = useCallback(
    (delta: -1 | 1): boolean => {
      const snap = snapshotRef.current
      const stepped = stepViewHistory(historyRef.current, delta, (entry) =>
        isHistoryEntryValid(entry, snap),
      )
      if (!stepped) return false
      const { history: nextHistory, entry } = stepped
      navigate(
        entry.view,
        () => {
          jumpingRef.current = true
          historyRef.current = nextHistory
          setFullViewState(undefined)
          const validSessionId =
            entry.panelSessionId && snap.sessions[entry.panelSessionId]
              ? entry.panelSessionId
              : undefined
          setPanel(
            validSessionId
              ? { open: true, sessionId: validSessionId }
              : { open: true },
          )
          if (entry.view.name === 'project') {
            void loadProject(entry.view.projectId)
          } else if (entry.view.name === 'quick') {
            void loadQuickChats()
          }
        },
        { recordHistory: false },
      )
      return true
    },
    [navigate, setFullViewState, setPanel],
  )

  const goBack = useCallback(() => stepHistory(-1), [stepHistory])
  const goForward = useCallback(() => stepHistory(1), [stepHistory])

  const quickView = useCallback(
    (cwd?: string, preserveNoWorkspace = false): View => {
      const workspaceCwd = resolveStandaloneTargetCwd(
        cwd,
        settings?.pinnedWorkspaces,
        settings?.homeDir,
        preserveNoWorkspace,
      )
      return workspaceCwd ? { name: 'quick', workspaceCwd } : { name: 'quick' }
    },
    [settings?.pinnedWorkspaces, settings?.homeDir],
  )

  const openQuickChat = useCallback(
    (sessionId?: string, cwd?: string, preserveNoWorkspace = false) => {
      navigate(
        quickView(cwd, preserveNoWorkspace),
        () => {
          setPanel((cur) =>
            sessionId ? { open: true, sessionId } : { open: cur.open },
          )
          void loadQuickChats()
        },
        sessionId ? { panelSessionId: sessionId } : undefined,
      )
    },
    [navigate, quickView, setPanel],
  )

  const createStandaloneSession = useCallback(
    (cwd: string | undefined, preserveNoWorkspace: boolean) => {
      if (creatingRef.current) return
      const next = quickView(cwd, preserveNoWorkspace)
      navigate(next, () => {
        creatingRef.current = true
        void createSession(null, cwd ? { cwd } : undefined)
          .then((created) => {
            if (!sameView(destination.current, next)) return
            setFocusSessionId(created.sessionId)
            setPanel({ open: true, sessionId: created.sessionId })
            historyRef.current = replaceViewHistory(historyRef.current, {
              view: next,
              panelSessionId: created.sessionId,
            })
            void loadQuickChats()
          })
          .catch((cause) => reportPageError('quick', cause))
          .finally(() => {
            creatingRef.current = false
          })
      })
    },
    [navigate, quickView, setPanel],
  )

  const newWorkspaceSession = useCallback(
    (cwd: string) => createStandaloneSession(cwd, false),
    [createStandaloneSession],
  )

  const newQuickSession = useCallback(
    (hasExisting: boolean) => {
      if (!hasExisting) {
        navigate({ name: 'quick' }, () => {
          setPanel((cur) => ({ open: cur.open }))
          setEmptyQuickFocusSeq((value) => value + 1)
          void loadQuickChats()
        })
        return
      }
      createStandaloneSession(undefined, true)
    },
    [createStandaloneSession, navigate, setPanel],
  )

  const newProjectThread = useCallback(
    (projectId: string, onOpened: (sessionId: string) => void) => {
      if (creatingRef.current) return
      creatingRef.current = true
      void createSession(projectId)
        .then((created) => {
          const dest = destination.current
          if (dest.name !== 'project' || dest.projectId !== projectId) return
          setInspectorOpen(false)
          setFullViewState(undefined)
          requestSessionFocus(created.sessionId)
          onOpened(created.sessionId)
        })
        .catch((cause) => reportPageError(`project:${projectId}`, cause))
        .finally(() => {
          creatingRef.current = false
        })
    },
    [setInspectorOpen, setFullViewState],
  )

  const consumeComposerFocus = useCallback(
    () => setFocusSessionId(undefined),
    [],
  )

  return {
    view,
    navigate,
    goBack,
    goForward,
    memoryNavigationGuard,
    openQuickChat,
    newWorkspaceSession,
    newQuickSession,
    newProjectThread,
    focusSessionId,
    emptyQuickFocusSeq,
    consumeComposerFocus,
    ...inspector,
  }
}
