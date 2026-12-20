import { createContext, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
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

export function useInspectorNavigation(
  projectId: string | undefined,
  setPanel: (panel: Panel) => void,
  sessions?: Record<string, Session>,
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
  function openTab(sessionId: string, tab: InspectorTab) {
    if (projectId && !sessions?.[sessionId]?.isHub) {
      setProjectFullViewSession(sessionId)
      setPanel({ open: true, sessionId })
    }
    select(tab)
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
