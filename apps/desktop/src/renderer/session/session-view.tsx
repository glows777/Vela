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
import { ApprovalCard } from '../components/approval-card.tsx'
import { Composer } from '../components/composer.tsx'
import {
  ComposerControls,
  type ComposerWorkspaceSelector,
} from '../components/composer-controls.tsx'
import { takeSessionFocus } from '../components/composer-drafts.ts'
import { Conversation } from '../components/conversation.tsx'
import { LiveStreamTurn } from '../components/live-turn.tsx'
import { MessageView } from '../components/message.tsx'
import { PageError } from '../components/page-error.tsx'
import { buildDesktopSlashCommands } from '../components/slash-commands.ts'
import { latestActiveTodoToolId } from '../components/todo-model.ts'
import { executeDesktopSlashCommand } from '../components/use-slash-executor.ts'
import {
  isSessionRunning,
  larkTopicComposer,
  stoppableRunId,
  visibleMessages,
} from '../format.ts'
import { RenameSessionDialog } from '../frame/rename-session-dialog.tsx'
import { FIND_IN_SESSION_EVENT } from '../frame/use-app-shortcuts.ts'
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
import { CheckoutBadge } from './checkout-controls.tsx'
import { styles as checkoutStyles } from './checkout-controls-styles.ts'
import { InspectorNavigation } from './inspector-navigation.ts'
import { currentStage, shouldShowSessionStatusChip } from './progress.ts'
import {
  editRenameDraft,
  openRenameDraft,
  renameDraftFor,
  takeRenameDraft,
} from './rename-draft.ts'
import { useSessionBranchActions } from './session-branch-actions.tsx'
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

/** Full-width centered 720px conversation view for Local sessions, Quick chat, and Lark topics. */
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
  backLabel = 'Back to group chat',
  composerLabel,
  focusSignal,
  workspaceSelector,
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
  workspaceSelector?: ComposerWorkspaceSelector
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
  // A rename left open on this session comes back with its text when the view is mounted again.
  const renamingDraft = renameDraftFor(session.sessionId)
  const [notice, setNotice] = useState('')
  const [worktreeSession, setWorktreeSession] = useState<string>()
  const canAttach = Boolean(
    workspaceSelector?.activeCwd &&
      session.canAttachWorktree &&
      session.blank &&
      !session.worktreeId,
  )
  const attach = canAttach && worktreeSession === session.sessionId
  const [renaming, setRenaming] = useState(renamingDraft !== undefined)
  const [renameDialogOpen, setRenameDialogOpen] = useState(false)
  const [draftName, setDraftName] = useState(
    renamingDraft?.name ?? session.task,
  )
  const [confirmDelete, setConfirmDelete] = useState<HTMLButtonElement>()
  const [retryingRunId, setRetryingRunId] = useState<string | undefined>()
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusSeq, setFindFocusSeq] = useState(0)
  const [autoFocusSeq, setAutoFocusSeq] = useState(0)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [, bumpDismissed] = useState(0)
  const [inspection, setInspection] = useState<
    SessionInspectionSummary | undefined
  >()
  const [inspectionError, setInspectionError] = useState('')
  const [localConfigSeq, setLocalConfigSeq] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const transcript = useRef<Conversation>(null)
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
    if (takeSessionFocus(session.sessionId)) {
      setAutoFocusSeq((value) => value + 1)
    }
  }, [session.sessionId])

  useEffect(() => {
    const node = wrapRef.current
    if (!node) return
    const openFind = () => {
      setFindOpen(true)
      setFindFocusSeq((value) => value + 1)
    }
    node.addEventListener(FIND_IN_SESSION_EVENT, openFind)
    return () => node.removeEventListener(FIND_IN_SESSION_EVENT, openFind)
  }, [])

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
            `Session configuration unavailable: ${errorMessage(cause)}`,
          )
        }
      })
  }, [
    lark,
    localConnected,
    session.sessionId,
    session.engine?.driver,
    localConfigSeq,
  ])

  const slashCommands = useMemo(
    () =>
      buildDesktopSlashCommands(inspection, {
        hasSession: true,
        isLark: lark,
      }),
    [inspection, lark],
  )

  const { sessionId, task } = session
  const live = useSessionSlice(sessionId)
  const running = isSessionRunning(session)
  const stopRunId = stoppableRunId(session)
  const stage = running ? currentStage(live.progress) : undefined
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
  const waitingReason =
    session.state === 'waiting' &&
    !session.pendingApproval &&
    session.waitingReason &&
    !messages.some(
      (m) =>
        m.role === 'assistant' &&
        m.text.trim() === session.waitingReason?.trim(),
    )
      ? session.waitingReason
      : undefined
  const activeApproval =
    session.state === 'waiting' && !running
      ? session.pendingApproval
      : undefined
  const approvalPrompt = (
    activeApproval?.question ||
    activeApproval?.summary ||
    ''
  ).trim()
  const duplicatePromptInMessages = Boolean(
    activeApproval?.kind === 'question' &&
      approvalPrompt &&
      messages.some(
        (m) => m.role === 'assistant' && m.text.trim() === approvalPrompt,
      ),
  )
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

  const retryPrompt = useCallback(
    (prompt: string, runKey: string, holdUntilRun = false) => {
      if (retryingRunId === runKey) return
      setRetryingRunId(runKey)
      setNotice('')
      transcript.current?.jumpToBottom()
      void sendInSession(project, session, prompt, setNotice)
        .then((ok) => {
          if (!ok || !holdUntilRun) {
            setRetryingRunId((cur) => (cur === runKey ? undefined : cur))
          }
        })
        .catch(() => {
          setRetryingRunId((cur) => (cur === runKey ? undefined : cur))
        })
    },
    [project, retryingRunId, session],
  )

  const canRetryMessages =
    !running && !lark && !session.archived && !edit && !retryingRunId
  const retryPrompts = useMemo(() => {
    if (!canRetryMessages) return undefined
    const map = new Map<string, string>()
    let lastUserPrompt: string | undefined
    for (const message of messages) {
      if (message.role === 'user') {
        const trimmed = message.text.trim()
        if (trimmed) {
          lastUserPrompt = trimmed
          map.set(message.id, trimmed)
        }
      } else if (message.role === 'assistant' && lastUserPrompt) {
        map.set(message.id, lastUserPrompt)
      }
    }
    return map
  }, [canRetryMessages, messages])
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
        backLabel={backLabel}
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
      {findOpen ? (
        <SessionFindBar
          containerRef={wrapRef}
          contentVersion={findVersion}
          focusSeq={findFocusSeq}
          hasEarlier={earlier}
          onClose={() => setFindOpen(false)}
        />
      ) : null}
      <Conversation
        ref={transcript}
        label="Session messages"
        place={`session:${session.sessionId}`}
        centered
      >
        {earlier ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            loading={loadingEarlier}
            data-history-control="true"
            onClick={() => void handleLoadEarlier()}
          >
            Show earlier messages
          </Button>
        ) : null}
        {messages.length === 0 &&
        !earlier &&
        !visibleFailure &&
        !stream &&
        !afterMessages ? (
          emptyState ? (
            emptyState
          ) : (
            <p className={styles.empty}>
              {emptyCopy ??
                'Ask Vela anything here. Your conversation stays in this session.'}
            </p>
          )
        ) : (
          messages.map((message) => (
            <MessageView
              key={message.id}
              message={message}
              group={lark}
              activeTodoToolId={activeTodoToolId}
              actionsForPart={branching.row}
              retryPrompt={retryPrompts?.get(message.id)}
              onRetry={canRetryMessages ? retryPrompt : undefined}
              hideActions={Boolean(
                activeRunId &&
                  message.role === 'assistant' &&
                  message.nativePart?.runId === activeRunId &&
                  !message.nativePart.final,
              )}
            />
          ))
        )}
        <LiveStreamTurn
          stream={stream}
          sessionId={session.sessionId}
          group={lark}
          activeTodoToolId={activeTodoToolId}
        />
        {activeApproval ? (
          <ApprovalCard
            key={activeApproval.id}
            approval={activeApproval}
            disabled={running}
            duplicatePromptInMessages={duplicatePromptInMessages}
            onResolve={resolveDesktopApproval}
          />
        ) : null}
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
      </Conversation>
      {branching.dialog}
      <div className={styles.composerDock}>
        {edit ? (
          <>
            <Composer
              key={edit.key}
              label="Edit message"
              draftKey={edit.key}
              focusSignal={1}
              onConfirm={() => transcript.current?.jumpToBottom()}
              onSend={async (text, attachments) => {
                if (branching.blocked || branching.pending || branching.stale) {
                  setNotice(
                    'The branch changed or is busy. Review before resending.',
                  )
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
                ? 'Discard edit'
                : 'Cancel edit'}
            </Button>
          </>
        ) : (
          <Composer
            key={session.sessionId}
            label={
              composerLabel ??
              (lark
                ? 'Message Vela in this topic'
                : session.isHub
                  ? 'Message Vela in this project'
                  : 'Message Vela')
            }
            draftKey={`session:${session.sessionId}`}
            focusSignal={(focusSignal ?? 0) + autoFocusSeq}
            running={running}
            hint={lark ? larkTopicComposer : hint}
            slashCommands={slashCommands}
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
                  }),
              )
            }
            renderToolbar={({ slashOpen, toggleSlash, pickFiles }) => (
              <ComposerControls
                onAttachFiles={pickFiles}
                slashOpen={slashOpen}
                onToggleSlash={toggleSlash}
                workspaceSelector={workspaceSelector}
                worktreeControl={
                  canAttach ? (
                    <button
                      className={checkoutStyles.pill}
                      type="button"
                      aria-pressed={attach}
                      title="Use a separate Git checkout for this session"
                      onClick={() =>
                        setWorktreeSession(
                          attach ? undefined : session.sessionId,
                        )
                      }
                    >
                      ⎇ Worktree
                    </button>
                  ) : hideTopbar && session.worktreeId ? (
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
                    ? `Start new ${session.projectId ? 'Thread' : 'Session'} with summary`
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
            onConfirm={() => transcript.current?.jumpToBottom()}
            onSend={(text, attachments, isCurrent) => {
              if (isCurrent()) setNotice('')
              return sendInSession(project, session, text, setNotice, {
                attachments,
                worktree: attach,
              }).then((sent) => {
                if (sent && isCurrent()) setWorktreeSession(undefined)
                return sent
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
          title="Delete session"
          description={`Delete “${session.task || 'this session'}”? Its messages will be removed.`}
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
