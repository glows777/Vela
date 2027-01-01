/**
 * Manual worktree cleanup preview dialog for `Done` Projects threads,
 * reusing Herdr's `WorktreeInspectionSummaryCard` and `WorktreeCleanupRemovalOptions`.
 */

import { useEffect, useRef, useState } from 'react'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import { getHerdrBridge } from '../conversation-chrome/bridge.ts'
import {
  WorktreeCleanupRemovalOptions,
  WorktreeInspectionSummaryCard,
} from '../conversation-chrome/worktree-cleanup-parts.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { useRetainedDialogPresence } from './project-dialog-footer.tsx'
import { cleanupProjectThreadWorktree } from './projects-actions.ts'

const MISSING_WORKTREE_RE = /^Worktree path does not exist:/i

type InspectState = {
  threadId: string | null
  loading: boolean
  inspection: HerdrWorktreeInspection | null
  inspectError: string | null
  inspectUnavailable: boolean
}

const EMPTY_INSPECT: InspectState = {
  threadId: null,
  loading: false,
  inspection: null,
  inspectError: null,
  inspectUnavailable: false,
}

const SKIP_REASON_KEYS = {
  in_use: 'projects.worktreeCleanup.errorInUse',
  unmanaged_worktree: 'projects.worktreeCleanup.errorUnmanaged',
  dirty: 'projects.worktreeCleanup.errorDirty',
  unmerged: 'projects.worktreeCleanup.errorUnmerged',
  thread_not_done: 'projects.worktreeCleanup.errorNotDone',
} as const

type SkipReasonKey = keyof typeof SKIP_REASON_KEYS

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
  const [inspectState, setInspectState] = useState<InspectState>(EMPTY_INSPECT)
  const [deleteBranch, setDeleteBranch] = useState(true)
  const [confirmForce, setConfirmForce] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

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
    if (open && threadStatus !== 'done') setConfirmForce(false)
  }, [open, threadStatus])

  useEffect(() => {
    if (!threadId) return
    setDeleteBranch(true)
    setConfirmForce(false)
    setSubmitting(false)
    setSubmitError(null)
    if (!worktreePath) {
      setInspectState({ ...EMPTY_INSPECT, threadId })
      return
    }
    const inspect = getHerdrBridge()?.inspectWorktree
    if (!inspect) {
      setInspectState({ ...EMPTY_INSPECT, threadId, inspectUnavailable: true })
      return
    }
    let cancelled = false
    setInspectState({ ...EMPTY_INSPECT, threadId, loading: true })
    void inspect({ machine, worktreePath })
      .then((inspection) => {
        if (cancelled) return
        setInspectState({ ...EMPTY_INSPECT, threadId, inspection })
        setDeleteBranch(Boolean(inspection.safeToRemove))
      })
      .catch((cause) => {
        if (!cancelled) {
          setInspectState({
            ...EMPTY_INSPECT,
            threadId,
            inspectError: errorMessage(cause),
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [threadId, worktreePath, machine])

  useEffect(() => {
    if (open || present) return
    setInspectState(EMPTY_INSPECT)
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
  const confirmDisabled =
    !activeThread ||
    submitting ||
    loading ||
    !(
      isThreadDone &&
      (isAlreadyMissing || Boolean(isWorktree && inspection))
    ) ||
    (needsForce && !confirmForce)

  const handleConfirm = async () => {
    if (!activeThread || confirmDisabled) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const res = await cleanupProjectThreadWorktree(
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
            ...EMPTY_INSPECT,
            threadId: activeThread.id,
            inspection: res.inspection,
          })
          setConfirmForce(false)
          setDeleteBranch(Boolean(res.inspection.safeToRemove))
        }
        const key =
          res.reason in SKIP_REASON_KEYS
            ? SKIP_REASON_KEYS[res.reason as SkipReasonKey]
            : undefined
        setSubmitError(
          key
            ? t(key)
            : res.error ||
                t('projects.worktreeCleanup.errorGeneric', {
                  reason: res.reason,
                }),
        )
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
        title={t('projects.worktreeCleanup.title')}
        description={t('projects.worktreeCleanup.desc', {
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
              {t('projects.worktreeCleanup.errorNotDone')}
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
              {t('projects.worktreeCleanup.alreadyMissingHint')}
            </p>
          ) : hasInspectFailure ? (
            <p
              className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
              role="alert"
              data-project-worktree-inspect-error={activeThread?.id ?? ''}
            >
              {inspectUnavailable
                ? t('projects.worktreeCleanup.inspectUnavailable')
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
              {t('projects.worktreeCleanup.errorUnmanaged')}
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
              {t('projects.worktreeCleanup.confirmButton')}
            </Button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  )
}
