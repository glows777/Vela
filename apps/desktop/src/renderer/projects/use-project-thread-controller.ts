/**
 * Unified controller hook for Desktop Projects v3 thread views, shared across
 * `ThreadDrilldown` (`variant="drawer"`) and `ThreadFullscreenDialog` (`variant="fullscreen"`).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { useHerdrTranscript } from '../conversation-chrome/use-transcript.ts'
import { errorMessage } from '../errors.ts'
import {
  createProjectMessageFeedbackSender,
  useProjectMessageArtifacts,
} from './project-artifacts-hook.ts'
import type { ProjectConversationViewMode } from './project-message-controls.tsx'
import { buildFallbackThreadTerminal } from './project-message-helpers.ts'
import { resolveQuotedRootMessage } from './project-messages-helpers.ts'
import {
  EMPTY_MESSAGE_FEED,
  EMPTY_SUBSCRIPTIONS,
  loadProjectMessages,
  loadProjectSubscriptions,
  projectMessageFeedKey,
  useProjectMessagesSelector,
} from './project-messages-store.ts'
import {
  INACTIVE_TERMINAL_STUB,
  isProjectStreamWorking,
} from './project-turn-status-bar.tsx'
import {
  reopenProjectThread,
  resolveProjectThread,
  togglePinProjectThread,
  wakeProjectThread,
} from './projects-actions.ts'
import {
  getProjectsBridge,
  setThreadTodoSummary,
  splitProjectKey,
} from './projects-store.ts'
import { useProjectMessageInteractions } from './use-project-message-interactions.tsx'

type ProjectThreadVariant = 'drawer' | 'fullscreen'

/** Determines whether opening a Project thread should auto-invoke `wakeThread`. */
export function shouldAutoWakeProjectThread({
  thread,
  terminal,
  sleeping,
}: {
  thread: Pick<ProjectThreadRef, 'id' | 'status' | 'worktreeCleanedAt'> | null
  terminal?: Pick<HerdrTerminal, 'state'>
  sleeping?: boolean
}): boolean {
  if (!thread || (thread.status === 'done' && thread.worktreeCleanedAt)) {
    return false
  }
  return Boolean(sleeping || !terminal || terminal.state !== 'live')
}

function runThreadAutoWake(opts: {
  projectSlug: string
  threadId: string
  isCurrent: () => boolean
  setWaking: (waking: boolean) => void
  setError: (error: string | null) => void
}): void {
  opts.setWaking(true)
  opts.setError(null)
  void wakeProjectThread(opts.projectSlug, opts.threadId)
    .catch((cause) => {
      if (opts.isCurrent()) opts.setError(errorMessage(cause))
    })
    .finally(() => {
      if (opts.isCurrent()) opts.setWaking(false)
    })
}

export type ProjectThreadControllerOptions = {
  variant: ProjectThreadVariant
  projectSlug: ProjectKey
  isRemoteProject?: boolean
  isRemoteOffline?: boolean
  thread: ProjectThreadRef | null
  wakeThread?: ProjectThreadRef | null
  terminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  sleeping?: boolean
  isMac?: boolean
  active?: boolean
  viewMode: ProjectConversationViewMode
  onViewModeChange: (next: ProjectConversationViewMode) => void
  artifactScope: string
  attachOpenArtifacts: boolean
  ownsArtifactScope?: boolean
  artifactPanelOpen?: boolean
  extraArtifacts?: readonly SessionArtifactItem[]
  onOpenMessagesArtifact: (artifactId: string) => void
  onCloseArtifactPanel: () => void
  onResolvedSuccess?: () => void
}

export function useProjectThreadController(
  opts: ProjectThreadControllerOptions,
) {
  const { variant, projectSlug, thread, terminal, viewMode } = opts
  const isRemoteOffline = opts.isRemoteOffline ?? false
  const active = opts.active ?? true
  const parsed = splitProjectKey(projectSlug)
  const isRemote = Boolean(opts.isRemoteProject || parsed.isRemote)

  const [trackedThreadId, setTrackedThreadId] = useState(thread?.id ?? null)
  const [waking, setWaking] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [awaitingReopenTerminal, setAwaitingReopenTerminal] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [readMessages, setReadMessages] = useState<Message[]>([])
  const [readError, setReadError] = useState<string | null>(null)
  const [loadingRead, setLoadingRead] = useState(false)
  const [readSeq, setReadSeq] = useState(0)

  if (variant === 'drawer' && trackedThreadId !== (thread?.id ?? null)) {
    setTrackedThreadId(thread?.id ?? null)
    setActionError(null)
    setReadMessages([])
    setReadError(null)
  }

  const attemptedWakeKeyRef = useRef<string | null>(null)
  const currentKeyRef = useRef<string | null>(null)
  const resolvedLocallyRef = useRef(false)
  const mountedRef = useRef(true)
  const containerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const threadId = thread?.id ?? ''
  const threadFeedKey = projectMessageFeedKey(projectSlug, threadId)
  const channelFeedKey = projectMessageFeedKey(projectSlug, 'channel')
  const msgSlice = useProjectMessagesSelector((snap) => ({
    feed: threadId
      ? (snap.feedsByKey[threadFeedKey] ?? EMPTY_MESSAGE_FEED)
      : EMPTY_MESSAGE_FEED,
    turnStatus: threadId ? (snap.turnStatusByKey[threadFeedKey] ?? null) : null,
    queue: threadId ? (snap.queueByKey[threadFeedKey] ?? null) : null,
    channelMessages:
      snap.feedsByKey[channelFeedKey]?.messages ?? EMPTY_MESSAGE_FEED.messages,
    subscriptions: snap.subscriptionsByKey[projectSlug] ?? EMPTY_SUBSCRIPTIONS,
  }))

  useEffect(() => {
    if (!active || isRemoteOffline || !threadId) return
    void loadProjectMessages(projectSlug, threadId)
    if (!msgSlice.subscriptions.loaded && !msgSlice.subscriptions.loading) {
      void loadProjectSubscriptions(projectSlug)
    }
  }, [
    active,
    isRemoteOffline,
    projectSlug,
    threadId,
    msgSlice.subscriptions.loaded,
    msgSlice.subscriptions.loading,
  ])

  const subscriptions = useMemo(
    () =>
      threadId
        ? msgSlice.subscriptions.items.filter((s) => s.threadId === threadId)
        : [],
    [msgSlice.subscriptions.items, threadId],
  )
  const quotedRoot = useMemo(
    () =>
      thread
        ? resolveQuotedRootMessage(
            thread,
            msgSlice.feed.messages,
            msgSlice.channelMessages,
            msgSlice.feed.hasMore,
          )
        : null,
    [
      thread,
      msgSlice.feed.messages,
      msgSlice.feed.hasMore,
      msgSlice.channelMessages,
    ],
  )
  const loadEarlierMessages = useCallback(() => {
    const first = msgSlice.feed.messages[0]
    if (threadId && first && !msgSlice.feed.loadingEarlier) {
      void loadProjectMessages(projectSlug, threadId, {
        beforeMessageId: first.id,
      })
    }
  }, [
    threadId,
    msgSlice.feed.messages,
    msgSlice.feed.loadingEarlier,
    projectSlug,
  ])

  const effectiveTerminal = useMemo(
    () =>
      terminal ??
      (thread ? buildFallbackThreadTerminal(thread) : INACTIVE_TERMINAL_STUB),
    [terminal, thread],
  )
  const isLiveTerminal = terminal?.state === 'live'
  const liveTranscriptEnabled =
    active &&
    !isRemoteOffline &&
    isLiveTerminal &&
    (variant === 'drawer' || viewMode === 'messages')
  const liveTranscript = useHerdrTranscript(
    effectiveTerminal,
    liveTranscriptEnabled,
  )

  useEffect(() => {
    if (variant === 'drawer' && isLiveTerminal) setActionError(null)
  }, [variant, isLiveTerminal])
  useEffect(() => {
    if (terminal) setAwaitingReopenTerminal(false)
  }, [terminal])

  const liveWake = opts.wakeThread !== undefined ? opts.wakeThread : thread
  const wakeId = liveWake?.id ?? null
  const wakeStatus = liveWake?.status ?? null
  const wakeCleanedAt = liveWake?.worktreeCleanedAt
  const terminalState = terminal?.state
  useEffect(() => {
    if (!wakeId || !wakeStatus) {
      attemptedWakeKeyRef.current = null
      currentKeyRef.current = null
      resolvedLocallyRef.current = false
      return
    }
    const attemptKey = `${projectSlug}:${wakeId}`
    if (currentKeyRef.current !== attemptKey) {
      currentKeyRef.current = attemptKey
      resolvedLocallyRef.current = false
      if (variant === 'fullscreen') {
        setWaking(false)
        setReopening(false)
        setAwaitingReopenTerminal(false)
        setActionError(null)
      }
    }
    if (isRemoteOffline) {
      setWaking(false)
      return
    }
    if (
      resolvedLocallyRef.current ||
      attemptedWakeKeyRef.current === attemptKey
    ) {
      return
    }
    attemptedWakeKeyRef.current = attemptKey
    const needsWake = shouldAutoWakeProjectThread({
      thread: {
        id: wakeId,
        status: wakeStatus,
        ...(wakeCleanedAt !== undefined
          ? { worktreeCleanedAt: wakeCleanedAt }
          : {}),
      },
      terminal: terminalState ? { state: terminalState } : undefined,
      sleeping: opts.sleeping,
    })
    if (!needsWake) {
      setWaking(false)
      if (variant === 'fullscreen') setActionError(null)
      return
    }
    if (variant === 'drawer' && !getProjectsBridge()) return
    runThreadAutoWake({
      projectSlug,
      threadId: wakeId,
      isCurrent: () =>
        mountedRef.current && currentKeyRef.current === attemptKey,
      setWaking,
      setError: setActionError,
    })
  }, [
    variant,
    projectSlug,
    isRemoteOffline,
    wakeId,
    wakeStatus,
    wakeCleanedAt,
    terminalState,
    opts.sleeping,
  ])

  const threadUpdatedAt = thread?.updatedAt ?? -1
  useEffect(() => {
    void readSeq
    if (variant !== 'drawer' || !threadId || isRemoteOffline) {
      setLoadingRead(false)
      return
    }
    const bridge = getProjectsBridge()
    if (!bridge || threadUpdatedAt < 0) return
    let cancelled = false
    setLoadingRead(true)
    setReadError(null)
    void bridge
      .read({
        projectSlug: parsed.projectSlug,
        ...(parsed.hostId ? { hostId: parsed.hostId } : {}),
        threadId,
        limit: 80,
      })
      .then((view) => {
        if (cancelled) return
        setReadMessages(view.messages ?? [])
        setReadError(null)
        if (view.todo !== undefined) {
          setThreadTodoSummary(parsed.key, threadId, view.todo)
        }
      })
      .catch((cause) => {
        if (!cancelled) setReadError(errorMessage(cause))
      })
      .finally(() => {
        if (!cancelled) setLoadingRead(false)
      })
    return () => {
      cancelled = true
    }
  }, [
    variant,
    isRemoteOffline,
    parsed.hostId,
    parsed.key,
    parsed.projectSlug,
    threadId,
    threadUpdatedAt,
    readSeq,
  ])

  const focusComposer = useCallback(() => {
    containerRef.current
      ?.querySelector<HTMLTextAreaElement>('[data-project-msg-input]')
      ?.focus()
  }, [])

  const interactions = useProjectMessageInteractions({
    projectKey: projectSlug,
    target: threadId,
    messages: msgSlice.feed.messages,
    turnStatus: msgSlice.turnStatus,
    queue: msgSlice.queue,
    terminal,
    draftKey: thread ? `${projectSlug}:${thread.id}` : '',
    disabled: !active || isRemoteOffline || reopening || !thread,
    isMac: opts.isMac,
    onFocusComposer: focusComposer,
  })

  const sendThreadFeedback = useMemo(
    () =>
      createProjectMessageFeedbackSender({
        projectKey: projectSlug,
        target: threadId,
        disabled: isRemoteOffline || reopening || !thread,
      }),
    [projectSlug, threadId, isRemoteOffline, reopening, thread],
  )

  const boundTranscript = liveTranscriptEnabled ? liveTranscript.state : null
  const messagesArtifacts = useProjectMessageArtifacts({
    scope: opts.artifactScope,
    projectKey: projectSlug,
    isRemote,
    messages: msgSlice.feed.messages,
    terminal,
    herdrTerminals: opts.herdrSnapshot?.terminals,
    worktreePath: thread?.worktreePath,
    transcript: boundTranscript,
    workspaceCwd:
      terminal?.cwd ?? thread?.worktreePath ?? thread?.cwd ?? undefined,
    title: thread?.title,
    attachOpenArtifacts: opts.attachOpenArtifacts,
    ownsScopeLifecycle: opts.ownsArtifactScope ?? false,
    extraArtifacts: opts.extraArtifacts,
    panelOpen: opts.artifactPanelOpen ?? false,
    onOpenArtifact: opts.onOpenMessagesArtifact,
    onClosePanel: opts.onCloseArtifactPanel,
    onSendFeedback: sendThreadFeedback,
  })

  const refreshSession = useCallback(() => {
    if (isLiveTerminal) void liveTranscript.refresh()
    else setReadSeq((n) => n + 1)
  }, [isLiveTerminal, liveTranscript])

  const handlePin = useCallback(async () => {
    if (!thread || isRemoteOffline) return
    setActionError(null)
    try {
      await togglePinProjectThread(projectSlug, thread)
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }, [isRemoteOffline, projectSlug, thread])

  const onResolvedSuccess = opts.onResolvedSuccess
  const handleResolve = useCallback(async () => {
    if (!thread || isRemoteOffline) return
    const opKey = `${projectSlug}:${thread.id}`
    resolvedLocallyRef.current = true
    setActionError(null)
    try {
      await resolveProjectThread(projectSlug, thread.id)
      if (mountedRef.current && currentKeyRef.current === opKey) {
        onResolvedSuccess?.()
      }
    } catch (cause) {
      if (
        variant === 'drawer' ||
        (mountedRef.current && currentKeyRef.current === opKey)
      ) {
        resolvedLocallyRef.current = false
        setActionError(errorMessage(cause))
      }
    }
  }, [isRemoteOffline, onResolvedSuccess, projectSlug, thread, variant])

  const handleReopen = useCallback(async () => {
    if (!thread || isRemoteOffline || reopening) return
    const opKey = `${projectSlug}:${thread.id}`
    setReopening(true)
    setActionError(null)
    try {
      await reopenProjectThread(projectSlug, thread.id)
      if (mountedRef.current && currentKeyRef.current === opKey) {
        if (variant === 'fullscreen') setAwaitingReopenTerminal(true)
        else setReadSeq((n) => n + 1)
      }
    } catch (cause) {
      if (mountedRef.current && currentKeyRef.current === opKey) {
        if (variant === 'fullscreen') setAwaitingReopenTerminal(false)
        setActionError(errorMessage(cause))
      }
    } finally {
      if (mountedRef.current && currentKeyRef.current === opKey) {
        setReopening(false)
      }
    }
  }, [isRemoteOffline, projectSlug, reopening, thread, variant])

  const resetTransient = useCallback(() => {
    setWaking(false)
    setReopening(false)
    setAwaitingReopenTerminal(false)
    setActionError(null)
  }, [])

  const isDone = thread?.status === 'done'
  return {
    variant,
    projectSlug,
    thread,
    terminal,
    herdrSnapshot: opts.herdrSnapshot,
    isRemote,
    isRemoteOffline,
    viewMode,
    setViewMode: opts.onViewModeChange,
    containerRef,
    feed: msgSlice.feed,
    turnStatus: msgSlice.turnStatus,
    subscriptions,
    quotedRoot,
    loadEarlierMessages,
    effectiveTerminal,
    isLiveTerminal,
    liveTranscript,
    boundTranscript,
    readMessages,
    readError,
    loadingRead,
    waking,
    reopening,
    awaitingReopenTerminal,
    actionError,
    setActionError,
    interactions,
    sendThreadFeedback,
    messagesArtifacts,
    isDone,
    isWorktreeCleaned: Boolean(isDone && thread?.worktreeCleanedAt),
    canCleanupWorktree: Boolean(
      !isRemote &&
        isDone &&
        thread?.worktreePath?.trim() &&
        !thread.worktreeCleanedAt,
    ),
    isThreadWorking: isProjectStreamWorking({
      turnStatus: msgSlice.turnStatus,
      terminal,
      thread,
      waking: waking || reopening,
    }),
    refreshSession,
    handlePin,
    handleResolve,
    handleReopen,
    resetTransient,
  }
}

export type ProjectThreadController = ReturnType<
  typeof useProjectThreadController
>
