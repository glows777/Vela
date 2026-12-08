import { useState } from 'react'
import type {
  PendingApproval,
  ResolveApprovalInput,
} from '../../shared/bridge.ts'
import { Button } from '../ui/button.tsx'
import styles from './approval-card.module.css'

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
  const [replyText, setReplyText] = useState('')
  const [noteText, setNoteText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const isQuestion = approval.kind === 'question'
  const rawTitle =
    approval.question || approval.summary || 'Vela needs your input'
  const title =
    isQuestion && duplicatePromptInMessages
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
  const busy = disabled || submitting

  const submitResolution = async (input: ResolveApprovalInput) => {
    if (busy) return
    setSubmitting(true)
    setError('')
    try {
      const resolved = await onResolve(input)
      if (!resolved) {
        setError('This request was already resolved.')
        setSubmitting(false)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setSubmitting(false)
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

          <form
            className={styles.formRow}
            onSubmit={(event) => {
              event.preventDefault()
              const trimmed = replyText.trim()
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
              value={replyText}
              disabled={busy}
              onChange={(event) => setReplyText(event.target.value)}
            />
            <Button
              type="submit"
              variant={approval.options?.length ? 'secondary' : 'primary'}
              disabled={busy || replyText.trim().length === 0}
            >
              Send reply
            </Button>
          </form>
        </>
      ) : (
        <>
          {payloadPreview ? (
            <pre className={styles.payload}>{payloadPreview}</pre>
          ) : null}
          <input
            type="text"
            className={styles.textInput}
            aria-label="Optional note"
            placeholder="Optional note for Vela…"
            value={noteText}
            disabled={busy}
            onChange={(event) => setNoteText(event.target.value)}
          />
          <div className={styles.actions}>
            <Button
              type="button"
              variant="primary"
              disabled={busy}
              onClick={() =>
                void submitResolution({
                  approvalId: approval.id,
                  decision: 'approved',
                  ...(noteText.trim() ? { reason: noteText.trim() } : {}),
                })
              }
            >
              Approve
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void submitResolution({
                  approvalId: approval.id,
                  decision: 'denied',
                  ...(noteText.trim() ? { reason: noteText.trim() } : {}),
                })
              }
            >
              Deny
            </Button>
          </div>
        </>
      )}

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}
