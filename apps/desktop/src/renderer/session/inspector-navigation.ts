import { createContext, useState } from 'react'
import type { Panel } from '../panel.ts'

type InspectorTab = 'Overview' | 'Changes'
export const InspectorNavigation = createContext<
  | {
      tab: InspectorTab
      select(tab: InspectorTab): void
      openChanges(sessionId: string): void
    }
  | undefined
>(undefined)

export function useInspectorNavigation(
  projectId: string | undefined,
  setPanel: (panel: Panel) => void,
) {
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [tab, select] = useState<InspectorTab>('Overview')
  const [target, setTarget] = useState<{
    projectId: string
    sessionId: string
  }>()
  const fullViewSessionId =
    target?.projectId === projectId ? target?.sessionId : undefined
  function setProjectFullViewSession(sessionId?: string) {
    setTarget(projectId && sessionId ? { projectId, sessionId } : undefined)
  }
  function openChanges(sessionId: string) {
    if (projectId) {
      setProjectFullViewSession(sessionId)
      setPanel({ open: true, sessionId })
    }
    select('Changes')
    setInspectorOpen(true)
  }
  return {
    inspectorOpen,
    setInspectorOpen,
    fullViewSessionId,
    setFullViewState: setTarget,
    setProjectFullViewSession,
    navigation: { tab, select, openChanges },
  }
}
