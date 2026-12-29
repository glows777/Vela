/**
 * Fullscreen Thread Dialog (`⤢`):
 * `calc(100vw - 28px) x calc(100vh - 28px)` (`max-width: 1520px`, `16px` radius,
 * frosted backdrop, `Esc` closes back to Project) featuring a restrained
 * `[ Messages | Session ]` switcher (`1A`):
 * - `Messages` (default): pure `Thread Message Log` (`ProjectMessageStream`)
 *   with verbatim Quoted Root Message banner, active PR/URL Subscription
 *   badges, `ThreadAskCard`, and Message Composer wired to `sendMessage`.
 * - `Session`: mounts REAL `<HerdrChatView />` directly with ZERO duplicated
 *   Diff or Terminal UI.
 */

import { CheckCircle2, RotateCcw, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { HerdrChatView } from '../herdr/herdr-chat-view.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { useRetainedDialogPresence } from './project-dialog-footer.tsx'
import {
  type ProjectConversationViewMode,
  ProjectMessageComposer,
  ProjectMessageModeSwitch,
  ProjectSubscriptionBadges,
} from './project-message-controls.tsx'
import { ProjectMessageStream } from './project-message-stream.tsx'
import { useProjectThreadMessages } from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'
import {
  reopenProjectThreadV2,
  resolveProjectThreadV2,
  wakeProjectThreadV2,
} from './projects-actions.ts'
import { splitProjectKey } from './projects-store.ts'
import { ThreadAskCard } from './thread-ask-card.tsx'

/**
 * Determines whether opening a Project thread (in-place drill-down or Fullscreen `⤢`)
 * should automatically invoke `wakeThread`. Cleaned `done` threads open history read-only
 * until explicitly reopened or steered; intact closed/sleeping threads auto-resume.
 */
export function shouldAutoWakeProjectThread({
  thread,
  terminal,
  sleeping,
}: {
  thread: Pick<ProjectThreadRef, 'id' | 'status' | 'worktreeCleanedAt'> | null
  terminal?: Pick<HerdrTerminal, 'state'>
  sleeping?: boolean
}): boolean {
  if (!thread) return false
  if (thread.status === 'done' && thread.worktreeCleanedAt) {
    return false
  }
  if (sleeping) return true
  if (!terminal) return true
  return terminal.state !== 'live'
}

/** Builds a synthetic finished `HerdrTerminal` shell for offline/cleaned thread transcript rendering. */
export function buildFallbackThreadTerminal(
  thread: Pick<
    ProjectThreadRef,
    | 'terminalAddress'
    | 'machine'
    | 'title'
    | 'worktreePath'
    | 'cwd'
    | 'engine'
    | 'createdAt'
  >,
): HerdrTerminal {
  return {
    address: thread.terminalAddress,
    machine: thread.machine,
    name: thread.title,
    title: thread.title,
    cwd: thread.worktreePath ?? thread.cwd ?? '',
    argv: [thread.engine],
    state: 'finished',
    created_ms: thread.createdAt,
    finished_ms: null,
    pid: null,
    cols: 80,
    rows: 24,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 0,
    reported: false,
    status: null,
    status_ms: null,
    parent: null,
    labels: {},
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: '',
    engine: thread.engine,
  }
}

export function runThreadAutoWake(opts: {
  projectSlug: string
  threadId: string
  attemptKey: string
  isCurrent: () => boolean
  setWaking: (waking: boolean) => void
  setError: (error: string | null) => void
}): void {
  opts.setWaking(true)
  opts.setError(null)
  void wakeProjectThreadV2(opts.projectSlug, opts.threadId)
    .catch((cause) => {
      if (opts.isCurrent()) opts.setError(errorMessage(cause))
    })
    .finally(() => {
      if (opts.isCurrent()) opts.setWaking(false)
    })
}

export function ThreadFullscreenDialog({
  projectSlug,
  isRemoteProject = false,
  isRemoteOffline = false,
  thread,
  terminal,
  herdrSnapshot,
  isMac,
  onClose,
}: {
  projectSlug: string
  isRemoteProject?: boolean
  isRemoteOffline?: boolean
  thread: ProjectThreadRef | null
  terminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  isMac: boolean
  onClose: () => void
}) {
  const { t } = useI18n()
  const isRemote = isRemoteProject || splitProjectKey(projectSlug).isRemote
  const [viewMode, setViewMode] =
    useState<ProjectConversationViewMode>('messages')
  const [waking, setWaking] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [awaitingReopenTerminal, setAwaitingReopenTerminal] = useState(false)
  const [wakeError, setWakeError] = useState<string | null>(null)
  const attemptedWakeKeyRef = useRef<string | null>(null)
  const currentKeyRef = useRef<string | null>(null)
  const resolvedLocallyRef = useRef(false)
  const mountedRef = useRef(true)
  const {
    open,
    present,
    activeValue: activeThread,
    contentRef,
  } = useRetainedDialogPresence(thread)
  const [retainedTerminal, setRetainedTerminal] = useState<
    HerdrTerminal | undefined
  >(terminal)
  if (open && terminal !== retainedTerminal) {
    setRetainedTerminal(terminal)
  } else if (!open && !present && retainedTerminal !== undefined) {
    setRetainedTerminal(undefined)
  }
  const activeTerminal = open ? terminal : retainedTerminal

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useOverlayLayer({
    id: 'project-thread-fullscreen-dialog',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    onDismiss: onClose,
  })

  const threadId = thread?.id ?? null
  const threadStatus = thread?.status ?? null
  const threadWorktreeCleanedAt = thread?.worktreeCleanedAt
  const terminalState = terminal?.state
  const isSleeping = Boolean(
    thread && herdrSnapshot?.sleeping?.[thread.terminalAddress],
  )

  const threadMessages = useProjectThreadMessages(
    projectSlug,
    activeThread,
    open && !isRemoteOffline,
  )

  useEffect(() => {
    if (!threadId || !threadStatus) {
      attemptedWakeKeyRef.current = null
      currentKeyRef.current = null
      resolvedLocallyRef.current = false
      return
    }
    const attemptKey = `${projectSlug}:${threadId}`
    if (currentKeyRef.current !== attemptKey) {
      currentKeyRef.current = attemptKey
      resolvedLocallyRef.current = false
      setViewMode('messages')
      setWaking(false)
      setReopening(false)
      setAwaitingReopenTerminal(false)
      setWakeError(null)
    }
    if (isRemoteOffline) {
      setWaking(false)
      return
    }
    if (resolvedLocallyRef.current) return
    if (attemptedWakeKeyRef.current === attemptKey) return
    const shouldWake = shouldAutoWakeProjectThread({
      thread: {
        id: threadId,
        status: threadStatus,
        ...(threadWorktreeCleanedAt !== undefined
          ? { worktreeCleanedAt: threadWorktreeCleanedAt }
          : {}),
      },
      terminal: terminalState ? { state: terminalState } : undefined,
      sleeping: isSleeping,
    })
    attemptedWakeKeyRef.current = attemptKey
    if (!shouldWake) {
      setWaking(false)
      setWakeError(null)
      return
    }

    runThreadAutoWake({
      projectSlug,
      threadId,
      attemptKey,
      isCurrent: () =>
        mountedRef.current && currentKeyRef.current === attemptKey,
      setWaking,
      setError: setWakeError,
    })
  }, [
    projectSlug,
    isRemoteOffline,
    threadId,
    threadStatus,
    threadWorktreeCleanedAt,
    terminalState,
    isSleeping,
  ])

  useEffect(() => {
    if (open || present) return
    setViewMode('messages')
    setWaking(false)
    setReopening(false)
    setAwaitingReopenTerminal(false)
    setWakeError(null)
  }, [open, present])

  useEffect(() => {
    if (terminal) setAwaitingReopenTerminal(false)
  }, [terminal])

  if (!present || !activeThread) return null

  const isDone = activeThread.status === 'done'
  const isWorktreeCleaned = isDone && Boolean(activeThread.worktreeCleanedAt)

  const handleResolve = async () => {
    if (isRemoteOffline) return
    const opKey = `${projectSlug}:${activeThread.id}`
    resolvedLocallyRef.current = true
    try {
      await resolveProjectThreadV2(projectSlug, activeThread.id)
      if (mountedRef.current && currentKeyRef.current === opKey) {
        onClose()
      }
    } catch (cause) {
      if (mountedRef.current && currentKeyRef.current === opKey) {
        resolvedLocallyRef.current = false
        setWakeError(errorMessage(cause))
      }
    }
  }

  const handleReopen = async () => {
    if (isRemoteOffline || reopening) return
    const opKey = `${projectSlug}:${activeThread.id}`
    setReopening(true)
    setWakeError(null)
    try {
      await reopenProjectThreadV2(projectSlug, activeThread.id)
      if (mountedRef.current && currentKeyRef.current === opKey) {
        setAwaitingReopenTerminal(true)
      }
    } catch (cause) {
      if (mountedRef.current && currentKeyRef.current === opKey) {
        setAwaitingReopenTerminal(false)
        setWakeError(errorMessage(cause))
      }
    } finally {
      if (mountedRef.current && currentKeyRef.current === opKey) {
        setReopening(false)
      }
    }
  }

  const modeSwitcher = (
    <ProjectMessageModeSwitch
      value={viewMode}
      onChange={setViewMode}
      dataAttr={`fullscreen:${activeThread.id}`}
    />
  )

  const reopenButton = (
    <button
      type="button"
      className={styles.iconBtn}
      disabled={isRemoteOffline || reopening}
      aria-label={t('projects.v2.thread.reopen')}
      title={t('projects.v2.thread.reopen')}
      data-fullscreen-reopen-btn={activeThread.id}
      onClick={() => void handleReopen()}
    >
      {reopening ? (
        <StatusMark state="loading" size={14} />
      ) : (
        <RotateCcw size={15} aria-hidden="true" />
      )}
    </button>
  )

  const extraTopbarControls = (
    <>
      {modeSwitcher}
      <span
        className="h-3.5 w-px flex-none bg-hairline mx-0.5"
        aria-hidden="true"
      />
      {isDone ? (
        reopenButton
      ) : (
        <button
          type="button"
          className={styles.iconBtn}
          disabled={isRemoteOffline}
          aria-label={t('projects.v2.thread.resolve')}
          title={t('projects.v2.thread.resolve')}
          data-fullscreen-resolve-btn={activeThread.id}
          onClick={() => void handleResolve()}
        >
          <CheckCircle2 size={15} aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={t('projects.v2.fullscreen.closeAria')}
        title={t('projects.v2.fullscreen.closeAria')}
        data-fullscreen-close-btn="true"
        onClick={onClose}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </>
  )

  const wakeErrorBar = wakeError ? (
    <div
      className="flex flex-none items-center justify-between gap-2 px-4 py-2 border-b border-b-need-ring bg-need-soft text-accent-ink text-[12px]"
      role="alert"
      data-fullscreen-wake-error={activeThread.id}
    >
      <span className="min-w-0 truncate">{wakeError}</span>
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={t('common.action.dismiss')}
        onClick={() => setWakeError(null)}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  ) : null

  return (
    <>
      <div
        className={styles.fullscreenBackdrop}
        data-state={open ? 'open' : 'closed'}
        data-thread-fullscreen-backdrop="true"
        aria-hidden="true"
        onClick={open ? onClose : undefined}
      />
      <div className={styles.fullscreenStage}>
        <div
          ref={contentRef}
          className={styles.fullscreenDialog}
          role="dialog"
          aria-modal="true"
          aria-hidden={!open || undefined}
          inert={!open}
          aria-label={activeThread.title}
          data-overlay-layer="dialog"
          data-state={open ? 'open' : 'closed'}
          data-thread-fullscreen-dialog={activeThread.id}
          data-fullscreen-mode={viewMode}
        >
          {viewMode === 'messages' ? (
            <div className="flex flex-1 flex-col min-h-0">
              <header className="flex flex-none items-center justify-between gap-3 h-[52px] px-4 border-b border-b-hairline bg-canvas">
                <div className="flex items-center gap-2.5 min-w-0">
                  <AgentIcon engine={activeThread.engine} size={15} />
                  <h2 className="m-0 text-[15px] font-semibold text-ink truncate">
                    {activeThread.title}
                  </h2>
                  <ProjectSubscriptionBadges
                    threadId={activeThread.id}
                    subscriptions={threadMessages.subscriptions}
                  />
                </div>
                <div className="flex items-center gap-1 flex-none">
                  {extraTopbarControls}
                </div>
              </header>

              {wakeErrorBar}

              <ProjectMessageStream
                projectSlug={projectSlug}
                target={activeThread.id}
                messages={threadMessages.feed.messages}
                hasMore={threadMessages.feed.hasMore}
                loading={threadMessages.feed.loading}
                loadingEarlier={threadMessages.feed.loadingEarlier}
                loaded={threadMessages.feed.loaded}
                error={threadMessages.feed.error}
                quotedRoot={threadMessages.quotedRoot}
                onOpenSession={() => setViewMode('session')}
                onLoadEarlier={threadMessages.loadEarlier}
                onSendFollowUp={
                  isRemoteOffline ? undefined : threadMessages.sendMessage
                }
                legacySessionHint={
                  threadMessages.feed.loaded &&
                  threadMessages.feed.messages.length === 0
                    ? t('projects.v3.messages.legacyThreadHint')
                    : null
                }
              />

              <div className="flex-none max-w-[720px] w-full mx-auto px-6 pb-2 empty:hidden">
                <ThreadAskCard
                  projectSlug={projectSlug}
                  thread={activeThread}
                  terminal={activeTerminal}
                  onOpenFullSession={() => setViewMode('session')}
                />
              </div>

              <ProjectMessageComposer
                key={`fullscreen:${activeThread.id}`}
                draftKey={`${projectSlug}:${activeThread.id}`}
                placeholder={t('projects.v3.messages.sendPlaceholderThread')}
                sendAria={t('projects.v3.messages.sendAria')}
                disabled={isRemoteOffline || reopening}
                inputDataAttr={`fullscreen:${activeThread.id}`}
                sendDataAttr={`fullscreen:${activeThread.id}`}
                statusSlot={
                  isWorktreeCleaned ? (
                    <div
                      className="flex items-center justify-between gap-2 px-1 text-[12px] text-muted"
                      data-fullscreen-worktree-cleaned={activeThread.id}
                    >
                      <span>{t('projects.v2.thread.worktreeCleanedHint')}</span>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={isRemoteOffline || reopening}
                        data-fullscreen-reopen-cta={activeThread.id}
                        onClick={() => void handleReopen()}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        <span>{t('projects.v2.thread.reopen')}</span>
                      </Button>
                    </div>
                  ) : undefined
                }
                onSend={threadMessages.sendMessage}
                footerRight={
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-muted">
                    <AgentIcon engine={activeThread.engine} size={12} />
                    <span>{agentDisplayName(activeThread.engine)}</span>
                  </span>
                }
              />
            </div>
          ) : activeTerminal ? (
            <div className="flex flex-1 flex-col min-h-0">
              {wakeErrorBar}
              <HerdrChatView
                terminal={activeTerminal}
                snapshot={herdrSnapshot}
                herdrAppAvailable={
                  isRemote || isBridgeTerminalAddress(activeTerminal.address)
                    ? false
                    : herdrSnapshot?.herdrAppAvailable
                }
                isMac={isMac}
                foldLeadingForwardedPrompt
                allowShortcutsInDialog
                shortcutsDisabled={!open}
                topbarExtraRight={extraTopbarControls}
                onRemoved={onClose}
              />
            </div>
          ) : (
            <div className="flex flex-1 flex-col min-h-0">
              <header className="flex flex-none items-center justify-between h-[52px] px-4 border-b border-b-hairline bg-canvas">
                <h2 className="m-0 text-[15px] font-semibold text-ink truncate">
                  {activeThread.title}
                </h2>
                <div className="flex items-center gap-1 flex-none">
                  {extraTopbarControls}
                </div>
              </header>
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted text-[13px]">
                {waking || reopening || awaitingReopenTerminal ? (
                  <>
                    <StatusMark state="loading" size={16} />
                    <span>
                      {reopening || awaitingReopenTerminal
                        ? t('projects.v2.thread.reopening')
                        : t('projects.v2.fullscreen.waking')}
                    </span>
                  </>
                ) : wakeError ? (
                  <>
                    <p
                      className="m-0 text-accent-ink"
                      role="alert"
                      data-fullscreen-wake-error={activeThread.id}
                    >
                      {wakeError}
                    </p>
                    <Button variant="secondary" size="sm" onClick={onClose}>
                      {t('common.dialog.close')}
                    </Button>
                  </>
                ) : isWorktreeCleaned ? (
                  <div
                    className="flex flex-col items-center gap-3 max-w-[380px]"
                    data-fullscreen-worktree-cleaned={activeThread.id}
                  >
                    <p className="m-0 leading-[1.5]">
                      {t('projects.v2.fullscreen.worktreeCleanedDesc')}
                    </p>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={isRemoteOffline || reopening}
                      data-fullscreen-reopen-cta={activeThread.id}
                      onClick={() => void handleReopen()}
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                      <span>{t('projects.v2.thread.reopen')}</span>
                    </Button>
                  </div>
                ) : (
                  <p className="m-0">
                    {t('projects.v2.fullscreen.unavailable')}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  )
}
