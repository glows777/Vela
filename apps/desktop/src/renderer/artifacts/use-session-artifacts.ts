/**
 * Shared React hook unifying session artifact discovery, selection, scope cleanup,
 * and chat feedback delivery for both Herdr terminals and Vela Project sessions.
 */

import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  OpenArtifactsArtifactCard,
  OpenArtifactsNativeBinding,
  OpenArtifactsViewResult,
} from '../../shared/open-artifacts.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import { vela } from '../vela.ts'
import type {
  ArtifactFeedbackOutcome,
  SessionArtifactsContextValue,
} from './artifact-context.tsx'
import {
  discoverSessionArtifacts,
  matchInlineCodeArtifact,
} from './artifact-discovery.ts'
import {
  setSelectedArtifactForScope,
  useSelectedArtifactForScope,
} from './artifact-selection-store.ts'
import type { SessionArtifactItem } from './artifact-types.ts'
import {
  resolveOpenArtifactsHostId,
  useOpenArtifactsSession,
} from './open-artifacts-store.ts'

export type UseSessionArtifactsOptions = {
  scope: string
  messages: readonly Message[]
  workspaceTarget?: WorkspaceInspectorTarget
  workspaceCwd?: string
  isLocalWorkspace?: boolean
  sessionId?: string
  openArtifactsSessionKey?: string
  openArtifactsNativeBinding?: OpenArtifactsNativeBinding
  openArtifactsTitle?: string
  openArtifactsRunning?: boolean
  /**
   * When false, the session reads matching Open Artifacts cards read-only
   * without attaching a live session/broker to the daemon (used for finished
   * Herdr terminals so exited chats never register as `live: true` or intercept
   * wakes/opens for a resumed standalone terminal). Defaults to `true`.
   */
  attachOpenArtifacts?: boolean
  panelOpen: boolean
  onOpenPanel: (artifactId?: string) => void
  onClosePanel: () => void
  onSendFeedback: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
  /**
   * When true (default), unmounting or switching `scope` revokes all artifact
   * tokens and pop-outs owned by this session scope. Secondary consumers such as
   * `SessionInspector` pass `false` so closing the inspector never revokes a
   * scope still owned by the open `SessionView`.
   */
  ownsScopeLifecycle?: boolean
}

export type SessionArtifactsState = {
  artifacts: readonly SessionArtifactItem[]
  count: number
  activeArtifactId: string | null
  selectArtifact: (artifactId: string) => void
  contextValue: SessionArtifactsContextValue
}

export function useBuildSessionArtifactsContext({
  scope,
  artifacts,
  activeArtifactId,
  workspaceTarget,
  workspaceCwd,
  isLocalWorkspace,
  panelOpen,
  openArtifact,
  onClosePanel,
  onSendFeedback,
  includeNonInlineMermaidCards = false,
}: {
  scope: string
  artifacts: readonly SessionArtifactItem[]
  activeArtifactId: string | null
  workspaceTarget?: WorkspaceInspectorTarget
  workspaceCwd?: string
  isLocalWorkspace?: boolean
  panelOpen: boolean
  openArtifact: (artifactId: string) => void
  onClosePanel: () => void
  onSendFeedback: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
  includeNonInlineMermaidCards?: boolean
}): {
  selectArtifact: (artifactId: string) => void
  contextValue: SessionArtifactsContextValue
} {
  const selectArtifact = useCallback(
    (artifactId: string) => {
      setSelectedArtifactForScope(scope, artifactId)
    },
    [scope],
  )

  const findInlineArtifact = useCallback(
    (opts: { messageId?: string; language: string; source: string }) =>
      matchInlineCodeArtifact(artifacts, opts),
    [artifacts],
  )

  const workspaceArtifactsForMessage = useCallback(
    (messageId: string, mergedMessageIds?: readonly string[]) => {
      const idSet = mergedMessageIds?.length
        ? new Set([messageId, ...mergedMessageIds])
        : null
      return artifacts.filter(
        (item) =>
          !item.inlineBlockCard &&
          (includeNonInlineMermaidCards
            ? !(item.source.kind === 'inline' && item.kind === 'mermaid')
            : item.kind !== 'mermaid') &&
          (idSet ? idSet.has(item.messageId) : item.messageId === messageId),
      )
    },
    [artifacts, includeNonInlineMermaidCards],
  )

  const contextValue = useMemo<SessionArtifactsContextValue>(
    () => ({
      scope,
      workspaceTarget,
      workspaceCwd,
      isLocalWorkspace,
      artifacts,
      activeArtifactId,
      panelOpen,
      findInlineArtifact,
      workspaceArtifactsForMessage,
      openArtifact,
      selectArtifact,
      closeArtifacts: onClosePanel,
      sendFeedbackToChat: onSendFeedback,
    }),
    [
      scope,
      workspaceTarget,
      workspaceCwd,
      isLocalWorkspace,
      artifacts,
      activeArtifactId,
      panelOpen,
      findInlineArtifact,
      workspaceArtifactsForMessage,
      openArtifact,
      selectArtifact,
      onClosePanel,
      onSendFeedback,
    ],
  )

  return { selectArtifact, contextValue }
}

export function useSessionArtifacts({
  scope,
  messages,
  workspaceTarget,
  workspaceCwd,
  isLocalWorkspace,
  sessionId,
  openArtifactsSessionKey,
  openArtifactsNativeBinding,
  openArtifactsTitle,
  openArtifactsRunning = false,
  attachOpenArtifacts = true,
  panelOpen,
  onOpenPanel,
  onClosePanel,
  onSendFeedback,
  ownsScopeLifecycle = true,
}: UseSessionArtifactsOptions): SessionArtifactsState {
  const openArtifact = useCallback(
    (artifactId: string) => {
      setSelectedArtifactForScope(scope, artifactId)
      onOpenPanel(artifactId)
    },
    [scope, onOpenPanel],
  )

  const openArtifactsRef = useRef<readonly OpenArtifactsArtifactCard[]>([])

  const handleHostOpen = useCallback(
    (request: OpenArtifactsViewResult) => {
      const resolvedId = resolveOpenArtifactsHostId(
        request.url,
        openArtifactsRef.current,
      )
      if (resolvedId) {
        openArtifact(resolvedId)
      } else {
        onOpenPanel()
      }
    },
    [openArtifact, onOpenPanel],
  )

  const openArtifacts = useOpenArtifactsSession({
    oaSessionKey: openArtifactsSessionKey,
    nativeBinding: openArtifactsNativeBinding,
    workspaceCwd,
    title: openArtifactsTitle,
    running: openArtifactsRunning,
    attachLifecycle: Boolean(openArtifactsSessionKey && attachOpenArtifacts),
    onHostOpen:
      openArtifactsSessionKey && attachOpenArtifacts
        ? handleHostOpen
        : undefined,
  })
  openArtifactsRef.current = openArtifacts

  const artifacts = useMemo(
    () =>
      discoverSessionArtifacts(messages, {
        workspaceTarget,
        workspaceCwd,
        sessionId,
        openArtifacts,
        openArtifactsSessionKey,
        openArtifactsNativeBinding,
      }),
    [
      messages,
      workspaceTarget,
      workspaceCwd,
      sessionId,
      openArtifacts,
      openArtifactsSessionKey,
      openArtifactsNativeBinding,
    ],
  )

  const storedActiveId = useSelectedArtifactForScope(scope)

  const activeArtifactId = useMemo(() => {
    if (
      storedActiveId &&
      artifacts.some((item) => item.id === storedActiveId)
    ) {
      return storedActiveId
    }
    return artifacts.at(-1)?.id ?? null
  }, [artifacts, storedActiveId])

  useEffect(() => {
    if (!ownsScopeLifecycle) return
    return () => {
      const revokeScope = vela?.artifacts?.revokeScope
      if (typeof revokeScope === 'function') {
        void revokeScope(scope).catch(() => {})
      }
    }
  }, [scope, ownsScopeLifecycle])

  const { selectArtifact, contextValue } = useBuildSessionArtifactsContext({
    scope,
    artifacts,
    activeArtifactId,
    workspaceTarget,
    workspaceCwd,
    isLocalWorkspace,
    panelOpen,
    openArtifact,
    onClosePanel,
    onSendFeedback,
  })

  return {
    artifacts,
    count: artifacts.length,
    activeArtifactId,
    selectArtifact,
    contextValue,
  }
}
