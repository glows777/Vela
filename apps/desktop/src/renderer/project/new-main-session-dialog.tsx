import { AlertTriangle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Project } from '../../shared/bridge.ts'
import type {
  MainSessionPreflight,
  MainSessionRestartResult,
} from '../../shared/main-session.ts'
import { errorMessage } from '../errors.ts'
import { projectName } from '../format.ts'
import { useStoreSelector } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { Dialog, DialogContent } from '../ui/dialog.tsx'
import { vela } from '../vela.ts'
import { styles as settingsStyles } from './project-settings-styles.ts'
import { projectMainSessionId } from './use-main-session.ts'

function CoordinatorActions({
  project,
  onClose,
  onNewMainSession,
}: {
  project: Project
  onClose: () => void
  onNewMainSession?: (project: Project) => void
}) {
  const mainSessionId = useStoreSelector((s) =>
    projectMainSessionId(project, s.sessions),
  )
  const canRestart = Boolean(onNewMainSession && mainSessionId)
  return (
    <div className={settingsStyles.rowControl}>
      <span className={settingsStyles.activeBadge}>Active</span>
      {canRestart ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => {
            onClose()
            onNewMainSession?.(project)
          }}
        >
          New Main session…
        </Button>
      ) : null}
    </div>
  )
}

export function CoordinatorRow({
  project,
  onClose,
  onNewMainSession,
}: {
  project: Project
  onClose: () => void
  onNewMainSession?: (project: Project) => void
}) {
  return (
    <div className={settingsStyles.row}>
      <div className={settingsStyles.rowText}>
        <span className={settingsStyles.rowTitle}>Coordinator</span>
        <span className={settingsStyles.rowSub}>
          {project.channel === 'lark'
            ? 'Group timeline with topic threads'
            : 'Main session dispatches tasks into Threads drawer'}
        </span>
      </div>
      <CoordinatorActions
        project={project}
        onClose={onClose}
        onNewMainSession={onNewMainSession}
      />
    </div>
  )
}

export function NewMainSessionDialog({
  target,
  onClose,
  getResetCount,
  onRestarted,
  onRefreshAfterFailure,
}: {
  target?: { project: Project; sessionId: string }
  onClose: () => void
  getResetCount: (sessionId: string) => number
  onRestarted: (
    project: Project,
    sessionId: string,
    result: MainSessionRestartResult,
    resetCountBefore: number,
  ) => Promise<void>
  onRefreshAfterFailure: (project: Project) => Promise<void>
}) {
  const open = Boolean(target)
  const [preflight, setPreflight] = useState<MainSessionPreflight>()
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const mountedRef = useRef(true)
  const preflightSeqRef = useRef(0)
  const submitSeqRef = useRef(0)
  const submittingRef = useRef(false)
  const targetSessionId = target?.sessionId
  const lastTargetRef = useRef(target)
  if (target) lastTargetRef.current = target
  const activeTarget = target ?? lastTargetRef.current

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadPreflight = useCallback(async (sessionId: string) => {
    const seq = ++preflightSeqRef.current
    setLoading(true)
    try {
      const info = await vela.mainSessionPreflight(sessionId)
      if (!mountedRef.current || preflightSeqRef.current !== seq) return
      setPreflight(info)
    } catch (cause) {
      if (!mountedRef.current || preflightSeqRef.current !== seq) return
      setPreflight(undefined)
      setError(errorMessage(cause))
    } finally {
      if (mountedRef.current && preflightSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    preflightSeqRef.current += 1
    submitSeqRef.current += 1
    submittingRef.current = false
    setLoading(false)
    setSubmitting(false)
    setError('')
    setPreflight(undefined)
    if (!targetSessionId) return
    void loadPreflight(targetSessionId)
  }, [targetSessionId, loadPreflight])

  const handleConfirm = async () => {
    if (!target || !preflight || submittingRef.current) return
    submittingRef.current = true
    setSubmitting(true)
    setError('')
    const seq = ++submitSeqRef.current
    const resetCountBefore = getResetCount(target.sessionId)
    try {
      const result = await vela.restartMainSession(
        target.sessionId,
        preflight.fingerprint,
      )
      await onRestarted(
        target.project,
        target.sessionId,
        result,
        resetCountBefore,
      )
      if (!mountedRef.current || submitSeqRef.current !== seq) return
      submittingRef.current = false
      setSubmitting(false)
      onClose()
    } catch (cause) {
      if (!mountedRef.current || submitSeqRef.current !== seq) return
      submittingRef.current = false
      setSubmitting(false)
      setError(errorMessage(cause))
      await Promise.all([
        loadPreflight(target.sessionId),
        onRefreshAfterFailure(target.project),
      ])
    }
  }

  const isLark =
    (preflight?.channel ?? activeTarget?.project.channel) === 'lark'
  const confirmLabel = preflight?.hasActiveWork
    ? 'Stop active work and start new Main session'
    : 'Start new Main session'

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submittingRef.current) onClose()
      }}
    >
      <DialogContent
        title="Start a new Main session?"
        description={
          activeTarget
            ? `Project: ${projectName(activeTarget.project)}`
            : undefined
        }
        className="w-[min(520px,calc(100vw-32px))]"
        onEscapeKeyDown={(event) => {
          if (submittingRef.current) event.preventDefault()
        }}
        onPointerDownOutside={(event) => {
          if (submittingRef.current) event.preventDefault()
        }}
      >
        <div className="flex flex-col gap-3 text-[length:var(--vela-text-sm)] leading-[1.45] text-ink">
          <div className="flex flex-col gap-2 rounded-inner border border-paper-edge bg-group p-3">
            <div>
              <p className="m-0 font-semibold text-ink">What is kept</p>
              <p className="m-0 mt-0.5 text-[length:var(--vela-text-xs)] text-muted">
                The project, folder/workspace, AGENTS.md, project and global
                memory, engine and model settings, Lark group binding, existing
                threads and topics with their history, managed worktrees,
                routines, and subscriptions stay intact.
              </p>
            </div>
            <div className="border-t-[0.5px] border-t-hairline pt-2">
              <p className="m-0 font-semibold text-ink">What changes</p>
              <p className="m-0 mt-0.5 text-[length:var(--vela-text-xs)] text-muted">
                The Main coordinator starts a fresh model conversation without
                making a model call, and the previous Main conversation is kept
                as read-only history. The background service stays running.
                {isLark ? ' The Lark group timeline remains unchanged.' : ''}
              </p>
            </div>
          </div>

          <section
            aria-label="Current Main session impact"
            className="flex flex-col gap-2 rounded-inner border border-paper-edge bg-canvas p-3"
          >
            <p className="m-0 text-[length:var(--vela-text-xs)] font-semibold text-muted">
              Current activity
            </p>
            {loading && !preflight ? (
              <p className="m-0 text-[length:var(--vela-text-xs)] text-muted">
                Checking active work…
              </p>
            ) : preflight ? (
              <>
                <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-1.5 text-[length:var(--vela-text-xs)]">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted">Active run</dt>
                    <dd className="m-0 font-mono font-semibold tabular-nums text-ink">
                      {preflight.activeRunId ? '1 running' : 'None'}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted">Queued inputs</dt>
                    <dd className="m-0 font-mono font-semibold tabular-nums text-ink">
                      {preflight.queuedInputs}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted">Pending approvals</dt>
                    <dd className="m-0 font-mono font-semibold tabular-nums text-ink">
                      {preflight.pendingApprovals}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted">Running background jobs</dt>
                    <dd className="m-0 font-mono font-semibold tabular-nums text-ink">
                      {preflight.runningJobs}
                    </dd>
                  </div>
                  <div className="col-span-2 flex items-center justify-between gap-2">
                    <dt className="text-muted">One-off follow-up timers</dt>
                    <dd className="m-0 font-mono font-semibold tabular-nums text-ink">
                      {preflight.pendingFollowups}
                    </dd>
                  </div>
                </dl>
                {preflight.hasActiveWork ? (
                  <div className="flex items-start gap-2 rounded-control bg-accent-soft px-2.5 py-2 text-[length:var(--vela-text-xs)] text-accent-ink">
                    <AlertTriangle
                      size={14}
                      className="mt-0.5 flex-none"
                      aria-hidden="true"
                    />
                    <p className="m-0">
                      Confirming stops the active run, drops the listed queued
                      inputs, cancels pending approvals, stops running
                      background jobs, and cancels one-off follow-up timers.
                      Routines keep running. New messages arriving after you
                      confirm are held for the new Main session.
                    </p>
                  </div>
                ) : preflight.isFresh ? (
                  <p className="m-0 text-[length:var(--vela-text-xs)] text-muted">
                    This Main session is already at a fresh conversation.
                    Routines keep running.
                  </p>
                ) : (
                  <p className="m-0 text-[length:var(--vela-text-xs)] text-muted">
                    One-off follow-up timers are cancelled while routines keep
                    running.
                  </p>
                )}
              </>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <p className="m-0 text-[length:var(--vela-text-xs)] text-muted">
                  Could not load current activity.
                </p>
                {target ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={loading}
                    onClick={() => {
                      setError('')
                      void loadPreflight(target.sessionId)
                    }}
                  >
                    Retry
                  </Button>
                ) : null}
              </div>
            )}
          </section>

          {error ? (
            <p
              role="alert"
              className="m-0 rounded-control border border-paper-edge bg-accent-soft px-3 py-2 text-[length:var(--vela-text-xs)] text-accent-ink"
            >
              {error}
            </p>
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={submitting}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={preflight?.hasActiveWork ? 'danger' : 'primary'}
            size="md"
            loading={submitting}
            disabled={!preflight || loading || submitting}
            onClick={() => void handleConfirm()}
          >
            {confirmLabel}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
