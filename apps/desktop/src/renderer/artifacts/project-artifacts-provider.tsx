/**
 * Context provider bridging Vela Project `SessionView` messages to the shared
 * `SessionInspector` `Artifacts` tab without bloating `session-view.tsx` or `project-page.tsx`.
 */

import { type ReactNode, useCallback, useContext, useMemo } from 'react'
import type {
  ComposerAttachment,
  Message,
  Project,
  Session,
} from '../../shared/bridge.ts'
import { formatVelaOpenArtifactsSession } from '../../shared/open-artifacts.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import {
  AssistantImageContext,
  type AssistantImageReader,
} from '../components/assistant-image-context.ts'
import {
  composerDraft,
  requestSessionFocus,
} from '../components/composer-drafts.ts'
import { readyFile } from '../components/draft-files.ts'
import {
  ImageAnnotateContext,
  type ImageAnnotateContextValue,
} from '../components/image-annotate-context.ts'
import {
  TurnChangesContext,
  type TurnChangesContextValue,
} from '../components/turn-changes-context.ts'
import { isSessionRunning } from '../format.ts'
import { ProjectIntelligentUiProvider } from '../intelligent-ui/index.ts'
import { InspectorNavigation } from '../session/inspector-navigation.ts'
import { vela } from '../vela.ts'
import { SessionArtifactsContext } from './artifact-context.tsx'
import { prependActiveOpenArtifactContext } from './open-artifacts-store.ts'
import {
  sendSessionArtifactFeedback,
  useSessionArtifacts,
} from './use-session-artifacts.ts'

function resolveProjectWorkspaceCwd(
  session: Session,
  project?: Project,
): string | undefined {
  return (
    session.workspaceCwd ??
    session.location?.cwd ??
    (project?.channel === 'local' ? project.cwd : undefined)
  )
}

/** Prepends active Open Artifact selection context to a Vela Project user turn message when open. */
export function prependProjectOpenArtifactContext(
  session: Session,
  project: Project | undefined,
  text: string,
): Promise<string> {
  const workspace = resolveProjectWorkspaceCwd(session, project)
  return prependActiveOpenArtifactContext(
    `session:${session.sessionId}`,
    text,
    {
      session: formatVelaOpenArtifactsSession(session.sessionId),
      ...(workspace ? { workspace } : {}),
    },
  )
}

export function ProjectSessionArtifactsProvider({
  session,
  project,
  messages,
  intelligentUiDisabled = false,
  onError,
  children,
}: {
  session: Session
  project?: Project
  messages: readonly Message[]
  intelligentUiDisabled?: boolean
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
  const workspaceCwd = resolveProjectWorkspaceCwd(session, project)

  const handleOpenPanel = useCallback(() => {
    navigation?.openArtifacts(session.sessionId)
  }, [navigation, session.sessionId])

  const handleClosePanel = useCallback(() => {
    navigation?.select('Overview')
  }, [navigation])

  const handleSendFeedback = useCallback(
    (text: string, mode: 'send' | 'draft' = 'send') =>
      sendSessionArtifactFeedback({
        project,
        session,
        text,
        mode,
        onError,
      }),
    [onError, project, session],
  )

  const { contextValue } = useSessionArtifacts({
    scope,
    messages,
    workspaceTarget,
    workspaceCwd,
    sessionId: session.sessionId,
    openArtifactsSessionKey: formatVelaOpenArtifactsSession(session.sessionId),
    openArtifactsTitle: session.task || project?.name || 'Session',
    openArtifactsRunning: isSessionRunning(session),
    panelOpen: navigation?.tab === 'Artifacts',
    onOpenPanel: handleOpenPanel,
    onClosePanel: handleClosePanel,
    onSendFeedback: handleSendFeedback,
  })

  const imageRefreshKey = `${session.updatedAt ?? ''}:${messages.length}`
  const assistantImages = useMemo<AssistantImageReader | null>(
    () =>
      isLocalWorkspace
        ? {
            scopeKey: `session:${session.sessionId}`,
            refreshKey: imageRefreshKey,
            readImage: (path, opts) =>
              typeof vela?.readWorkspaceImage === 'function'
                ? vela.readWorkspaceImage({
                    sessionId: session.sessionId,
                    path,
                    ...(opts?.thumbnail ? { thumbnail: true } : {}),
                  })
                : Promise.resolve(undefined),
          }
        : null,
    [isLocalWorkspace, session.sessionId, imageRefreshKey],
  )

  const handleAttachAnnotatedImage = useCallback(
    (attachment: ComposerAttachment) => {
      composerDraft(`session:${session.sessionId}`).add([readyFile(attachment)])
      requestSessionFocus(session.sessionId)
    },
    [session.sessionId],
  )
  const imageAnnotateValue = useMemo<ImageAnnotateContextValue>(
    () =>
      session.archived
        ? {}
        : { onAttachAnnotatedImage: handleAttachAnnotatedImage },
    [session.archived, handleAttachAnnotatedImage],
  )
  const turnChangesValue = useMemo<TurnChangesContextValue>(
    () => ({
      cwd: workspaceCwd,
      onOpenChanges: navigation
        ? () => navigation.openChanges(session.sessionId)
        : undefined,
    }),
    [workspaceCwd, navigation, session.sessionId],
  )

  return (
    <ProjectIntelligentUiProvider
      session={session}
      project={project}
      disabled={intelligentUiDisabled}
      onError={onError}
    >
      <SessionArtifactsContext.Provider value={contextValue}>
        <TurnChangesContext.Provider value={turnChangesValue}>
          <ImageAnnotateContext.Provider value={imageAnnotateValue}>
            <AssistantImageContext.Provider value={assistantImages}>
              {children}
            </AssistantImageContext.Provider>
          </ImageAnnotateContext.Provider>
        </TurnChangesContext.Provider>
      </SessionArtifactsContext.Provider>
    </ProjectIntelligentUiProvider>
  )
}
