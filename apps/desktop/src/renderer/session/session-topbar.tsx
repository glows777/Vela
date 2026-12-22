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
import { type ContextType, type RefObject, useId } from 'react'
import type { ContextMenuItem, Project, Session } from '../../shared/bridge.ts'
import { StateMark } from '../components/state-mark.tsx'
import { displayState, formatStateWord } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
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
  const { locale, t } = useI18n()
  const renameId = useId()
  useOverlayLayer({
    id: `session-inline-rename-${renameId}`,
    kind: 'inline-edit',
    active: renaming,
    blocksAppShortcuts: false,
    onDismiss: onCancelRename,
  })
  const state = displayState(session)
  const renameForm = (
    <form
      className={styles.renameForm}
      data-inline-rename="true"
      onSubmit={(event) => {
        event.preventDefault()
        onCommitRename()
      }}
    >
      <input
        ref={renameInputRef}
        type="text"
        aria-label={t('chat.topbar.sessionNameAria')}
        data-update-blocked="true"
        className={styles.renameInput}
        value={draftName}
        onChange={(event) => onDraftNameChange(event.target.value)}
      />
      <Button type="submit" size="sm" variant="secondary">
        {t('common.action.save')}
      </Button>
    </form>
  )

  const openThreadMenu = async (trigger: HTMLButtonElement) => {
    if (!threadChrome) return
    const items: ContextMenuItem[] = []
    if (lark && project)
      items.push({ id: 'lark', label: t('chat.topbar.openGroupInLark') })
    if (!lark)
      items.push({ id: 'rename', label: t('chat.topbar.renameSession') })
    if (
      threadChrome.onToggleArchive &&
      (state !== 'unstarted' || session.archived)
    )
      items.push({
        id: 'archive',
        label: session.archived
          ? t('chat.threads.reopenThread')
          : t('chat.threads.resolveThread'),
      })
    if (session.worktreeId && navigation)
      items.push({ id: 'changes', label: t('chat.topbar.showChanges') })
    if (!lark) {
      items.push({ type: 'separator' })
      items.push({ id: 'delete', label: t('chat.topbar.deleteSession') })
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
              aria-label={t('chat.threads.backToThreads')}
              title={t('chat.threads.title')}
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
              title={session.task || t('common.session.newThread')}
            >
              {session.task || t('common.session.newThread')}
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
              <span>{formatStateWord(state, locale)}</span>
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
              {t('common.action.stop')}
            </Button>
          ) : threadChrome.onToggleArchive &&
            state === 'done' &&
            !session.archived ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label={t('chat.threads.resolveThread')}
              onClick={() => threadChrome.onToggleArchive?.(true)}
            >
              {t('chat.threads.resolve')}
            </Button>
          ) : null}
          {lark && project ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t('chat.topbar.openGroupInLark')}
              title={t('chat.topbar.openGroupInLark')}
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
              aria-label={t('chat.threads.contextExpand')}
              title={t('common.action.expand')}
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
              aria-label={t('chat.topbar.threadActions')}
              title={t('common.action.more')}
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
            {session.isHub
              ? t('common.session.main')
              : session.task || t('common.session.new')}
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
            <span>{formatStateWord(state, locale)}</span>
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
            {t('chat.topbar.openGroupInLark')}
          </Button>
        ) : null}
        {!lark && !session.isHub && !renaming ? (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t('chat.topbar.renameSession')}
              onClick={onStartRename}
            >
              <Pencil size={14} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t('chat.topbar.deleteSession')}
              onClick={(event) => onAskDelete(event.currentTarget)}
            >
              <Trash2 size={14} aria-hidden="true" />
            </Button>
          </>
        ) : null}
        {stopRunId ? (
          <Button type="button" variant="secondary" size="sm" onClick={onStop}>
            {t('common.action.stop')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
