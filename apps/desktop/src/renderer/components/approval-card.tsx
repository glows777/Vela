import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useState } from 'react'
import type {
  PendingApproval,
  ResolveApprovalInput,
} from '../../shared/bridge.ts'
import { formatApprovalAge, formatFullTime } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { velaMotion } from '../ui/motion.ts'
import { styles } from './approval-card-styles.ts'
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
  approval?: PendingApproval | null
  disabled?: boolean
  duplicatePromptInMessages?: boolean
  onResolve: (input: ResolveApprovalInput) => Promise<boolean>
}) {
  const reduced = useReducedMotion() ?? false
  return (
    <AnimatePresence>
      {approval ? (
        <ApprovalCardBody
          key={approval.id}
          approval={approval}
          disabled={disabled}
          duplicatePromptInMessages={duplicatePromptInMessages}
          reduced={reduced}
          onResolve={onResolve}
        />
      ) : null}
    </AnimatePresence>
  )
}

function ApprovalCardBody({
  approval,
  disabled,
  duplicatePromptInMessages,
  reduced,
  onResolve,
}: {
  approval: PendingApproval
  disabled: boolean
  duplicatePromptInMessages: boolean
  reduced: boolean
  onResolve: (input: ResolveApprovalInput) => Promise<boolean>
}) {
  const { locale, t } = useI18n()
  const [draft, setDraft] = useState(
    () => approvalDrafts.get(approval.id) ?? '',
  )
  const updateDraft = (text: string) => {
    setDraft(text)
    if (text) approvalDrafts.set(approval.id, text)
    else approvalDrafts.delete(approval.id)
  }
  const [submittingAction, setSubmittingAction] = useState<
    ResolveApprovalInput['decision'] | null
  >(null)
  const [error, setError] = useState('')

  const isMac =
    typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')
  const isQuestion = approval.kind === 'question'
  const isChoice = approval.replyMode === 'choice'
  const usesPromptLayout = isQuestion || isChoice
  const createdLabel = formatApprovalAge(approval.createdAt, undefined, locale)
  const createdTitle = formatFullTime(approval.createdAt, locale)
  const rawTitle =
    approval.question || approval.summary || t('chat.approval.defaultTitle')
  const title =
    isQuestion && !approval.replyMode && duplicatePromptInMessages
      ? approval.options?.length
        ? t('chat.approval.chooseOption')
        : t('chat.approval.yourReply')
      : rawTitle
  const rawSubtitle = usesPromptLayout ? approval.reason : approval.summary
  const subtitle =
    rawSubtitle && rawSubtitle !== rawTitle ? rawSubtitle : undefined
  const payloadPreview = usesPromptLayout
    ? null
    : formatPayloadPreview(approval.input)
  const busy = disabled || submittingAction !== null

  const submitResolution = async (input: ResolveApprovalInput) => {
    if (busy) return
    setSubmittingAction(input.decision)
    setError('')
    try {
      const resolved = await onResolve(input)
      approvalDrafts.delete(approval.id)
      if (!resolved) {
        setError(t('chat.approval.alreadyResolved'))
        setSubmittingAction(null)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setSubmittingAction(null)
    }
  }

  return (
    <motion.section
      className={styles.card}
      aria-label={
        isQuestion
          ? t('chat.approval.ariaQuestion')
          : t('chat.approval.ariaTool')
      }
      data-approval-id={approval.id}
      data-approval-kind={approval.kind}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0, pointerEvents: 'unset' }}
      exit={
        reduced
          ? {
              opacity: 0,
              pointerEvents: 'none',
              transition: velaMotion.instant,
            }
          : {
              opacity: 0,
              scale: 0.98,
              pointerEvents: 'none',
              transition: {
                duration: velaMotion.duration.micro,
                ease: [...velaMotion.ease.standard],
              },
            }
      }
      transition={
        reduced
          ? velaMotion.instant
          : { duration: 0.18, ease: [...velaMotion.ease.calm] }
      }
    >
      <div className={styles.header}>
        <p className={styles.eyebrow}>
          {isQuestion
            ? t('chat.approval.eyebrowQuestion')
            : t('chat.approval.eyebrowTool')}
        </p>
        {createdLabel || !usesPromptLayout ? (
          <div className={styles.headerMeta}>
            {createdLabel ? (
              <time
                className={styles.time}
                dateTime={approval.createdAt}
                title={createdTitle}
              >
                {createdLabel}
              </time>
            ) : null}
            {!usesPromptLayout ? (
              <span className={styles.toolChip}>{approval.toolName}</span>
            ) : null}
          </div>
        ) : null}
      </div>

      <h3 className={styles.title}>{title}</h3>
      {subtitle ? <p className={styles.reason}>{subtitle}</p> : null}

      {usesPromptLayout ? (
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
                      <span className={styles.recommended}>
                        {t('chat.approval.recommended')}
                      </span>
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

          {isChoice ? (
            <>
              {approval.options?.length ? null : (
                <p role="alert">{t('chat.approval.noOptions')}</p>
              )}
              <div className={styles.actions}>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void submitResolution({
                      approvalId: approval.id,
                      decision: 'cancelled',
                    })
                  }
                >
                  {submittingAction === 'cancelled'
                    ? t('chat.approval.cancelling')
                    : t('common.action.cancel')}
                </Button>
              </div>
            </>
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
                aria-label={t('chat.approval.customReplyAria')}
                placeholder={
                  approval.options?.length
                    ? t('chat.approval.customReplyPlaceholderWithOptions')
                    : t('chat.approval.customReplyPlaceholder')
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
                {submittingAction === 'approved'
                  ? t('common.action.sending')
                  : t('chat.approval.sendReply')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void submitResolution({
                    approvalId: approval.id,
                    decision: 'cancelled',
                  })
                }
              >
                {submittingAction === 'cancelled'
                  ? t('chat.approval.cancelling')
                  : t('common.action.cancel')}
              </Button>
            </form>
          )}
        </>
      ) : (
        <form onSubmit={(event) => event.preventDefault()}>
          {payloadPreview ? (
            <pre className={styles.payload}>{payloadPreview}</pre>
          ) : null}
          <input
            type="text"
            className={styles.textInput}
            aria-label={t('chat.approval.optionalNoteAria')}
            placeholder={t('chat.approval.optionalNotePlaceholder', {
              mod: isMac ? '⌘' : 'Ctrl+',
            })}
            value={draft}
            disabled={busy}
            onChange={(event) => updateDraft(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.nativeEvent.isComposing ||
                event.key === 'Process' ||
                event.key !== 'Enter'
              ) {
                return
              }
              event.preventDefault()
              if (
                (event.metaKey || event.ctrlKey) &&
                !event.altKey &&
                !event.shiftKey
              ) {
                void submitResolution({
                  approvalId: approval.id,
                  decision: 'approved',
                  ...(draft.trim() ? { reason: draft.trim() } : {}),
                })
              }
            }}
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
                  ...(draft.trim() ? { reason: draft.trim() } : {}),
                })
              }
            >
              {submittingAction === 'approved'
                ? t('chat.approval.approving')
                : t('chat.approval.approve')}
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
              {submittingAction === 'denied'
                ? t('chat.approval.denying')
                : t('chat.approval.deny')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void submitResolution({
                  approvalId: approval.id,
                  decision: 'cancelled',
                })
              }
            >
              {submittingAction === 'cancelled'
                ? t('chat.approval.cancelling')
                : t('common.action.cancel')}
            </Button>
          </div>
        </form>
      )}

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </motion.section>
  )
}
