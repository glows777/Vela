import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type {
  Project,
  Session,
  SessionInspectionSummary,
} from '../../shared/bridge.ts'
import {
  ProjectSessionArtifactsProvider,
  prependProjectOpenArtifactContext,
} from '../artifacts/project-artifacts-provider.tsx'
import { AgentIcon } from '../components/agent-icon.tsx'
import { ApprovalCard } from '../components/approval-card.tsx'
import { Composer } from '../components/composer.tsx'
import { ComposerControls } from '../components/composer-controls.tsx'
import {
  subscribeSessionFocus,
  takeSessionFocus,
} from '../components/composer-drafts.ts'
import {
  ConversationStage,
  type ScrollAnchor,
  useConversationFind,
} from '../components/conversation-stage.tsx'
import { hasLiveTurnIndicator } from '../components/live-turn.tsx'
import { PageError } from '../components/page-error.tsx'
import { buildDesktopSlashCommands } from '../components/slash-commands.ts'
import { latestActiveTodoToolId } from '../components/todo-model.ts'
import { useDaemonConversationSource } from '../components/use-daemon-conversation-source.ts'
import { executeDesktopSlashCommand } from '../components/use-slash-executor.ts'
import { isSessionRunning, stoppableRunId, visibleMessages } from '../format.ts'
import { RenameSessionDialog } from '../frame/rename-session-dialog.tsx'
import { useI18n } from '../i18n.tsx'
import { inspectDesktopSession, resolveDesktopApproval } from '../owner-api.ts'
import type { Snapshot } from '../store.ts'
import {
  applyEngine,
  deleteSession,
  dismissPageError,
  errorMessage,
  loadEarlierLocal,
  loadSession,
  openLarkChat,
  renameSession,
  sendInSession,
  stop,
  useSessionSlice,
} from '../store.ts'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { CheckoutBadge } from './checkout-controls.tsx'
import { InspectorNavigation } from './inspector-navigation.ts'
import {
  currentStage,
  deriveSessionWaitingState,
  shouldShowSessionStatusChip,
} from './progress.ts'
import {
  editRenameDraft,
  openRenameDraft,
  renameDraftFor,
  takeRenameDraft,
} from './rename-draft.ts'
import {
  useSessionBranchActions,
  useSessionMessageActions,
} from './session-branch-actions.tsx'
import { SessionErrorCard } from './session-error-card.tsx'
import { SessionFindBar } from './session-find.tsx'
import { SessionTopbar, type ThreadChrome } from './session-topbar.tsx'
import { styles } from './session-view-styles.ts'
import type { SessionBranches } from './use-session-branches.ts'

const dismissedFailures = new Map<string, string>()

const noBranches: SessionBranches = {
  blocked: true,
  refresh: async () => {},
  info: undefined,
  error: undefined,
}

/** Full-width centered 720px conversation view for Local sessions and Lark topics. */
export function SessionView({
  snapshot,
  place,
  session,
  project,
  branches = noBranches,
  hint,
  emptyCopy,
  emptyState,
  afterMessages,
  compact = false,
  hideTitle = false,
  hideTopbar = false,
  backLabel,
  composerLabel,
  focusSignal,
  threadChrome,
  onBack,
  onDeleted,
  onUpdateKey,
  onNewSession,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
  onOpenInspector,
  onOpenSession,
  onSessionConfigChanged,
}: {
  snapshot: Snapshot
  place: string
  session: Session
  project?: Project
  branches?: SessionBranches
  hint?: ReactNode
  emptyCopy?: string
  emptyState?: ReactNode
  afterMessages?: ReactNode
  compact?: boolean
  hideTitle?: boolean
  hideTopbar?: boolean
  backLabel?: string
  composerLabel?: string
  focusSignal?: number
  threadChrome?: ThreadChrome
  onBack?: () => void
  onDeleted?: () => void
  onUpdateKey?: () => void
  onNewSession?: () => void
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
  onOpenInspector?: () => void
  onOpenSession?: (sessionId: string) => void
  onSessionConfigChanged?: () => void
}) {
  const { locale, t } = useI18n()
  // A rename left open on this session comes back with its text when the view is mounted again.
  const renamingDraft = renameDraftFor(session.sessionId)
  const [notice, setNotice] = useState('')
  const [renaming, setRenaming] = useState(renamingDraft !== undefined)
  const [renameDialogOpen, setRenameDialogOpen] = useState(false)
  const [draftName, setDraftName] = useState(
    renamingDraft?.name ?? session.task,
  )
  const [confirmDelete, setConfirmDelete] = useState<HTMLButtonElement>()
  const [retryingRunId, setRetryingRunId] = useState<string | undefined>()
  const [autoFocusSeq, setAutoFocusSeq] = useState(0)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [, bumpDismissed] = useState(0)
  const [inspection, setInspection] = useState<
    SessionInspectionSummary | undefined
  >()
  const [inspectionError, setInspectionError] = useState('')
  const [localConfigSeq, setLocalConfigSeq] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const transcript = useRef<ScrollAnchor>(null)
  const { findOpen, findFocusSeq, closeFind } = useConversationFind(
    wrapRef,
    session.sessionId,
    true,
  )
  const renameInputRef = useRef<HTMLInputElement>(null)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null)
  const inspectSeqRef = useRef(0)
  const activeSessionRef = useRef(session.sessionId)
  activeSessionRef.current = session.sessionId
  const navigation = useContext(InspectorNavigation)

  useEffect(() => {
    if (renaming) renameInputRef.current?.focus()
  }, [renaming])

  // A name recorded elsewhere follows the header, unless this session's form is open: what the
  // person is typing wins over a name the session learned from somewhere else.
  useEffect(() => {
    if (renameDraftFor(session.sessionId)) return
    setDraftName(session.task)
  }, [session.task, session.sessionId])

  useEffect(() => {
    const focusIfPending = () => {
      if (takeSessionFocus(session.sessionId)) {
        setAutoFocusSeq((value) => value + 1)
      }
    }
    focusIfPending()
    return subscribeSessionFocus((id) => {
      if (id === session.sessionId) focusIfPending()
    })
  }, [session.sessionId])

  useEffect(() => {
    activeSessionRef.current = session.sessionId
    setLoadingEarlier(false)
    return () => {
      activeSessionRef.current = ''
    }
  }, [session.sessionId])

  useEffect(() => {
    return loadSession(place, session.sessionId, setNotice)
  }, [place, session.sessionId])

  const lark = session.channel === 'lark'
  const localConnected = snapshot.connections.local?.connected !== false
  const branching = useSessionBranchActions(
    session,
    branches,
    setNotice,
    onOpenSession,
  )
  const edit = branching.edit

  useEffect(() => {
    if (lark || (session.engine?.driver && session.engine.driver !== 'vela')) {
      inspectSeqRef.current++
      setInspection(undefined)
      setInspectionError('')
      return
    }
    if (!localConnected) return
    void localConfigSeq
    setInspectionError('')
    const seq = ++inspectSeqRef.current
    const targetId = session.sessionId
    void inspectDesktopSession(targetId)
      .then((info) => {
        if (inspectSeqRef.current === seq) {
          setInspection(info)
          setInspectionError('')
        }
      })
      .catch((cause) => {
        if (inspectSeqRef.current === seq) {
          setInspection(undefined)
          setInspectionError(
            t('chat.session.configUnavailable', { error: errorMessage(cause) }),
          )
        }
      })
  }, [
    lark,
    localConnected,
    session.sessionId,
    session.engine?.driver,
    localConfigSeq,
    t,
  ])

  const slashCommands = useMemo(
    () =>
      buildDesktopSlashCommands(
        inspection,
        { hasSession: true, isLark: lark },
        locale,
      ),
    [inspection, lark, locale],
  )

  const { sessionId, task } = session
  const live = useSessionSlice(sessionId)
  const running = isSessionRunning(session)
  const stopRunId = stoppableRunId(session)
  const stage = running ? currentStage(live.progress, locale) : undefined
  const liveFailure = live.failure
  const matchingLive =
    liveFailure &&
    (!session.lastFailure ||
      !liveFailure.runId ||
      liveFailure.runId === session.lastFailure.runId)
  const activeFailure = running
    ? undefined
    : matchingLive
      ? { ...session.lastFailure, ...liveFailure }
      : (session.lastFailure ?? liveFailure)
  const retryRunKey = activeFailure?.runId ?? 'live'
  const failureDismissKey = activeFailure
    ? (activeFailure.runId ?? `live:${activeFailure.message}`)
    : undefined
  const dismissedFailureKey = dismissedFailures.get(session.sessionId)
  const visibleFailure =
    activeFailure && failureDismissKey !== dismissedFailureKey
      ? activeFailure
      : undefined
  const retrying = retryingRunId === retryRunKey
  useEffect(() => {
    if (!activeFailure || running) {
      setRetryingRunId(undefined)
      if (running && dismissedFailures.delete(session.sessionId)) {
        bumpDismissed((n) => n + 1)
      }
    }
  }, [activeFailure, running, session.sessionId])
  const { messages: sessionMessages, hidden } = live
  const failedReply = activeFailure?.replyId
  const messages = useMemo(
    () =>
      (sessionMessages
        ? visibleMessages(
            { messages: { [sessionId]: sessionMessages }, hidden },
            sessionId,
          )
        : []
      ).filter(
        (message) =>
          !(message.role === 'system' && message.text === task) &&
          !(failedReply && message.id === failedReply),
      ),
    [sessionMessages, hidden, sessionId, task, failedReply],
  )
  const stream = live.stream
  const activeTodoToolId = useMemo(
    () => latestActiveTodoToolId(messages, stream?.tools, session.state),
    [messages, stream?.tools, session.state],
  )
  const activeRunId = stream?.runId
  const earlier = !lark && live.earlier
  const { waitingReason, activeApproval, duplicatePromptInMessages } =
    deriveSessionWaitingState(session, messages, running)
  const status = live.status || waitingReason
  const rawRetryText =
    activeFailure &&
    'retryText' in activeFailure &&
    typeof activeFailure.retryText === 'string'
      ? activeFailure.retryText.trim()
      : ''
  const retryText = rawRetryText || undefined

  const commitRename = async () => {
    // The form renames the session it was opened on, not the one this view may show by now.
    const draft = takeRenameDraft()
    const target = draft?.sessionId ?? session.sessionId
    const trimmed = (draft?.name ?? draftName).trim()
    setRenaming(false)
    if (!trimmed || trimmed === snapshot.sessions[target]?.task) return
    try {
      await renameSession(target, trimmed)
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const showStatusChip = shouldShowSessionStatusChip({
    state: session.state,
    hasActivity: session.hasActivity,
    hasMessages: messages.length > 0,
    hasActiveFailure: Boolean(visibleFailure),
    hasStream: Boolean(stream),
    hasAfterMessages: Boolean(afterMessages),
    hasEmptyState: Boolean(emptyState),
  })

  const lastAssistantMessage = useMemo(
    () =>
      [...messages]
        .reverse()
        .find((m) => m.role === 'assistant' && m.text.trim().length > 0),
    [messages],
  )

  const notifyConfigChanged = () => {
    setLocalConfigSeq((n) => n + 1)
    onSessionConfigChanged?.()
  }

  const startRename = () => {
    openRenameDraft(session.sessionId, session.task)
    setDraftName(session.task)
    setRenaming(true)
  }

  const askDelete = (trigger: HTMLButtonElement) => {
    if (session.worktreeId)
      void deleteSession(session.sessionId, setNotice).then((deleted) => {
        if (deleted) onDeleted?.()
      })
    else setConfirmDelete(trigger)
  }

  const focusComposer = useCallback(
    () => setAutoFocusSeq((value) => value + 1),
    [],
  )
  const {
    retryPrompt,
    canRetryMessages,
    retryTargets,
    handleRetryMessage,
    handleReplyMessage,
    handleConfirmSend,
  } = useSessionMessageActions({
    project,
    session,
    messages,
    lark,
    running,
    editing: Boolean(edit),
    branchBlocked: branching.blocked,
    branchPending: branching.pending,
    retryingRunId,
    setRetryingRunId,
    setNotice,
    onFocusComposer: focusComposer,
    onDismissRewindUndo: branching.dismissRewindUndo,
    transcriptRef: transcript,
    retryFromMessage: branching.retryFromMessage,
  })
  const findVersion = `${messages.length}:${messages[0]?.id ?? ''}:${messages.at(-1)?.id ?? ''}:${stream ? '1' : '0'}`
  const handleLoadEarlier = async () => {
    if (loadingEarlier || lark) return
    const targetId = sessionId
    setLoadingEarlier(true)
    try {
      await loadEarlierLocal(place, targetId)
    } finally {
      if (activeSessionRef.current === targetId) setLoadingEarlier(false)
    }
  }

  const showEmpty =
    (sessionMessages !== undefined || Boolean(session.blank)) &&
    messages.length === 0 &&
    !earlier &&
    !visibleFailure &&
    !stream &&
    !afterMessages

  const nativeRetryMeta = useMemo(
    () => ({ retryHint: t('chat.actions.newBranchHint') }),
    [t],
  )
  const source = useDaemonConversationSource({
    sessionId: session.sessionId,
    place: `session:${session.sessionId}`,
    label: t('chat.conversation.sessionMessagesAria'),
    messages,
    hydrated: sessionMessages !== undefined || Boolean(session.blank),
    stream,
    group: lark,
    activeTodoToolId,
    activeRunId,
    partActionHandlers: branching.row,
    messageActions: branching.isNativeBranching ? nativeRetryMeta : undefined,
    retryPrompts: retryTargets
      ? new Map(
          [...retryTargets.entries()].map(([id, target]) => [
            id,
            target.prompt,
          ]),
        )
      : undefined,
    canRetryMessages,
    onRetry: canRetryMessages ? handleRetryMessage : undefined,
    onReply:
      !lark && !session.archived && !edit ? handleReplyMessage : undefined,
    hasEarlier: Boolean(earlier),
    loadingEarlier,
    onLoadEarlier: handleLoadEarlier,
    emptyContent: showEmpty
      ? (emptyState ?? (
          <div className={styles.empty}>
            <AgentIcon engine="vela" size={28} />
            <p className="m-0 max-w-[420px]">
              {emptyCopy ?? t('chat.session.emptyDefault')}
            </p>
          </div>
        ))
      : undefined,
    footerSlots: (
      <>
        <ApprovalCard
          approval={activeApproval}
          disabled={running}
          duplicatePromptInMessages={duplicatePromptInMessages}
          composerDraftKey={`session:${session.sessionId}`}
          onResolve={resolveDesktopApproval}
        />
        {visibleFailure ? (
          <SessionErrorCard
            message={visibleFailure.message}
            hint={visibleFailure.errorHint}
            errorKind={visibleFailure.errorKind}
            retrying={retrying}
            onUpdateKey={onUpdateKey}
            onDismiss={
              failureDismissKey
                ? () => {
                    dismissedFailures.set(session.sessionId, failureDismissKey)
                    bumpDismissed((n) => n + 1)
                  }
                : undefined
            }
            onRetry={
              !running && !lark && retryText
                ? () => retryPrompt(retryText, retryRunKey, true)
                : undefined
            }
          />
        ) : null}
        {afterMessages}
      </>
    ),
  })

  return (
    <div
      ref={wrapRef}
      data-session-view="true"
      data-has-topbar={!hideTopbar || threadChrome ? 'true' : undefined}
      className={compact ? `${styles.wrap} ${styles.compact}` : styles.wrap}
    >
      <SessionTopbar
        renameInputRef={renameInputRef}
        draftName={draftName}
        renaming={renaming}
        session={session}
        project={project}
        lark={lark}
        hideTitle={hideTitle}
        hideTopbar={hideTopbar}
        backLabel={backLabel ?? t('chat.session.backToGroup')}
        showStatusChip={showStatusChip}
        activeFailure={Boolean(visibleFailure)}
        stage={stage}
        stopRunId={stopRunId}
        threadChrome={threadChrome}
        navigation={navigation}
        onBack={onBack}
        onDraftNameChange={(value) => {
          setDraftName(value)
          editRenameDraft(session.sessionId, value)
        }}
        onCommitRename={() => void commitRename()}
        onCancelRename={() => {
          takeRenameDraft()
          setRenaming(false)
          setDraftName(session.task)
        }}
        onStartRename={startRename}
        onAskDelete={askDelete}
        onStop={() => void stop(session, lark ? setNotice : undefined)}
        onOpenLarkChat={() =>
          project ? void openLarkChat(project.id, setNotice) : undefined
        }
      />
      {status ? <p className={styles.subtle}>{status}</p> : null}
      <SessionFindBar
        open={findOpen}
        containerRef={wrapRef}
        contentVersion={findVersion}
        focusSeq={findFocusSeq}
        hasEarlier={earlier}
        onClose={closeFind}
      />
      <ProjectSessionArtifactsProvider
        session={session}
        project={project}
        messages={messages}
        intelligentUiDisabled={Boolean(edit) || (!lark && !localConnected)}
        onError={setNotice}
      >
        <ConversationStage source={source} scrollRef={transcript} />
      </ProjectSessionArtifactsProvider>
      {branching.dialog}
      <div className={styles.composerDock}>
        {session.state === 'running' &&
        !stream?.suspended &&
        !activeApproval &&
        !hasLiveTurnIndicator(stream) ? (
          <div className={styles.liveThinkingRow} role="status">
            <StatusMark
              state={stage ? 'working' : 'thinking'}
              size={14}
              tone={stage ? 'teal' : 'live'}
            />
            <StatusShimmer
              label={
                stage
                  ? t('chat.live.workingStage', { stage })
                  : t('chat.live.thinking')
              }
              active
            />
          </div>
        ) : null}
        {branching.rewindBanner}
        {edit ? (
          <>
            <Composer
              key={edit.key}
              label={t('chat.session.editMessage')}
              draftKey={edit.key}
              focusSignal={1}
              onConfirm={handleConfirmSend}
              onSend={async (text, attachments) => {
                if (branching.blocked || branching.pending || branching.stale) {
                  setNotice(t('chat.branch.editBusy'))
                  return false
                }
                const sent = await sendInSession(
                  project,
                  session,
                  text,
                  setNotice,
                  { attachments, expectedLeafId: edit.expectedLeaf },
                )
                if (sent) branching.acceptEdit(edit.key)
                return sent
              }}
            />
            <Button
              disabled={branching.pending}
              onClick={
                branching.stale || branching.blocked
                  ? () => branching.forgetEdit(edit.key)
                  : branching.cancel
              }
            >
              {branching.stale || branching.blocked
                ? t('chat.session.discardEdit')
                : t('chat.session.cancelEdit')}
            </Button>
          </>
        ) : (
          <Composer
            key={session.sessionId}
            label={
              composerLabel ??
              (lark
                ? t('chat.session.composerLarkTopic')
                : session.isHub
                  ? t('chat.session.composerProject')
                  : t('nav.home.composerLabel'))
            }
            draftKey={`session:${session.sessionId}`}
            focusSignal={(focusSignal ?? 0) + autoFocusSeq}
            running={running}
            hint={lark ? t('chat.lark.topicComposer') : hint}
            slashCommands={slashCommands}
            mentionTarget={
              !lark && localConnected
                ? { kind: 'session', sessionId: session.sessionId }
                : null
            }
            typeFocusContainerRef={wrapRef}
            enableTypeFocus={!renaming}
            onSlashCommand={(rawText) =>
              Promise.resolve(
                branching.command(rawText) ??
                  executeDesktopSlashCommand({
                    rawText,
                    session,
                    lastAssistantMessage,
                    modelTriggerRef,
                    thinkingTriggerRef,
                    onNewSession,
                    onOpenPalette,
                    onOpenModelsSettings,
                    onOpenLarkSettings,
                    onOpenInspector,
                    onOpenRenameDialog: () => setRenameDialogOpen(true),
                    onOpenSession,
                    onSessionConfigChanged: notifyConfigChanged,
                    locale,
                  }),
              )
            }
            renderToolbar={({ slashOpen, toggleSlash, pickFiles }) => (
              <ComposerControls
                onAttachFiles={pickFiles}
                slashOpen={slashOpen}
                onToggleSlash={toggleSlash}
                worktreeControl={
                  hideTopbar && session.worktreeId ? (
                    <CheckoutBadge session={session} />
                  ) : undefined
                }
                engine={{
                  driver: session.engine?.driver ?? 'vela',
                  model: session.engine?.model ?? inspection?.modelLabel,
                  thinkingLevel:
                    session.engine?.thinkingLevel ?? inspection?.thinkingLevel,
                }}
                modelTriggerRef={modelTriggerRef}
                thinkingTriggerRef={thinkingTriggerRef}
                sessionId={session.sessionId}
                environment={
                  session.location?.environment ??
                  project?.location?.environment
                }
                handoffLabel={
                  session.blank === false
                    ? session.projectId
                      ? t('chat.session.handoffThread')
                      : t('chat.session.handoffSession')
                    : undefined
                }
                onEngineChange={async (choice) => {
                  const handoff =
                    session.blank === false &&
                    choice.driver !== session.engine?.driver
                  const updated = await applyEngine(
                    session.sessionId,
                    choice,
                    handoff,
                  )
                  if (updated.sessionId !== session.sessionId)
                    onOpenSession?.(updated.sessionId)
                  else notifyConfigChanged()
                }}
              />
            )}
            onStop={
              stopRunId
                ? () => void stop(session, lark ? setNotice : undefined)
                : undefined
            }
            onConfirm={handleConfirmSend}
            onSend={async (text, attachments, isCurrent) => {
              if (isCurrent()) setNotice('')
              const wireText = await prependProjectOpenArtifactContext(
                session,
                project,
                text,
              )
              return sendInSession(project, session, wireText, setNotice, {
                attachments,
              })
            }}
          />
        )}
        {(lark ? notice : snapshot.error || notice || inspectionError) ? (
          <PageError
            message={
              lark ? notice : snapshot.error || notice || inspectionError
            }
            className={styles.notice}
            onDismiss={() => {
              setNotice('')
              setInspectionError('')
              if (!lark) dismissPageError()
            }}
          />
        ) : null}
      </div>
      {confirmDelete ? (
        <ConfirmDialog
          title={t('chat.session.deleteTitle')}
          description={t('chat.session.deleteConfirmDesc', {
            name: session.task || t('chat.session.deleteFallbackName'),
          })}
          trigger={confirmDelete}
          onCancel={() => setConfirmDelete(undefined)}
          onConfirm={() => {
            setConfirmDelete(undefined)
            void deleteSession(
              session.sessionId,
              lark ? setNotice : undefined,
            ).then((ok) => {
              if (ok) onDeleted?.()
            })
          }}
        />
      ) : null}
      <RenameSessionDialog
        open={renameDialogOpen}
        session={session}
        onOpenChange={setRenameDialogOpen}
      />
    </div>
  )
}
