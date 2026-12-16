import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useRef,
  useState,
} from 'react'
import type { MessageTarget } from '../../shared/message-search.ts'
import type { Panel } from '../panel.ts'
import { useInspectorNavigation } from '../session/inspector-navigation.ts'
import {
  createSession,
  loadQuickChats,
  reportPageError,
  setErrorView,
} from '../store.ts'
import type { Snapshot } from '../store-state.ts'
import { resolveStandaloneTargetCwd } from './workspace-groups.ts'

export type View =
  | { name: 'home' }
  | { name: 'quick'; workspaceCwd?: string }
  | { name: 'routines' }
  | { name: 'memory' }
  | { name: 'settings' }
  | { name: 'project'; projectId: string }
  | { name: 'history'; target: MessageTarget }

export const errorViewFor = (view: View): string =>
  view.name === 'project' ? `project:${view.projectId}` : view.name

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
  setPanel: Dispatch<SetStateAction<Panel>>,
  { sessions, settings }: Snapshot,
  resume?: View,
) {
  const [view, setView] = useState<View>(resume ?? initialView)
  const [focusSessionId, setFocusSessionId] = useState<string>()
  const destination = useRef(view)
  const memoryNavigationGuard = useRef<(proceed: () => void) => void>(undefined)
  const inspector = useInspectorNavigation(
    view.name === 'project' ? view.projectId : undefined,
    setPanel,
    sessions,
  )
  const { setInspectorOpen } = inspector
  const navigate = useCallback(
    (next: View, onProceed?: () => void) => {
      const proceed = () => {
        if (next.name === 'history')
          sessionStorage.setItem(historyKey, JSON.stringify(next.target))
        else sessionStorage.removeItem(historyKey)
        setErrorView(errorViewFor(next))
        setInspectorOpen(false)
        destination.current = next
        setView(next)
        onProceed?.()
      }
      if (next.name !== 'memory' && memoryNavigationGuard.current)
        memoryNavigationGuard.current(proceed)
      else proceed()
    },
    [setInspectorOpen],
  )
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
      navigate(quickView(cwd, preserveNoWorkspace), () => {
        setPanel((cur) =>
          sessionId ? { open: true, sessionId } : { open: cur.open },
        )
        void loadQuickChats()
      })
    },
    [navigate, quickView, setPanel],
  )
  const newWorkspaceSession = useCallback(
    (cwd: string) => {
      const next = quickView(cwd)
      navigate(next, () => {
        void createSession(null, { cwd })
          .then((created) => {
            if (destination.current !== next) return
            setFocusSessionId(created.sessionId)
            setPanel({ open: true, sessionId: created.sessionId })
            void loadQuickChats()
          })
          .catch((cause) => reportPageError('quick', cause))
      })
    },
    [navigate, quickView, setPanel],
  )
  const consumeComposerFocus = useCallback(
    () => setFocusSessionId(undefined),
    [],
  )
  return {
    view,
    navigate,
    memoryNavigationGuard,
    openQuickChat,
    newWorkspaceSession,
    focusSessionId,
    consumeComposerFocus,
    ...inspector,
  }
}
