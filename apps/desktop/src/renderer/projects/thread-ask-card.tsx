/**
 * Unified `Ask` approval card for the right-panel Thread drill-down, backed by
 * `ProjectApprovalLockManager` (`getApproval` / `resolveApproval`) with `vN`
 * optimistic locking and automatic `409 Conflict` refresh.
 */

import { RefreshCw, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  HerdrApprovalAction,
  HerdrApprovalOption,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { isFreeTextPlaceholderLabel } from '../../shared/herdr-approval-scroll.ts'
import type { ProjectThreadRef } from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import { HerdrApprovalContextView } from '../herdr/herdr-approval-context.tsx'
import {
  HerdrApprovalOptions,
  optionStableKey,
} from '../herdr/herdr-approval-options.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { velaFadeSlide } from '../ui/motion.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { projectStyles as styles } from './project-styles.ts'
import {
  getProjectThreadApprovalV2,
  type ProjectThreadApprovalView,
  resolveProjectThreadApprovalV2,
} from './projects-actions.ts'

function isConflictError(cause: unknown): boolean {
  if (
    cause &&
    typeof cause === 'object' &&
    (('status' in cause && (cause as { status?: unknown }).status === 409) ||
      ('statusCode' in cause &&
        (cause as { statusCode?: unknown }).statusCode === 409))
  ) {
    return true
  }
  const msg = errorMessage(cause).toLowerCase()
  return (
    msg.includes('409') ||
    msg.includes('approval_conflict') ||
    msg.includes('approval_expired') ||
    msg.includes('stale') ||
    msg.includes('fingerprint_mismatch') ||
    msg.includes('version_mismatch')
  )
}

export function ThreadAskCard({
  projectSlug,
  thread,
  terminal,
  onOpenFullSession,
  onResolved,
}: {
  projectSlug: string
  thread: ProjectThreadRef
  terminal?: HerdrTerminal
  onOpenFullSession: () => void
  onResolved?: () => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const active =
    thread.status === 'waiting_human' || terminal?.status?.state === 'blocked'
  const [approval, setApproval] = useState<ProjectThreadApprovalView | null>(
    null,
  )
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [replyText, setReplyText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [conflictNotice, setConflictNotice] = useState<string | null>(null)
  const [pendingChecks, setPendingChecks] = useState<Record<string, boolean>>(
    {},
  )
  const [editingOptionKey, setEditingOptionKey] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState('')
  const seqRef = useRef(0)

  const fetchApproval = useCallback(async () => {
    const seq = ++seqRef.current
    setLoading(true)
    setError(null)
    try {
      const next = await getProjectThreadApprovalV2(projectSlug, thread.id)
      if (seqRef.current !== seq) return
      setApproval(next)
      setPendingChecks({})
      setEditingOptionKey(null)
      setEditingDraft('')
    } catch (cause) {
      if (seqRef.current !== seq) return
      setError(errorMessage(cause))
    } finally {
      if (seqRef.current === seq) setLoading(false)
    }
  }, [projectSlug, thread.id])

  const statusKey = `${projectSlug}:${thread.id}:${thread.status}:${terminal?.turn ?? 0}:${terminal?.status_ms ?? 0}`
  useEffect(() => {
    void statusKey
    if (!active) {
      setApproval(null)
      setConflictNotice(null)
      setError(null)
      return
    }
    void fetchApproval()
  }, [active, statusKey, fetchApproval])

  const submitAction = useCallback(
    async (action: HerdrApprovalAction) => {
      if (!approval || submitting) return
      setSubmitting(true)
      setError(null)
      setConflictNotice(null)
      try {
        await resolveProjectThreadApprovalV2({
          projectSlug,
          threadId: thread.id,
          expectedVersion: approval.version,
          promptFingerprint: approval.promptFingerprint,
          expectedForegroundPid: approval.snapshot.foregroundPid,
          expectedTurn: approval.snapshot.turn,
          ...(approval.snapshot.promptKey
            ? { expectedPromptKey: approval.snapshot.promptKey }
            : {}),
          ...(approval.snapshot.unreported ? { allowUnreported: true } : {}),
          action,
        })
        if (action.kind === 'text') setReplyText('')
        onResolved?.()
        await fetchApproval()
      } catch (cause) {
        if (isConflictError(cause)) {
          setConflictNotice(t('projects.v2.ask.conflictRefreshed'))
          await fetchApproval()
        } else {
          setError(errorMessage(cause))
        }
      } finally {
        setSubmitting(false)
      }
    },
    [
      approval,
      submitting,
      projectSlug,
      thread.id,
      onResolved,
      fetchApproval,
      t,
    ],
  )

  const handleChooseOption = useCallback(
    (index: number, option: HerdrApprovalOption) => {
      if (submitting) return
      if (option.freeText) {
        const draftInit = isFreeTextPlaceholderLabel(option.label)
          ? ''
          : option.label
        setEditingOptionKey(optionStableKey(option, index))
        setEditingDraft(draftInit)
        return
      }
      if (option.checked !== undefined) {
        const checkId = option.number ?? String(index + 1)
        const nextChecked = !(pendingChecks[checkId] ?? option.checked)
        setPendingChecks((prev) => ({ ...prev, [checkId]: nextChecked }))
        void submitAction({ kind: 'toggle', optionIndex: index })
        return
      }
      const nextAction: HerdrApprovalAction =
        option.value !== undefined
          ? { kind: 'cycle', optionIndex: index, direction: 'right' }
          : { kind: 'select', optionIndex: index }
      void submitAction(nextAction)
    },
    [submitting, pendingChecks, submitAction],
  )

  const visible = Boolean(
    active && (loading || approval || error || conflictNotice),
  )
  const parsed = approval?.snapshot.parsed ?? null

  return (
    <AnimatePresence initial={false}>
      {visible ? (
        <motion.section
          key={`ask:${thread.id}`}
          className={styles.askCard}
          data-project-ask-card={thread.id}
          data-ask-version={approval?.version}
          aria-label={t('projects.v2.ask.heading')}
          {...velaFadeSlide(reduced, { y: 6, exitY: 4, withExit: true })}
        >
          <header className={styles.askHead}>
            <span>{parsed?.title || t('projects.v2.ask.heading')}</span>
            <div className="flex items-center gap-1.5 flex-none">
              {approval ? (
                <span
                  className={styles.askLock}
                  data-ask-lock-version={approval.version}
                >
                  {t('projects.v2.ask.lockVersion', {
                    version: approval.version,
                  })}
                </span>
              ) : null}
              <button
                type="button"
                className="vela-tactile grid size-6 place-items-center rounded-[6px] border-0 bg-transparent text-accent-ink hover:bg-accent-soft"
                aria-label={t('common.action.refresh')}
                disabled={loading || submitting}
                onClick={() => void fetchApproval()}
              >
                <RefreshCw size={11} aria-hidden="true" />
              </button>
              {parsed?.cancel ? (
                <button
                  type="button"
                  className="vela-tactile grid size-6 place-items-center rounded-[6px] border-0 bg-transparent text-accent-ink hover:bg-accent-soft"
                  aria-label={t('common.action.cancel')}
                  disabled={submitting}
                  onClick={() => void submitAction({ kind: 'cancel' })}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </header>

          {loading && !parsed ? (
            <div className="flex items-center gap-2 text-[12px] text-muted">
              <StatusMark state="loading" size={13} />
              <span>{t('herdr.approval.readingPrompt')}</span>
            </div>
          ) : null}

          {parsed ? (
            <>
              {parsed.context ? (
                <HerdrApprovalContextView context={parsed.context} />
              ) : parsed.screen ? (
                <pre className={styles.askCmd}>{parsed.screen}</pre>
              ) : null}

              {parsed.mode === 'numbered' || parsed.mode === 'confirm' ? (
                <HerdrApprovalOptions
                  parsed={parsed}
                  submitting={submitting}
                  highlightedIndex={-1}
                  kbScrollSeq={0}
                  pendingChecks={pendingChecks}
                  editingOptionKey={editingOptionKey}
                  editingDraft={editingDraft}
                  onEditingDraftChange={setEditingDraft}
                  onCancelInlineEdit={() => {
                    setEditingOptionKey(null)
                    setEditingDraft('')
                  }}
                  onSubmitInlineEdit={(index, text) => {
                    setEditingOptionKey(null)
                    setEditingDraft('')
                    void submitAction({
                      kind: 'inline-text',
                      optionIndex: index,
                      text,
                    })
                  }}
                  onChooseOption={handleChooseOption}
                  onCycleField={(index, direction) =>
                    void submitAction({
                      kind: 'cycle',
                      optionIndex: index,
                      direction,
                    })
                  }
                  onScrollMore={(delta) =>
                    void submitAction({
                      kind: 'scroll',
                      delta,
                      expectedMoreAbove: parsed.moreAbove ?? 0,
                    })
                  }
                  onSubmitMultiSelect={() =>
                    void submitAction({ kind: 'submit' })
                  }
                />
              ) : parsed.mode === 'text-input' ? (
                <form
                  className="flex items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault()
                    const trimmed = replyText.trim()
                    if (!trimmed) return
                    void submitAction({ kind: 'text', text: trimmed })
                  }}
                >
                  <input
                    type="text"
                    className="flex-1 min-w-0 h-8 px-2.5 rounded-[8px] border border-paper-edge bg-paper text-ink text-[12.5px] outline-none"
                    value={replyText}
                    disabled={submitting}
                    placeholder={t('herdr.approval.responsePlaceholder')}
                    onChange={(e) => setReplyText(e.target.value)}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    loading={submitting}
                    disabled={!replyText.trim()}
                  >
                    {t('herdr.approval.send')}
                  </Button>
                </form>
              ) : (
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={onOpenFullSession}
                  >
                    {t('projects.v2.thread.openFullSession')}
                  </Button>
                </div>
              )}
            </>
          ) : null}

          {conflictNotice ? (
            <p className="m-0 text-[12px] text-accent-ink" role="status">
              {conflictNotice}
            </p>
          ) : null}
          {error ? (
            <p className="m-0 text-[12px] text-accent-ink" role="alert">
              {error}
            </p>
          ) : null}
        </motion.section>
      ) : null}
    </AnimatePresence>
  )
}
