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
  createTranslator,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import {
  prunePersistedDrafts,
  requestSessionFocus,
} from '../components/composer-drafts.ts'
import { sessionProjectId } from '../format.ts'
import { getHerdrSnapshot } from '../herdr/herdr-store.ts'
import { getLocaleState } from '../i18n.tsx'
import type { Panel } from '../panel.ts'
import { getProjectsStoreSnapshot } from '../projects/projects-store.ts'
import { useInspectorNavigation } from '../session/inspector-navigation.ts'
import {
  createSession,
  loadProject,
  onNavigateSession,
  refresh,
  reportPageError,
  setErrorView,
} from '../store.ts'
import type { Snapshot } from '../store-state.ts'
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

export type { View } from './view-history.ts'

export const errorViewFor = (view: View): string =>
  view.name === 'project'
    ? `project:${view.projectId}`
    : view.name === 'project-v2'
      ? `project-v2:${view.slug}`
      : view.name === 'agent'
        ? `agent:${view.address}`
        : view.name === 'archived-agent'
          ? `archived:${view.archiveId}`
          : view.name

export function pageHeadingFor(
  view: View,
  sessions: Record<string, Session>,
  locale: SupportedLocale = getLocaleState().locale,
): { title?: string } {
  const t = createTranslator(locale)
  if (view.name === 'routines') return { title: t('nav.page.routines') }
  if (view.name === 'memory') return { title: t('nav.page.memory') }
  if (view.name === 'settings') return { title: t('nav.page.settings') }
  if (view.name === 'agent') return { title: view.address }
  if (view.name === 'archived-agent') {
    return { title: t('herdr.archive.shelfTitle') }
  }
  if (view.name === 'history') {
    return {
      title:
        sessions[view.target.sessionId]?.task ||
        view.target.sessionTitle ||
        t('nav.page.message'),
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
  if (entry.view.name === 'project-v2') {
    const { slug } = entry.view
    return getProjectsStoreSnapshot().projects.some(
      (item) => item.slug === slug,
    )
  }
  if (entry.view.name === 'agent') {
    const { address } = entry.view
    const herdr = getHerdrSnapshot()
    return (
      herdr.connection === 'connected' &&
      herdr.terminals.some((terminal) => terminal.address === address)
    )
  }
  if (entry.view.name === 'archived-agent') {
    const { archiveId } = entry.view
    return (
      getHerdrSnapshot().archivedChats?.some((chat) => chat.id === archiveId) ??
      false
    )
  }
  return true
}

export function useAppNavigation(
  panel: Panel,
  setPanel: Dispatch<SetStateAction<Panel>>,
  snapshot: Snapshot,
  initial: InitialNavigation,
  ready: boolean,
) {
  const { sessions } = snapshot
  const [view, setView] = useState<View>(initial.view)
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
  const { setInspectorOpen, closeProjectInspector, setFullViewState } =
    inspector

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
    [],
  )

  // Keep the active history entry synchronized when ThreadsDrawer switches threads.
  useEffect(() => {
    if (jumpingRef.current) {
      jumpingRef.current = false
      return
    }
    if (view.name !== 'project') return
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

  // Validate a restored last-view once the first snapshot loads and hydrate the project.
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
            const { projectId } = entry.view
            if (validSessionId) {
              const targetProject = snap.projects.find(
                (item) => item.id === projectId,
              )
              const hubId =
                targetProject?.channel === 'local'
                  ? targetProject.hubSessionId
                  : targetProject?.sessionId
              if (
                validSessionId !== hubId &&
                snap.sessions[validSessionId]?.isHub !== true
              ) {
                closeProjectInspector(projectId, hubId)
              }
            }
            void loadProject(projectId)
          }
        },
        { recordHistory: false },
      )
      return true
    },
    [navigate, closeProjectInspector, setFullViewState, setPanel],
  )

  const goBack = useCallback(() => stepHistory(-1), [stepHistory])
  const goForward = useCallback(() => stepHistory(1), [stepHistory])

  const newProjectThread = useCallback(
    (projectId: string, onOpened: (sessionId: string) => void) => {
      if (creatingRef.current) return
      creatingRef.current = true
      void createSession(projectId)
        .then((created) => {
          const dest = destination.current
          if (dest.name !== 'project' || dest.projectId !== projectId) return
          closeProjectInspector(projectId)
          setFullViewState(undefined)
          requestSessionFocus(created.sessionId)
          onOpened(created.sessionId)
        })
        .catch((cause) => reportPageError(`project:${projectId}`, cause))
        .finally(() => {
          creatingRef.current = false
        })
    },
    [closeProjectInspector, setFullViewState],
  )

  return {
    view,
    navigate,
    goBack,
    goForward,
    memoryNavigationGuard,
    newProjectThread,
    ...inspector,
  }
}
