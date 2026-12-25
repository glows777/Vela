import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  PendingApproval,
  ResolveApprovalInput,
} from '../../shared/bridge.ts'
import { formatApprovalAge, formatFullTime } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'
import { styles } from './approval-card-styles.ts'
import { approvalDrafts } from './approval-drafts.ts'
import {
  APPROVAL_TYPING_GUARD_MS,
  getComposerLastTypedAt,
  hasOpenApprovalModal,
  inspectComposerKeyTarget,
  isApprovalShortcutGuarded,
  matchApprovalKeyAction,
} from './approval-keyboard.ts'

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
  composerDraftKey,
  onResolve,
}: {
  approval?: PendingApproval | null
  disabled?: boolean
  duplicatePromptInMessages?: boolean
  composerDraftKey?: string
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
          composerDraftKey={composerDraftKey}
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
  composerDraftKey,
  reduced,
  onResolve,
}: {
  approval: PendingApproval
  disabled: boolean
  duplicatePromptInMessages: boolean
  composerDraftKey?: string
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
  const [kbIndex, setKbIndex] = useState(-1)
  const [kbMoved, setKbMoved] = useState(false)
  const [kbScrollSeq, setKbScrollSeq] = useState(0)

  const shownAtRef = useRef(Date.now())
  const optionRefs = useRef<Map<number, HTMLElement>>(new Map())
  const customInputRef = useRef<HTMLInputElement>(null)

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

  const submitResolution = useCallback(
    async (input: ResolveApprovalInput) => {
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
    },
    [busy, onResolve, approval.id, t],
  )

  useEffect(() => {
    if (kbScrollSeq <= 0 || kbIndex < 0) return
    optionRefs.current.get(kbIndex)?.scrollIntoView({ block: 'nearest' })
  }, [kbScrollSeq, kbIndex])

  // Empty-Composer keyboard shortcuts (`1-9`, `↑/↓`, `Enter` only after arrows, `Esc` cancel)
  // protected by `1500ms` typing/mount guard (`ux1TypingGuard`).
  useEffect(() => {
    const promptOptions = usesPromptLayout ? (approval.options ?? []) : []
    const itemCount = usesPromptLayout ? promptOptions.length : 3

    const triggerItem = (idx: number) => {
      if (usesPromptLayout) {
        const opt = promptOptions[idx]
        if (!opt) return
        void submitResolution({
          approvalId: approval.id,
          decision: 'approved',
          optionId: opt.id,
        })
        return
      }
      const decisions: readonly ResolveApprovalInput['decision'][] = [
        'approved',
        'denied',
        'cancelled',
      ]
      const decision = decisions[idx]
      if (!decision) return
      void submitResolution({
        approvalId: approval.id,
        decision,
        ...(decision !== 'cancelled' && draft.trim()
          ? { reason: draft.trim() }
          : {}),
      })
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const targetInfo = inspectComposerKeyTarget(
        event.target,
        composerDraftKey,
      )
      if (!targetInfo.inEmptyComposer) return
      const effectiveDraftKey = composerDraftKey ?? targetInfo.activeDraftKey
      const guarded = isApprovalShortcutGuarded({
        now: Date.now(),
        lastTypedAt: getComposerLastTypedAt(effectiveDraftKey),
        shownAt: shownAtRef.current,
        guardMs: APPROVAL_TYPING_GUARD_MS,
      })
      const action = matchApprovalKeyAction(event, {
        inEmptyComposer: targetInfo.inEmptyComposer,
        slashMenuOpen: targetInfo.slashMenuOpen,
        hasReplyQuote: targetInfo.hasReplyQuote,
        hasOpenModal: hasOpenApprovalModal(),
        inlineEditing: false,
        guarded,
        busy,
        kbMoved,
        activeOptionIsCheckbox: false,
        canCancel: true,
      })
      if (!action) return

      if (action.type === 'cancel') {
        event.preventDefault()
        event.stopPropagation()
        void submitResolution({
          approvalId: approval.id,
          decision: 'cancelled',
        })
        return
      }
      if (itemCount === 0) return

      if (action.type === 'move') {
        event.preventDefault()
        event.stopPropagation()
        const base = kbIndex >= 0 ? kbIndex : action.step > 0 ? -1 : itemCount
        const nextIdx = Math.max(0, Math.min(itemCount - 1, base + action.step))
        setKbIndex(nextIdx)
        setKbMoved(true)
        setKbScrollSeq((s) => s + 1)
        return
      }
      if (action.type === 'confirm') {
        if (kbIndex < 0 || kbIndex >= itemCount) return
        event.preventDefault()
        event.stopPropagation()
        triggerItem(kbIndex)
        return
      }
      if (action.type === 'digit') {
        const idx = action.digit - 1
        if (usesPromptLayout && !isChoice && idx === promptOptions.length) {
          event.preventDefault()
          event.stopPropagation()
          customInputRef.current?.focus()
          return
        }
        if (idx < 0 || idx >= itemCount) return
        event.preventDefault()
        event.stopPropagation()
        triggerItem(idx)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    approval.id,
    approval.options,
    usesPromptLayout,
    isChoice,
    composerDraftKey,
    busy,
    kbIndex,
    kbMoved,
    draft,
    submitResolution,
  ])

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
            <div
              className={cn(styles.options, 'max-h-[289px] overflow-y-auto')}
            >
              {approval.options.map((option, index) => {
                const isSelected = kbMoved && kbIndex === index
                return (
                  <button
                    key={option.id}
                    ref={(el) => {
                      if (el) optionRefs.current.set(index, el)
                      else optionRefs.current.delete(index)
                    }}
                    type="button"
                    data-approval-option-index={index}
                    data-kb-selected={isSelected ? 'true' : undefined}
                    className={cn(
                      styles.optionButton,
                      isSelected && 'border-accent bg-menu-hover',
                    )}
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
                      <span
                        aria-hidden="true"
                        className="w-4 flex-none text-[11.5px] font-medium tabular-nums text-subtle"
                      >
                        {index + 1}
                      </span>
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
                )
              })}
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
                ref={customInputRef}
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
              data-approval-action-index="0"
              data-kb-selected={kbMoved && kbIndex === 0 ? 'true' : undefined}
              className={
                kbMoved && kbIndex === 0
                  ? 'ring-2 ring-accent ring-offset-1'
                  : undefined
              }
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
              data-approval-action-index="1"
              data-kb-selected={kbMoved && kbIndex === 1 ? 'true' : undefined}
              className={
                kbMoved && kbIndex === 1
                  ? 'ring-2 ring-accent ring-offset-1'
                  : undefined
              }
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
              data-approval-action-index="2"
              data-kb-selected={kbMoved && kbIndex === 2 ? 'true' : undefined}
              className={
                kbMoved && kbIndex === 2
                  ? 'ring-2 ring-accent ring-offset-1'
                  : undefined
              }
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
