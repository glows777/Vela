import { useCallback, useEffect, useRef, useState } from 'react'
import {
  createTranslator,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import { type DesktopSnapshot, setErrorView } from '../desktop-store.ts'
import { findCachedArchivedChat } from '../herdr/herdr-archived-cache.ts'
import { getHerdrSnapshot } from '../herdr/herdr-store.ts'
import { getLocaleState } from '../i18n.tsx'
import {
  getProjectsStoreSnapshot,
  projectRecordKey,
} from '../projects/projects-store.ts'
import { getRemoteHostsStoreSnapshot } from '../projects/remote-hosts-store.ts'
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
  stepViewHistory,
  type View,
} from './view-history.ts'

export type { View } from './view-history.ts'

export const errorViewFor = (view: View): string =>
  view.name === 'project'
    ? `project:${view.slug}`
    : view.name === 'agent'
      ? `agent:${view.address}`
      : view.name === 'archived-agent'
        ? `archived:${view.archiveId}`
        : view.name === 'remote-screen'
          ? `remote-screen:${view.hostId}`
          : view.name

export function pageHeadingFor(
  view: View,
  locale: SupportedLocale = getLocaleState().locale,
): { title?: string } {
  const t = createTranslator(locale)
  if (view.name === 'usage') return { title: t('nav.page.usage') }
  if (view.name === 'routines') return { title: t('nav.page.routines') }
  if (view.name === 'memory') return { title: t('nav.page.memory') }
  if (view.name === 'settings') return { title: t('nav.page.settings') }
  if (view.name === 'agent') return { title: view.address }
  if (view.name === 'archived-agent') {
    return { title: t('herdr.archive.shelfTitle') }
  }
  if (view.name === 'remote-screen') {
    return { title: t('nav.page.remoteScreen') }
  }
  return {}
}

export type InitialNavigation = {
  view: View
  restored?: PersistedViewState
}

/** Explicit update-restart snapshots take precedence over saved last view. */
export function resolveInitialNavigation(resume?: {
  view: View
}): InitialNavigation {
  if (resume) return { view: resume.view }
  const saved = loadLastView()
  if (saved) return { view: saved.view, restored: saved }
  return { view: { name: 'home' } }
}

type NavigateOptions = {
  recordHistory?: boolean
  replaceHistory?: boolean
}

function isHistoryEntryValid(entry: HistoryEntry): boolean {
  if (entry.view.name === 'project') {
    const { slug } = entry.view
    return getProjectsStoreSnapshot().projects.some(
      (item) => projectRecordKey(item) === slug,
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
    return Boolean(findCachedArchivedChat(archiveId, getHerdrSnapshot()))
  }
  if (entry.view.name === 'remote-screen') {
    const { hostId } = entry.view
    return getRemoteHostsStoreSnapshot().hosts.some(
      (host) => host.id === hostId,
    )
  }
  return true
}

export function useAppNavigation(
  snapshot: DesktopSnapshot,
  initial: InitialNavigation,
) {
  const [view, setView] = useState<View>(initial.view)
  const restoredRef = useRef<PersistedViewState | undefined>(initial.restored)
  const historyRef = useRef(createViewHistory({ view: initial.view }))
  const memoryNavigationGuard = useRef<(proceed: () => void) => void>(undefined)

  const navigate = useCallback(
    (next: View, onProceed?: () => void, options?: NavigateOptions) => {
      const proceed = () => {
        restoredRef.current = undefined
        setErrorView(errorViewFor(next))
        setView(next)
        if (options?.recordHistory !== false) {
          const entry: HistoryEntry = { view: next }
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

  // Validate a restored last-view against the active VELA_DIR once settings load.
  useEffect(() => {
    if (!snapshot.ready) return
    const saved = restoredRef.current
    if (!saved) return
    restoredRef.current = undefined
    if (
      saved.folder &&
      snapshot.settings?.folder &&
      saved.folder !== snapshot.settings.folder
    ) {
      const home: View = { name: 'home' }
      historyRef.current = createViewHistory({ view: home })
      setErrorView(errorViewFor(home))
      setView(home)
      saveLastView(home, snapshot.settings.folder)
    }
  }, [snapshot.ready, snapshot.settings?.folder])

  useEffect(() => {
    if (!snapshot.ready || restoredRef.current) return
    saveLastView(view, snapshot.settings?.folder)
  }, [snapshot.ready, snapshot.settings?.folder, view])

  const stepHistory = useCallback(
    (delta: -1 | 1): boolean => {
      const stepped = stepViewHistory(historyRef.current, delta, (entry) =>
        isHistoryEntryValid(entry),
      )
      if (!stepped) return false
      const { history: nextHistory, entry } = stepped
      navigate(
        entry.view,
        () => {
          historyRef.current = nextHistory
        },
        { recordHistory: false },
      )
      return true
    },
    [navigate],
  )

  const goBack = useCallback(() => stepHistory(-1), [stepHistory])
  const goForward = useCallback(() => stepHistory(1), [stepHistory])

  return {
    view,
    navigate,
    goBack,
    goForward,
    memoryNavigationGuard,
  }
}
