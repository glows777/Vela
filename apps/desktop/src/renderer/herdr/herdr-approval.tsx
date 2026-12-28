/**
 * Truth-driven approval & question card for `HerdrChatView`.
 * Supports both `status.state === 'blocked'` approvals and unreported-dialog snapshots
 * (from `useHerdrUnreportedApprovalPoll`), empty-Composer keyboard control (`1-9`, `↑/↓`,
 * `Enter` only after arrows, `Space` checkbox toggle, `Esc` cancel) protected by a `1500ms`
 * typing/mount guard, live-screen prompt identity verification, all 4 rich prompt modes
 * (multi-select checkboxes with optimistic rollback, inline `"Type something"`, scrollable
 * pagination, cycleable fields), aligned command previews, and compact `<TerminalPane compact />` fallback.
 */

import {
  ExternalLink,
  Loader2,
  RefreshCw,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type {
  HerdrApprovalAction,
  HerdrApprovalKind,
  HerdrApprovalOption,
  HerdrApprovalSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  encodeApprovalPromptKey,
  mergeScrolledApproval,
} from '../../shared/herdr-approval-scroll.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { styles as cardStyles } from '../components/approval-card-styles.ts'
import {
  APPROVAL_TYPING_GUARD_MS,
  getComposerLastTypedAt,
  hasOpenApprovalModal,
  inspectComposerKeyTarget,
  isApprovalShortcutGuarded,
  matchApprovalKeyAction,
} from '../components/approval-keyboard.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { vela } from '../vela.ts'
import { HerdrApprovalContextView } from './herdr-approval-context.tsx'
import {
  HerdrApprovalOptions,
  optionStableKey,
} from './herdr-approval-options.tsx'
import { TerminalPane } from './terminal-pane.tsx'
import {
  type ApprovalResolutionTracker,
  useHerdrApprovalSlotState,
} from './use-herdr-approval-poll.ts'
import {
  detectHerdrTerminalEngine,
  formatHerdrEngineLabel,
} from './view-helpers.ts'

type HerdrApprovalCardProps = {
  terminal: HerdrTerminal
  /** Optional unreported-dialog snapshot detected by `useHerdrUnreportedApprovalPoll`. */
  unreportedSnapshot?: HerdrApprovalSnapshot | null
  /** Triggers an immediate re-poll of unreported dialogs after answering or cancelling. */
  onRefreshUnreported?: () => void
  /** Switches the main stage to interactive `Terminal` mode (present in Tier 1 Chat mode). */
  onExpandTerminal?: () => void
  /** Focuses the Herdr Composer when choosing `"Chat about this"` / `"No, and tell..."`. */
  onFocusComposer?: () => void
  /** Tracks user-submitted resolving actions vs cancel across fast card closes. */
  approvalAttempt?: ApprovalResolutionTracker
  /** Set when another `TerminalPane` is already visible (Tier 2). */
  hideInlineTerminal?: boolean
  /** Describes where the active `TerminalPane` is shown when `hideInlineTerminal` is true. */
  inlineTerminalLocation?: 'above' | 'drawer'
}

function eyebrowForKind(kind: HerdrApprovalKind, t: TranslateFn): string {
  if (kind === 'question') return t('herdr.approval.eyebrow.question')
  if (kind === 'auth') return t('herdr.approval.eyebrow.auth')
  return t('herdr.approval.eyebrow.permission')
}

function HerdrApprovalCard({
  terminal,
  unreportedSnapshot = null,
  onRefreshUnreported,
  onExpandTerminal,
  onFocusComposer,
  approvalAttempt,
  hideInlineTerminal = false,
  inlineTerminalLocation = 'above',
}: HerdrApprovalCardProps) {
  const { t } = useI18n()
  const blocked = terminal.status?.state === 'blocked'
  const address = terminal.address
  const fgPid = terminal.foreground?.pid ?? null
  const turn = terminal.turn
  const statusMs = terminal.status_ms ?? 0
  const statusKind = terminal.status?.kind ?? null
  const active =
    blocked ||
    Boolean(unreportedSnapshot && unreportedSnapshot.address === address)

  const [trackedAddress, setTrackedAddress] = useState(address)
  const [snapshot, setSnapshot] = useState<HerdrApprovalSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [replyText, setReplyText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [staleNotice, setStaleNotice] = useState<string | null>(null)
  const [refreshSeq, setRefreshSeq] = useState(0)
  const [kbIndex, setKbIndex] = useState(-1)
  const [kbMoved, setKbMoved] = useState(false)
  const [kbScrollSeq, setKbScrollSeq] = useState(0)
  const [pendingChecks, setPendingChecks] = useState<Record<string, boolean>>(
    {},
  )
  const [editingOptionKey, setEditingOptionKey] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState('')

  const shownAtRef = useRef(Date.now())
  const lastPromptSigRef = useRef('')
  const followUpTimersRef = useRef<ReturnType<typeof setTimeout>[]>([])
  const submittingRef = useRef(false)
  submittingRef.current = submitting

  if (trackedAddress !== address) {
    setTrackedAddress(address)
    setSnapshot(null)
    setLoading(blocked)
    setSubmitting(false)
    setReplyText('')
    setError(null)
    setStaleNotice(null)
    setKbIndex(-1)
    setKbMoved(false)
    setPendingChecks({})
    setEditingOptionKey(null)
    setEditingDraft('')
    shownAtRef.current = Date.now()
    lastPromptSigRef.current = ''
  }

  const clearFollowUpTimers = useCallback(() => {
    for (const timer of followUpTimersRef.current) clearTimeout(timer)
    followUpTimersRef.current = []
  }, [])

  const lastTimerAddressRef = useRef(address)
  useEffect(() => {
    if (lastTimerAddressRef.current !== address) {
      lastTimerAddressRef.current = address
      clearFollowUpTimers()
    }
    return clearFollowUpTimers
  }, [clearFollowUpTimers, address])

  const mergeIntoSnapshot = useCallback(
    (
      prev: HerdrApprovalSnapshot | null,
      next: HerdrApprovalSnapshot | null,
    ): HerdrApprovalSnapshot | null => {
      if (!next) return null
      if (!prev || prev.address !== next.address) return next
      const merged = mergeScrolledApproval(prev.parsed, next.parsed)
      return merged && merged !== next.parsed
        ? {
            ...next,
            parsed: merged,
            promptKey: encodeApprovalPromptKey(merged),
          }
        : next
    },
    [],
  )

  const refresh = useCallback(() => {
    if (blocked) {
      setRefreshSeq((n) => n + 1)
    } else {
      onRefreshUnreported?.()
      setRefreshSeq((n) => n + 1)
    }
  }, [blocked, onRefreshUnreported])

  const scheduleFollowUpRefresh = useCallback(() => {
    clearFollowUpTimers()
    for (const delay of [180, 480]) {
      followUpTimersRef.current.push(
        setTimeout(() => {
          refresh()
        }, delay),
      )
    }
  }, [clearFollowUpTimers, refresh])

  const fetchKey = `${address}:${fgPid ?? ''}:${turn}:${statusMs}:${statusKind ?? ''}:${refreshSeq}`

  useEffect(() => {
    if (!blocked) {
      if (unreportedSnapshot && unreportedSnapshot.address === address) {
        setSnapshot((prev) => mergeIntoSnapshot(prev, unreportedSnapshot))
        if (!submittingRef.current) setPendingChecks({})
      } else {
        setSnapshot(null)
      }
      setLoading(false)
      return
    }
    let cancelled = false
    const activeKey = fetchKey
    setLoading(true)
    setError(null)
    void vela.herdr
      .getApproval(address)
      .then(
        (next) => {
          if (cancelled || activeKey !== fetchKey) return
          setSnapshot((prev) => mergeIntoSnapshot(prev, next))
          if (!submittingRef.current) setPendingChecks({})
          setSubmitting(false)
        },
        (cause) => {
          if (cancelled || activeKey !== fetchKey) return
          setError(errorMessage(cause))
          setSubmitting(false)
        },
      )
      .finally(() => {
        if (!cancelled && activeKey === fetchKey) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [blocked, address, fetchKey, unreportedSnapshot, mergeIntoSnapshot])

  const currentSnapshot =
    snapshot?.address === address
      ? snapshot
      : unreportedSnapshot?.address === address
        ? unreportedSnapshot
        : null
  const parsed = currentSnapshot?.parsed ?? null

  const promptSig = parsed
    ? `${address}:${parsed.title}:${parsed.options?.map((o) => `${o.number ?? ''}:${o.label}`).join('|') ?? ''}:${parsed.context?.queue ?? ''}`
    : ''

  useEffect(() => {
    if (promptSig === lastPromptSigRef.current) return
    lastPromptSigRef.current = promptSig
    if (promptSig) {
      shownAtRef.current = Date.now()
    }
    setKbIndex(-1)
    setKbMoved(false)
    setPendingChecks({})
    setEditingOptionKey(null)
    setEditingDraft('')
  }, [promptSig])

  const submitAction = useCallback(
    async (
      action: HerdrApprovalAction,
      opts?: {
        rollbackCheck?: { key: string; prev: boolean | undefined }
        onSuccess?: () => void
      },
    ): Promise<boolean> => {
      if (!currentSnapshot || submittingRef.current) return false
      submittingRef.current = true
      setSubmitting(true)
      setError(null)
      setStaleNotice(null)
      const rollbackPendingCheck = () => {
        if (!opts?.rollbackCheck) return
        const { key, prev } = opts.rollbackCheck
        setPendingChecks((curr) => {
          const next = { ...curr }
          if (prev === undefined) delete next[key]
          else next[key] = prev
          return next
        })
      }
      const attemptToken = approvalAttempt?.begin(action) ?? null
      try {
        const result = await vela.herdr.resolveApproval({
          terminal: currentSnapshot.address,
          expectedForegroundPid: currentSnapshot.foregroundPid,
          expectedTurn: currentSnapshot.turn,
          ...(currentSnapshot.promptKey
            ? { expectedPromptKey: currentSnapshot.promptKey }
            : {}),
          ...(!blocked || currentSnapshot.unreported
            ? { allowUnreported: true }
            : {}),
          action,
        })
        if (!result.ok) {
          approvalAttempt?.finish(attemptToken, false)
          rollbackPendingCheck()
          if (result.stale) {
            setStaleNotice(
              result.reason === 'prompt_changed'
                ? t('herdr.approval.promptChanged')
                : t('herdr.approval.staleNotice'),
            )
            submittingRef.current = false
            setSubmitting(false)
            refresh()
            return false
          }
          setError(
            result.reason === 'screen_unreachable'
              ? t('herdr.approval.screenUnreachable')
              : result.reason,
          )
          submittingRef.current = false
          setSubmitting(false)
          return false
        }
        if (action.kind === 'text') setReplyText('')
        approvalAttempt?.finish(attemptToken, true)
        opts?.onSuccess?.()
        submittingRef.current = false
        setSubmitting(false)
        scheduleFollowUpRefresh()
        return true
      } catch (cause) {
        approvalAttempt?.finish(attemptToken, false)
        rollbackPendingCheck()
        setError(errorMessage(cause))
        submittingRef.current = false
        setSubmitting(false)
        return false
      }
    },
    [
      currentSnapshot,
      blocked,
      t,
      refresh,
      scheduleFollowUpRefresh,
      approvalAttempt,
    ],
  )

  const handleChooseOption = useCallback(
    (index: number, option: HerdrApprovalOption) => {
      if (!parsed || submitting) return
      if (option.value !== undefined) {
        void submitAction({
          kind: 'cycle',
          optionIndex: index,
          direction: 'right',
        })
        return
      }
      if (option.freeText) {
        setEditingOptionKey(optionStableKey(option, index))
        setEditingDraft(
          option.label.startsWith('Type something') ? '' : option.label,
        )
        return
      }
      if (option.checked !== undefined) {
        const key = option.number ?? String(index + 1)
        const prevOverride = Object.hasOwn(pendingChecks, key)
          ? pendingChecks[key]
          : undefined
        const currentVal = prevOverride ?? option.checked
        setPendingChecks((curr) => ({ ...curr, [key]: !currentVal }))
        void submitAction(
          { kind: 'toggle', optionIndex: index },
          { rollbackCheck: { key, prev: prevOverride } },
        )
        return
      }
      void submitAction(
        { kind: 'select', optionIndex: index },
        {
          onSuccess: () => {
            if (
              option.label.startsWith('Chat about this') ||
              option.label.startsWith('No, and tell')
            ) {
              onFocusComposer?.()
            }
          },
        },
      )
    },
    [parsed, submitting, pendingChecks, submitAction, onFocusComposer],
  )

  const handleCycleField = useCallback(
    (index: number, direction: 'left' | 'right') => {
      void submitAction({ kind: 'cycle', optionIndex: index, direction })
    },
    [submitAction],
  )

  const handleSubmitInlineEdit = useCallback(
    (index: number, text: string) => {
      setEditingOptionKey(null)
      setEditingDraft('')
      void submitAction({ kind: 'inline-text', optionIndex: index, text })
    },
    [submitAction],
  )

  const handleScrollMore = useCallback(
    (delta: number) => {
      if (!parsed) return
      void submitAction({
        kind: 'scroll',
        delta,
        expectedMoreAbove: parsed.moreAbove ?? 0,
      })
    },
    [parsed, submitAction],
  )

  const handleCancelPrompt = useCallback(() => {
    void submitAction({ kind: 'cancel' })
  }, [submitAction])

  const handleSubmitMultiSelect = useCallback(() => {
    void submitAction({ kind: 'submit' })
  }, [submitAction])

  const highlightedIndex = (() => {
    if (!parsed?.options?.length) return -1
    if (kbIndex >= 0 && kbIndex < parsed.options.length) return kbIndex
    return parsed.options.findIndex((o) => o.selected)
  })()

  // Empty-Composer keyboard shortcuts (`1-9`, `↑/↓`, `Enter` only after arrows, `Space` toggle, `Esc` cancel)
  // protected by `1500ms` typing/mount guard (`ux1TypingGuard`).
  useEffect(() => {
    if (
      !active ||
      !parsed ||
      (parsed.mode !== 'numbered' && parsed.mode !== 'confirm') ||
      !parsed.options?.length
    ) {
      return
    }
    const draftKey = `herdr:${address}`
    const options = parsed.options
    const onKeyDown = (event: KeyboardEvent) => {
      const targetInfo = inspectComposerKeyTarget(event.target, draftKey)
      if (!targetInfo.inEmptyComposer) return
      const guarded = isApprovalShortcutGuarded({
        now: Date.now(),
        lastTypedAt: getComposerLastTypedAt(draftKey),
        shownAt: shownAtRef.current,
        guardMs: APPROVAL_TYPING_GUARD_MS,
      })
      const activeOpt =
        highlightedIndex >= 0 && highlightedIndex < options.length
          ? options[highlightedIndex]
          : undefined
      const action = matchApprovalKeyAction(event, {
        inEmptyComposer: targetInfo.inEmptyComposer,
        slashMenuOpen: targetInfo.slashMenuOpen,
        hasReplyQuote: targetInfo.hasReplyQuote,
        hasOpenModal: hasOpenApprovalModal(),
        inlineEditing: editingOptionKey !== null,
        guarded,
        busy: submitting,
        kbMoved,
        activeOptionIsCheckbox: activeOpt?.checked !== undefined,
        canCancel: Boolean(parsed.cancel),
      })
      if (!action) return

      if (action.type === 'move') {
        event.preventDefault()
        event.stopPropagation()
        const base =
          highlightedIndex >= 0
            ? highlightedIndex
            : action.step > 0
              ? -1
              : options.length
        const nextIdx = Math.max(
          0,
          Math.min(options.length - 1, base + action.step),
        )
        setKbIndex(nextIdx)
        setKbMoved(true)
        setKbScrollSeq((s) => s + 1)
        return
      }
      if (action.type === 'confirm' || action.type === 'toggle') {
        if (highlightedIndex < 0 || highlightedIndex >= options.length) return
        event.preventDefault()
        event.stopPropagation()
        handleChooseOption(highlightedIndex, options[highlightedIndex]!)
        return
      }
      if (action.type === 'cancel') {
        event.preventDefault()
        event.stopPropagation()
        handleCancelPrompt()
        return
      }
      if (action.type === 'digit') {
        const num = String(action.digit)
        const idx = options.findIndex(
          (o, i) => (o.number ?? String(i + 1)) === num,
        )
        if (idx < 0) return
        event.preventDefault()
        event.stopPropagation()
        handleChooseOption(idx, options[idx]!)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    active,
    parsed,
    address,
    highlightedIndex,
    editingOptionKey,
    submitting,
    kbMoved,
    handleChooseOption,
    handleCancelPrompt,
  ])

  if (!active) return null

  const detectedEngine = detectHerdrTerminalEngine(terminal)
  const engineLabel = formatHerdrEngineLabel(terminal, t)
  const answerInTerminalButton = onExpandTerminal ? (
    <Button
      variant="secondary"
      size="sm"
      disabled={submitting}
      onClick={onExpandTerminal}
    >
      <TerminalIcon size={13} aria-hidden="true" />
      <span>{t('herdr.approval.answerInTerminal')}</span>
    </Button>
  ) : null

  const hasAlignedDetails = Boolean(
    parsed?.header || parsed?.options?.some((o) => Boolean(o.detail)),
  )

  return (
    <section
      aria-label={t('herdr.approval.sectionAria')}
      data-herdr-approval={address}
      data-herdr-approval-mode={parsed?.mode ?? 'loading'}
      data-herdr-approval-unreported={
        currentSnapshot?.unreported ? 'true' : undefined
      }
      className="flex flex-none flex-col gap-[var(--vela-space-3)] py-3.5 px-4 border-[1.5px] border-accent rounded-[14px] bg-paper"
    >
      <div className={cardStyles.header}>
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <p className={cardStyles.eyebrow}>
            {eyebrowForKind(parsed?.kind ?? 'permission', t)}
          </p>
          {parsed?.header ? (
            <span
              className="inline-flex items-center py-px px-2 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted text-[length:var(--vela-text-xs)] font-medium"
              data-herdr-approval-header={parsed.header}
            >
              {parsed.header}
            </span>
          ) : null}
        </div>
        <div className={cardStyles.headerMeta}>
          <span
            className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-subtle select-none"
            title={engineLabel}
          >
            <AgentIcon engine={detectedEngine} size={12} />
            <span>{agentDisplayName(detectedEngine)}</span>
          </span>
          <Button
            variant="secondary"
            size="sm"
            aria-label={t('herdr.approval.refreshAria')}
            disabled={loading || submitting}
            onClick={refresh}
          >
            <RefreshCw size={11} aria-hidden="true" />
            <span>{t('common.action.refresh')}</span>
          </Button>
          {parsed?.cancel ? (
            <button
              type="button"
              disabled={submitting}
              aria-label={t('herdr.approval.cancelAria')}
              title={t('herdr.approval.cancelAria')}
              data-herdr-approval-cancel="true"
              className="grid size-6 place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink disabled:opacity-45"
              onClick={handleCancelPrompt}
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {loading && !parsed ? (
        <div className="flex items-center gap-2 text-muted text-[length:var(--vela-text-xs)]">
          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          <span>{t('herdr.approval.readingPrompt')}</span>
        </div>
      ) : null}

      {parsed ? (
        <>
          <h2 className={cardStyles.title}>{parsed.title}</h2>

          {parsed.mode === 'numbered' || parsed.mode === 'confirm' ? (
            <>
              {parsed.context ? (
                <HerdrApprovalContextView context={parsed.context} />
              ) : parsed.screen && !hasAlignedDetails ? (
                <pre
                  className={cn(
                    cardStyles.payload,
                    'max-h-[200px] overflow-y-auto',
                  )}
                >
                  {parsed.screen}
                </pre>
              ) : null}
              <HerdrApprovalOptions
                parsed={parsed}
                submitting={submitting}
                highlightedIndex={highlightedIndex}
                kbScrollSeq={kbScrollSeq}
                pendingChecks={pendingChecks}
                editingOptionKey={editingOptionKey}
                editingDraft={editingDraft}
                onEditingDraftChange={setEditingDraft}
                onCancelInlineEdit={() => {
                  setEditingOptionKey(null)
                  setEditingDraft('')
                }}
                onSubmitInlineEdit={handleSubmitInlineEdit}
                onChooseOption={handleChooseOption}
                onCycleField={handleCycleField}
                onScrollMore={handleScrollMore}
                onSubmitMultiSelect={handleSubmitMultiSelect}
              />
              {answerInTerminalButton ? (
                <div className={cardStyles.actions}>
                  {answerInTerminalButton}
                </div>
              ) : null}
            </>
          ) : parsed.mode === 'text-input' ? (
            <>
              {parsed.screen ? (
                <pre
                  className={cn(
                    cardStyles.payload,
                    'max-h-[200px] overflow-y-auto',
                  )}
                >
                  {parsed.screen}
                </pre>
              ) : null}
              <form
                className={cardStyles.formRow}
                onSubmit={(event) => {
                  event.preventDefault()
                  const trimmed = replyText.trim()
                  if (!trimmed) return
                  void submitAction({ kind: 'text', text: trimmed })
                }}
              >
                <input
                  type="text"
                  className={cardStyles.textInput}
                  placeholder={t('herdr.approval.responsePlaceholder')}
                  aria-label={t('herdr.approval.responseAria')}
                  value={replyText}
                  disabled={submitting}
                  onChange={(event) => setReplyText(event.target.value)}
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={submitting}
                  disabled={!replyText.trim() || submitting}
                >
                  {t('herdr.approval.send')}
                </Button>
                {answerInTerminalButton}
              </form>
            </>
          ) : hideInlineTerminal ? (
            <p className={cardStyles.reason}>
              {inlineTerminalLocation === 'drawer'
                ? t('herdr.approval.respondInDrawer')
                : t('herdr.approval.respondAbove')}
            </p>
          ) : (
            <>
              <TerminalPane address={address} compact />
              {onExpandTerminal ? (
                <div className={cardStyles.actions}>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onExpandTerminal}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t('herdr.approval.openInTerminal')}</span>
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </>
      ) : null}

      {staleNotice ? (
        <p className={cardStyles.reason} role="status">
          {staleNotice}
        </p>
      ) : null}
      {error ? (
        <p className={cardStyles.error} role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}

/**
 * Resolves the active approval card for `HerdrChatView`, combining an explicit
 * test `approvalSlot` override, `status.state === 'blocked'`, and the `1500ms`
 * unreported-dialog screen poll for live AI panes.
 */
export function useHerdrApprovalSlot(input: {
  approvalSlot: ReactNode | undefined
  terminal: HerdrTerminal
  isLive: boolean
  isAgent: boolean
  isGuiChat: boolean
  isTerminalMode: boolean
  onExpandTerminal: () => void
  onFocusComposer: () => void
  onApprovalResolved?: () => void
}): ReactNode {
  const slot = useHerdrApprovalSlotState({
    terminal: input.terminal,
    enabled: input.approvalSlot === undefined,
    isLive: input.isLive,
    isAgent: input.isAgent,
    isTerminalMode: input.isTerminalMode,
    onApprovalResolved: input.onApprovalResolved,
  })
  if (input.approvalSlot !== undefined) return input.approvalSlot
  if (!slot.isCardShown) return null
  return (
    <HerdrApprovalCard
      key={input.terminal.address}
      terminal={input.terminal}
      unreportedSnapshot={slot.unreportedSnapshot}
      onRefreshUnreported={slot.refreshUnreported}
      onExpandTerminal={input.isGuiChat ? input.onExpandTerminal : undefined}
      onFocusComposer={input.onFocusComposer}
      approvalAttempt={slot.approvalAttempt}
      hideInlineTerminal={!input.isGuiChat}
      inlineTerminalLocation="above"
    />
  )
}
