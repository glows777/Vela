/**
 * Safe Mono worktree cleanup preview dialog and controller hook for closing (`kill`),
 * archiving (`archive`), or removing (`rm`) Herdr terminals.
 *
 * Safety invariants:
 * - Shows worktree path, branch name, dirty files, unpushed commits, and `Landed` status.
 * - Defaults to keeping the worktree; removing it is explicit opt-in.
 * - When dirty or unmerged (`!safeToRemove`), displays an explicit warning and requires
 *   checking the destructive confirmation checkbox before enabling removal (`force: true`).
 * - Passes `force: true` ONLY when `!inspection.safeToRemove && confirmForce`.
 */

import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import {
  WorktreeCleanupRemovalOptions,
  WorktreeInspectionSummaryCard,
} from '../conversation-chrome/worktree-cleanup-parts.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { MacCheckboxTile } from '../ui/mac-checkbox-tile.tsx'
import { getHerdrBridge } from './herdr-store.ts'
import { terminalWorktreeCwd } from './use-sidebar-worktree-status.ts'

export type WorktreeCleanupAction = 'kill' | 'archive' | 'rm'

export type WorktreeCleanupRequest = {
  action: WorktreeCleanupAction
  terminal: HerdrTerminal
  title: string
  dependentChildCount?: number
  trigger?: HTMLButtonElement | null
}

type ActiveCleanupState = WorktreeCleanupRequest & {
  loading: boolean
  inspection: HerdrWorktreeInspection | null
  inspectError: string | null
}

async function executeTerminalLifecycleAction(
  action: WorktreeCleanupAction,
  address: string,
): Promise<void> {
  const bridge = getHerdrBridge()
  if (!bridge) return
  if (action === 'kill') {
    await bridge.kill(address)
  } else if (action === 'archive') {
    if (!bridge.archiveTerminal) return
    await bridge.archiveTerminal(address)
  } else {
    await bridge.rm(address)
  }
}

/**
 * Coordinates safe close / archive / remove with live `inspectWorktree` probing:
 * - For `archive` and `rm`: executes directly when the terminal is NOT in a worktree,
 *   opening `WorktreeCleanupDialog` only when `inspection.isWorktree === true`.
 * - For `kill`: opens `WorktreeCleanupDialog` immediately (preserving close confirmation)
 *   and enriches it with worktree preview & cleanup options when `isWorktree === true`.
 */
export function useHerdrWorktreeCleanup({
  onError,
  onCompleted,
}: {
  onError?: (message: string) => void
  onCompleted?: (action: WorktreeCleanupAction, address: string) => void
}) {
  const [active, setActive] = useState<ActiveCleanupState | null>(null)
  const [probingAddress, setProbingAddress] = useState<string | null>(null)
  const seqRef = useRef(0)

  useEffect(
    () => () => {
      seqRef.current += 1
    },
    [],
  )

  const cancel = useCallback(() => {
    seqRef.current += 1
    setActive(null)
    setProbingAddress(null)
  }, [])

  const requestAction = useCallback(
    async (req: WorktreeCleanupRequest) => {
      const bridge = getHerdrBridge()
      if (!bridge) return
      const cwd = terminalWorktreeCwd(req.terminal)
      const inspect = bridge.inspectWorktree
      const seq = ++seqRef.current

      if (req.action === 'kill') {
        const shouldInspect = Boolean(inspect && cwd)
        setActive({
          ...req,
          loading: shouldInspect,
          inspection: null,
          inspectError: null,
        })
        if (!shouldInspect || !inspect) return
        try {
          const inspection = await inspect({
            machine: req.terminal.machine,
            worktreePath: cwd,
          })
          if (seqRef.current !== seq) return
          setActive((prev) =>
            prev ? { ...prev, loading: false, inspection } : null,
          )
        } catch (cause) {
          if (seqRef.current !== seq) return
          setActive((prev) =>
            prev
              ? { ...prev, loading: false, inspectError: errorMessage(cause) }
              : null,
          )
        }
        return
      }

      // `archive` or `rm`: inspect first so non-worktree terminals have zero extra modal friction.
      setProbingAddress(req.terminal.address)
      let inspection: HerdrWorktreeInspection | null = null
      if (inspect && cwd) {
        try {
          inspection = await inspect({
            machine: req.terminal.machine,
            worktreePath: cwd,
          })
        } catch {
          inspection = null
        }
      }
      if (seqRef.current !== seq) return
      setProbingAddress(null)

      if (inspection?.isWorktree) {
        setActive({
          ...req,
          loading: false,
          inspection,
          inspectError: null,
        })
        return
      }

      try {
        await executeTerminalLifecycleAction(req.action, req.terminal.address)
        if (seqRef.current === seq) {
          onCompleted?.(req.action, req.terminal.address)
        }
      } catch (cause) {
        if (seqRef.current === seq) {
          onError?.(errorMessage(cause))
        }
      }
    },
    [onCompleted, onError],
  )

  return {
    active,
    probingAddress,
    requestAction,
    cancel,
  }
}

export function WorktreeCleanupDialog({
  state,
  homeDir,
  onCancel,
  onCompleted,
  onError,
}: {
  state: ActiveCleanupState | null
  homeDir?: string
  onCancel: () => void
  onCompleted?: (action: WorktreeCleanupAction, address: string) => void
  onError?: (message: string) => void
}) {
  const { t } = useI18n()
  const cancelBtnRef = useRef<HTMLButtonElement>(null)
  const [removeWorktree, setRemoveWorktree] = useState(false)
  const [deleteBranch, setDeleteBranch] = useState(true)
  const [confirmForce, setConfirmForce] = useState(false)
  const [lifecycleDone, setLifecycleDone] = useState(false)
  const [worktreeRemoved, setWorktreeRemoved] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const stateKey = state ? `${state.action}:${state.terminal.address}` : ''
  const lastStateKeyRef = useRef(stateKey)

  if (lastStateKeyRef.current !== stateKey) {
    lastStateKeyRef.current = stateKey
    setRemoveWorktree(false)
    setDeleteBranch(true)
    setConfirmForce(false)
    setLifecycleDone(false)
    setWorktreeRemoved(false)
    setSubmitting(false)
    setSubmitError(null)
  }

  if (!state) return null

  const { action, terminal, title, dependentChildCount = 0, trigger } = state
  const inspection = state.inspection
  const isWorktree = Boolean(inspection?.isWorktree)
  const canDeleteBranch = Boolean(
    inspection?.branchName &&
      inspection.branchName !== inspection.defaultBranch,
  )
  const needsForce = Boolean(
    isWorktree && removeWorktree && inspection && !inspection.safeToRemove,
  )
  const confirmDisabled =
    submitting || state.loading || (needsForce && !confirmForce)

  const dialogTitle =
    action === 'archive'
      ? t('herdr.worktree.cleanup.titleArchive')
      : action === 'rm'
        ? t('herdr.worktree.cleanup.titleRm')
        : t('herdr.worktree.cleanup.titleKill')

  const dialogDescription =
    action === 'archive'
      ? t('herdr.worktree.cleanup.descArchive', {
          title,
          address: terminal.address,
        })
      : action === 'rm'
        ? t('herdr.worktree.cleanup.descRm', {
            title,
            address: terminal.address,
          })
        : dependentChildCount > 0
          ? t('herdr.sidebar.closeAgentDescCount', {
              title,
              address: terminal.address,
              count: dependentChildCount,
            })
          : t('herdr.sidebar.closeAgentDescAny', {
              title,
              address: terminal.address,
            })

  const confirmLabel = !isWorktree
    ? dialogTitle
    : removeWorktree
      ? action === 'archive'
        ? t('herdr.worktree.cleanup.actionCleanArchive')
        : action === 'rm'
          ? t('herdr.worktree.cleanup.actionCleanRm')
          : t('herdr.worktree.cleanup.actionCleanKill')
      : action === 'archive'
        ? t('herdr.worktree.cleanup.actionKeepArchive')
        : action === 'rm'
          ? t('herdr.worktree.cleanup.actionKeepRm')
          : t('herdr.worktree.cleanup.actionKeepKill')

  const handleDismiss = () => {
    if (submitting) return
    const wasDone = lifecycleDone
    const addr = terminal.address
    onCancel()
    if (wasDone) onCompleted?.(action, addr)
  }

  const handleConfirm = async () => {
    if (confirmDisabled) return
    const bridge = getHerdrBridge()
    if (!bridge) return
    const shouldRemoveWorktree = Boolean(
      isWorktree && removeWorktree && inspection && bridge.removeWorktree,
    )
    setSubmitting(true)
    setSubmitError(null)

    const runWorktreeRemoval = async () => {
      if (!shouldRemoveWorktree || !inspection || !bridge.removeWorktree) {
        return
      }
      await bridge.removeWorktree({
        machine: inspection.machine,
        worktreePath: inspection.worktreePath,
        deleteBranch: Boolean(canDeleteBranch && deleteBranch),
        ...(needsForce && confirmForce ? { force: true } : {}),
      })
    }

    if (action === 'rm') {
      // Finished terminal holds no live process in the worktree directory.
      // Remove the worktree FIRST so any failure stays visible in this dialog
      // before `bridge.rm` drops the terminal from snapshot and unmounts the view.
      if (shouldRemoveWorktree && !worktreeRemoved) {
        try {
          await runWorktreeRemoval()
          setWorktreeRemoved(true)
        } catch (cause) {
          const msg = errorMessage(cause)
          setSubmitError(msg)
          setSubmitting(false)
          onError?.(msg)
          return
        }
      }
      try {
        await executeTerminalLifecycleAction(action, terminal.address)
      } catch (cause) {
        const msg = errorMessage(cause)
        setSubmitError(msg)
        setSubmitting(false)
        onError?.(msg)
        return
      }
      setSubmitting(false)
      onCancel()
      onCompleted?.(action, terminal.address)
      return
    }

    // For live `kill` / `archive`: stop the process first so no open CWD blocks
    // worktree removal. Track `lifecycleDone` so retrying after a `removeWorktree`
    // failure does not re-execute `kill`/`archive` on an already-closed terminal.
    if (!lifecycleDone) {
      try {
        await executeTerminalLifecycleAction(action, terminal.address)
        setLifecycleDone(true)
      } catch (cause) {
        const msg = errorMessage(cause)
        setSubmitError(msg)
        setSubmitting(false)
        onError?.(msg)
        return
      }
    }

    if (shouldRemoveWorktree) {
      try {
        await runWorktreeRemoval()
      } catch (cause) {
        const msg = t('herdr.worktree.cleanup.cleanupErrorPrefix', {
          error: errorMessage(cause),
        })
        setSubmitError(msg)
        setSubmitting(false)
        onError?.(msg)
        return
      }
    }

    setSubmitting(false)
    onCancel()
    onCompleted?.(action, terminal.address)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && handleDismiss()}>
      <DialogContent
        title={dialogTitle}
        description={dialogDescription}
        className="w-[min(480px,calc(100vw-32px))]"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          cancelBtnRef.current?.focus()
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (trigger?.isConnected) trigger.focus()
        }}
      >
        <div
          className="flex flex-col gap-3"
          data-worktree-cleanup-dialog={action}
        >
          {state.loading ? (
            <div
              className="flex items-center gap-2 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas px-3 py-2.5 text-[length:var(--vela-text-xs)] text-muted"
              role="status"
            >
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              <span>{t('herdr.worktree.cleanup.checking')}</span>
            </div>
          ) : state.inspectError ? (
            <p
              className="m-0 text-[length:var(--vela-text-xs)] text-muted"
              role="status"
            >
              {t('herdr.worktree.cleanup.inspectError', {
                error: state.inspectError,
              })}
            </p>
          ) : isWorktree && inspection ? (
            <>
              <WorktreeInspectionSummaryCard
                inspection={inspection}
                homeDir={homeDir}
              />

              <div className="flex flex-col gap-2">
                <MacCheckboxTile
                  title={t('herdr.worktree.cleanup.removeCheckboxTitle')}
                  description={
                    inspection.safeToRemove
                      ? t('herdr.worktree.cleanup.removeCheckboxDescSafe')
                      : t('herdr.worktree.cleanup.removeCheckboxDescUnsafe')
                  }
                  checked={removeWorktree}
                  disabled={submitting}
                  onChange={(checked) => {
                    setRemoveWorktree(checked)
                    if (!checked) setConfirmForce(false)
                  }}
                />

                <WorktreeCleanupRemovalOptions
                  branchName={inspection.branchName}
                  showDeleteBranch={Boolean(removeWorktree && canDeleteBranch)}
                  deleteBranch={deleteBranch}
                  onDeleteBranchChange={setDeleteBranch}
                  needsForce={needsForce}
                  confirmForce={confirmForce}
                  onConfirmForceChange={setConfirmForce}
                  disabled={submitting}
                />
              </div>
            </>
          ) : null}

          {submitError ? (
            <p
              className="m-0 text-[length:var(--vela-text-xs)] text-accent-ink"
              role="alert"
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
              onClick={handleDismiss}
            >
              {t('common.action.cancel')}
            </Button>
            <Button
              type="button"
              variant={
                removeWorktree || action !== 'archive' ? 'danger' : 'primary'
              }
              loading={submitting}
              disabled={confirmDisabled}
              data-worktree-cleanup-confirm="true"
              onClick={() => void handleConfirm()}
            >
              {confirmLabel}
            </Button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  )
}
