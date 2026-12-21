import { createContext, useCallback, useEffect, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import {
  getLayoutSnapshot,
  setLayoutInspectorTab,
} from '../frame/layout-store.ts'
import type { Panel } from '../panel.ts'

export type InspectorTab =
  | 'Overview'
  | 'Artifacts'
  | 'Changes'
  | 'Commits'
  | 'Files'
  | 'Branch Tree'
export const InspectorNavigation = createContext<
  | {
      tab: InspectorTab
      select(tab: InspectorTab): void
      openArtifacts(sessionId: string): void
      openChanges(sessionId: string): void
      openTree(sessionId: string): void
    }
  | undefined
>(undefined)

function parseInspectorTab(raw: string | undefined): InspectorTab {
  switch (raw) {
    case 'Changes':
    case 'Commits':
    case 'Files':
    case 'Branch Tree':
      return raw
    default:
      return 'Overview'
  }
}

export function useInspectorNavigation(
  projectId: string | undefined,
  setPanel: (panel: Panel) => void,
  sessions?: Record<string, Session>,
) {
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [target, setTarget] = useState<{
    projectId: string
    sessionId: string
  }>()
  const fullViewSessionId =
    target?.projectId === projectId ? target?.sessionId : undefined
  const hubSessionId = projectId
    ? Object.values(sessions ?? {}).find(
        (s) => s.projectId === projectId && s.isHub,
      )?.sessionId
    : undefined
  const scopeKey = fullViewSessionId ?? hubSessionId ?? projectId
  const [tab, setTab] = useState<InspectorTab>(() =>
    scopeKey
      ? parseInspectorTab(getLayoutSnapshot().inspectorTabByScope[scopeKey])
      : 'Overview',
  )
  const prevScopeRef = useRef(scopeKey)
  const pendingTabScopeRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return
    prevScopeRef.current = scopeKey
    if (!scopeKey) {
      setTab('Overview')
      return
    }
    if (pendingTabScopeRef.current === scopeKey) {
      pendingTabScopeRef.current = undefined
      return
    }
    setTab(parseInspectorTab(getLayoutSnapshot().inspectorTabByScope[scopeKey]))
  }, [scopeKey])

  const select = useCallback(
    (next: InspectorTab) => {
      setTab(next)
      if (scopeKey) setLayoutInspectorTab(scopeKey, next)
    },
    [scopeKey],
  )

  function setProjectFullViewSession(sessionId?: string) {
    setTarget(projectId && sessionId ? { projectId, sessionId } : undefined)
  }
  function openTab(sessionId: string, nextTab: InspectorTab) {
    pendingTabScopeRef.current = sessionId
    setLayoutInspectorTab(sessionId, nextTab)
    if (projectId && !sessions?.[sessionId]?.isHub) {
      setProjectFullViewSession(sessionId)
      setPanel({ open: true, sessionId })
    }
    setTab(nextTab)
    setInspectorOpen(true)
  }
  return {
    inspectorOpen,
    setInspectorOpen,
    fullViewSessionId,
    setFullViewState: setTarget,
    setProjectFullViewSession,
    navigation: {
      tab,
      select,
      openArtifacts: (id: string) => openTab(id, 'Artifacts'),
      openChanges: (id: string) => openTab(id, 'Changes'),
      openTree: (id: string) => openTab(id, 'Branch Tree'),
    },
  }
}
