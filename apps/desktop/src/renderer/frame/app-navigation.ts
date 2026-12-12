import { useCallback, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import type { MessageTarget } from '../../shared/message-search.ts'
import type { Panel } from '../panel.ts'
import { useInspectorNavigation } from '../session/inspector-navigation.ts'
import {
  createSession,
  loadQuickChats,
  reportPageError,
  setErrorView,
} from '../store.ts'

type View =
  | { name: 'home' }
  | { name: 'quick'; workspaceCwd?: string }
  | { name: 'routines' }
  | { name: 'memory' }
  | { name: 'settings' }
  | { name: 'project'; projectId: string }
  | { name: 'history'; target: MessageTarget }

const historyKey = 'vela.search.message'
function initialView(): View {
  const saved = sessionStorage.getItem(historyKey)
  if (saved) {
    try {
      const target = JSON.parse(saved)
      if (
        typeof target?.sessionId === 'string' &&
        typeof target.messageId === 'string' &&
        (target.projectId === null || typeof target.projectId === 'string')
      )
        return { name: 'history', target }
    } catch {
      /* A stale navigation record can be discarded. */
    }
    sessionStorage.removeItem(historyKey)
  }
  return { name: 'home' }
}

export function useAppNavigation(
  setPanel: (panel: Panel) => void,
  sessions?: Record<string, Session>,
) {
  const [view, setView] = useState<View>(initialView)
  const [focusSessionId, setFocusSessionId] = useState<string>()
  const memoryNavigationGuard = useRef<(proceed: () => void) => void>(undefined)
  const inspector = useInspectorNavigation(
    view.name === 'project' ? view.projectId : undefined,
    setPanel,
    sessions,
  )
  const { setInspectorOpen } = inspector
  const navigate = useCallback(
    (next: View) => {
      const proceed = () => {
        if (next.name === 'history')
          sessionStorage.setItem(historyKey, JSON.stringify(next.target))
        else sessionStorage.removeItem(historyKey)
        setErrorView(
          next.name === 'project' ? `project:${next.projectId}` : next.name,
        )
        setInspectorOpen(false)
        setView(next)
      }
      if (next.name !== 'memory' && memoryNavigationGuard.current)
        memoryNavigationGuard.current(proceed)
      else proceed()
    },
    [setInspectorOpen],
  )
  const newWorkspaceSession = useCallback(
    (cwd: string) => {
      void createSession(null, { cwd })
        .then((created) => {
          setFocusSessionId(created.sessionId)
          navigate({ name: 'quick', workspaceCwd: cwd })
          setPanel({ open: true, sessionId: created.sessionId })
          void loadQuickChats()
        })
        .catch((cause) =>
          reportPageError(
            view.name === 'project' ? `project:${view.projectId}` : view.name,
            cause,
          ),
        )
    },
    [navigate, setPanel, view],
  )
  const consumeComposerFocus = useCallback(
    () => setFocusSessionId(undefined),
    [],
  )
  return {
    view,
    navigate,
    memoryNavigationGuard,
    newWorkspaceSession,
    focusSessionId,
    consumeComposerFocus,
    ...inspector,
  }
}
