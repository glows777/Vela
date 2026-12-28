/**
 * Session-scoped React Context linking in-chat Markdown figures and Claude-style
 * standalone Artifact cards to the right-side `<ArtifactsPanel />` stage.
 */

import { createContext, useContext } from 'react'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import type { SessionArtifactItem } from './artifact-types.ts'

export type ArtifactFeedbackOutcome = 'sent' | 'drafted'

export type SessionArtifactsContextValue = {
  scope: string
  workspaceTarget?: WorkspaceInspectorTarget
  workspaceCwd?: string
  isLocalWorkspace?: boolean
  artifacts: readonly SessionArtifactItem[]
  activeArtifactId: string | null
  panelOpen: boolean
  findInlineArtifact: (opts: {
    messageId?: string
    language: string
    source: string
  }) => SessionArtifactItem | undefined
  workspaceArtifactsForMessage: (
    messageId: string,
    mergedMessageIds?: readonly string[],
  ) => readonly SessionArtifactItem[]
  openArtifact: (artifactId: string) => void
  selectArtifact: (artifactId: string) => void
  closeArtifacts: () => void
  sendFeedbackToChat: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
}

export const SessionArtifactsContext = createContext<
  SessionArtifactsContextValue | undefined
>(undefined)

export function useSessionArtifactsContext():
  | SessionArtifactsContextValue
  | undefined {
  return useContext(SessionArtifactsContext)
}
