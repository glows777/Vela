/**
 * Fullscreen Thread Session Dialog (`⤢`):
 * `calc(100vw - 28px) x calc(100vh - 28px)` (`max-width: 1520px`, `16px` radius,
 * frosted backdrop, `Esc` closes back to Project) mounting REAL `<HerdrChatView />`
 * directly with ZERO duplicated Diff or Terminal UI.
 */

import { CheckCircle2, Loader2, RotateCcw, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { HerdrChatView } from '../herdr/herdr-chat-view.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { projectStyles as styles } from './project-styles.ts'
import {
  reopenProjectThreadV2,
  resolveProjectThreadV2,
  wakeProjectThreadV2,
} from './projects-actions.ts'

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

export function ThreadFullscreenDialog({
  projectSlug,
  thread,
  terminal,
  herdrSnapshot,
  isMac,
  onClose,
}: {
  projectSlug: string
  thread: ProjectThreadRef | null
  terminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  isMac: boolean
  onClose: () => void
}) {
  const { t } = useI18n()
  const [waking, setWaking] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [awaitingReopenTerminal, setAwaitingReopenTerminal] = useState(false)
  const [wakeError, setWakeError] = useState<string | null>(null)
  const attemptedWakeKeyRef = useRef<string | null>(null)
  const currentKeyRef = useRef<string | null>(null)
  const resolvedLocallyRef = useRef(false)
  const mountedRef = useRef(true)
  const open = thread !== null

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

  useEffect(() => {
    if (!threadId || !threadStatus) {
      attemptedWakeKeyRef.current = null
      currentKeyRef.current = null
      resolvedLocallyRef.current = false
      setWaking(false)
      setReopening(false)
      setAwaitingReopenTerminal(false)
      setWakeError(null)
      return
    }
    const attemptKey = `${projectSlug}:${threadId}`
    if (currentKeyRef.current !== attemptKey) {
      currentKeyRef.current = attemptKey
      resolvedLocallyRef.current = false
      setReopening(false)
      setAwaitingReopenTerminal(false)
      setWakeError(null)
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

    setWaking(true)
    setWakeError(null)
    void wakeProjectThreadV2(projectSlug, threadId)
      .catch((cause) => {
        if (mountedRef.current && currentKeyRef.current === attemptKey) {
          setWakeError(errorMessage(cause))
        }
      })
      .finally(() => {
        if (mountedRef.current && currentKeyRef.current === attemptKey) {
          setWaking(false)
        }
      })
  }, [
    projectSlug,
    threadId,
    threadStatus,
    threadWorktreeCleanedAt,
    terminalState,
    isSleeping,
  ])

  useEffect(() => {
    if (terminal) setAwaitingReopenTerminal(false)
  }, [terminal])

  if (!thread) return null

  const isDone = thread.status === 'done'
  const isWorktreeCleaned = isDone && Boolean(thread.worktreeCleanedAt)

  const handleResolve = async () => {
    const opKey = `${projectSlug}:${thread.id}`
    resolvedLocallyRef.current = true
    try {
      await resolveProjectThreadV2(projectSlug, thread.id)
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
    if (reopening) return
    const opKey = `${projectSlug}:${thread.id}`
    setReopening(true)
    setWakeError(null)
    try {
      await reopenProjectThreadV2(projectSlug, thread.id)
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

  const reopenButton = (
    <button
      type="button"
      className={styles.iconBtn}
      disabled={reopening}
      aria-label={t('projects.v2.thread.reopen')}
      title={t('projects.v2.thread.reopen')}
      data-fullscreen-reopen-btn={thread.id}
      onClick={() => void handleReopen()}
    >
      {reopening ? (
        <Loader2 size={15} className="animate-spin" aria-hidden="true" />
      ) : (
        <RotateCcw size={15} aria-hidden="true" />
      )}
    </button>
  )

  const extraTopbarControls = (
    <>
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
          aria-label={t('projects.v2.thread.resolve')}
          title={t('projects.v2.thread.resolve')}
          data-fullscreen-resolve-btn={thread.id}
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

  return (
    <div
      className={styles.fullscreenBackdrop}
      data-thread-fullscreen-backdrop="true"
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={t('projects.v2.fullscreen.closeAria')}
        className="fixed inset-0 border-0 bg-transparent p-0"
        onClick={onClose}
      />
      <div
        className={`relative z-10 ${styles.fullscreenDialog}`}
        role="dialog"
        aria-modal="true"
        aria-label={thread.title}
        data-overlay-layer="dialog"
        data-state="open"
        data-thread-fullscreen-dialog={thread.id}
      >
        {terminal ? (
          <div className="flex flex-1 flex-col min-h-0">
            {wakeError ? (
              <div
                className="flex flex-none items-center justify-between gap-2 px-4 py-2 border-b border-b-need-ring bg-need-soft text-accent-ink text-[12px]"
                role="alert"
                data-fullscreen-wake-error={thread.id}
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
            ) : null}
            <HerdrChatView
              terminal={terminal}
              snapshot={herdrSnapshot}
              herdrAppAvailable={herdrSnapshot?.herdrAppAvailable}
              isMac={isMac}
              foldLeadingForwardedPrompt
              allowShortcutsInDialog
              topbarExtraRight={extraTopbarControls}
              onRemoved={onClose}
            />
          </div>
        ) : (
          <div className="flex flex-1 flex-col min-h-0">
            <header className="flex flex-none items-center justify-between h-[52px] px-4 border-b border-b-hairline bg-canvas">
              <h2 className="m-0 text-[15px] font-semibold text-ink truncate">
                {thread.title}
              </h2>
              <div className="flex items-center gap-1 flex-none">
                {isDone ? reopenButton : null}
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label={t('projects.v2.fullscreen.closeAria')}
                  onClick={onClose}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            </header>
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted text-[13px]">
              {waking || reopening || awaitingReopenTerminal ? (
                <>
                  <Loader2
                    size={16}
                    className="animate-spin"
                    aria-hidden="true"
                  />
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
                    data-fullscreen-wake-error={thread.id}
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
                  data-fullscreen-worktree-cleaned={thread.id}
                >
                  <p className="m-0 leading-[1.5]">
                    {t('projects.v2.fullscreen.worktreeCleanedDesc')}
                  </p>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    data-fullscreen-reopen-cta={thread.id}
                    onClick={() => void handleReopen()}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>{t('projects.v2.thread.reopen')}</span>
                  </Button>
                </div>
              ) : (
                <p className="m-0">{t('projects.v2.fullscreen.unavailable')}</p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
