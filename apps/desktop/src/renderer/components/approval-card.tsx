import { useState } from 'react'
import type {
  PendingApproval,
  ResolveApprovalInput,
} from '../../shared/bridge.ts'
import { Button } from '../ui/button.tsx'
import styles from './approval-card.module.css'
import { approvalDrafts } from './approval-drafts.ts'

function formatPayloadPreview(input?: Record<string, unknown>): string | null {
  if (!input || Object.keys(input).length === 0) return null
  if (typeof input.command === 'string' && Object.keys(input).length === 1) {
    return input.command
  }
  try {
    return JSON.stringify(input, null, 2)
  } catch {
    return null
  }
}

/** Inline card surfaced when a run pauses for either wait_for_input or tool_approval. */
export function ApprovalCard({
  approval,
  disabled = false,
  duplicatePromptInMessages = false,
  onResolve,
}: {
  approval: PendingApproval
  disabled?: boolean
  duplicatePromptInMessages?: boolean
  onResolve: (input: ResolveApprovalInput) => Promise<boolean>
}) {
  const [draft, setDraft] = useState(
    () => approvalDrafts.get(approval.id) ?? '',
  )
  const updateDraft = (text: string) => {
    setDraft(text)
    if (text) approvalDrafts.set(approval.id, text)
    else approvalDrafts.delete(approval.id)
  }
  const [submittingAction, setSubmittingAction] = useState<
    'approved' | 'denied' | null
  >(null)
  const [error, setError] = useState('')

  const isQuestion = approval.kind === 'question'
  const rawTitle =
    approval.question || approval.summary || 'Vela needs your input'
  const title =
    isQuestion && !approval.replyMode && duplicatePromptInMessages
      ? approval.options?.length
        ? 'Choose an option'
        : 'Your reply'
      : rawTitle
  const rawSubtitle = isQuestion ? approval.reason : approval.summary
  const subtitle =
    rawSubtitle && rawSubtitle !== rawTitle ? rawSubtitle : undefined
  const payloadPreview = isQuestion
    ? null
    : formatPayloadPreview(approval.input)
  const busy = disabled || submittingAction !== null

  const submitResolution = async (input: ResolveApprovalInput) => {
    if (busy) return
    setSubmittingAction(input.decision === 'denied' ? 'denied' : 'approved')
    setError('')
    try {
      const resolved = await onResolve(input)
      approvalDrafts.delete(approval.id)
      if (!resolved) {
        setError('This request was already resolved.')
        setSubmittingAction(null)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setSubmittingAction(null)
    }
  }

  return (
    <section
      className={styles.card}
      aria-label={isQuestion ? 'Question from Vela' : 'Tool approval request'}
      data-approval-id={approval.id}
      data-approval-kind={approval.kind}
    >
      <div className={styles.header}>
        <p className={styles.eyebrow}>
          {isQuestion
            ? 'Waiting on you · Question'
            : 'Waiting on you · Tool approval'}
        </p>
        {!isQuestion ? (
          <span className={styles.toolChip}>{approval.toolName}</span>
        ) : null}
      </div>

      <h3 className={styles.title}>{title}</h3>
      {subtitle ? <p className={styles.reason}>{subtitle}</p> : null}

      {isQuestion ? (
        <>
          {approval.options && approval.options.length > 0 ? (
            <div className={styles.options}>
              {approval.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={styles.optionButton}
                  disabled={busy}
                  onClick={() =>
                    void submitResolution({
                      approvalId: approval.id,
                      decision: 'approved',
                      optionId: option.id,
                    })
                  }
                >
                  <span className={styles.optionHead}>
                    <span className={styles.optionLabel}>{option.label}</span>
                    {option.recommended ? (
                      <span className={styles.recommended}>Recommended</span>
                    ) : null}
                  </span>
                  {option.description ? (
                    <span className={styles.optionDesc}>
                      {option.description}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}

          {approval.replyMode === 'choice' ? (
            approval.options?.length ? null : (
              <p role="alert">
                No permission options available. Stop this run and try again.
              </p>
            )
          ) : (
            <form
              className={styles.formRow}
              onSubmit={(event) => {
                event.preventDefault()
                const trimmed = draft.trim()
                if (!trimmed) return
                void submitResolution({
                  approvalId: approval.id,
                  decision: 'approved',
                  reason: trimmed,
                })
              }}
            >
              <input
                type="text"
                className={styles.textInput}
                aria-label="Custom reply"
                placeholder={
                  approval.options?.length
                    ? 'Or type a custom answer…'
                    : 'Type your answer…'
                }
                value={draft}
                disabled={busy}
                onChange={(event) => updateDraft(event.target.value)}
              />
              <Button
                type="submit"
                variant={approval.options?.length ? 'secondary' : 'primary'}
                disabled={busy || draft.trim().length === 0}
              >
                {submittingAction === 'approved' ? 'Sending…' : 'Send reply'}
              </Button>
            </form>
          )}
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void submitResolution({
              approvalId: approval.id,
              decision: 'approved',
              ...(draft.trim() ? { reason: draft.trim() } : {}),
            })
          }}
        >
          {payloadPreview ? (
            <pre className={styles.payload}>{payloadPreview}</pre>
          ) : null}
          <input
            type="text"
            className={styles.textInput}
            aria-label="Optional note"
            placeholder="Optional note for Vela… (Enter to approve)"
            value={draft}
            disabled={busy}
            onChange={(event) => updateDraft(event.target.value)}
          />
          <div className={styles.actions}>
            <Button type="submit" variant="primary" disabled={busy}>
              {submittingAction === 'approved' ? 'Approving…' : 'Approve'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void submitResolution({
                  approvalId: approval.id,
                  decision: 'denied',
                  ...(draft.trim() ? { reason: draft.trim() } : {}),
                })
              }
            >
              {submittingAction === 'denied' ? 'Denying…' : 'Deny'}
            </Button>
          </div>
        </form>
      )}

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}
