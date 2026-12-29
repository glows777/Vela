/**
 * Manual worktree cleanup preview dialog for `Done` Projects v2 threads.
 *
 * Reuses `WorktreeInspectionSummaryCard` and `WorktreeCleanupRemovalOptions`
 * from Herdr's `WorktreeCleanupDialog` so Projects and Herdr share one calm
 * Mono preview and destructive `--force` confirmation bar, while executing
 * through `projects.cleanupWorktree` (keeping `threads.json` and transcript
 * history intact for transparent same-path Reopen).
 */

import { useEffect, useRef, useState } from 'react'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'
import {
  WorktreeCleanupRemovalOptions,
  WorktreeInspectionSummaryCard,
} from '../herdr/worktree-cleanup-dialog.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { useRetainedDialogPresence } from './project-dialog-footer.tsx'
import { cleanupProjectThreadWorktreeV2 } from './projects-actions.ts'

const MISSING_WORKTREE_RE = /^Worktree path does not exist:/i

function formatCleanupSkipReason(
  reason: string,
  detail: string | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (reason === 'in_use') {
    return t('projects.v2.worktreeCleanup.errorInUse')
  }
  if (reason === 'unmanaged_worktree') {
    return t('projects.v2.worktreeCleanup.errorUnmanaged')
  }
  if (reason === 'dirty') {
    return t('projects.v2.worktreeCleanup.errorDirty')
  }
  if (reason === 'unmerged') {
    return t('projects.v2.worktreeCleanup.errorUnmerged')
  }
  if (reason === 'thread_not_done') {
    return t('projects.v2.worktreeCleanup.errorNotDone')
  }
  return detail || t('projects.v2.worktreeCleanup.errorGeneric', { reason })
}

export function ProjectThreadWorktreeCleanupDialog({
  projectSlug,
  thread,
  homeDir,
  onClose,
  onCleaned,
}: {
  projectSlug: string
  thread: ProjectThreadRef | null
  homeDir?: string
  onClose: () => void
  onCleaned?: () => void
}) {
  const { t } = useI18n()
  const cancelBtnRef = useRef<HTMLButtonElement>(null)
  const [inspectState, setInspectState] = useState<{
    threadId: string | null
    loading: boolean
    inspection: HerdrWorktreeInspection | null
    inspectError: string | null
    inspectUnavailable: boolean
  }>({
    threadId: null,
    loading: false,
    inspection: null,
    inspectError: null,
    inspectUnavailable: false,
  })
  const [deleteBranch, setDeleteBranch] = useState(true)
  const [confirmForce, setConfirmForce] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  // Strictly outlive `<DialogContent>`'s internal `125ms` presence timer so the
  // settled card never swaps to an unmanaged-error alert while fading out.
  const {
    open,
    present,
    activeValue: activeThread,
  } = useRetainedDialogPresence(thread, 180)
  const threadId = thread?.id ?? null
  const threadStatus = thread?.status ?? null
  const worktreePath = thread?.worktreePath?.trim() ?? ''
  const machine = thread?.machine ?? null

  useEffect(() => {
    if (open && threadStatus !== 'done') {
      setConfirmForce(false)
    }
  }, [open, threadStatus])

  useEffect(() => {
    if (!threadId) return
    if (!worktreePath) {
      setInspectState({
        threadId,
        loading: false,
        inspection: null,
        inspectError: null,
        inspectUnavailable: false,
      })
      setDeleteBranch(true)
      setConfirmForce(false)
      setSubmitting(false)
      setSubmitError(null)
      return
    }
    let cancelled = false
    setInspectState({
      threadId,
      loading: true,
      inspection: null,
      inspectError: null,
      inspectUnavailable: false,
    })
    setDeleteBranch(true)
    setConfirmForce(false)
    setSubmitting(false)
    setSubmitError(null)

    const inspect = getHerdrBridge()?.inspectWorktree
    if (!inspect) {
      setInspectState({
        threadId,
        loading: false,
        inspection: null,
        inspectError: null,
        inspectUnavailable: true,
      })
      return
    }
    void inspect({ machine, worktreePath })
      .then((res) => {
        if (cancelled) return
        setInspectState({
          threadId,
          loading: false,
          inspection: res,
          inspectError: null,
          inspectUnavailable: false,
        })
        setDeleteBranch(Boolean(res.safeToRemove))
      })
      .catch((cause) => {
        if (cancelled) return
        setInspectState({
          threadId,
          loading: false,
          inspection: null,
          inspectError: errorMessage(cause),
          inspectUnavailable: false,
        })
      })
    return () => {
      cancelled = true
    }
  }, [threadId, worktreePath, machine])

  useEffect(() => {
    if (open || present) return
    setInspectState({
      threadId: null,
      loading: false,
      inspection: null,
      inspectError: null,
      inspectUnavailable: false,
    })
    setDeleteBranch(true)
    setConfirmForce(false)
    setSubmitting(false)
    setSubmitError(null)
  }, [open, present])

  const stateMatches =
    activeThread !== null && inspectState.threadId === activeThread.id
  const loading = stateMatches
    ? inspectState.loading
    : Boolean(open && worktreePath)
  const inspection = stateMatches ? inspectState.inspection : null
  const inspectError = stateMatches ? inspectState.inspectError : null
  const inspectUnavailable = stateMatches && inspectState.inspectUnavailable
  const isThreadDone = activeThread?.status === 'done'
  const isAlreadyMissing = Boolean(
    inspectError && MISSING_WORKTREE_RE.test(inspectError),
  )
  const hasInspectFailure =
    inspectUnavailable || (Boolean(inspectError) && !isAlreadyMissing)
  const isWorktree = Boolean(inspection?.isWorktree)
  const canDeleteBranch = Boolean(
    isWorktree &&
      inspection?.branchName &&
      inspection.branchName !== inspection.defaultBranch,
  )
  const needsForce = Boolean(
    isWorktree && inspection && !inspection.safeToRemove,
  )
  const canConfirm =
    isThreadDone && (isAlreadyMissing || Boolean(isWorktree && inspection))
  const confirmDisabled =
    !activeThread ||
    submitting ||
    loading ||
    !canConfirm ||
    (needsForce && !confirmForce)

  const handleConfirm = async () => {
    if (!activeThread || confirmDisabled) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const res = await cleanupProjectThreadWorktreeV2(
        projectSlug,
        activeThread.id,
        {
          deleteBranch: Boolean(canDeleteBranch && deleteBranch),
          ...(needsForce && confirmForce ? { force: true } : {}),
        },
      )
      if (!res.cleaned) {
        if (res.inspection) {
          setInspectState({
            threadId: activeThread.id,
            loading: false,
            inspection: res.inspection,
            inspectError: null,
            inspectUnavailable: false,
          })
          setConfirmForce(false)
          setDeleteBranch(Boolean(res.inspection.safeToRemove))
        }
        setSubmitError(formatCleanupSkipReason(res.reason, res.error, t))
        setSubmitting(false)
        return
      }
      setSubmitting(false)
      onClose()
      onCleaned?.()
    } catch (cause) {
      setSubmitError(errorMessage(cause))
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && !submitting && onClose()}
    >
      <DialogContent
        title={t('projects.v2.worktreeCleanup.title')}
        description={t('projects.v2.worktreeCleanup.desc', {
          title: activeThread?.title ?? '',
        })}
        className="w-[min(480px,calc(100vw-32px))]"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          cancelBtnRef.current?.focus()
        }}
      >
        <div
          className="flex flex-col gap-3"
          data-project-worktree-cleanup-dialog={activeThread?.id ?? ''}
        >
          {!isThreadDone ? (
            <p
              className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
              role="alert"
              data-project-worktree-not-done={activeThread?.id ?? ''}
            >
              {t('projects.v2.worktreeCleanup.errorNotDone')}
            </p>
          ) : loading ? (
            <div
              className="flex items-center gap-2 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas px-3 py-2.5 text-[length:var(--vela-text-xs)] text-muted"
              role="status"
            >
              <StatusMark state="loading" size={13} />
              <span>{t('herdr.worktree.cleanup.checking')}</span>
            </div>
          ) : isAlreadyMissing ? (
            <p
              className="m-0 text-[length:var(--vela-text-xs)] text-muted"
              data-project-worktree-already-missing={activeThread?.id ?? ''}
            >
              {t('projects.v2.worktreeCleanup.alreadyMissingHint')}
            </p>
          ) : hasInspectFailure ? (
            <p
              className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
              role="alert"
              data-project-worktree-inspect-error={activeThread?.id ?? ''}
            >
              {inspectUnavailable
                ? t('projects.v2.worktreeCleanup.inspectUnavailable')
                : t('herdr.worktree.cleanup.inspectError', {
                    error: inspectError ?? '',
                  })}
            </p>
          ) : isWorktree && inspection ? (
            <>
              <WorktreeInspectionSummaryCard
                inspection={inspection}
                homeDir={homeDir}
              />

              <div className="flex flex-col gap-2">
                <WorktreeCleanupRemovalOptions
                  branchName={inspection.branchName}
                  showDeleteBranch={canDeleteBranch}
                  deleteBranch={deleteBranch}
                  onDeleteBranchChange={setDeleteBranch}
                  needsForce={needsForce}
                  confirmForce={confirmForce}
                  onConfirmForceChange={setConfirmForce}
                  disabled={submitting}
                />
              </div>
            </>
          ) : (
            <p
              className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
              role="alert"
            >
              {t('projects.v2.worktreeCleanup.errorUnmanaged')}
            </p>
          )}

          {submitError ? (
            <p
              className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
              role="alert"
              data-project-worktree-cleanup-error={activeThread?.id ?? ''}
            >
              {submitError}
            </p>
          ) : null}

          <footer className="flex justify-end gap-2 pt-1">
            <Button
              ref={cancelBtnRef}
              type="button"
              variant="secondary"
              disabled={submitting}
              onClick={onClose}
            >
              {t('common.action.cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              loading={submitting}
              disabled={confirmDisabled}
              data-project-worktree-cleanup-confirm="true"
              onClick={() => void handleConfirm()}
            >
              {t('projects.v2.worktreeCleanup.confirmButton')}
            </Button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  )
}
