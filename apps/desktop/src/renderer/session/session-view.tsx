import {
  ArrowLeft,
  ChevronLeft,
  ExternalLink,
  Maximize2,
  MoreHorizontal,
  Pencil,
  Trash2,
  X,
} from 'lucide-react'
import {
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type {
  ContextMenuItem,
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
import { Conversation } from '../components/conversation.tsx'
import { LiveStreamTurn } from '../components/live-turn.tsx'
import { MessageView } from '../components/message.tsx'
import { PageError } from '../components/page-error.tsx'
import { buildDesktopSlashCommands } from '../components/slash-commands.ts'
import { StateMark } from '../components/state-mark.tsx'
import { executeDesktopSlashCommand } from '../components/use-slash-executor.ts'
import {
  isKeyError,
  larkTopicComposer,
  stateWord,
  visibleMessages,
} from '../format.ts'
import { RenameSessionDialog } from '../frame/rename-session-dialog.tsx'
import { inspectDesktopSession, resolveDesktopApproval } from '../owner-api.ts'
import type { Snapshot } from '../store.ts'
import {
  applyEngine,
  deleteSession,
  dismissPageError,
  errorMessage,
  loadSession,
  openLarkChat,
  renameSession,
  sendInSession,
  stop,
} from '../store.ts'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { vela } from '../vela.ts'
import checkoutStyles from './checkout-controls.module.css'
import { CheckoutBadge } from './checkout-controls.tsx'
import { InspectorNavigation } from './inspector-navigation.ts'
import { currentStage, shouldShowSessionStatusChip } from './progress.ts'
import {
  editRenameDraft,
  openRenameDraft,
  renameDraftFor,
  takeRenameDraft,
} from './rename-draft.ts'
import { useSessionBranchActions } from './session-branch-actions.tsx'
import styles from './session-view.module.css'
import { visibleStream } from './stream-state.ts'
import type { SessionBranches } from './use-session-branches.ts'

const noBranches: SessionBranches = {
  blocked: true,
  refresh: async () => {},
  info: undefined,
  error: undefined,
}

/**
 * The one-row header a Thread wears in the Threads drawer and the focus dialog:
 * title and a quiet state mark, one contextual action (Stop or Resolve), and a menu for the rest.
 */
export interface ThreadChrome {
  /** Drawer only: back to the Threads list. */
  onBack?: () => void
  /** Resolve or reopen the thread (Local projects). */
  onToggleArchive?: (archived: boolean) => void
  /** Drawer only: open the thread in the focus dialog. */
  onExpand?: () => void
  onClose: () => void
  closeLabel: string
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
  const [inspection, setInspection] = useState<
    SessionInspectionSummary | undefined
  >()
  const [inspectionError, setInspectionError] = useState('')
  const [localConfigSeq, setLocalConfigSeq] = useState(0)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null)
  const inspectSeqRef = useRef(0)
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

  const running = session.state === 'running'
  const stopRunId = running
    ? session.runId
    : session.state === 'waiting'
      ? session.waitingRunId
      : undefined
  const stage = running
    ? currentStage(snapshot.progress[session.sessionId])
    : undefined
  const liveFailure = snapshot.failures[session.sessionId]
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
  const retrying = retryingRunId === retryRunKey
  useEffect(() => {
    if (!activeFailure || running) {
      setRetryingRunId(undefined)
    }
  }, [activeFailure, running])
  const messages = visibleMessages(snapshot, session.sessionId).filter(
    (message) =>
      !(message.role === 'system' && message.text === session.task) &&
      !(activeFailure?.replyId && message.id === activeFailure.replyId),
  )
  const stream = visibleStream(
    snapshot.streams,
    session.sessionId,
    snapshot.messages[session.sessionId] ?? [],
  )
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
  const status = snapshot.statuses[session.sessionId] || waitingReason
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
    hasActiveFailure: Boolean(activeFailure),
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

  const renameForm = (
    <form
      className={styles.renameForm}
      onSubmit={(event) => {
        event.preventDefault()
        void commitRename()
      }}
    >
      <input
        ref={renameInputRef}
        type="text"
        aria-label="Session name"
        className={styles.renameInput}
        value={draftName}
        onChange={(event) => {
          setDraftName(event.target.value)
          editRenameDraft(session.sessionId, event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            takeRenameDraft()
            setRenaming(false)
            setDraftName(session.task)
          }
        }}
      />
      <Button type="submit" size="sm" variant="secondary">
        Save
      </Button>
    </form>
  )

  const openThreadMenu = async (trigger: HTMLButtonElement) => {
    if (!threadChrome) return
    const items: ContextMenuItem[] = []
    if (lark && project)
      items.push({ id: 'lark', label: 'Open the group in Lark' })
    if (!lark) items.push({ id: 'rename', label: 'Rename session' })
    if (threadChrome.onToggleArchive)
      items.push({
        id: 'archive',
        label: session.archived ? 'Reopen thread' : 'Resolve thread',
      })
    if (session.worktreeId && navigation)
      items.push({ id: 'changes', label: 'Show changes' })
    if (!lark) {
      items.push({ type: 'separator' })
      items.push({ id: 'delete', label: 'Delete session' })
    }
    const choice = await vela.showContextMenu(items)
    if (choice === 'rename') startRename()
    else if (choice === 'archive')
      threadChrome.onToggleArchive?.(!session.archived)
    else if (choice === 'changes') navigation?.openChanges(session.sessionId)
    else if (choice === 'delete') askDelete(trigger)
  }

  const threadMenu = !lark || Boolean(session.worktreeId && navigation)

  const threadBar = threadChrome ? (
    <header className={`${styles.topbar} ${styles.threadBar}`}>
      <div className={styles.left}>
        {threadChrome.onBack ? (
          <button
            type="button"
            className={styles.iconBack}
            aria-label="Back to threads"
            title="Threads"
            onClick={threadChrome.onBack}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
        ) : null}
        {renaming ? (
          renameForm
        ) : (
          <h3
            className={styles.threadTitle}
            title={session.task || 'New thread'}
          >
            {session.task || 'New thread'}
          </h3>
        )}
        {!renaming ? <CheckoutBadge session={session} quiet /> : null}
        {showStatusChip && !renaming ? (
          <p
            className={styles.quietState}
            data-state={session.state}
            data-failed={activeFailure ? 'true' : undefined}
          >
            <StateMark state={session.state} size={13} />
            <span>{stateWord[session.state]}</span>
            {stage ? (
              <>
                <span aria-hidden="true">·</span>
                <span className={styles.progress}>{stage}</span>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
      <div className={styles.right}>
        {stopRunId ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void stop(session, lark ? setNotice : undefined)}
          >
            Stop
          </Button>
        ) : threadChrome.onToggleArchive &&
          session.state === 'done' &&
          !session.archived ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-label="Resolve thread"
            onClick={() => threadChrome.onToggleArchive?.(true)}
          >
            Resolve
          </Button>
        ) : null}
        {lark && project ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Open the group in Lark"
            title="Open the group in Lark"
            onClick={() => void openLarkChat(project.id, setNotice)}
          >
            <ExternalLink size={14} aria-hidden="true" />
          </Button>
        ) : null}
        {threadChrome.onExpand ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Expand thread"
            title="Expand"
            onClick={threadChrome.onExpand}
          >
            <Maximize2 size={14} aria-hidden="true" />
          </Button>
        ) : null}
        {threadMenu ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Thread actions"
            title="More"
            onClick={(event) => void openThreadMenu(event.currentTarget)}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={threadChrome.closeLabel}
          onClick={threadChrome.onClose}
        >
          <X size={15} aria-hidden="true" />
        </Button>
      </div>
    </header>
  ) : null

  return (
    <div className={compact ? `${styles.wrap} ${styles.compact}` : styles.wrap}>
      {threadBar ??
        (!hideTopbar ? (
          <div className={styles.topbar}>
            <div className={styles.left}>
              {onBack ? (
                <button type="button" className={styles.back} onClick={onBack}>
                  <ArrowLeft size={14} aria-hidden="true" />
                  {backLabel}
                </button>
              ) : null}
              {renaming ? (
                renameForm
              ) : !hideTitle ? (
                <h3 className={styles.title}>
                  {session.isHub
                    ? 'Main session'
                    : session.task || 'New session'}
                </h3>
              ) : null}
              {!hideTitle && <CheckoutBadge session={session} />}
              {showStatusChip ? (
                <p
                  className={styles.state}
                  data-state={session.state}
                  data-failed={activeFailure ? 'true' : undefined}
                >
                  <StateMark state={session.state} />
                  <span>{stateWord[session.state]}</span>
                  {stage ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className={styles.progress}>{stage}</span>
                    </>
                  ) : null}
                </p>
              ) : null}
            </div>
            <div className={styles.right}>
              {lark && project ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void openLarkChat(project.id, setNotice)}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  Open the group in Lark
                </Button>
              ) : null}
              {!lark && !session.isHub && !renaming ? (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="Rename session"
                    onClick={startRename}
                  >
                    <Pencil size={14} aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="Delete session"
                    onClick={(event) => askDelete(event.currentTarget)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </Button>
                </>
              ) : null}
              {stopRunId ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void stop(session, lark ? setNotice : undefined)
                  }
                >
                  Stop
                </Button>
              ) : null}
            </div>
          </div>
        ) : null)}
      {status ? <p className={styles.subtle}>{status}</p> : null}
      <Conversation
        label="Session messages"
        place={`session:${session.sessionId}`}
        centered
      >
        {messages.length === 0 &&
        !activeFailure &&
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
              actions={branching.row(message.id)}
            />
          ))
        )}
        {afterMessages}
        <LiveStreamTurn
          stream={stream}
          sessionId={session.sessionId}
          group={lark}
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
        {activeFailure ? (
          <ErrorCard
            message={activeFailure.message}
            hint={activeFailure.errorHint}
            errorKind={activeFailure.errorKind}
            retrying={retrying}
            onUpdateKey={onUpdateKey}
            onRetry={
              !running && !lark && retryText
                ? () => {
                    if (retrying) return
                    const currentRunKey = retryRunKey
                    setRetryingRunId(currentRunKey)
                    setNotice('')
                    void sendInSession(project, session, retryText, setNotice)
                      .then((ok) => {
                        if (!ok) {
                          setRetryingRunId((cur) =>
                            cur === currentRunKey ? undefined : cur,
                          )
                        }
                      })
                      .catch(() => {
                        setRetryingRunId((cur) =>
                          cur === currentRunKey ? undefined : cur,
                        )
                      })
                  }
                : undefined
            }
          />
        ) : null}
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
                if (sent) branching.forgetEdit(edit.key)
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
            onSend={(text, attachments) => {
              setNotice('')
              return sendInSession(project, session, text, setNotice, {
                attachments,
                worktree: attach,
              }).then((sent) => {
                if (sent) setWorktreeSession(undefined)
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

function ErrorCard({
  message,
  hint,
  errorKind,
  retrying = false,
  onUpdateKey,
  onRetry,
}: {
  message: string
  hint?: string
  errorKind?: string
  retrying?: boolean
  onUpdateKey?: () => void
  onRetry?: () => void
}) {
  const keyIssue = isKeyError(message, errorKind)
  return (
    <section className={styles.errorCard} role="alert">
      <p className={styles.errorLabel}>
        {keyIssue ? 'Model error · Stopped' : 'Error · Stopped'}
      </p>
      <h3 className={styles.errorTitle}>Vela stopped on an error.</h3>
      <p className={styles.errorText}>
        {hint || 'Nothing after this point ran, and the session is saved.'}
      </p>
      <details>
        <summary className={styles.errorText}>Technical details</summary>
        <pre className={styles.raw}>{message}</pre>
      </details>
      {(keyIssue && onUpdateKey) || onRetry ? (
        <div className={styles.errorActions}>
          {keyIssue && onUpdateKey ? (
            <Button type="button" variant="primary" onClick={onUpdateKey}>
              Update the key
            </Button>
          ) : null}
          {onRetry ? (
            <Button
              type="button"
              variant={keyIssue && onUpdateKey ? 'secondary' : 'primary'}
              disabled={retrying}
              onClick={onRetry}
            >
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
