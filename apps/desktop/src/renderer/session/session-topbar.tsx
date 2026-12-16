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
import type { ContextType, RefObject } from 'react'
import type { ContextMenuItem, Project, Session } from '../../shared/bridge.ts'
import { StateMark } from '../components/state-mark.tsx'
import { displayState, stateWord } from '../format.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { CheckoutBadge } from './checkout-controls.tsx'
import type { InspectorNavigation } from './inspector-navigation.ts'
import type { currentStage } from './progress.ts'
import { styles } from './session-view-styles.ts'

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

/** Header bar for a session view or compact thread chrome (drawer / focus dialog). */
export function SessionTopbar({
  renameInputRef,
  draftName,
  renaming,
  session,
  project,
  lark,
  hideTitle,
  hideTopbar,
  backLabel,
  showStatusChip,
  activeFailure,
  stage,
  stopRunId,
  threadChrome,
  navigation,
  onBack,
  onDraftNameChange,
  onCommitRename,
  onCancelRename,
  onStartRename,
  onAskDelete,
  onStop,
  onOpenLarkChat,
}: {
  renameInputRef: RefObject<HTMLInputElement | null>
  draftName: string
  renaming: boolean
  session: Session
  project?: Project
  lark: boolean
  hideTitle: boolean
  hideTopbar: boolean
  backLabel: string
  showStatusChip: boolean
  activeFailure: boolean
  stage: ReturnType<typeof currentStage>
  stopRunId?: string
  threadChrome?: ThreadChrome
  navigation?: ContextType<typeof InspectorNavigation>
  onBack?: () => void
  onDraftNameChange: (value: string) => void
  onCommitRename: () => void
  onCancelRename: () => void
  onStartRename: () => void
  onAskDelete: (trigger: HTMLButtonElement) => void
  onStop: () => void
  onOpenLarkChat: () => void
}) {
  const state = displayState(session)
  const renameForm = (
    <form
      className={styles.renameForm}
      onSubmit={(event) => {
        event.preventDefault()
        onCommitRename()
      }}
    >
      <input
        ref={renameInputRef}
        type="text"
        aria-label="Session name"
        data-inline-rename="true"
        data-update-blocked="true"
        className={styles.renameInput}
        value={draftName}
        onChange={(event) => onDraftNameChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.key === 'Process') return
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onCancelRename()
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
    if (
      threadChrome.onToggleArchive &&
      (state !== 'unstarted' || session.archived)
    )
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
    if (choice === 'lark') onOpenLarkChat()
    else if (choice === 'rename') onStartRename()
    else if (choice === 'archive')
      threadChrome.onToggleArchive?.(!session.archived)
    else if (choice === 'changes') navigation?.openChanges(session.sessionId)
    else if (choice === 'delete') onAskDelete(trigger)
  }

  const threadMenu = !lark || Boolean(session.worktreeId && navigation)

  if (threadChrome) {
    return (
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
              data-state={state}
              data-failed={activeFailure ? 'true' : undefined}
            >
              <StateMark state={state} size={13} quiet={state === 'waiting'} />
              <span>{stateWord[state]}</span>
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
              onClick={onStop}
            >
              Stop
            </Button>
          ) : threadChrome.onToggleArchive &&
            state === 'done' &&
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
              onClick={onOpenLarkChat}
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
    )
  }

  if (hideTopbar) return null

  return (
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
            {session.isHub ? 'Main session' : session.task || 'New session'}
          </h3>
        ) : null}
        {!hideTitle && <CheckoutBadge session={session} />}
        {showStatusChip ? (
          <p
            className={styles.state}
            data-state={state}
            data-failed={activeFailure ? 'true' : undefined}
          >
            <StateMark state={state} quiet={state === 'waiting'} />
            <span>{stateWord[state]}</span>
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
            onClick={onOpenLarkChat}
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
              onClick={onStartRename}
            >
              <Pencil size={14} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Delete session"
              onClick={(event) => onAskDelete(event.currentTarget)}
            >
              <Trash2 size={14} aria-hidden="true" />
            </Button>
          </>
        ) : null}
        {stopRunId ? (
          <Button type="button" variant="secondary" size="sm" onClick={onStop}>
            Stop
          </Button>
        ) : null}
      </div>
    </div>
  )
}
