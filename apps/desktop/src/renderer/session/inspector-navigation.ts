import {
  createContext,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { Session } from '../../shared/bridge.ts'
import {
  getLayoutSnapshot,
  setLayoutInspectorTab,
} from '../frame/layout-store.ts'
import {
  getProjectInspectorOpen,
  setProjectInspectorOpen,
  touchInspectorScope,
} from '../inspector/inspector-state-store.ts'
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
    case 'Artifacts':
    case 'Changes':
    case 'Commits':
    case 'Files':
    case 'Branch Tree':
      return raw
    default:
      return 'Overview'
  }
}

function readScopeInspectorState(scopeKey: string | undefined): {
  open: boolean
  tab: InspectorTab
} {
  if (!scopeKey) return { open: false, tab: 'Overview' }
  return {
    open: getProjectInspectorOpen(scopeKey) ?? false,
    tab: parseInspectorTab(getLayoutSnapshot().inspectorTabByScope[scopeKey]),
  }
}

export function useInspectorNavigation(
  projectId: string | undefined,
  setPanel: (panel: Panel) => void,
  sessions?: Record<string, Session>,
) {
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

  const [initState] = useState(() => readScopeInspectorState(scopeKey))
  const [inspectorOpenState, setInspectorOpenState] = useState<boolean>(
    initState.open,
  )
  const [tabState, setTabState] = useState<InspectorTab>(initState.tab)
  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey)

  const scopeChanged = trackedScopeKey !== scopeKey
  const restored = scopeChanged ? readScopeInspectorState(scopeKey) : null
  const inspectorOpen = restored ? restored.open : inspectorOpenState
  const tab = restored ? restored.tab : tabState
  if (restored) {
    setTrackedScopeKey(scopeKey)
    setInspectorOpenState(restored.open)
    setTabState(restored.tab)
  }

  const scopeKeyRef = useRef(scopeKey)
  scopeKeyRef.current = scopeKey
  const inspectorOpenRef = useRef(inspectorOpen)
  inspectorOpenRef.current = inspectorOpen
  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  const targetRef = useRef(target)
  targetRef.current = target

  useEffect(() => {
    if (scopeKey) touchInspectorScope(scopeKey)
  }, [scopeKey])

  const setInspectorOpen = useCallback((next: SetStateAction<boolean>) => {
    const resolved =
      typeof next === 'function' ? next(inspectorOpenRef.current) : next
    inspectorOpenRef.current = resolved
    const activeScope = scopeKeyRef.current
    if (activeScope) {
      setProjectInspectorOpen(activeScope, resolved)
    }
    setInspectorOpenState(resolved)
  }, [])

  const closeProjectInspector = useCallback(
    (
      targetProjectId: string,
      targetHubId?: string,
      openingSessionId?: string,
    ) => {
      if (!targetProjectId) return
      if (
        openingSessionId &&
        targetRef.current?.projectId === targetProjectId &&
        targetRef.current.sessionId === openingSessionId
      ) {
        return
      }
      const resolvedHubId =
        targetHubId ??
        Object.values(sessionsRef.current ?? {}).find(
          (s) => s.projectId === targetProjectId && s.isHub,
        )?.sessionId
      const primaryKey = resolvedHubId ?? targetProjectId
      const keys = resolvedHubId
        ? [resolvedHubId, targetProjectId]
        : [targetProjectId]
      for (const key of keys) {
        if (key === primaryKey || getProjectInspectorOpen(key) !== undefined) {
          setProjectInspectorOpen(key, false)
        }
      }
      if (scopeKeyRef.current && keys.includes(scopeKeyRef.current)) {
        inspectorOpenRef.current = false
        setInspectorOpenState(false)
      }
    },
    [],
  )

  const select = useCallback(
    (next: InspectorTab) => {
      setTabState(next)
      if (scopeKey) setLayoutInspectorTab(scopeKey, next)
    },
    [scopeKey],
  )

  function setProjectFullViewSession(sessionId?: string) {
    setTarget(projectId && sessionId ? { projectId, sessionId } : undefined)
  }
  function openTab(sessionId: string, nextTab: InspectorTab) {
    setLayoutInspectorTab(sessionId, nextTab)
    setProjectInspectorOpen(sessionId, true)
    if (projectId && !sessions?.[sessionId]?.isHub) {
      setProjectFullViewSession(sessionId)
      setPanel({ open: true, sessionId })
    } else if (scopeKey && scopeKey !== sessionId) {
      setLayoutInspectorTab(scopeKey, nextTab)
      setProjectInspectorOpen(scopeKey, true)
    }
    setTabState(nextTab)
    inspectorOpenRef.current = true
    setInspectorOpenState(true)
  }
  return {
    inspectorOpen,
    setInspectorOpen,
    closeProjectInspector,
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
