/**
 * Truth-driven approval & question card for `HerdrChatView`.
 * Supports both `status.state === 'blocked'` approvals and unreported-dialog snapshots
 * (from `useHerdrApprovalSlotState`), `boxShows` + `ChatBusy` false-`blocked` elimination,
 * empty-Composer keyboard control (`1-9`, `↑/↓`, `Enter` only after arrows, `Space` toggle,
 * `Esc` cancel), all 4 rich prompt modes (multi-select checkboxes with optimistic rollback,
 * inline `"Type something"` & two-phase Agy `"Write-in..."`, scrollable pagination,
 * cycleable fields), `[150, 350, 700, 1500]ms` multi-question follow-up polling,
 * aligned command previews, and compact `<TerminalPane compact />` fallback.
 */

import {
  ExternalLink,
  Loader2,
  RefreshCw,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrApprovalAction,
  HerdrApprovalKind,
  HerdrApprovalOption,
  HerdrApprovalSnapshot,
  HerdrParsedApproval,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { isFreeTextPlaceholderLabel } from '../../shared/herdr-approval-scroll.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { styles as cardStyles } from '../components/approval-card-styles.ts'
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
  isResolvingApprovalAction,
  useHerdrApprovalFollowUpPoll,
  useHerdrApprovalKeyboardShortcuts,
  useHerdrApprovalSlotState,
} from './use-herdr-approval-poll.ts'
import {
  detectHerdrTerminalEngine,
  formatHerdrEngineLabel,
} from './view-helpers.ts'

type HerdrApprovalCardProps = {
  terminal: HerdrTerminal
  blockedSnapshot?: HerdrApprovalSnapshot | null
  blockedLoading?: boolean
  blockedError?: string | null
  unreportedSnapshot?: HerdrApprovalSnapshot | null
  forceInlineTerminal?: boolean
  onRefreshBlocked?: () => void
  onApplyBlockedSnapshot?: (next: HerdrApprovalSnapshot | null) => void
  onRefreshUnreported?: () => void
  onApplyUnreportedSnapshot?: (next: HerdrApprovalSnapshot | null) => void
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
  blockedSnapshot = null,
  blockedLoading = false,
  blockedError = null,
  unreportedSnapshot = null,
  forceInlineTerminal = false,
  onRefreshBlocked,
  onApplyBlockedSnapshot,
  onRefreshUnreported,
  onApplyUnreportedSnapshot,
  onExpandTerminal,
  onFocusComposer,
  approvalAttempt,
  hideInlineTerminal = false,
  inlineTerminalLocation = 'above',
}: HerdrApprovalCardProps) {
  const { t } = useI18n()
  const blocked = terminal.status?.state === 'blocked'
  const address = terminal.address
  const active =
    blocked ||
    Boolean(unreportedSnapshot && unreportedSnapshot.address === address)

  const [trackedAddress, setTrackedAddress] = useState(address)
  const [submitting, setSubmitting] = useState(false)
  const [replyText, setReplyText] = useState('')
  const [actionError, setActionError] = useState<string | null>(null)
  const [staleNotice, setStaleNotice] = useState<string | null>(null)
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
  const lastSnapshotRef = useRef<HerdrApprovalSnapshot | null>(null)
  const submittingRef = useRef(false)
  submittingRef.current = submitting
  const blockedRef = useRef(blocked)
  blockedRef.current = blocked
  const { cancelFollowUpPoll, scheduleFollowUpRefresh } =
    useHerdrApprovalFollowUpPoll({
      address,
      blockedRef,
      onApplyBlockedSnapshot,
      onApplyUnreportedSnapshot,
    })

  if (trackedAddress !== address) {
    setTrackedAddress(address)
    setSubmitting(false)
    setReplyText('')
    setActionError(null)
    setStaleNotice(null)
    setKbIndex(-1)
    setKbMoved(false)
    setPendingChecks({})
    setEditingOptionKey(null)
    setEditingDraft('')
    shownAtRef.current = Date.now()
    lastPromptSigRef.current = ''
    lastSnapshotRef.current = null
  }

  const currentSnapshot =
    blocked && blockedSnapshot?.address === address
      ? blockedSnapshot
      : unreportedSnapshot?.address === address
        ? unreportedSnapshot
        : null
  const parsed = currentSnapshot?.parsed ?? null
  const loading = blocked ? blockedLoading : false
  const error = actionError ?? (blocked ? blockedError : null)

  useEffect(() => {
    if (currentSnapshot && currentSnapshot !== lastSnapshotRef.current) {
      lastSnapshotRef.current = currentSnapshot
      if (!submittingRef.current) setPendingChecks({})
    }
  }, [currentSnapshot])

  const refresh = useCallback(() => {
    setActionError(null)
    if (blockedRef.current) {
      onRefreshBlocked?.()
    } else {
      onRefreshUnreported?.()
    }
  }, [onRefreshBlocked, onRefreshUnreported])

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
      const answeredParsed = currentSnapshot.parsed
      const wasUnreported = Boolean(!blocked || currentSnapshot.unreported)
      const resolving =
        isResolvingApprovalAction(action) || action.kind === 'cancel'
      cancelFollowUpPoll()
      submittingRef.current = true
      setSubmitting(true)
      setActionError(null)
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
          ...(wasUnreported ? { allowUnreported: true } : {}),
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
          setActionError(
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
        scheduleFollowUpRefresh(answeredParsed, resolving, wasUnreported)
        return true
      } catch (cause) {
        approvalAttempt?.finish(attemptToken, false)
        rollbackPendingCheck()
        setActionError(errorMessage(cause))
        submittingRef.current = false
        setSubmitting(false)
        return false
      }
    },
    [
      currentSnapshot,
      blocked,
      t,
      cancelFollowUpPoll,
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
          isFreeTextPlaceholderLabel(option.label) ? '' : option.label,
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

  const handleKeyboardMove = useCallback((nextIdx: number) => {
    setKbIndex(nextIdx)
    setKbMoved(true)
    setKbScrollSeq((s) => s + 1)
  }, [])

  const highlightedIndex = (() => {
    if (!parsed?.options?.length) return -1
    if (kbIndex >= 0 && kbIndex < parsed.options.length) return kbIndex
    return parsed.options.findIndex((o) => o.selected)
  })()

  useHerdrApprovalKeyboardShortcuts({
    active,
    parsed,
    address,
    highlightedIndex,
    editingOptionKey,
    submitting,
    kbMoved,
    shownAtRef,
    onMove: handleKeyboardMove,
    onChooseOption: handleChooseOption,
    onCancelPrompt: handleCancelPrompt,
  })

  if (
    !active ||
    (!loading && !parsed && !error && !staleNotice && !forceInlineTerminal)
  ) {
    return null
  }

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
  const effectiveParsed: HerdrParsedApproval | null =
    parsed ??
    (forceInlineTerminal
      ? {
          kind: 'permission',
          mode: 'inline-terminal',
          title:
            terminal.status?.msg?.trim() || t('herdr.approval.sectionAria'),
          screen: '',
        }
      : null)

  return (
    <section
      aria-label={t('herdr.approval.sectionAria')}
      data-herdr-approval={address}
      data-herdr-approval-mode={effectiveParsed?.mode ?? 'loading'}
      data-herdr-approval-unreported={
        currentSnapshot?.unreported ? 'true' : undefined
      }
      className="flex flex-none flex-col gap-[var(--vela-space-3)] py-3.5 px-4 border-[1.5px] border-accent rounded-[14px] bg-paper"
    >
      <div className={cardStyles.header}>
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <p className={cardStyles.eyebrow}>
            {eyebrowForKind(effectiveParsed?.kind ?? 'permission', t)}
          </p>
          {effectiveParsed?.header ? (
            <span
              className="inline-flex items-center py-px px-2 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted text-[length:var(--vela-text-xs)] font-medium"
              data-herdr-approval-header={effectiveParsed.header}
            >
              {effectiveParsed.header}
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
          {effectiveParsed?.cancel ? (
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

      {loading && !effectiveParsed ? (
        <div className="flex items-center gap-2 text-muted text-[length:var(--vela-text-xs)]">
          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          <span>{t('herdr.approval.readingPrompt')}</span>
        </div>
      ) : null}

      {effectiveParsed ? (
        <>
          <h2 className={cardStyles.title}>{effectiveParsed.title}</h2>

          {effectiveParsed.mode === 'numbered' ||
          effectiveParsed.mode === 'confirm' ? (
            <>
              {effectiveParsed.context ? (
                <HerdrApprovalContextView context={effectiveParsed.context} />
              ) : effectiveParsed.screen && !hasAlignedDetails ? (
                <pre
                  className={cn(
                    cardStyles.payload,
                    'max-h-[200px] overflow-y-auto',
                  )}
                >
                  {effectiveParsed.screen}
                </pre>
              ) : null}
              <HerdrApprovalOptions
                parsed={effectiveParsed}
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
          ) : effectiveParsed.mode === 'text-input' ? (
            <>
              {effectiveParsed.screen ? (
                <pre
                  className={cn(
                    cardStyles.payload,
                    'max-h-[200px] overflow-y-auto',
                  )}
                >
                  {effectiveParsed.screen}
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
 * Resolves the active approval card AND arbitrated `effectiveTerminal` (`G1`) for
 * `HerdrChatView`, combining `approvalSlot` overrides, `boxShows` + `ChatBusy`
 * false-`blocked` arbitration, `sendRefusedBlocked` fallback, and unreported-dialog polling.
 */
export function useHerdrApprovalSlot(input: {
  approvalSlot: ReactNode | undefined
  terminal: HerdrTerminal
  isAgent: boolean
  isGuiChat: boolean
  isTerminalMode: boolean
  boundMessages?: readonly Message[]
  optimisticMessages?: readonly Message[]
  queue?: { paused?: boolean; pausedReason?: string | null }
  setNotice: (next: string | null) => void
  onExpandTerminal: () => void
  onFocusComposer: () => void
  onJumpToBottom?: () => void
}): {
  node: ReactNode
  terminal: HerdrTerminal
  isWorking: boolean
  setNoticeWithRefusalCheck: (next: string | null) => void
  onSendDone: (sent: boolean) => boolean
} {
  const { setNotice, onJumpToBottom } = input
  const isLive = input.terminal.state === 'live'
  const [trackedAddr, setTrackedAddr] = useState(input.terminal.address)
  const [sendRefusedBlocked, setSendRefusedBlocked] = useState(false)
  if (trackedAddr !== input.terminal.address) {
    setTrackedAddr(input.terminal.address)
    setSendRefusedBlocked(false)
  }
  if (sendRefusedBlocked && input.terminal.status?.state !== 'blocked') {
    setSendRefusedBlocked(false)
  }
  const setNoticeWithRefusalCheck = useCallback(
    (next: string | null) => {
      setNotice(next)
      if (next && /\bis blocked\b/i.test(next)) setSendRefusedBlocked(true)
    },
    [setNotice],
  )
  const onSendDone = useCallback((sent: boolean) => {
    if (sent) setSendRefusedBlocked(false)
    return sent
  }, [])
  const handleResolved = useCallback(() => {
    setSendRefusedBlocked(false)
    onJumpToBottom?.()
  }, [onJumpToBottom])
  const messages = useMemo(
    () =>
      input.optimisticMessages && input.optimisticMessages.length > 0
        ? [...(input.boundMessages ?? []), ...input.optimisticMessages]
        : input.boundMessages,
    [input.boundMessages, input.optimisticMessages],
  )
  const slot = useHerdrApprovalSlotState({
    terminal: input.terminal,
    enabled: input.approvalSlot === undefined,
    isLive,
    isAgent: input.isAgent,
    isTerminalMode: input.isTerminalMode,
    messages,
    sendRefusedBlocked,
    queuePausedBlocked:
      input.queue?.paused === true && input.queue.pausedReason === 'blocked',
    onApprovalResolved: handleResolved,
  })
  const effectiveTerminal = useMemo<HerdrTerminal>(() => {
    const raw = input.terminal
    if (
      input.approvalSlot !== undefined ||
      raw.state !== 'live' ||
      raw.status?.state !== 'blocked' ||
      slot.arbitratedState === null ||
      slot.arbitratedState === 'blocked'
    ) {
      return raw
    }
    return {
      ...raw,
      status: {
        ...raw.status,
        state: slot.arbitratedState,
      },
    }
  }, [input.terminal, input.approvalSlot, slot.arbitratedState])
  const isWorking = isLive && effectiveTerminal.status?.state === 'working'

  const node =
    input.approvalSlot !== undefined ? (
      input.approvalSlot
    ) : !slot.isCardShown ? null : (
      <HerdrApprovalCard
        key={input.terminal.address}
        terminal={input.terminal}
        blockedSnapshot={slot.blockedSnapshot}
        blockedLoading={slot.blockedLoading}
        blockedError={slot.blockedError}
        unreportedSnapshot={slot.unreportedSnapshot}
        forceInlineTerminal={sendRefusedBlocked}
        onRefreshBlocked={slot.refreshBlocked}
        onApplyBlockedSnapshot={slot.applyBlockedSnapshot}
        onRefreshUnreported={slot.refreshUnreported}
        onApplyUnreportedSnapshot={slot.applyUnreportedSnapshot}
        onExpandTerminal={input.isGuiChat ? input.onExpandTerminal : undefined}
        onFocusComposer={input.onFocusComposer}
        approvalAttempt={slot.approvalAttempt}
        hideInlineTerminal={!input.isGuiChat}
        inlineTerminalLocation="above"
      />
    )
  return {
    node,
    terminal: effectiveTerminal,
    isWorking,
    setNoticeWithRefusalCheck,
    onSendDone,
  }
}
