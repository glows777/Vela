/**
 * Context provider bridging Vela Project `SessionView` messages to the shared
 * `SessionInspector` `Artifacts` tab without bloating `session-view.tsx` or `project-page.tsx`.
 */

import { type ReactNode, useCallback, useContext, useMemo } from 'react'
import type { Message, Project, Session } from '../../shared/bridge.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import {
  composerDraft,
  requestSessionFocus,
} from '../components/composer-drafts.ts'
import { InspectorNavigation } from '../session/inspector-navigation.ts'
import { sendInSession } from '../store.ts'
import {
  type ArtifactFeedbackOutcome,
  SessionArtifactsContext,
} from './artifact-context.tsx'
import { useSessionArtifacts } from './use-session-artifacts.ts'

export function ProjectSessionArtifactsProvider({
  session,
  project,
  messages,
  onError,
  children,
}: {
  session: Session
  project?: Project
  messages: readonly Message[]
  onError?: (message: string) => void
  children: ReactNode
}) {
  const navigation = useContext(InspectorNavigation)
  const scope = `session:${session.sessionId}`
  const envName =
    session.location?.environment ??
    (project?.channel === 'local'
      ? project.location?.environment
      : undefined) ??
    'local'
  const isLocalWorkspace = session.channel === 'local' && envName === 'local'

  const workspaceTarget = useMemo<WorkspaceInspectorTarget | undefined>(
    () =>
      isLocalWorkspace
        ? { kind: 'session', sessionId: session.sessionId }
        : undefined,
    [isLocalWorkspace, session.sessionId],
  )
  const workspaceCwd =
    session.workspaceCwd ??
    session.location?.cwd ??
    (project?.channel === 'local' ? project.cwd : undefined)

  const handleOpenPanel = useCallback(() => {
    navigation?.openArtifacts(session.sessionId)
  }, [navigation, session.sessionId])

  const handleClosePanel = useCallback(() => {
    navigation?.select('Overview')
  }, [navigation])

  const handleSendFeedback = useCallback(
    async (
      text: string,
      mode: 'send' | 'draft' = 'send',
    ): Promise<ArtifactFeedbackOutcome> => {
      if (mode === 'send' && !session.archived) {
        const sent = await sendInSession(
          project,
          session,
          text,
          onError ?? (() => {}),
        )
        if (sent) return 'sent'
      }
      const draft = composerDraft(`session:${session.sessionId}`)
      const existing = draft.text
      draft.write(existing ? `${existing}\n\n${text}` : text)
      requestSessionFocus(session.sessionId)
      return 'drafted'
    },
    [onError, project, session],
  )

  const { contextValue } = useSessionArtifacts({
    scope,
    messages,
    workspaceTarget,
    workspaceCwd,
    panelOpen: navigation?.tab === 'Artifacts',
    onOpenPanel: handleOpenPanel,
    onClosePanel: handleClosePanel,
    onSendFeedback: handleSendFeedback,
  })

  return (
    <SessionArtifactsContext.Provider value={contextValue}>
      {children}
    </SessionArtifactsContext.Provider>
  )
}
