import { useCallback, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import type { MessageTarget } from '../../shared/message-search.ts'
import type { Panel } from '../panel.ts'
import { useInspectorNavigation } from '../session/inspector-navigation.ts'
import { setErrorView } from '../store.ts'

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
  const inspector = useInspectorNavigation(
    view.name === 'project' ? view.projectId : undefined,
    setPanel,
    sessions,
  )
  const { setInspectorOpen } = inspector
  const navigate = useCallback(
    (next: View) => {
      if (next.name === 'history')
        sessionStorage.setItem(historyKey, JSON.stringify(next.target))
      else sessionStorage.removeItem(historyKey)
      setErrorView(
        next.name === 'project' ? `project:${next.projectId}` : next.name,
      )
      setInspectorOpen(false)
      setView(next)
    },
    [setInspectorOpen],
  )
  return { view, navigate, ...inspector }
}
